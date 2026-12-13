#!/bin/sh
# Rebuilds and installs the newest Klipt (Linux package). The app's update bar shows the command
# that runs this; it asks for your password once, at the start, and answers pacman's questions.
set -eu

echo "Klipt update: your password is needed once, to install the package at the end."
sudo -v
# The build can take longer than sudo remembers the password: keep it fresh until this ends.
( while sleep 50; do sudo -n -v 2>/dev/null || exit 0; done ) &
keepalive=$!
trap 'kill "$keepalive" 2>/dev/null || true' EXIT

# Not from inside the folder this removes (an earlier run may have left the shell there).
cd "$HOME"
rm -rf /tmp/klipt-update
if [ "${1:-}" = dev ]; then
  # The Dev update channel (Settings → About): whatever is on main right now.
  ref=main
  export KLIPT_REF="branch=main"
  echo "Klipt update: building main (dev)"
else
  # The newest release (vX.Y.Z tag), not whatever is on main right now.
  ref=$(git ls-remote --tags --refs --sort=-version:refname https://github.com/cRaZy92/klipt 'v*.*.*' |
    sed -n '1s|.*refs/tags/||p')
  [ -n "$ref" ] || { echo "Klipt update: couldn't find the newest release" >&2; exit 1; }
  export KLIPT_REF="tag=$ref"
  echo "Klipt update: building $ref"
fi
git clone --depth 1 --branch "$ref" https://github.com/cRaZy92/klipt /tmp/klipt-update
cd /tmp/klipt-update/packaging/aur
# makepkg's own -s/-i run `sudo -k pacman`, which forgets the password and asks again. So this
# installs the build dependencies and the finished package itself, with the password from above.
deps=$(makepkg --printsrcinfo | sed -n 's/^[[:space:]]*\(make\)\{0,1\}depends = //p')
# Only what's missing: pacman -T knows that e.g. rustup already provides rust and cargo.
# shellcheck disable=SC2086 # one package name per word
missing=$(pacman -T $deps || true)
if [ -n "$missing" ]; then
  # shellcheck disable=SC2086
  sudo pacman -S --needed --noconfirm $missing
fi
makepkg --noconfirm
# shellcheck disable=SC2046 # the package file paths
sudo pacman -U --noconfirm $(makepkg --packagelist)

echo
# Restart a running Klipt (only this user's) on the new version. SIGTERM quits it the way the
# tray's Quit does; a copy that doesn't stop in time is killed (its recorder helper stops with it).
pids=$(pgrep -x -u "$(id -u)" klipt-desktop || true)
if [ -z "$pids" ]; then
  echo "Klipt is updated. Start it to use the new version."
  exit 0
fi
echo "Klipt is updated. Restarting Klipt in 5 seconds (Ctrl+C to restart it yourself later)..."
sleep 5
# shellcheck disable=SC2086 # one PID per word
kill $pids 2>/dev/null || true
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  # shellcheck disable=SC2086
  kill -0 $pids 2>/dev/null || break
  sleep 0.5
done
# shellcheck disable=SC2086
if kill -0 $pids 2>/dev/null; then kill -9 $pids 2>/dev/null || true; sleep 0.5; fi
# Detached from this terminal, so closing it doesn't take Klipt along. And in its own
# app-<app id> systemd scope, the way the app menu starts it: the GlobalShortcuts portal names
# the app from that scope, so started plainly from here KDE would see the terminal (e.g.
# "Alacritty") as a new app asking for Klipt's keys, which Klipt itself already holds.
if command -v systemd-run >/dev/null 2>&1; then
  setsid -f systemd-run --user --scope --quiet --unit="app-app.klipt.Klipt-$$" klipt-desktop >/dev/null 2>&1 </dev/null
else
  setsid -f klipt-desktop >/dev/null 2>&1 </dev/null
fi
echo "Klipt restarted on the new version."
