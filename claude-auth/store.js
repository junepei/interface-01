// store.js — 사용자/토큰 저장소 (SQLite / better-sqlite3 기반).
//
// 설계 요점
//   - 회원 정보는 SQLite 한 파일(AUTH_DB)에 저장한다. typingcheck.work 와 dev-assist.com 은
//     같은 auth-server + 같은 DB 를 쓰므로 "회원 정보가 자동으로 공유"된다.
//   - 회원은 등급(role)을 가진다:  super > admin > pro > free  (숫자 level 로도 비교 가능)
//     · super : 슈퍼 계정(최고 권한). byacjo@gmail.com 이 여기에 해당.
//     · free  : 신규 가입 기본 등급.
//   - 로그인에 성공하면 24시간 TTL "접속 토큰"을 발급해 등록된 이메일로 보낸다(auth-server + mailer).
//     토큰 평문은 DB·로그 어디에도 저장하지 않는다. sha256(normalize(token)) 해시만 남긴다.
//   - remote-proxy(중계서버)가 읽을 수 있도록, 지금 유효한 토큰만 추려 CODES_FILE(0644, 해시+만료)로
//     투영(projection)한다. 중계서버는 요청 헤더의 토큰을 같은 방식으로 sha256 해서 이 파일과 맞춰본다.
//
// 환경변수
//   AUTH_DB    : SQLite 파일 경로 (기본 ./auth.db). auth-server 와 manage.js 가 동일하게 맞춰야 한다.
//   CODES_FILE : 유효 토큰 투영 파일 (기본 ./active-codes.json). remote-proxy 가 읽는다.
//   CODE_TTL_MS: 토큰 수명(ms). 기본 24시간.
//   MIGRATE_JSON : (선택) 예전 JSON DB 경로. users 테이블이 비어 있을 때 한 번 가져온다.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');

const AUTH_DB = process.env.AUTH_DB || path.join(__dirname, 'auth.db');
const CODES_FILE = process.env.CODES_FILE || path.join(__dirname, 'active-codes.json');
const CODE_TTL_MS = Number(process.env.CODE_TTL_MS || 24 * 60 * 60 * 1000); // 기본 24시간

// ---- 등급(role) 정의 ----
const ROLES = { super: 100, admin: 50, pro: 10, free: 1 };
function levelOf(role) { return ROLES[role] != null ? ROLES[role] : ROLES.free; }
function normalizeRole(role) {
    const r = String(role || 'free').toLowerCase().trim();
    return ROLES[r] != null ? r : 'free';
}

// ---- Crockford Base32 토큰 (헷갈리는 I,L,O,U 제외 → 손으로 옮겨 적기 좋다) ----
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_LEN = 12; // 12자 ≈ 60비트. sha256 역산(무차별 대입) 사실상 불가.

