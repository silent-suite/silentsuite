#!/usr/bin/env python3
"""Run the canonical API 35 suite and retain allowlisted drawer/termination evidence."""

from collections import Counter
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import xml.etree.ElementTree as ET


ANDROID = Path(__file__).resolve().parents[1]
RESULTS = ANDROID / "app/build/outputs/androidTest-results/connected"
DRAWER = ("io.silentsuite.sync.ui.AccountDrawerSignOutRuntimeTest", "systemBackClosesDrawerWithoutFinishing")
MARKER = "API35_DRAWER_FOCUS_V1="
CAPTURE_ERROR = "API35_DRAWER_FOCUS_CAPTURE_ERROR"
PACKAGE = r"(?:io\.silentsuite\.android(?:\.test)?|android|com\.(?:android|google\.android)(?:\.[A-Za-z0-9_]+)*)"
COMPONENT = re.compile(rf"{PACKAGE}/\.?[A-Za-z_$][\w.$]{{0,150}}", re.ASCII)
LABELS = {
    "Application Not Responding", "BiometricPrompt", "Dream", "InputMethod", "Keyguard",
    "NavigationBar", "NotificationShade", "PermissionDialog", "ScreenDecorOverlay",
    "Splash Screen", "StatusBar", "Toast", "VolumeDialog", "Wallpaper",
    "none", "unavailable", "unclassified",
}
STATES = {"activityFocus", "decorFocus", "decorVisible", "drawerOpen", "finishing"}
READS = {"input", "window", "power", "activity", "events"}
TIME_KEYS = {
    "failedMs", "injectionStartedMs", "injectionReturnedMs", "snapshotStartedMs",
    "snapshotFinishedMs", "focusHistoryStartMs",
}
GRADLE_SIGNALS = {
    "DEPENDENCY_RESOLUTION": r"Could not resolve all|Could not resolve (?:com|org|io|androidx)\.",
    "BUILD_ERROR": r"^> Task :[^ ]+(?:compile|assemble)[^ ]* FAILED\b|^e: .*\.(?:kt|java):",
    "DEVICE_UNAVAILABLE": r"No connected devices|Device (?:not found|offline|disconnected)|Connection to the device.*lost",
    "INSTALL_ERROR": r"INSTALL_FAILED_|Failed to install APK",
    "INSTRUMENTATION_PROCESS_CRASH": r"Process crashed while executing|Process crashed before executing|"
                                     r"Instrumentation run failed due to ['\"]Process crashed",
    "INSTRUMENTATION_ABORTED": r"INSTRUMENTATION_FAILED|Instrumentation run failed|"
                               r"Test run failed to complete|Test run aborted",
    "GRADLE_DAEMON_LOST": r"Gradle build daemon disappeared|Gradle build daemon has disappeared",
    "GRADLE_JVM_OOM": r"Gradle build daemon.*(?:out of memory|JVM heap space)",
    "UNATTRIBUTED_JAVA_OOM": r"OutOfMemoryError: (?:Java heap space|GC overhead limit exceeded)",
}
ANDROID_RUNTIME = re.compile(r"^\d\d-\d\d \d\d:\d\d:\d\d\.\d+\s+(\d+)\s+\d+\s+E AndroidRuntime\s*:\s+(.*)$")
CRASH_PROCESS = re.compile(r"Process: (io\.silentsuite\.android(?:\.test)?|system_server), PID: (\d+)$")
OOM = re.compile(r"(?:Caused by: )?java\.lang\.OutOfMemoryError(?::|$)")


def identity():
    return {"run": os.environ.get("GITHUB_RUN_ID"), "attempt": os.environ.get("GITHUB_RUN_ATTEMPT"),
            "checkout": os.environ.get("GITHUB_SHA")}


def known_class(value):
    return isinstance(value, str) and len(value) <= 232 and (value in LABELS or COMPONENT.fullmatch(value))


def milliseconds(value):
    return type(value) is int and (value == 0 or 10**12 <= value < 10**13)


