// The Desktop views of the agents beside agent-top's pane (hooks/agent-top.tsx calls `registerChat` and hands it its data):
//
//   chat pane     one per agent, id `delamain-chat-N`: its whole conversation from `agent chat ROLE --json`, run by run
//                 (the brief or the message that started it, the agent's text, each tool call folded to one line that a
//                 press unfolds into its input and output, permission refusals, the end of each run), then a message field
//                 (into the inbox of a live agent, a resume of a finished one) and a two-press stop. Polled every 2 s while
//                 the agent works, every 10 s after; it follows the end of the conversation.
//   band          a row above the prompt while agents work: each live agent with what it is doing now, a press opens its
//                 chat; `⤢` opens the control center. Hidden with `hide` until an agent starts again.
//   control center the pane opened over the whole window (`/agent-top --full`, the band's `⤢`): every agent as a card on
//                 the left (state, task, what it does now, context and cost), the chat of the one picked on the right.
import type { EngineInterface, Register, Timer } from 'claude-code'

import type { Agent, Snapshot } from './agent-top-model'
import { agentKey, badgeOf, clip, ctxPercent, fmtAge, fmtCost, levelColor, modelLabel, nowText, oneLine, taskText } from './agent-top-model'

type Api = EngineInterface
type On = Parameters<Register>[0]

export type ChatItem =
  | { kind: 'prompt'; run: number; at: string | null; text: string; source: string }
  | { kind: 'text'; text: string }
  | { kind: 'tool'; id: string; tool: string; input: string; output: string | null; is_error: boolean | null }
  | { kind: 'denied'; tool: string | null; text: string }
  | { kind: 'end'; run: number; ok: boolean; text: string; same_as_text?: boolean; cost_usd: number | null; turns: number | null }
export type ChatData = { agent: string; stage: string; alive: boolean; items: ChatItem[]; truncated: number }

export type ChatDeps = {
  /** The freshest snapshot agent-top holds (every stage), or null before the first; agent-top polls it on its own clock. */
  snapshot: () => Snapshot | null
}

type Note = { text: string; isError: boolean }
type Chat = {
  id: string
  agent: Agent
  data: ChatData | null
  error: string | null
  unfolded: Set<string>
  busy: 'send' | 'stop' | null
  note: Note | null
  stopArmed: boolean
  stopTimer: Timer | null
  ticks: number
  fetching: boolean
}

const CHAT_PREFIX = 'delamain-chat-'
export const CENTER = 'delamain-center'
const TICK_MS = 2000
const IDLE_EVERY = 5 // ticks between polls of a finished agent's chat
const STOP_ARM_MS = 10_000
const LIMIT = 200

const chats = new Map<string, Chat>() // agentKey -> its chat (open or kept for the center)
let nextId = 1
let timer: Timer | null = null
let centerOpen = false
let centerPick: string | null = null
let bandHidden: string | null = null // the live set the person hid the band for
let deps: ChatDeps | null = null

const stageArg = (a: Agent): string => a.stage_name ?? a.stage
const CALL_TIMEOUT_MS = 20_000
let isWindows: boolean | null = null

/** `bin/agent ARGS` in the agent's hub home (`python bin/agent` on Windows): its whole stdout, or its first error line. */
async function runAgent($: Api, args: string[], home: string | null): Promise<{ ok: true; stdout: string } | { ok: false; error: string }> {
  if (isWindows === null) {
    try {
      isWindows = (await $.session.info()).platform === 'windows'
    } catch {
      isWindows = false
    }
  }
  const bin = `${$.plugin.root}/bin/agent`
  try {
    const env = { PYTHONDONTWRITEBYTECODE: '1', ...(home ? { AGENT_HUB_HOME: home } : {}) }
    const r = await $.process.run(isWindows ? ['python', bin, ...args] : [bin, ...args], { timeoutMs: CALL_TIMEOUT_MS, env })
    if (r.exitCode === 0) return { ok: true, stdout: r.stdout }
    const line = (r.stderr || r.stdout).split('\n').find(l => l.trim() !== '') ?? `agent exited with ${r.exitCode}`
    return { ok: false, error: clip(oneLine(line), 300) }
  } catch (err) {
    return { ok: false, error: `agent: ${clip(oneLine(err instanceof Error ? err.message : String(err)), 100)}` }
  }
}

