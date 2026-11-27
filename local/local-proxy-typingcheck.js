#!/usr/bin/env node
// local-proxy-typingcheck.js
// ─ typingcheck.work 로만 중계하고, 접속 토큰을 반드시 실어 보내는 전용 런처.
//   원본 local-proxy-vultr.js 를 그대로 재사용한다(같은 폴더에 있어야 함). 원본은 수정하지 않는다.
//
// 토큰 넣는 법(편한 순서):
//   1) 같은 폴더의 access-token.txt 에 메일로 받은 토큰 한 줄 붙여넣기 → 다음부터 자동 사용
//   2) 파일이 없으면 실행 시 한 번 물어보고, 입력하면 access-token.txt 에 저장
//   3) 환경변수 AUTH_CODE 로 줘도 됨 (가장 우선)
//   토큰이 만료되면(중계가 401) 원본이 새 토큰을 다시 묻는다. 새로 받은 토큰은
//   access-token.txt 에 덮어써 두면 계속 편하게 쓸 수 있다.
//
// 실행:  node local-proxy-typingcheck.js
//   (관리자 hosts 설정 등 나머지는 원본과 동일 — 실행하면 안내가 출력된다)

const fs = require('fs');
const path = require('path');
const readline = require('readline');

// 원격을 typingcheck.work 로 고정 (원본은 REMOTE_PROXY_URLS 환경변수를 읽는다)
process.env.REMOTE_PROXY_URLS = process.env.REMOTE_PROXY_URLS || 'https://typingcheck.work';

const TOKEN_FILE = path.join(__dirname, 'access-token.txt');
function loadToken() { try { return fs.readFileSync(TOKEN_FILE, 'utf8').trim(); } catch (e) { return ''; } }
function saveToken(t) { try { fs.writeFileSync(TOKEN_FILE, t + '\n', { mode: 0o600 }); } catch (e) {} }

function promptToken() {
    return new Promise((resolve) => {
        if (!process.stdin.isTTY) return resolve('');
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        rl.question('메일로 받은 접속 토큰 입력(예: K7P2-Q9ZF-3MNR): ', (a) => { rl.close(); resolve((a || '').trim()); });
    });
}

(async () => {
    let token = process.env.AUTH_CODE || loadToken();
    if (token) {
        console.log('[토큰] 불러옴 — typingcheck.work 전용으로 중계합니다.');
    } else {
        token = await promptToken();
        if (token) { saveToken(token); console.log('[토큰] access-token.txt 에 저장했습니다(다음 실행부터 자동 적용).'); }
        else console.log('[토큰] 토큰 없이 기동 — typingcheck 는 토큰이 없으면 중계가 거부될 수 있습니다.');
    }
    // 원본이 모듈 로드 시 읽는 값을 미리 세팅
    process.env.AUTH_CODE = token || '';
    require('./local-proxy-vultr.js');
})();
