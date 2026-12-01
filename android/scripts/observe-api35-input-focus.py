#!/usr/bin/env python3
"""Observe one fresh API 35 CI emulator without changing its input or tests."""

import collections
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import threading
import time
import xml.etree.ElementTree as ET


ANDROID = Path(__file__).resolve().parents[1]
PACKAGE = r"(?:io\.silentsuite\.android(?:\.test)?|android|com\.(?:android|google\.android)(?:\.[\w]+)*)"
COMPONENT = re.compile(rf"(?<![.\w])({PACKAGE}/\.?[A-Za-z_$][\w.$]{{0,150}})(?![.\w$])", re.ASCII)
WINDOW_LABELS = {
    "Application Not Responding", "BiometricPrompt", "Dream", "InputMethod", "Keyguard",
    "NavigationBar", "NotificationShade", "PermissionDialog", "ScreenDecorOverlay",
    "Splash Screen", "StatusBar", "Toast", "VolumeDialog", "Wallpaper",
}
TEST_MARKER = re.compile(r"(started|finished|failed): ([\w$]+)\(([\w.$]+)\)", re.ASCII)
LOG_ROW = re.compile(r"^(\d+\.\d+)\s+\d+\s+\d+\s+\w\s+(\w+)\s*:\s+(.*)$")
WINDOW_BLOCK = re.compile(r"(?m)^  Window #\d+ Window\{[^ }]+ u\d+ ([^\r\n}]+)\}:")
SNAPSHOT = """dumpsys -t 1 input
echo ---window---
dumpsys -t 1 window
echo ---power---
dumpsys -t 1 power"""


def window_class(value):
    match = COMPONENT.search(value)
    if match:
        return match[1]
    window = re.fullmatch(r"Window\{[^ }]+ u\d+ ([^}]+)\}", value)
    normalized = window[1] if window else re.sub(r"^(?:[0-9a-f]+ )?(?:u\d+ )?", "", value)
    for label in sorted(WINDOW_LABELS):
        if re.fullmatch(rf"{re.escape(label)}(?:\d+|[- ].*)?", normalized):
            return label
    if normalized in {"null", "<none>"}:
        return "none"
    return "unclassified"


def field(pattern, text):
    match = re.search(pattern, text, re.MULTILINE)
    return match[1] if match else None


def parse_snapshot(raw):
    input_dump, sep, remainder = raw.partition("---window---")
    window_dump, sep2, power_dump = remainder.partition("---power---")
    if not sep or not sep2:
        return {"available": False}
    focus_block = re.search(r"^\s*FocusedWindows:[ \t]*(<none>)?\n((?: +displayId=.*\n)*)", input_dump, re.MULTILINE)
    focused_display = field(r"^\s*FocusedDisplayId: (\d+)$", input_dump)
    input_focus = None
    if focus_block:
        name = field(rf"^\s*displayId={focused_display or '0'}, name='(.*)'$", focus_block[2])
        input_focus = window_class(name) if name is not None else "none"
    wm_focus = field(r"^\s*mCurrentFocus=(.+)$", window_dump)
    focused_app = field(r"^\s*mFocusedApp=(.+)$", window_dump)
    windows = []
    blocks = WINDOW_BLOCK.split(window_dump.partition("WINDOW MANAGER WINDOWS")[2])
    for title, body in zip(blocks[1::2], blocks[2::2]):
        if len(windows) == 24:
            break
        if not re.search(r"^\s*isOnScreen=true$", body, re.MULTILINE):
            continue
        label = window_class(title)
        owner = field(rf"\bpackage=({PACKAGE})\s", body)
        kind = field(r"\bty=([A-Z][A-Z_]{1,39}|\d{1,5})(?=\s|})", body)
        windows.append({
            "class": label,
            "package": owner,
            "type": kind,
            "visible": field(r"^\s*isVisible=(true|false)$", body),
        })
    keyguard = window_dump.partition("KeyguardServiceDelegate\n")[2]
    state = {
        "inputDisplay": focused_display,
        "inputFocus": input_focus,
        "wmFocus": window_class(wm_focus) if wm_focus else None,
        "focusedApp": window_class(focused_app) if focused_app else None,
        "onScreenWindows": windows,
        "wakefulness": field(r"^\s*mWakefulness=(Awake|Asleep|Dreaming|Dozing)$", power_dump),
        "screenOnEarly": field(r"\bmScreenOnEarly=(true|false)\b", window_dump),
        "screenOnFully": field(r"\bmScreenOnFully=(true|false)\b", window_dump),
    }
    for name in ("showing", "occluded", "inputRestricted", "dreaming"):
        state[f"keyguard_{name}"] = field(rf"^\s*{name}=(true|false)$", keyguard)
    state["keyguard_screenState"] = field(r"^\s*screenState=(SCREEN_STATE_[A-Z_]+)$", keyguard)
    return state


def read_snapshot():
    try:
        result = subprocess.run(
            ["adb", "shell", SNAPSHOT], capture_output=True, text=True, errors="replace", timeout=5,
        )
    except (OSError, subprocess.TimeoutExpired):
        return {"available": False}
    return parse_snapshot(result.stdout) if result.returncode == 0 else {"available": False}


