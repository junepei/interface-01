# interface-01 — Claude 작업 지침

## 응답 규칙
- **모든 답변·요약·진행 안내는 한국어로 작성한다.** (코드·명령어·경로·고유명사는 원문 유지)

## 프로젝트 개요
Vultr VPS(SSH 별칭 `interface-01`, 서버 호스트명은 `interface-00`) 위의 두 서비스와 Anthropic API 중계.

| 경로(저장소) | 서버 위치 | 포트 | 역할 |
|---|---|---|---|
| `claude-auth/` | `/opt/claude-auth` | 8090 | 로그인 페이지(도메인별 테마) + 24h 접속 토큰 발급·Gmail 발송. SQLite 회원 DB |
| `remote-proxy/` | `/opt/remote-proxy` | 8080 | 사용자 PC의 `local-proxy-vultr.js`와 짝을 이루는 Anthropic 전용 암호화 중계 |
| `local/` | 사용자 PC | — | 원본 `local-proxy-vultr.js`를 재사용하는 런처 2종(typingcheck 전용/dev-assist 전용) |
| `deploy/` | — | — | nginx·systemd·env 예시·`deploy.sh` |
| `setup/` | — | — | 새 PC 설정 스크립트·런북 |

- 도메인: `dev-assist.com`(이름 추천, 토큰 불필요), `typingcheck.work`(맞춤법 교정, **토큰 필수**)
- 회원 DB: `/var/lib/claude-auth/auth.db`(SQLite), 등급 `super > admin > pro > free`. 관리: `sudo -u claudeauth AUTH_DB=/var/lib/claude-auth/auth.db CODES_FILE=/var/lib/claude-auth/active-codes.json node /opt/claude-auth/manage.js users`
- 토큰: 로그인 성공 시 12자리 토큰(24h, 계정당 1개)을 메일로 발송. 평문은 저장하지 않고 sha256만 보관. 중계에는 암호화 봉투 안 `authCode`로 전달.

## ⚠️ 반드시 지킬 것
1. **이 저장소는 공개(public)다.** 키, 서버 IP, `PROXY_SECRET`, 비밀번호, 토큰, `local-proxy-vultr.js`(시크릿 하드코딩), `*.pem`은 절대 커밋하지 않는다.
2. **중계서버(remote-proxy)는 사용자의 실제 Claude 트래픽이 지나가는 경로다.** 재시작하면 잠깐 끊기고, 설정을 잘못 바꾸면 Claude 연결이 끊긴다.
   - 현재 `REQUIRE_ACCESS_TOKEN=1`(typingcheck 토큰 강제), `TOKEN_REQUIRED_DOMAINS` 기본값은 `typingcheck.work`. dev-assist는 토큰 없이 통과.
3. **설정 작업 중에 hosts 파일을 수정하지 않는다.** hosts에서 anthropic/claude 도메인을 `127.0.0.9`로 꺾으면, 로컬 런처가 떠 있지 않을 때 Claude 앱 자신의 연결이 끊긴다. hosts는 사용자가 마지막에 직접 한다.
4. 서버 비밀값은 서버에만 있다: `/etc/claude-auth.env`(SMTP), `/etc/remote-proxy.env`(PROXY_SECRET 등). 출력할 때는 값을 가린다.
5. 서버를 바꾸기 전에 `/root/backups/<타임스탬프>`로 백업한다.

## 배포
- 로컬 → 서버: `tar czf - claude-auth remote-proxy | ssh interface-01 'tar xzf - -C /opt'` 후 `cd /opt/claude-auth && npm install --omit=dev`, `systemctl restart claude-auth`(또는 `remote-proxy`)
- 또는 서버에서 `bash deploy/deploy.sh`
- 페이지(html)만 바꾼 경우는 파일만 교체하면 된다(auth-server가 mtime으로 재로드, 재시작 불필요).

## 커밋
- 원격: `git@github.com:junepei/interface-01` (SSH). 줄바꿈은 LF(`.gitattributes`).
