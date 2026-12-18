# Monitoring agents

## Screens

`agent-top --once` (synthetic demo data, `docs/render_demo.sh`):

```text
 agent-top ● 2 ✓ 1 ✗ 1 stage-a · locks 1 · questions 1 (overdue 1) · limit 5h 34% 7d 52%                       14:01:17
  ROLE      TASK                           STATUS MODEL           AGE TURN  CTX     $ ✉  NOW / LAST
● builder   Rebase payments and get CI gr… live   opus-5-5/hi      0s    6  94k     — ✉1 ▸ Bash: run the full test suit…
● reviewer  Review PR #41 (export to Parq… live   sonnet-5-5/hi    0s    2  62k     —    ▸ Read: /work/webapp/src/expor…
✗ migrator  Rehearse migration 0042 on a … error  opus-5-5/hi     20m    1  62k $1.92    Dry-running the migration on a…
✓ docs      Update the API docs for the e… done   sonnet-5-5/hi   14m    1  62k $0.84    DONE docs updated, report at w…

Locks (lock list)
  main-merge webapp until 2026-10-02 14:01 — Hub stage-a #3: stage hub merges main

Owner questions (ask summary)
  stage-a — open 1, overdue 1
    Q-A-001 [stage-a] open OVERDUE — Turn the new export on by default?
    blocks: the release; default by 2026-09-30T12:01: ship with the flag off

Journal (last 5 lines):
13:09 [hub-3] start: "Hub stage-a #3" took over from "Hub stage-a #2"; locks: main-merge
13:11 [hub-3-builder] started headless agent builder (claude-opus-5-5/high)
13:41 [hub-3-migrator] EXIT migrator: error_max_turns, error; code 1, turns 80 — agent status migrator
13:46 [hub-3-docs] DONE docs updated, report at work/hub-3-docs-REPORT.md
14:00 [hub] @hub-3-builder after the suite, push and open the PR
```

