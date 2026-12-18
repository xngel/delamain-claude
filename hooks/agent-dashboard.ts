// The control center's dashboard (hooks/agent-chat.tsx draws it on top of the center): pure aggregates of one
// `agent-top --json` snapshot and the SVG of its charts. No `$`, no I/O.
//
//   tiles      working, done and the success rate, failed, spend, turns, context in use, questions, locks, stages,
//              the median run time, the plan windows
//   charts     agent states (a donut), the timeline of every agent's runs (lanes from start to its last event, the
//              live ones up to now), the activity of the last 24 h per hour (started, finished, failed), spend per stage
//              and per agent, outcomes per model, context of the working agents, the plan windows with their pace
//   attention  what wants the owner: failures with their last line, quiet agents, overdue questions, a limit off pace
//
// The SVG takes fixed mid-tone colours that read on a light and a dark window alike (an image has no theme).
import type { Agent, Snapshot } from './agent-top-model'
import { claudeWindows, codexWindows, ctxPercent } from './agent-top-model'

export const COLOR = {
  live: '#2e9e5b',
  quiet: '#d4a017',
  done: '#7c8594',
  error: '#d64545',
  dead: '#a33a3a',
  unknown: '#c9a227',
  stopped: '#9aa0a6',
  started: '#3b82f6',
  axis: '#8a8f98',
  grid: 'rgba(138,143,152,0.22)',
  track: 'rgba(138,143,152,0.18)',
} as const

export type StateKey = 'live' | 'quiet' | 'done' | 'error' | 'dead' | 'unknown' | 'stopped'
export const stateKey = (a: Agent): StateKey => (a.state === 'live' && a.quiet ? 'quiet' : a.state)
const STATE_LABEL: Record<StateKey, string> = { live: 'working', quiet: 'quiet', done: 'done', error: 'failed', dead: 'died', unknown: 'unknown', stopped: 'stopped' }

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const cut = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const r1 = (n: number): string => (Math.round(n * 10) / 10).toString()
const HOUR = 3_600_000

export function parseTime(iso: string | undefined | null): number | null {
  if (!iso) return null
  const t = Date.parse(iso)
  return Number.isFinite(t) ? t : null
}

/** The snapshot's own time (its `generated_at`), else the fetch clock: what "now" is for its ages. */
export function nowOf(s: Snapshot): number {
  return parseTime(s.generated_at) ?? s.fetchedAt
}

export function usd(n: number | null): string {
  if (n === null) return '—'
  if (n === 0) return '$0'
  return n < 0.01 ? `$${n.toFixed(4)}` : n < 100 ? `$${n.toFixed(2)}` : `$${Math.round(n)}`
}

export function kTokens(n: number): string {
  return n < 1000 ? String(n) : n < 1_000_000 ? `${Math.round(n / 1000)}k` : `${(n / 1_000_000).toFixed(1)}M`
}