function freshAgent(key: string, fallback: Agent): Agent {
  return deps?.snapshot()?.agents.find(a => agentKey(a) === key) ?? fallback
}

function chatOf(a: Agent): Chat {
  const key = agentKey(a)
  let c = chats.get(key)
  if (!c) {
    c = { id: `${CHAT_PREFIX}${nextId++}`, agent: a, data: null, error: null, unfolded: new Set(), busy: null, note: null, stopArmed: false, stopTimer: null, ticks: 0, fetching: false }
    chats.set(key, c)
  }
  return c
}

export function parseChat(stdout: string): ChatData | null {
  try {
    const d = JSON.parse(stdout) as ChatData
    return d && Array.isArray(d.items) ? d : null
  } catch {
    return null
  }
}

async function fetchChat($: Api, c: Chat): Promise<void> {
  if (!deps || c.fetching) return
  c.fetching = true
  const a = (c.agent = freshAgent(agentKey(c.agent), c.agent))
  try {
    const r = await runAgent($, ['chat', a.dir_name || a.role, '--stage', stageArg(a), '--json', '--limit', String(LIMIT)], a.home ?? null)
    if (!r.ok) {
      c.error = r.error
    } else {
      const d = parseChat(r.stdout)
      const grew = d !== null && (c.data === null || d.items.length !== c.data.items.length)
      c.data = d ?? c.data
      c.error = d ? null : 'agent chat gave no JSON'
      if (grew) void $.ui.scroll({ in: c.id, to: 'end' }).catch(() => undefined)
    }
  } finally {
    c.fetching = false
  }
  $.ui.invalidate('ui.render')
}

function isShown(c: Chat): boolean {
  return openIds.has(c.id) || (centerOpen && centerPick === agentKey(c.agent))
}
const openIds = new Set<string>()

function ensureTimer($: Api): void {
  if (timer !== null) return
  timer = $.clock.every(TICK_MS, () => {
    let any = false
    for (const c of chats.values()) {
      if (!isShown(c)) continue
      any = true
      c.ticks++
      const live = freshAgent(agentKey(c.agent), c.agent).alive || c.data?.alive
      if (live || c.ticks % IDLE_EVERY === 0) void fetchChat($, c)
    }
    if (!any && !centerOpen) {
      timer?.cancel()
      timer = null
    }
  })
}

/** Opens (or brings back) the chat pane of `a`. */
export async function openChat($: Api, a: Agent): Promise<string> {
  const c = chatOf(a)
  c.agent = freshAgent(agentKey(a), a)
  const opened = await $.ui.open({ id: c.id, title: `${a.role} · chat`, focus: true, closeOnEscape: true, rows: 30, columns: 72 })
  if (!opened.isPlaced) return `no surface placed the chat of ${a.role}`
  openIds.add(c.id)
  ensureTimer($)
  await fetchChat($, c)
  void $.ui.scroll({ in: c.id, to: 'end' }).catch(() => undefined)
  return `chat of ${a.role} opened`
}

/** The control center is on screen: agent-top then polls the stages it was opened on, as for its own pane. */
export const isCenterOpen = (): boolean => centerOpen

export async function openCenter($: Api, pick: Agent | null): Promise<string> {
  if (pick) centerPick = agentKey(pick)
  const opened = await $.ui.open({ id: CENTER, title: 'Delamain', placement: 'full', focus: true, closeOnEscape: true })
  if (!opened.isPlaced) return 'no surface placed the control center'
  centerOpen = true
  ensureTimer($)
  $.ui.invalidate('ui.render')
  const s = deps?.snapshot()
  const first = centerPick ? s?.agents.find(a => agentKey(a) === centerPick) : s?.agents[0]
  if (first) {
    centerPick = agentKey(first)
    await fetchChat($, chatOf(first))
  }
  return 'control center opened'
}

