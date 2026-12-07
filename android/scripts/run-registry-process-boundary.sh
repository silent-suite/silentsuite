#!/usr/bin/env bash
# Cross-process persistence gate for the account-creation ownership registry.
#
# Each step is its own `am instrument` invocation, and the app process is terminated before every
# step, so a reader can only see what the writer's production store made durable. App data is never
# cleared and the package is never removed between steps; the reinstall pair reads legacy persisted
# state across an in-place reinstall of the same debug-signed APK (an emulator existing-install
# fixture with legacy state, not an old-version binary upgrade and not release signing).
#
# The same boundary first gates the Notes account-removal allowance, which lives only in the app
# process that made it: a slot minted in one process is refused in the next. Its steps have their
# own test class, output and exact inventory, run before the registry's, and end with a cleanup step.
#
# Last, the app upgrade migrations get their own in-place reinstall of the same APK: an older app
# version is stored, the APK is installed over the existing data, and the first app process after it
# must find the migration done (own class, output and inventory). They run after the registry steps
# so no extra app start falls between the registry's legacy writer and its reader.
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
android_root="$(cd -- "${script_dir}/.." && pwd)"
cd "${android_root}"

api_level="${1:?usage: run-registry-process-boundary.sh API_LEVEL}"
[[ "${api_level}" =~ ^[0-9]+$ ]]

package="io.silentsuite.android"
test_class="io.silentsuite.sync.ui.setup.RegistryProcessBoundaryRuntimeTest"
output="app/build/outputs/androidTest-results/registry-process-boundary"
notes_class="io.silentsuite.sync.ui.NotesRemovalProcessBoundaryRuntimeTest"
notes_output="app/build/outputs/androidTest-results/notes-removal-process-boundary"
upgrade_class="io.silentsuite.sync.AppUpgradeProcessBoundaryRuntimeTest"
upgrade_output="app/build/outputs/androidTest-results/app-upgrade-boundary"
web_calendar_class="io.silentsuite.sync.ui.webapp.WebCalendarProcessBoundaryRuntimeTest"

command -v timeout >/dev/null 2>&1
rm -rf -- "${output}" "${notes_output}" "${upgrade_output}"
mkdir -p -- "${output}" "${notes_output}" "${upgrade_output}"

# The inventories are written on every exit path, so an early failure is recorded, not absent.
write_inventory() {
  status=$?
  trap - EXIT
  python3 "${script_dir}/check-notes-removal-process-boundary.py" "${notes_output}" "${api_level}" || status=1
  python3 "${script_dir}/check-app-upgrade-boundary.py" "${upgrade_output}" "${api_level}" || status=1
  python3 "${script_dir}/check-registry-process-boundary.py" "${output}" "${api_level}" || status=1
  exit "${status}"
}
trap write_inventory EXIT

timeout --signal=TERM --kill-after=10s 1500s \
  ./gradlew app:installDebug app:installDebugAndroidTest --no-daemon -PrequireEtebase16Kb=true

component="$(adb shell pm list instrumentation | tr -d '\r' \
  | sed -n "s|^instrumentation:\([^ ]*\) (target=${package})\$|\1|p")"
if [[ "$(printf '%s\n' "${component}" | grep -c .)" -ne 1 ]]; then
  echo "expected exactly one instrumentation targeting ${package}, got: ${component}" >&2
  exit 1
fi

terminate_app_process() {
  local attempt running
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    adb shell am force-stop "${package}"
    running="$({ adb shell ps -A 2>/dev/null || true; adb shell ps 2>/dev/null || true; } \
      | tr -d '\r' | awk '{print $NF}' | grep -Fx "${package}" || true)"
    [[ -z "${running}" ]] && return 0
    sleep 0.5
  done
  echo "app process still running after force-stop" >&2
  return 1
}

