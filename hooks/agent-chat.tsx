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
import { activitySvg, attention, barsSvg, contextRows, costHourSvg, donutSvg, failureCauses, limitEta, limitsSvg, modelsSvg, nowOf, progressSvg, resumeRows, spendRows, stageRows, tiles, timelineSvg, toolRows } from './agent-dashboard'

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
  /** When the session started and its first agent list came, for the dashboard's head (why a start is slow). */
  timing?: () => string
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
const LIST_MIN_COLS = 24
const LIST_CHUNK = 100 // agents the center's list adds each time the window reaches its end
const TICK_MS = 2000
const IDLE_EVERY = 5 // ticks between polls of a finished agent's chat
const STOP_ARM_MS = 10_000
const LIMIT = 200

const chats = new Map<string, Chat>() // agentKey -> its chat (open or kept for the center)
let nextId = 1
let timer: Timer | null = null
let centerOpen = false
let centerPick: string | null = null
let centerTab: 'dashboard' | 'chat' = 'dashboard' // what the control center's right side shows
// The control center scrolls in two columns of its own: the pane's window never moves (a surface other than the
// terminal scrolls a pane's tree only as a whole, and measures charts short), the wheel moves the column under the
// pointer, and each column draws its content from that row, clipped to the pane.
let listOff = 0 // rows the agent list is scrolled down
let listMax = 0 // the furthest each can go, from the last drawing's estimate of its height
let centerOffset = 0 // the row the list is drawn from: where the window stood once it stopped
let seenOffset = 0 // where the window stands now, as the last drawing was told
let settle: { cancel(): void } | null = null
const SETTLE_MS = 250 // the window still this long: the scroll has stopped, the list moves to it
let centerCols = 160 // the pane's width in cells and rows, as last drawn
let centerRows = 40
const memos = new Map<string, { deps: unknown[]; value: unknown }>()
/**
 * The last value built under `name` while `deps` are the same: a page turn redraws the center, and the dashboard (its
 * charts' markup with it) need not be built again for it.
 */
function memo<T>(name: string, deps: unknown[], make: () => T): T {
  const m = memos.get(name)
  if (m && m.deps.length === deps.length && m.deps.every((d, i) => d === deps[i])) return m.value as T
  const value = make()
  memos.set(name, { deps, value })
  return value
}
const ROW_PX = 16 // a row on the desktop, in CSS pixels, on the short side: a chart's estimate errs long
const COL_PX = 8
export type ListFilter = { state: 'all' | 'live' | 'done' | 'failed' | 'other'; stage: string; text: string }
let listFilter: ListFilter = { state: 'all', stage: '', text: '' }
let filterOpen = false

/** The agents the list shows under `f`: by state, by stage, and by a text in the role, task or last line. */
export function filterAgents(agents: readonly Agent[], f: ListFilter): Agent[] {
  const text = f.text.trim().toLowerCase()
  return agents.filter(a => {
    const st = a.alive ? 'live' : a.state === 'done' ? 'done' : a.state === 'error' || a.state === 'dead' ? 'failed' : 'other'
    if (f.state !== 'all' && st !== f.state) return false
    if (f.stage && a.stage !== f.stage) return false
    if (text && ![a.role, a.stage_name ?? a.stage, taskText(a), nowText(a)].some(x => x.toLowerCase().includes(text))) return false
    return true
  })
}
const isFiltered = (f: ListFilter): boolean => f.state !== 'all' || f.stage !== '' || f.text.trim() !== ''

let listLimit = LIST_CHUNK // how many agents the center's list draws; scrolling to the end adds the next chunk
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
  if (pick) {
    centerPick = agentKey(pick)
    centerTab = 'chat'
  }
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

