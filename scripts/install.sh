#!/bin/zsh
# Build Mailview and install it on this Mac and on other Macs over SSH (tailnet).
#   scripts/install.sh               build, install here
#   scripts/install.sh user@host     build, install here and on another Mac
# SSH aliases work too. MAILVIEW_SSH_USER supplies a user for hosts without one.
#   NO_BUILD=1 scripts/install.sh    install the last build
# The old app is kept in ~/.mailview-backup/ on each Mac. No accounts or tokens are copied:
# each Mac keeps its own Google sign-ins in ~/.config/mailview.
set -euo pipefail
cd "${0:A:h}/.."
export PATH="$HOME/.rustup/toolchains/stable-aarch64-apple-darwin/bin:/opt/homebrew/bin:$PATH"

for h in "$@"; do
  [[ -n $h && $h != -* && ${h#*@} != -* ]] || { echo "Invalid SSH host" >&2; exit 1; }
done
APP=src-tauri/target/release/bundle/macos/Mailview.app
if [[ -z "${NO_BUILD:-}" ]]; then
  npx --yes @tauri-apps/cli@2 build --bundles app >/dev/null
fi
[[ -d $APP ]] || { echo "No build at $APP"; exit 1; }
STAMP=$(date +%Y%m%d-%H%M%S)
BUILD_TMP=$(mktemp -d)
ZIP="$BUILD_TMP/Mailview.zip"
trap 'rm -f "$ZIP"; rmdir "$BUILD_TMP"' EXIT
ditto -c -k --keepParent "$APP" "$ZIP"
ZIP_SHA=$(shasum -a 256 < "$ZIP" | cut -d ' ' -f 1)
SUM=$(shasum -a 256 "$APP/Contents/MacOS/mailview" | cut -c1-16)

# A subshell, so the EXIT trap still knows the local names, also after a failure.
install_remote() (  # $1 = host ("" for this Mac)
  local run=(zsh -c) host=$1 stage
  if [[ -n $host ]]; then
    if [[ $host != *@* && -n ${MAILVIEW_SSH_USER:-} ]]; then
      host="${MAILVIEW_SSH_USER}@${host}"
    fi
    [[ $host != -* ]] || { echo "Invalid SSH user" >&2; return 1; }
    run=(ssh -o BatchMode=yes "$host")
  fi
  stage=$("${run[@]}" 'mktemp -d /tmp/mailview.XXXXXXXXXX')
  [[ $stage =~ '^/tmp/mailview\.[a-zA-Z0-9]{10}$' ]] || { echo "Invalid staging folder" >&2; return 1; }
  trap '"${run[@]}" "rm -f $stage/Mailview.zip; rmdir $stage"' EXIT
  if [[ -n $host ]]; then
    scp -q -o BatchMode=yes "$ZIP" "${host}:$stage/Mailview.zip"
  else
    cp "$ZIP" "$stage/Mailview.zip"
  fi
  # Quit (⌘Q) only hides the window. Do not wait on that AppleScript: it returns when
  # the app exits, and the app does not exit. SIGTERM exits 0, so launchd (crash-only
  # KeepAlive) does not restart the old app mid-install. The pattern is the app itself,
  # not a `mailview mcp` bridge.
  "${run[@]}" "set -e
    actual=\$(shasum -a 256 < '$stage/Mailview.zip' | cut -d ' ' -f 1)
    [ \"\$actual\" = '$ZIP_SHA' ] || { echo 'Mailview download did not match the build.' >&2; exit 1; }
    # A Background agent would otherwise claim the database mid-install. Remember
    # the opt-in across failures and re-run the installed binary, not the old one.
    mkdir -p ~/.mailview-backup
    bin=~/Applications/Mailview.app/Contents/MacOS/mailview
    plist=~/Library/LaunchAgents/com.dawsonschrader.mailview.standby.plist
    pending=~/.mailview-backup/standby.pending
    if [ -f \"\$plist\" ] || [ -f \"\$pending\" ]; then
      touch \"\$pending\"
      restore_standby() {
        [ -x \"\$bin\" ] || return 0
        if \"\$bin\" help standby >/dev/null 2>&1; then
          \"\$bin\" standby on || return 1
        else
          echo 'This version has no standby command. Standby is off.'
        fi
        rm -f \"\$pending\"
      }
      trap restore_standby EXIT
      if [ -f \"\$plist\" ]; then
        \"\$bin\" standby off
        for i in 1 2 3 4 5 6 7 8 9 10; do
          pgrep -u \"\$(id -u)\" -f 'Mailview.app/Contents/MacOS/mailview serve --standby\$' >/dev/null || break
          sleep 1
        done
        if pgrep -u \"\$(id -u)\" -f 'Mailview.app/Contents/MacOS/mailview serve --standby\$' >/dev/null; then
          echo 'Standby did not stop. Nothing changed.' >&2; exit 1
        fi
      fi
    fi
    app='Mailview.app/Contents/MacOS/mailview( (--background|-psn_[0-9_]+))*\$'
    stop_app() {
      pkill -TERM -f \"\$app\" 2>/dev/null || true
      for i in 1 2 3 4 5 6 7 8 9 10; do pgrep -f \"\$app\" >/dev/null || return 0; sleep 1; done
      pkill -KILL -f \"\$app\" 2>/dev/null || true
      for i in 1 2 3 4 5; do pgrep -f \"\$app\" >/dev/null || return 0; sleep 1; done
      return 1
    }
    osascript -e 'tell application \"Mailview\" to quit' >/dev/null 2>&1 & sleep 2
    stop_app || { echo \"\$(hostname -s): Mailview did not stop. Nothing changed.\"; exit 1; }
    [[ -d ~/Applications/Mailview.app ]] && mv ~/Applications/Mailview.app ~/.mailview-backup/Mailview.app.$STAMP
    ditto -x -k '$stage/Mailview.zip' ~/Applications/
    xattr -dr com.apple.quarantine ~/Applications/Mailview.app
    # An agent's \`mailview mcp\` bridge opens the app when it is gone. It can start the old one
    # between the stop and the move, and that one keeps running from the backup folder.
    stop_app || { echo \"\$(hostname -s): the old Mailview still runs. Quit it, then open Mailview.\"; exit 1; }
    # A clean environment: the app must not keep the keys of the shell or agent that installs it.
    env -i HOME=\"\$HOME\" USER=\"\$(id -un)\" PATH=/usr/bin:/bin:/usr/sbin:/sbin open -g -a ~/Applications/Mailview.app; sleep 5
    pid=\$(pgrep -f \"\$app\" | head -1)
    [ -n \"\$pid\" ] || { echo \"\$(hostname -s): Mailview did not start.\"; exit 1; }
    if lsof -a -p \"\$pid\" -d txt -Fn 2>/dev/null | grep -q '/.mailview-backup/'; then
      echo \"\$(hostname -s): the old Mailview runs. Quit it, then open Mailview.\"; exit 1
    fi
    echo \"\$(hostname -s): running \$(shasum -a 256 ~/Applications/Mailview.app/Contents/MacOS/mailview | cut -c1-16)\""
)

echo "build $SUM"
install_remote ""
for h in "$@"; do install_remote "$h"; done
