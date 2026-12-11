#!/usr/bin/env bash
set -euo pipefail

# =============================================================================
# Agent Bond — Install 24/7 systemd --user service (works on Arch/Omarchy, Ubuntu, Fedora)
# =============================================================================

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE_BIN="$(command -v node)"
SERVICE_DIR="$HOME/.config/systemd/user"
SERVICE_FILE="$SERVICE_DIR/agent-bond.service"

mkdir -p "$SERVICE_DIR"

cat > "$SERVICE_FILE" <<EOF
[Unit]
Description=Agent Bond — WhatsApp Single-Group AI Work Agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${REPO_DIR}
ExecStart=${NODE_BIN} ${REPO_DIR}/dist/index.js
Restart=always
RestartSec=5
Environment=NODE_ENV=production
Environment=PATH=${HOME}/.local/bin:${HOME}/.npm-global/bin:/usr/local/bin:/usr/bin:/bin

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now agent-bond.service

if command -v loginctl >/dev/null 2>&1; then
  loginctl enable-linger "$USER" 2>/dev/null || echo "Note: run 'sudo loginctl enable-linger $USER' so Agent Bond starts on boot without GUI login."
fi

echo ""
echo "=== Agent Bond systemd service installed and started ==="
systemctl --user status agent-bond.service --no-pager || true
echo ""
echo "Useful commands:"
echo "  journalctl --user -u agent-bond -f    # Tail live logs"
echo "  systemctl --user restart agent-bond   # Restart service"
echo ""
echo "Laptop 24/7 Lid-Close Tip (so closing the laptop lid keeps the server online):"
echo "  Add 'HandleLidSwitch=ignore' and 'HandleLidSwitchExternalPower=ignore' to /etc/systemd/logind.conf"
echo "  Then run: sudo systemctl restart systemd-logind"
echo ""
echo "Remote Access Tip (Tailscale):"
echo "  Install Tailscale on this laptop and your phone, then open http://<tailscale-ip>:3100"