async function act($: Api, c: Chat, kind: 'send' | 'stop', args: string[]): Promise<void> {
  if (!deps || c.busy) return
  c.busy = kind
  c.note = null
  $.ui.invalidate('ui.render')
  const r = await runAgent($, args, c.agent.home ?? null)
  const first = r.ok ? r.stdout.split('\n').find(l => l.trim()) ?? 'done' : r.error
  c.busy = null
  c.note = { text: clip(oneLine(first), 300), isError: !r.ok }
  await fetchChat($, c)
}

function send($: Api, c: Chat, text: string): void {
  const a = c.agent
  void act($, c, 'send', ['send', '--stage', stageArg(a), '--', a.role, text])
}

function pressStop($: Api, c: Chat): void {
  if (!c.stopArmed) {
    c.stopArmed = true
    c.stopTimer?.cancel()
    c.stopTimer = $.clock.after(STOP_ARM_MS, () => {
      c.stopArmed = false
      c.stopTimer = null
      $.ui.invalidate('ui.render')
    })
    $.ui.invalidate('ui.render')
    return
  }
  c.stopArmed = false
  c.stopTimer?.cancel()
  c.stopTimer = null
  void act($, c, 'stop', ['stop', '--stage', stageArg(c.agent), c.agent.role])
}

// ---------------------------------------------------------------- drawing

type Els = Record<string, (props: Record<string, unknown>) => unknown>

/** One element from the surface's table, children in `props.children` (empty ones dropped), as JSX would hand them. */
function el(els: Els, name: string, props: Record<string, unknown>, ...children: unknown[]): unknown {
  const kids = children.filter(c => c !== null && c !== undefined && c !== false)
  const make = els[name]
  if (!make) return null // a surface without that element (Markdown, Code, Progress are checked before)
  return make(kids.length ? { ...props, children: kids } : props)
}

const T = (els: Els, text: string, props: Record<string, unknown> = {}): unknown => el(els, 'Text', props, text)

function md(els: Els, key: string, text: string, isRich: boolean): unknown {
  return isRich && els.Markdown ? el(els, 'Markdown', { key, text }) : T(els, text, { key, wrap: 'wrap' })
}

function code(els: Els, key: string, source: string, language: string | undefined, isRich: boolean): unknown {
  if (isRich && els.Code) return el(els, 'Code', { key, source, ...(language ? { language } : {}), wrap: 'wrap' })
  return el(els, 'Box', { key, mono: true, paddingLeft: 2 }, T(els, source, { dimColor: true, wrap: 'wrap' }))
}

const LANG: Record<string, string> = { Bash: 'bash', PowerShell: 'powershell', Write: 'markdown', Edit: 'markdown' }

function timeOf(at: string | null): string {
  const m = at ? /T(\d\d:\d\d)/.exec(at) : null
  return m?.[1] ?? ''
}

