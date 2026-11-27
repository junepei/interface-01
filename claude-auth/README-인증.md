# 중계 인증 게이트 (로그인 → 24시간 코드)

기존 중계(local-proxy-vultr → Cloudflare → VPS nginx → remote-proxy → Anthropic)에
**로그인 + 접속 코드** 레이어를 얹는다.

```
브라우저 ─GET /──────────▶ nginx ─▶ auth-server(8090) : 로그인 페이지
                                         │ 로그인 성공
                                         ▼  이메일로 24시간 코드 발송
                                   active-codes.json  (sha256 해시만)
                                         ▲ 읽기(mtime 캐시)
로컬 프록시 ─POST /(코드 포함, 암호화)─▶ nginx ─▶ remote-proxy(8080) ─▶ Anthropic
```

- 루트 도메인 하나가 **GET=로그인 페이지 / POST=중계** 로 갈린다(메서드 분리).
- 코드 평문은 메일로 1회만. 서버엔 `sha256(코드)` 만 남는다. 코드는 **중계 요청 봉투 안(AES-256-GCM 암호화)** 에 실려 가므로 회선에 노출되지 않는다.
- **공개 가입 없음** — 계정은 `manage.js` 로만 만든다(중계 접근 권한이므로).
- `typingcheck.work` = 교정 테마, `dev-assist.com` = 개발자 테마. Host 로 페이지가 갈린다.

파일: `store.js`(저장소) · `mailer.js`(메일) · `auth-server.js`(서버) · `manage.js`(관리 CLI) · `pages/*.html`(로그인 페이지)

---

## 1) auth-server 배포 (VPS)

```bash
# 전용 사용자 + 디렉터리
sudo useradd --system --no-create-home --shell /usr/sbin/nologin claudeauth || true
sudo mkdir -p /opt/claude-auth /var/lib/claude-auth

# deploy/web/* 복사 (로컬 PC에서)
scp -r C:\Chamomile\workspace\LHA\deploy\web\*  root@64.176.233.81:/opt/claude-auth/

# 의존성 설치(nodemailer 뿐, 네이티브 빌드 없음)
cd /opt/claude-auth && sudo npm install --omit=dev

# 권한: 상태 디렉터리는 claudeauth 소유, 코드 파일은 remote-proxy가 읽게 디렉터리 0755
sudo chown -R claudeauth:claudeauth /var/lib/claude-auth
sudo chmod 755 /var/lib/claude-auth
```

### 첫 사용자 등록
```bash
sudo -u claudeauth \
  AUTH_DB=/var/lib/claude-auth/auth-db.json \
  CODES_FILE=/var/lib/claude-auth/active-codes.json \
  node /opt/claude-auth/manage.js adduser byacjo@gmail.com '8자이상비밀번호'
```

### 서비스 등록
```bash
sudo cp /opt/claude-auth/claude-auth.service /etc/systemd/system/
sudo nano /etc/systemd/system/claude-auth.service   # SMTP_* 를 Gmail 앱비밀번호로 채움
sudo systemctl daemon-reload
sudo systemctl enable --now claude-auth
sudo systemctl status claude-auth
curl -s -H 'Host: typingcheck.work' http://127.0.0.1:8090/ | grep -o '<title>[^<]*</title>'
```
> SMTP 를 비워두면 코드가 메일 대신 `journalctl -u claude-auth -f` 로그에만 찍힌다(초기 테스트용).

### Gmail SMTP
1. Google 계정 → 보안 → 2단계 인증 켜기
2. "앱 비밀번호" 생성(16자리) → `SMTP_PASS` 에 넣기
3. `SMTP_USER` / `MAIL_FROM` 은 본인 Gmail 주소

---

## 2) nginx 메서드 분리 라우팅

