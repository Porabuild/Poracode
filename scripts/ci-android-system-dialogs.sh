#!/usr/bin/env bash
# Keep platform error dialogs off the disposable CI emulator before tests run.
#
# The software-rendered emulator on a two-core runner can raise "System UI isn't
# responding" while it boots. Nobody answers that dialog, so it covers the
# screen for the whole session: UiAutomator cannot see the permission dialog
# underneath it and global Back never reaches the app.
#
# This only stops the dialog from being drawn. The platform still logs the ANR
# or crash and kills the offending process, so a failure in the app under test
# still fails the run.
set -euo pipefail

serial="$(adb get-serialno)"
if ! [[ "$serial" =~ ^emulator-[0-9]+$ ]]; then
  echo "::error::Refusing to change system dialog settings on a non-emulator device." >&2
  exit 1
fi

# sys.boot_completed alone races the settings and activity services.
for attempt in $(seq 1 60); do
  if adb shell settings put global hide_error_dialogs 1 >/dev/null 2>&1 &&
    adb shell am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS >/dev/null 2>&1; then
    break
  fi
  if [ "$attempt" -eq 60 ]; then
    echo "::error::Settings and activity services did not become ready after boot." >&2
    exit 1
  fi
  sleep 2
done
test "$(adb shell settings get global hide_error_dialogs | tr -d '\r')" = "1"

# The setting does not remove a dialog raised during boot; the broadcast above
# does. Confirm the screen is clear instead of assuming it.
windows="$(adb shell dumpsys window windows)"
if grep -E 'Window\{[^}]* Application (Not Responding|Error):' <<<"$windows"; then
  echo "::error::A system error dialog still covers the emulator screen." >&2
  exit 1
fi
