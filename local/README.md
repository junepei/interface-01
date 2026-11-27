# local/ — 사용자 PC용 런처 스크립트

원본 `local-proxy-vultr.js`(typingcheck/dev-assist 를 랜덤으로 오가는 중계 클라이언트)는 **그대로 두고**,
목적지를 하나로 고정한 얇은 런처 2개. 둘 다 원본을 `require` 해서 재사용하므로 **같은 폴더**에
`local-proxy-vultr.js`(와 그 `proxy-cert.pem` / `proxy-key.pem`)가 있어야 한다.

| 스크립트 | 원격 | 토큰 |
|---|---|---|
| `local-proxy-typingcheck.js` | typingcheck.work 고정 | **필요** — 메일로 받은 접속 토큰을 실어 보냄 |
| `local-proxy-devassist.js` | dev-assist.com 고정 | 불필요(기존 방식) |

한 번에 하나만 실행한다(둘 다 `127.0.0.9:443` 바인딩 + hosts 로 가로채기 때문).

## typingcheck 토큰 넣는 법
1. typingcheck.work 에 로그인 → 메일로 받은 토큰(예: `K7P2-Q9ZF-3MNR`)을
2. 이 폴더의 `access-token.txt` 에 한 줄로 붙여넣기 (없으면 실행 시 물어보고 저장해 줌)
3. `node local-proxy-typingcheck.js` 실행
4. 토큰이 만료되면 중계가 401 → 다시 로그인해 새 토큰을 `access-token.txt` 에 덮어쓰기

> 주의: `local-proxy-vultr.js`, `access-token.txt`, `proxy-secret.txt`, 인증서(`*.pem`)는
> 시크릿이라 git 에 올리지 않는다(.gitignore). 저장소엔 런처만 둔다.