type Node = { type?: unknown; props?: Record<string, unknown>; children?: unknown }
const SPACE: Record<string, number> = { none: 0, xs: 0.5, sm: 1, md: 1, lg: 2, xl: 3 }
const space = (v: unknown): number => (typeof v === 'number' ? v : typeof v === 'string' ? SPACE[v] ?? 1 : 0)
function kidsOf(n: Node): unknown[] {
  const c = n.props?.children ?? n.children
  return Array.isArray(c) ? c.flat(4) : c === undefined || c === null ? [] : [c]
}
const textOf = (n: unknown): string =>
  typeof n === 'string' || typeof n === 'number' ? String(n) : n && typeof n === 'object' ? kidsOf(n as Node).map(textOf).join('') : ''

/** Columns a drawn element takes, roughly: what packs the children of a wrapping row. */
export function colsOf(n: unknown, cols: number): number {
  if (typeof n === 'string') return Math.min(cols, n.length)
  if (!n || typeof n !== 'object') return 0
  const x = n as Node
  const p = x.props ?? {}
  if (typeof p.width === 'number') return Math.min(cols, p.width)
  if (typeof p.width === 'string' && p.width.endsWith('%')) return Math.round((cols * Number(p.width.slice(0, -1))) / 100)
  if (x.type === 'Svg') {
    const w = /<svg[^>]*\bwidth="(\d+)/.exec(String(p.source ?? ''))
    return Math.min(cols, w ? Math.ceil(Number(w[1]) / COL_PX) : cols)
  }
  if (x.type === 'Text') return Math.min(cols, textOf(x).length + 1)
  if (x.type === 'Button') return Math.min(cols, String(p.label ?? '').length + 4)
  const kids = kidsOf(x).map(k => colsOf(k, cols))
  const pad = (p.borderStyle ? 2 : 0) + 2 * space(p.paddingX ?? p.padding)
  return Math.min(cols, pad + (p.flexDirection === 'column' ? Math.max(0, ...kids) : kids.reduce((t, k) => t + k + 1, 0)))
}

/**
 * Rows a drawn element takes in `cols` cells, as the column's scroll limit: long rather than short, so its end can
 * be reached (overshoot shows a little blank under it).
 */
export function rowsOf(n: unknown, cols: number): number {
  if (typeof n === 'string') return n.split('\n').reduce((t, l) => t + Math.max(1, Math.ceil(l.length / Math.max(8, cols))), 0)
  if (Array.isArray(n)) return n.reduce((t: number, k) => t + rowsOf(k, cols), 0)
  if (!n || typeof n !== 'object') return 0
  const x = n as Node
  const p = x.props ?? {}
  const big = p.size === 'title' || p.size === 'heading' ? 1.6 : 1
  switch (x.type) {
    case 'Text':
      return p.wrap === 'truncate-end' || p.wrap === 'truncate' ? big : big * rowsOf(textOf(x), cols)
    case 'Markdown':
      return rowsOf(String(p.text ?? ''), cols) + 1
    case 'Code':
      return rowsOf(String(p.text ?? p.code ?? ''), cols) + 2
    case 'Svg': {
      const h = typeof p.height === 'number' ? p.height : Number(/<svg[^>]*\bheight="(\d+)/.exec(String(p.source ?? ''))?.[1] ?? 200)
      return Math.ceil(h / ROW_PX)
    }
    case 'Input':
    case 'Select':
      return 2
    case 'Button': {
      const kids = kidsOf(x)
      return kids.length ? rowsOf(kids, cols) : 2
    }
  }
  const pad = (p.borderStyle ? 2 : 0) + 2 * space(p.paddingY ?? p.padding)
  const inner = Math.max(8, cols - (p.borderStyle ? 2 : 0) - 2 * space(p.paddingX ?? p.padding))
  const kids = kidsOf(x).filter(k => k !== null && k !== undefined && k !== false)
  if (!kids.length) return pad + (typeof p.height === 'number' ? p.height : 0)
  const gap = space(p.rowGap ?? p.gap)
  if (p.flexDirection === 'column') return pad + kids.reduce((t: number, k) => t + rowsOf(k, inner), 0) + gap * (kids.length - 1)
  // a row: one line of its children, or as many as they wrap to
  if (p.flexWrap !== 'wrap') {
    const each = Math.max(8, Math.floor(inner / kids.length))
    return pad + Math.max(...kids.map(k => rowsOf(k, Math.min(inner, Math.max(each, colsOf(k, inner))))))
  }
  let total = 0
  let line = 0
  let used = 0
  for (const k of kids) {
    const w = Math.max(8, colsOf(k, inner))
    const h = rowsOf(k, Math.min(inner, w))
    if (used && used + w > inner) {
      total += line + gap
      line = 0
      used = 0
    }
    line = Math.max(line, h)
    used += w + 1
  }
  return pad + total + line
}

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
 * The control center's agent list: a narrow column, two lines an agent (its state, role and age; what it does now or
 * said last). It draws the first LIST_CHUNK agents; the window reaching the page's end adds the next chunk.
 */
