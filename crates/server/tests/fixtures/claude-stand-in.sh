#!/bin/bash
# A made-up Claude Code for tests: it knows `--version`, `auth status` and
# `auth login`, prints what the real one prints in a terminal, and never talks
# to anyone. Its state is the folder $HOME/stand-in:
#   mode      how the next `auth login` goes (below; "well" when missing)
#   version   what it says it is (2.1.354 when missing)
#   ran       one line per start: its arguments, then the account's folder
#   env       the names of the variables the last `auth login` was started with
#   signed-in (or <account folder>/signed-in)   the account is signed in
STATE="$HOME/stand-in"
mkdir -p "$STATE"
MARK="${CLAUDE_CONFIG_DIR:-$STATE}/signed-in"
MODE=$(cat "$STATE/mode" 2>/dev/null || echo well)
echo "$*|${CLAUDE_CONFIG_DIR:-}" >> "$STATE/ran"
PAGE='https://claude.ai/oauth/authorize?code=true&client_id=made-up-for-tests&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=user%3Aprofile+user%3Ainference&code_challenge=not-a-real-challenge&code_challenge_method=S256&state=not-a-real-state'

signed_in() {
  : > "$MARK"
  echo "Login successful."
  exit 0
}

ask_for_the_code() {
  while :; do
    printf 'Paste code here if prompted > '
    IFS= read -r said || exit 1
    said=${said//$'\e[200~'/}
    said=${said//$'\e[201~'/}
    case "$said" in
      made-up#code) signed_in ;;
      '') ;;
      stop) echo "Login failed: this account has no plan that includes Claude Code."; exit 1 ;;
      *) echo "That doesn't look like the full code. Copy all of it, including the # in the middle." ;;
    esac
  done
}

case "$1 $2" in
  "--version ") echo "$(cat "$STATE/version" 2>/dev/null || echo 2.1.354) (Claude Code)" ;;
  "auth status")
    if [ -e "$MARK" ]; then
      ends=$(cat "$STATE/ends-at" 2>/dev/null)
      printf '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","email":"someone@example.com","subscriptionType":"max","loginExpiresAt":%s}\n' "${ends:-null}"
    else
      echo '{"loggedIn":false,"authMethod":"none","apiProvider":"firstParty"}'
      exit 1
    fi ;;
  "auth login")
    compgen -e | sort > "$STATE/env"
    case "$MODE" in
      offline) echo "Login failed: could not reach claude.ai. Check your internet connection."; exit 1 ;;
      at-once) signed_in ;;
      hangs) echo "Opening browser to sign in…"; exec sleep 600 ;;
      asks)
        printf 'Which organization do you want to use?\n  1. Example Family\n  2. Example Work\n'
        printf 'Number > '
        IFS= read -r org
        echo "Using organization $org." ;;
    esac
    echo "Opening browser to sign in…"
    if [ "$MODE" = plain ]; then
      # An older one: the address as plain text, broken by the terminal.
      printf "If the browser didn't open, visit: %s\n" "$PAGE"
    else
      printf "If the browser didn't open, visit:\n\e]8;;%s\a\e[34mhttps://claude.ai/oauth/authorize\e[39m\e]8;;\a\n\n" "$PAGE"
    fi
    ask_for_the_code ;;
  *) echo "the stand-in doesn't know: $*" >&2; exit 2 ;;
esac
