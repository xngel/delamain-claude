"""Spend of headless agents: per agent, per stage, and the stage budget warning.

A Claude run's `result` event carries `total_cost_usd`, cumulative for its session (the same reading as agent-top:
the latest value per session id, summed over sessions). Codex and agy runs report no dollars and count as unknown.

  stage_spend(stage) -> (total, [(role, usd or None, engine)])
  budget_check(stage) -> a journal line once when AGENT_HUB_STAGE_BUDGET_USD is crossed, else ""
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Optional

import hubcore as hc


def agent_spend(agent_dir: Path) -> Optional[float]:
    """Dollars an agent's runs reported, or None when its log has no cost (Codex, agy, a run that never finished)."""
    by_sid: dict = {}
    try:
        with open(agent_dir / "log.jsonl", "rb") as fh:
            for raw in fh:
                if b'"total_cost_usd"' not in raw or b'"result"' not in raw:
                    continue
                try:
                    ev = json.loads(raw)
                except ValueError:
                    continue
                cost = ev.get("total_cost_usd")
                if ev.get("type") == "result" and isinstance(cost, (int, float)):
                    by_sid[str(ev.get("session_id") or "")] = float(cost)
    except OSError:
        return None
    return sum(by_sid.values()) if by_sid else None


def stage_spend(stage: str) -> tuple:
    rows, total = [], 0.0
    base = hc.root() / stage / "agents"
    for d in sorted(p for p in base.glob("*") if p.is_dir()) if base.is_dir() else []:
        try:
            meta = json.loads((d / "meta.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        usd = agent_spend(d)
        rows.append((meta.get("role") or d.name, usd, meta.get("engine", "claude"), meta.get("max_budget_usd")))
        total += usd or 0.0
    return total, rows


def stage_budget(stage: str) -> Optional[float]:
    raw = hc.setting("AGENT_HUB_STAGE_BUDGET_USD")
    if not raw:
        return None
    try:
        value = float(raw)
    except ValueError:
        hc.warn(f"AGENT_HUB_STAGE_BUDGET_USD={raw!r} is not a number of dollars: ignored")
        return None
    return value if value > 0 else None


def budget_check(stage: str) -> str:
    """The BUDGET line to journal when the stage's agents have spent at least AGENT_HUB_STAGE_BUDGET_USD (and at
    80 % as an early warning), each threshold once per stage; "" otherwise. Agents are never stopped by this: the hub
    and the owner decide."""
    limit = stage_budget(stage)
    if not limit:
        return ""
    total, _ = stage_spend(stage)
    marker_dir = hc.root() / stage / ".budget"
    for share, word in ((1.0, "BUDGET"), (0.8, "BUDGET-80")):
        if total >= limit * share:
            marker = marker_dir / f"{word}-{limit:g}"
            if marker.exists():
                return ""
            marker_dir.mkdir(parents=True, exist_ok=True)
            marker.write_text(f"{total:.4f}\n", encoding="utf-8")
            reached = "reached" if share == 1.0 else "at 80 % of"
            return (f"@hub {word} stage {stage}: agents have spent ${total:.2f}, {reached} the stage budget "
                    f"${limit:g} (AGENT_HUB_STAGE_BUDGET_USD) — `agent cost --stage {stage}`; nothing was stopped")
    return ""


def usd_text(usd: float) -> str:
    """Dollars with cents; a non-zero amount below a cent keeps its first digits instead of reading as $0.00."""
    return f"${usd:.4f}" if 0 < usd < 0.01 else f"${usd:.2f}"


def table(stage: str) -> str:
    total, rows = stage_spend(stage)
    out = [f"stage {stage}: {usd_text(total)} reported by agents" + (
        f" of the ${stage_budget(stage):g} budget" if stage_budget(stage) else "")]
    for role, usd, engine, cap in rows:
        spent = usd_text(usd) if usd is not None else "unknown"
        out.append(f"  {role:<24} {spent:>10}  {engine}" + (f"  (limit ${cap:g}/run)" if cap else ""))
    if not rows:
        out.append("  no agents")
    return "\n".join(out)
