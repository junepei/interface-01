// remote-proxy.js — local-proxy.js의 "반대쪽 절반".
// VPS에서 돌면서, local-proxy.js가 암호화해 보낸 요청 봉투를 받아 복호화하고 진짜
// api.anthropic.com / claude.ai 등으로 중계한 뒤, 응답을 같은 방식으로 다시 암호화해
// 돌려준다.
//
// 프로토콜(AAD 이름, AES-256-GCM 포맷, SSE 줄단위 암호화, WS 터널 프레이밍)은
// local-proxy.js와 "반드시" 동일해야 한다 — 두 파일의 상수/함수가 짝을 이룬다.
// local을 고치면 여기도 같이 고쳐야 한다.
//
// 배포 형태: nginx 뒤 localhost에서 "HTTP"로만 듣는다 (TLS는 nginx가, 그 바깥은
// Cloudflare가 종료). 즉:
//   local-proxy ──HTTPS──▶ Cloudflare(오렌지구름) ──▶ VPS :443 nginx ──▶ http://127.0.0.1:8080 (이 프로세스)
// 이러면 이 프로세스는 자체 인증서가 필요 없다.
//
// 보안 요점:
//  - PROXY_SECRET 복호화 성공 = 인증. 아무 봉투나 복호화 안 되면 거절([REJECT]).
//  - nonce+ts로 재전송/오래된 요청 차단 (local과 동일한 3분 창).
//  - 목적지 호스트 화이트리스트 — 오픈 프록시가 되지 않도록 anthropic/claude만 중계.
//  - 업스트림(진짜 Anthropic) 쪽 TLS 검증은 "켠다" (기본값). local은 카페 회선 때문에
//    바깥 TLS 검증을 끄지만, 내용물의 진위는 결국 이 서버가 진짜 인증서로 검증함으로써 지킨다.

const http = require('http');
const https = require('https');
const tls = require('tls');
const fs = require('fs');
const crypto = require('crypto');
const { URL } = require('url');
const { StringDecoder } = require('string_decoder');

// ===== 설정 =====
const BIND_ADDR = process.env.BIND_ADDR || '127.0.0.1';
const LOCAL_PORT = Number(process.env.PORT || 8080);
// ★ local-proxy.js의 PROXY_SECRET과 반드시 동일한 값. (배포 시 양쪽 다 새 값으로 교체 권장)
const SHARED_SECRET = process.env.PROXY_SECRET || 'KYsNBH8qIut+JahlEoMZAhVJYVBJNqB/H17XtD6JumLiBj7Uul/mVNlSd3Cbq7WT';
// 중계를 허용할 목적지. 여기 없는 호스트로는 중계하지 않는다 (오픈 프록시 방지).
const ALLOW_SUFFIX = ['.anthropic.com', '.claude.ai'];
const ALLOW_EXACT = ['anthropic.com', 'claude.ai'];
const MAX_BODY = 25 * 1024 * 1024;              // 요청 봉투 최대 크기
const REPLAY_WINDOW_MS = 3 * 60 * 1000;         // local과 동일: 3분

