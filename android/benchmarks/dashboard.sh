#!/usr/bin/env bash
set -euo pipefail

[[ $(adb shell getprop ro.kernel.qemu | tr -d '\r') == 1 ]]
[[ $(adb shell getprop ro.build.version.sdk | tr -d '\r') == 35 ]]
adb install -t android/build/dashboard-apks/app.apk
adb install -t android/build/dashboard-apks/test.apk
selector='io.silentsuite.sync.ui.AccountDashboardRuntimeTest#dashboardPerformanceOpenAndReturn'
runner='io.silentsuite.android.test/io.silentsuite.sync.SilentSuiteTestRunner'
output=$(mktemp -d)
for sample in 1 2 3 4 5; do
    adb logcat -c
    adb shell am instrument -w -e class "$selector" "$runner" > "$output/instrument"
    if ! grep -Eq '^OK \(1 test\)' "$output/instrument"; then
        cat "$output/instrument"
        exit 1
    fi
    adb logcat -d -v raw -s DashboardBench:I '*:S' > "$output/sample-$sample"
done

python3 - "$output" <<'PY'
from pathlib import Path
import os
import re
import statistics
import sys

pattern = re.compile(r'phase=(open|return) ready_ns=(\d+) main_manifest_attempts=(\d+) main_manifest_opens=(\d+) rendered_model_collection_ns=(\d+) collection_groups=(\d+)')
samples = {"open": [], "return": []}
for path in sorted(Path(sys.argv[1]).glob("sample-*")):
    matches = pattern.findall(path.read_text())
    assert sorted(row[0] for row in matches) == ["open", "return"], f"Incomplete evidence in {path.name}"
    for phase, *fields in matches:
        values = tuple(map(int, fields))
        ready, attempts, opens, collection_time, groups = values
        assert ready > 0 and opens <= attempts and collection_time > 0 and groups == 4
        samples[phase].append(values)
        print(path.name, phase, "ready_ns main_manifest_attempts main_manifest_opens rendered_model_collection_ns collection_groups", *values)
with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as summary:
    print("API 35, five activity opens and returns. Each synthetic account has 32 cached collections, Notes enabled and no web-calendar consent.", file=summary)
    print("The collection duration covers the four read-and-map calls for the rendered model. A return may reuse the model from open.", file=summary)
    for phase, rows in samples.items():
        assert len(rows) == 5
        ready, attempts, opens, model, groups = map(statistics.median, zip(*rows))
        print(f"- {phase} median: dashboard ready {ready / 1e6:.2f} ms, main-thread manifest attempts {attempts}, opens {opens}, rendered model collection loading {model / 1e6:.2f} ms.", file=summary)
PY
