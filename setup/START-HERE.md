# interface-01 새 PC 설정 — Claude 실행용 런북

> **사용자에게:** 이 폴더(이전 번들)를 새 PC에 풀고, Claude 앱(Code 탭)에서 이 폴더를 연 뒤
> **"START-HERE.md 대로 설정해줘"** 라고 말하면 됩니다.

---

## Claude에게 — 이 순서대로 진행하세요

모든 안내와 보고는 **한국어**로 한다. 이 파일이 있는 폴더를 이하 `BUNDLE`이라 부른다.

### 지켜야 할 것
- **hosts 파일(`C:\Windows\System32\drivers\etc\hosts`)은 절대 수정하지 않는다.** anthropic/claude 도메인을 `127.0.0.9`로 꺾으면, 로컬 런처가 떠 있지 않은 순간 지금 대화 중인 Claude 앱의 연결이 끊긴다. hosts는 마지막에 사용자가 직접 한다.
- `BUNDLE` 안의 키, `local-proxy-vultr.js`(PROXY_SECRET 포함), `access-token.txt` 내용은 화면에 출력하지 않는다. 파일 이름과 존재 여부만 말한다.
- 이 번들은 공개 저장소에 올리지 않는다.

### 1. 번들 확인
`BUNDLE`에 다음이 있는지 확인하고 표로 보고한다(내용은 열지 않는다).
- `setup-new-pc.ps1`, `git-identity.txt`
- `ssh\interface-01_ed25519`, `ssh\interface-01_ed25519.pub`, `ssh\id_ed25519`, `ssh\id_ed25519.pub`, `ssh\config-interface-01`, `ssh\known_hosts`
- `proxy\local-proxy-vultr.js`, `proxy\proxy-cert.pem`, `proxy\proxy-key.pem`, `proxy\access-token.txt`(선택)

필수 파일(`ssh\interface-01_ed25519`, `ssh\config-interface-01`, `proxy\local-proxy-vultr.js`)이 없으면 멈추고 사용자에게 알린다.

### 2. 미리보기 (DryRun)
```powershell
powershell -ExecutionPolicy Bypass -File "<BUNDLE>\setup-new-pc.ps1" -DryRun
```
출력된 "할 일" 목록을 요약해 보여준다. 기존 `~/.ssh` 키를 덮어쓰게 되는 경우(백업 후 교체)가 있으면 짚어 준다.

### 3. 실제 설정
사용자에게 진행 여부를 한 번 확인한 뒤 실행한다.
```powershell
powershell -ExecutionPolicy Bypass -File "<BUNDLE>\setup-new-pc.ps1"
```
스크립트가 하는 일: Git·Node.js 설치(없을 때, winget) → `~/.ssh`에 키·config·known_hosts 배치 → git 사용자 설정 → `C:\project\interface-01\worksapce`에 저장소 clone(이미 있으면 pull) → `C:\project\interface-01\local-proxy`에 프록시 파일·런처 배치(인증서 없으면 생성) → 검증(node 구문, `ssh interface-01`, GitHub SSH).

- 종료 코드 0 = 성공, 2 = 일부 실패(끝에 목록 출력), 1 = 번들 파일 부족.
- Node.js를 이번에 설치했다면 사용자의 PowerShell 창은 새로 열어야 `node`가 인식된다고 알려 준다.

### 4. 결과 확인
아래를 직접 실행해 결과를 보고한다.
```powershell
ssh -o BatchMode=yes interface-01 "hostname; systemctl is-active claude-auth remote-proxy nginx"
```
- 기대값: `interface-00`, 그리고 `active` 3줄.
- 저장소: `git -C C:\project\interface-01\worksapce log --oneline -3`

실패 항목이 있으면 원인을 진단해 고친다(키 권한, known_hosts, PATH 등). 서버 쪽 설정은 바꾸지 않는다.

### 5. 마무리 안내 (사용자가 직접 할 일)
1. 런처 실행(한 번에 하나만):
   - `node "C:\project\interface-01\local-proxy\local-proxy-devassist.js"` — 토큰 불필요
   - `node "C:\project\interface-01\local-proxy\local-proxy-typingcheck.js"` — 토큰 필요(`access-token.txt`)
2. 관리자 권한으로 hosts에 런처가 출력한 `127.0.0.9 ...` 줄들을 추가한다(런처를 띄운 뒤에).
3. Claude 실행: `$env:NODE_EXTRA_CA_CERTS="C:\project\interface-01\local-proxy\proxy-cert.pem"; claude`
4. typingcheck 토큰은 24시간마다 만료된다. 재로그인하면 메일로 새 토큰이 오고, 그걸 `access-token.txt`에 덮어쓴다.

설정이 끝나면 이후 작업은 `C:\project\interface-01\worksapce`에서 한다. 그 폴더의 `CLAUDE.md`에 프로젝트 맥락과 주의사항이 있다.