// ---- 접속 토큰 게이트 (step4, 도메인별) ----
// auth-server 가 로그인 성공 시 발급한 24시간 토큰을, 중계 요청 때 헤더로 함께 받는다.
// "토큰이 필요한 프런트 도메인"으로 들어온 요청만 유효 토큰을 요구한다.
//   - typingcheck.work 로 들어온 요청 → 토큰 필요
//   - dev-assist.com 로 들어온 요청   → 토큰 불필요(기존대로 통과)
// 프런트 도메인은 nginx 가 넘긴 X-Front-Domain(없으면 Host) 헤더로 판별한다.
//   CODES_FILE             : auth-server 가 쓰는 "유효 토큰 투영" 파일(해시+만료). 읽기만.
//   TOKEN_REQUIRED_DOMAINS : 토큰을 요구할 프런트 도메인(쉼표구분). 기본 typingcheck.work.
//   REQUIRE_ACCESS_TOKEN   : '1'=대상 도메인에서 유효 토큰 없으면 거절(ENFORCE). 기본 '0'=로그만 남기고 통과.
//   ACCESS_TOKEN_HEADER    : 토큰을 담는 헤더 이름(기본 x-access-token).
const CODES_FILE = process.env.CODES_FILE || '/var/lib/claude-auth/active-codes.json';
const ENFORCE = process.env.REQUIRE_ACCESS_TOKEN === '1';
const TOKEN_REQUIRED_DOMAINS = new Set(
    (process.env.TOKEN_REQUIRED_DOMAINS || 'typingcheck.work')
        .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
const ACCESS_TOKEN_HEADER = (process.env.ACCESS_TOKEN_HEADER || 'x-access-token').toLowerCase();
const FRONT_DOMAIN_HEADER = 'x-front-domain';
// ================

// 토큰 표준화 + 해시는 store.js 와 "반드시" 동일해야 한다(대문자화, 공백/하이픈 제거, O→0, I/L→1).
function normalizeToken(raw) {
    return String(raw || '').toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
}
let tokenCache = { mtime: 0, map: {} };
function loadTokens() {
    try {
        const st = fs.statSync(CODES_FILE);
        if (st.mtimeMs !== tokenCache.mtime) {
            const j = JSON.parse(fs.readFileSync(CODES_FILE, 'utf8'));
            tokenCache = { mtime: st.mtimeMs, map: (j && j.codes) || {} };
        }
    } catch (e) {
        tokenCache = { mtime: 0, map: {} };
    }
    return tokenCache.map;
}
function checkAccessToken(rawToken) {
    if (!rawToken) return null;
    const hash = crypto.createHash('sha256').update(normalizeToken(rawToken), 'utf8').digest('hex');
    const rec = loadTokens()[hash];
    if (!rec || rec.exp <= Date.now()) return null;
    return { email: rec.email, exp: rec.exp };
}
// 요청이 들어온 프런트 도메인(typingcheck.work / dev-assist.com). nginx 가 넘긴 헤더로 판별.
function frontDomainOf(req) {
    const h = req.headers[FRONT_DOMAIN_HEADER] || req.headers.host || '';
    return String(h).split(':')[0].toLowerCase();
}
// true=통과, false=거절. 토큰 불필요 도메인(dev-assist)은 조용히 통과.
function accessGateOk(rawToken, frontDomain, tag) {
    if (!TOKEN_REQUIRED_DOMAINS.has(frontDomain)) return true; // 토큰 불필요 도메인
    const v = checkAccessToken(rawToken);
    if (v) {
        if (process.env.VERBOSE === '1') console.log(`[TOKEN OK] ${v.email} @${frontDomain} — ${tag}`);
        return true;
    }
    if (ENFORCE) { console.error(`[TOKEN REJECT] 유효 토큰 없음 @${frontDomain} — ${tag}`); return false; }
    console.error(`[TOKEN WARN] 유효 토큰 없음(ENFORCE=0, 통과) @${frontDomain} — ${tag}`);
    return true;
}

// 모든 로그 앞에 로컬 시각 — local-proxy.js 로그와 시각으로 대조하기 위함.
function ts() {
    const d = new Date();
    const p = (n, w = 2) => String(n).padStart(w, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
           `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}
{
    const origLog = console.log.bind(console);
    const origError = console.error.bind(console);
    console.log = (...args) => origLog(ts(), ...args);
    console.error = (...args) => origError(ts(), ...args);
}

const ALGORITHM = 'aes-256-gcm';
const KEY = crypto.scryptSync(SHARED_SECRET, 'claude-proxy-salt', 32);

// ---- 암호화/복호화 (local-proxy.js와 동일) ----
function encrypt(text, aad) {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv(ALGORITHM, KEY, iv);
    if (aad) cipher.setAAD(Buffer.from(aad, 'utf8'));
    let encrypted = cipher.update(text, 'utf8');
    encrypted = Buffer.concat([encrypted, cipher.final()]);
    const authTag = cipher.getAuthTag();
    return Buffer.concat([iv, authTag, encrypted]).toString('base64');
}
function decrypt(base64Data, aad) {
    const data = Buffer.from(base64Data, 'base64');
    const iv = data.subarray(0, 16);
    const authTag = data.subarray(16, 32);
    const encrypted = data.subarray(32);
    const decipher = crypto.createDecipheriv(ALGORITHM, KEY, iv);
    if (aad) decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(authTag);
    let decrypted = decipher.update(encrypted, null, 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
}

// ---- aad 문맥 이름 (local-proxy.js와 동일) ----
const AAD_REQ = 'pxy-v2:req';
const AAD_WS_META = 'pxy-v2:ws-meta';
const aadRes = (nonce) => `pxy-v2:res:${nonce}`;
const aadSse = (nonce, seq) => `pxy-v2:sse:${nonce}:${seq}`;
const aadWs = (nonce, dir, seq) => `pxy-v2:ws:${nonce}:${dir}:${seq}`;

// ---- 재전송 방지 ----
// 같은 nonce는 두 번 안 받고, 현재 시각과 3분 넘게 벌어진 ts도 안 받는다.
const seenNonces = new Map(); // nonce -> 만료 시각(ms)
function replayOk(nonce, tsMs) {
    const now = Date.now();
    if (typeof tsMs !== 'number' || Math.abs(now - tsMs) > REPLAY_WINDOW_MS) return false;
    if (!nonce || seenNonces.has(nonce)) return false;
    seenNonces.set(nonce, now + REPLAY_WINDOW_MS);
    return true;
}
setInterval(() => {
    const now = Date.now();
    for (const [k, v] of seenNonces) if (v < now) seenNonces.delete(k);
}, 60000).unref();

function hostAllowed(hostHeader) {
    if (!hostHeader) return false;
    const host = String(hostHeader).split(':')[0].toLowerCase();
    if (ALLOW_EXACT.includes(host)) return true;
    return ALLOW_SUFFIX.some(s => host.endsWith(s));
}

// local-proxy.js와 동일: UTF-8 텍스트로 깨짐 없이 왕복되면 텍스트로, 아니면 base64로.
function isUtf8Text(buf) {
    if (buf.length === 0) return true;
    return Buffer.compare(Buffer.from(buf.toString('utf8'), 'utf8'), buf) === 0;
}

function reject(res, code, why) {
    console.error(`[REJECT] ${code} — ${why}`);
    if (!res.headersSent) res.writeHead(code, { 'Content-Type': 'application/json' });
    try { res.end(JSON.stringify({ error: why })); } catch (e) { /* ignore */ }
}

// ===== HTTP 요청 중계 =====
function handler(req, res) {
    res.on('error', () => {});

    // 헬스체크/기타 GET 은 가볍게 200.
    if (req.method !== 'POST') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end('ok');
    }

    const body = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY) tooBig = true;
        else body.push(c);
    });
    req.on('end', () => {
        if (tooBig) return reject(res, 413, 'request body too large');

        let payload;
        try {
            const outer = JSON.parse(Buffer.concat(body).toString('utf8'));
            payload = JSON.parse(decrypt(outer.data, AAD_REQ));
        } catch (e) {
            // 복호화 실패 = 시크릿 불일치거나 위조. 암호화 안 된 응답을 주면 local이 거절 로그를 남긴다.
            return reject(res, 400, 'payload decrypt failed');
        }

        const { method, path, headers, body: innerBody, bodyEncoding, ts: tsMs, nonce } = payload;
        if (!replayOk(nonce, tsMs)) return reject(res, 403, 'replay or stale timestamp');

        const hostHeader = headers && headers.host;
        if (!hostAllowed(hostHeader)) return reject(res, 403, `host not allowed: ${hostHeader}`);

        // 접속 토큰 게이트(도메인별): 봉투 안 authCode(local-proxy가 쓰는 필드) 우선,
        // 그 외 외부 헤더(x-access-token)나 accessToken 도 허용.
        const accessToken = payload.authCode || req.headers[ACCESS_TOKEN_HEADER] ||
            payload.accessToken || (headers && headers[ACCESS_TOKEN_HEADER]);
        if (!accessGateOk(accessToken, frontDomainOf(req), `${method} ${hostHeader}${path}`)) {
            return reject(res, 401, 'invalid or missing access token');
        }

        const rawBody = bodyEncoding === 'base64'
            ? Buffer.from(innerBody || '', 'base64')
            : Buffer.from(innerBody || '', 'utf8');

        // 업스트림으로 보낼 헤더 정리: content-length는 우리가 보내는 바디에 맞춰 다시 세팅,
        // connection 류는 https.request가 알아서 관리하므로 제거.
        const upHeaders = { ...headers };
        delete upHeaders['content-length'];
        delete upHeaders['connection'];
        delete upHeaders['proxy-connection'];
        if (rawBody.length) upHeaders['content-length'] = String(rawBody.length);

        const hostname = String(hostHeader).split(':')[0];
        const reqTag = `${method} ${hostHeader}${path}`;

        const upReq = https.request({
            hostname,
            port: 443,
            path,
            method,
            headers: upHeaders,
            servername: hostname,
        }, (upRes) => {
            const isStreaming = upRes.headers['content-type']?.includes('text/event-stream');

            if (isStreaming) {
                if (!res.headersSent) {
                    res.writeHead(200, {
                        'Content-Type': 'text/event-stream',
                        'Cache-Control': 'no-cache',
                        'Connection': 'keep-alive',
                    });
                }
                // 업스트림 SSE를 줄 단위로 끊어, 각 줄(event:/data:)을 순번 aad로 암호화해
                // "data: <암호문>" 한 줄씩 보낸다. 빈 줄(이벤트 구분)은 보내지 않는다 — local이
                // 복호화한 줄이 "event: "로 시작하는지로 구분자를 알아서 재구성한다.
                let seq = 0;
                const dec = new StringDecoder('utf8');
                let buffer = '';
                const safeWrite = (s) => {
                    if (res.writableEnded || res.destroyed) return;
                    try { res.write(s); } catch (e) { /* ignore */ }
                };
                const sendLine = (orig) => {
                    const line = orig.replace(/\r$/, '');
                    if (line === '') return;
                    safeWrite(`data: ${encrypt(line, aadSse(nonce, seq++))}\n`);
                };
                upRes.on('data', (chunk) => {
                    if (res.writableEnded || res.destroyed) { upReq.destroy(); return; }
                    buffer += dec.write(chunk);
                    const lines = buffer.split('\n');
                    buffer = lines.pop();
                    for (const l of lines) sendLine(l);
                });
                upRes.on('end', () => {
                    buffer += dec.end();
                    if (buffer) sendLine(buffer);
                    if (!res.writableEnded && !res.destroyed) { try { res.end(); } catch (e) {} }
                });
                upRes.on('error', (e) => {
                    console.error(`[STREAM ERR] ${reqTag} | ${e.message}`);
                    if (!res.writableEnded && !res.destroyed) { try { res.end(); } catch (_) {} }
                });
            } else {
                const chunks = [];
                upRes.on('data', (c) => chunks.push(c));
                upRes.on('end', () => {
                    if (res.writableEnded || res.destroyed) return;
                    const bodyBuf = Buffer.concat(chunks);
                    const bodyIsText = isUtf8Text(bodyBuf);
                    const respHeaders = { ...upRes.headers };
                    // 우리는 바디 전체를 한 번에 돌려주므로 청크 전송 헤더는 뺀다 (content-length는 유지).
                    delete respHeaders['transfer-encoding'];
                    const envelope = JSON.stringify({
                        statusCode: upRes.statusCode,
                        headers: respHeaders,
                        body: bodyIsText ? bodyBuf.toString('utf8') : bodyBuf.toString('base64'),
                        bodyEncoding: bodyIsText ? 'utf8' : 'base64',
                    });
                    const cipher = encrypt(envelope, aadRes(nonce));
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ encrypted: true, data: cipher }));
                });
                upRes.on('error', (e) => {
                    console.error(`[RESP ERR] ${reqTag} | ${e.message}`);
                    if (!res.headersSent) res.writeHead(502);
                    if (!res.writableEnded && !res.destroyed) { try { res.end(); } catch (_) {} }
                });
            }
        });

        upReq.on('error', (e) => {
            console.error(`[UPSTREAM ERR] ${reqTag} | ${e.message}`);
            if (!res.headersSent) {
                res.writeHead(502, { 'Content-Type': 'application/json' });
                try { res.end(JSON.stringify({ error: 'upstream connection failed' })); } catch (_) {}
            } else {
                try { res.end(); } catch (_) {}
            }
        });
        // 클라이언트(=local→Cloudflare→nginx)가 끊으면 업스트림도 정리
        res.on('close', () => { if (!upReq.destroyed) upReq.destroy(); });

        if (rawBody.length) upReq.write(rawBody);
        upReq.end();
        console.log(`[REQ] ${reqTag}`);
    });
}

// ===== WebSocket 터널 =====
// local이 GET /ws-tunnel (Upgrade: websocket)로 연결하고, 그 안에 암호화 프레임으로 앱↔업스트림의
// 원시 바이트를 나른다. 우리는 복호화한 바이트를 업스트림(host:443) 원시 TLS 소켓에 그대로 쓰고,
// 업스트림에서 온 바이트를 암호화해 돌려준다 — 내부 WebSocket 내용은 들여다보지 않는 투명 중계.
const WS_GUID = '258EAFA5-E914-47DA-95CA-5AB0DC85B11F';
const WS = { CONT: 0x0, TEXT: 0x1, BIN: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa };

function wsAcceptKey(key) {
    return crypto.createHash('sha1').update(String(key) + WS_GUID).digest('base64');
}

// WebSocket 프레임 한 개 생성. mask=true면 마스킹(클라이언트→서버 방향에서 필수).
function wsEncodeFrame(opcode, payload, mask) {
    const len = payload.length;
    let header;
    if (len < 126) {
        header = Buffer.alloc(2);
        header[1] = len;
    } else if (len < 65536) {
        header = Buffer.alloc(4);
        header[1] = 126;
        header.writeUInt16BE(len, 2);
    } else {
        header = Buffer.alloc(10);
        header[1] = 127;
        header.writeUInt32BE(0, 2);
        header.writeUInt32BE(len, 6);
    }
    header[0] = 0x80 | opcode;
    if (!mask) return Buffer.concat([header, payload]);
    header[1] |= 0x80;
    const mk = crypto.randomBytes(4);
    const masked = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mk[i & 3];
    return Buffer.concat([header, mk, masked]);
}

// 들어오는 바이트를 모아 WebSocket 프레임 단위로 꺼낸다 (조각난 메시지도 이어 붙임).
function makeWsParser(handlers) {
    let buf = Buffer.alloc(0);
    let fragOpcode = 0;
    let fragParts = [];
    let failed = false;
    return (chunk) => {
        if (failed) return;
        buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
        try {
            for (;;) {
                if (buf.length < 2) return;
                const fin = (buf[0] & 0x80) !== 0;
                const opcode = buf[0] & 0x0f;
                const masked = (buf[1] & 0x80) !== 0;
                let len = buf[1] & 0x7f;
                let off = 2;
                if (len === 126) {
                    if (buf.length < 4) return;
                    len = buf.readUInt16BE(2); off = 4;
                } else if (len === 127) {
                    if (buf.length < 10) return;
                    if (buf.readUInt32BE(2) !== 0) throw new Error('프레임이 너무 큼');
                    len = buf.readUInt32BE(6); off = 10;
                }
                if (len > 16 * 1024 * 1024) throw new Error(`프레임이 너무 큼 (${len})`);
                let mk = null;
                if (masked) {
                    if (buf.length < off + 4) return;
                    mk = buf.subarray(off, off + 4); off += 4;
                }
                if (buf.length < off + len) return;
                const payload = Buffer.from(buf.subarray(off, off + len));
                if (mk) for (let i = 0; i < len; i++) payload[i] ^= mk[i & 3];
                buf = buf.subarray(off + len);

                if (opcode === WS.PING) { handlers.onPing(payload); continue; }
                if (opcode === WS.PONG) continue;
                if (opcode === WS.CLOSE) { handlers.onClose(); return; }

                if (opcode === WS.CONT) {
                    fragParts.push(payload);
                    if (fin) { const full = Buffer.concat(fragParts); fragParts = []; handlers.onMessage(full, fragOpcode); }
                } else if (fin) {
                    handlers.onMessage(payload, opcode);
                } else {
                    fragOpcode = opcode;
                    fragParts = [payload];
                }
            }
        } catch (e) {
            failed = true;
            handlers.onError(e);
        }
    };
}

// 터널 프레임 암호화 (local-proxy.js와 동일): [IV 12][태그 16][암호문]
function encryptFrameRaw(plain, aad) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv(ALGORITHM, KEY, iv);
    cipher.setAAD(Buffer.from(aad, 'utf8'));
    const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ct]);
}
function decryptFrameRaw(frame, aad) {
    const iv = frame.subarray(0, 12);
    const tag = frame.subarray(12, 28);
    const ct = frame.subarray(28);
    const decipher = crypto.createDecipheriv(ALGORITHM, KEY, iv);
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]);
}

function handleUpgrade(req, clientSocket, head) {
    clientSocket.on('error', () => {});

    if (req.url !== '/ws-tunnel') {
        try { clientSocket.write('HTTP/1.1 404 Not Found\r\n\r\n'); } catch (e) {}
        return clientSocket.destroy();
    }

    // 목적지/인증 메타 복호화 = 인증. 복호화 실패면 시크릿 불일치/위조.
    let meta;
    try {
        meta = JSON.parse(decrypt(req.headers['x-pxy-meta'], AAD_WS_META));
    } catch (e) {
        console.error('[WS REJECT] meta decrypt failed');
        try { clientSocket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); } catch (_) {}
        return clientSocket.destroy();
    }
    const { host, ts: tsMs, nonce } = meta;
    if (!replayOk(nonce, tsMs) || !hostAllowed(host)) {
        console.error(`[WS REJECT] replay/stale or host not allowed: ${host}`);
        try { clientSocket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); } catch (_) {}
        return clientSocket.destroy();
    }

    // 접속 토큰 게이트(도메인별): 메타 안 authCode(local-proxy가 쓰는 필드) 우선, 외부 헤더도 허용.
    const wsToken = meta.authCode || req.headers[ACCESS_TOKEN_HEADER] || meta.accessToken;
    if (!accessGateOk(wsToken, frontDomainOf(req), `WS ${host}`)) {
        try { clientSocket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); } catch (_) {}
        return clientSocket.destroy();
    }

    const tag = `WS ${host}${req.url}`;
    const startedAt = Date.now();
    let c2sSeq = 0, s2cSeq = 0, closed = false, pingTimer = null;

    // local이 wsKey로 Sec-WebSocket-Accept를 검증하므로 정확히 계산해 돌려준다.
    const accept = wsAcceptKey(req.headers['sec-websocket-key']);
    clientSocket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    const hostname = String(host).split(':')[0];
    // 업스트림(진짜 Anthropic)으로 원시 TLS 소켓. 첫 c2s 프레임이 앱의 원래 업그레이드 요청
    // 바이트이므로, 그대로 써주면 업스트림과 진짜 WebSocket 핸드셰이크가 이뤄진다.
    const upstream = tls.connect({ host: hostname, port: 443, servername: hostname });

    const closeAll = (why, isError) => {
        if (closed) return;
        closed = true;
        if (pingTimer) clearInterval(pingTimer);
        if (isError) {
            const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
            console.error(`[WS ERR] ${tag} | ${why} (${elapsed}초)`);
        }
        try { clientSocket.destroy(); } catch (e) {}
        try { upstream.destroy(); } catch (e) {}
    };

    upstream.on('error', (e) => closeAll(`업스트림 연결 실패: ${e.message}`, true));

    upstream.on('secureConnect', () => {
        upstream.setNoDelay(true);
        upstream.setKeepAlive(true, 30000);

        // local → remote (마스킹된 프레임): 복호화해서 업스트림에 raw write
        const decode = makeWsParser({
            onMessage: (payload) => {
                let plain;
                try {
                    plain = decryptFrameRaw(payload, aadWs(nonce, 'c2s', c2sSeq++));
                } catch (e) {
                    return closeAll(`c2s 프레임 복호화 실패(위조·재전송·순서 의심): ${e.message}`, true);
                }
                if (!upstream.destroyed) upstream.write(plain);
            },
            onPing: (p) => { if (!clientSocket.destroyed) clientSocket.write(wsEncodeFrame(WS.PONG, p, false)); },
            onClose: () => closeAll(),
            onError: (e) => closeAll(`WebSocket 프레임 오류: ${e.message}`, true),
        });
        if (head && head.length) decode(head);
        clientSocket.on('data', decode);

        // 업스트림 → local: 원시 바이트를 암호화해 unmasked BIN 프레임으로
        upstream.on('data', (chunk) => {
            if (clientSocket.destroyed) return;
            try {
                clientSocket.write(wsEncodeFrame(WS.BIN, encryptFrameRaw(chunk, aadWs(nonce, 's2c', s2cSeq++)), false));
            } catch (e) { closeAll(`클라이언트 쓰기 실패: ${e.message}`, true); }
        });
        upstream.on('close', () => closeAll());

        // local도 20초마다 ping을 보내지만, 조용한 구간 대비 이쪽에서도 보낸다.
        pingTimer = setInterval(() => {
            if (clientSocket.destroyed) return clearInterval(pingTimer);
            try { clientSocket.write(wsEncodeFrame(WS.PING, Buffer.alloc(0), false)); } catch (e) {}
        }, 20000);

        if (process.env.VERBOSE === '1') console.log(`[WS] ${tag} 터널 연결됨`);
    });

    clientSocket.on('close', () => closeAll());
}

// ===== 서버 기동 =====
const server = http.createServer(handler);
server.on('upgrade', handleUpgrade);
server.on('clientError', (e, socket) => {
    if (socket && !socket.destroyed) socket.destroy();
});
process.on('uncaughtException', (e) => {
    console.error('[FATAL] uncaughtException (프록시는 계속 실행됨):', e && e.stack ? e.stack : e);
});
process.on('unhandledRejection', (e) => {
    console.error('[FATAL] unhandledRejection (프록시는 계속 실행됨):', e);
});

server.listen(LOCAL_PORT, BIND_ADDR, () => {
    console.log(`[Remote Proxy] HTTP listening on ${BIND_ADDR}:${LOCAL_PORT}`);
    console.log(`[Remote Proxy] 허용 호스트: ${[...ALLOW_EXACT, ...ALLOW_SUFFIX].join(', ')}`);
    console.log(`[Remote Proxy] 접속 토큰 게이트: ENFORCE=${ENFORCE ? 'ON' : 'OFF'}  토큰필요도메인=[${[...TOKEN_REQUIRED_DOMAINS].join(', ')}]  CODES_FILE=${CODES_FILE}`);
    console.log('[Remote Proxy] 앞단에 nginx(TLS) + Cloudflare(오렌지구름)를 두는 전제.');
});
