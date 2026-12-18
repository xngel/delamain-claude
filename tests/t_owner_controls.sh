#!/bin/bash
# Owner controls: --access levels and the brief's access section, role presets, the cheap tier for mechanical work,
# --max-budget-usd, agent cost and the stage budget lines, notifications (logged, not sent), hub recall, hub doctor,
# and the os.kill guard of bin/procs.py (a no-op on POSIX). Stand-in CLI (fake_claude.py); no model is called.
. "$(dirname "$0")/lib.sh"
new_home; export HUB_STAGE=stage-a HUB_TAG=hub-test CLAUDE_BIN=$T/fake_claude.py FAKE_HOLD=1
R=$AGENT_HUB_HOME; W=$R/w; mkdir -p $W; printf '# Task\n\nDo the thing.\n' > $W/b.md
wait_dead(){ for i in $(seq 1 40); do $B/agent status $1 | grep -q 'ALIVE' || return 0; sleep 0.25; done; }

# 1. access levels
$B/agent spawn --role a-write --cwd $W --model haiku --brief $W/b.md --task-class bounded --access write >/dev/null 2>&1
check $? 0 "spawn --access write"
wait_dead a-write
tail -1 $W/argv.log | grep -q -- '--disallowedTools .*Bash(git push:\*)'; check $? 0 "write: git push is denied"
tail -1 $W/argv.log | grep -q -- '--disallowedTools .*Edit,'; check $? 1 "write: edits are not denied"
tail -1 $W/argv.log | grep -q -- '--permission-mode bypassPermissions'; check $? 0 "write: still no prompts (bypass + deny list)"
grep -q '^## Access: write' $W/prompts.log; check $? 0 "the brief gets an Access section"
grep -q 'BLOCKED a-write: needs owner approval' $W/prompts.log; check $? 0 "approval ask: register and journal BLOCKED"
$B/agent spawn --role a-read --cwd $W --model haiku --brief $W/b.md --task-class bounded --access read --approval auto >/dev/null 2>&1
wait_dead a-read
tail -1 $W/argv.log | grep -q -- '--disallowedTools Edit,Write'; check $? 0 "read: edits denied"
grep -q 'Not done (access)' $W/prompts.log; check $? 0 "approval auto: list it in the report"
$B/agent spawn --role a-full --cwd $W --model haiku --brief $W/b.md --task-class bounded >/dev/null 2>&1
wait_dead a-full
tail -1 $W/argv.log | grep -q -- '--disallowedTools'; check $? 1 "default access full: no deny list (historical behaviour)"
$B/agent spawn --role x --cwd $W --model haiku --brief $W/b.md --access read --permission-mode acceptEdits >/dev/null 2>&1
check $? 2 "usage: --access below full with --permission-mode"
AGENT_HUB_ACCESS=bogus $B/agent spawn --role x --cwd $W --model haiku --brief $W/b.md >/dev/null 2>&1
check $? 2 "usage: a bad AGENT_HUB_ACCESS"

# 2. presets and the cheap tier
$B/agent presets | grep -q '^tester '; check $? 0 "agent presets lists tester"
mkdir -p $R/roles; printf -- '---\ndescription: our own\naccess: read\n---\n## Role: auditor\n\nAudit it.\n' > $R/roles/auditor.md
$B/agent presets | grep -q '^auditor .*our own'; check $? 0 "a hub-home preset is listed"
$B/agent spawn --role p1 --cwd $W --model haiku --brief $W/b.md --preset auditor >/dev/null 2>&1; check $? 0 "spawn --preset auditor"
wait_dead p1
grep -q '^## Role: auditor' $W/prompts.log; check $? 0 "the role text goes into the prompt"
tail -1 $W/argv.log | grep -q -- '--disallowedTools Edit'; check $? 0 "the preset's access applies when none is given"
$B/agent spawn --role x --cwd $W --model haiku --brief $W/b.md --preset nope >/dev/null 2>&1; check $? 2 "usage: unknown preset"
$B/agent spawn --role m1 --cwd $W --brief $W/b.md --task-class mechanical > $R/m1.out 2>&1; check $? 0 "mechanical without --model"
wait_dead m1
tail -1 $W/argv.log | grep -q -- '--model haiku --effort low'; check $? 0 "…runs on the cheap tier (haiku/low)"
$B/agent spawn --role x --cwd $W --brief $W/b.md --task-class judgement >/dev/null 2>&1; check $? 2 "judgement still needs --model"

# 3. cost and budget
export AGENT_HUB_STAGE_BUDGET_USD=1
FAKE_CLAUDE_RESULT_EXTRA='{"total_cost_usd": 0.9}' $B/agent spawn --role c1 --cwd $W --model haiku --brief $W/b.md \
  --task-class bounded --max-budget-usd 2 >/dev/null 2>&1
wait_dead c1; sleep 0.5
tail -1 $W/argv.log | grep -q -- '--max-budget-usd 2 '; check $? 0 "--max-budget-usd reaches the CLI"
grep -q '@hub BUDGET-80 stage stage-a' $(journal); check $? 0 "80 % of the stage budget is journaled"
FAKE_CLAUDE_RESULT_EXTRA='{"total_cost_usd": 0.3}' $B/agent spawn --role c2 --cwd $W --model haiku --brief $W/b.md \
  --task-class bounded >/dev/null 2>&1
