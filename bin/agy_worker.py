"""Antigravity worker launch and stream-json protocol."""
from __future__ import annotations

import json
import re
import shutil
import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path

import agy_cli
import hubcore as hc

EFFORTS = ("none", "low", "medium", "high", "xhigh", "max")
FAMILIES = ("neon", "carbon", "hydrogen")
MODEL = re.compile(rf"gemini-4-({'|'.join(FAMILIES)})-({'|'.join(EFFORTS)})")
MIN_VERSION = (1, 5, 27)
HOOK_FILE = Path(".agents/hooks.json")
SHIPPED_HOOK = hc.BIN.parent / "hooks" / "agy-workspace" / HOOK_FILE
HOOK_NAME = "delamain-board-locks"
HOOK_MATCHER = "^(run_command|send_command_input|manage_task)$"
HOOK_COMMAND = (
    'if [ -n "${HUB_BIN:-}" ] && [ -r "$HUB_BIN/../hooks/agy-guard.sh" ]; then '
    r'''/bin/sh "$HUB_BIN/../hooks/agy-guard.sh"; else printf '%s\n' '''
    """'{"decision":"deny","reason":"Delamain agy shell guard is unavailable"}'; fi"""
)


@dataclass(frozen=True)
class Launch:
    binary: str
    workspace: Path
    warning: str


def model_names(given):
    if given in FAMILIES:
        return [given]
    match = MODEL.fullmatch(given or "")
    if not match:
        raise hc.UsageError("--model for agy: neon, carbon, hydrogen or a Gemini 4 model id from `agy models`")
    return [given, match[1]]


def resolve_model(given, effort, default_effort):
    match = MODEL.fullmatch(given)
    if match:
        if effort and effort != match[2]:
            raise hc.UsageError(f"--effort {effort} disagrees with agy model {given} ({match[2]})")
        return given, match[2]
    effort = effort or default_effort
    return f"gemini-4-{given}-{effort}", effort


def binary(cwd):
    path = agy_cli.agy_binary(cwd)
    if not path:
        raise hc.Failure("agy not found on PATH (set AGENT_HUB_AGY_BIN)")
    version = hc.cli_version(path, cwd, persist=False)
    if not version or version < MIN_VERSION:
        found = hc.fmt_version(version) if version else "unknown version"
        raise hc.Failure(f"agy worker requires agy {hc.fmt_version(MIN_VERSION)} or newer (found {found})")
    return path


def check_model(path, model):
    ids, problem = agy_cli.list_models(path, 25.0)
    if ids is None:
        raise hc.Failure(f"cannot validate agy model {model}: {problem}")
    if model not in ids:
        raise hc.UsageError(agy_cli.not_listed(model, "--model / --effort", ids))


def tool_args(workspace):
    return ["--dangerously-skip-permissions", "--settings", '{"enableTerminalSandbox":false}',
            "--add-dir", str(workspace)]


def remove_workspace(workspace):
    """Remove a run's private hook copy, making only the owned directories writable for cleanup."""
    try:
        if workspace.is_symlink() or not workspace.is_dir():
            return
        workspace.chmod(0o700)
        config = workspace / HOOK_FILE.parent
        if not config.is_symlink() and config.is_dir():
            config.chmod(0o700)
        shutil.rmtree(workspace)
    except OSError as exc:
        hc.warn(f"could not clean up agy hook workspace {workspace}: {exc}")


def prepare_run(path, cwd, env, allow_unguarded=False, parent=None):
    try:
        workspace = Path(tempfile.mkdtemp(prefix="agy-hooks-", dir=parent)).resolve()
    except OSError as exc:
        raise hc.Failure(f"could not create agy hook workspace: {exc}") from None
    try:
        source = workspace / HOOK_FILE
        source.parent.mkdir()
        source.write_bytes(SHIPPED_HOOK.read_bytes())
        source.chmod(0o400)
        source.parent.chmod(0o500)
        workspace.chmod(0o500)
        warning = check_hook(path, cwd, workspace, dict(env, AGENT_HUB_ENGINE="agy"), allow_unguarded)
        return Launch(path, workspace, warning)
    except OSError as exc:
        remove_workspace(workspace)
        raise hc.Failure(f"could not prepare agy hook workspace: {exc}") from None
    except BaseException:
        remove_workspace(workspace)
        raise


