#!/usr/bin/env node
// manage.js — 사용자/토큰 관리 CLI (공개 가입이 없으므로 계정은 여기서 만든다).
//
// 사용:
//   node manage.js adduser <email> <password> [role]   사용자 추가 (role 기본 free)
//   node manage.js upsert  <email> <password> [role]   있으면 갱신, 없으면 생성
//   node manage.js setrole <email> <role>              등급 변경 (super|admin|pro|free)
//   node manage.js passwd  <email> <password>          비밀번호 변경
//   node manage.js deluser <email>                     사용자 삭제(+토큰 폐기)
//   node manage.js users                               사용자 목록(등급 포함)
//   node manage.js tokens                              발급 토큰 상태
//   node manage.js issue   <email>                     콘솔로 토큰 1개 즉시 발급(메일 없이 테스트)
//   node manage.js check   <token>                     토큰 유효성 확인
//   node manage.js revoke  [email]                     토큰 폐기(이메일 생략 시 전부)
//   node manage.js refresh                             active-codes.json 재생성
//
// AUTH_DB / CODES_FILE 환경변수로 저장 위치를 auth-server 와 동일하게 맞춰야 한다.

const Store = require('./store');

function fmt(ms) { return new Date(ms).toLocaleString('ko-KR'); }

async function main() {
    const [cmd, a, b, c] = process.argv.slice(2);
    switch (cmd) {
        case 'adduser': {
            if (!a || !b) return usage('adduser <email> <password> [role]');
            const u = Store.addUser(a, b, c || 'free');
            console.log(`추가됨: ${u.email}  (등급: ${u.role})`);
            break;
        }
        case 'upsert': {
            if (!a || !b) return usage('upsert <email> <password> [role]');
            const u = Store.upsertUser(a, b, c || 'free');
            console.log(`반영됨: ${u.email}  (등급: ${u.role})`);
            break;
        }
        case 'setrole': {
            if (!a || !b) return usage('setrole <email> <role>');
            const r = Store.setRole(a, b);
            console.log(`등급 변경됨: ${a} → ${r}`);
            break;
        }
        case 'passwd': {
            if (!a || !b) return usage('passwd <email> <password>');
            Store.setPassword(a, b);
            console.log(`비밀번호 변경됨: ${a}`);
            break;
        }
        case 'deluser': {
            if (!a) return usage('deluser <email>');
            console.log(Store.deleteUser(a) ? `삭제됨: ${a}` : `없는 사용자: ${a}`);
            break;
        }
        case 'users': {
            const us = Store.listUsers();
            if (!us.length) { console.log('(사용자 없음)'); break; }
            for (const u of us) {
                console.log(`${u.role.padEnd(5)} ${u.email}\t가입 ${fmt(u.createdAt)}`);
            }
            break;
        }
        case 'tokens':
        case 'codes': {
            const cs = Store.listCodes();
            if (!cs.length) { console.log('(토큰 없음)'); break; }
            for (const t of cs) {
                console.log(`${t.active ? '✓' : '×'} ${t.email}\t발급 ${fmt(t.createdAt)}\t만료 ${fmt(t.exp)}`);
            }
            break;
        }
        case 'issue': {
            if (!a) return usage('issue <email>');
            const { pretty, exp } = Store.issueCode(a);
            console.log(`토큰: ${pretty}`);
            console.log(`만료: ${fmt(exp)}`);
            console.log('※ 이 토큰을 local-proxy-vultr.js 실행 시 입력하세요.');
            break;
        }
        case 'check': {
            if (!a) return usage('check <token>');
            const r = Store.checkCode(a);
            console.log(r ? `유효: ${r.email}, 만료 ${fmt(r.exp)}` : '무효하거나 만료된 토큰');
            break;
        }
        case 'revoke': {
            const n = Store.revokeAll(a || null);
            console.log(`폐기된 토큰 ${n}개`);
            break;
        }
        case 'refresh': {
            const active = Store.refresh();
            console.log(`활성 토큰 ${Object.keys(active).length}개 → ${Store.CODES_FILE}`);
            break;
        }
        default:
            usage();
    }
}

function usage(hint) {
    if (hint) console.error('사용법: node manage.js ' + hint);
    else console.error(`사용법:
  node manage.js adduser <email> <password> [role]   (role: super|admin|pro|free)
  node manage.js upsert  <email> <password> [role]
  node manage.js setrole <email> <role>
  node manage.js passwd  <email> <password>
  node manage.js deluser <email>
  node manage.js users
  node manage.js tokens
  node manage.js issue   <email>
  node manage.js check   <token>
  node manage.js revoke  [email]
  node manage.js refresh`);
    process.exit(1);
}

main().catch((e) => { console.error('오류:', e.message); process.exit(1); });
