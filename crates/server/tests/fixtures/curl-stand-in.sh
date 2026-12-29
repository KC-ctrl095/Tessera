#!/bin/bash
# A made-up `curl` for tests: it knows one address, Anthropic's installer, and
# hands out a script that puts the stand-in for Claude Code where the real
# installer puts the real one. $HOME/stand-in/download says how it goes:
# "fails" (no internet), "slow" (waits for $HOME/stand-in/go), or well.
STATE="$HOME/stand-in"
mkdir -p "$STATE"
echo "$*" >> "$STATE/downloads"
[ "$*" = "-fsSL https://claude.ai/install.sh" ] || { echo "curl: not for tests: $*" >&2; exit 3; }
HOW=$(cat "$STATE/download" 2>/dev/null)
if [ "$HOW" = fails ]; then
  echo "curl: (6) Could not resolve host: claude.ai" >&2
  exit 6
fi
cat <<EOF
set -e
echo "Setting up Claude Code..."
while [ "$HOW" = slow ] && [ ! -e "$STATE/go" ]; do sleep 0.05; done
mkdir -p "\$HOME/.local/bin"
cp "$(dirname "$(readlink -f "$0")")/claude-stand-in.sh" "\$HOME/.local/bin/claude"
chmod 755 "\$HOME/.local/bin/claude"
rm -f "$STATE/version"
echo "Claude Code successfully installed!"
EOF