function centerList($: Api, els: Els, s: Snapshot | null): unknown[] {
  const agents = filterAgents(s?.agents ?? [], listFilter)
  const shown = agents.slice(0, listLimit)
  const rest = agents.length - shown.length
  const cards = shown.map(a => {
    const key = agentKey(a)
    const b = badgeOf(a)
    const picked = key === centerPick
    return el(els, 'Button', { key: `pick:${key}`, label: `${a.role} ${b.label}`, plain: true, onPress: () => pick($, a) },
      el(els, 'Box', { key: `${key}:c`, flexDirection: 'column', paddingX: 1, ...(picked ? { backgroundColor: 'userMessageBackground', borderStyle: 'round', borderColor: 'cyan' } : {}) },
        el(els, 'Box', { key: `${key}:l1`, gap: 'xs' },
          T(els, b.glyph, { color: b.bg === 'gray' ? undefined : b.bg, dimColor: b.bg === 'gray' }),
          T(els, a.role, { bold: true, wrap: 'truncate-end' }),
          T(els, `${a.stage_name ?? a.stage} · ${fmtAge(a.age_s)}`, { dimColor: true, size: 'caption', wrap: 'truncate-end' })),
        T(els, nowText(a), { key: `${key}:now`, dimColor: !a.alive, color: a.alive ? 'green' : undefined, size: 'caption', wrap: 'truncate-end' })))
  })
  return [
    ...(cards.length ? cards : [T(els, s ? 'no agents in these stages' : 'loading…', { key: 'none', dimColor: true })]),
    rest > 0 ? T(els, `${shown.length} of ${agents.length} · ▼ for the next ${Math.min(LIST_CHUNK, rest)}`, { key: 'list:more', dimColor: true, size: 'caption' }) : null,
  ]
}

function pick($: Api, a: Agent): void {
  centerPick = agentKey(a)
  centerTab = 'chat'
  const c = chatOf(a)
  void $.ui.scroll({ in: CENTER, to: 'start' }).catch(() => undefined) // the chat's head and the list in view
  $.ui.invalidate('ui.render')
  void fetchChat($, c)
}

/** A titled card of the dashboard: a chart (Svg on the desktop) or rows. */
function panel(els: Els, key: string, title: string, sub: string, ...body: unknown[]): unknown {
  return el(els, 'Box', { key, flexDirection: 'column', borderStyle: 'round', borderColor: 'promptBorder', paddingX: 1, paddingY: 0, gap: 'xs', flexGrow: 1 },
    el(els, 'Box', { key: `${key}:h`, gap: 'sm' }, T(els, title, { weight: 'semibold', bold: true }), sub ? T(els, sub, { dimColor: true, size: 'caption' }) : null),
    ...body)
}

function chart(els: Els, key: string, source: string, alt: string): unknown {
  // The markup's own height, given: without it a redrawn chart is 0 tall while it loads, the pane's tree shrinks and
  // the window, scrolled to the end, is pulled back toward the top.
  const h = /<svg[^>]*\bheight="(\d+(?:\.\d+)?)"/.exec(source)
  return el(els, 'Svg', { key, source, alt, ...(h ? { height: Math.round(Number(h[1])) } : {}) })
}

