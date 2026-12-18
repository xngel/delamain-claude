"""Native-Windows stand-ins for the two `/bin/sh -c` wrappers in bin/agent.

  agent_run.py run AGENT TOKEN PYTHON -- ARGV...
      The run wrapper: run ARGV, write its exit code to $AGENT_EXIT_CODE_FILE (tmp, then rename), call
      `PYTHON AGENT exit-note $AGENT_ROLE --stage $HUB_STAGE --code C`, exit C. TOKEN is not used: it is on this
      process's command line so that `agent status` can tell this run from a reused pid (bin/agent alive()).

  agent_run.py after PID -- ARGV...
      Wait (at most 60 s) until PID is gone, then run ARGV and exit with its code (hand_over_unread's replay).

On POSIX bin/agent keeps its shell wrappers; this file is used only where /bin/sh does not exist.
"""
from __future__ import annotations

import os
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import procs  # noqa: E402


def run(agent: str, python: str, argv: list) -> int:
    try:
        code = subprocess.call(argv)
    except OSError as exc:
        print(f"agent_run: could not start {argv[0]}: {exc}", file=sys.stderr)
        code = 127
    exit_file = os.environ.get("AGENT_EXIT_CODE_FILE")
    if exit_file:
        tmp = exit_file + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            fh.write(f"{code}\n")
        os.replace(tmp, exit_file)
    subprocess.call([python, agent, "exit-note", os.environ.get("AGENT_ROLE", ""), "--stage",
                     os.environ.get("HUB_STAGE", ""), "--code", str(code)], stdout=subprocess.DEVNULL)
    return code


def after(pid: int, argv: list) -> int:
    for _ in range(300):
        if procs.pid_exists(pid) is False:
            break
        time.sleep(0.2)
    return subprocess.call(argv)


def main(args: list) -> int:
    if "--" not in args:
        print(__doc__, file=sys.stderr)
        return 2
    cut = args.index("--")
    head, argv = args[:cut], args[cut + 1:]
    if head[:1] == ["run"] and len(head) == 4 and argv:
        return run(head[1], head[3], argv)
    if head[:1] == ["after"] and len(head) == 2 and argv:
        return after(int(head[1]), argv)
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