export function dur(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.round(s / 60)}m`
  return `${Math.floor(s / 3600)}h${String(Math.round((s % 3600) / 60)).padStart(2, '0')}`
}

const hhmm = (t: number): string => {
  const d = new Date(t)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/**
 * A stage's short name: its own name, and when it lives outside the default hub home the folder that tells its home
 * apart (the parent of a `home` folder, else the last one): `stage-a·w2`. Stages of one name in two homes differ so.
 */
export function stageLabel(id: string, name?: string): string {
  const [own, home] = id.split(' · ')
  const base = name ?? own ?? id
  if (!home) return base
  const parts = home.split(/[\\/]/).filter(Boolean)
  const last = parts[parts.length - 1] ?? ''
  const tag = /^(home|\.agent-hub|agent-hub|local)$/i.test(last) ? parts[parts.length - 2] ?? last : last
  return tag ? `${base}·${tag.length > 10 ? `…${tag.slice(-8)}` : tag}` : base
}
const agentStage = (a: Agent): string => stageLabel(a.stage, a.stage_name)

// ---------------------------------------------------------------- aggregates

export type Tile = { key: string; label: string; value: string; sub: string; color?: string }

/** Each agent's run span: its start, and its last event (now while it runs); null without a start. */
export function spanOf(a: Agent, now: number): { start: number; end: number } | null {
  const start = parseTime(a.started_at)
  if (start === null) return null
  const last = parseTime(a.last_event_at) ?? start
  return { start, end: a.alive ? now : Math.max(start, Math.min(last, now)) }
}

export function totalSpend(s: Snapshot): number | null {
  const stages = Object.values(s.spend ?? {})
  if (stages.length) return stages.reduce((t, x) => t + (x.agents_usd ?? 0) + (x.hub_usd ?? 0), 0)
  const costs = s.agents.map(a => a.cost_usd).filter((c): c is number => c !== null)
  return costs.length ? costs.reduce((t, c) => t + c, 0) : null
}

function median(xs: number[]): number | null {
  if (!xs.length) return null
  const v = [...xs].sort((a, b) => a - b)
  const m = Math.floor(v.length / 2)
  return v.length % 2 ? v[m] ?? null : ((v[m - 1] ?? 0) + (v[m] ?? 0)) / 2
}

export function tiles(s: Snapshot): Tile[] {
  const now = nowOf(s)
  const as = s.agents
  const by = (k: StateKey): number => as.filter(a => stateKey(a) === k).length
  const live = as.filter(a => a.alive).length
  const done = by('done')
  const failed = by('error') + by('dead')
  const ended = done + failed
  const rate = ended ? Math.round((100 * done) / ended) : null
  const spend = totalSpend(s)
  const priced = as.filter(a => a.cost_usd !== null && a.cost_usd > 0).length
  const turns = as.reduce((t, a) => t + a.turns, 0)
  const subTurns = as.reduce((t, a) => t + a.sub_turns, 0)
  const ctx = as.filter(a => a.alive).reduce((t, a) => t + (a.ctx_tokens ?? 0), 0)
  const qs = Object.values(s.questions)
  const open = qs.reduce((t, q) => t + q.open, 0)
  const overdue = qs.reduce((t, q) => t + q.overdue, 0)
  const locks = s.locks.filter(l => l.active).length
  const stages = Object.values(s.stage_info)
  const idle = stages.filter(i => i.idle).length
  const runs = as.filter(a => !a.alive).map(a => spanOf(a, now)).filter((x): x is { start: number; end: number } => x !== null).map(x => x.end - x.start)
  const med = median(runs)
  const win = claudeWindows(s)
  const w5 = win.find(w => w.label === '5h')
  const w7 = win.find(w => w.label === '7d')
  return [
    { key: 'working', label: 'Working', value: String(live), sub: by('quiet') ? `${by('quiet')} quiet` : 'agents running now', color: live ? COLOR.live : undefined },
    { key: 'done', label: 'Done', value: String(done), sub: rate === null ? 'none finished yet' : `${rate}% success`, color: rate !== null && rate < 70 ? COLOR.quiet : undefined },
    { key: 'failed', label: 'Failed', value: String(failed), sub: `${by('dead')} died, ${by('error')} error${by('error') === 1 ? '' : 's'}`, color: failed ? COLOR.error : undefined },
    { key: 'spend', label: 'Spend', value: usd(spend), sub: priced ? `${usd((spend ?? 0) / Math.max(1, priced))} per priced agent` : 'no cost reported' },
    { key: 'turns', label: 'Turns', value: String(turns), sub: subTurns ? `+${subTurns} in sub-agents` : `${as.length} agents` },
    { key: 'ctx', label: 'Context in use', value: kTokens(ctx), sub: live ? `across ${live} working` : 'nothing running' },
    { key: 'questions', label: 'Owner questions', value: String(open), sub: overdue ? `${overdue} overdue` : 'none overdue', color: overdue ? COLOR.error : open ? COLOR.quiet : undefined },
    { key: 'locks', label: 'Locks', value: String(locks), sub: s.locks.length > locks ? `${s.locks.length - locks} expired` : 'active' },
    { key: 'stages', label: 'Stages', value: String(stages.length || s.stages.length), sub: idle ? `${idle} idle (can close)` : 'none idle' },
    { key: 'runtime', label: 'Median run', value: med === null ? '—' : dur(med), sub: runs.length ? `over ${runs.length} finished` : 'no finished run' },
    ...(() => {
      const eta = limitEta(s).find(e => e.key === 'claude') ?? limitEta(s)[0]
      return eta ? [{ key: 'eta', label: `${eta.label} at this pace`, value: eta.isBefore ? 'runs out' : 'lasts', sub: eta.text, color: eta.isBefore ? COLOR.error : COLOR.live }] : []
    })(),
    ...(s.stats ? [{ key: 'resumes', label: 'Resumes', value: String(s.stats.resumes.resumes), sub: `of ${s.stats.resumes.runs} runs${s.stats.resumes.agents[0] ? ` · most: ${s.stats.resumes.agents[0].role} ${s.stats.resumes.agents[0].resumes}×` : ''}` }] : []),
    ...(s.stats ? [{ key: 'today', label: 'Spend, 24 h', value: usd(s.stats.hourly_cost.reduce((t, h) => t + h.usd, 0)), sub: 'by the hour a run started' }] : []),
    { key: 'plan', label: 'Claude plan', value: w5 ? `${w5.percent}%` : '—', sub: w7 ? `5 h window · 7 d ${w7.percent}%` : '5 h window', color: w5 && w5.percent >= 85 ? COLOR.error : w5 && w5.percent >= 60 ? COLOR.quiet : undefined },
  ]
}

export type Attention = { key: string; text: string; color: string }

/** What wants the owner now, most urgent first, at most `max`. */
export function attention(s: Snapshot, max = 8): Attention[] {
  const out: Attention[] = []
  for (const [stage, q] of Object.entries(s.questions)) {
    if (q.overdue) out.push({ key: `q:${stage}`, text: `${q.overdue} overdue owner question${q.overdue > 1 ? 's' : ''} in ${stageLabel(stage)}`, color: COLOR.error })
  }
  for (const [engine, p] of Object.entries(s.pace ?? {})) {
    if (p.level && p.level !== 'ok' && p.level !== 'stale' && p.text) out.push({ key: `pace:${engine}`, text: p.text, color: COLOR.quiet })
  }
  for (const a of s.agents) {
    if (a.alive && a.quiet) out.push({ key: `quiet:${a.stage}/${a.dir_name}`, text: `${a.role} is quiet: no event for a while (${agentStage(a)})`, color: COLOR.quiet })
  }
  const now = nowOf(s)
  const failed = s.agents
    .filter(a => a.state === 'error' || a.state === 'dead')
    .sort((x, y) => (parseTime(y.last_event_at) ?? 0) - (parseTime(x.last_event_at) ?? 0))
  for (const a of failed.slice(0, 4)) {
    const when = parseTime(a.last_event_at)
    const ago = when === null ? '' : `${dur(now - when)} ago · `
    out.push({ key: `fail:${a.stage}/${a.dir_name}`, text: `${a.role} ${a.state === 'dead' ? 'died' : 'failed'} (${ago}${agentStage(a)}): ${cut((a.last_text || a.result?.text || 'no last line').replace(/\s+/g, ' '), 140)}`, color: COLOR.error })
  }
  return out.slice(0, max)
}

// ---------------------------------------------------------------- charts (SVG)

const svg = (w: number, h: number, body: string): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" font-family="system-ui,-apple-system,Segoe UI,sans-serif" font-size="11">${body}</svg>`
const text = (x: number, y: number, s: string, o: { anchor?: string; color?: string; size?: number; weight?: number } = {}): string =>
  `<text x="${r1(x)}" y="${r1(y)}" fill="${o.color ?? COLOR.axis}"${o.anchor ? ` text-anchor="${o.anchor}"` : ''}${o.size ? ` font-size="${o.size}"` : ''}${o.weight ? ` font-weight="${o.weight}"` : ''}>${esc(s)}</text>`