run_step() {
  local step="$1" method="$2" command_status=0
  terminate_app_process
  # adb does not propagate the instrumentation verdict on every API level, so the checker reads
  # the transcript; a timeout (124/137) or adb failure is recorded here and fails the step too.
  timeout --signal=TERM --kill-after=10s 300s \
    adb shell am instrument -w -r \
      -e class "${test_class}#${method}" \
      -e registryBoundaryProbe true \
      "${component}" > "${output}/${step}.txt" 2>&1 || command_status=$?
  printf '%s\n' "${command_status}" > "${output}/${step}.exit"
  tr -d '\r' < "${output}/${step}.txt" | tail -n 5
}

# A Notes removal step: the same separate invocation in a terminated app process, recorded for its
# own checker. A failed step, or an app process that would not stop, fails that step and never stops
# the steps after it, so the cleanup step always runs.
run_notes_step() {
  local step="$1" method="$2" command_status=0
  terminate_app_process || command_status=$?
  timeout --signal=TERM --kill-after=10s 300s \
    adb shell am instrument -w -r \
      -e class "${notes_class}#${method}" \
      "${component}" > "${notes_output}/${step}.txt" 2>&1 || command_status=$?
  printf '%s\n' "${command_status}" > "${notes_output}/${step}.exit"
  tr -d '\r' < "${notes_output}/${step}.txt"
}

# An app upgrade step: the same separate invocation in a terminated app process, recorded for its own
# checker. A failure there fails the lane through the inventory, never the steps after it.
run_upgrade_step() {
  local step="$1" method="$2" command_status=0
  terminate_app_process || command_status=$?
  timeout --signal=TERM --kill-after=10s 300s \
    adb shell am instrument -w -r \
      -e class "${upgrade_class}#${method}" \
      "${component}" > "${upgrade_output}/${step}.txt" 2>&1 || command_status=$?
  printf '%s\n' "${command_status}" > "${upgrade_output}/${step}.exit"
  tr -d '\r' < "${upgrade_output}/${step}.txt" | tail -n 5
}

install_times() {
  adb shell dumpsys package "${package}" | tr -d '\r' | grep -E '^\s*(firstInstallTime|lastUpdateTime)=' | sed 's/^\s*//'
}

# Each process must report exactly the named method's successful completion.
run_checked_step() {
  local class="$1" method="$2" transcript
  shift 2
  terminate_app_process
  transcript="$(timeout --signal=TERM --kill-after=10s 300s adb shell am instrument -w -r \
    "$@" -e class "${class}#${method}" "${component}")"
  printf '%s\n' "${transcript}" | tr -d '\r'
  if ! python3 - "${class}" "${method}" "${transcript}" <<'PY'
import sys
class_name, method, transcript = sys.argv[1:]
lines = [line.strip() for line in transcript.replace("\r", "").splitlines()]
for field, expected in (("class", class_name), ("test", method)):
    prefix = f"INSTRUMENTATION_STATUS: {field}="
    assert {line.removeprefix(prefix) for line in lines if line.startswith(prefix)} == {expected}
assert [line for line in lines if line.startswith("INSTRUMENTATION_STATUS_CODE: ")] == [
    "INSTRUMENTATION_STATUS_CODE: 1", "INSTRUMENTATION_STATUS_CODE: 0"]
assert "INSTRUMENTATION_CODE: -1" in lines and "OK (1 test)" in lines
PY
  then
    adb logcat -d -t 1500 | grep -F 'Web calendar operation failed (' || true
    return 1
  fi
}

# The profile writer leaves an unanswered choice and a separate confirmed deletion.
# The following processes run the real Application startup sweeper.
run_checked_step "${web_calendar_class}" recordsAnOpenChoiceAndAConfirmedDeletionBeforeProcessDeath
run_checked_step "${web_calendar_class}" nextStartupKeepsUnconfirmedDataAndDeletesTheConfirmedProfile
run_checked_step "${web_calendar_class}" laterStartupConfirmsTheProfileIsGoneAndClearsTheDeletionRecord
run_checked_step "${web_calendar_class}" confirmedDeletionOfTheNotesProfileRestoresNativeCustodyOnItsExactRow