```bash
# http{} 에 들어갈 map 두 개 (한 번만)
sudo tee /etc/nginx/conf.d/claude-maps.conf >/dev/null <<'EOF'
map $http_upgrade $connection_upgrade { default upgrade; "" close; }
map $request_method $root_upstream     { default 127.0.0.1:8090; POST 127.0.0.1:8080; }
EOF

# 공통 location 스니펫
sudo mkdir -p /etc/nginx/snippets
sudo cp deploy/snippets-claude-relay.conf /etc/nginx/snippets/claude-relay.conf

# 서버 블록 교체(기존 proxy.conf 백업 후)
sudo cp /etc/nginx/sites-available/proxy.conf /etc/nginx/sites-available/proxy.conf.bak
sudo cp deploy/nginx-proxy-with-auth.conf /etc/nginx/sites-available/proxy.conf
# 인증서 경로(/etc/ssl/cloudflare/<도메인>.pem|.key)가 실제와 맞는지 확인

sudo nginx -t && sudo systemctl reload nginx
```
확인:
```bash
curl -sk https://typingcheck.work/ | grep -o '<title>[^<]*</title>'   # 로그인 페이지
curl -sk https://dev-assist.com/  | grep -o '<title>[^<]*</title>'   # 개발자 테마
```

---

## 3) remote-proxy 에 게이트 켜기 (마지막 단계)

`remote-proxy.js` 는 이미 코드 검증 로직을 포함한다. 서비스 env 만 바꾸면 된다.

```bash
# 새 remote-proxy.js 배포
scp C:\Chamomile\workspace\LHA\remote-proxy.js root@64.176.233.81:/opt/remote-proxy/remote-proxy.js

sudo nano /etc/systemd/system/remote-proxy.service
#   Environment=AUTH_REQUIRED=1
#   Environment=CODES_FILE=/var/lib/claude-auth/active-codes.json
sudo systemctl daemon-reload && sudo systemctl restart remote-proxy
journalctl -u remote-proxy -n 20   # "접속 코드 게이트: ON" 확인
```
> **전환 팁**: 먼저 `AUTH_REQUIRED=0` 그대로 두고 1·2단계를 올려 로그인/메일을 확인한 뒤,
> 로컬에 코드를 넣고 마지막에 `1` 로 바꾸면 중계 끊김이 없다.

---

## 4) 로컬 PC 사용

1. 브라우저로 `https://typingcheck.work` (또는 dev-assist.com) 접속 → 로그인 → 메일로 코드 수신.
2. 로컬 프록시 실행 시 코드 입력:
   ```powershell
   $env:AUTH_CODE="QMRQ-9YDR-ZT91"; node C:\Chamomile\workspace\LHA\local-proxy-vultr.js
   ```
   또는 `AUTH_CODE` 없이 실행하면 기동 시 **"접속 코드 입력:"** 프롬프트가 뜬다.
   (`start-all-vultr.cmd` 에 `set AUTH_CODE=...` 한 줄 추가해도 됨)
3. 코드가 만료(24시간)되면 중계가 401 로 거부되고, 로컬 콘솔에 **재로그인 안내**가 뜬다.
   터미널이면 그 자리에서 새 코드를 입력하면 즉시 반영된다(재시작 불필요).

---

## 관리 CLI (`manage.js`)
서버에서 `claudeauth` 사용자로, 또는 같은 `AUTH_DB`/`CODES_FILE` env 를 주고 실행:
```bash
node manage.js adduser <email> <pw>    # 사용자 추가
node manage.js passwd  <email> <pw>    # 비밀번호 변경
node manage.js deluser <email>         # 삭제(+코드 폐기)
node manage.js users                   # 사용자 목록
node manage.js codes                   # 발급 코드 상태
node manage.js issue   <email>         # 코드 즉시 발급(콘솔 출력, 메일 안 감)
node manage.js revoke  [email]         # 코드 폐기(생략 시 전부)
node manage.js refresh                 # active-codes.json 재생성
```

## 보안 메모
- 코드 12자(Crockford Base32, ≈60비트) → sha256 역산 불가. I/L/O/U 제외로 오타 방지.
- 로그인 실패는 계정 유무를 구분하지 않는 동일 메시지. IP당 15분 10회 시도 제한.
- 비밀번호 scrypt + per-user salt. `auth-db.json` 은 0600(비공개), `active-codes.json` 은 0644(remote-proxy 읽기용, 해시만).
- 1인 1코드: 새 로그인 시 이전 코드 즉시 폐기.
- fail-closed: 코드 파일을 못 읽으면 `AUTH_REQUIRED=1` 에선 전부 거절.
