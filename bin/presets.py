"""Role presets: ready-made role sections for an agent's brief (`agent spawn --preset tester`, `agent presets`).

A preset is a Markdown file with a short front matter:

    ---
    description: one line the hub sees in `agent presets`
    access: read | write | manage | full     (default for --access when the hub gives none)
    task_class: mechanical | bounded | judgement   (default for --task-class)
    ---
    ## Role: …            (the text the agent gets, before the hub's brief)

The hub sees only names and descriptions; the role text goes into the agent's prompt, not the hub's context.
Lookup order, first match wins: <repo>/.agent-hub/roles/, <hub home>/roles/, the plugin's templates/roles/.
"""
from __future__ import annotations

import re
from pathlib import Path

import hubcore as hc

PLUGIN_DIR = hc.BIN.parent / "templates" / "roles"
NAME_RE = re.compile(r"[a-z0-9][a-z0-9_-]{0,40}")


def dirs(cwd=None) -> list:
    out = []
    top = hc.git_toplevel(cwd) if cwd else None
    if top and (Path(top) / ".agent-hub" / "roles").is_dir():
        out.append(Path(top) / ".agent-hub" / "roles")
    home = hc.root() / "roles"
    if home.is_dir():
        out.append(home)
    out.append(PLUGIN_DIR)
    return out


def parse(text: str) -> tuple:
    """(front matter dict, body) of a preset file."""
    meta, body = {}, text
    m = re.match(r"---\r?\n(.*?)\r?\n---\r?\n?", text, flags=re.S)
    if m:
        for ln in m.group(1).splitlines():
            if ":" in ln:
                k, v = ln.split(":", 1)
                meta[k.strip()] = v.strip()
        body = text[m.end():]
    return meta, body.strip() + "\n"


def available(cwd=None) -> dict:
    """{name: (meta, path)}, earlier directories shadowing later ones."""
    found = {}
    for d in dirs(cwd):
        for path in sorted(d.glob("*.md")):
            name = path.stem
            if NAME_RE.fullmatch(name) and name not in found:
                found[name] = (parse(path.read_text(encoding="utf-8"))[0], path)
    return found


def load(name: str, cwd=None) -> tuple:
    """(meta, body, path) of a preset; UsageError naming the choices when there is none."""
    have = available(cwd)
    if name not in have:
        raise hc.UsageError(f"--preset {name!r}: no such preset (have: {', '.join(sorted(have)) or 'none'}; "
                            "`agent presets` lists them)")
    meta, path = have[name]
    return meta, parse(path.read_text(encoding="utf-8"))[1], path


def listing(cwd=None) -> str:
    have = available(cwd)
    if not have:
        return "no presets"
    width = max(len(n) for n in have)
    rows = []
    for name, (meta, path) in sorted(have.items()):
        extra = ", ".join(f"{k} {meta[k]}" for k in ("access", "task_class") if meta.get(k))
        where = "" if path.parent == PLUGIN_DIR else f"  [{path.parent}]"
        rows.append(f"{name:<{width}}  {meta.get('description', '')}" + (f" ({extra})" if extra else "") + where)
    return "\n".join(rows)