wait_dead c2; sleep 0.5
grep -q '@hub BUDGET stage stage-a: agents have spent \$1.20' $(journal); check $? 0 "the budget line at 100 %"
check "$(grep -c '@hub BUDGET stage' $(journal))" 1 "…once"
$B/agent cost | grep -q 'stage stage-a: \$1.20'; check $? 0 "agent cost: the stage total"
unset AGENT_HUB_STAGE_BUDGET_USD

# 4. notifications (logged instead of sent)
export AGENT_HUB_NOTIFY_LOG=$R/notify.log
$B/ask add --stage stage-a --blocks "release" "May we merge?" >/dev/null
$B/jlog --stage stage-a --tag w "BLOCKED w: needs owner approval — push" >/dev/null
$B/jlog --stage stage-a --tag w "BLOCKED w: needs owner approval — push" >/dev/null
$B/jlog --stage stage-a --tag w "DONE w" >/dev/null
for i in $(seq 1 20); do [ "$(wc -l < $R/notify.log 2>/dev/null)" -ge 2 ] && break; sleep 0.25; done
grep -q 'owner question Q-' $R/notify.log; check $? 0 "an owner question notifies"
check "$(grep -c 'BLOCKED w' $R/notify.log)" 1 "BLOCKED notifies once (deduplicated)"
grep -q 'DONE w' $R/notify.log; check $? 1 "DONE does not notify"
unset AGENT_HUB_NOTIFY_LOG
AGENT_HUB_NOTIFY=telegram python3 $B/notify.py test > $R/tg.out 2>&1; check $? 1 "telegram without a token fails the test"
grep -q 'are not both set' $R/tg.out; check $? 0 "…saying what is missing"

# 5. recall
mkdir -p $R/stage-b/coordinator/work
printf '# Handoff\n\n## Decisions\n- CSV export goes through the reports API (owner)\n\n## Risks\n- nothing\n' > $R/stage-b/coordinator/work/HANDOFF-1.md
$B/hub recall csv export > $R/rc.out; check $? 0 "hub recall exit 0"
grep -q 'stage-b .*handoff .*HANDOFF-1.md:3' $R/rc.out; check $? 0 "recall finds the handoff section with file:line"
$B/hub recall --stage stage-a csv export | grep -q 'nothing found'; check $? 0 "--stage narrows the search"
printf '\n- Решение: экспорт в Excel откладываем\n' >> $R/stage-b/coordinator/work/HANDOFF-1.md
$B/hub recall экспорт excel | grep -q 'HANDOFF-1.md'; check $? 0 "recall reindexes a changed file (and reads Cyrillic)"

# 6. doctor
$B/hub doctor > $R/doc.out; rc=$?
grep -q '^OK   python' $R/doc.out && grep -q '^OK   recall' $R/doc.out; check $? 0 "hub doctor prints its checks"
check $rc 0 "hub doctor exit 0 on a sound setup"
AGENT_HUB_NOTIFY=pager $B/hub doctor > $R/doc2.out; check $? 1 "doctor fails an unknown notification channel"

# 7. the PowerShell tool (native Windows) meets the same shell guards; its rules ride along with the Bash ones
ps_hook(){ printf '{"hook_event_name":"PreToolUse","tool_name":"PowerShell","tool_input":{"command":%s},"cwd":"%s","session_id":"t"}' \
  "$(python3 -c 'import json,sys;print(json.dumps(sys.argv[1]))' "$2")" "$W" | python3 $T/../hooks/$1 | grep -q '"deny"'; }
ps_hook kill_guard.py 'Stop-Process -Name claude'; check $? 0 "kill guard: PowerShell Stop-Process -Name"
ps_hook kill_guard.py 'Get-Process node | Stop-Process'; check $? 0 "kill guard: Get-Process | Stop-Process"
ps_hook kill_guard.py 'Stop-Process -Id 42'; check $? 1 "kill guard: a pid passes"
ps_hook polling_guard.py 'do { Start-Sleep 30 } until (Test-Path done)'; check $? 0 "polling guard: PowerShell wait loop"
ps_hook polling_guard.py 'Start-Sleep -Milliseconds 500'; check $? 1 "polling guard: a short sleep passes"
ps_hook polling_guard.py 'gh pr checks 7'; check $? 0 "polling guard: CI status read from PowerShell"
grep -q '"matcher": "Bash|PowerShell"' $T/../hooks/hooks.json; check $? 0 "hooks.json: shell guards on PowerShell too"
$B/agent spawn --role a-ps --cwd $W --model haiku --brief $W/b.md --task-class bounded --access write >/dev/null 2>&1
wait_dead a-ps
tail -1 $W/argv.log | grep -q 'PowerShell(git push \*)'; check $? 0 "access write: PowerShell(git push *) denied too"

# 8. the guard of bin/procs.py changes nothing on POSIX
python3 - "$B" <<'PY'
import os, sys
sys.path.insert(0, sys.argv[1])
real = os.kill
import procs
sys.exit(0 if os.kill is real else 1)
PY
check $? 0 "POSIX: os.kill is untouched"
exit $fail
