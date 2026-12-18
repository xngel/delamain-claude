"""Notifications to the owner: a new owner question (`ask add`) and the journal words that wait for a person
(BLOCKED, BUDGET) reach the owner's desktop or phone instead of waiting for the next look at the hub.

Settings (environment, the repository's .agent-hub/config.json or the hub home's config.json):
  AGENT_HUB_NOTIFY            comma-separated channels: desktop (Windows toast, macOS Notification Center, Linux
                              notify-send), telegram. Unset or empty: no notifications (the default).
  AGENT_HUB_NOTIFY_WORDS      journal words that notify (default: BLOCKED,BUDGET)
  AGENT_HUB_TELEGRAM_BOT_TOKEN, AGENT_HUB_TELEGRAM_CHAT_ID
                              the bot that sends and the chat it sends to. Keep the token in the environment or the
                              hub home's config.json, never in a repository's config.
  AGENT_HUB_NOTIFY_LOG        a file: append the notifications there instead of sending them (tests, dry runs)

`notify(title, body)` never blocks and never raises: it starts a detached `notify.py send` and returns. The same
title+body is sent at most once in ten minutes. `notify.py test` sends one notification through every channel and
reports each result.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import hubcore as hc  # noqa: E402
import procs  # noqa: E402

DEDUPE_S = 600
DEFAULT_WORDS = ("BLOCKED", "BUDGET")


def channels(cwd=None) -> list:
    raw = hc.setting("AGENT_HUB_NOTIFY", cwd=cwd) or ""
    return [c.strip().lower() for c in raw.split(",") if c.strip()]


def watch_words() -> tuple:
    raw = hc.setting("AGENT_HUB_NOTIFY_WORDS")
    return tuple(w.strip() for w in raw.split(",") if w.strip()) if raw else DEFAULT_WORDS


def journal_wants(text: str) -> bool:
    """Whether a journal line's text carries a word that waits for the owner."""
    return any(re.search(rf"\b{re.escape(w)}(?:-\d+)?\b", text) for w in watch_words())


def notify(title: str, body: str) -> None:
    """Fire and forget: nothing configured, nothing done; any failure is swallowed."""
    try:
        if not channels() and not os.environ.get("AGENT_HUB_NOTIFY_LOG"):
            return
        if _recent(title, body):
            return
        subprocess.Popen([sys.executable, os.path.realpath(__file__), "send", "--title", title, "--body", body],
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         close_fds=True, **procs.detached_kwargs())
    except Exception:  # a notification must never cost the journal line or the question
        pass


def _recent(title: str, body: str) -> bool:
    key = hashlib.sha1(f"{title}\n{body}".encode("utf-8")).hexdigest()[:16]
    d = hc.state_dir() / "notify"
    d.mkdir(parents=True, exist_ok=True)
    mark = d / key
    now = time.time()
    if mark.exists() and now - mark.stat().st_mtime < DEDUPE_S:
        return True
    mark.write_text(str(now), encoding="utf-8")
    for old in d.iterdir():  # keep the directory small
        try:
            if now - old.stat().st_mtime > DEDUPE_S:
                old.unlink()
        except OSError:
            pass
    return False


# ---------------------------------------------------------------- channels

def send_desktop(title: str, body: str) -> str:
    if procs.WINDOWS:
        script = (
            "$ErrorActionPreference='Stop';"
            "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null;"
            "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null;"
            "$t=[Security.SecurityElement]::Escape($env:DM_TITLE);$b=[Security.SecurityElement]::Escape($env:DM_BODY);"
            "$x=New-Object Windows.Data.Xml.Dom.XmlDocument;"
            "$x.LoadXml(\"<toast><visual><binding template='ToastGeneric'><text>$t</text><text>$b</text></binding></visual></toast>\");"
            "$app='{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe';"
            "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show("
            "[Windows.UI.Notifications.ToastNotification]::new($x))")
        r = subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script],
                           env={**os.environ, "DM_TITLE": title, "DM_BODY": body}, capture_output=True, text=True,
                           timeout=30, creationflags=subprocess.CREATE_NO_WINDOW)
        return "ok" if r.returncode == 0 else f"failed: {(r.stderr or r.stdout).strip()[:200]}"
    if sys.platform == "darwin":
        r = subprocess.run(["osascript", "-e", "on run argv", "-e",
                            "display notification (item 2 of argv) with title (item 1 of argv)", "-e", "end run",
                            title, body], capture_output=True, text=True, timeout=30)
        return "ok" if r.returncode == 0 else f"failed: {r.stderr.strip()[:200]}"
    try:
        r = subprocess.run(["notify-send", title, body], capture_output=True, text=True, timeout=30)
    except FileNotFoundError:
        return "failed: notify-send not found"
    return "ok" if r.returncode == 0 else f"failed: {r.stderr.strip()[:200]}"


def send_telegram(title: str, body: str) -> str:
    token = hc.setting("AGENT_HUB_TELEGRAM_BOT_TOKEN")
    chat = hc.setting("AGENT_HUB_TELEGRAM_CHAT_ID")
    if not token or not chat:
        return "failed: AGENT_HUB_TELEGRAM_BOT_TOKEN and AGENT_HUB_TELEGRAM_CHAT_ID are not both set"
    data = urllib.parse.urlencode({"chat_id": chat, "text": f"{title}\n{body}"[:4000],
                                   "disable_web_page_preview": "true"}).encode("utf-8")
    try:
        with urllib.request.urlopen(f"https://api.telegram.org/bot{token}/sendMessage", data=data, timeout=20) as r:
            ok = json.loads(r.read().decode("utf-8")).get("ok")
        return "ok" if ok else "failed: Telegram answered not ok"
    except Exception as e:  # the token is in the URL: never echo the URL
        return f"failed: {type(e).__name__}"


SENDERS = {"desktop": send_desktop, "windows": send_desktop, "telegram": send_telegram}


def deliver(title: str, body: str) -> dict:
    log = os.environ.get("AGENT_HUB_NOTIFY_LOG")
    if log:
        with open(log, "a", encoding="utf-8") as fh:
            fh.write(json.dumps({"title": title, "body": body, "channels": channels()}, ensure_ascii=False) + "\n")
        return {"log": "ok"}
    out = {}
    for ch in channels():
        sender = SENDERS.get(ch)
        try:
            out[ch] = sender(title, body) if sender else "failed: unknown channel (desktop, telegram)"
        except Exception as e:
            out[ch] = f"failed: {type(e).__name__}"
    return out


def main(argv: list) -> int:
    import argparse
    p = argparse.ArgumentParser(prog="notify", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("send", help="(internal) deliver one notification now")
    s.add_argument("--title", required=True)
    s.add_argument("--body", required=True)
    sub.add_parser("test", help="send a test notification through every configured channel and show the results")
    a = p.parse_args(argv)
    if a.cmd == "send":
        deliver(a.title, a.body)
        return 0
    if not channels():
        print("notify: AGENT_HUB_NOTIFY is not set (desktop, telegram)")
        return 1
    results = deliver("Delamain", "Test notification: the hub can reach you here.")
    for ch, res in results.items():
        print(f"{ch}: {res}")
    return 0 if all(r == "ok" for r in results.values()) else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
