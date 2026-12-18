"""`hub doctor`: one read-only health check of the installation, the hub home and the running agents.

Each check prints OK, WARN or FAIL with one line of detail and, when something is off, what to do. Nothing is changed,
started or sent. Exit 1 when any check FAILs, else 0.

Checks: Python, the Claude CLI (and Codex, optional), the `python3` that hooks run, the hub home, lock rules,
agents whose process is gone without an end on record, worktrees of agents that no longer exist, SQLite FTS5 (for
`hub recall`), the access default, notifications, and on Windows the curses module of the agent-top screen.
"""
from __future__ import annotations

import json
import os
import shutil
import sqlite3
import subprocess
import tempfile
import sys
from pathlib import Path

import hubcore as hc
import procs

OK, WARN, FAIL = "OK", "WARN", "FAIL"


def check_python():
    v = sys.version_info
    if v < (3, 10):
        return FAIL, f"Python {v.major}.{v.minor}: Delamain needs 3.10+ (Codex 3.11+)"
    return OK, f"Python {v.major}.{v.minor}.{v.micro} ({sys.executable})"


def check_claude(cwd):
    try:
        cli = hc.find_claude(cwd, persist=False)
    except hc.Failure as e:
        return FAIL, str(e)
    if cli is None:
        return FAIL, "no claude CLI: install Claude Code or set CLAUDE_BIN"
    old = hc.cli_warning(cli)
    return (WARN, old) if old else (OK, cli.describe())


def check_login(cwd):
    """Whether the CLI an agent starts is signed in, as `claude auth status` reports it in the environment an agent
    started from here gets. A Claude Desktop session signs in through the app: its bundled CLI, run on its own, may
    have no login of its own, and every headless agent then ends at once with "Not logged in"."""
    if os.environ.get("ANTHROPIC_API_KEY"):
        return OK, "ANTHROPIC_API_KEY is set: agents use the API key"
    try:
        cli = hc.find_claude(cwd, persist=False)
    except hc.Failure:
        cli = None
    if cli is None:
        return WARN, "no CLI to ask (see the claude line)"
    try:
        r = subprocess.run([cli.path, "auth", "status"], capture_output=True, text=True, timeout=60,
                           env=hc.child_env(), stdin=subprocess.DEVNULL, cwd=tempfile.gettempdir())
        state = json.loads(r.stdout)
    except (OSError, subprocess.SubprocessError, ValueError):
        return WARN, "`claude auth status` gave no answer (older CLI?): cannot tell whether agents are signed in"
    if state.get("loggedIn"):
        return OK, f"signed in ({state.get('authMethod') or 'unknown method'})"
    return FAIL, (f"the CLI agents run is not signed in: every agent would end at once with 'Not logged in'. Sign in "
                  f"once in a terminal: \"{cli.path}\" auth login (a Claude Desktop session signs in through the app, "
                  "not for the CLI)")


def check_codex(cwd):
    path = os.environ.get("CODEX_BIN") or shutil.which("codex")
    return (OK, f"codex at {path}") if path else (OK, "codex not installed (optional: the Claude engine is enough)")


def check_hook_python():
    """Hooks are declared as `python3 …` (hooks/hooks.json): that name must start a real interpreter."""
    exe = shutil.which("python3")
    if not exe:
        return FAIL, ("hooks run `python3`, which is not on PATH: the lock, kill and polling guards do not run"
                      + (" (Windows: install Python from python.org and tick 'Add to PATH', or add a python3 alias)"
                         if procs.WINDOWS else ""))
    try:
        r = subprocess.run([exe, "-c", "import sys; print(sys.version_info[:2] >= (3, 10))"], capture_output=True,
                           text=True, timeout=30)
    except (OSError, subprocess.SubprocessError) as e:
        return FAIL, f"`python3` ({exe}) does not run: {e}"
    if r.stdout.strip() != "True":
        return FAIL, (f"`python3` ({exe}) is not a usable Python 3.10+"
                      + (" (the Microsoft Store alias? turn it off in Settings > App execution aliases)"
                         if procs.WINDOWS else ""))
    return OK, f"hooks run {exe}"


def check_home():
    root = hc.root()
    if not root.exists():
        return WARN, f"hub home {root} does not exist yet (the first `hub start` creates it)"
    probe = root / f".doctor-{os.getpid()}"
    try:
        probe.write_text("ok", encoding="utf-8")
        probe.unlink()
    except OSError as e:
        return FAIL, f"hub home {root} is not writable: {e}"
    return OK, f"hub home {root}"