function itemView($: Api, els: Els, c: Chat, it: ChatItem, i: number, isRich: boolean): unknown {
  const k = `i${i}`
  switch (it.kind) {
    case 'prompt': {
      const who = it.source === 'brief' ? 'Brief' : 'Message'
      const head = `${who} · run ${it.run}${timeOf(it.at) ? ` · ${timeOf(it.at)}` : ''}`
      const long = it.text.length > 1200 && !c.unfolded.has(k)
      return el(els, 'Box', { key: k, flexDirection: 'column', borderStyle: 'round', borderColor: it.source === 'brief' ? 'cyan' : 'blue', paddingX: 1 },
        el(els, 'Box', { key: `${k}:h`, gap: 'sm' }, T(els, head, { bold: true, color: it.source === 'brief' ? 'cyan' : 'blue' }),
          it.text.length > 1200 ? el(els, 'Button', { key: `more:${k}`, label: long ? 'show all' : 'fold', plain: true, onPress: () => toggle($, c, k) }) : null),
        md(els, `${k}:b`, long ? `${it.text.slice(0, 1200)} …` : it.text, isRich))
    }
    case 'text':
      return el(els, 'Box', { key: k, paddingLeft: 1 }, md(els, `${k}:b`, it.text, isRich))
    case 'tool': {
      const open = c.unfolded.has(it.id)
      const mark = it.output === null ? '⋯' : it.is_error ? '✗' : '✓'
      const color = it.output === null ? 'yellow' : it.is_error ? 'red' : 'green'
      const first = clip(oneLine(it.input.split('\n')[0] ?? ''), 90)
      return el(els, 'Box', { key: k, flexDirection: 'column', paddingLeft: 1 },
        el(els, 'Button', { key: `tool:${it.id}`, label: `${it.tool} ${first}`, plain: true, onPress: () => toggle($, c, it.id) },
          el(els, 'Box', { key: `${k}:r`, gap: 'sm' }, T(els, `${open ? '▾' : '▸'} ${mark}`, { color }), T(els, it.tool, { bold: true }), T(els, first, { dimColor: true, wrap: 'truncate-end' }))),
        open ? code(els, `${k}:in`, it.input, LANG[it.tool], isRich) : null,
        open ? (it.output === null ? T(els, '  … running', { key: `${k}:run`, dimColor: true }) : code(els, `${k}:out`, it.output || '(no output)', undefined, isRich)) : null)
    }
    case 'denied':
      return T(els, `⛔ ${it.tool ?? 'tool'} refused: ${oneLine(it.text)}`, { key: k, color: 'red', wrap: 'wrap' })
    case 'end': {
      const bits = [`end of run ${it.run}`, it.ok ? 'ok' : 'error', it.turns ? `${it.turns} turns` : '', it.cost_usd !== null && it.cost_usd !== undefined ? `$${it.cost_usd < 0.01 ? it.cost_usd.toFixed(4) : it.cost_usd.toFixed(2)}` : '']
      return el(els, 'Box', { key: k, flexDirection: 'column' },
        T(els, `── ${bits.filter(Boolean).join(' · ')} ──`, { key: `${k}:l`, color: it.ok ? 'green' : 'red', dimColor: it.ok }),
        !it.same_as_text && it.text ? el(els, 'Box', { key: `${k}:r`, paddingLeft: 1 }, md(els, `${k}:b`, it.text, isRich)) : null)
    }
  }
}

function toggle($: Api, c: Chat, k: string): void {
  if (c.unfolded.has(k)) c.unfolded.delete(k)
  else c.unfolded.add(k)
  $.ui.invalidate('ui.render')
}

function header(els: Els, a: Agent): unknown {
  const b = badgeOf(a)
  const pct = ctxPercent(a)
  return el(els, 'Box', { key: 'head', flexDirection: 'column' },
    el(els, 'Box', { key: 'l1', gap: 'sm' },
      T(els, ` ${b.label} `, { backgroundColor: b.bg, color: b.fg, bold: true }),
      T(els, a.role, { bold: true }),
      T(els, `· ${a.stage_name ?? a.stage} · ${modelLabel(a)} · ${fmtAge(a.age_s)}`, { dimColor: true })),
    el(els, 'Box', { key: 'l2', gap: 'sm' },
      T(els, `cost ${a.cost_usd !== null && a.cost_usd < 0.01 && a.cost_usd > 0 ? `$${a.cost_usd.toFixed(4)}` : fmtCost(a.cost_usd)}`, { dimColor: true }),
      pct !== null ? T(els, `context ${pct}%`, { color: levelColor(pct) }) : null,
      a.alive ? T(els, nowText(a), { color: 'green', wrap: 'truncate-end' }) : null))
}

function controls($: Api, els: Els, c: Chat): unknown {
  const a = c.agent
  const rows: unknown[] = []
  if (c.note) rows.push(T(els, c.note.text, { key: 'note', color: c.note.isError ? 'red' : 'green', wrap: 'wrap' }))
  if (c.busy) {
    rows.push(T(els, c.busy === 'send' ? `sending to ${a.role} …` : `stopping ${a.role} …`, { key: 'busy', color: 'yellow' }))
  } else {
    rows.push(el(els, 'Box', { key: 'msg-row' }, el(els, 'Input', {
      key: 'msg',
      placeholder: a.alive ? `message ${a.role} (into its inbox)` : `message ${a.role} (resumes it)`,
      submitLabel: a.alive ? 'send' : 'resume',
      onSubmit: (text: string) => {
        if (text.trim()) send($, c, text.trim())
      },
    })))
    if (a.alive) {
      const label = c.stopArmed ? `stop ${a.role}? press again` : 'stop'
      rows.push(el(els, 'Box', { key: 'actions', gap: 'sm' }, el(els, 'Button', { key: 'stop', label, onPress: () => pressStop($, c) }, T(els, label, c.stopArmed ? { color: 'red', bold: true } : {}))))
    }
  }
  return el(els, 'Box', { key: 'controls', flexDirection: 'column' }, ...rows)
}

