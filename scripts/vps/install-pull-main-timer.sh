#!/usr/bin/env bash
# Install systemd timer that pulls main when behind (no inbound GitHub Actions SSH).
set -euo pipefail

APP_ROOT="${FLIGHT_APP_ROOT:-/opt/apps/flight_captain-react}"
SCRIPT="${APP_ROOT}/scripts/vps/pull-main.sh"
UNIT_DIR=/etc/systemd/system
SERVICE=flyfix-pull-main.service
TIMER=flyfix-pull-main.timer

if [[ ! -x "$SCRIPT" ]]; then
  chmod +x "$SCRIPT" || true
fi
if [[ ! -f "$SCRIPT" ]]; then
  echo "missing $SCRIPT" >&2
  exit 1
fi

sudo tee "$UNIT_DIR/$SERVICE" >/dev/null <<EOF
[Unit]
Description=Fly-Fix pull-rollout origin/main when behind
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=oneshot
User=root
WorkingDirectory=${APP_ROOT}
ExecStart=${SCRIPT}
Nice=10

[Install]
WantedBy=multi-user.target
EOF

sudo tee "$UNIT_DIR/$TIMER" >/dev/null <<EOF
[Unit]
Description=Pull-rollout Fly-Fix every minute (GA SSH alternative)

[Timer]
OnBootSec=2min
OnUnitActiveSec=60s
AccuracySec=15s
Persistent=true
Unit=${SERVICE}

[Install]
WantedBy=timers.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now "$TIMER"
sudo systemctl start "$SERVICE" || true
echo "OK: $TIMER enabled (pulls main every ~60s when behind)"
systemctl list-timers "$TIMER" --no-pager || true
