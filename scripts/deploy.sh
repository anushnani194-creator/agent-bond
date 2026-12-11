#!/usr/bin/env bash
set -euo pipefail

# =============================================================================
# Agent Bond — One-command Linux Laptop Deploy / Update from GitHub main
# =============================================================================

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_DIR"

echo "=== Pulling latest main for Agent Bond ==="
git fetch origin main
git pull --ff-only origin main

echo "=== Installing dependencies, testing & building ==="
npm ci
npm run typecheck
npm test
npm run build

if systemctl --user is-enabled agent-bond.service >/dev/null 2>&1; then
  echo "=== Restarting agent-bond systemd service ==="
  systemctl --user restart agent-bond.service
  systemctl --user status agent-bond.service --no-pager || true
else
  echo "Build complete. Start with 'npm start' or run './scripts/install-systemd.sh'."
fi
