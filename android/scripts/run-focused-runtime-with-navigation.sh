#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 3 ]]; then
  echo "usage: $0 <api-level> <shard> <navigation-mode>" >&2
  exit 2
fi

api_level="$1"
shard="$2"
navigation_mode="$3"

if [[ "$api_level" == 29 && "$shard" != mixed && "${GITHUB_ACTIONS:-}" == true ]]; then
  # On Android 10 the emulator publishes dalvik.vm.heapsize during boot. A
  # zygote started before then can leave system_server with the 16 MiB default.
  # Start the framework once with the published heap, before installing the APKs.
  timeout 120 adb -e shell '
    [ "$(getprop ro.build.version.sdk)" = 29 ] || exit 1
    heap=$(getprop dalvik.vm.heapsize)
    [ "${heap%m}" -gt 16 ] || { echo "Unexpected Android 10 heap size: $heap"; exit 1; }
    original=$(pidof zygote) || exit 1
    echo "Restarting Android 10 framework with heap $heap (zygote $original)"
    # am loses its Binder connection when system_server exits. Verify the restart below.
    am restart
    while :; do
      current=$(pidof zygote)
      if [ -n "$current" ] && [ "$current" != "$original" ] &&
         [ "$(am get-started-user-state 0 2>/dev/null)" = RUNNING_UNLOCKED ]; then
        echo "Android 10 user 0 ready on zygote $current"
        wm dismiss-keyguard
        exit $?
      fi
      sleep 1
    done'
fi

if [[ -n "$navigation_mode" ]]; then
  case "$navigation_mode" in
    2) adb shell cmd overlay enable-exclusive --category com.android.internal.systemui.navbar.gestural ;;
    0) adb shell cmd overlay enable-exclusive --category com.android.internal.systemui.navbar.threebutton ;;
    *) echo "unsupported requested navigation mode: $navigation_mode" >&2; exit 1 ;;
  esac

  actual_navigation_mode=""
  for _ in {1..10}; do
    actual_navigation_mode="$(adb shell settings get secure navigation_mode | tr -d '\r')"
    [[ "$actual_navigation_mode" == "$navigation_mode" ]] && break
    sleep 1
  done
  if [[ "$actual_navigation_mode" != "$navigation_mode" ]]; then
    echo "navigation mode activation failed: expected $navigation_mode, got $actual_navigation_mode" >&2
    exit 1
  fi
fi

exec bash "$(dirname "$0")/run-focused-runtime-tests.sh" "$api_level" "$shard"
