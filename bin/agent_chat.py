"""An agent's conversation, run by run, for the Desktop chat pane (`agent chat ROLE --json`).

Reads only: meta.json (its runs: the prompt file and where each run starts in the log), brief.md, the prompt files and
log.jsonl of the agent directory. Each run opens with what started it (the brief for the spawn, the hub's or the
owner's message for a resume), then the agent's text, its tool calls with their input and output, permission refusals
and the run's end. Long texts are cut (`text_cap`); the newest `limit` items are kept.

  {"agent": role, "stage": S, "alive": bool, "items": [
     {"kind": "prompt", "run": 1, "at": ISO, "text": "...", "source": "brief" | "message"},
     {"kind": "text", "text": "..."},
     {"kind": "tool", "id": "...", "tool": "Bash", "input": "...", "output": "...", "is_error": bool | null},
     {"kind": "denied", "tool": "PowerShell", "text": "..."},
     {"kind": "end", "run": 1, "ok": bool, "text": "...", "same_as_text": bool, "cost_usd": 0.0047, "turns": 5}],
   "truncated": n}
"""
from __future__ import annotations

import json
import re
from pathlib import Path

HUB_NOTE = re.compile(r"\n+\(A message from the (?:hub|owner)\..*$", re.S)


def _cut(text: str, cap: int) -> str:
    text = text if isinstance(text, str) else json.dumps(text, ensure_ascii=False)
    return text if len(text) <= cap else text[:cap] + f"\n… ({len(text) - cap} more characters)"


def _tool_input(name: str, inp) -> str:
    """The part of a tool call's input a person reads: a command, a path and its new text, a pattern; else the JSON."""
    if not isinstance(inp, dict):
        return str(inp)
    if "command" in inp:
        return str(inp["command"])
    if "file_path" in inp:
        body = inp.get("content") or inp.get("new_string") or ""
        return str(inp["file_path"]) + (f"\n{body}" if body else "")
    if "pattern" in inp:
        return str(inp["pattern"]) + (f"  in {inp['path']}" if inp.get("path") else "")
    if "prompt" in inp:
        return str(inp.get("description") or "") + "\n" + str(inp["prompt"])
    return json.dumps(inp, ensure_ascii=False)


def _result_text(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        out = []
        for c in content:
            if isinstance(c, dict) and c.get("type") == "text":
                out.append(str(c.get("text") or ""))
            elif isinstance(c, dict) and c.get("type") == "image":
                out.append("[image]")
        return "\n".join(out)
    return "" if content is None else json.dumps(content, ensure_ascii=False)


def _prompt_of(d: Path, run: dict, first: bool) -> tuple:
    """(text, source) that started a run: the brief for the spawn, the message (without the plugin's note) for a resume."""
    if first and (d / "brief.md").exists():
        try:
            return (d / "brief.md").read_text(encoding="utf-8", errors="replace"), "brief"
        except OSError:
            pass
    name = run.get("prompt")
    if name:
        try:
            text = (d / name).read_text(encoding="utf-8", errors="replace")
            return HUB_NOTE.sub("", text).strip(), "message"
        except OSError:
            pass
    return "", "message"


def chat(d: Path, limit: int = 300, text_cap: int = 4000) -> dict:
    meta = json.loads((d / "meta.json").read_text(encoding="utf-8"))
    runs = meta.get("runs") or [{"log_offset": 0, "kind": "spawn"}]
    try:
        raw = (d / "log.jsonl").read_bytes()
    except OSError:
        raw = b""
    items: list = []
    tools: dict = {}  # tool_use_id -> its item, so the result lands on the call
    for n, run in enumerate(runs):
        start = int(run.get("log_offset") or 0)
        end = int(runs[n + 1].get("log_offset") or len(raw)) if n + 1 < len(runs) else len(raw)
        text, source = _prompt_of(d, run, n == 0)
        items.append({"kind": "prompt", "run": n + 1, "at": run.get("at"), "text": _cut(text, text_cap),
                      "source": source})
        ended = False
        for line in raw[start:end].splitlines():
            try:
                e = json.loads(line)
            except ValueError:
                continue
            t = e.get("type")
            if e.get("parent_tool_use_id"):  # a sub-agent's own steps: its call and result stand for it
                continue
            if t == "assistant":
                for c in (e.get("message") or {}).get("content") or []:
                    if c.get("type") == "text" and str(c.get("text") or "").strip():
                        items.append({"kind": "text", "text": _cut(c["text"], text_cap)})
                    elif c.get("type") == "tool_use":
                        it = {"kind": "tool", "id": c.get("id"), "tool": c.get("name"),
                              "input": _cut(_tool_input(c.get("name"), c.get("input")), text_cap), "output": None,
                              "is_error": None}
                        tools[c.get("id")] = it
                        items.append(it)
            elif t == "user":
                content = (e.get("message") or {}).get("content")
                if isinstance(content, str) and content.strip():
                    items.append({"kind": "prompt", "run": n + 1, "at": None, "text": _cut(content, text_cap),
                                  "source": "message"})
                    continue
                for c in content or []:
                    if not isinstance(c, dict):
                        continue
                    if c.get("type") == "tool_result" and c.get("tool_use_id") in tools:
                        it = tools[c["tool_use_id"]]
                        it["output"] = _cut(_result_text(c.get("content")), text_cap)
                        it["is_error"] = bool(c.get("is_error"))
                    elif c.get("type") == "text" and str(c.get("text") or "").strip() and not ended:
                        txt = str(c["text"])
                        if not txt.startswith("<"):  # the CLI's own wrappers (<system-reminder> …) are not the person's
                            items.append({"kind": "prompt", "run": n + 1, "at": None, "text": _cut(txt, text_cap),
                                          "source": "message"})
            elif t == "system" and e.get("subtype") == "permission_denied":
                items.append({"kind": "denied", "tool": e.get("tool_name") or e.get("tool"),
                              "text": _cut(str(e.get("message") or e.get("reason") or "refused"), 400)})
            elif t == "result":
                ended = True
                last = items[-1] if items else None
                same = last is not None and last.get("kind") == "text" and str(e.get("result") or "").strip() == \
                    str(last.get("text") or "").strip()
                items.append({"kind": "end", "same_as_text": same, "run": n + 1, "ok": not e.get("is_error"),
                              "text": _cut(str(e.get("result") or e.get("subtype") or ""), text_cap),
                              "cost_usd": e.get("total_cost_usd"), "turns": e.get("num_turns")})
    cut = max(0, len(items) - limit)
    return {"agent": meta.get("role"), "stage": meta.get("stage"), "items": items[cut:], "truncated": cut}