/**
 * The dashboard on top of the control center: tiles of the key figures, what wants the owner, the charts (the
 * agents' timeline, their states, the last 24 h, the plan windows, spend, outcomes per model, context in use), the
 * stages, owner questions, locks, the journal and the idle Desktop sessions. Charts are SVG: on a surface without
 * Svg (the terminal) the tiles, attention and the tables stand alone.
 */
function drawDashboard($: Api, els: Els, s: Snapshot, isDesktop: boolean): unknown {
  const hasSvg = isDesktop && Boolean(els.Svg)
  const gen = new Date(nowOf(s))
  const at = `${String(gen.getHours()).padStart(2, '0')}:${String(gen.getMinutes()).padStart(2, '0')}:${String(gen.getSeconds()).padStart(2, '0')}`
  const head = el(els, 'Box', { key: 'dash:head', gap: 'sm', alignItems: 'center' },
    T(els, 'Dashboard', { size: 'heading', weight: 'semibold', bold: true }),
    T(els, `${s.agents.length} agents · ${s.stages.length} stages · data of ${at}${deps?.timing ? ` · ${deps.timing()}` : ''}`, { dimColor: true }))

  const tileRow = el(els, 'Box', { key: 'dash:tiles', flexDirection: 'row', flexWrap: 'wrap', gap: 'sm' },
    ...tiles(s).map(t => el(els, 'Box', { key: `tile:${t.key}`, flexDirection: 'column', borderStyle: 'round', borderColor: t.color ?? 'promptBorder', paddingX: 1, minWidth: 16 },
      T(els, t.label, { dimColor: true, size: 'caption' }),
      T(els, t.value, { size: 'title', weight: 'semibold', bold: true, ...(t.color ? { color: t.color } : {}) }),
      T(els, t.sub, { dimColor: true, size: 'caption', wrap: 'truncate-end' }))))

  const att = attention(s)
  const attBox = att.length
    ? panel(els, 'dash:att', 'Needs attention', `${att.length}`, ...att.map(x => T(els, `● ${x.text}`, { key: `att:${x.key}`, color: x.color, wrap: 'wrap' })))
    : panel(els, 'dash:att', 'Needs attention', '', T(els, 'nothing: no failure, quiet agent, overdue question or limit off pace', { key: 'att:none', dimColor: true }))

  const charts: unknown[] = []
  const tail: unknown[] = [] // plan progress and the agents over time: long, at the dashboard's end
  if (hasSvg) {
    charts.push(el(els, 'Box', { key: 'dash:row1', flexDirection: 'row', flexWrap: 'wrap', gap: 'sm' },
      panel(els, 'dash:states', 'States', '', chart(els, 'svg:states', donutSvg(s), 'agents by state')),
      panel(els, 'dash:activity', 'Last 24 hours', 'per hour', chart(els, 'svg:activity', activitySvg(s), 'agents started and finished per hour')),
      panel(els, 'dash:limits', 'Plan limits', 'mark: where the pace expects you', chart(els, 'svg:limits', limitsSvg(s), 'plan window use'))))
    const ctx = contextRows(s)
    charts.push(el(els, 'Box', { key: 'dash:row2', flexDirection: 'row', flexWrap: 'wrap', gap: 'sm' },
      panel(els, 'dash:spend', 'Spend', 'stages (blue) and the costliest agents', chart(els, 'svg:spend', barsSvg(spendRows(s), 470, undefined, 'no agent reported a cost'), 'spend per stage and agent')),
      panel(els, 'dash:models', 'Models', 'working · done · failed', chart(els, 'svg:models', modelsSvg(s), 'outcomes per model')),
      panel(els, 'dash:ctx', 'Context in use', 'working agents against their window', chart(els, 'svg:ctx', barsSvg(ctx, 470, 100, 'no agent is working now'), 'context fill of the working agents'))))
    const res = s.stats?.resumes
    charts.push(el(els, 'Box', { key: 'dash:row4', flexDirection: 'row', flexWrap: 'wrap', gap: 'sm' },
      panel(els, 'dash:costh', 'Spend per hour', 'last 24 h', chart(els, 'svg:costh', costHourSvg(s), 'dollars per hour')),
      panel(els, 'dash:causes', 'Why agents failed', 'by the cause their last line names', chart(els, 'svg:causes', barsSvg(failureCauses(s), 470, undefined, 'no failure'), 'failure causes')),
      panel(els, 'dash:tools', 'Tools used most', 'the agents\' own calls', chart(els, 'svg:tools', barsSvg(toolRows(s), 470, undefined, s.stats ? 'no tool call in the logs' : 'loading…'), 'tools called most')),
      panel(els, 'dash:resumes', 'Resumes', res ? `${res.resumes} of ${res.runs} runs${Object.keys(res.by_reason).length ? ` · ${Object.entries(res.by_reason).map(([r, n]) => `${r} ${n}`).join(', ')}` : ''}` : '', chart(els, 'svg:resumes', barsSvg(resumeRows(s), 470, undefined, s.stats ? 'no agent was resumed' : 'loading…'), 'agents resumed most'))))
  }
  for (const e of limitEta(s)) charts.push(T(els, `${e.label} at the current pace: ${e.text}`, { key: `eta:${e.key}`, color: e.isBefore ? 'red' : 'green', wrap: 'wrap' }))
  for (const [engine, p] of Object.entries(s.pace ?? {})) {
    if (p.text) charts.push(T(els, `${engine === 'claude' ? 'Claude' : engine === 'codex' ? 'Codex' : engine} pace: ${p.text}`, { key: `pace:${engine}`, dimColor: p.level === 'ok' || p.level === 'stale', color: p.level === 'ok' || p.level === 'stale' ? undefined : 'yellow', wrap: 'wrap' }))
  }

  const stages = stageRows(s)
  const stageBox = panel(els, 'dash:stages', 'Stages', `${stages.length}`,
    ...stages.slice(0, 12).map(r => el(els, 'Box', { key: `st:${r.key}`, gap: 'sm' },
      T(els, r.name, { bold: true }),
      T(els, `● ${r.live}`, { color: r.live ? 'green' : undefined, dimColor: !r.live }),
      T(els, `✓ ${r.done}`, { dimColor: true }),
      T(els, `✗ ${r.failed}`, { color: r.failed ? 'red' : undefined, dimColor: !r.failed }),
      T(els, `${r.spend} · ${r.activity}${r.idle ? ' · idle' : ''}`, { dimColor: true }),
      r.goal ? T(els, r.goal, { dimColor: true, wrap: 'truncate-end' }) : null)),
    ...(stages.length > 12 ? [T(els, `+${stages.length - 12} more`, { key: 'st:more', dimColor: true })] : []))

  const qs = Object.entries(s.questions).filter(([, q]) => q.open > 0)
  const qBox = panel(els, 'dash:questions', 'Owner questions', qs.length ? `${qs.reduce((t, [, q]) => t + q.open, 0)} open` : '',
    ...(qs.length
      ? qs.flatMap(([stage, q]) => [T(els, q.line, { key: `q:${stage}`, bold: true, color: q.overdue ? 'red' : undefined, wrap: 'wrap' }),
          ...q.items.filter(i => !i.startsWith(' ')).slice(0, 4).map((i, n) => T(els, i, { key: `q:${stage}:${n}`, dimColor: true, wrap: 'wrap' }))])
      : [T(els, s.questionsOk ? 'none open' : 'unknown: the ask register did not answer', { key: 'q:none', dimColor: true })]),
    T(els, 'Locks', { key: 'locks:h', weight: 'semibold', bold: true }),
    ...(s.locks.length
      ? s.locks.slice(0, 6).map((l, i) => T(els, `${l.active ? '🔒' : '○'} ${l.kind} ${l.repo} · ${l.owner_name} until ${l.until}${l.why ? ` — ${l.why}` : ''}`, { key: `lock:${i}`, dimColor: !l.active, wrap: 'wrap' }))
      : [T(els, 'no locks', { key: 'locks:none', dimColor: true })]),
    ...(s.desktop_idle?.summary ? [T(els, 'Claude Desktop sessions', { key: 'dt:h', weight: 'semibold', bold: true }), T(els, s.desktop_idle.summary, { key: 'dt:s', dimColor: true, wrap: 'wrap' })] : []))

  const jBox = panel(els, 'dash:journal', 'Journal', 'latest lines',
    ...(s.journal_tail.length
      ? s.journal_tail.slice(-10).map((j, i) => el(els, 'Box', { key: `j:${i}`, gap: 'sm' },
          T(els, j.time, { dimColor: true, mono: true }),
          T(els, `[${j.tag}]`, { color: 'cyan' }),
          T(els, j.text, { wrap: 'truncate-end' })))
      : [T(els, 'no journal lines today', { key: 'j:none', dimColor: true })]))

  if (hasSvg) {
    tail.push(panel(els, 'dash:plan', 'Plan progress', 'per stage: its plan items by status', chart(els, 'svg:plan', progressSvg(s, 1100), 'plan progress per stage')))
    tail.push(panel(els, 'dash:timeline', 'Agents over time', 'each lane one agent, from its start to its last event; live ones run to now', chart(els, 'svg:timeline', timelineSvg(s, 1100), 'timeline of the agents\' runs')))
  }
  return el(els, 'Box', { key: 'dash', flexDirection: 'column', gap: 'sm' },
    head, tileRow, attBox, ...charts,
    el(els, 'Box', { key: 'dash:row3', flexDirection: 'row', flexWrap: 'wrap', gap: 'sm' }, stageBox, qBox, jBox),
    ...tail)
}