export function chatBody($: Api, els: Els, c: Chat, isRich: boolean): unknown[] {
  const a = c.agent
  const out: unknown[] = [header(els, a)]
  if (c.data === null) {
    out.push(T(els, c.error ? `chat unavailable: ${oneLine(c.error)} · retrying` : 'loading the conversation…', { key: 'wait', color: c.error ? 'red' : undefined, dimColor: !c.error }))
  } else {
    if (c.data.truncated) out.push(T(els, `… ${c.data.truncated} earlier items not shown`, { key: 'trunc', dimColor: true }))
    c.data.items.forEach((it, i) => out.push(itemView($, els, c, it, i, isRich)))
    if (a.alive) out.push(T(els, `⋯ ${nowText(a)}`, { key: 'live', color: 'yellow', wrap: 'truncate-end' }))
    if (c.error) out.push(T(els, `refresh failed: ${oneLine(c.error)}`, { key: 'err', color: 'red' }))
  }
  out.push(el(els, 'Box', { key: 'chat-end' }))
  out.push(controls($, els, c))
  return out
}

/**
 * A level as a coloured Box of whole-percent width inside a track (a Button holds no Progress, and the cards are
 * Buttons): on the desktop a thin bar, on the terminal one row; its label beside it.
 */
function levelBar(els: Els, key: string, label: string, percent: number, isDesktop: boolean): unknown {
  const p = Math.min(100, Math.max(0, Math.round(percent)))
  const h = isDesktop ? 0.3 : 1
  return el(els, 'Box', { key, flexDirection: 'row', gap: 'sm', alignItems: 'center' },
    el(els, 'Box', { key: `${key}:track`, width: '60%', height: h, backgroundColor: isDesktop ? 'promptBorder' : 'userMessageBackground' },
      p > 0 ? el(els, 'Box', { key: `${key}:fill`, width: `${p}%`, height: h, backgroundColor: levelColor(p) }) : null),
    T(els, label, { key: `${key}:label`, dimColor: true }))
}

function centerList($: Api, els: Els, s: Snapshot | null, isDesktop: boolean): unknown {
  const agents = s?.agents ?? []
  const cards = agents.map(a => {
    const key = agentKey(a)
    const b = badgeOf(a)
    const pct = ctxPercent(a)
    const picked = key === centerPick
    return el(els, 'Button', { key: `pick:${key}`, label: `${a.role} ${b.label}`, plain: true, onPress: () => pick($, a) },
      el(els, 'Box', { key: `${key}:c`, flexDirection: 'column', borderStyle: 'round', borderColor: picked ? 'cyan' : b.bg, paddingX: 1 },
        el(els, 'Box', { key: `${key}:l1`, gap: 'sm' }, T(els, ` ${b.label} `, { backgroundColor: b.bg, color: b.fg, bold: true }), T(els, a.role, { bold: true }), T(els, a.stage_name ?? a.stage, { dimColor: true })),
        T(els, taskText(a), { key: `${key}:task`, wrap: 'truncate-end' }),
        T(els, nowText(a), { key: `${key}:now`, dimColor: !a.alive, color: a.alive ? 'green' : undefined, wrap: 'truncate-end' }),
        pct !== null ? levelBar(els, `${key}:ctx`, `context ${pct}%`, pct, isDesktop) : null,
        T(els, `${modelLabel(a)} · ${fmtAge(a.age_s)} · ${fmtCost(a.cost_usd)}`, { key: `${key}:meta`, dimColor: true })))
  })
  return el(els, 'Box', { key: 'list', flexDirection: 'column', width: '34%', gap: 'sm', overflowY: 'scroll' },
    T(els, s ? `${s.counts.live} working · ${s.counts.done} done · ${s.counts.error + s.counts.dead} failed` : 'loading…', { key: 'sum', bold: true }),
    ...(cards.length ? cards : [T(els, 'no agents in these stages', { key: 'none', dimColor: true })]))
}