def hook_matches_shipped(source):
    try:
        paths = (source, source.parent, source.parent.parent)
        return (all(not path.is_symlink() and not path.stat().st_mode & 0o222 for path in paths)
                and source.read_bytes() == SHIPPED_HOOK.read_bytes())
    except OSError:
        return False


def hook_registered(hooks, source):
    return any(isinstance(hook, dict) and hook.get("name") == HOOK_NAME and hook.get("enabled") is True
               and hook.get("source") == str(source)
               and any(isinstance(action, dict) and action.get("event") == "PreToolUse"
                       and action.get("matcher") == HOOK_MATCHER and action.get("type") == "command"
                       and action.get("command") == HOOK_COMMAND for action in (hook.get("actions") or []))
               for hook in hooks)


def hook_controls(cwd, env) -> str | None:
    """Return the failing control's diagnostic. Use a private state dir for the deliberate test denial."""
    with tempfile.TemporaryDirectory(prefix="agy-hook-control-") as state:
        probe_env = dict(env, AGENT_HUB_STATE_DIR=state)
        for args, decision in (({"CommandLine": "true"}, "allow"), ({}, "deny")):
            event = {"hookEventName": "PreToolUse", "cwd": str(cwd), "conversationId": "delamain-preflight",
                     "toolCall": {"name": "run_command", "args": args}}
            failure = f"agy PreToolUse hook failed its {decision} control"
            try:
                if hc.procs.posix_shell() is None:  # native Windows without Git Bash: the guard cannot run
                    return f"{failure}: no POSIX shell (install Git for Windows or set CLAUDE_CODE_GIT_BASH_PATH)"
                reply = subprocess.run(hc.procs.shell_argv(HOOK_COMMAND), input=json.dumps(event), text=True,
                                       capture_output=True, errors="replace", timeout=12, cwd=cwd, env=probe_env)
            except subprocess.TimeoutExpired:
                return f"{failure}: timed out after 12 s"
            except OSError as exc:
                return f"{failure}: could not run the hook ({exc})"
            try:
                answer = json.loads(reply.stdout)
            except ValueError:
                answer = None
            got = answer.get("decision") if isinstance(answer, dict) else None
            if reply.returncode == 0 and got == decision:
                continue
            details = [f"exit {reply.returncode}"] if reply.returncode else []
            details.append(f"returned {got}" if got in ("allow", "deny") else "no valid decision")
            reason = answer.get("reason") if isinstance(answer, dict) else None
            if isinstance(reason, str) and reason.strip():
                details.append(hc.one_line(reason)[:240])
            if stderr := reply.stderr.strip().splitlines():
                details.append(hc.one_line(stderr[-1])[:500])
            return f"{failure}: " + " · ".join(details)
    return None


def check_hook(path, cwd, workspace, env, allow_unguarded=False):
    """Verify the exact copy, CLI registration and both decisions before starting or resuming a worker."""
    source = workspace / HOOK_FILE
    if not hook_matches_shipped(source):
        problem = "agy hook workspace differs from the shipped configuration"
    else:
        reply = agy_cli.json_command(path, [*tool_args(workspace), "-p", "/hooks", "--output-format", "json"], cwd,
                                     env=env)
        hooks = reply.get("hooks") or []
        if not hook_registered(hooks, source):
            problem = "agy did not load the bundled board_locks and kill_guard PreToolUse hook"
        elif control_failure := hook_controls(cwd, env):
            problem = control_failure
        elif not hook_matches_shipped(source):
            problem = "agy hook workspace differs from the shipped configuration"
        else:
            return ""
    warning = problem + "; shell lock enforcement is unverified"
    if not allow_unguarded:
        raise hc.Failure(warning + " (an explicit --allow-unguarded-agy with --reason overrides this guard)")
    hc.warn(warning + " (--allow-unguarded-agy)")
    return warning