def valid_probe(probe, expected):
    if not isinstance(probe, dict) or set(probe) != (
        set(expected) | TIME_KEYS | {"before", "lastPoll", "snapshot", "reads", "focusHistory", "focusHistoryOmitted"}
    ):
        return False
    if not all(probe[key] == expected[key] for key in expected):
        return False
    if not all(milliseconds(probe[key]) for key in TIME_KEYS):
        return False
    for key in ("before", "lastPoll"):
        state = probe[key]
        if state is not None and not (
            isinstance(state, dict) and set(state) == STATES | {"epochMs"}
            and milliseconds(state["epochMs"]) and all(type(state[item]) is bool for item in STATES)
        ):
            return False
    if not isinstance(probe["reads"], dict) or set(probe["reads"]) != READS or not all(
        value in ("READ", "EMPTY", "LIMIT", "UNAVAILABLE") for value in probe["reads"].values()
    ):
        return False
    snapshot = probe["snapshot"]
    window_classes = {"inputFocus", "wmFocus", "resumed"}
    booleans = {"screenOnFully", "keyguardShowing", "keyguardOccluded", "keyguardInputRestricted"}
    if not isinstance(snapshot, dict) or set(snapshot) != window_classes | booleans | {
        "wakefulness", "keyguardScreen", "visibleWindows"
    }:
        return False
    if not all(known_class(snapshot[key]) for key in window_classes):
        return False
    if not all(snapshot[key] in ("", "true", "false") for key in booleans):
        return False
    if snapshot["wakefulness"] not in ("", "Awake", "Asleep", "Dreaming", "Dozing"):
        return False
    if snapshot["keyguardScreen"] not in (
        "", "SCREEN_STATE_OFF", "SCREEN_STATE_TURNING_ON", "SCREEN_STATE_ON", "SCREEN_STATE_TURNING_OFF"
    ):
        return False
    windows = snapshot["visibleWindows"]
    if not isinstance(windows, list) or len(windows) > 8:
        return False
    for window in windows:
        if not isinstance(window, dict) or set(window) != {"class", "package", "type", "visible"}:
            return False
        if not (
            known_class(window["class"]) and isinstance(window["package"], str)
            and len(window["package"]) <= 90 and re.fullmatch(rf"(?:{PACKAGE})?", window["package"])
            and isinstance(window["type"], str) and re.fullmatch(r"(?:[A-Z][A-Z_]{1,39}|\d{1,5})?", window["type"])
            and window["visible"] in ("", "true", "false")
        ):
            return False
    history = probe["focusHistory"]
    omitted = probe["focusHistoryOmitted"]
    return (
        type(omitted) is int and 0 <= omitted < 65_536 and isinstance(history, list) and len(history) <= 15
        and all(
            isinstance(event, dict) and set(event) == {"class", "change", "epochMs"}
            and known_class(event["class"]) and event["change"] in ("entering", "leaving")
            and milliseconds(event["epochMs"])
            and probe["focusHistoryStartMs"] <= event["epochMs"] <= probe["failedMs"]
            for event in history
        )
    )


def collect_junit(methods, marker_lines):
    counts, failed, skipped = Counter(), set(), set()
    parsed = True
    for path in RESULTS.rglob("*.xml"):
        try:
            root = ET.parse(path).getroot()
        except (OSError, ET.ParseError):
            parsed = False
            continue
        for case in root.iter("testcase"):
            pair = case.get("classname"), case.get("name")
            counts[pair] += 1
            if pair not in methods:
                continue
            for result in case:
                if result.tag in ("failure", "error"):
                    failed.add(pair)
                    if pair == DRAWER:
                        marker_lines.extend(
                            line for line in (result.text or "").splitlines()
                            if MARKER in line or CAPTURE_ERROR in line
                        )
                else:
                    skipped.add(pair)
    return {
        "xmlParsed": parsed,
        "expected": len(methods),
        "executed": sum(counts.values()),
        "missing": len(methods - counts.keys()),
        "unexpected": len(counts.keys() - methods),
        "duplicates": sum(count > 1 for count in counts.values()),
        "failed": sorted(failed),
        "skipped": sorted(skipped),
        "drawerExecuted": counts[DRAWER] == 1,
    }


def scan_retained_logs(marker_lines):
    signals = set()
    for path in RESULTS.rglob("logcat-*.txt"):
        drawer = path.name == f"logcat-{DRAWER[0]}-{DRAWER[1]}.txt"
        crash_report = path.name in {
            "logcat-io.silentsuite.android-crash-report.txt",
            "logcat-io.silentsuite.android.test-crash-report.txt",
        }
        fatal, process, oom = set(), {}, set()
        crash_report_oom = False
        with path.open(encoding="utf-8", errors="replace") as stream:
            for line in stream:
                if drawer and (MARKER in line or CAPTURE_ERROR in line):
                    marker_lines.append(line)
                if crash_report and OOM.match(line.strip()):
                    crash_report_oom = True
                row = ANDROID_RUNTIME.match(line)
                if not row:
                    continue
                pid, text = row.groups()
                if text.startswith("FATAL EXCEPTION:"):
                    fatal.add(pid)
                named = CRASH_PROCESS.fullmatch(text)
                if named and named[2] == pid:
                    process[pid] = "SYSTEM_SERVER" if named[1] == "system_server" else "APP_OR_INSTRUMENTATION"
                if OOM.match(text):
                    oom.add(pid)
        for pid in fatal & process.keys():
            signals.add(f"{process[pid]}_{'OOM' if pid in oom else 'FATAL'}")
        # This file is emitted by UTP only after it recognizes a crash in the target test process.
        if crash_report and path.stat().st_size:
            signals.add("APP_OR_INSTRUMENTATION_OOM" if crash_report_oom else "APP_OR_INSTRUMENTATION_FATAL")
    return signals