const rect = (x: number, y: number, w: number, h: number, fill: string, title = '', rx = 2): string =>
  `<rect x="${r1(x)}" y="${r1(y)}" width="${r1(Math.max(0, w))}" height="${r1(Math.max(0, h))}" rx="${rx}" fill="${fill}">${title ? `<title>${esc(title)}</title>` : ''}</rect>`

/** Agent states as a donut, the total in the middle and a legend beside it. */
export function donutSvg(s: Snapshot): string {
  const keys: StateKey[] = ['live', 'quiet', 'done', 'error', 'dead', 'unknown', 'stopped']
  const n = (k: StateKey): number => s.agents.filter(a => stateKey(a) === k).length
  const total = s.agents.length
  const R = 46
  const C = 2 * Math.PI * R
  let off = 0
  let arcs = ''
  for (const k of keys) {
    const v = n(k)
    if (!v || !total) continue
    const len = (v / total) * C
    arcs += `<circle cx="60" cy="60" r="${R}" fill="none" stroke="${COLOR[k]}" stroke-width="16" stroke-dasharray="${r1(len)} ${r1(C - len)}" stroke-dashoffset="${r1(-off)}" transform="rotate(-90 60 60)"><title>${STATE_LABEL[k]}: ${v}</title></circle>`
    off += len
  }
  if (!total) arcs = `<circle cx="60" cy="60" r="${R}" fill="none" stroke="${COLOR.track}" stroke-width="16"/>`
  let legend = ''
  let y = 22
  for (const k of keys) {
    const v = n(k)
    if (!v) continue
    legend += rect(132, y - 9, 10, 10, COLOR[k]) + text(148, y, `${STATE_LABEL[k]} ${v} (${Math.round((100 * v) / total)}%)`)
    y += 17
  }
  return svg(280, 122, arcs + text(60, 58, String(total), { anchor: 'middle', size: 22, weight: 600, color: COLOR.axis }) + text(60, 76, 'agents', { anchor: 'middle' }) + legend)
}

