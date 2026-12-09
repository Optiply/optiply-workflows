#!/bin/bash
# One-time setup for the review agents' OS sandbox (.claude/tools/review-sandbox.mjs): the macOS user their commands
# run as. Run it once from your own account, with your admin password:
#
#   sudo .claude/tools/review-user-setup.sh            set up (again: it only adds what is missing)
#   sudo .claude/tools/review-user-setup.sh --remove   take it all away
#
# What it makes, and nothing else:
# - _owreview: a hidden service user (no password, no login shell, not an admin) with a group of its own, so not in
#   staff: it can't open your home folder, read your processes' arguments and environment, signal them, or use your
#   Postgres shared memory;
# - /private/var/ow-review: its home (its own, mode 700), which holds the pnpm store its installs use;
# - /private/etc/sudoers.d/ow-review: one rule, checked with visudo, that lets you (and only you) start the sandbox and
#   `kill` as _owreview without a password. It gives _owreview nothing: it can't use sudo.
set -euo pipefail

NAME=_owreview
HOME_DIR=/private/var/ow-review
RULE_FILE=/private/etc/sudoers.d/ow-review

if [ "$(id -u)" != 0 ]; then
  echo "Run it with sudo: sudo $0 $*" >&2
  exit 1
fi
OWNER=${SUDO_USER:-}
if [ -z "$OWNER" ] || [ "$OWNER" = root ]; then
  echo 'Run it with sudo from your own account (not as root), so the rule names you.' >&2
  exit 1
fi

if [ "${1:-}" = --remove ]; then
  pkill -9 -U "$NAME" 2>/dev/null || true
  # What it left: its folders in review copies (you can't delete them without it), its System V shared memory.
  shopt -s nullglob
  for d in /private/tmp/ow-review-*/run-*/{wt,home,fetch}; do
    if [ -d "$d" ] && [ ! -L "$d" ] && [ "$(stat -f %Su "$d")" = "$NAME" ]; then rm -rf "$d"; fi
  done
  ipcs -m -s | awk -v u="$NAME" '($1 == "m" || $1 == "s") && $5 == u { print "-" $1, $2 }' | xargs -n 2 ipcrm 2>/dev/null || true
  rm -f "$RULE_FILE"
  rm -rf "$HOME_DIR"
  dscl . -delete "/Users/$NAME" 2>/dev/null || true
  dscl . -delete "/Groups/$NAME" 2>/dev/null || true
  echo "Removed $NAME, its home, what it left in review copies, and the sudo rule."
  exit 0
fi

if ! grep -Eq '^[#@]includedir /private/etc/sudoers.d' /etc/sudoers; then
  echo '/etc/sudoers does not read /private/etc/sudoers.d: nothing changed.' >&2
  exit 1
fi

if ! dscl . -read "/Users/$NAME" >/dev/null 2>&1; then
  # A free id below 400 (a service account's range), the same for the user and its group.
  ID=
  for i in $(seq 390 -1 350); do
    if ! dscl . -search /Users UniqueID "$i" | grep -q . && ! dscl . -search /Groups PrimaryGroupID "$i" | grep -q .; then
      ID=$i
      break
    fi
  done
  [ -n "$ID" ] || { echo 'No free id between 350 and 390: nothing changed.' >&2; exit 1; }
  dscl . -create "/Groups/$NAME"
  dscl . -create "/Groups/$NAME" PrimaryGroupID "$ID"
  dscl . -create "/Groups/$NAME" RealName 'Optiply Workflows review sandbox'
  dscl . -create "/Groups/$NAME" Password '*'
  dscl . -create "/Users/$NAME"
  dscl . -create "/Users/$NAME" UniqueID "$ID"
  dscl . -create "/Users/$NAME" PrimaryGroupID "$ID"
  dscl . -create "/Users/$NAME" RealName 'Optiply Workflows review sandbox'
  dscl . -create "/Users/$NAME" UserShell /usr/bin/false
  dscl . -create "/Users/$NAME" NFSHomeDirectory "$HOME_DIR"
  dscl . -create "/Users/$NAME" Password '*'
  dscl . -create "/Users/$NAME" IsHidden 1
fi

mkdir -p "$HOME_DIR"
chown "$NAME:$NAME" "$HOME_DIR"
chmod 700 "$HOME_DIR"

TMP=$(mktemp)
trap 'rm -f "$TMP"' EXIT
printf '%s ALL=(%s) NOPASSWD: /usr/bin/sandbox-exec, /bin/kill\n' "$OWNER" "$NAME" >"$TMP"
visudo -cqf "$TMP"
install -m 0440 -o root -g wheel "$TMP" "$RULE_FILE"
visudo -cq

for g in staff admin; do
  if dsmemberutil checkmembership -U "$NAME" -G "$g" | grep -q 'is a member'; then
    echo "Warning: $NAME is a member of $g." >&2
  fi
done
echo "Ready: $NAME (id $(id -u "$NAME")), home $HOME_DIR, and the sudo rule for $OWNER."