def capture_status(marker_lines, expected, junit):
    records, invalid = {}, False
    capture_error = False
    for line in marker_lines:
        if MARKER not in line:
            capture_error = True
            continue
        raw = line.split(MARKER, 1)[1][:8192]
        try:
            probe, _ = json.JSONDecoder().raw_decode(raw)
            if not valid_probe(probe, expected):
                raise ValueError
        except (ValueError, KeyError, TypeError):
            invalid = True
            continue
        records[json.dumps(probe, sort_keys=True)] = probe
    if invalid or len(records) > 1 or ((records or capture_error) and DRAWER not in junit["failed"]):
        return "INVALID", None
    if records:
        return "RECORDED", next(iter(records.values()))
    if DRAWER in junit["failed"]:
        return ("CAPTURE_ERROR" if capture_error else "MISSING_ON_FAILURE"), None
    return ("NOT_TRIGGERED" if junit["drawerExecuted"] else "NOT_REACHED"), None


def run_baseline():
    milestones, signals = set(), set()
    with subprocess.Popen(
        ["bash", "scripts/run-focused-runtime-with-navigation.sh", "35", "all", "2"],
        cwd=ANDROID, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace",
    ) as runtime:
        for raw in runtime.stdout:
            line = re.sub(r"\x1b\[[0-9;]*m", "", raw)
            task = re.match(r"^> Task :app:(assembleDebug|assembleDebugAndroidTest|connectedDebugAndroidTest)\b", line)
            if task:
                milestones.add(task[1])
            for signal, pattern in GRADLE_SIGNALS.items():
                if re.search(pattern, line, re.IGNORECASE):
                    signals.add(signal)
        return runtime.wait(), sorted(milestones), signals


def run(output):
    expected = identity()
    write_trace(output, {
        **expected, "api": 35, "shard": "35:all", "testOutcome": "INCOMPLETE",
        "termination": "RUNTIME_OR_COLLECTOR_INTERRUPTED",
    })
    ledger = json.loads((ANDROID / "scripts/focused-runtime-ledger-v1.json").read_bytes())
    methods = {(owner, method) for owner, names in ledger["classes"].items() for method in names}
    runtime_exit, milestones, signals = run_baseline()
    if runtime_exit in (124, 137):
        signals.add("RUNTIME_DEADLINE_OR_KILL")
    marker_lines = []
    junit = collect_junit(methods, marker_lines)
    signals |= scan_retained_logs(marker_lines)
    probe_status, probe = capture_status(marker_lines, expected, junit)
    timeline_valid = bool(probe and 0 < probe["injectionStartedMs"] <= probe["injectionReturnedMs"]
                          <= probe["failedMs"] <= probe["snapshotStartedMs"] <= probe["snapshotFinishedMs"])
    full = (
        junit["xmlParsed"] and junit["expected"] == junit["executed"] == 293
        and not any(junit[key] for key in ("missing", "unexpected", "duplicates", "skipped"))
    )
    if full and junit["failed"] and runtime_exit:
        outcome, termination = "FAIL", "COMPLETE_ASSERTIONS"
    elif full and not junit["failed"] and not runtime_exit:
        outcome, termination = "PASS", "COMPLETE_ASSERTIONS"
    else:
        outcome = "INCOMPLETE"
        if junit["executed"]:
            termination = "PARTIAL_INSTRUMENTATION"
        elif "connectedDebugAndroidTest" in milestones:
            termination = "DEVICE_OR_INSTRUMENTATION_SETUP"
        else:
            termination = "BUILD_OR_RUNNER_SETUP"
    trace = {
        **expected, "api": 35, "shard": "35:all", "runtimeExit": runtime_exit,
        "runtimeMilestones": milestones, "testOutcome": outcome, "termination": termination,
        "reasonSignals": sorted(signals), "junit": junit, "probeStatus": probe_status,
        "injectionTimelineValid": timeline_valid, "drawerProbe": probe,
    }
    write_trace(output, trace)
    print(f"API 35 tests={outcome}, executed={junit['executed']}, probe={probe_status}, termination={termination}")
    return runtime_exit or int(outcome != "PASS" or probe_status != "NOT_TRIGGERED")


def finalize(output):
    if output.is_file():
        return
    emulator_admitted = os.environ.get("NATIVE_ADMISSION") == "success" and os.environ.get("KVM_SETUP") == "success"
    outcome = "EMULATOR_OR_COLLECTOR_SETUP" if emulator_admitted else "RUNNER_OR_NATIVE_SETUP"
    trace = {
        **identity(), "api": 35, "shard": "35:all", "testOutcome": "NOT_RUN",
        "termination": outcome, "probeStatus": "NOT_REACHED",
    }
    write_trace(output, trace)


def write_trace(output, trace):
    temporary = output.with_suffix(".tmp")
    temporary.write_text(json.dumps(trace, indent=2) + "\n", encoding="utf-8")
    temporary.replace(output)


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--finalize":
        finalize(Path(sys.argv[2]))
    else:
        sys.exit(run(Path(sys.argv[1])))
