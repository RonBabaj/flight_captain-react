#!/usr/bin/env bash
# Install always-on flight Chrome CDP watchdog (daemon).
set -euo pipefail

APP_ROOT="${APP_ROOT:-/opt/apps/flight_captain-react}"
SRC="$APP_ROOT/scripts/vps/flight-chrome-watchdog.sh"
DEST=/usr/local/bin/flight-chrome-watchdog.sh
STATE_DIR=/var/lib/flight-scraper

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Run as root: sudo $0"
  exit 1
fi

if [[ ! -f "$SRC" ]]; then
  echo "Missing: $SRC"
  exit 1
fi

mkdir -p "$STATE_DIR"
chown rollout:rollout "$STATE_DIR" 2>/dev/null || true
touch /var/log/flight-chrome-watchdog.log
chmod 0644 /var/log/flight-chrome-watchdog.log

# Keep ensure script executable for the watchdog.
chmod +x "$APP_ROOT"/scripts/vps/ensure-flight-chrome.sh \
  "$APP_ROOT"/scripts/vps/ensure-scraper-proxy-forwarder.sh 2>/dev/null || true

UNIT_PATH=/etc/systemd/system/flyfix-flight-chrome-watchdog.service
UNIT_TMP="$(mktemp)"
cat >"$UNIT_TMP" <<EOF
[Unit]
Description=Fly-Fix flight Chrome CDP watchdog (always on)
After=network-online.target docker.service
Wants=network-online.target
ConditionPathExists=$APP_ROOT/scripts/vps/ensure-flight-chrome.sh

[Service]
Type=simple
Environment=APP_ROOT=$APP_ROOT
Environment=FLIGHT_CHROME_WATCHDOG_INTERVAL=30
Environment=FLIGHT_CHROME_WATCHDOG_HEAL_COOLDOWN_S=120
Environment=FLIGHT_CHROME_WATCHDOG_RECYCLE_S=86400
Environment=FLIGHT_CHROME_WATCHDOG_START_GRACE_S=20
Environment=FLIGHT_SCRAPER_STATE_DIR=$STATE_DIR
Environment=FLIGHT_CDP_HEAL_REQUEST=$STATE_DIR/cdp-heal-request
Environment=FLIGHT_SEARCH_BUSY_FLAG=$STATE_DIR/search-busy
ExecStart=$DEST daemon
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

NEED_RESTART=0
if [[ ! -f "$DEST" ]] || ! cmp -s "$SRC" "$DEST"; then
  install -m 0755 "$SRC" "$DEST"
  NEED_RESTART=1
  echo "watchdog script updated → $DEST"
else
  echo "watchdog script unchanged — keep running daemon"
fi

if [[ ! -f "$UNIT_PATH" ]] || ! cmp -s "$UNIT_TMP" "$UNIT_PATH"; then
  install -m 0644 "$UNIT_TMP" "$UNIT_PATH"
  NEED_RESTART=1
  echo "watchdog unit updated → $UNIT_PATH"
else
  echo "watchdog unit unchanged"
fi
rm -f "$UNIT_TMP"

systemctl daemon-reload
systemctl enable flyfix-flight-chrome-watchdog.service

# Every rollout used to try-restart this daemon; the fresh process raced CDP and
# false-"down" restarted Flight Chrome (wiping warm Sky tabs → PX on next goto).
# Only bounce when script/unit actually changed.
if [[ "$NEED_RESTART" -eq 1 ]]; then
  if systemctl is-active --quiet flyfix-flight-chrome-watchdog.service; then
    systemctl try-restart flyfix-flight-chrome-watchdog.service
    echo "OK: watchdog restarted (script/unit changed)"
  else
    systemctl start flyfix-flight-chrome-watchdog.service
    echo "OK: watchdog started"
  fi
elif ! systemctl is-active --quiet flyfix-flight-chrome-watchdog.service; then
  systemctl start flyfix-flight-chrome-watchdog.service
  echo "OK: watchdog started (was inactive)"
else
  echo "OK: flyfix-flight-chrome-watchdog.service left running (no bounce)"
fi

echo "  systemctl status flyfix-flight-chrome-watchdog.service"
echo "  journalctl -u flyfix-flight-chrome-watchdog.service -n 40 -f"