function pick($: Api, a: Agent): void {
  centerPick = agentKey(a)
  const c = chatOf(a)
  $.ui.invalidate('ui.render')
  void fetchChat($, c)
}

function drawCenter($: Api, els: Els, s: Snapshot | null, isRich: boolean, isDesktop: boolean): unknown {
  const a = centerPick ? s?.agents.find(x => agentKey(x) === centerPick) ?? null : null
  const right = a ? chatBody($, els, chatOf(a), isRich) : [T(els, s ? 'pick an agent on the left' : 'loading the agents…', { key: 'hint', dimColor: true })]
  return el(els, 'Box', { key: 'center', flexDirection: 'row', gap: 'md' },
    centerList($, els, s, isDesktop),
    el(els, 'Box', { key: 'chat', flexDirection: 'column', flexGrow: 1, gap: 'sm' }, ...right))
}

/** agent-top's `ui.close` hook passes each closed pane id here (one hook per event: the engine takes one unmatched). */
export function chatClosed(id: string): void {
  if (id === CENTER) centerOpen = false
  else if (id.startsWith(CHAT_PREFIX)) openIds.delete(id)
}

export function registerChat(on: On, d: ChatDeps): void {
  deps = d

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    const isRich = e.surface === 'desktop' || e.surface === 'terminal'
    const els = $.ui.resolve(e) as unknown as Els
    if (e.requestId === CENTER) {
      try {
        return drawCenter($, els, d.snapshot(), isRich, e.surface === 'desktop') as never
      } catch (err) {
        return T(els, `control center: ${err instanceof Error ? err.message : String(err)}`, { color: 'red', wrap: 'wrap' }) as never
      }
    }
    if (!e.requestId.startsWith(CHAT_PREFIX)) return next(e)
    const c = [...chats.values()].find(x => x.id === e.requestId)
    if (!c) return next(e)
    openIds.add(c.id)
    c.agent = freshAgent(agentKey(c.agent), c.agent)
    try {
      return el(els, 'Box', { key: 'chat', flexDirection: 'column', gap: 'sm' }, ...chatBody($, els, c, isRich)) as never
    } catch (err) {
      return T(els, `chat: ${err instanceof Error ? err.message : String(err)}`, { color: 'red', wrap: 'wrap' }) as never
    }
  })

  // the band: live agents, each a press away from its chat
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const live = (d.snapshot()?.agents ?? []).filter(a => a.alive)
    const ids = live.map(agentKey).sort().join('|')
    if (!live.length || bandHidden === ids) return next(e)
    const els = $.ui.resolve(e) as unknown as Els
    const chips = live.slice(0, 4).map(a =>
      el(els, 'Button', { key: `band:${agentKey(a)}`, label: `${a.role}: ${clip(nowText(a), 40)}`, onPress: () => openChat($, a) },
        el(els, 'Box', { key: `band-c:${agentKey(a)}`, gap: 'sm' }, T(els, '●', { color: a.quiet ? 'yellow' : 'green' }), T(els, a.role, { bold: true }), T(els, clip(nowText(a), 40), { dimColor: true, wrap: 'truncate-end' }))))
    return el(els, 'Box', { key: 'band', gap: 'sm', alignItems: 'center' },
      T(els, `Delamain · ${live.length} working`, { dimColor: true }),
      ...chips,
      live.length > 4 ? T(els, `+${live.length - 4}`, { dimColor: true }) : null,
      el(els, 'Button', { key: 'band:center', label: '⤢', onPress: () => openCenter($, null) }),
      el(els, 'Button', { key: 'band:hide', label: 'hide', plain: true, dimColor: true, onPress: () => { bandHidden = ids; $.ui.invalidate('ui.render') } })) as never
  })
}
