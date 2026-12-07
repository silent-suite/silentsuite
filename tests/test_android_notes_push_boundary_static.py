"""Keep production push construction behind the exact-account Notes sync runner."""

import re
from pathlib import Path


def test_only_the_notes_sync_runner_constructs_the_push_step_and_remote():
    root = Path(__file__).resolve().parents[1]
    android_sources = root / "android/app/src/main"
    for type_name in ("NotePushStep", "EtebasePushRemote"):
        constructions = []
        for source in android_sources.rglob("*"):
            if source.suffix not in {".kt", ".java"}:
                continue
            code = source.read_text(encoding="utf-8")
            code = re.sub(rf"\bclass\s+{type_name}\s*\(", "", code)
            names = [type_name, *re.findall(rf"\bimport\s+[\w.]+\.{type_name}\s+as\s+(\w+)", code)]
            for name in names:
                references = re.findall(rf"\b{name}\s*\(|::\s*{name}\b", code)
                constructions.extend([source.relative_to(android_sources).as_posix()] * len(references))
        assert constructions == ["java/io/silentsuite/sync/notes/NotesSyncRunner.kt"]