/**
 * Every agent's runs on one time axis: a lane per agent (the newest at the top, at most `maxLanes`), a bar from its
 * start to its last event (to now while it works) in its state's colour, hour ticks and a "now" line. The window
 * spans the lanes shown, between 1 and 48 hours.
 */
export function timelineSvg(s: Snapshot, width = 960, maxLanes = 24): string {
  const now = nowOf(s)
  const rows = s.agents
    .map(a => ({ a, sp: spanOf(a, now) }))
    .filter((x): x is { a: Agent; sp: { start: number; end: number } } => x.sp !== null)
    .sort((x, y) => y.sp.start - x.sp.start)
    .slice(0, maxLanes)
  const lane = 16
  const top = 22
  const left = 150
  const h = top + Math.max(1, rows.length) * lane + 8
  if (!rows.length) return svg(width, 60, text(width / 2, 34, 'no agent has a start time yet', { anchor: 'middle' }))
  const earliest = Math.min(...rows.map(r => r.sp.start))
  const span = Math.min(48 * HOUR, Math.max(HOUR, now - earliest + 5 * 60_000))
  const t0 = now - span
  const x = (t: number): number => left + ((Math.max(t, t0) - t0) / span) * (width - left - 12)
  const stepH = span <= 3 * HOUR ? 0.5 : span <= 8 * HOUR ? 1 : span <= 24 * HOUR ? 3 : 6
  let grid = ''
  const first = Math.ceil(t0 / (stepH * HOUR)) * stepH * HOUR
  for (let t = first; t <= now; t += stepH * HOUR) {
    grid += `<line x1="${r1(x(t))}" y1="${top - 4}" x2="${r1(x(t))}" y2="${h - 6}" stroke="${COLOR.grid}"/>` + text(x(t), 12, hhmm(t), { anchor: 'middle' })
  }
  let bars = ''
  rows.forEach(({ a, sp }, i) => {
    const y = top + i * lane
    const k = stateKey(a)
    const x1 = x(sp.start)
    const x2 = Math.max(x1 + 5, x(sp.end)) // a run of seconds still shows
    const tip = `${a.role} · ${STATE_LABEL[k]} · ${hhmm(sp.start)}–${a.alive ? 'now' : hhmm(sp.end)} (${dur(sp.end - sp.start)}) · ${a.model}${a.cost_usd ? ` · ${usd(a.cost_usd)}` : ''}`
    bars += text(left - 8, y + 11, cut(`${a.role} · ${agentStage(a)}`, 24), { anchor: 'end', color: a.alive ? COLOR.live : COLOR.axis })
    bars += rect(left, y + 3, width - left - 12, lane - 6, COLOR.track, '', 3)
    bars += rect(x1, y + 3, x2 - x1, lane - 6, COLOR[k], tip, 3)
    if (sp.start < t0) bars += text(left + 2, y + 11, '◂', { color: '#ffffff' })
  })
  const nowLine = `<line x1="${r1(x(now))}" y1="${top - 6}" x2="${r1(x(now))}" y2="${h - 4}" stroke="${COLOR.live}" stroke-width="1.5" stroke-dasharray="3 2"/>` + text(x(now) - 3, h - 1, 'now', { anchor: 'end', color: COLOR.live, size: 10 })
  return svg(width, h + 4, grid + bars + nowLine)
}