def check_lock_rules(cwd):
    try:
        import lockrules
        rules = lockrules.load(str(cwd))
    except Exception as e:
        return FAIL, f"lock rules do not load: {e} (lock rules show)"
    n = len(rules.get("rules") or [])
    res = len(rules.get("resources") or {})
    return OK, f"{res} lock resources, {n} guarded command patterns for {cwd}"


def agent_metas():
    root = hc.root()
    for meta_path in sorted(root.glob("*/agents/*/meta.json")) if root.is_dir() else []:
        try:
            yield json.loads(meta_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue


def check_agents():
    live, lost = 0, []
    for m in agent_metas():
        pid = m.get("pid")
        if not isinstance(pid, int) or not pid:
            continue
        cmd = procs.cmdline(pid) if procs.pid_exists(pid) is not False else ""
        token = m.get("process_token") or m.get("session_id") or ""
        if cmd and token and token in cmd:
            live += 1
            continue
        run = (m.get("runs") or [{}])[-1]
        exit_file = Path(m.get("dir", "")) / f"exit-{run.get('id', '')}.code"
        if not m.get("stopping") and run.get("id") and not exit_file.exists():
            lost.append(f"{m.get('stage')}/{m.get('role')}")
    if lost:
        return WARN, (f"{live} running; gone without an end on record: {', '.join(lost[:6])}"
                      + (" …" if len(lost) > 6 else "") + " (agent status ROLE --stage S; agent send resumes)")
    return OK, f"{live} agents running, none lost"


def check_worktrees():
    orphans = []
    for m in agent_metas():
        wt = (m.get("worktree") or {}).get("path")
        if wt and not Path(wt).exists():
            orphans.append(f"{m.get('stage')}/{m.get('role')}")
    if orphans:
        return WARN, f"agents whose worktree is gone: {', '.join(orphans[:6])} (agent worktrees --prune in the repo)"
    return OK, "every agent worktree on record exists"


def check_fts():
    try:
        con = sqlite3.connect(":memory:")
        con.execute("CREATE VIRTUAL TABLE t USING fts5(x)")
        con.close()
    except sqlite3.Error as e:
        return WARN, f"SQLite without FTS5 ({e}): `hub recall` will not work"
    return OK, f"SQLite {sqlite3.sqlite_version} with FTS5 (hub recall)"


def check_access(cwd):
    level = hc.setting("AGENT_HUB_ACCESS", cwd=cwd) or "full"
    if level == "full":
        return OK, ("agents default to --access full (bypassPermissions); set AGENT_HUB_ACCESS=write for a "
                    "guarded default, or pass --access per spawn")
    return OK, f"agents default to --access {level}"


def check_notify():
    import notify
    chans = notify.channels()
    if not chans:
        return OK, "notifications off (AGENT_HUB_NOTIFY=desktop,telegram turns them on)"
    bad = [c for c in chans if c not in notify.SENDERS]
    if bad:
        return FAIL, f"AGENT_HUB_NOTIFY has unknown channels: {', '.join(bad)} (desktop, telegram)"
    if "telegram" in chans and not (hc.setting("AGENT_HUB_TELEGRAM_BOT_TOKEN") and hc.setting("AGENT_HUB_TELEGRAM_CHAT_ID")):
        return FAIL, "telegram is on but AGENT_HUB_TELEGRAM_BOT_TOKEN / AGENT_HUB_TELEGRAM_CHAT_ID are not both set"
    return OK, f"notifications: {', '.join(chans)} (`python bin/notify.py test` sends one)"


def check_curses():
    if not procs.WINDOWS:
        return (OK, "curses available") if _has("curses") else (WARN, "no curses: agent-top --once only")
    if _has("curses"):
        return OK, "windows-curses installed: the agent-top screen works"
    return WARN, "no curses: `agent-top --once` works; for the screen `python -m pip install windows-curses`"


def _has(module: str) -> bool:
    try:
        __import__(module)
        return True
    except ImportError:
        return False


def run(cwd=None) -> int:
    cwd = Path(cwd or os.getcwd()).resolve()
    checks = [("python", check_python), ("claude", lambda: check_claude(cwd)),
              ("login", lambda: check_login(cwd)), ("codex", lambda: check_codex(cwd)),
              ("hooks", check_hook_python), ("home", check_home), ("locks", lambda: check_lock_rules(cwd)),
              ("agents", check_agents), ("worktrees", check_worktrees), ("recall", check_fts),
              ("access", lambda: check_access(cwd)), ("notify", check_notify), ("screen", check_curses)]
    failed = False
    for name, fn in checks:
        try:
            res = fn()
        except Exception as e:  # one broken check must not hide the others
            res = (FAIL, f"the check itself failed: {type(e).__name__}: {e}")
        status, detail = res
        failed |= status == FAIL
        print(f"{status:<4} {name:<9} {detail}")
    return 1 if failed else 0