class Observation:
    def __init__(self):
        self.lock = threading.Lock()
        self.stop = threading.Event()
        self.recent = collections.deque(maxlen=240)
        self.boot = []
        self.first_failure_context = []
        self.first_failure = None
        self.counts = collections.Counter()

    def record(self, entry):
        with self.lock:
            self.counts[entry["kind"]] += 1
            if len(self.boot) < 30:
                self.boot.append(entry)
            if entry["kind"] == "failed" and self.first_failure is None:
                self.first_failure = entry
                self.first_failure_context.extend(self.recent)
            if self.first_failure and len(self.first_failure_context) < 300:
                self.first_failure_context.append(entry)
            self.recent.append(entry)

    def poll(self):
        previous = None
        while not self.stop.is_set():
            state = read_snapshot()
            if state != previous:
                self.record({"kind": "snapshot", "hostEpoch": time.time(), **state})
                previous = state
            self.stop.wait(2)

    def read_log(self, stream, methods):
        for line in stream:
            match = LOG_ROW.match(line)
            if not match:
                continue
            stamp, tag, body = match.groups()
            context = {"deviceEpoch": float(stamp)}
            if tag == "TestRunner":
                marker = TEST_MARKER.fullmatch(body.strip())
                if marker and (marker[3], marker[2]) in methods:
                    self.record({"kind": marker[1], "class": marker[3], "method": marker[2], **context})
            elif tag == "input_focus":
                focus = re.match(r"^\[?Focus (entering|leaving) (.*?)(?:,\s*reason=|\]?$)", body)
                if focus:
                    self.record({"kind": "inputFocus", "change": focus[1], "class": window_class(focus[2]), **context})
            elif tag == "wm_set_resumed_activity":
                self.record({"kind": "resumed", "class": window_class(body), **context})


def summarize_junit(methods):
    counts = collections.Counter()
    unsuccessful = set()
    for path in (ANDROID / "app/build/outputs/androidTest-results/connected").rglob("*.xml"):
        for case in ET.parse(path).getroot().iter("testcase"):
            method = case.get("classname"), case.get("name")
            counts[method] += 1
            if len(case) and method in methods:
                unsuccessful.add(method)
    return {
        "expected": len(methods),
        "executed": sum(counts.values()),
        "missing": len(methods - counts.keys()),
        "unexpected": len(counts.keys() - methods),
        "duplicates": sum(count > 1 for count in counts.values()),
        "failedOrSkipped": sorted(unsuccessful),
    }


def run_baseline():
    milestones = set()
    with subprocess.Popen(
        ["bash", "scripts/run-focused-runtime-with-navigation.sh", "35", "all", "2"],
        cwd=ANDROID, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace",
    ) as runtime:
        for line in runtime.stdout:
            task = re.match(r"^> Task :app:(assembleDebug|assembleDebugAndroidTest|connectedDebugAndroidTest)\b", line)
            if task:
                milestones.add(task[1])
            if "Could not resolve all" in line:
                milestones.add("dependencyResolutionFailed")
            if "No connected devices" in line:
                milestones.add("noConnectedDevices")
        return runtime.wait(), sorted(milestones)


def main(output):
    ledger = json.loads((ANDROID / "scripts/focused-runtime-ledger-v1.json").read_bytes())
    methods = {(owner, method) for owner, names in ledger["classes"].items() for method in names}
    observation = Observation()
    logcat = subprocess.Popen(
        ["adb", "logcat", "-T", "1", "-v", "epoch", "-b", "events", "-b", "main",
         "-s", "input_focus:I", "wm_set_resumed_activity:I", "TestRunner:I"],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, errors="replace",
    )
    reader = threading.Thread(target=observation.read_log, args=(logcat.stdout, methods), daemon=True)
    poller = threading.Thread(target=observation.poll, daemon=True)
    reader.start()
    observation.record({"kind": "beforeNavigation", "hostEpoch": time.time(), **read_snapshot()})
    poller.start()
    try:
        # Run the production command and keep its exit code. The underlying reports can
        # contain assertion text, so only the ledger summary and filtered trace leave CI.
        runtime_exit, milestones = run_baseline()
    finally:
        observation.stop.set()
        poller.join(timeout=6)
        logcat_alive_at_exit = logcat.poll() is None
        logcat.terminate()
        try:
            logcat.wait(timeout=3)
        except subprocess.TimeoutExpired:
            logcat.kill()
            logcat.wait()
        reader.join(timeout=1)
    try:
        junit = summarize_junit(methods)
    except (OSError, ET.ParseError):
        junit = {"available": False}
    with observation.lock:
        trace = {
            "api": 35,
            "shard": "35:all",
            "checkout": os.environ.get("GITHUB_SHA"),
            "run": os.environ.get("GITHUB_RUN_ID"),
            "attempt": os.environ.get("GITHUB_RUN_ATTEMPT"),
            "runtimeExit": runtime_exit,
            "runtimeMilestones": milestones,
            "logcatAliveAtExit": logcat_alive_at_exit,
            "counts": observation.counts,
            "junit": junit,
            "boot": observation.boot,
            "firstFailure": observation.first_failure,
            "firstFailureContext": observation.first_failure_context,
            "tail": list(observation.recent),
        }
    output.write_text(json.dumps(trace, indent=2) + "\n", encoding="utf-8")
    print(f"API 35 runtime exit={runtime_exit}, methods={junit.get('executed', 'unavailable')}, "
          f"focus events={observation.counts['inputFocus']}")
    if runtime_exit:
        return runtime_exit
    return int(
        junit.get("executed") != 293
        or any(junit[key] for key in ("missing", "unexpected", "duplicates", "failedOrSkipped"))
        or not observation.counts["inputFocus"]
    )


if __name__ == "__main__":
    sys.exit(main(Path(sys.argv[1])))