/** The last 24 hours per hour: agents started (blue, left) and finished (done grey and failed red, stacked, right). */
export function activitySvg(s: Snapshot, width = 470): string {
  const now = nowOf(s)
  const hours = 24
  const t0 = now - hours * HOUR
  const started = new Array<number>(hours).fill(0)
  const done = new Array<number>(hours).fill(0)
  const failed = new Array<number>(hours).fill(0)
  const slot = (t: number): number => Math.min(hours - 1, Math.floor((t - t0) / HOUR))
  for (const a of s.agents) {
    const sp = spanOf(a, now)
    if (!sp) continue
    if (sp.start >= t0) started[slot(sp.start)]! += 1
    if (!a.alive && sp.end >= t0) {
      if (a.state === 'done' || a.state === 'stopped') done[slot(sp.end)]! += 1
      else if (a.state === 'error' || a.state === 'dead') failed[slot(sp.end)]! += 1
    }
  }
  const top = 14
  const h = 120
  const left = 22
  const plotH = h - top - 20
  const max = Math.max(1, ...started, ...done.map((d, i) => d + (failed[i] ?? 0)))
  const bw = (width - left - 6) / hours
  const yv = (v: number): number => (v / max) * plotH
  let body = `<line x1="${left}" y1="${top + plotH}" x2="${width - 4}" y2="${top + plotH}" stroke="${COLOR.grid}"/>` + text(left - 4, top + 8, String(max), { anchor: 'end' }) + text(left - 4, top + plotH, '0', { anchor: 'end' })
  for (let i = 0; i < hours; i++) {
    const x0 = left + i * bw
    const st = started[i] ?? 0
    const dn = done[i] ?? 0
    const fl = failed[i] ?? 0
    const label = `${hhmm(t0 + i * HOUR)}: ${st} started, ${dn} done, ${fl} failed`
    if (st) body += rect(x0 + 1, top + plotH - yv(st), bw / 2 - 1.5, yv(st), COLOR.started, label, 1)
    if (dn) body += rect(x0 + bw / 2, top + plotH - yv(dn), bw / 2 - 1.5, yv(dn), COLOR.done, label, 1)
    if (fl) body += rect(x0 + bw / 2, top + plotH - yv(dn) - yv(fl), bw / 2 - 1.5, yv(fl), COLOR.error, label, 1)
    if (i % 6 === 0) body += text(x0, h - 4, hhmm(t0 + i * HOUR))
  }
  body += rect(width - 190, 0, 8, 8, COLOR.started) + text(width - 178, 8, 'started') + rect(width - 128, 0, 8, 8, COLOR.done) + text(width - 116, 8, 'done') + rect(width - 80, 0, 8, 8, COLOR.error) + text(width - 68, 8, 'failed')
  return svg(width, h, body)
}

/** Horizontal bars, a label and a value each; `max` is the full bar. */
export function barsSvg(rows: { label: string; value: number; text: string; color: string; tip?: string }[], width = 470, max?: number, empty = 'no data yet'): string {
  if (!rows.length) return svg(width, 34, text(width / 2, 20, empty, { anchor: 'middle' }))
  const left = 150
  const lane = 18
  const top = 4
  const right = 70
  const full = max ?? Math.max(...rows.map(r => r.value), 1e-9)
  let body = ''
  rows.forEach((r, i) => {
    const y = top + i * lane
    const w = ((width - left - right) * Math.min(r.value, full)) / (full || 1)
    body += text(left - 8, y + 12, cut(r.label, 24), { anchor: 'end' })
    body += rect(left, y + 3, width - left - right, lane - 7, COLOR.track, '', 3)
    body += rect(left, y + 3, Math.max(r.value > 0 ? 2 : 0, w), lane - 7, r.color, r.tip ?? `${r.label}: ${r.text}`, 3)
    body += text(width - right + 6, y + 12, r.text)
  })
  return svg(width, top + rows.length * lane + 4, body)
}


export function spendRows(s: Snapshot): { label: string; value: number; text: string; color: string }[] {
  const stages = Object.entries(s.spend ?? {})
    .map(([k, v]) => ({ label: `stage ${stageLabel(k)}`, value: (v.agents_usd ?? 0) + (v.hub_usd ?? 0) }))
    .filter(r => r.value > 0)
    .sort((a, b) => b.value - a.value)
    .slice(0, 5)
  const agents = s.agents
    .filter(a => (a.cost_usd ?? 0) > 0)
    .sort((a, b) => (b.cost_usd ?? 0) - (a.cost_usd ?? 0))
    .slice(0, 5)
    .map(a => ({ label: `${a.role} (${agentStage(a)})`, value: a.cost_usd ?? 0 }))
  return [
    ...stages.map(r => ({ ...r, text: usd(r.value), color: COLOR.started })),
    ...agents.map(r => ({ ...r, text: usd(r.value), color: COLOR.quiet })),
  ]
}