function normalizeCode(raw) {
    return String(raw || '')
        .toUpperCase()
        .replace(/[\s-]/g, '')
        .replace(/O/g, '0')
        .replace(/[IL]/g, '1');
}
function generateCode() {
    const bytes = crypto.randomBytes(CODE_LEN);
    let out = '';
    for (let i = 0; i < CODE_LEN; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
    return out;
}
function prettyCode(code) {
    return code.replace(/(.{4})/g, '$1-').replace(/-$/, '');
}
function sha256(s) {
    return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

// ---- 비밀번호 해시 (scrypt + per-user salt) ----
function hashPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(password, salt, 64).toString('hex');
    return `scrypt$${salt}$${hash}`;
}
function verifyPassword(password, stored) {
    try {
        const [algo, salt, hash] = String(stored).split('$');
        if (algo !== 'scrypt') return false;
        const got = crypto.scryptSync(password, salt, 64);
        const want = Buffer.from(hash, 'hex');
        return got.length === want.length && crypto.timingSafeEqual(got, want);
    } catch (e) {
        return false;
    }
}

// ---- DB 열기 + 스키마 ----
fs.mkdirSync(path.dirname(AUTH_DB), { recursive: true });
const db = new Database(AUTH_DB);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  email      TEXT PRIMARY KEY,
  pass       TEXT NOT NULL,
  role       TEXT NOT NULL DEFAULT 'free',
  level      INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tokens (
  token_hash TEXT PRIMARY KEY,
  email      TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  exp        INTEGER NOT NULL,
  revoked    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_tokens_email ON tokens(email);
CREATE INDEX IF NOT EXISTS idx_tokens_exp   ON tokens(exp);
`);
try { fs.chmodSync(AUTH_DB, 0o600); } catch (e) { /* 소유자/권한은 systemd 가 관리 */ }

// ---- 예전 JSON DB 가 있으면 1회 가져오기(users 테이블이 비었을 때만) ----
(function migrateFromJsonOnce() {
    const count = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
    if (count > 0) return;
    const jsonPath = process.env.MIGRATE_JSON ||
        path.join(path.dirname(AUTH_DB), 'auth-db.json');
    if (!fs.existsSync(jsonPath)) return;
    try {
        const old = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
        const now = Date.now();
        const ins = db.prepare(
            `INSERT OR IGNORE INTO users (email, pass, role, level, created_at, updated_at)
             VALUES (@email, @pass, @role, @level, @created_at, @updated_at)`);
        const tx = db.transaction((users) => {
            for (const u of users) {
                const role = normalizeRole(u.role);
                ins.run({
                    email: String(u.email).toLowerCase().trim(),
                    pass: u.pass,
                    role,
                    level: levelOf(role),
                    created_at: u.createdAt || now,
                    updated_at: now,
                });
            }
        });
        tx(Object.values(old.users || {}));
        console.log(`[store] 예전 JSON DB 에서 사용자 ${Object.keys(old.users || {}).length}명 가져옴: ${jsonPath}`);
    } catch (e) {
        console.error('[store] JSON 마이그레이션 실패:', e.message);
    }
})();

// ---- 원자적 파일 쓰기(투영 파일용) ----
function writeFileAtomic(file, data, mode) {
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.tmp`);
    fs.writeFileSync(tmp, data, { mode: mode || 0o644 });
    fs.renameSync(tmp, file);
    if (mode) { try { fs.chmodSync(file, mode); } catch (e) {} }
}

// 지금 유효한 토큰만 remote-proxy 가 읽을 파일로 투영(sha256 해시 + 이메일 + 만료).
function projectActiveCodes() {
    const now = Date.now();
    const rows = db.prepare(
        'SELECT token_hash, email, exp FROM tokens WHERE revoked = 0 AND exp > ?').all(now);
    const active = {};
    for (const r of rows) active[r.token_hash] = { email: r.email, exp: r.exp };
    writeFileAtomic(CODES_FILE, JSON.stringify({ updatedAt: now, codes: active }), 0o644);
    return active;
}

function pruneTokens() {
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    db.prepare('DELETE FROM tokens WHERE revoked = 1 OR exp <= ?').run(cutoff);
}

function rowToUser(r) {
    if (!r) return null;
    return { email: r.email, pass: r.pass, role: r.role, level: r.level,
             createdAt: r.created_at, updatedAt: r.updated_at };
}

