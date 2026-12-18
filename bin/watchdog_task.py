"""Native-Windows launcher of one watchdog tick, run by the Task Scheduler job `watchdog install` creates.

  pythonw.exe watchdog_task.py <run-env.json>

The JSON file (written by `watchdog install`, the Windows counterpart of the POSIX run.sh shim) holds the environment
the tick needs ("env") and the plugin's bin directory ("bin"). The tick runs with no console window; its output is
appended to job.log next to the JSON file. Exit code: the tick's.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path


def main(argv: list) -> int:
    if len(argv) != 1:
        return 2
    spec_path = Path(argv[0])
    spec = json.loads(spec_path.read_text(encoding="utf-8"))
    env = dict(os.environ)
    env.update(spec.get("env") or {})
    for name in spec.get("unset") or []:
        env.pop(name, None)
    python = spec.get("python") or sys.executable
    with open(spec_path.with_name("job.log"), "ab") as log:
        return subprocess.call([python, str(Path(spec["bin"]) / "watchdog"), "run"], env=env,
                               stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                               creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
