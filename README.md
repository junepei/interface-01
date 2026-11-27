# interface-01

Vultr VPS 위에서 도는 두 서비스의 **로그인 포털 + 24시간 접속 토큰 발급 + Anthropic 중계 게이트**.

- **dev-assist.com** — 텍스트를 넣으면 클래스명·메서드명·변수명·컬럼명 등을 추천하는 개발자 도구(개발자 다크 테마).
- **typingcheck.work** — 맞춤법·문장 교정 도구(교정 초록 테마).

두 도메인은 **같은 로그인 서버 + 같은 SQLite 회원 DB** 를 쓰므로 회원 정보가 자동으로 공유된다.

## 구성 요소

| 경로 | 서버 배포 위치 | 포트 | 역할 |
|---|---|---|---|
| `claude-auth/` | `/opt/claude-auth` | 8090 | 로그인 페이지 + 로그인 성공 시 24h 토큰 발급·메일 발송. SQLite 회원 저장소. |
| `remote-proxy/` | `/opt/remote-proxy` | 8080 | `local-proxy`(사용자 PC)와 짝을 이루는 Anthropic API 중계서버. 토큰 게이트 포함. |
| `deploy/` | — | — | nginx 설정, systemd 유닛, env 예시, 배포 스크립트. |

앞단: `local-proxy ──HTTPS──▶ Cloudflare ──▶ VPS :443 nginx ──▶ 127.0.0.1:(8080|8090)`

## 회원/등급 (step2)

SQLite(`/var/lib/claude-auth/auth.db`) `users` 테이블. 등급(role): `super > admin > pro > free`.

- `byacjo@gmail.com` = **super**(슈퍼 계정). 신규 가입 기본값 = `free`.
- 관리 CLI: `node manage.js users | adduser <email> <pw> [role] | setrole <email> <role> | ...`

## 토큰 흐름 (step3 → step4)

1. 사용자가 로그인 페이지에서 로그인 → 성공 시 12자리 접속 토큰 발급(계정당 1개, 기존 토큰 폐기).
2. 토큰 **평문**은 등록된 이메일로만 전송(Gmail SMTP). DB·로그에는 `sha256` 해시만 남는다.
3. auth-server 는 유효 토큰만 `/var/lib/claude-auth/active-codes.json`(0644)으로 투영한다.
4. 중계서버는 요청 헤더 `x-access-token`(또는 봉투 안 `accessToken`)의 토큰을 같은 방식으로 해시해
   이 파일과 대조하고, **유효할 때만** 목적 서버(anthropic/claude)로 중계한다.

> ⚠️ **중계서버 토큰 게이트는 기본 OFF(`REQUIRE_ACCESS_TOKEN=0`)** 로 배포된다.
> 이 상태에서는 토큰이 없어도 통과하되 로그만 남긴다 — `local-proxy` 가 아직 토큰을 실어 보내지
> 않는 동안 기존 Anthropic 중계가 끊기지 않게 하기 위함이다.
> **ON 전환 조건:** ① `local-proxy`(사용자 PC)가 중계 요청에 `x-access-token` 헤더로 토큰을 포함,
> ② `/etc/remote-proxy.env` 에서 `REQUIRE_ACCESS_TOKEN=1` 로 바꾸고 `remote-proxy` 재시작.

## 배포

```bash
# 서버에서 저장소를 clone/pull 한 뒤 (최초 1회는 README-인증.md 의 사용자/서비스 준비 참고)
bash deploy/deploy.sh
```

비밀값은 git 에 없다. 서버에 직접 둔다:
- `/etc/claude-auth.env`  ← `deploy/env/claude-auth.env.example` (Gmail 앱 비밀번호)
- `/etc/remote-proxy.env` ← `deploy/env/remote-proxy.env.example` (PROXY_SECRET 등)

## 로컬 개발

- 로컬 위치: `C:\project\interface-01\worksapce`
- 원격: `github.com/junepei/interface-01`
- Node 로 로컬 실행 시 `AUTH_DB`, `CODES_FILE` 환경변수로 저장 위치를 지정.