def argv(meta, prepared, resume=False):
    args = [prepared.binary]
    if resume:
        args += ["--conversation", meta["session_id"]]
    return args + ["--model", meta["model"], "--input-format", "stream-json",
                   "--output-format", "stream-json", "--disable-slash-commands", *tool_args(prepared.workspace)]


def stdin_text(prompt):
    return json.dumps({"event": "user", "message": {"content": prompt}}, ensure_ascii=False) + "\n"


class Normalizer:
    """Collect stream-json text deltas by response step until the provider marks the step complete."""

    def __init__(self):
        self.text = {}

    def events(self, ev):
        kind = ev.get("event")
        if kind in ("init", "result"):
            self.text.clear()
        if kind != "step_update":
            return normalize(ev)
        step = ev.get("step_update")
        if not isinstance(step, dict) or step.get("step_type") != "agent_response":
            return normalize(ev)
        key = (step.get("conversation_id"), step.get("step_index"))
        delta = step.get("text_delta")
        if isinstance(delta, str) and delta:
            self.text.setdefault(key, []).append(delta)
        if step.get("state") == "ACTIVE":
            return []
        text = "".join(self.text.pop(key, ()))
        if step.get("state") == "DONE" and text.strip():
            return [{"_engine": "agy", "type": "assistant", "message": {"content": [{"type": "text", "text": text}]}}]
        return []


def quota_error(error):
    if not isinstance(error, dict):
        return error if isinstance(error, str) else "", None
    message = error.get("message") or error.get("detail") or ""
    code = error.get("status") or error.get("code") or ""
    return f"{code}: {message}".strip(": "), error.get("reset_time")


def normalize(ev):
    kind = ev.get("event")
    data = ev.get(kind) if isinstance(kind, str) else None
    if not isinstance(data, dict):
        return []
    common = {"_engine": "agy"}
    if kind == "init":
        return [dict(common, type="system", subtype="init", session_id=ev.get("conversation_id"),
                     model=data.get("model"))]
    if kind == "result":
        failed = data.get("status") != "SUCCESS"
        error = data.get("error")
        message, reset = quota_error(error)
        return [dict(common, type="result", subtype="error" if failed else "success", is_error=failed,
                     result=(message if failed else data.get("response")) or "", quota_reset=reset,
                     session_id=data.get("conversation_id"), num_turns=data.get("num_turns"), agy_usage=data.get("usage"))]
    if kind == "error":
        message, reset = quota_error(data.get("error") or data)
        return [dict(common, type="error", message=message, quota_reset=reset)]
    if kind != "step_update":
        return []
    state, step = data.get("state"), data.get("step_type")
    if step == "user_input" and state == "DONE":
        return [dict(common, type="system", subtype="turn_start")]
    tool = data.get("tool_info")
    if step != "tool" or not isinstance(tool, dict):
        return []
    tid = f"agy-{data.get('step_index')}"
    name = tool.get("name") or data.get("tool_name")
    params = tool.get("parameters") or {}
    if name in ("run_command", "send_command_input") or (name == "manage_task" and params.get("Action") == "send_input"):
        command = params.get("CommandLine" if name == "run_command" else "Input")
        name, params = "Bash", {"command": command, "description": params.get("toolSummary")}
    if state == "ACTIVE":
        return [dict(common, type="assistant", message={"content": [
            {"type": "tool_use", "id": tid, "name": name, "input": params}]})]
    if state in ("DONE", "ERROR", "CANCELED", "CANCELLED"):
        return [dict(common, type="user", message={"content": [
            {"type": "tool_result", "tool_use_id": tid, "content": tool.get("output") or tool.get("error") or "",
             "is_error": state != "DONE"}]})]
    return []
