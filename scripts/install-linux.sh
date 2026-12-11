#!/usr/bin/env bash
set -euo pipefail

# =============================================================================
# Agent Bond — Distro-Agnostic Linux Installer (Arch/Omarchy, Ubuntu/Debian, Fedora)
# =============================================================================

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_DIR"

echo "=== Agent Bond Linux Bootstrap ==="

PKG_MGR="unknown"
if command -v pacman >/dev/null 2>&1; then
  PKG_MGR="pacman"
elif command -v apt-get >/dev/null 2>&1; then
  PKG_MGR="apt"
elif command -v dnf >/dev/null 2>&1; then
  PKG_MGR="dnf"
fi
echo "Detected package manager: $PKG_MGR"

# 1. Verify Node.js 22+
if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: Node.js 22+ is required. Install it first:"
  case "$PKG_MGR" in
    pacman) echo "  sudo pacman -S --needed nodejs npm" ;;
    apt)    echo "  curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash - && sudo apt-get install -y nodejs" ;;
    dnf)    echo "  sudo dnf install -y nodejs npm" ;;
  esac
  exit 1
fi

NODE_MAJOR="$(node -v | sed 's/^v//' | cut -d. -f1)"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "ERROR: Node.js v22.13+ required (found $(node -v))."
  exit 1
fi
echo "Node.js $(node -v) OK"

# 2. Check / install Claude Code CLI
if command -v claude >/dev/null 2>&1 || [ -x "$HOME/.local/bin/claude" ]; then
  echo "Claude Code CLI already installed (auto-selected)."
else
  echo "Claude Code CLI not found."
  read -r -p "Install official Claude Code CLI now? (Y/n): " ans
  if [[ "${ans:-Y}" =~ ^[Yy]$ ]]; then
    curl -fsSL https://claude.ai/install.sh | bash
    export PATH="$HOME/.local/bin:$PATH"
  fi
fi

# 3. Check Claude Pro authentication
if command -v claude >/dev/null 2>&1; then
  if ! claude auth status >/dev/null 2>&1; then
    echo "Claude Code CLI needs Claude Pro sign-in."
    read -r -p "Run 'claude login' now? (Y/n): " login_ans
    if [[ "${login_ans:-Y}" =~ ^[Yy]$ ]]; then
      claude login
    fi
  else
    echo "Claude Code CLI authenticated OK"
  fi
fi

# 4. Check ffmpeg for voice notes
if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "Optional: ffmpeg not found (needed for WhatsApp voice notes)."
  case "$PKG_MGR" in
    pacman) echo "  Install with: sudo pacman -S --needed ffmpeg" ;;
    apt)    echo "  Install with: sudo apt update && sudo apt install -y ffmpeg" ;;
    dnf)    echo "  Install with: sudo dnf install -y ffmpeg" ;;
  esac
fi

# 5. Create .env if missing with a secure random WEB_AUTH_TOKEN
if [ ! -f .env ]; then
  cp .env.example .env
  TOKEN="bond_$(openssl rand -hex 12 2>/dev/null || node -e "console.log(require('crypto').randomBytes(12).toString('hex'))")"
  sed -i "s|WEB_AUTH_TOKEN=.*|WEB_AUTH_TOKEN=${TOKEN}|" .env
  echo "Created .env with generated WEB_AUTH_TOKEN=${TOKEN}"
fi

# 6. Install npm dependencies & build
npm ci
npm run build
npm run doctor || true

echo ""
echo "Bootstrap complete! Next steps:"
echo "  1) Run './scripts/install-systemd.sh' to enable 24/7 auto-start on boot"
echo "  2) Open the Private Web Control Center to scan WhatsApp QR and bind your 1 business group"
