// auth-server.js — 로그인 메인 페이지 + 코드 발급 API.
//
// nginx 뒤 127.0.0.1:8090 에서 HTTP로 듣는다(TLS는 nginx/Cloudflare가 종료).
//   GET  /            → Host에 맞는 테마의 로그인 페이지(typingcheck / dev-assist)
//   GET  /healthz     → ok
//   POST /auth/login  → {email, password} 검증 → 코드 발급 → 등록 이메일로 발송
//
// 로그인에 성공하면 "등록된 이메일"로 24시간짜리 접속 코드를 보낸다. 코드 평문은 HTTP 응답에
// 절대 싣지 않는다(메일로만). remote-proxy는 그 코드가 있어야 중계를 허용한다.

const http = require('http');
const fs = require('fs');
const path = require('path');
const Store = require('./store');
const Mailer = require('./mailer');

const BIND_ADDR = process.env.AUTH_BIND_ADDR || '127.0.0.1';
const PORT = Number(process.env.AUTH_PORT || 8090);
const PAGES_DIR = path.join(__dirname, 'pages');

// ---- 로그 앞에 로컬 시각 ----
function ts() {
    const d = new Date();
    const p = (n, w = 2) => String(n).padStart(w, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
           `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
{
    const L = console.log.bind(console), E = console.error.bind(console);
    console.log = (...a) => L(ts(), ...a);
    console.error = (...a) => E(ts(), ...a);
}

// ---- Host → 테마 선택 ----
function themeForHost(hostHeader) {
    const host = String(hostHeader || '').split(':')[0].toLowerCase();
    if (host.includes('dev-assist')) {
        return { file: 'dev-assist.html', brand: 'DevAssist' };
    }
    // 기본 + typingcheck
    return { file: 'typingcheck.html', brand: 'Typingcheck' };
}

// ---- 페이지 캐시(mtime 기반) ----
const pageCache = new Map(); // file -> { mtime, html }
function renderPage(file) {
    const full = path.join(PAGES_DIR, file);
    const st = fs.statSync(full);
    const cached = pageCache.get(file);
    if (cached && cached.mtime === st.mtimeMs) return cached.html;
    const html = fs.readFileSync(full, 'utf8');
    pageCache.set(file, { mtime: st.mtimeMs, html });
    return html;
}

// ---- 간단한 로그인 시도 제한(IP 기준, 메모리) ----
const attempts = new Map(); // ip -> { count, resetAt }
const RL_WINDOW_MS = 15 * 60 * 1000;
const RL_MAX = 10;
function rateLimited(ip) {
    const now = Date.now();
    let rec = attempts.get(ip);
    if (!rec || rec.resetAt < now) { rec = { count: 0, resetAt: now + RL_WINDOW_MS }; attempts.set(ip, rec); }
    rec.count++;
    return rec.count > RL_MAX;
}
setInterval(() => {
    const now = Date.now();
    for (const [k, v] of attempts) if (v.resetAt < now) attempts.delete(k);
}, 60000).unref();

function maskEmail(email) {
    const [u, d] = String(email).split('@');
    if (!d) return email;
    const head = u.length <= 2 ? u[0] : u.slice(0, 2);
    return `${head}${'*'.repeat(Math.max(1, u.length - head.length))}@${d}`;
}

function clientIp(req) {
    // nginx가 X-Real-IP / X-Forwarded-For 로 넘겨준다.
    return (req.headers['x-real-ip'] ||
            String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
            req.socket.remoteAddress || 'unknown');
}

function sendJson(res, code, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body);
}

function readBody(req, limit = 64 * 1024) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on('data', (c) => {
            size += c.length;
            if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
            chunks.push(c);
        });
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
    });
}

async function handleLogin(req, res) {
    const ip = clientIp(req);
    if (rateLimited(ip)) {
        console.error(`[LOGIN] 시도 과다 차단 ip=${ip}`);
        return sendJson(res, 429, { ok: false, message: '로그인 시도가 너무 많습니다. 잠시 후 다시 시도하세요.' });
    }

    let data;
    try {
        data = JSON.parse(await readBody(req));
    } catch (e) {
        return sendJson(res, 400, { ok: false, message: '잘못된 요청입니다.' });
    }
    const email = String(data.email || '').toLowerCase().trim();
    const password = String(data.password || '');
    if (!email || !password) {
        return sendJson(res, 400, { ok: false, message: '이메일과 비밀번호를 입력하세요.' });
    }

    // 계정 유무를 드러내지 않도록 실패 메시지는 항상 동일하게.
    if (!Store.verifyLogin(email, password)) {
        console.error(`[LOGIN] 실패 email=${email} ip=${ip}`);
        return sendJson(res, 401, { ok: false, message: '이메일 또는 비밀번호가 올바르지 않습니다.' });
    }

    const theme = themeForHost(req.headers.host);
    const hours = Math.round(Store.CODE_TTL_MS / 3600000);
    try {
        const { pretty } = Store.issueCode(email);
        await Mailer.sendCode(email, { brand: theme.brand, pretty, hours });
        console.log(`[LOGIN] 성공 + 코드 발송 email=${email} brand=${theme.brand} ip=${ip}`);
        return sendJson(res, 200, {
            ok: true,
            message: `접속 코드를 ${maskEmail(email)} 로 보냈습니다. 메일을 확인하세요.`,
            hours,
        });
    } catch (e) {
        console.error(`[LOGIN] 코드 발송 오류 email=${email}: ${e.message}`);
        return sendJson(res, 500, { ok: false, message: '코드 발송 중 오류가 발생했습니다. 잠시 후 다시 시도하세요.' });
    }
}

const server = http.createServer(async (req, res) => {
    try {
        const url = req.url.split('?')[0];

        if (req.method === 'GET' && url === '/healthz') {
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            return res.end('ok');
        }

        if (req.method === 'POST' && url === '/auth/login') {
            return await handleLogin(req, res);
        }

        // 로그인 페이지: / 또는 /login, 그 외 GET도 로그인 페이지로(SPA식 단일 페이지).
        if (req.method === 'GET') {
            const theme = themeForHost(req.headers.host);
            let html;
            try {
                html = renderPage(theme.file);
            } catch (e) {
                res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
                return res.end('page not found: ' + theme.file);
            }
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
            return res.end(html);
        }

        res.writeHead(405, { 'Content-Type': 'text/plain' });
        res.end('method not allowed');
    } catch (e) {
        console.error('[FATAL handler]', e && e.stack ? e.stack : e);
        if (!res.headersSent) res.writeHead(500);
        try { res.end('error'); } catch (_) {}
    }
});

process.on('uncaughtException', (e) => console.error('[FATAL] uncaughtException:', e && e.stack ? e.stack : e));
process.on('unhandledRejection', (e) => console.error('[FATAL] unhandledRejection:', e));

// 기동 시: 만료 코드 청소 + active-codes.json 최신화.
try {
    const active = Store.refresh();
    console.log(`[Auth] 활성 코드 ${Object.keys(active).length}개, CODES_FILE=${Store.CODES_FILE}`);
} catch (e) {
    console.error('[Auth] refresh 실패:', e.message);
}

server.listen(PORT, BIND_ADDR, () => {
    console.log(`[Auth] HTTP listening on ${BIND_ADDR}:${PORT}  (mailer=${Mailer.enabled ? 'SMTP' : 'CONSOLE'})`);
});
