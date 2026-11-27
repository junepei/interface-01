#!/usr/bin/env bash
# deploy.sh — 저장소 내용을 서버(/opt)로 배포하고 서비스를 재시작한다.
# 서버에서 저장소를 clone/pull 한 뒤 저장소 루트 기준으로 실행:  bash deploy/deploy.sh
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
echo "[deploy] repo = $REPO"

sudo mkdir -p /opt/claude-auth /opt/remote-proxy /var/lib/claude-auth

# 코드 동기화 (node_modules / 런타임 데이터는 보존)
sudo rsync -a --delete --exclude node_modules --exclude '*.db*' --exclude 'active-codes.json' \
    "$REPO/claude-auth/" /opt/claude-auth/
sudo rsync -a --delete "$REPO/remote-proxy/" /opt/remote-proxy/

# 유닛 / nginx 설정
sudo cp "$REPO/deploy/systemd/claude-auth.service"  /etc/systemd/system/
sudo cp "$REPO/deploy/systemd/remote-proxy.service" /etc/systemd/system/
sudo cp "$REPO/deploy/nginx/proxy.conf" /etc/nginx/sites-available/proxy.conf

# 의존성 설치(better-sqlite3 는 prebuilt 바이너리 사용)
( cd /opt/claude-auth && sudo npm install --omit=dev )

# 상태 디렉터리 권한
sudo chown -R claudeauth:claudeauth /var/lib/claude-auth
sudo chmod 755 /var/lib/claude-auth

# 반영
sudo systemctl daemon-reload
sudo nginx -t && sudo systemctl reload nginx
sudo systemctl restart claude-auth remote-proxy
sudo systemctl --no-pager --no-legend status claude-auth remote-proxy | grep -E 'Active:' || true
echo "[deploy] done"
