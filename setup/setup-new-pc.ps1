# setup-new-pc.ps1 — 새 Windows PC에 interface-01 작업 환경을 한 번에 구성한다.
#
# 사용 (이전 번들 폴더 안에서):
#   powershell -ExecutionPolicy Bypass -File .\setup-new-pc.ps1            # 실제 설정
#   powershell -ExecutionPolicy Bypass -File .\setup-new-pc.ps1 -DryRun    # 할 일만 출력
#
# 번들 폴더 구성(이 스크립트와 같은 폴더):
#   ssh\interface-01_ed25519(.pub)   서버 접속 키
#   ssh\id_ed25519(.pub)             GitHub 키
#   ssh\config-interface-01          ~/.ssh/config 에 넣을 Host 블록
#   ssh\known_hosts                  서버·GitHub 호스트 키
#   proxy\local-proxy-vultr.js       원본 로컬 프록시(시크릿 포함)
#   proxy\proxy-cert.pem, proxy-key.pem, access-token.txt (있으면)
#   git-identity.txt                 1행 이름, 2행 이메일
#
# 하지 않는 것: hosts 파일 수정(Claude 앱 연결이 끊길 수 있어 사용자가 마지막에 직접 한다).

param(
    [string]$Bundle = $PSScriptRoot,
    [string]$ProjectRoot = 'C:\project\interface-01',
    [string]$RepoUrl = 'git@github.com:junepei/interface-01.git',
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$RepoDir  = Join-Path $ProjectRoot 'worksapce'
$ProxyDir = Join-Path $ProjectRoot 'local-proxy'
$SshDir   = Join-Path $env:USERPROFILE '.ssh'
$script:Failures = @()

function Write-Step($msg) { Write-Host ''; Write-Host "== $msg ==" -ForegroundColor Cyan }
function Write-Ok($msg)   { Write-Host "  [OK] $msg" -ForegroundColor Green }
function Write-Warn2($msg){ Write-Host "  [주의] $msg" -ForegroundColor Yellow }
function Write-Fail($msg) { Write-Host "  [실패] $msg" -ForegroundColor Red; $script:Failures += $msg }
function Invoke-Act([string]$desc, [scriptblock]$action) {
    if ($DryRun) { Write-Host "  (DryRun) $desc"; return }
    try { & $action; Write-Ok $desc }
    catch { Write-Fail "$desc — $($_.Exception.Message)" }
}
function Update-SessionPath {
    $m = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $u = [Environment]::GetEnvironmentVariable('Path', 'User')
    $env:Path = "$m;$u"
}
function Protect-KeyFile([string]$path) {
    # Windows OpenSSH 는 개인키 권한이 넓으면 거부한다 → 현재 사용자만 읽기
    icacls $path /inheritance:r /grant:r "$($env:USERNAME):(R,W)" | Out-Null
}

Write-Host "interface-01 새 PC 설정" -ForegroundColor White
Write-Host "  번들: $Bundle"
Write-Host "  프로젝트: $ProjectRoot"
if ($DryRun) { Write-Host '  모드: DryRun (아무것도 바꾸지 않음)' -ForegroundColor Yellow }

# ---------------------------------------------------------------- 0) 번들 확인
Write-Step '0) 번들 파일 확인'
$required = @('ssh\interface-01_ed25519', 'ssh\config-interface-01', 'proxy\local-proxy-vultr.js')
foreach ($r in $required) {
    if (Test-Path (Join-Path $Bundle $r)) { Write-Ok $r } else { Write-Fail "번들에 $r 가 없습니다" }
}
if ($script:Failures.Count -gt 0) { Write-Host '필수 파일이 없어 중단합니다.' -ForegroundColor Red; exit 1 }

# ---------------------------------------------------------------- 1) Git / Node
Write-Step '1) Git / Node.js'
if (Get-Command git -ErrorAction SilentlyContinue) { Write-Ok "git 있음: $(git --version)" }
else {
    Invoke-Act 'Git 설치 (winget)' { winget install --id Git.Git -e --silent --accept-source-agreements --accept-package-agreements | Out-Host; Update-SessionPath }
}
if (Get-Command node -ErrorAction SilentlyContinue) { Write-Ok "node 있음: $(node -v)" }
else {
    Invoke-Act 'Node.js LTS 설치 (winget)' { winget install --id OpenJS.NodeJS.LTS -e --silent --accept-source-agreements --accept-package-agreements | Out-Host; Update-SessionPath }
}

# ---------------------------------------------------------------- 2) SSH 키·설정
Write-Step '2) SSH 키 / config / known_hosts'
Invoke-Act "$SshDir 폴더 준비" { New-Item -ItemType Directory -Force -Path $SshDir | Out-Null }
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
foreach ($name in @('interface-01_ed25519', 'interface-01_ed25519.pub', 'id_ed25519', 'id_ed25519.pub')) {
    $src = Join-Path $Bundle "ssh\$name"
    if (-not (Test-Path $src)) { continue }
    $dst = Join-Path $SshDir $name
    if ((Test-Path $dst) -and ((Get-FileHash $dst).Hash -ne (Get-FileHash $src).Hash)) {
        Invoke-Act "기존 $name 백업 → $name.bak-$stamp" { Copy-Item $dst "$dst.bak-$stamp" -Force }
    }
    Invoke-Act "$name 복사" {
        Copy-Item $src $dst -Force
        if ($name -notlike '*.pub') { Protect-KeyFile $dst }
    }
}
$cfgPath = Join-Path $SshDir 'config'
$cfgText = ''
if (Test-Path $cfgPath) { $cfgText = Get-Content $cfgPath -Raw }
if ($cfgText -match '(?m)^\s*Host\s+interface-01\s*$') { Write-Ok '~/.ssh/config 에 interface-01 항목 이미 있음' }
else {
    $block = Get-Content (Join-Path $Bundle 'ssh\config-interface-01') -Raw
    Invoke-Act '~/.ssh/config 에 interface-01 항목 추가' {
        $nl = [Environment]::NewLine
        [IO.File]::AppendAllText($cfgPath, $nl + $block.Trim() + $nl, (New-Object Text.UTF8Encoding $false))
    }
}
$khSrc = Join-Path $Bundle 'ssh\known_hosts'
if (Test-Path $khSrc) {
    $khDst = Join-Path $SshDir 'known_hosts'
    Invoke-Act 'known_hosts 병합' {
        $lines = @()
        if (Test-Path $khDst) { $lines += Get-Content $khDst }
        $lines += Get-Content $khSrc
        $merged = $lines | Where-Object { $_.Trim() -ne '' } | Select-Object -Unique
        [IO.File]::WriteAllLines($khDst, [string[]]$merged, (New-Object Text.UTF8Encoding $false))
    }
}

# ---------------------------------------------------------------- 3) Git 사용자
Write-Step '3) Git 사용자 정보'
$idFile = Join-Path $Bundle 'git-identity.txt'
if (Test-Path $idFile) {
    $id = Get-Content $idFile
    if (-not (git config --global user.name)) { Invoke-Act "user.name = $($id[0])" { git config --global user.name $id[0] } } else { Write-Ok "user.name 이미 설정됨: $(git config --global user.name)" }
    if (-not (git config --global user.email)) { Invoke-Act 'user.email 설정' { git config --global user.email $id[1] } } else { Write-Ok 'user.email 이미 설정됨' }
} else { Write-Warn2 'git-identity.txt 없음 — git 사용자 정보는 건너뜀' }

# ---------------------------------------------------------------- 4) 저장소
Write-Step '4) 저장소 clone / pull'
if (Test-Path (Join-Path $RepoDir '.git')) {
    Invoke-Act "기존 저장소 pull ($RepoDir)" { git -C $RepoDir pull --ff-only | Out-Host }
} else {
    Invoke-Act "clone $RepoUrl → $RepoDir" {
        New-Item -ItemType Directory -Force -Path $ProjectRoot | Out-Null
        git clone $RepoUrl $RepoDir | Out-Host
        if (-not (Test-Path (Join-Path $RepoDir '.git'))) { throw 'clone 실패' }
    }
}

# ---------------------------------------------------------------- 5) 로컬 프록시 폴더
Write-Step "5) 로컬 프록시 폴더 ($ProxyDir)"
Invoke-Act '폴더 준비' { New-Item -ItemType Directory -Force -Path $ProxyDir | Out-Null }
foreach ($name in @('local-proxy-vultr.js', 'proxy-cert.pem', 'proxy-key.pem', 'access-token.txt')) {
    $src = Join-Path $Bundle "proxy\$name"
    if (Test-Path $src) { Invoke-Act "$name 복사" { Copy-Item $src (Join-Path $ProxyDir $name) -Force } }
}
foreach ($name in @('local-proxy-typingcheck.js', 'local-proxy-devassist.js')) {
    $src = Join-Path $RepoDir "local\$name"
    if (-not (Test-Path $src)) { $src = Join-Path $Bundle "proxy\$name" }
    if (Test-Path $src) { Invoke-Act "$name 복사" { Copy-Item $src (Join-Path $ProxyDir $name) -Force } }
    else { Write-Warn2 "$name 을 찾지 못함" }
}
$cert = Join-Path $ProxyDir 'proxy-cert.pem'
# 이후는 네이티브 명령(openssl/node/ssh)의 stderr 를 오류로 취급하지 않도록 Continue
$ErrorActionPreference = 'Continue'
if (-not (Test-Path $cert) -and -not $DryRun) {
    $openssl = @("$env:ProgramFiles\Git\usr\bin\openssl.exe", "$env:ProgramFiles\Git\mingw64\bin\openssl.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
    if ($openssl) {
        $san = 'subjectAltName=DNS:anthropic-local-proxy,DNS:api.anthropic.com,DNS:console.anthropic.com,DNS:statsig.anthropic.com,DNS:a-api.anthropic.com,DNS:a-cdn.anthropic.com,DNS:s-cdn.anthropic.com,DNS:assets-proxy.anthropic.com,DNS:claude.ai,DNS:a.claude.ai'
        Push-Location $ProxyDir
        & $openssl req -x509 -newkey rsa:2048 -keyout proxy-key.pem -out proxy-cert.pem -days 3650 -nodes -subj '/CN=anthropic-local-proxy' -addext $san 2>$null
        Pop-Location
        if (Test-Path $cert) { Write-Ok '자체 서명 인증서 생성' } else { Write-Fail '인증서 생성 실패' }
    } else { Write-Fail 'openssl 을 찾지 못해 인증서를 만들 수 없습니다(번들에 proxy-cert.pem/proxy-key.pem 을 넣어 주세요)' }
}

# ---------------------------------------------------------------- 6) 검증
Write-Step '6) 검증'
if ($DryRun) { Write-Host '  (DryRun) 검증 생략' }
else {
    Update-SessionPath
    if (Get-Command node -ErrorAction SilentlyContinue) {
        Write-Ok "node $(node -v)"
        foreach ($f in @('local-proxy-vultr.js', 'local-proxy-typingcheck.js', 'local-proxy-devassist.js')) {
            $p = Join-Path $ProxyDir $f
            if (Test-Path $p) {
                node --check $p 2>$null
                if ($LASTEXITCODE -eq 0) { Write-Ok "$f 구문 OK" } else { Write-Fail "$f 구문 오류" }
            }
        }
    } else { Write-Warn2 'node 가 아직 PATH 에 없습니다 — 새 PowerShell 창을 열면 인식됩니다' }

    $srv = (ssh -o BatchMode=yes -o ConnectTimeout=10 interface-01 'hostname' 2>&1) | Out-String
    if ($LASTEXITCODE -eq 0) { Write-Ok "서버 SSH 접속 OK (hostname: $($srv.Trim()))" } else { Write-Fail "서버 SSH 접속 실패: $($srv.Trim())" }

    $gh = (ssh -o BatchMode=yes -o ConnectTimeout=10 -T git@github.com 2>&1) | Out-String
    if ($gh -match 'successfully authenticated') { Write-Ok 'GitHub SSH 인증 OK' } else { Write-Fail "GitHub SSH 인증 실패: $($gh.Trim())" }
}

# ---------------------------------------------------------------- 7) 남은 수동 단계
Write-Step '7) 남은 수동 단계 (직접 하세요)'
Write-Host "  1. 런처 실행 (한 번에 하나만):"
Write-Host "       node `"$ProxyDir\local-proxy-devassist.js`"      # 토큰 불필요"
Write-Host "       node `"$ProxyDir\local-proxy-typingcheck.js`"    # 토큰 필요(access-token.txt)"
Write-Host "  2. 관리자 권한으로 C:\Windows\System32\drivers\etc\hosts 에 런처가 출력한 127.0.0.9 줄들을 추가"
Write-Host "     (런처가 떠 있지 않을 때 hosts 가 걸려 있으면 Claude 연결이 끊깁니다)"
Write-Host "  3. Claude 실행: `$env:NODE_EXTRA_CA_CERTS=`"$ProxyDir\proxy-cert.pem`"; claude"
Write-Host "  4. 토큰 만료(24h) 시 typingcheck.work 재로그인 → 메일의 토큰을 $ProxyDir\access-token.txt 에 덮어쓰기"

Write-Host ''
if ($script:Failures.Count -gt 0) {
    Write-Host "완료(실패 $($script:Failures.Count)건):" -ForegroundColor Yellow
    $script:Failures | ForEach-Object { Write-Host "  - $_" -ForegroundColor Yellow }
    exit 2
}
Write-Host '설정 완료.' -ForegroundColor Green