/** Outcomes per model: one stacked bar each (working, done, failed), the success rate as its text. */
export function modelsSvg(s: Snapshot, width = 470): string {
  const by = new Map<string, Agent[]>()
  for (const a of s.agents) {
    const m = `${a.engine === 'claude' ? '' : `${a.engine} `}${a.model || '?'}`
    by.set(m, [...(by.get(m) ?? []), a])
  }
  const rows = [...by.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, 6)
  if (!rows.length) return svg(width, 34, text(width / 2, 20, 'no agents yet', { anchor: 'middle' }))
  const left = 110
  const right = 96
  const lane = 18
  const max = Math.max(...rows.map(r => r[1].length))
  let body = ''
  rows.forEach(([m, as], i) => {
    const y = 4 + i * lane
    const parts: [string, number][] = [
      [COLOR.live, as.filter(a => a.alive).length],
      [COLOR.done, as.filter(a => a.state === 'done' || a.state === 'stopped').length],
      [COLOR.error, as.filter(a => a.state === 'error' || a.state === 'dead').length],
    ]
    const ended = (parts[1]?.[1] ?? 0) + (parts[2]?.[1] ?? 0)
    const rate = ended ? `${Math.round((100 * (parts[1]?.[1] ?? 0)) / ended)}% ok` : 'running'
    body += text(left - 8, y + 12, cut(m, 16), { anchor: 'end' })
    let x0 = left
    for (const [color, v] of parts) {
      if (!v) continue
      const w = ((width - left - right) * v) / max
      body += rect(x0, y + 3, w - 1, lane - 7, color, `${m}: ${v}`, 2)
      x0 += w
    }
    body += text(width - right + 6, y + 12, `${as.length} · ${rate}`)
  })
  return svg(width, 8 + rows.length * lane, body)
}

/** The plan windows (Claude 5 h and 7 d, Codex), each a bar of its use with the pace's expected mark where known. */
export function limitsSvg(s: Snapshot, width = 470): string {
  const rows: { label: string; used: number; expected: number | null; reset: number | null }[] = []
  for (const w of claudeWindows(s)) {
    const p = w.label === '7d' ? s.pace?.claude : undefined
    rows.push({ label: `Claude ${w.label}`, used: w.percent, expected: p?.expected ?? null, reset: w.resetsAt })
  }
  for (const [id, rec] of Object.entries(s.codex_limits)) {
    for (const w of codexWindows(rec.info)) {
      rows.push({ label: `${id === 'codex' ? 'Codex' : id} ${w.label}`, used: w.percent, expected: s.pace?.codex?.expected ?? null, reset: w.resetsAt })
    }
  }
  if (!rows.length) return svg(width, 34, text(width / 2, 20, 'no limit data in the agents’ logs yet', { anchor: 'middle' }))
  const left = 90
  const right = 130
  const lane = 22
  let body = ''
  rows.forEach((r, i) => {
    const y = 4 + i * lane
    const color = r.used >= 85 ? COLOR.error : r.used >= 60 ? COLOR.quiet : COLOR.live
    const W = width - left - right
    body += text(left - 8, y + 13, r.label, { anchor: 'end' })
    body += rect(left, y + 4, W, lane - 9, COLOR.track, '', 3)
    body += rect(left, y + 4, Math.max(r.used > 0 ? 2 : 0, (W * Math.min(100, r.used)) / 100), lane - 9, color, `${r.label}: ${r.used}% used`, 3)
    if (r.expected !== null) {
      const ex = left + (W * Math.min(100, Math.max(0, r.expected))) / 100
      body += `<line x1="${r1(ex)}" y1="${y + 1}" x2="${r1(ex)}" y2="${y + lane - 2}" stroke="${COLOR.axis}" stroke-width="2"><title>expected at this point of the window: ${Math.round(r.expected)}%</title></line>`
    }
    const reset = r.reset ? ` · reset ${hhmm(r.reset * 1000)}` : ''
    body += text(width - right + 6, y + 13, `${Math.round(r.used)}%${reset}`)
  })
  return svg(width, 8 + rows.length * lane, body)
}

/** Context fill of each working agent against its model's window. */
export function contextRows(s: Snapshot): { label: string; value: number; text: string; color: string }[] {
  return s.agents
    .filter(a => a.alive)
    .map(a => ({ a, p: ctxPercent(a) }))
    .filter((x): x is { a: Agent; p: number } => x.p !== null)
    .sort((x, y) => y.p - x.p)
    .slice(0, 8)
    .map(({ a, p }) => ({ label: a.role, value: p, text: `${p}% · ${kTokens(a.ctx_tokens ?? 0)}`, color: p >= 85 ? COLOR.error : p >= 60 ? COLOR.quiet : COLOR.live }))
}

