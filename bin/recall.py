"""`hub recall WORDS`: full-text search over the hub home's archive — journals, handoffs, question registers, agent
reports and briefs of every stage — answered with a few lines and the file:line each comes from.

The index is a SQLite FTS5 database in the home's state directory (recall.sqlite). It is brought up to date on every
query: only files whose size or mtime changed are read again, removed files are dropped. Journals are indexed line by
line (one event each); other Markdown files by section (a heading and the lines under it, at most 40 lines a chunk).
Nothing leaves the machine and no model is called: the hub reads five lines instead of grepping an archive.
"""
from __future__ import annotations

import os
import re
import sqlite3
from pathlib import Path

import hubcore as hc

SCHEMA = 2
MAX_CHUNK_LINES = 40
SKIP_NAMES = {"inbox.md"}
KINDS = (("journal-", "journal"), ("HANDOFF", "handoff"), ("questions.md", "questions"), ("-REPORT", "report"),
         ("brief", "brief"))


def kind_of(path: Path) -> str:
    for needle, kind in KINDS:
        if needle in path.name:
            return kind
    return "note"


def db_path() -> Path:
    return hc.state_dir() / "recall.sqlite"


def connect() -> sqlite3.Connection:
    p = db_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(p)
    version = con.execute("PRAGMA user_version").fetchone()[0]
    if version != SCHEMA:
        con.executescript("DROP TABLE IF EXISTS files; DROP TABLE IF EXISTS chunks;")
        con.execute("CREATE TABLE files (path TEXT PRIMARY KEY, size INTEGER, mtime INTEGER)")
        con.execute("CREATE VIRTUAL TABLE chunks USING fts5(text, path UNINDEXED, line UNINDEXED, stage UNINDEXED, "
                    "kind UNINDEXED, tokenize='unicode61 remove_diacritics 2')")
        con.execute(f"PRAGMA user_version = {SCHEMA}")
        con.commit()
    return con


def sources(root: Path):
    """Every Markdown file of the archive: <home>/<stage>/**.md, but not agents' inboxes."""
    if not root.is_dir():
        return
    for stage_dir in sorted(p for p in root.iterdir() if p.is_dir() and not p.name.startswith(".")):
        for path in stage_dir.rglob("*.md"):
            if path.name in SKIP_NAMES or any(part.startswith(".") for part in path.relative_to(root).parts[:-1]):
                continue
            yield stage_dir.name, path


def chunks(path: Path, kind: str):
    """(first line number, text) pieces of a file."""
    try:
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return
    if kind == "journal":
        for n, ln in enumerate(lines, 1):
            if ln.strip():
                yield n, ln.strip()
        return
    start, buf = 1, []
    for n, ln in enumerate(lines, 1):
        if (ln.startswith("#") and buf) or len(buf) >= MAX_CHUNK_LINES:
            text = "\n".join(buf).strip()
            if text:
                yield start, text
            start, buf = n, []
        buf.append(ln)
    text = "\n".join(buf).strip()
    if text:
        yield start, text


def refresh(con: sqlite3.Connection) -> int:
    """Re-read what changed since the last query; returns how many files were (re)indexed."""
    root = hc.root()
    known = {p: (s, m) for p, s, m in con.execute("SELECT path, size, mtime FROM files")}
    seen, changed = set(), 0
    for stage, path in sources(root):
        key = str(path)
        seen.add(key)
        try:
            st = path.stat()
        except OSError:
            continue
        sig = (st.st_size, st.st_mtime_ns)
        if known.get(key) == sig:
            continue
        kind = kind_of(path)
        con.execute("DELETE FROM chunks WHERE path = ?", (key,))
        con.executemany("INSERT INTO chunks (text, path, line, stage, kind) VALUES (?, ?, ?, ?, ?)",
                        [(text, key, n, stage, kind) for n, text in chunks(path, kind)])
        con.execute("INSERT OR REPLACE INTO files (path, size, mtime) VALUES (?, ?, ?)", (key, *sig))
        changed += 1
    for gone in set(known) - seen:
        con.execute("DELETE FROM chunks WHERE path = ?", (gone,))
        con.execute("DELETE FROM files WHERE path = ?", (gone,))
    con.commit()
    return changed


def fts_query(words: list) -> str:
    """Every word must occur (as a prefix: `export` finds `exports`); quotes make punctuation literal."""
    terms = [w for w in re.findall(r"\w+", " ".join(words), flags=re.UNICODE) if w]
    if not terms:
        raise hc.UsageError("recall: give at least one word to search for")
    return " AND ".join(f'"{t}"*' for t in terms)


def search(words: list, stage=None, kind=None, limit: int = 5) -> list:
    con = connect()
    try:
        refresh(con)
        sql = ("SELECT path, line, stage, kind, snippet(chunks, 0, '[', ']', '…', 18) FROM chunks "
               "WHERE chunks MATCH ?" + (" AND stage = ?" if stage else "") + (" AND kind = ?" if kind else "")
               + " ORDER BY bm25(chunks) LIMIT ?")
        params = [fts_query(words)] + ([stage] if stage else []) + ([kind] if kind else []) + [limit]
        return con.execute(sql, params).fetchall()
    finally:
        con.close()


def render(rows: list, root: Path) -> str:
    if not rows:
        return "recall: nothing found (all words must occur in one journal line or one section)"
    out = []
    for path, line, stage, kind, snip in rows:
        try:
            shown = os.path.relpath(path, root)
        except ValueError:
            shown = path
        out.append(f"{stage:<14} {kind:<9} {shown}:{line}  {' '.join(snip.split())}")
    return "\n".join(out)