# Notes runs before the registry's last pair leaves an unreadable registry behind.
run_notes_step control controlRemovesTheRowWithASlotMintedInTheSameProcess
run_notes_step write writerMintsAnAllowanceAndStopsBeforeTheAnswer
run_notes_step read readerInAFreshProcessIsRefusedWithTheSameVerdictAndFingerprint
run_notes_step cleanup cleanupGivesNotesPendingItsModeBackAndRemovesTheRows

run_step empty-write writerCommitsEmptyRegistryThroughProductionStore
run_step empty-read readerLoadsEmptyRegistryInFreshProcess
run_step populated-write writerCommitsEveryPhaseThroughProductionStore
run_step populated-read readerLoadsEveryPhaseInFreshProcess
run_step legacy-empty-write writerCommitsLegacyNewlineTerminatedEmptyRegistry
run_step legacy-empty-read readerRecoversLegacyPaddedEmptyRegistryInFreshProcess
run_step legacy-populated-write writerCommitsLegacyNewlineTerminatedEveryPhase
run_step legacy-populated-read readerRecoversLegacyPaddedEveryPhaseInFreshProcess
run_step reinstall-write writerCommitsLegacyNewlineTerminatedEveryPhase

apk="$(python3 - <<'PY'
import json, pathlib
matches = []
for path in pathlib.Path("app/build/outputs/apk/debug").glob("output-metadata.json"):
    data = json.loads(path.read_text(encoding="utf-8"))
    if data.get("applicationId") != "io.silentsuite.android":
        continue
    matches += [path.parent / element["outputFile"] for element in data["elements"]]
if len(matches) != 1:
    raise SystemExit(f"expected exactly one debug APK, got {matches}")
print(matches[0])
PY
)"
terminate_app_process
install_times > "${output}/reinstall-before.txt"
sleep 2
reinstall_status=0
timeout --signal=TERM --kill-after=10s 300s adb install -r "${apk}" > "${output}/reinstall-install.txt" 2>&1 || reinstall_status=$?
printf '%s\n' "${reinstall_status}" > "${output}/reinstall-install.exit"
install_times > "${output}/reinstall-after.txt"

run_step reinstall-read readerRecoversLegacyPaddedEveryPhaseInFreshProcess

# The linked-calendar reader checks the package's original install and update times and the
# writer's persisted account, discovery cursor and CalendarProvider event across this reinstall.
linked_class="io.silentsuite.sync.syncadapter.LostBatchAnswerDuplicateRuntimeTest"
linked_method="anExistingInstallDiscoversLinkedCalendarsFromAnOldCursorAndKeepsNativeRows"
run_checked_step "${linked_class}" "${linked_method}" -e linkedDiscoveryPhase write
terminate_app_process
sleep 2
timeout --signal=TERM --kill-after=10s 300s adb install -r "${apk}" | tr -d '\r' | grep -Fx Success
run_checked_step "${linked_class}" "${linked_method}" -e linkedDiscoveryPhase read

# Last: a value no decoder accepts is seeded and must still be unreadable and unchanged after a
# restart. It runs after every other step so no later writer can inherit that state.
run_step malformed-write writerSeedsMalformedRegistryValue
run_step malformed-read readerKeepsMalformedRegistryUnreadableAndUntouchedInFreshProcess

