"""Figures over every agent agent-top shows, for the dashboard of the Desktop control center (`agent-top --json --stats`).

  hourly_cost   dollars per hour of the last 24 h: each Claude run's share of its session's cumulative
                `total_cost_usd` (its `result` minus the session's previous one), counted in the hour the run started
  tools         the tools the agents called most (their own calls; a sub-agent's steps are not counted)
  resumes       runs, resumes (runs after the first) and their reasons, the agents resumed most
  progress      per stage, how far its plan is: the items of the latest progress report the hub saved
                (<stage>/coordinator/progress-<date>.json, skill progress-report) by status; without one, the stage's
                tasks in the outcome ledger (<stage>/task-outcomes/*.jsonl), closed against started

Reads only, except its cache: <state dir>/agent-top/stats.json, what each log gave at its size and mtime, so an
unchanged log is not read again. Codex and agy logs carry no dollars and other event names: they count runs only.
"""
from __future__ import annotations

import json
import re
import time
from collections import Counter
from pathlib import Path

import hubcore as hc

CACHE_VERSION = 1
HOUR = 3600
REPORT_RE = re.compile(r"progress-(\d{4}-\d{2}-\d{2})\.json$")


def _epoch(iso) -> float | None:
    if not isinstance(iso, str) or not iso:
        return None
    try:
        from datetime import datetime
        return datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def scan_log(log: Path, runs: list) -> dict:
    """One agent's log: the cost of each run (by its index) and its tool calls."""
    offsets = [int(r.get("log_offset") or 0) for r in runs] or [0]
    run_cost: dict = {}
    tools: Counter = Counter()
    last_by_sid: dict = {}
    try:
        fh = open(log, "rb")
    except OSError:
        return {"run_cost": {}, "tools": {}}
    with fh:
        pos = 0
        for raw in fh:
            start = pos
            pos += len(raw)
            if b'"tool_use"' not in raw and b'"result"' not in raw:
                continue
            try:
                ev = json.loads(raw)
            except ValueError:
                continue
            if ev.get("parent_tool_use_id"):
                continue
            if ev.get("type") == "assistant":
                for c in (ev.get("message") or {}).get("content") or []:
                    if isinstance(c, dict) and c.get("type") == "tool_use" and c.get("name"):
                        tools[str(c["name"])] += 1
            elif ev.get("type") == "result" and isinstance(ev.get("total_cost_usd"), (int, float)):
                sid = str(ev.get("session_id") or "")
                cost = float(ev["total_cost_usd"])
                delta = max(0.0, cost - last_by_sid.get(sid, 0.0))
                last_by_sid[sid] = cost
                idx = max(i for i, off in enumerate(offsets) if off <= start) if any(off <= start for off in offsets) else 0
                run_cost[str(idx)] = run_cost.get(str(idx), 0.0) + delta
    return {"run_cost": run_cost, "tools": dict(tools)}


def _load_cache(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if data.get("v") == CACHE_VERSION else {"v": CACHE_VERSION, "logs": {}}
    except (OSError, ValueError):
        return {"v": CACHE_VERSION, "logs": {}}


def plan_progress(stage_dir: Path) -> dict | None:
    """The stage's plan as the hub last reported it, or its task ledger; None when neither exists."""
    reports = sorted((p for p in (stage_dir / "coordinator").glob("progress-*.json") if REPORT_RE.search(p.name)),
                     key=lambda p: p.name)
    if reports:
        try:
            rep = json.loads(reports[-1].read_text(encoding="utf-8"))
        except (OSError, ValueError):
            rep = None
        items = [it for tr in (rep or {}).get("tracks") or [] for it in (tr.get("items") or []) if isinstance(it, dict)]
        if items:
            counts = Counter(str(it.get("status") or "unknown") for it in items)
            total = sum(n for s, n in counts.items() if s != "dropped")
            return {"source": f"progress report {REPORT_RE.search(reports[-1].name).group(1)}",
                    "counts": dict(counts), "total": total, "done": counts.get("done", 0)}
    ledger = stage_dir / "task-outcomes"
    if ledger.is_dir():
        started = closed = 0
        for f in ledger.glob("*.jsonl"):
            try:
                types = {json.loads(l).get("type") for l in f.read_text(encoding="utf-8").splitlines() if l.strip()}
            except (OSError, ValueError):
                continue
            started += 1
            closed += "task_closed" in types
        if started:
            return {"source": "task ledger", "counts": {"done": closed, "open": started - closed},
                    "total": started, "done": closed}
    return None


def stats(agents: list, stage_info: dict, now: float | None = None) -> dict:
    now = time.time() if now is None else now
    cache_path = hc.state_dir() / "agent-top" / "stats.json"
    cache = _load_cache(cache_path)
    seen: dict = {}
    hours = [0.0] * 24
    t0 = (int(now) // HOUR - 23) * HOUR
    tools: Counter = Counter()
    runs_total = resumes = 0
    reasons: Counter = Counter()
    per_agent = []
    for a in agents:
        log = a.get("log_path")
        if not log or a.get("kind") not in (None, "headless"):
            continue
        d = Path(log).parent
        try:
            meta = json.loads((d / "meta.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        runs = [r for r in meta.get("runs") or [] if isinstance(r, dict)]
        runs_total += max(1, len(runs))
        res = [r for r in runs[1:]]
        resumes += len(res)
        for r in res:
            reasons[str(r.get("resume_reason") or r.get("kind") or "message")] += 1
        if res:
            per_agent.append({"stage": a.get("stage"), "role": a.get("role"), "resumes": len(res)})
        try:
            st = Path(log).stat()
            key = f"{st.st_size}:{int(st.st_mtime)}:{len(runs)}"
        except OSError:
            continue
        hit = cache["logs"].get(log)
        got = hit["data"] if hit and hit.get("key") == key else scan_log(Path(log), runs)
        seen[log] = {"key": key, "data": got}
        tools.update(got.get("tools") or {})
        for idx, usd in (got.get("run_cost") or {}).items():
            i = int(idx)
            at = _epoch(runs[i].get("at")) if i < len(runs) else None
            if at is None:
                at = _epoch(a.get("started_at"))
            if at is not None and t0 <= at < t0 + 24 * HOUR:
                hours[int((at - t0) // HOUR)] += usd
    try:
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        hc.atomic_write(cache_path, json.dumps({"v": CACHE_VERSION, "logs": seen}))
    except OSError:
        pass
    progress = {}
    for sid, info in (stage_info or {}).items():
        home, name = info.get("home"), info.get("name")
        if home and name:
            p = plan_progress(Path(home) / name)
            if p:
                progress[sid] = p
    per_agent.sort(key=lambda x: -x["resumes"])
    return {
        "hourly_cost": [{"hour": t0 + i * HOUR, "usd": round(v, 6)} for i, v in enumerate(hours)],
        "tools": [{"tool": t, "count": n} for t, n in tools.most_common(12)],
        "resumes": {"runs": runs_total, "resumes": resumes, "by_reason": dict(reasons.most_common(6)),
                    "agents": per_agent[:8]},
        "progress": progress,
    }
