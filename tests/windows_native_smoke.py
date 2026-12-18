"""Native-Windows smoke test (no WSL): agent spawn/status/send/stop, unread replay, await verdicts and cancel, jwait,
agent-top --once, and the os.kill(pid, 0) guard. Runs against a throw-away hub home and a stand-in CLI
(tests/fake_claude.py behind a .cmd shim); no model is called.

  python tests/windows_native_smoke.py

Exit 0 when every check passes. On POSIX it exits 0 at once (tests/run_all.sh covers POSIX).
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BIN = ROOT / "bin"
failed = 0


def check(ok: bool, what: str) -> None:
    global failed
    print(("PASS " if ok else "FAIL ") + what, flush=True)
    failed |= not ok


def run(*argv, env, timeout=120, **kw) -> subprocess.CompletedProcess:
    return subprocess.run([sys.executable, str(BIN / argv[0]), *argv[1:]], env=env, capture_output=True, text=True,
                          timeout=timeout, **kw)


def main() -> int:
    if os.name != "nt":
        print("SKIP: native Windows only")
        return 0
    sys.path.insert(0, str(BIN))
    import procs

    # 0. the guard: os.kill(pid, 0) must probe, not terminate (it is TerminateProcess on Windows)
    victim = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
    os.kill(victim.pid, 0)
    time.sleep(0.3)
    check(victim.poll() is None, "os.kill(pid, 0) is a liveness probe, the process survives")
    procs.kill_group(victim.pid, hard=True)
    victim.wait(10)

    tmp = Path(tempfile.mkdtemp(prefix="delamain-win-"))
    home, work, shim_dir, cfg = tmp / "home", tmp / "w", tmp / "bin", tmp / "claude-config"
    for d in (home, work, shim_dir, cfg, tmp / "codex"):
        d.mkdir(parents=True)
    shim = shim_dir / "claude.cmd"
    shim.write_text(f'@"{sys.executable}" "{ROOT / "tests" / "fake_claude.py"}" %*\r\n', encoding="utf-8")
    (work / "b.md").write_text("brief: do the thing\n", encoding="utf-8")
    env = {k: v for k, v in os.environ.items() if not k.startswith(("CLAUDE", "AGENT_", "HUB_", "CODEX_"))}
    env.update(AGENT_HUB_HOME=str(home), HUB_STAGE="stage-a", HUB_TAG="hub-test", CLAUDE_BIN=str(shim),
               CLAUDE_CONFIG_DIR=str(cfg), CODEX_HOME=str(tmp / "codex"), AGENT_HUB_TZ="UTC",
               AGENT_HUB_NO_PROJECT="1", AGENT_HUB_NO_NAMING="1", AGENT_HUB_NO_IDLE_COMPACTION_CHECK="1")
    journal = lambda: "".join(p.read_text(encoding="utf-8") for p in home.glob("stage-a/coordinator/work/journal-*.md"))
    meta = lambda role: json.loads((home / "stage-a" / "agents" / role / "meta.json").read_text(encoding="utf-8"))

    def wait_dead(role, limit=40.0):
        end = time.monotonic() + limit
        while time.monotonic() < end:
            if "ALIVE" not in run("agent", "status", role, env=env).stdout:
                return True
            time.sleep(0.5)
        return False

    # 1. spawn: detached, survives the spawning process (which has exited when run() returns)
    r = run("agent", "spawn", "--role", "probe", "--cwd", str(work), "--model", "haiku", "--brief", str(work / "b.md"),
            env={**env, "FAKE_HOLD": "6"})
    check(r.returncode == 0, f"spawn exit 0 ({r.stderr.strip()[-200:]})")
    pid = meta("probe")["pid"]
    check(procs.pid_exists(pid) is True, "agent alive after the spawning process exited")
    check("ALIVE" in run("agent", "status", "probe", env=env).stdout, "status: ALIVE")
    check(run("agent", "send", "probe", "inbox check", env=env).returncode == 0, "send while alive -> inbox")
    check(wait_dead("probe"), "agent finished by itself")
    end = time.monotonic() + 20
    while "unread replayed: 1" not in journal() and time.monotonic() < end:
        time.sleep(0.25)
    check("unread replayed: 1" in journal(), "the unread message resumed the finished agent by itself")
    wait_dead("probe")
    check("ENDED probe: finished" in journal(), "journal: ENDED line")

    # 2. send after exit resumes the same session
    before = meta("probe")["pid"]
    r = run("agent", "send", "probe", "Answer with one word: RESUMED", env={**env, "FAKE_HOLD": "1"})
    check(r.returncode == 0 and meta("probe")["pid"] != before, "send while dead -> resume with a new process")
    wait_dead("probe")

    # 3. stop a live one: the whole tree goes
    r = run("agent", "spawn", "--role", "probe2", "--cwd", str(work), "--model", "sonnet", "--brief",
            str(work / "b.md"), env={**env, "FAKE_HOLD": "60"})
    check(r.returncode == 0, "spawn probe2")
    p2 = meta("probe2")["pid"]
    time.sleep(1.5)
    table = procs.process_table() or {}
    children = [p for p, cmd in table.items() if "fake_claude.py" in cmd]
    r = run("agent", "stop", "probe2", env=env)
    check(r.returncode == 0, "stop exit 0")
    time.sleep(0.5)
    check(procs.pid_exists(p2) is False, "stopped run wrapper is gone")
    check(all(procs.pid_exists(p) is False for p in children), "…and so is the CLI it started")

    # 4. await: verdicts and a cancel that still journals its line
    r = run("await", "--wait", "--ok", "PASSED", "--label", "ci-ok", "--", sys.executable, "-c", "print('ok')", env=env)
    check(r.returncode == 0 and "PASSED ci-ok" in journal(), "await --wait: PASSED line, exit 0")
    r = run("await", "--wait", "--label", "ci-bad", "--", sys.executable, "-c", "import sys; sys.exit(1)", env=env)
    check(r.returncode == 3 and "FAILED ci-bad" in journal(), "await --wait: FAILED line, exit 3")
    r = run("await", "--label", "long", "--", sys.executable, "-c", "import time; time.sleep(120)", env=env)
    log = r.stdout.split("; log ", 1)[1].split("; one line", 1)[0] if "; log " in r.stdout else ""
    check(r.returncode == 0 and bool(log), "await detached: supervisor started")
    time.sleep(1.5)
    check(run("await", "--cancel", log, env=env).returncode == 0, "await --cancel accepted")
    end = time.monotonic() + 15
    while "CANCELLED long" not in journal() and time.monotonic() < end:
        time.sleep(0.25)
    check("CANCELLED long" in journal(), "cancel journals CANCELLED")

    # 5. jwait wakes on a new line
    waiter = subprocess.Popen([sys.executable, str(BIN / "jwait"), "--journal", "--stage", "stage-a", "--settle", "1",
                               "--for", "40s"], env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    time.sleep(3)
    run("jlog", "--stage", "stage-a", "--tag", "worker", "DONE task 1", env=env)
    out, _ = waiter.communicate(timeout=60)
    check(waiter.returncode == 0 and "DONE task 1" in out, "jwait delivers the new line")

    # 6. owner controls: access, preset, cheap tier, cost, recall, doctor, notifications (logged)
    argv_log = work / "argv.log"
    r = run("agent", "spawn", "--role", "acc", "--cwd", str(work), "--model", "haiku", "--brief", str(work / "b.md"),
            "--access", "write", "--max-budget-usd", "2",
            env={**env, "FAKE_HOLD": "1", "FAKE_CLAUDE_RESULT_EXTRA": '{"total_cost_usd": 0.42}'})
    wait_dead("acc")
    last = argv_log.read_text(encoding="utf-8").splitlines()[-1]
    check(r.returncode == 0 and "Bash(git push:*)" in last and "--max-budget-usd 2" in last,
          "--access write / --max-budget-usd reach the CLI")
    time.sleep(0.5)
    check("$0.42" in run("agent", "cost", env=env).stdout, "agent cost shows the reported dollars")
    r = run("agent", "spawn", "--role", "mech", "--cwd", str(work), "--brief", str(work / "b.md"), "--preset",
            "mechanical", env={**env, "FAKE_HOLD": "1"})
    wait_dead("mech")
    last = argv_log.read_text(encoding="utf-8").splitlines()[-1]
    check(r.returncode == 0 and "--model haiku --effort low" in last, "preset mechanical without --model: haiku/low")
    r = run("hub", "recall", "CANCELLED", "long", env=env)
    check(r.returncode == 0 and "journal-" in r.stdout, "hub recall finds a journal line")
    r = run("hub", "doctor", env=env, timeout=120)
    check(r.returncode == 0 and "OK   recall" in r.stdout, "hub doctor passes")
    nlog = tmp / "notify.log"
    run("jlog", "--stage", "stage-a", "--tag", "w", "BLOCKED w: needs owner approval", env={**env, "AGENT_HUB_NOTIFY_LOG": str(nlog)})
    end = time.monotonic() + 10
    while not nlog.exists() and time.monotonic() < end:
        time.sleep(0.25)
    check(nlog.exists() and "BLOCKED w" in nlog.read_text(encoding="utf-8"), "BLOCKED line notifies (logged)")

    # 7. agent-top text picture
    r = run("agent-top", "--once", "--stage", "stage-a", "--width", "120", env=env, timeout=60)
    check(r.returncode == 0 and "probe" in r.stdout, "agent-top --once renders")

    # 7b. the Desktop chat pane's data: each run opened by what started it (the brief, the replayed inbox, step 2's message)
    r = run("agent", "chat", "probe", "--stage", "stage-a", "--json", env=env, timeout=60)
    try:
        items = json.loads(r.stdout)["items"]
    except (ValueError, KeyError):
        items = []
    prompts = [i for i in items if i["kind"] == "prompt"]
    check(r.returncode == 0 and prompts[:1] != [] and prompts[0]["source"] == "brief"
          and any(p["source"] == "message" and "RESUMED" in p["text"] for p in prompts)
          and sum(i["kind"] == "end" for i in items) == len(prompts),
          "agent chat --json: brief, the resume message, the runs' ends")

    # 7c. the dashboard's figures: 24 hours of spend, the resumes of step 2, the stage's task ledger
    r = run("agent-top", "--json", "--stats", "--stage", "stage-a", env=env, timeout=60)
    try:
        st = json.loads(r.stdout)["stats"]
    except (ValueError, KeyError):
        st = {}
    check(r.returncode == 0 and len(st.get("hourly_cost", [])) == 24 and st.get("resumes", {}).get("resumes", 0) >= 1
          and isinstance(st.get("progress"), dict), "agent-top --json --stats: spend per hour, resumes, plan progress")

    # 8. hooks on the PowerShell tool and Windows paths (the hook processes, fed as Claude Code feeds them)
    def hook(name, tool, tool_input, cwd=str(work)):
        event = {"hook_event_name": "PreToolUse", "tool_name": tool, "tool_input": tool_input, "cwd": cwd,
                 "session_id": "smoke"}
        r = subprocess.run([sys.executable, str(ROOT / "hooks" / name)], input=json.dumps(event), text=True,
                           capture_output=True, env=env, timeout=60)
        return '"deny"' in r.stdout
    home = os.environ.get("USERPROFILE") or str(Path.home())
    check(hook("kill_guard.py", "PowerShell", {"command": "Stop-Process -Name claude"}), "kill guard: Stop-Process -Name")
    check(hook("kill_guard.py", "Bash", {"command": "taskkill //IM node.exe //F"}), "kill guard: taskkill /IM from Bash")
    check(not hook("kill_guard.py", "PowerShell", {"command": "Stop-Process -Id 4242"}), "kill guard: by pid passes")
    check(hook("polling_guard.py", "PowerShell", {"command": "while ($true) { gh run view 1; Start-Sleep 20 }"}),
          "polling guard: PowerShell sleep loop")
    check(not hook("polling_guard.py", "PowerShell", {"command": "Start-Sleep 3; Test-Path x"}),
          "polling guard: a short sleep passes")
    check(hook("scan_guard.py", "PowerShell", {"command": f"Get-ChildItem -Recurse '{home}' -Filter *.py"}),
          "scan guard: recursive listing of the home")
    check(hook("scan_guard.py", "Grep", {"pattern": "x", "path": home}), "scan guard: Grep over the home")
    check(not hook("scan_guard.py", "Grep", {"pattern": "x", "path": str(work)}), "scan guard: a project passes")
    hooks_cfg = json.loads((ROOT / "hooks" / "hooks.json").read_text(encoding="utf-8"))
    check(any(m.get("matcher") == "Bash|PowerShell" for m in hooks_cfg["hooks"]["PreToolUse"]),
          "hooks.json routes the PowerShell tool to the shell guards")

    # 9. a sh-syntax command: Git Bash (never WSL's bash), and a timeout ends its children (Job Object)
    sys.path.insert(0, str(BIN))
    import procs  # noqa: E402
    sh = procs.posix_shell()
    check(sh is None or "system32" not in sh.lower(), f"POSIX shell is not WSL's bash ({sh})")
    if sh:
        r = run("await", "--wait", "--timeout", "3s", "--log", str(tmp / "slow.log"), "--", sh, "-c",
                "sleep 45; echo late", env={**env, "HUB_TAG": "t"}, timeout=60)
        time.sleep(1)
        left = [x for x in procs.process_rows() if x[2].lower() == "sleep.exe"
                and "sleep 45" in (procs.cmdline(x[0]) or "")]
        check(r.returncode == 3 and not left, "await timeout ends a Git Bash child too")
    access_py = __import__("access")
    check("PowerShell(git push *)" in access_py.DENIED["write"], "access write also denies PowerShell(git push *)")

    # 10. Desktop sessions: the process table through the Windows API
    r = run("agent", "desktop-idle", "--no-gh", "--json", env=env, timeout=90)
    check(r.returncode == 0 and r.stdout.lstrip().startswith("{"), "agent desktop-idle runs")
    print("OK" if not failed else "FAILED")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