/** Per stage: agents by state, last activity, idle; the rows of the stages table. */
export function stageRows(s: Snapshot): { key: string; name: string; live: number; done: number; failed: number; spend: string; activity: string; idle: boolean; goal: string }[] {
  const now = nowOf(s)
  const ids = s.stages.length ? s.stages : Object.keys(s.stage_info)
  return ids.map(id => {
    const as = s.agents.filter(a => a.stage === id)
    const info = s.stage_info[id]
    const last = parseTime(info?.last_activity_at)
    const sp = s.spend?.[id]
    return {
      key: id,
      name: stageLabel(id, info?.name),
      live: as.filter(a => a.alive).length,
      done: as.filter(a => a.state === 'done').length,
      failed: as.filter(a => a.state === 'error' || a.state === 'dead').length,
      spend: sp ? usd((sp.agents_usd ?? 0) + (sp.hub_usd ?? 0)) : '—',
      activity: last === null ? '—' : `${dur(now - last)} ago`,
      idle: info?.idle === true,
      goal: info?.goal ?? '',
    }
  })
}

// ---------------------------------------------------------------- limits ahead, spend per hour, resumes, tools,
//                                                                  failure causes, plan progress

/**
 * When each plan window runs out at the current pace (`limit_pace` `eta`), against its reset: before the reset is a
 * warning. Null where the CLI has no estimate.
 */
export function limitEta(s: Snapshot): { key: string; label: string; text: string; isBefore: boolean }[] {
  const out: { key: string; label: string; text: string; isBefore: boolean }[] = []
  for (const [engine, p] of Object.entries(s.pace ?? {})) {
    const name = engine === 'claude' ? 'Claude' : engine === 'codex' ? 'Codex' : engine
    if (p.used !== null && p.used >= 100) {
      out.push({ key: engine, label: name, text: `used up${p.resets_at ? `, resets ${dayTime(p.resets_at * 1000)}` : ''}`, isBefore: true })
      continue
    }
    if (p.eta === null) continue
    const before = p.resets_at !== null && p.eta < p.resets_at
    out.push({
      key: engine,
      label: name,
      text: before ? `runs out ${dayTime(p.eta * 1000)}, before the reset ${p.resets_at ? dayTime(p.resets_at * 1000) : ''}`.trim() : `lasts until the reset${p.resets_at ? ` ${dayTime(p.resets_at * 1000)}` : ''}`,
      isBefore: before,
    })
  }
  return out
}

function dayTime(t: number): string {
  const d = new Date(t)
  return `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')} ${hhmm(t)}`
}

/** Dollars per hour of the last 24 h (each run counted in the hour it started), with the total. */
export function costHourSvg(s: Snapshot, width = 470): string {
  const hours = s.stats?.hourly_cost ?? []
  if (!hours.length) return svg(width, 34, text(width / 2, 20, 'open the center a moment: spend per hour is on its way', { anchor: 'middle' }))
  const total = hours.reduce((t, h) => t + h.usd, 0)
  const top = 16
  const h = 120
  const left = 40
  const plotH = h - top - 20
  const max = Math.max(...hours.map(x => x.usd), 1e-9)
  const bw = (width - left - 6) / hours.length
  let body = `<line x1="${left}" y1="${top + plotH}" x2="${width - 4}" y2="${top + plotH}" stroke="${COLOR.grid}"/>` + text(left - 4, top + 8, usd(max), { anchor: 'end' }) + text(left - 4, top + plotH, '0', { anchor: 'end' })
  hours.forEach((x, i) => {
    const bh = (x.usd / max) * plotH
    if (x.usd > 0) body += rect(left + i * bw + 1, top + plotH - bh, bw - 2, bh, COLOR.quiet, `${hhmm(x.hour * 1000)}: ${usd(x.usd)}`, 1)
    if (i % 6 === 0) body += text(left + i * bw, h - 4, hhmm(x.hour * 1000))
  })
  body += text(width - 4, 10, `24 h: ${usd(total)}`, { anchor: 'end', weight: 600 })
  return svg(width, h, body)
}

/** The tools the agents called most, as bar rows. */
export function toolRows(s: Snapshot): { label: string; value: number; text: string; color: string }[] {
  const tools = s.stats?.tools ?? []
  const total = tools.reduce((t, x) => t + x.count, 0)
  return tools.slice(0, 10).map(t => ({ label: t.tool, value: t.count, text: `${t.count} · ${total ? Math.round((100 * t.count) / total) : 0}%`, color: COLOR.started }))
}