/**
 * The control center: the agent list on the left, as tall as the window; on the right a tab row, then the dashboard
 * or the chat of the agent picked (a pick opens its chat). Nothing needs scrolling up to reach the chat.
 */
/**
 * One scrolling column of the control center: a fixed head, then a clipped view of `body` from row `off`.
 */
function column(els: Els, key: string, props: Record<string, unknown>, head: unknown, body: unknown[], off: number, foot: unknown = null): unknown {
  return el(els, 'Box', { key, flexDirection: 'column', height: centerRows - 1, overflow: 'hidden', gap: 'sm', ...props },
    head,
    el(els, 'Box', { key: `${key}:view`, flexGrow: 1, flexShrink: 1, position: 'relative', overflow: 'hidden' },
      el(els, 'Box', { key: `${key}:body`, position: 'absolute', top: -off, left: 0, right: 0, flexDirection: 'column', gap: key === 'list' ? 'xs' : 'sm' }, ...body)),
    foot)
}

/**
 * The control center: the agent list on the left and, on the right, a tab row over the dashboard or the chat of the
 * agent picked (a pick opens its chat). Each column scrolls by itself under the wheel; the tab row and the list's
 * head stay put.
 */
function drawCenter($: Api, els: Els, s: Snapshot | null, isRich: boolean, isDesktop: boolean): unknown {
  const a = centerPick ? s?.agents.find(x => agentKey(x) === centerPick) ?? null : null
  const tab = centerTab === 'chat' && a ? 'chat' : 'dashboard'
  const setTab = (t: 'dashboard' | 'chat'): void => {
    centerTab = t
    void $.ui.scroll({ in: CENTER, to: 'start' }).catch(() => undefined)
    $.ui.invalidate('ui.render')
  }
  const tabs = el(els, 'Box', { key: 'tabs', gap: 'sm', alignItems: 'center', flexShrink: 0 },
    el(els, 'Button', { key: 'tab:dashboard', label: 'Dashboard', variant: tab === 'dashboard' ? 'primary' : 'secondary', onPress: () => setTab('dashboard') }),
    a ? el(els, 'Button', { key: 'tab:chat', label: `Chat · ${a.role}`, variant: tab === 'chat' ? 'primary' : 'secondary', onPress: () => setTab('chat') }) : T(els, 'pick an agent on the left for its chat', { key: 'tab:hint', dimColor: true }))
  const body = tab === 'chat' && a
    ? chatBody($, els, chatOf(a), isRich)
    : [s ? memo('dash', [s, isDesktop], () => drawDashboard($, els, s, isDesktop)) : T(els, 'loading the agents…', { key: 'hint', dimColor: true })]
  const list = memo('list', [s, centerPick, listLimit, listFilter], () => centerList($, els, s))
  const listCols = listColsOf(centerCols)
  // the view under each head: the pane less the head (and the gap under it)
  listMax = Math.max(0, Math.ceil(memo('listRows', [list, listCols], () => rowsOf(list, listCols)) * 1.1) - (centerRows - 3))
  listOff = Math.min(Math.max(0, listOff), listMax)
  const page = (dir: 1 | -1): void => {
    const st = pageStep({ listOff, listMax, listLimit, rows: centerRows }, dir, s?.agents.length ?? 0)
    listOff = st.listOff
    listLimit = st.listLimit
    $.ui.invalidate('ui.render')
  }
  // how many agents lie above and below the view, from the rows each takes on average
  const drawnCount = Math.min(listLimit, s ? filterAgents(s.agents, listFilter).length : 0)
  const perAgent = drawnCount ? Math.max(1, (listMax + centerRows - 3) / 1.1 / drawnCount) : 1
  const above = Math.min(drawnCount, Math.round(listOff / perAgent))
  const below = Math.max(0, drawnCount - above - Math.floor((centerRows - 6) / perAgent))
  const arrow = (dir: 1 | -1): unknown => {
    const isOff = dir < 0 ? listOff <= 0 : listOff >= listMax
    const note = !listMax ? '' : dir < 0 ? (above ? `${above} above` : 'top') : below && !isOff ? `${below} below` : 'end'
    return el(els, 'Box', { key: `list:${dir < 0 ? 'upbar' : 'downbar'}`, flexShrink: 0, justifyContent: 'center', alignItems: 'center', gap: 'sm' },
      el(els, 'Button', { key: `list:${dir < 0 ? 'up' : 'down'}`, label: dir < 0 ? '▲ up' : '▼ down', variant: 'secondary', dimColor: isOff || !listMax, onPress: () => page(dir) }),
      note ? T(els, note, { key: `list:${dir < 0 ? 'up' : 'down'}:pos`, dimColor: true, size: 'caption' }) : null)
  }
  const setFilter = (f: Partial<ListFilter>): void => {
    listFilter = { ...listFilter, ...f }
    listOff = 0
    $.ui.invalidate('ui.render')
  }
  const shownCount = s ? filterAgents(s.agents, listFilter).length : 0
  const stages = [...new Set((s?.agents ?? []).map(a => a.stage))].sort()
  const STATES: [ListFilter['state'], string][] = [['all', 'all'], ['live', '● working'], ['done', '✓ done'], ['failed', '✗ failed'], ['other', '? other']]
  const filterPanel = filterOpen
    ? el(els, 'Box', { key: 'filter', flexDirection: 'column', gap: 'xs', borderStyle: 'round', borderColor: 'promptBorder', paddingX: 1 },
        el(els, 'Box', { key: 'filter:states', gap: 'xs', flexWrap: 'wrap' },
          ...STATES.map(([v, label]) => el(els, 'Button', { key: `filter:state:${v}`, label, variant: listFilter.state === v ? 'primary' : 'secondary', onPress: () => setFilter({ state: v }) }))),
        stages.length > 1
          ? el(els, 'Select', { key: 'filter:stage', label: 'stage', value: listFilter.stage, options: [{ value: '', label: 'every stage' }, ...stages.map(st => ({ value: st, label: stageLabelOf(st, s) }))], onSelect: (v: string) => setFilter({ stage: v }) })
          : null,
        el(els, 'Input', { key: 'filter:text', placeholder: 'role, task or last line', value: listFilter.text, submitLabel: 'find', onSubmit: (v: string) => setFilter({ text: v }) }),
        isFiltered(listFilter) ? el(els, 'Button', { key: 'filter:clear', label: 'clear the filter', plain: true, dimColor: true, onPress: () => setFilter({ state: 'all', stage: '', text: '' }) }) : null)
    : null
  const head = el(els, 'Box', { key: 'list:head', flexDirection: 'column', flexShrink: 0, gap: 'xs' },
    el(els, 'Box', { key: 'list:top', alignItems: 'center', gap: 'sm' },
      T(els, s ? (isFiltered(listFilter) ? `${shownCount} of ${s.agents.length} agents` : `● ${s.counts.live} ✓ ${s.counts.done} ✗ ${s.counts.error + s.counts.dead} · ${s.agents.length} agents`) : 'loading…', { key: 'sum', bold: true, wrap: 'truncate-end' }),
      el(els, 'Button', { key: 'filter:toggle', label: filterOpen ? 'filter ▴' : isFiltered(listFilter) ? 'filter ●' : 'filter', variant: filterOpen || isFiltered(listFilter) ? 'primary' : 'secondary', onPress: () => { filterOpen = !filterOpen; $.ui.invalidate('ui.render') } })),
    filterPanel,
    arrow(-1))
  // The list is a column of the window's height, turned by ▲ ▼; the dashboard or chat beside it is as long as it is
  // and the pane scrolls it under the wheel as the surface scrolls any pane. The list follows the window: once a
  // scroll stops it is drawn from the row the window shows first (it rides the page while the page moves).
  // 20 px from the window's top and left edges: a row on top, two and a half cells at the side (a cell ~8 px)
  // at least the window's height: a short chat beside it would otherwise cut the list (drawn over the lane, out of
  // the flow) at the chat's end
  return el(els, 'Box', { key: 'center', flexDirection: 'row', gap: 'md', paddingTop: 1, paddingLeft: 2.5, paddingRight: 1, minHeight: centerRows },
    el(els, 'Box', { key: 'list:lane', width: '17%', minWidth: LIST_MIN_COLS, flexShrink: 0, position: 'relative' },
      el(els, 'Box', { key: 'list:follow', position: 'absolute', top: centerOffset, left: 0, right: 0 },
        column(els, 'list', { flexGrow: 1 }, head, list, listOff, arrow(1)))),
    el(els, 'Box', { key: 'right', flexDirection: 'column', flexGrow: 1, flexShrink: 1, gap: 'sm' }, tabs, ...body, el(els, 'Box', { key: 'right:end', height: 2 })))
}