`agent-top` shows what runs on this machine, whichever hub home the stage's files live in: the stages of `~/agent-hub`, of
the home the working directory resolves to (a project's `.agent-hub/local/`) and of every other home in the registry of
homes (`${XDG_CONFIG_HOME:-~/.config}/delamain/homes.json`, filled when a stage is registered; see
[Where the hub's files live](reference.md#where-the-hubs-files-live)). While stages come from more than one home, one outside
`~/agent-hub` reads `stage · repo-name` (two stages of one name in two homes are two entries; select one with `--stage name@repo-name`, `/agent-top --stage name@repo-name`);
with one home the picture is
what it always was. Only the display spans homes: `tell`, `agent` and `hub` act on the resolved home, and `c` / `m` / `x` in
the console and the pane's `close` run them in the selected stage's own home.

Interactively, `agent-top` adds a live feed per agent (thoughts ✎, commands ▸, results ◂), its brief and inbox, the
journal with a filter, and `m` / `x` to message or stop an agent after a y/N prompt.

### agent-top inside Claude Code: a live pane

Claude Code (mods are on by default) runs the plugin's mod, `hooks/agent-top.tsx`, in the terminal and in the
Desktop Code tab:

- **`/agent-top [role] [--stage S] [--all] [--full]` opens a pane**, and so does the `agents ● 4 ✓ 9 ✗ 0` button in the prompt
  footer next to the model picker; a second `/agent-top` or a second press closes it. The mod registers `/agent-top`
  itself and also answers `/delamain:agent-top`. It never opens by itself. Views: **Agents** (`a`; ↑/↓ move
  the `❯` cursor, Enter or the row's digit `1`–`9` opens the agent card), the **agent card** (state, model, turns, a
  context bar against the model's window, cost, result; a live feed of the last 30 events; `b` goes back), **Journal**
  (`j`) and **Summary** (`s`: plan-limit bars including Codex, owner questions, locks, and idle Claude Desktop sessions that hold memory — which are safe to archive, see `agent desktop-idle`). Each agent is two lines with a
  coloured state badge (LIVE, QUIET, DONE, FAIL, DIED); a long list is a window around the cursor. Docked beside a
  fullscreen transcript the pane is framed and the card takes its state's colour; above the prompt and when narrow it
  drops the frames. It refreshes every 3 s while open; a role opens that agent's card; Esc closes it. Claude and Codex
  agents are listed alike, as in the console.
- **A status line and toasts.** The status line reads `agents ● 2 ✓ 5 ✗ 1` (nothing when there are no agents). A toast
  appears when an agent finishes, fails or dies and when a new owner question opens; what was already there when the
  session started is never announced. With the pane closed the mod looks every 15 s.
- **`/broadcast "text"` writes to every hub.** The same mod registers `/broadcast` (and `/delamain:broadcast`): it runs
  `bin/broadcast` with the flags you type before the text (`--urgent`, `--question`, `--this-home`, `--exclude S`; a flag
  after the text is part of the text) and answers
  with its summary: one line per recipient, the skipped stages, the hubs silent for over 12 hours (a line to them waits
  until they wake) and the counts. A bare `/broadcast` lists who would get it and sends nothing. From a session that is not a registered hub the line is signed `owner`.
- **Controls on the agent card.** A message field: Enter runs `agent send` in the agent's home, into the inbox of a live
  agent or as a resume of a finished one (the button says `send` or `resume`). `stop` shows while the agent runs and
  takes two presses: the first arms it (red, `stop ROLE? press again`) for 10 s, the second runs `agent stop`. The
  answer's first line shows on the card. `chat` (`o`) opens the agent's chat pane.
- **A chat pane per agent.** It shows the whole conversation, run by run, from `agent chat ROLE --json`. Each run opens
  with what started it: the brief, or the hub's or the owner's message. Then come the agent's text (Markdown), each
  tool call folded to one line (`✓`, `✗`, or `⋯` while running; a press unfolds its input and output), permission
  refusals, and the end of the run with its turns and cost. Under it sit the same message field and two-press `stop`.
  It follows the end of the conversation, polls every 2 s while the agent works and every 10 s after, and several can
  stay open side by side. Codex agents show their prompts and ends only.
- **A band above the prompt** while agents work: one chip per live agent (up to four) with what it is doing now; a press
  opens its chat, `⤢` opens the control center, `hide` hides the band until the set of working agents changes.
- **`/agent-top --full`, or the `full` button left of the `agents` counts in the prompt footer, opens the control center** over the whole window (the Code tab's expanded view; the terminal's
  full seat). On the left, a narrow list of every agent, as tall as it needs (two lines each: state, role, age; what
  it does now), the first 100, the next 100 added as it scrolls to its end; on the right, two tabs. The list is a column of
  the window's height, turned a screen at a time by `▲` over it and `▼` under it, with a `filter` in its head
  (by state, by stage, by a text in the role, task or last line); the dashboard or chat beside it scrolls
  with the pane, under the wheel or a touchpad (the list follows the window, put back in place once a scroll stops: the surface has no fixed position for a plugin's element). A pick or a tab brings the top back in view. The dashboard's head also says when the mod started and how long its first agent list
  took. **Dashboard**: tiles (working and quiet, done with the success rate, failed,
  spend, turns, context in use, owner questions, locks, stages and idle ones, the median run, whether the plan window
  lasts to its reset at the current pace, resumes, the last 24 h of spend, the Claude 5 h window);
  **Needs attention** (overdue questions, a plan window ahead of its pace, quiet agents, the latest failures with their
  last line); charts (the agents over time, a lane per agent from its start to its last event; states; the last 24 h
  per hour: started, done, failed; the plan windows with the pace's expected mark; spend per stage and the costliest
  agents; outcomes per model; context of the working agents; spend per hour; why agents failed, grouped by the cause
  their last line names; the tools called most; the agents resumed most; each stage's **plan progress** — the items of
  the hub's latest progress report, `<stage>/coordinator/progress-<date>.json` (skill `progress-report`), by status,
  else its tasks in the outcome ledger, closed against open); when each plan window runs out at the current pace;
  the pace lines; and the stages, owner questions, locks,
  idle Desktop sessions and the latest journal lines. Charts are SVG, so the terminal shows the tiles and tables only.
  While the center is open the mod asks `agent-top --json --stats`, which adds these figures; it reads the agents' logs
  once and keeps what each gave in `<state dir>/agent-top/stats.json`, so an unchanged log is not read again.
  **Chat**: the chat of the agent picked in the list, with its controls; a pick opens it. `--stage S` and a role work as for the pane.
- **What it writes.** The pane runs `bin/agent-top --json` and `bin/agent chat --json` and draws the result. It writes
  only through the controls above (`agent send`, `agent stop`) and the Summary's `close` (`bin/hub close` for the
  stage's own name). Each runs in the agent's or the stage's own home, as `AGENT_HUB_HOME`; on Windows through `python`.
  The console has the same controls (`m` / `x`). `agent-top` itself
  writes one file per home it reads, its read cache `<hub home>/.state/agent-top/cache.sqlite` (or under `$AGENT_HUB_STATE_DIR`): the
  log offsets of the last run, so the next one reads only what the logs gained. `AGENT_TOP_CACHE=0` turns it off.
- **When data is slow.** Each answer is drawn when it comes. A card whose call failed or took over 60 s says
  `feed unavailable: <reason> · retrying` in its feed area, and the next refresh asks again.
- **Where mods do not draw there is no `/agent-top`:** Codex, VS Code chat, `claude -p`, Remote Control and
  `claude --bg` views, Claude Code older than 2.1.287. Use the console in a shell: `agent-top` (live), `agent-top --once`
  (text picture), `agent-top --json` (scripts). If `bin/agent-top` is missing the mod goes quiet instead of failing.


### hub-viz: the live city

[`viz/`](../viz/README.md) draws what agent-top shows as a live night city: a repository is a district, a stage hub a
tower, a worker a flying cab, every journal line a beam between them. It is a small Go server over the hub home with a
web page, and a native macOS screen saver; build it with `viz/build.sh`; nothing in the plugin starts it.

## Native subagent status and waiting

Native Codex subagents have no detached worker PID. Silence in a rollout is not proof that a child died.
Unknown observations expire from default discovery and handoff blocking after one hour without owned
birth/activity evidence; show-all keeps them unknown and marks them expired, without a success or death event.
Confirmed live process evidence still blocks handoff. When native clocks are missing, file freshness supplies
the expiry fallback only, not displayed activity; touching a file cannot renew an owned native activity clock.
A deliberately interrupted turn is stopped, not a successful result or a runtime failure. A resumed turn
must replace the previous turn's terminal state. Use current native host status when assessing an ambiguous
child; model and context metadata that are unavailable remain unavailable.

`jwait --hub-events` observes the stage journal, not native Codex completion notifications. Use the native
wait/completion path for in-session children, then journal their consumed result once. Keep a journal waiter
asynchronous when native and detached work run together. Desktop idle wake and model-assisted heartbeats
remain separate owner opt-ins; changing the waiter does not enable either.

## Watchdog: a hub that sleeps is woken

`watchdog` is a job that looks at every stage of the hub home every 5 minutes and acts when something waits and nobody
is looking. One run (a *tick*) reads, acts and exits: no daemon, no model call. It is off until `watchdog install`
(launchd on macOS, cron elsewhere; [setup](../skills/setup/SKILL.md) question 9 offers it). It also replaces the Claude
Desktop night nudge: open night-queue items inside `AGENT_HUB_NIGHT` count as waiting work, for every engine and host that
can be woken.

| Rule | Looks at | Does |
|---|---|---|
| R1 | An agent whose process is gone without a result. | The existing line `EXIT <role>: killed (no result)`, written once. |
| R2 | An open owner question past its due time that has a default. | One journal line `[watchdog] @hub OVERDUE Q-… (due …) default: …` per question and due date; a new due date re-arms it. |
| R3 | The hub is silent (not busy, no activity for 15 min), lines addressed to it have waited 15 min (or a night-queue item has, inside `AGENT_HUB_NIGHT`), and no `jwait` of its own runs; a prompt line (below) wakes a hub known to be idle at the next tick. | Wakes the hub. |
| R3 stall | Nothing waits for the hub and none of its stage runs: no agent, no `await`, no live `jwait` or alarm (`jwait --until/--for` without a source) of the hub's session on any stage, no grilling with the owner in progress, no open owner question that blocks something, no `watchdog quiet`, no dead turn; the hub has been silent over 2 h, outside `AGENT_HUB_NIGHT` (23:00–08:00 by default). | Wakes the hub once per stall episode: `nothing runs in <stage>: continue the plan, or watchdog quiet --reason …, or roles retire hub`; a hub that cannot be woken: one notification `nothing runs, hub silent N min` (at most every 4 h); a Codex hub is woken or notified by its transport like any hub (a confirmed idle `codex-app` hub with `codex-queue` is woken once). The episode ends when work of the stage ran after the wake (an agent or an `await` started or ended; an answer of the hub alone, or the rewritten metadata of the hub's own headless run, does not end it) or the stage is made quiet. |
| R4 | A hub's final API-error turn or a headless executor's recorded usage-limit exit. | Recovery can resume the same session even with no waiting lines. See [Quota recovery](#quota-recovery) for the reset, registration and dispatch checks. Account blocks notify the owner. |
| R5 | The machine, only when `AGENT_HUB_SPAWN_HOLD_LOAD` is set: the 1-minute load average per core above it. | Writes `<state dir>/spawn-hold.json`; see the load hold below. |
| R6 | Each engine's plan week ([limit pace](reference.md#limit-pace)), for a stage with a hub that is not quiet. | One journal line `[pace] @hub LIMIT …` per forecast crossing, stage, window and level; the owner is notified once per window projected to run out. Forecast context only: each launch compares fresh remaining weekly quota. |
| R7 | The machine: the `claude --bg` session of a hub that is retired in this home (`roles retire hub`, or replaced by a successor) and live nowhere on the machine, quiet for `AGENT_HUB_WATCHDOG_WAKE_AFTER` (at least 15 min) and idle. | `claude stop <id>`; a busy or working one is reported once a day in the watchdog's log; see the reaping of retired hubs below. Also a dormant hub idle 2 h (below). |

"Addressed to the hub" is what the hub's own digest `jwait` would deliver (its tags, its status words, not its own lines),
that no `jwait` of the hub has consumed (`.jwait-state/<caller>.json`, under its tag or its session id), stamped after
the hub took over. "No `jwait` of its own" is the file `.jwait-state/<stage>/<caller>.armed.json`, which `jwait --journal` writes
while it waits; a file whose process is gone is ignored and deleted. When a live waiter exists but lines still wait, the
watchdog does not wake: it writes one journal line (no status word, no `@`) saying that the waiter does not match them;
only lines at least 3 minutes old count, as a younger one may still sit in the waiter's settle, not yet saved as seen.
A held line (another stage's hub, see `jwait`'s `HELD`) is not a mismatch: a live waiter delivers it within 30 minutes by
design. The pacer's `[pace]` lines never wake a hub (R3 leaves them out): they are context for the next launch.
A prompt line does not wait: one that carries a status word of the digest (`hubcore.STATUS_WORDS` with
`AGENT_HUB_JWAIT_MATCH`), a word that wakes even a held line (`FAILED`, `TIMEOUT`, `CONFLICT`, `URGENT`), a verdict of
`await` (signed `<tag>-await`, so `PASSED` or any `--ok` word) or a line of the owner (`[owner]`). It wakes a hub that is
known to be idle (a listed idle or a stopped background session, a headless hub whose run has ended) at the next tick,
whatever its silence; a busy hub, or one whose state is unknown, still waits for the silence. A wake quotes the lines it
carries (status words lower-cased, no `@`: `agent send` records the text in the journal) and wakes for each line once:
when the hub shows activity after the wake, its lines count as delivered and never wake it again, also when it handled
them without its digest `jwait` (which leaves them unseen; a line is told by its day and jwait's key). The record
`agent send` journals for a wake (`[cli] @<hub> … [agent-hub watchdog] …`) never counts as waiting. A wake that shows
no activity is retried with its backoff.
Activity of a Claude hub is its transcript's last write, but no later than 15 minutes after its newest entry when only
bookkeeping follows (the same reading as R7, below): the CLI touches an idle background session's transcript, and until
1.0.27 that touch kept a hub "not silent" (a line of 05:55 woke a hub at 06:44).
The watchdog's record lines (a wake, a failed wake, the mismatch above) carry no status word and no `@`, so they never count as waiting; the R2 line is addressed to the hub on purpose and does. Times are `AGENT_HUB_WATCHDOG_WAKE_AFTER` (15m).

### Which host is woken how

| Hub host | What the watchdog does |
|---|---|
| Headless hub (an agent of `agent spawn`) | `agent send --stage S <role> "<text>"` (resumes the same session). |
| `claude --bg` hub, idle | `claude stop <id>`, wait until the stopped session's process has exited, then `claude --bg --resume <full id> "<text>"`: the same session id, with no other flag. |
| `claude --bg` hub that is no longer listed | The same resume, when the hub was started in the background (`host: bg` in its `roles.json` record, else the pending record of `hub succeed` that started it) and the daemon still holds the session's saved options. |
| `claude --bg` hub that is busy | Nothing: it is not silent. |
| Desktop, terminal, a Claude session not started in the background, a Claude hub whose busy state cannot be read | A notification only. |
| Codex app hub with recorded `host: codex-app`, confirmed idle and rollout activity evidence | `codex queue --thread <registered UUID> --message "<text>"`: starts a turn in the same thread, after another idle check. |
| Codex terminal, unconfirmed/legacy host, unavailable CLI runtime or `notLoaded`/`systemError` state | The standalone tick notifies only. `notLoaded` belongs to one server and does not exclude another writer. An active thread is left alone. |
| Confirmed Codex app hub with a separately installed app-native heartbeat | The native consumer checks idle/actionable work in the actual app, claims the current UUID/fingerprint, sends through the supported native tool and records its receipt. CLI runtime absence is not native idle evidence. |

`hub start` and `hub takeover` record `host: codex-app` only when the registered UUID is the current
`CODEX_THREAD_ID`, both app markers (`CODEX_INTERNAL_ORIGINATOR_OVERRIDE=Codex Desktop` and
`CODEX_APP_TOOLS_PIPE_PATH`) are present, and the session is not a detached `AGENT_ROLE` worker. A rollout's
`source` never establishes the current host. Retaking the same thread from an unconfirmed host clears that provenance.
Existing app hubs must run `hub takeover --session self` from the app once to record it. Reading runtime status uses
the supported `codex app-server proxy` and read-only `thread/read`; it does not start a daemon or load a thread.
Missing CLI/queue support, failed queue or timeout has no resume fallback. The queue boundary was checked on CLI 0.160.0.
The CLI's shared daemon must reach the actual app runtime: Desktop attribution alone does not establish that
transport. Desktop may use a separate app-server; if the shared-daemon proxy is unavailable or does not know the
thread, this path stays notify-only. Fake transport controls do not prove live Desktop wake.

Codex R4 accepts a persisted `task_complete.error` with `server_overloaded` or a quota failure, matched to a
`task_started` in the same thread by turn ID and start time. A later user message, turn or interruption
supersedes the failure. Immediately before queueing, the watchdog rechecks idle status and the latest
failure. Partial rollout tails and runtime error notifications cannot authorize an R4 retry.

The wake text names the number of lines and the time they have waited since, tells the hub to run its digest `jwait` with
`--since` that time, handle what it shows and follow its NEXT WAIT, and names `watchdog quiet`. After a stop and resume it adds
that the background commands of the hub's last turn were stopped. It carries no line text. It starts with
`[agent-hub watchdog]` (the name before the rename, still written for one release because a hub on an older plugin copy
knows only that form; `[delamain watchdog]` is read the same), which the context-budget hook (both engines) recognises
as Delamain's own prompt: it does not reset the autopilot's auto-handoff chain the way a prompt typed by the owner does.

### Quota recovery

The stage journal shows the limit pause once with the earliest recovery time or an unknown reset. The
watchdog waits until five minutes after the latest known reset of the exhausted windows. With an unknown
reset, R3, R4 and native recovery stay paused. Turning off `AGENT_HUB_WATCHDOG_API_ERROR` disables the
automatic recovery while preserving the quota hold.

For Codex App, an exhausted window's timestamp from the failed turn takes precedence over textual clock
times. A bare clock without timezone in App error text is insufficient. Standalone App queueing and the
app-native claim share a recovery receipt for the failed turn. A quota refusal from an attempted wake
keeps the previous journal lines eligible for delivery after the new reset.

For headless Claude, Codex and agy, the exit wrapper records the limit on the latest run. A new
watchdog installation does not replay historical executor log entries. `agent send` and the exit
wrapper's unread-inbox replay honor the quota hold. When the CLI omitted the deadline, an operator
who has verified the provider's reset can pass `agent send --quota-reset-at ISO <role> "<message>"`
with a timezone-qualified timestamp. The same five-minute delay applies. The automated send rechecks the registered session
and run, task closure, stage pause and pending takeover at dispatch. For agy it also checks both Gemini
usage buckets when available, including a reported zero with no reset. Newer Claude or Codex limit
records in the same Delamain home hold an older recovery for that engine.

Recovery dispatches at most once for the observed failure. An uncertain dispatch stays fenced. The
automatic recovery window ends one hour after the earliest eligible wake, so an old limit does not
revive abandoned work. The stage journal reports an expired recovery once and leaves the session available
for manual continuation. Claude Desktop and terminal hubs get a quota-specific notification when the
reset is known. A handoff, retired role, explicit task closure or stage pause prevents an automated
executor resume. For a registered background Claude hub, use `watchdog quiet` or retire its role to
record an intentional stop. A raw `claude stop` can leave the same saved job as an unplanned exit.


### Codex app-native bridge

When Desktop's runtime is separate from the CLI daemon, an existing app-native heartbeat can consume
`watchdog native-plan --json`. This read-only command returns a pure list of `{stage, session, fingerprint, reason,
waiting_since, count, message}` for explicit `codex-app` registrations with real aged unconsumed work or narrow R4.
It honours quiet, pending takeover and live waiter gates, and never asserts idle or returns journal payload text.
The heartbeat must use native `read_thread`, establish current idle and genuinely unfinished business work, then
claim before calling native `send_message_to_thread` on exactly that UUID.

`native-claim --stage S --session UUID --fingerprint F` rechecks eligibility and reserves a receipt. `native-ack`
adds `--attempt TOKEN --outcome sent|failed|unknown|completed-skip` and rechecks identity/quiet/pending before writing
an outcome. Native backoff is separate from standalone notification cooldown; actual standalone delivery attempts
still suppress overlapping dispatch. Claims are serialized and protected across stages sharing a UUID. Unacknowledged
or unknown delivery holds the UUID until verified new own-turn activity, even across new work or re-registration;
expired backoff and file touches do not release it. `completed-skip` suppresses only stale completed
work, without closing a whole stage; a new work fingerprint re-arms.

The [heartbeat prompt](../templates/codex-watchdog-heartbeat.md) defines the native read/check/send/ack procedure,
including timestamp ordering, stale completed work, races and unknown outcomes. The current app coordinator updates
the **same existing automation** with supported `automation_update` after installation. This consumer may be
model-assisted and spend model limits; the CLI planner/attempt protocol makes no model or native API call. Its native
read/check/send interval is bounded, not an atomic transaction across the app API and local files. Live Desktop wake
requires that consumer to be installed and validated; fixture protocol controls alone do not prove it.

### Safety

- **Never a successor.** The watchdog runs `agent send`, same-thread `codex queue`, `claude stop` and `claude --bg --resume` of the hub's own
  session id. It never runs `hub succeed`, `agent spawn` or a `claude --bg` without `--resume`. Right before a resume it
  reads `claude agents --json` again; if the hub is listed busy it does not wake it, and if the CLI starts a copy of the
  session anyway, it stops the copy, counts the wake as failed and notifies; it does not resume a second time in the
  same tick, the next tick (after the backoff) does.
- **What it may stop.** Besides the stop before a resume, only the background session of a hub that is retired in its
  stage and live nowhere (R7, below), after it has been quiet for the wake-after time. Never `claude rm`, never a
  session that is a live role, a pending successor or named by a running takeover in any stage of any known home.
- **Do-not-wake marker.** `watchdog quiet --stage S --reason "…" [--for 8h | --until HH:MM|ISO]` writes
  `<stage>/do-not-wake.json` (who, when, until, reason); `watchdog quiet --stage S --clear` removes it; `watchdog quiet`
  alone lists every stage's marker. A marked stage gets no R3/R4 wake and no notification; R1 and R2 still write. An
  expired marker is removed by the next tick. The `hub takeover` digest shows an active marker.
- **One wake per episode.** An episode starts when the hub needs waking and ends when it shows activity after the last
  action, or nothing waits any more. The first wake is at once; later attempts wait 15, 30, 60, 120, 240 minutes
  (`AGENT_HUB_WATCHDOG_WAKE_AFTER` doubled each time, up to `AGENT_HUB_WATCHDOG_BACKOFF_MAX`, 4h). A wake after which
  the hub shows no activity for 5 minutes counts as failed: a journal line on every attempt, the notification `wake
  failed` on the first one of the episode only. A hub that cannot be woken (Desktop, terminal, unknown) is notified on
  the first attempt, then only when more lines wait and at least 4 h after the last notice; the log keeps every
  attempt. A failed wake has no other fallback and no successor.
- **A pending handoff.** A stage whose `auto-handoff.json` has a pending successor that has not taken over is skipped.
  When that record is older than `AGENT_HUB_SUCCESSOR_TIMEOUT` plus the wake time, the owner is notified once
  (`handoff stuck`) and nothing is started.
- **A replaced hub starts clean:** the state is keyed by the hub's session id.
- **A finished stage retires its hub.** After the finite work and external waits are complete, run
  `roles retire hub --stage S --note "stage complete"` from that stage. The watchdog reads only the active hub
  record and skips a retired one, even if old journal lines remain unconsumed. A `DONE` or `MERGED` line alone does
  not close a multi-item stage; use retirement or a deliberate `watchdog quiet` pause.
- **One tick at a time:** a non-blocking lock on `<state dir>/watchdog/lock`; a second tick prints "another tick is
  running" and exits 0.
- **Dry run.** `watchdog run --dry-run [--stage S] [--json]` evaluates every rule and prints `[plan] …` lines, with
  ids shortened to 8 characters; it writes no journal line, no state, no marker, no `EXIT` and takes no lock, and sends
  no notification.

### Retired hubs are stopped (R7)

A hub that hands over to a successor or retires itself because its stage is finished leaves its `claude --bg` session
running: it stays in `claude agents`, holds memory and may sit on a leftover background command. R7 stops such a session
once per tick, with `claude stop <id>`; it never runs `claude rm`, so the history is kept and `claude attach <id>` or
`claude --bg --resume <id>` still reach it. The owner's requirement is absolute: a session that may be working or may be
needed is never stopped; a reapable one that is missed costs only memory. So R7 stops a session only when it can show that
nothing needs it, and anything unreadable, truncated or unknown leaves the session alone.

A row of `claude agents --json` is stopped only when all of these hold:

1. it is a `background` session with a `pid` (it runs). A Desktop session, a terminal (`interactive`) one, a headless run
   and a row with no kind are never touched; a grill session (`hub grill`) is a background session too, but its role is
   `grill`, never `hub`;
2. its session id (full or first 8 characters) is a `session` or `cli_session_id` of a `role: "hub"` record in the
   `retired` list of a stage of the watchdog's own home, closed stages included (each home's watchdog reaps its own), and
   no record in any known home says `hub close` retired it (`retired_why` "stage closed: …");
3. it is not the session of any live role (any role) in any stage of **any known home** (the resolved home, `~/agent-hub`,
   the legacy home, `$AGENT_HUB_HOME` and the registry of homes), closed stages included: a session retired in one stage or
   home may be live in another. Every registered path is looked at with `stat()` (`hubcore.known_home_paths_strict()`; agent-top
   keeps `known_homes()`): one that does not exist is no home, one that exists but cannot be reached stops R7 for the tick;
4. it is not the `id` (or `bg_id`) of a pending auto-handoff record of any stage of any known home (a successor that has
   not registered yet), and not named by a running `hub takeover` / `hub start` (below);
5. it is **idle**: `status` is `idle` and `state` is `done`, `blocked` (a pending prompt: the hub is retired, its work is
   over) or `working` when the only work below its process is its own leftover `jwait` (the pid of a
   `.jwait-state/<stage>/<caller>.armed.json` that still runs a jwait) beside its MCP and LSP servers (a name with
   `mcp`, `language-server`, `lsp`, `pyright`, `gopls`, `rust-analyzer`, `clangd`, `jdtls`, matched on the process
   name, so only a native binary or a server that sets its process title; a node- or Python-hosted server shows as
   `node`/`Python` and, like any other direct child, keeps a `working` session protected), or `working` when there is positive evidence that its turn is over: no work below it, no direct child but MCP and
   LSP servers, quiet for 2 hours, and every transcript of it ends with a finished turn (its newest entry is `system`
   `turn_duration` or `stop_hook_summary`, followed only by bookkeeping lines, below). The CLI leaves `working` on a
   session whose last turn ended on "waiting for the successor"; until 1.0.25 such a hub was reported every day and never
   stopped. A dormant hub (below) gets no such allowance: its last look wants `idle`/`done` and no journal waiter of
   any stage below it. The CLI writes entries out of order (an `api-request` stamped after the `user` entry below it, a
   queued message stamped when it was queued): the newest time is the greatest, and the turn counts as finished only
   when its end entry is the last one and none is dated later (until 1.0.27 any such pair made the transcript say
   nothing, so a retired hub stayed "idle/working" for days). `busy`, `waiting`, a missing value or any other one protects it, and so does
   **a live shell among the direct children of its process** that holds anything but MCP servers (a command naming `mcp`,
   such as `npm exec @upstash/context7-mcp`, and what runs below it) and the own waiter:
   Claude Code starts every Bash call and background task as a shell (`/bin/zsh -c …`, the user's shell or
   `CLAUDE_CODE_SHELL`). A direct child that is no shell, such as an MCP or LSP server the session keeps for its whole
   life (`npm exec …`, `node …`, `uvx …`) or the host's `caffeinate`, does not protect the session, nor does anything
   below it (in 1.0.17 and earlier every descendant counted, and a retired hub with an
   MCP server was never stopped). A process table that cannot be read completely (`ps` fails, or any row of its answer
   cannot be parsed) or does not list the session's pid is unknown and protects it as well. Such a session is not stopped: once a day, while it is quiet, one line in the job output and
   `log.md` (not the stage journal, which every successor's digest reads) says `retired hub <id8> (<stage>) is <status/state> for <age>; stop it by hand: claude stop <id8>`
   (no notification);
6. it has been quiet for `AGENT_HUB_WATCHDOG_WAKE_AFTER`, but at least 15 minutes (a foreground tool call of a live session
   ends within the 10-minute Bash cap). Activity is the newest of: the last write of its transcript (every project
   directory holding a file of that name), but no later than 15 minutes after the newest `timestamp` among its last
   256 KB when only bookkeeping lines with no timestamp follow it (`cost-state`, `last-prompt`, `bridge-session`,
   `custom-title`, `agent-name`, `atis-latch`, `mode`, `permission-mode`, `worktree-state`, `relocated`: the CLI keeps
   appending them to an idle background session's transcript, which kept such a hub "quiet 20 min" for days); anything
   else after it (an `api-request-blob`, a line that does not parse, an unknown type) leaves the write time, the writes of every file and directory under its own directory
   `projects/*/<session>/` (`subagents/` first; a directory's own time does not move when a file inside it is appended to,
   so every file is looked at) and the **actual start of the process** the row names, read with `ps` (a session resumed a
   minute ago and left idle is not quiet; the optional `startedAt` of the row is not used). Unknown activity leaves the session
   alone: no transcript found (it may be kept under another `CLAUDE_CONFIG_DIR`), a directory that cannot be read, a scan
   cut short (more than 50000 entries), a process that is not in `ps`. A time in the future counts as activity;
7. `AGENT_HUB_WATCHDOG_REAP` is on (the default; `off` disables R7). The own home's `config.json` is read strictly and
   afresh before the tick and before each stop; a file that cannot be read, or whose JSON is not an object (`null`, a
   list, a number), stops R7 for the tick, **also when the environment says on**; only a missing file means "nothing
   there". The environment wins when set and not empty. A value that is not understood (not `1/true/yes/on` or
   `0/false/no/off`; a list, an object), in the environment or the file, means off. The setting is per home: a session that is also a retired hub in a home where it is `off` is left alone.

Everything is read afresh for each row and once more right before the stop, which is addressed by the 8-character id: a
new `claude agents --json` must list exactly one row with that id, still `background` with the same full session id and the
same process, idle and done with no shell child in a fresh process table, no newer write, and no protected id may
share its first 8 characters. The order of that last look is: the registries and the activity scan first, then the new
listing (up to 30 s slow), the new process table, the activity once more, the registries once more (a role set, a successor
or a takeover started while the listing was made protects the session), and **last of all** `AGENT_HUB_WATCHDOG_REAP`
(environment and the strictly read `config.json`). If any known home cannot be listed, a stage's `roles.json` or `auto-handoff.json`, a home's
`config.json` or the registry of homes is unreadable, has the JSON `null` or another unexpected shape (only a missing file
means "nothing there"), or a recent takeover marker is unreadable, R7 stops nothing in that tick and says why in one line
(`machine: not stopping any retired hub's session this tick: …`). The window that remains is what lies behind the read of the
setting: a function return and the spawn of `claude stop` (milliseconds), plus the few tens of milliseconds since the
listing, the process table and the activity look (`claude agents --json` is the slow call and comes first). It takes a session
that turns busy, gets a child, is resumed or is re-registered in exactly that time, and no lock protocol with the writers of
the registries and the sessions is worth that.

**With `hub takeover`.** A takeover stops the previous hub itself when it is not busy (`claude stop`, history kept) and
names it in an ATTENTION line when it is busy, a Desktop or terminal session, or the stop failed. R7 covers what the
takeover leaves: a hub retired without a successor (`roles retire hub`, `hub close` on a busy hub), a busy leftover with a
forgotten `jwait`, a failed stop. The two never fight: the new hub is a live role as soon as `roles set hub` has run, and
until then `hub takeover` and `hub start` keep a marker `<stage>/.takeover-<pid>.json` (the command's pid, the session that
runs it and the one it registers) which R7 reads in every home; a marker whose process is gone or that is older than 6
hours is a left-over of a killed command and says nothing. Should both stop an idle old hub at the same moment,
the history stays and the next tick finds nothing listed.

`watchdog run --dry-run` prints `[plan] <stage>: would stop the background session of retired hub-N (<id8>), quiet M min`
and stops nothing. A real stop writes one line to the job output, `log.md` and the stage journal; a failed stop is
reported with the exit code and the next tick tries again. Nothing is sent to a notification channel: R7 stays on the
machine. If `claude agents --json` fails, R7 does nothing. In a stage closed with `hub close`, only a hub retired before
the close (replaced by a successor and left running) is a candidate, and its stop goes to the job output and `log.md`, not
the closed stage's journal; a session a close retired itself (`retired_why` "stage closed: …", in any known home) is
protected, whatever older records of it say (a hub that took the shift back, A → B → A; a busy hub of a closed stage stays with the
ATTENTION line of `hub close`). A live role recorded in a closed stage still protects its session.

Not covered, deliberately: a session whose home is in no registry of homes (a project home is registered when a stage is
registered in it; delete `homes.json` and it is invisible until its next `roles set`); a retired hub that is idle and done,
has no shell child and has not written anything for 15 minutes yet is working (a long MCP call under a stale status; an MCP
server started through a shell whose commands do not name `mcp` protects its session instead); and a background task whose command runs `exec`
itself (`exec ./long-job.sh`), which replaces its shell, is not seen as work: if it writes nothing for 15 minutes, its retired
hub is stopped and the task with it: it is stopped, and `claude --bg --resume <id>` brings it back. A busy or shell-holding retired hub is
never stopped by R7: the report line is the whole of it.

### Dormant hubs

When nothing runs in a stage (no agent, no `await`, no open owner question), `jwait`'s NEXT WAIT on a `claude --bg` hub
(watchdog on) says *dormant*: the hub ends its turn with no waiter and costs nothing; R3 wakes it on the next
line addressed to it. A dormant `claude --bg` hub idle for 2 h is stopped through R7's last look (role kept, stage open);
R3 resumes it with `claude --bg --resume`. A Desktop hub cannot be woken from outside: there NEXT WAIT names `watchdog quiet`.

### The load hold (R5)

Off by default. With `AGENT_HUB_SPAWN_HOLD_LOAD` set (load per core, e.g. `1.5`), a tick whose 1-minute load average
divided by the core count is above it writes `<state dir>/spawn-hold.json` (`since`, `load`, `cores`, `until` = now +
two intervals) and refreshes it while the load stays high; it deletes the file once the load is below 80 % of the
threshold, and also when the setting is unset. `agent spawn` reads the file (ignored once `until` has passed or when it
cannot be read): by `AGENT_HUB_SPAWN_HOLD` it warns and goes on (`warn`, the default) or exits 1 (`refuse`), naming the
load, the cores, the threshold and `--ignore-hold`, which passes. Resumes (`agent send`) are never held: they continue
work that already exists. The job must be installed for the hold to be written; `watchdog run --dry-run` shows what a
tick would do.

### Limit-pace context (R6)

R6 reports forecast changes; it does not schedule work. For each launch, follow
[limit pace](reference.md#limit-pace): compare fresh remaining weekly percentages and advise an equivalent model
class and effort for that launch. Forecasts from the first 6 hours of the week are low-confidence display only:
they produce neither a journal alarm nor an owner notification, and consume no crossing state;
five-hour windows are contextual only. Neither supplies a reason to delay work until reset. Engine locks remain in
force: ask whether to allow the other engine for this launch, with running the locked engine as the default.
The spawn refusal uses the verified weekly quota rules in the reference, not the forecast crossing.

### What leaves the machine

A notification carries the stage name, minutes, counts and an event word, for example `delamain: payments — hub silent 47
min, 3 lines waiting`; the other events are `nothing runs`, `last turn failed`, `wake failed`, `account blocked` and `handoff stuck`, and R6's
`delamain: Codex plan week projected to run out before its reset` (the engine's name, no stage). Never line text,
question text, session ids, tags or paths. Channels: the local one (macOS `osascript`, elsewhere `notify-send` when
present; `AGENT_HUB_NOTIFY_LOCAL`, on by default) and a remote one you configure, `AGENT_HUB_NOTIFY_CMD`, a JSON argv
in the hub home's `config.json` in which `{message}` is replaced and which runs without a shell:

```json
{ "AGENT_HUB_NOTIFY_CMD": ["curl", "-fsS", "-d", "{message}", "https://ntfy.sh/<topic>"] }
```

`watchdog notify-test` sends `delamain: test notification` through every channel and exits 1 when none exists or one fails.

### Install, status, uninstall

```bash
watchdog install [--scheduler launchd|cron]     # the job, and AGENT_HUB_WATCHDOG on in the hub home's config.json
watchdog status                                 # job, last tick, each stage's episode, markers, channels
watchdog run --dry-run                          # what a tick would do now
watchdog uninstall [--scheduler launchd|cron]   # removes the job and sets AGENT_HUB_WATCHDOG off
```

The job is `<state dir>/watchdog/run.sh`, which execs the plugin's `bin/watchdog run` with the hub home and the PATH
recorded at install time, and one launchd job `io.agent-hub.watchdog.<8 hex of the hub home's path hash>` (a plist in
`~/Library/LaunchAgents`) or one crontab line marked `# agent-hub-watchdog <hub home>`; several hub homes have one job each.
The shim records the plugin version that was installed, so **run `watchdog install` again after every plugin update**
(`watchdog status` says "install again" when the job points elsewhere). A change of `AGENT_HUB_WATCHDOG_EVERY` needs the
same. Files, all under `<state dir>/watchdog/` (`<hub home>/.state`, or `$AGENT_HUB_STATE_DIR`): `state.json`, `lock`,
`log.md` (one line per action, trimmed at 1 MB), `run.sh`, `job.log`. Settings:
[reference](reference.md#configuration).

### The probe: why the wake argv is what it is

A live probe on claude 2.1.289 (2026-10-07, a scratch `--bg` session) settled how a background session is woken. A
`--bg` session keeps its own saved options (model, effort, permission mode, remote control). `claude --bg --resume <id>
"<text>"` with the session not listed continued the same id and took the text as the prompt. The same command with any
flag (`--model` was tried) started a copy, and so did the same command while the session was listed idle. Hence the
order, stop the idle session, then resume it with no other flag, and the watchdog's check that nothing listed is
running and that no copy appeared.

A second probe (2026-10-07, 2.1.289) found one more window. After `claude stop` a session with Remote Control drops out of
`claude agents --json` about 1.7 s before its process has exited and the daemon has released it; a resume in that window
started a copy (4 of 4), a resume after the stopped row's pid had exited continued the same id (3 of 3). The watchdog
therefore waits for that process to exit (up to 30 s, polling every 0.2 s) before it resumes. The process is identified
by its pid and its start time (a reused pid is another process). If it is still there after the wait, the watchdog keeps
its identity in the hub's state (`state.json`, `hub.stopped`) and does not resume in this tick, nor in any later tick
(also not when the hub is no longer listed) until that process is seen gone. Once released it reads `claude agents --json`
once more: a hub listed again (the owner resumed it meanwhile) cancels the wake. The identity is saved right after
`claude stop` succeeds, before the listing is read again, so a failed or still-showing re-list does not lose it. A listed
idle row without a pid is not stopped at all (a stop's release cannot be told): the wake fails, is journaled, and the owner
is notified.