# App upgrade: an old stored version and an account, the calendar and contacts permissions revoked, an
# in-place reinstall, the first process after it, then the permissions granted and a fresh process.
run_upgrade_step tester-seed seedsAnIndependentWebNotesTesterProfileBeforeReinstall
run_upgrade_step seed seedsAnOldAppVersionAndAnAccountBeforeTheUpgrade
upgrade_permissions="android.permission.READ_CALENDAR android.permission.WRITE_CALENDAR android.permission.READ_CONTACTS android.permission.WRITE_CONTACTS"
# Granted first, so the revoke starts from a known state on every API level.
set_upgrade_permissions() {
  local action="$1" status=0 permission
  for permission in ${upgrade_permissions}; do
    timeout --signal=TERM --kill-after=10s 60s adb shell pm "${action}" "${package}" "${permission}" || status=$?
  done
  return "${status}"
}
permission_status=0
{ set_upgrade_permissions grant && set_upgrade_permissions revoke; } > "${upgrade_output}/revoke.txt" 2>&1 || permission_status=$?
printf '%s\n' "${permission_status}" > "${upgrade_output}/revoke.exit"
upgrade_status=0
terminate_app_process || upgrade_status=$?
install_times > "${upgrade_output}/upgrade-before.txt"
sleep 2
timeout --signal=TERM --kill-after=10s 300s adb install -r "${apk}" > "${upgrade_output}/upgrade-install.txt" 2>&1 || upgrade_status=$?
printf '%s\n' "${upgrade_status}" > "${upgrade_output}/upgrade-install.exit"
install_times > "${upgrade_output}/upgrade-after.txt"
run_upgrade_step revoked withoutCalendarAndContactsPermissionsTheAppStartsAndKeepsTheOldVersion
permission_status=0
set_upgrade_permissions grant > "${upgrade_output}/grant.txt" 2>&1 || permission_status=$?
printf '%s\n' "${permission_status}" > "${upgrade_output}/grant.exit"
run_upgrade_step check afterTheGrantTheUpgradeMigrationCompletesInAFreshProcess
run_upgrade_step tester-check theTesterProfileKeepsWebNotesCustodyDuringAReinstallWithoutTheBundle


# API 35 additionally uses an actual predecessor code tree. Its APK shares this job's test signer.
# The APK being upgraded starts with a real provider row and OS switches set in its own process.
if [[ "${api_level}" == 35 && -n "${GITHUB_WORKSPACE:-}" ]]; then
  prior_apk="${GITHUB_WORKSPACE}/system-sync-predecessor/android/app/build/outputs/apk/debug/app-debug.apk"
  test -s "${prior_apk}"
  candidate_apk="${apk}"
  sha256sum "${prior_apk}" "${candidate_apk}"
  terminate_app_process
  adb uninstall "${package}"
  adb install -g "${prior_apk}"
  mapfile -t test_apks < <(find app/build/outputs/apk/androidTest/debug -maxdepth 1 -name '*.apk' -print)
  [[ "${#test_apks[@]}" -eq 1 ]]
  adb install -r "${test_apks[0]}"
  run_checked_step io.silentsuite.sync.syncadapter.SystemSyncPriorInstallRuntimeTest seedCalendarAndAndroidSwitchesOnThePriorBuild
  run_checked_step "${upgrade_class}" priorBuildStoresPendingNativeNotes
  system_sync_before="$(install_times)"
  terminate_app_process
  sleep 2
  system_sync_install="$(timeout --signal=TERM --kill-after=10s 300s adb install -r "${candidate_apk}")"
  system_sync_after="$(install_times)"
  python3 - "${script_dir}" "${system_sync_before}" "${system_sync_install}" "${system_sync_after}" <<'PY_SYNC'
import importlib.util
import pathlib
import sys

script, before, install, after = sys.argv[1:]
spec = importlib.util.spec_from_file_location("check_upgrade", pathlib.Path(script) / "check-app-upgrade-boundary.py")
checker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(checker)
if problem := checker.install_problem(before, install, after):
    raise SystemExit(problem)
print("System sync fixture: in-place APK install verified")
PY_SYNC
  run_checked_step io.silentsuite.sync.syncadapter.SystemSyncUpgradeRuntimeTest upgradedRowPreservesExistingSwitchesAndCanPauseCalendar
  run_checked_step io.silentsuite.sync.syncadapter.SystemSyncUpgradeRuntimeTest freshProcessRetainsThePauseUntilExplicitReenable
  run_checked_step "${upgrade_class}" existingNativeNotesKeepTheirPendingTextAndNativeCustodyAfterUpgrade
fi