const stageLabelOf = (stage: string, s: Snapshot | null): string => s?.agents.find(a => a.stage === stage)?.stage_name ?? stage
const listColsOf = (cols: number): number => Math.max(LIST_MIN_COLS, Math.floor(cols * 0.17))

export type CenterPages = { listOff: number; listMax: number; listLimit: number; rows: number }

/**
 * A press of ▲ or ▼ in the list's head: it moves a screen less eight rows (the last ones stay in view), within its
 * limits; ▼ near its end draws the next chunk of agents.
 */
export function pageStep(st: CenterPages, dir: 1 | -1, total: number): CenterPages {
  const by = dir * Math.max(4, st.rows - 8)
  const listOff = Math.max(0, Math.min(st.listOff + by, st.listMax))
  const more = dir > 0 && st.listLimit < total && listOff >= st.listMax - st.rows / 2
  return { ...st, listOff, listLimit: more ? st.listLimit + LIST_CHUNK : st.listLimit }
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
        // the list follows the window only once it stops: moved on every step of a scroll, it jerked
        const at = Math.max(0, e.props.scroll?.offset ?? 0)
        if (at !== seenOffset) {
          seenOffset = at
          settle?.cancel()
          settle = $.clock.after(SETTLE_MS, () => {
            settle = null
            if (centerOffset === seenOffset) return
            centerOffset = seenOffset
            $.ui.invalidate('ui.render')
          })
        }
        centerCols = e.props.bodyColumns ?? centerCols
        centerRows = Math.max(12, e.props.scroll?.bodyRows ?? e.viewport?.rows ?? centerRows)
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
