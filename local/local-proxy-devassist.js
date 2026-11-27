#!/usr/bin/env node
// local-proxy-devassist.js
// ─ dev-assist.com 로만 중계하는 전용 런처. 토큰 불필요(기존 방식 그대로).
//   원본 local-proxy-vultr.js 를 그대로 재사용한다(같은 폴더에 있어야 함). 원본은 수정하지 않는다.
//
// 실행:  node local-proxy-devassist.js
//   실행 시 원본이 "접속 코드 입력(없으면 엔터)" 를 물어볼 수 있는데, dev-assist 는
//   토큰이 필요 없으므로 그냥 Enter 를 누르면 된다.

// 원격을 dev-assist.com 로 고정 (원본은 REMOTE_PROXY_URLS 환경변수를 읽는다)
process.env.REMOTE_PROXY_URLS = process.env.REMOTE_PROXY_URLS || 'https://dev-assist.com';

require('./local-proxy-vultr.js');
