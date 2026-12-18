# Native Windows with Claude Code

Delamain's core runs on Windows Python with no WSL: the hub, detached agents, the journal and its waiters, the lock
board, owner questions, the watchdog and the guards. This page covers what to install, what differs from macOS and
Linux, and what has not been verified yet. For a Codex coordinator on Windows, the [WSL2 route](windows-workflow.md)
is unchanged.

**Status.** Every command below is covered by `tests/windows_native_smoke.py`, which runs on Windows with a stand-in
CLI. No model is called. An end-to-end run with a real Claude agent and an agy run on Windows have not been
recorded yet. Report what you see.

## Install

1. **Python 3.10+** from python.org, on `PATH` as both `python` and `python3`. Plugin hooks run `python3`. The one in
   `%LOCALAPPDATA%\Microsoft\WindowsApps` is either a real install or a stub that only opens the Store.
2. **Git for Windows.** Claude Code uses its Git Bash. Delamain uses it too, for reviewer `check` commands and the agy
   hook. It is found next to `git` or through `CLAUDE_CODE_GIT_BASH_PATH`, and never through the `bash.exe` of
   System32, which is WSL.
3. **Claude Code**, either the CLI or the one bundled with Claude Desktop. With no `claude` on `PATH`, Delamain uses
   the newest CLI under `%APPDATA%\Claude\claude-code\` and keeps finding it after Desktop updates (`CLAUDE_BIN=desktop`).
4. **Sign the CLI in.** A Claude Desktop session signs in through the app, so the bundled CLI may have no login of
   its own, and every headless agent would end at once with "Not logged in". Run this once in a terminal with the
   CLI that `hub doctor` names: `claude auth login`. An `ANTHROPIC_API_KEY` in the environment also works.
5. Install the plugin as on other systems ([README](../README.md#start)). Then check the setup: ask the session to
   run `hub doctor`, or run `python bin\hub doctor` from a checkout. Every line should read `OK` or `WARN`. A `FAIL`
   line names what is missing, including a `python3` that is only the Store stub
   and a CLI that is not signed in (the `login` line).
6. Optional: `python -m pip install windows-curses` for the full-screen `agent-top`. `agent-top --once` works
   without it.

Run the tools as `python bin\<tool>` from PowerShell or `cmd`. In Git Bash they also run as `bin/<tool>`.

## What differs from macOS and Linux

| Area | Windows behaviour |
| --- | --- |
| Detached agents | Started in their own process group with no console window, outside the caller's job when the host allows it. `agent_run.py` replaces the `sh` wrapper that records the exit code. |
| `agent stop` | Ends the whole process tree (`taskkill /T /F`). There is no gentle SIGTERM step. |
| `await` | A timeout or `await --cancel LOG` ends the command through a Job Object, so children of Git Bash end too. On Windows `--cancel` replaces sending a signal to the supervisor. |
| Locks | `msvcrt` byte locks instead of `fcntl`. |
| Process checks | Liveness, command lines, start times, memory and parent pids come from the Windows API, never from Git's `ps`, which numbers processes its own way. |
| Watchdog | `watchdog install` creates a per-user Task Scheduler job (`\Delamain\…`). It runs every interval through `pythonw` with no window, and only while you are logged on. `watchdog uninstall` removes it. |
| Notifications | `AGENT_HUB_NOTIFY=desktop` shows a Windows toast; `telegram` works as elsewhere. |
| `agent desktop-idle` | Reads Desktop's session records from `%APPDATA%\Claude\claude-code-sessions`. |

## Guards and the PowerShell tool

On Windows, Claude Code can run commands through its PowerShell tool as well as through Bash. Delamain treats both
alike:

- `hooks.json` routes both tools to the lock board, the kill guard, the polling guard and the scan guard. The guards
  read PowerShell syntax: `taskkill /IM`, `Stop-Process -Name`, `Get-Process | Stop-Process`, `Start-Sleep` and
  sleeping `while` / `do` loops, and `Get-ChildItem -Recurse` over the home, a drive root or `~\AppData`.
- Every `--access` deny rule has a `PowerShell(…)` twin. Claude Code turns the PowerShell tool off for a run that has
  only Bash deny rules. The twins keep the tool on and still guard it.

Like the access levels themselves, these guards cover the agent's own tool calls. They are not a sandbox.

## Not covered on Windows

- An agy run end to end. Its guard needs Git Bash, and without it the run is refused.
- The Codex engine on native Windows. Use the [WSL2 route](windows-workflow.md).
- Signal-based behaviour: an agent cannot catch its stop to save state. The `ENDED` and exit-code records are
  written by the wrapper, not by the agent.

## Checks for contributors

```powershell
python tests\windows_native_smoke.py
```

The script runs in a throwaway hub home with a stand-in `claude` and prints one `PASS` or `FAIL` line per check. It
skips itself on macOS and Linux, where `bash tests/run_all.sh` covers the same code.