/** Runs and resumes: how many runs were resumes, why, and the agents resumed most. */
export function resumeRows(s: Snapshot): { label: string; value: number; text: string; color: string }[] {
  const r = s.stats?.resumes
  if (!r) return []
  return r.agents.slice(0, 6).map(a => ({ label: `${a.role} (${stageLabel(a.stage)})`, value: a.resumes, text: `${a.resumes}×`, color: COLOR.quiet }))
}

const CAUSES: [string, RegExp][] = [
  ['not signed in', /not logged in|please run \/login|unauthori[sz]ed|invalid api key|authentication/i],
  ['plan limit', /usage limit|rate.?limit|quota|limit reached|overloaded|429/i],
  ['budget', /budget|max_budget|spend cap/i],
  ['permission refused', /permission|denied|not allowed|disallowed/i],
  ['turn limit', /max.?turns|error_max_turns|turn limit/i],
  ['context full', /prompt is too long|context (window|length)|too many tokens/i],
  ['timeout', /time(d)? ?out|deadline/i],
  ['network', /network|ECONN|ENOTFOUND|socket|fetch failed|502|503/i],
  ['tests or build failed', /tests? fail|build fail|exit code [1-9]|FAILED/i],
  ['killed or died', /no process|killed|terminated|died|signal/i],
]

/** Why the failed and died agents failed, grouped by the cause their last line names, the most frequent first. */
export function failureCauses(s: Snapshot): { label: string; value: number; text: string; color: string; tip: string }[] {
  const by = new Map<string, string[]>()
  for (const a of s.agents) {
    if (a.state !== 'error' && a.state !== 'dead') continue
    const line = `${a.last_text} ${a.result?.text ?? ''} ${a.result?.subtype ?? ''}`
    const cause = CAUSES.find(([, re]) => re.test(line))?.[0] ?? (a.state === 'dead' ? 'killed or died' : 'other')
    by.set(cause, [...(by.get(cause) ?? []), a.role])
  }
  return [...by.entries()]
    .sort((x, y) => y[1].length - x[1].length)
    .map(([label, roles]) => ({ label, value: roles.length, text: String(roles.length), color: COLOR.error, tip: `${label}: ${[...new Set(roles)].slice(0, 6).join(', ')}` }))
}

const PLAN_ORDER: [string, string][] = [
  ['done', '#2e9e5b'], ['review', '#3b82f6'], ['active', '#d4a017'], ['open', '#d4a017'], ['planned', '#9aa0a6'],
  ['decision', '#a855f7'], ['blocked', '#d64545'], ['unknown', '#6b7280'],
]

/** Each stage's plan: one stacked bar of its items by status, done of total beside it, and where the list came from. */
export function progressSvg(s: Snapshot, width = 960): string {
  const rows = Object.entries(s.stats?.progress ?? {}).filter(([, p]) => p.total > 0).slice(0, 10)
  if (!rows.length) return svg(width, 40, text(width / 2, 24, 'no plan yet: a progress report (skill progress-report) or tasks in the outcome ledger fill this', { anchor: 'middle' }))
  const left = 170
  const right = 250
  const lane = 22
  let body = ''
  rows.forEach(([id, p], i) => {
    const y = 4 + i * lane
    const W = width - left - right
    body += text(left - 8, y + 13, cut(stageLabel(id), 26), { anchor: 'end' })
    body += rect(left, y + 4, W, lane - 9, COLOR.track, '', 3)
    let x0 = left
    for (const [status, color] of PLAN_ORDER) {
      const n = p.counts[status] ?? 0
      if (!n) continue
      const w = (W * n) / p.total
      body += rect(x0, y + 4, w, lane - 9, color, `${status}: ${n}`, 2)
      x0 += w
    }
    const pct = Math.round((100 * p.done) / p.total)
    body += text(width - right + 8, y + 13, `${p.done}/${p.total} done · ${pct}% · ${p.source}`)
  })
  let lx = left
  const ly = 4 + rows.length * lane + 6
  for (const [status, color] of PLAN_ORDER) {
    if (!rows.some(([, p]) => (p.counts[status] ?? 0) > 0)) continue
    body += rect(lx, ly, 8, 8, color) + text(lx + 12, ly + 8, status)
    lx += 16 + status.length * 7
  }
  return svg(width, ly + 14, body)
}
