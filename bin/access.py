"""Access levels for headless agents: read | write | manage | full, with an approval mode ask | auto.

A level is what an agent may do without the owner. `agent spawn --access LEVEL` (default: $AGENT_HUB_ACCESS, else
full, which is the plugin's historical behaviour: bypassPermissions and no deny list) turns it into the engine's own
controls:

  level    may                                             Claude: --disallowedTools       Codex sandbox
  read     read, run read-only commands, write its report  edits, network, delete, publish, install   read-only
  write    + edit files, build, run tests                  network, delete, publish, install          workspace-write
  manage   + push branches, open PRs, install packages     network, destructive deletes, force push   workspace-write
  full     anything (historical default)                   —                                          (unchanged)

Network, spending and deletion are never granted below full: that is the owner's decision, asked through the
register. Claude runs keep bypassPermissions (a detached run has nobody to answer a prompt); the deny rules still
apply in that mode, and a denied call is refused, not asked. They are a guardrail over the agent's tool calls, not a
sandbox: a command the patterns do not name (a script that itself deletes) is not caught; the lock board and the
kill guard still apply as before.

The approval mode says what the agent does when its task needs a denied action:
  ask   register a question for the owner (`ask add`), journal BLOCKED, and stop that part of the work (the
        BLOCKED line is what notifications pick up);
  auto  skip it and list it under "Not done (access)" in its report.
"""
from __future__ import annotations

LEVELS = ("read", "write", "manage", "full")
APPROVALS = ("ask", "auto")
DEFAULT_LEVEL = "full"
DEFAULT_APPROVAL = "ask"

EDIT = ["Edit", "Write", "MultiEdit", "NotebookEdit"]
NETWORK = ["WebFetch", "WebSearch", "Bash(curl:*)", "Bash(wget:*)", "Bash(Invoke-WebRequest:*)",
           "Bash(Invoke-RestMethod:*)", "Bash(ssh:*)", "Bash(scp:*)", "Bash(rsync:*)"]
DESTRUCTIVE = ["Bash(rm -rf:*)", "Bash(rm -fr:*)", "Bash(git clean:*)", "Bash(git reset --hard:*)",
               "Bash(git branch -D:*)", "Bash(git push --force:*)", "Bash(git push -f:*)",
               "Bash(Remove-Item:*)", "Bash(rd /s:*)", "Bash(del /s:*)"]
DELETE = DESTRUCTIVE + ["Bash(rm:*)", "Bash(rmdir:*)", "Bash(del:*)", "Bash(git rm:*)"]
PUBLISH = ["Bash(git push:*)", "Bash(gh pr merge:*)", "Bash(gh pr create:*)", "Bash(gh release:*)",
           "Bash(glab mr merge:*)", "Bash(glab mr create:*)", "Bash(npm publish:*)", "Bash(cargo publish:*)",
           "Bash(twine upload:*)"]
INSTALL = ["Bash(npm install:*)", "Bash(npm i:*)", "Bash(pnpm add:*)", "Bash(pnpm install:*)", "Bash(yarn add:*)",
           "Bash(pip install:*)", "Bash(uv add:*)", "Bash(uv pip install:*)", "Bash(cargo add:*)",
           "Bash(cargo install:*)", "Bash(go get:*)", "Bash(winget install:*)", "Bash(choco install:*)",
           "Bash(brew install:*)", "Bash(apt install:*)", "Bash(apt-get install:*)"]

# Native Windows: Claude Code's PowerShell tool has rules of its own (a Bash rule does not restrict it), so every
# Bash rule is mirrored as a PowerShell rule (`PowerShell(git push *)`; aliases such as `rm`, `del`, `iwr` resolve to
# their cmdlet before matching), plus cmdlets with no Bash counterpart. On Windows with Git Bash a Bash deny rule alone
# turns the PowerShell tool off for the run; a PowerShell rule keeps it on, guarded the same way.
PS_NETWORK = ["Invoke-WebRequest", "Invoke-RestMethod", "Start-BitsTransfer", "Enter-PSSession", "New-PSSession"]
PS_DESTRUCTIVE = ["Remove-Item", "Clear-Content", "Format-Volume", "Clear-RecycleBin"]
PS_INSTALL = ["Install-Module", "Install-Package", "Install-Script", "Add-AppxPackage"]


def _with_powershell(rules: list, extra: list) -> list:
    mirrored = [f"PowerShell({r[5:-3]} *)" for r in rules if r.startswith("Bash(") and r.endswith(":*)")]
    out = []
    for r in rules + mirrored + [f"PowerShell({c} *)" for c in extra]:
        if r not in out:
            out.append(r)
    return out


DENIED = {
    "read": _with_powershell(EDIT + NETWORK + DELETE + PUBLISH + INSTALL, PS_NETWORK + PS_DESTRUCTIVE + PS_INSTALL),
    "write": _with_powershell(NETWORK + DELETE + PUBLISH + INSTALL, PS_NETWORK + PS_DESTRUCTIVE + PS_INSTALL),
    "manage": _with_powershell(NETWORK + DESTRUCTIVE, PS_NETWORK + PS_DESTRUCTIVE),
    "full": [],
}
CODEX_SANDBOX = {"read": "read-only", "write": "workspace-write", "manage": "workspace-write"}
SUMMARY = {
    "read": "read files and run read-only commands; no edits, network, deletion, push or installs",
    "write": "edit files, build and run tests; no network, deletion, push, PRs or installs",
    "manage": "edit, push branches, open PRs and install packages; no network fetches, destructive deletes or force push",
    "full": "anything",
}


def check(level: str, approval: str) -> None:
    if level not in LEVELS:
        raise ValueError(f"access {level!r}: one of {', '.join(LEVELS)}")
    if approval not in APPROVALS:
        raise ValueError(f"approval {approval!r}: one of {', '.join(APPROVALS)}")


def claude_args(level: str) -> list:
    """Extra CLI arguments of a Claude run at this level: one comma-separated --disallowedTools value (a variadic
    option stops at the next flag), nothing at full."""
    denied = DENIED[level]
    return ["--disallowedTools", ",".join(denied)] if denied else []


def codex_sandbox(level: str):
    """The Codex sandbox for this level; None at full (the caller's own choice stands)."""
    return CODEX_SANDBOX.get(level)


def brief_section(level: str, approval: str, stage: str, role: str) -> str:
    """What the agent is told about its access (appended to its prompt); empty at full."""
    if level == "full":
        return ""
    if approval == "ask":
        what = (f"do not look for a workaround. Register it for the owner: `\"$HUB_BIN/ask\" add --stage {stage} "
                f"--by {role} --blocks \"<what it blocks>\" --default \"skip it\" "
                f"\"<the action and why it is needed>\"`, then journal `BLOCKED {role}: needs owner approval — "
                "<the action>` and carry on with the rest of the task (or stop if nothing else can be done).")
    else:
        what = ("do not look for a workaround: skip it and list it in your report under a heading "
                "\"Not done (access)\", with why it was needed.")
    return (f"\n## Access: {level}\n\nYou may {SUMMARY[level]}. Tool calls outside that are refused. "
            f"If the task needs such an action, {what}\n")