// ===== 공개 API =====
const Store = {
    AUTH_DB, CODES_FILE, CODE_TTL_MS, ROLES,
    normalizeCode, generateCode, prettyCode, sha256, levelOf, normalizeRole,

    getUser(email) {
        const r = db.prepare('SELECT * FROM users WHERE email = ?')
            .get(String(email).toLowerCase().trim());
        return rowToUser(r);
    },

    addUser(email, password, role = 'free') {
        email = String(email).toLowerCase().trim();
        if (!email.includes('@')) throw new Error('이메일 형식이 아닙니다');
        if (!password || password.length < 8) throw new Error('비밀번호는 8자 이상이어야 합니다');
        if (this.getUser(email)) throw new Error('이미 있는 사용자입니다');
        const now = Date.now();
        const r = normalizeRole(role);
        db.prepare(
            `INSERT INTO users (email, pass, role, level, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)`
        ).run(email, hashPassword(password), r, levelOf(r), now, now);
        return this.getUser(email);
    },

    // 있으면 비밀번호/등급만 갱신, 없으면 생성. (슈퍼 계정 시드에 편리)
    upsertUser(email, password, role = 'free') {
        email = String(email).toLowerCase().trim();
        const existing = this.getUser(email);
        if (!existing) return this.addUser(email, password, role);
        if (password) this.setPassword(email, password);
        this.setRole(email, role);
        return this.getUser(email);
    },

    setPassword(email, password) {
        email = String(email).toLowerCase().trim();
        if (!this.getUser(email)) throw new Error('없는 사용자입니다');
        if (!password || password.length < 8) throw new Error('비밀번호는 8자 이상이어야 합니다');
        db.prepare('UPDATE users SET pass = ?, updated_at = ? WHERE email = ?')
            .run(hashPassword(password), Date.now(), email);
    },

    setRole(email, role) {
        email = String(email).toLowerCase().trim();
        if (!this.getUser(email)) throw new Error('없는 사용자입니다');
        const r = normalizeRole(role);
        db.prepare('UPDATE users SET role = ?, level = ?, updated_at = ? WHERE email = ?')
            .run(r, levelOf(r), Date.now(), email);
        return r;
    },

    deleteUser(email) {
        email = String(email).toLowerCase().trim();
        const existed = !!this.getUser(email);
        const tx = db.transaction(() => {
            db.prepare('UPDATE tokens SET revoked = 1 WHERE email = ?').run(email);
            db.prepare('DELETE FROM users WHERE email = ?').run(email);
        });
        tx();
        projectActiveCodes();
        return existed;
    },

    listUsers() {
        return db.prepare('SELECT * FROM users ORDER BY level DESC, created_at ASC')
            .all().map(rowToUser);
    },

    verifyLogin(email, password) {
        const u = this.getUser(email);
        if (!u) return false;
        return verifyPassword(password, u.pass);
    },

    // 로그인 성공 시: 새 토큰 발급 + 같은 사용자의 기존 토큰 폐기(1인 1토큰).
    // 평문 토큰(메일로 보낼 값)과 보기 좋은 형태를 돌려준다.
    issueCode(email, { ttlMs } = {}) {
        email = String(email).toLowerCase().trim();
        if (!this.getUser(email)) throw new Error('없는 사용자입니다');
        const code = generateCode();
        const hash = sha256(normalizeCode(code));
        const now = Date.now();
        const exp = now + (ttlMs || CODE_TTL_MS);
        const tx = db.transaction(() => {
            db.prepare('UPDATE tokens SET revoked = 1 WHERE email = ? AND revoked = 0').run(email);
            db.prepare(
                `INSERT INTO tokens (token_hash, email, created_at, exp, revoked)
                 VALUES (?, ?, ?, ?, 0)`).run(hash, email, now, exp);
        });
        tx();
        pruneTokens();
        projectActiveCodes();
        return { code, pretty: prettyCode(code), exp };
    },

    // 토큰 검증(관리/디버그용 — 실제 중계 검증은 remote-proxy 가 CODES_FILE 로 직접 한다).
    checkCode(rawCode) {
        const hash = sha256(normalizeCode(rawCode));
        const r = db.prepare(
            'SELECT email, exp FROM tokens WHERE token_hash = ? AND revoked = 0 AND exp > ?')
            .get(hash, Date.now());
        return r ? { email: r.email, exp: r.exp } : null;
    },

    revokeAll(email) {
        email = email ? String(email).toLowerCase().trim() : null;
        const info = email
            ? db.prepare('UPDATE tokens SET revoked = 1 WHERE email = ? AND revoked = 0').run(email)
            : db.prepare('UPDATE tokens SET revoked = 1 WHERE revoked = 0').run();
        projectActiveCodes();
        return info.changes;
    },

    listCodes() {
        const now = Date.now();
        return db.prepare('SELECT token_hash, email, created_at, exp, revoked FROM tokens ORDER BY created_at DESC')
            .all().map((r) => ({
                hash: r.token_hash.slice(0, 12) + '…',
                email: r.email,
                createdAt: r.created_at,
                exp: r.exp,
                active: !r.revoked && r.exp > now,
            }));
    },

    // 서비스 기동 때 한 번: 만료분 청소 + 투영 파일 최신화.
    refresh() {
        pruneTokens();
        return projectActiveCodes();
    },
};

module.exports = Store;
