// The readable source (Source view, Readable mode): a program's functions in source order,
// one column. Code lines stay code (indentation, syntax colors, line numbers). A region is a
// fold row with its summary. A loop or closure keeps its header and closing lines, with its
// facts as badges on the header. An invoke becomes a card (op, PE, badges, tasks; version,
// dst, mask, deps with their producers, args), a wait a pill with its key. A value that the
// build could not know shows the code of its field.
import type { ReactNode } from 'react'
import { SOURCE_OP_SLOT } from '../timeline/colors'
import { count, versionText } from '../ui/format'
import type { MapProgram, Producer, TaskGroup } from './links'
import { address, code, ranTrips, tokenSpans, tripsButton, tripTable, unknownValue, type Hover } from './parts'
import type { RunView, SpawnRun } from './runvalues'
import type { Token } from './rust'
import type { FieldRow } from './structs'
import {
  f32Of, firstValue, flagsOf, isPerTrip, kernelOf, mapTrips, seenCalls, tripEntries, type DepIndex, type DepLink, type Field,
  type Item, type Kernel, type Node, type Program, type Trips,
} from './srcmap'

/** The color of an op (the timeline's opcode colors, plus join and spawn). */
export const opColor = (op: string | undefined) => {
  const slot = SOURCE_OP_SLOT[op ?? ''] ?? 8
  return slot === 8 ? 'var(--series-other)' : `var(--series-${slot + 1})`
}

/** The trace's view of the program shown (a matched program instance): an item's tasks and
 * the producers of an invoke's dependency. */
export interface CardLinks {
  tasks: (n: Node) => number[]
  producers: (n: Node, k: number) => Producer[]
  /** the item's tasks by call line and by the statement that spawned their program start */
  groups: (n: Node) => { byCall: TaskGroup[]; byStart: TaskGroup[] }
  /** a call item: the tasks that came through it, and the helper or closure it calls */
  viaCall: (n: Node) => number[]
  callee: (n: Node) => Node | null
  /** the region around a line (its marker text) */
  region: (line: number) => string | null
  /** an invoke's tasks by op and PE kind (the op of an item the build did not reach) */
  opsOf: (n: Node) => { op: string; pe: string; tasks: number }[]
  /** the program has tasks in the trace (it ran) */
  programRan: boolean
}

/** The versions of a run range text (runvalues.ts rangeText of versions: plain numbers) as
 * epoch and count ("e17 v16 … e17 v20 (5 values)"). */
const withVersionWords = (text: string) => text.replace(/(?<![\w.×])(\d+)(?= ×| …| \(|\)|,|$)/g, (_, v: string) => versionText(Number(v)))

/** "1 task", "12k tasks". */
const tasksLabel = (n: number) => `${count(n)} ${n === 1 ? 'task' : 'tasks'}`

/** The most characters of a region's text in a call marker. */
const MARKER_REGION_CHARS = 40

/** A call item's marker: what it calls (a link to it); for a call made in inlined functions,
 * the innermost one, the line of the call there and its region; the tasks that came through
 * it (a click puts them into the focus). */
export function CallMarker({ call, links, onSelect, focus }: { call: Node; links: CardLinks | null; onSelect: (n: Node) => void;
  focus: (target: { tasks: number[] }, additive: boolean) => void }) {
  const target = links?.callee(call) ?? null
  const via = links?.viaCall(call) ?? []
  const name = call.item.function ?? target?.item.name ?? 'closure'
  const f = call.item.inlined?.[call.item.inlined.length - 1]
  const region = f ? links?.region(f.line) ?? null : null
  const short = region && region.length > MARKER_REGION_CHARS ? `${region.slice(0, MARKER_REGION_CHARS - 1)}…` : region
  return (
    <span className="rd-call-marker" data-id={call.id} title={region ?? undefined}>
      <button className="link" onClick={(e) => { e.stopPropagation(); if (target) onSelect(target) }}>
        → {name}{f ? ` · ${f.function} ${f.line}` : ''}{short ? ` (${short})` : ''}
      </button>
      {call.item.tail && <span className="badge muted">tail</span>}
      {via.length > 0 && <button className="link src-tasks" onClick={(e) => { e.stopPropagation(); focus({ tasks: via }, e.shiftKey) }}>{tasksLabel(via.length)}</button>}
    </span>
  )
}

/** An invoke or wait item made in inlined functions, at its line there: what it is, the
 * innermost function and line, and its tasks; a click selects its card. */
export function ItemMarker({ node, links, onSelect, focus }: { node: Node; links: CardLinks | null; onSelect: (n: Node) => void;
  focus: (target: { node: Node }, additive: boolean) => void }) {
  const tasks = links?.tasks(node) ?? []
  const op = node.item.op ?? (links?.opsOf(node).map((o) => o.op).join(', ') || 'op unknown')
  const what = node.item.kind === 'wait' ? 'wait' : `invoke ${op}`
  return (
    <span className="rd-call-marker" data-id={node.id}>
      <button className="link" onClick={(e) => { e.stopPropagation(); onSelect(node) }}>→ {what} · line {node.item.lines[0]}</button>
      {tasks.length > 0 && <button className="link src-tasks" onClick={(e) => { e.stopPropagation(); focus({ node }, e.shiftKey) }}>{tasksLabel(tasks.length)}</button>}
    </span>
  )
}

/** The marker of an item made in inlined functions: a call's, else an invoke's or a wait's. */
export function InlinedMarker({ node, links, onSelect, focus }: { node: Node; links: CardLinks | null; onSelect: (n: Node) => void;
  focus: (target: { node: Node } | { tasks: number[] }, additive: boolean) => void }) {
  return node.item.kind === 'call'
    ? <CallMarker call={node} links={links} onSelect={onSelect} focus={focus} />
    : <ItemMarker node={node} links={links} onSelect={onSelect} focus={focus} />
}

export interface ReadableProps {
  program: Program
  /** the map's Muon kernel registry (names of `kernel` values, the fields of kernel_args) */
  kernels?: Kernel[]
  roots: Node[]
  lines: Token[][]
  file: number
  deps: DepIndex
  /** the focus items of this program: set by a gesture (selected), derived (highlight) */
  selected: ReadonlySet<string>
  highlight: ReadonlySet<string>
  isOpen: (key: string, dflt: boolean) => boolean
  toggle: (key: string, dflt: boolean) => void
  /** an item clicked (with the event: an invoke or wait card) or shown by a link */
  onSelect: (n: Node, e?: React.MouseEvent) => void
  /** a producer's card (in this program or another) */
  onProducer: (p: Producer) => void
  links: CardLinks | null
  /** the run values of the cards (a trace with descs and waits, its program matched); null:
   * the map's values */
  run?: RunView | null
  /** the calls, invokes and waits made in inlined functions at a line of a file (their
   * markers; srcmap.ts inlinedItemsOf) */
  inlined: (file: number, line: number) => Node[]
  /** an item into the focus (`mp`: of another program), or tasks without an item;
   * `additive` adds or removes it */
  focus: (target: { node: Node; mp?: MapProgram } | { tasks: number[] }, additive: boolean) => void
  goProgram: (name: string) => void
  /** shows a line of the file (its regions opened) and marks it */
  goLine: (line: number) => void
  /** shows a line of a file of the map (an inlined frame of an item) and marks it */
  goFrame: (file: number, line: number) => void
  /** the line marked by goLine */
  markLine: number | null
  hover: Hover
  clear: () => void
}

/** Whether an item holds an invoke or a wait (a region with one is open by default). */
const active = (n: Node): boolean => n.item.kind === 'invoke' || n.item.kind === 'wait' || n.children.some(active)

/** The fold keys: region, card source, deps, args, trip table. */
export const regionKey = (n: Node) => `r:${n.id}`

export function Readable(p: ReadableProps) {
  const { lines, file, deps, isOpen, toggle, hover, clear } = p
  /** An item as the card shows it: with the run's values, else the map's. */
  const itemOf = (n: Node): Item => p.run?.item(n) ?? n.item
  const text = (l: number) => lines[l - 1]
  const indentOf = (l: number) => {
    const raw = (text(l) ?? []).map((t) => t.text).join('')
    const m = /^[ \t]*/.exec(raw)?.[0] ?? ''
    return m.replace(/\t/g, '    ').length
  }
  const rows: ReactNode[] = []
  // Open regions around the rows: their content is indented under the fold row.
  let nest = 0
  const NEST_CH = 2
  // A line drawn twice (a code line of two containers) gets a key of its own: with equal keys,
  // React keeps rows of the program shown before.
  const keys = new Map<string, number>()
  const row = (key: string, line: number | null, body: ReactNode, cls = '', indent = 0, extra?: Partial<React.HTMLAttributes<HTMLDivElement>>) => {
    const pad = indent + nest * NEST_CH
    const seen = keys.get(key) ?? 0
    keys.set(key, seen + 1)
    if (seen) key = `${key}#${seen}`
    rows.push(
      <div key={key} className={`rd-row ${cls}`.trim()} data-line={line ?? undefined} {...extra}>
        <span className="rd-ln">{line ?? ''}</span>
        <div className="rd-body" style={pad ? { paddingLeft: `${pad}ch` } : undefined}>{body}</div>
      </div>,
    )
  }
  // The closures' calling lines: line -> (closure, its calls from that line).
  const callers = new Map<number, { node: Node; calls: number[] }[]>()
  const visit = (n: Node) => {
    n.item.call_lines?.forEach((l, i) => {
      if (l === null || n.item.file !== file) return
      const at = callers.get(l) ?? []
      const e = at.find((x) => x.node === n)
      if (e) e.calls.push(i)
      else at.push({ node: n, calls: [i] })
      callers.set(l, at)
    })
    n.children.forEach(visit)
  }
  p.roots.forEach(visit)
  /** "27 calls: 1, 5, 9, … 105": the first few calls and the last. */
  const callIndices = (calls: number[]) => (calls.length > 4 ? `${calls.slice(0, 3).join(', ')}, … ${calls[calls.length - 1]}` : calls.join(', '))
  const callsLabel = (calls: number[]) => `${count(calls.length)} ${calls.length === 1 ? 'call' : 'calls'}`
  // the calls, invokes and waits made at a line of an inlined function (its source shows
  // the statement there)
  const inlinedAt = (l: number) => p.inlined(file, l)
    .map((c) => <InlinedMarker key={`i${c.id}`} node={c} links={p.links} onSelect={p.onSelect} focus={p.focus} />)
  const codeLine = (l: number, badges?: ReactNode, selected?: Node, calls?: ReactNode) =>
    row(`l${l}`, l, <>
      <code className="rd-src">{tokenSpans(text(l) ?? [])}</code>{badges}{inlinedAt(l)}
      {calls ?? callers.get(l)?.map((c) => (
        <button key={c.node.id} className="link rd-call-marker" onClick={(e) => { e.stopPropagation(); p.onSelect(c.node) }}>
          → {c.node.item.name ?? 'closure'} · {callsLabel(c.calls)}
        </button>
      ))}
    </>, ['rd-code-line', p.markLine === l ? 'marked' : '', selected && p.selected.has(selected.id) ? 'selected' : ''].join(' ').trim(),
    0, selected ? { 'data-id': selected.id } as never : undefined)

  // ---- values ------------------------------------------------------------------------------
  const exprOrUnknown = (expr: string | null | undefined): ReactNode =>
    expr && expr !== '(default)' ? code(expr) : <span className="src-unknown">?</span>
  /** dst text without its version and mask (they have lines of their own) */
  const bare = (t: string) => t.replace(/\s*@v\S+/, '').replace(/\s*mask \S+/, '')

  /** A field's value: known, the first trip and "× n", else the code of its expression. */
  const value = (f: Field, tkey: string, strip = false): ReactNode => {
    const v = f.value
    const shown = (t: string) => (strip ? bare(t) : t)
    // unknown: on the text shown (a dst whose only unknown part is its version is known)
    const unknown = (t: string | null) => unknownValue(t === null ? null : shown(t))
    if (isPerTrip(v)) {
      const entries = tripEntries<string>(v)
      if (entries.every((e) => unknown(e.value))) return exprOrUnknown(f.expr)
      const first = entries.find((e) => !unknown(e.value)) ?? entries[0]
      return <>{address(f, shown(first.value as string), first.idx, hover, clear)}{tripsButton(v, () => toggle(tkey, false))}</>
    }
    if (unknown(v as string | null)) return exprOrUnknown(f.expr)
    return address(f, shown(v as string), [], hover, clear)
  }

  /** The rows of a trip table for an item inside closures: "call i · line N". */
  let levels: Node[] = []
  /** the item whose fields are rendered (its keys resolve to producers in its own loops) */
  let current: Node | undefined
  const tripLabel = (level: number, i: number): string => {
    if (p.run && current) return p.run.taskLabel(current, i)
    const lv = levels[level]
    const line = lv?.item.call_lines?.[i]
    return lv?.item.kind === 'closure' && line !== undefined && line !== null ? `call ${i} · line ${line}` : String(i)
  }
  /** The trip table of a field (with the static link of each trip for a key). */
  const tableOf = (f: Field, isKey: boolean, strip = false): ReactNode => {
    const links = isKey ? new Map(deps.resolve(f, current).map((l) => [l.idx.join(','), l.link])) : null
    return tripTable(f.value as Trips<string>, (e) => (
      <>
        {e.value === null ? <span className="src-unknown">not run</span> : address(f, strip ? bare(e.value) : e.value, e.idx, hover, clear)}
        {links?.get(e.idx.join(',')) && <> {staticLink(links.get(e.idx.join(',')) as DepLink, e.idx, true)}</>}
      </>
    ), !links, tripLabel)
  }

  // ---- producers ---------------------------------------------------------------------------
  const producerButton = (key: string, label: ReactNode, onSelect: () => void, tasks: number[] | null,
    item: { node: Node; mp?: MapProgram } | null) => (
    <button key={key} className="link rd-producer" onClick={(e) => {
      e.stopPropagation()
      if (e.shiftKey && (item || tasks)) p.focus(item ?? { tasks: tasks as number[] }, true)
      else onSelect()
    }} onMouseEnter={(e) => tasks && hover(e, { title: 'producer', sections: [{ kind: 'note', text: 'click: its card · shift+click: add it to the selection' }] })}
      onMouseLeave={clear}>
      {label}{tasks ? <span className="rd-count"> · {tasksLabel(tasks.length)}</span> : null}
    </button>
  )
  const nodeLabel = (n: Node) => <>← {n.item.op ?? n.item.kind} line {n.item.lines[0]}</>
  const trip = (idx: number[]) => `trip ${idx.join(', ')}`
  const same = (x: number[], y: number[]) => x.join(',') === y.join(',')
  /** The static link of a key: the invoke whose dst holds it (and its tasks with a trace),
   * with the producer's trip: "same trip" when it is the key's trip (`keyIdx`), "trip i →
   * trip j" when it differs, "trip j" for a key without trips. In a trip table row
   * (`inRow`), the same trip goes without a word. */
  const staticLink = (link: DepLink, keyIdx: number[] | null, inRow = false): ReactNode => {
    let suffix = ''
    if (keyIdx === null || link.idx.length < keyIdx.length) {
      // a key outside loops, or a producer in fewer loops (an outer loop): its own trip only
      suffix = link.idx.length ? ` · ${trip(link.idx)}` : ''
    } else if (same(keyIdx, link.idx)) suffix = inRow ? '' : ' · same trip'
    else suffix = inRow ? ` · ${trip(link.idx)}` : ` · ${trip(keyIdx)} → ${trip(link.idx)}`
    return producerButton(`s${link.node.id}`, <>{nodeLabel(link.node)}{suffix}</>,
      () => { p.onSelect(link.node); p.focus({ node: link.node }, false) }, p.links ? p.links.tasks(link.node) : null, { node: link.node })
  }
  /** The static link of a key on its line. A per-trip key: "same trip" when every trip's
   * producer is in the same trip, else the first trip that differs (the trip table lists all). */
  const firstStatic = (f: Field): ReactNode => {
    const links = deps.resolve(f, current).filter((l) => l.link)
    if (!links.length) return null
    if (!isPerTrip(f.value)) return staticLink(links[0].link as DepLink, null)
    const differ = links.find((l) => !same(l.idx, (l.link as DepLink).idx))
    return differ ? staticLink(differ.link as DepLink, differ.idx) : staticLink(links[0].link as DepLink, links[0].idx)
  }
  /** The producers of dependency k: from the trace when it has them, else the static link. */
  const producers = (n: Node, f: Field, k: number): ReactNode => {
    const fromTrace = p.links?.producers(n, k) ?? []
    if (!fromTrace.length) return firstStatic(f)
    return fromTrace.map((pr, j) => producerButton(`p${j}`,
      pr.node ? nodeLabel(pr.node) : <>← {pr.program}{pr.pc !== null ? ` pc 0x${pr.pc.toString(16)}` : ''}</>,
      () => p.onProducer(pr), pr.tasks, pr.node && pr.mp ? { node: pr.node, mp: pr.mp } : null))
  }

  // ---- items -------------------------------------------------------------------------------
  const badges = (n: Node): ReactNode[] => {
    const it = itemOf(n)
    const out: ReactNode[] = []
    if (it.untracked) out.push(<span key="u" className="badge">untracked</span>)
    if (it.uncertain) out.push(<span key="c" className="badge warn">uncertain</span>)
    // Not reached by the dry run (pc null) and no task placed on it: "not reached" for an
    // invoke of a program that ran (its tasks are in the trace, this invoke's are not); else
    // (a wait: the trace has nothing that ties a wait to its item; no trace) the dry run
    // alone says nothing of it.
    if ((it.kind === 'invoke' || it.kind === 'wait') && it.pc === null && !p.links?.tasks(n).length && !p.run?.waits(n)) {
      if (it.kind === 'invoke' && p.links?.programRan) out.push(<span key="n" className="badge muted">not reached</span>)
      else {
        out.push(
          <span key="n" className="badge muted" onMouseLeave={clear}
            onMouseEnter={(e) => hover(e, { title: 'not in dry run', sections: [{ kind: 'note', text: "the build's dry run did not reach this item; values unknown" }] })}>
            not in dry run
          </span>,
        )
      }
    }
    return out
  }
  /** The groups of an item's tasks (by call line, by the statement that spawned their
   * program start), one row each when there is more than one group: a click puts a group's
   * tasks into the focus. */
  const groupRows = (n: Node): ReactNode => {
    if (!p.links) return null
    const { byCall, byStart } = p.links.groups(n)
    // a group: its line and that line's source text; the region around it in the tooltip, and
    // also shown when the groups' source texts are all the same and each group has a region
    // of its own (the calls of one statement, made in an inlined function)
    const groupRow = (name: string, groups: TaskGroup[]) => {
      if (!groups.length) return null
      const regions = new Set(groups.map((g) => g.label))
      const sameSource = new Set(groups.map((g) => g.source)).size === 1 && regions.size === groups.length && !regions.has(null)
      const short = (r: string) => (r.length > MARKER_REGION_CHARS ? `${r.slice(0, MARKER_REGION_CHARS - 1)}…` : r)
      return (
        <div className="rd-groups" key={name}>
          <span className="rd-groups-name">{name}</span>
          {groups.map((g) => (
            <button key={g.key} className="link rd-group" title={g.label ?? undefined}
              onClick={(e) => { e.stopPropagation(); p.focus({ tasks: g.tasks }, e.shiftKey) }}>
              {g.lines.length ? `line ${g.lines.join(' → ')}` : 'line ?'}
              {g.source && <code className="rd-group-src">{g.source}</code>}
              {sameSource && g.label && <span className="rd-group-region"> ({short(g.label)})</span>}
              <span className="rd-group-n">{count(g.tasks.length)}</span>
            </button>
          ))}
        </div>
      )
    }
    const rows = [groupRow('by call', byCall), groupRow('by start', byStart)].filter(Boolean)
    return rows.length ? <div className="rd-group-rows">{rows}</div> : null
  }
  const taskCount = (n: Node): ReactNode => {
    if (!p.links) return null
    const tasks = p.links.tasks(n)
    if (!tasks.length) return n.item.kind === 'invoke' && n.item.pc !== null ? <span className="src-times src-tasks">0 tasks</span> : null
    return (
      <button className="link src-tasks" onClick={(e) => { e.stopPropagation(); p.focus({ node: n }, e.shiftKey) }}>{tasksLabel(tasks.length)}</button>
    )
  }
  const perTrip = (v: Trips<string> | undefined): ReactNode => {
    if (v === undefined || v === null) return null
    if (!isPerTrip(v)) return v as string
    return <>{firstValue(v) ?? '?'} <span className="src-times">× {count(ranTrips(v))}</span></>
  }
  const sourceToggle = (n: Node, raw: boolean) => (
    <button className={raw ? 'rd-toggle active' : 'rd-toggle'} aria-label={raw ? 'show the card' : 'show the source lines'}
      onClick={(e) => { e.stopPropagation(); toggle(`c:${n.id}`, false) }}
      onMouseEnter={(e) => hover(e, { title: raw ? 'Show the card' : 'Show the source lines', sections: [] })} onMouseLeave={clear}>
      <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"
        strokeLinejoin="round" aria-hidden="true"><path d="M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5" /></svg>
    </button>
  )
  const cls = (n: Node, base: string) => [base, p.selected.has(n.id) ? 'selected' : '', p.highlight.has(n.id) ? 'linked' : ''].join(' ').trim()
  /** A name = value line of a card, and its trip table when open. */
  const fieldLines = (out: ReactNode[], name: string, f: Field | null, key: string, body: ReactNode,
    opts: { isKey?: boolean; strip?: boolean; dim?: boolean; tip?: string } = {}) => {
    const tip = opts.tip
    out.push(
      <div key={key} className={opts.dim ? 'rd-field dim' : 'rd-field'}>
        <span className="rd-name" onMouseEnter={tip ? (e) => hover(e, { title: name, sections: [{ kind: 'note', text: tip }] }) : undefined}
          onMouseLeave={tip ? clear : undefined}>{name}</span>
        <span className="rd-eq">=</span><span className="rd-value">{body}</span>
      </div>,
    )
    if (f && isPerTrip(f.value) && isOpen(`t:${key}`, false)) out.push(<div key={`${key}-t`} className="rd-field-table">{tableOf(f, !!opts.isKey, opts.strip)}</div>)
  }

  /** The op of an invoke, colored; an op the build does not know (an instruction group the
   * dry run never reached): a neutral chip. */
  const opChip = (op: string | null | undefined): ReactNode => (op
    ? <span className="src-op" style={{ background: opColor(op) }}>{op}</span>
    : <span className="badge muted">op unknown</span>)
  /** An invoke's op; when the build did not reach it (op null) but tasks are placed on it,
   * their ops and PE kinds (with task counts when there is more than one), marked "from
   * trace". */
  const opHead = (n: Node): ReactNode => {
    const op = itemOf(n).op
    if (op || !p.links) return opChip(op)
    const ops = p.links.opsOf(n)
    if (!ops.length) return opChip(null)
    return (
      <>
        {ops.map((o) => (
          <span key={`${o.op}|${o.pe}`} className="src-from-trace">
            {opChip(o.op)}<span className="src-pe">{o.pe}</span>{ops.length > 1 && <span className="src-times">{count(o.tasks)}</span>}
          </span>
        ))}
        <span className="badge muted" onMouseEnter={(e) => hover(e, { title: 'from trace', sections: [{ kind: 'note', text: 'the build did not reach this invoke; op from the placed tasks' }] })}
          onMouseLeave={clear}>from trace</span>
      </>
    )
  }
  /** The inlined frames of an invoke or wait, outermost first: "cta 303 › Sm::matmul 383";
   * a frame opens its file at its line. */
  const frameChain = (n: Node, block: boolean): ReactNode => {
    const frames = n.item.inlined
    if (!frames?.length || (n.item.kind !== 'invoke' && n.item.kind !== 'wait')) return null
    const body = frames.map((f, k) => (
      <span key={k}>{k > 0 && <span className="rd-frame-sep"> › </span>}
        <button className="link" onClick={(e) => { e.stopPropagation(); p.goFrame(f.file, f.line) }}>{f.function} {f.line}</button>
      </span>
    ))
    return block ? <div className="rd-frames">{body}</div> : <span className="rd-frames">{body}</span>
  }
  /** A Muon task's argument block (kernel_args, source-map.md "Muon kernels"): a fold
   * "kernel arguments" with the kernel's name, and a warn badge when the descriptor's
   * args_bytes is not the kernel's bytes; per field its name (the registry's meaning in the
   * tooltip), expression (dimmed when "(default)") and value: an f32 as a float, `flags`
   * with the names of its set bits, "—" for a field past args_bytes; an item the dry run did
   * not reach shows the expressions alone. */
  const kernelArgs = (fields: ReactNode[], n: Node) => {
    const it = itemOf(n)
    const entries = Object.entries(it.kernel_args ?? {})
    if (!entries.length) return
    const d = it.descriptor
    const id = d?.args.kernel ? firstValue(d.args.kernel.value) : null
    const names = new Set(entries.map(([k]) => k))
    // the run's kernel id, else the kernel that the source names (version 3), else the one
    // whose fields are the item's
    const kernel = kernelOf(p.kernels, id) ?? (it.kernel ? p.kernels?.find((kk) => kk.name === it.kernel) : undefined)
      ?? p.kernels?.find((kk) => kk.fields.length === names.size && kk.fields.every((f) => names.has(f.name)))
    const ab = d?.args.args_bytes ? firstValue(d.args.args_bytes.value) : null
    const mismatch = kernel !== undefined && ab !== null && Number(ab) !== kernel.bytes
    const open = isOpen(`K:${n.id}`, false)
    fields.push(
      <div key={`${n.id}|kargs`} className="rd-field">
        <span className="rd-name"><button className="rd-fold" onClick={(e) => { e.stopPropagation(); toggle(`K:${n.id}`, false) }}>{open ? '▾' : '▸'}</button>kernel arguments</span>
        <span className="rd-eq" />
        <span className="rd-value rd-dim">{entries.length}{kernel && <> · {kernel.name}</>}
          {mismatch && <span className="badge warn rd-kargs-warn">args_bytes {ab}, kernel expects 0x{kernel.bytes.toString(16)}</span>}</span>
      </div>,
    )
    if (!open) return
    // version 3 has no dry run (no pc): an empty value shows the expression alone
    const reached = it.pc !== null && it.pc !== undefined
    for (const [k, f] of entries) {
      const def = kernel?.fields.find((x) => x.name === k)
      // run values come formatted (runvalues.ts); the map's values are bits and numbers
      const shown: Field = p.run ? f : def?.type === 'f32' ? { ...f, value: mapTrips(f.value, f32Of) }
        : k === 'flags' ? { ...f, value: mapTrips(f.value, (v) => flagsOf(v, kernel?.flags)) } : f
      const empty = tripEntries<string>(f.value).every((e) => e.value === null)
      const val = empty ? (reached ? <span className="src-unknown">—</span> : null) : value(shown, `t:${n.id}|karg.${k}`)
      const expr = f.expr === null ? null : <span className={f.expr === '(default)' ? 'rd-kexpr rd-dim' : 'rd-kexpr'}>{code(f.expr)}</span>
      fieldLines(fields, k, empty ? null : shown, `${n.id}|karg.${k}`, <>{expr}{expr && val !== null && <span className="rd-karrow"> → </span>}{val}</>,
        { dim: f.expr === '(default)', tip: def ? `${def.type}, offset ${def.offset}${def.meaning ? `: ${def.meaning}` : ''}` : undefined })
    }
  }

  /** A wait item's waits in the run: their count, the stall (cycles from the wait to its
   * release, summed) and the open ones; the producers' tasks (a click puts them into the
   * focus). */
  const waitRun = (n: Node): ReactNode => {
    const w = p.run?.waits(n)
    if (!w) return null
    return (
      <span className="src-times">
        {count(w.count)} {w.count === 1 ? 'wait' : 'waits'} · stall {count(w.stall)} cycles{w.open ? ` · ${count(w.open)} open` : ''}
        {w.producers.length > 0 && (
          <button className="link rd-producer" onClick={(e) => { e.stopPropagation(); p.focus({ tasks: w.producers }, e.shiftKey) }}>
            ← producers · {tasksLabel(w.producers.length)}
          </button>
        )}
      </span>
    )
  }

  /** A spawn's argument structs from the run (spawn_args), one fold per started program
   * (`k`: the group's index when there are several): the struct's fields by the map's
   * layout (version 3), its single field (version 2 with one field), or 8-byte hex words;
   * nested structs and arrays fold, an array past 16 elements folds the rest; a field past
   * the bytes in the trace shows "—". A top-level field shows the map's expression. */
  const spawnArgs = (fields: ReactNode[], n: Node, it: Item, s: SpawnRun, k: number | null) => {
    // a group of a spawn that started several programs has keys of its own
    const gk = k === null ? '' : `#${k}`
    const program = s.program ?? it.program ?? null
    // the map's expressions belong to the map's program
    const exprs = !it.program || program === it.program
    const open = isOpen(`g:${n.id}${gk}`, false)
    const how = s.how === 'hex' ? 'hex words' : s.how === 'single' ? 'one field' : 'by type'
    fields.push(
      <div key={`${n.id}|child${gk}`} className="rd-field">
        <span className="rd-name"><button className="rd-fold" onClick={(e) => { e.stopPropagation(); toggle(`g:${n.id}${gk}`, false) }}>{open ? '▾' : '▸'}</button>
          child arguments ({program ?? 'the program'})</span>
        <span className="rd-eq" /><span className="rd-value rd-dim">{s.size} B{s.stored !== null ? ` (first ${s.stored} B in the trace)` : ''} · {how}{s.tasks > 1 || k !== null ? ` · ${tasksLabel(s.tasks)}` : ''}</span>
      </div>,
    )
    if (!open) return
    const rowsOf = (rows: FieldRow[], path: string, depth: number) => {
      for (const r of rows) {
        const key = `${n.id}|sa${gk}.${path}${r.name}`
        const nested = r.children !== undefined
        const fold = `G:${key}`
        const folded = nested && !isOpen(fold, false)
        const expr = depth === 0 && exprs ? it.child_args?.[r.name]?.expr ?? null : null
        const f: Field = { expr, value: r.value }
        const val = nested
          ? <span className="rd-dim">{r.type}</span>
          : r.value === null ? <span className="src-unknown">—</span> : value(f, `t:${key}`)
        const name = (
          <span style={depth ? { paddingLeft: `${depth * 2}ch` } : undefined}>
            {nested && <button className="rd-fold" onClick={(e) => { e.stopPropagation(); toggle(fold, false) }}>{folded ? '▸' : '▾'}</button>}
            {r.name}
          </span>
        )
        fields.push(
          <div key={key} className="rd-field">
            <span className="rd-name" onMouseLeave={clear}
              onMouseEnter={(e) => hover(e, { title: r.name, sections: [{ kind: 'note', text: `${r.type}, offset ${r.offset}, ${r.bytes} B${r.meaning ? `: ${r.meaning}` : ''}` }] })}>{name}</span>
            <span className="rd-eq">=</span>
            <span className="rd-value">{expr !== null && <><span className="rd-kexpr">{code(expr)}</span><span className="rd-karrow"> → </span></>}{val}</span>
          </div>,
        )
        if (nested && !folded) {
          rowsOf(r.children ?? [], `${path}${r.name}.`, depth + 1)
          if (r.hidden?.length) {
            const more = `H:${key}`
            const shown = isOpen(more, false)
            fields.push(
              <div key={`${key}|more`} className="rd-field">
                <span className="rd-name" style={{ paddingLeft: `${(depth + 1) * 2}ch` }}>
                  <button className="rd-fold" onClick={(e) => { e.stopPropagation(); toggle(more, false) }}>{shown ? '▾' : '▸'}</button>
                  {count(r.hidden.length)} more
                </span>
                <span className="rd-eq" /><span className="rd-value" />
              </div>,
            )
            if (shown) rowsOf(r.hidden, `${path}${r.name}.`, depth + 1)
          }
        }
      }
    }
    rowsOf(s.rows, '', 0)
    if (s.hidden.length) {
      const more = `H:${n.id}|sa${gk}`
      const shown = isOpen(more, false)
      fields.push(
        <div key={`${n.id}|sa${gk}|more`} className="rd-field">
          <span className="rd-name"><button className="rd-fold" onClick={(e) => { e.stopPropagation(); toggle(more, false) }}>{shown ? '▾' : '▸'}</button>
            {count(s.hidden.reduce((a, r) => a + r.bytes, 0))} B more</span>
          <span className="rd-eq" /><span className="rd-value" />
        </div>,
      )
      if (shown) rowsOf(s.hidden, '', 0)
    }
  }

  /** An invoke's card; `grouped`: one of several items of a statement, whose lines are drawn
   * once above the cards (its source toggle then shows the head only). */
  const card = (n: Node, grouped = false) => {
    const it = itemOf(n)
    levels = n.levels
    current = n
    const [a, b] = it.lines
    const raw = isOpen(`c:${n.id}`, false)
    const indent = indentOf(a)
    if (raw) {
      row(`c${n.id}h`, null, <span className="rd-raw-head">{sourceToggle(n, true)}{opHead(n)}</span>, cls(n, 'rd-raw'), indent,
        { 'data-id': n.id, onClick: (e: React.MouseEvent) => p.onSelect(n, e) } as never)
      if (!grouped) for (let l = a; l <= b; l++) codeLine(l)
      return
    }
    const d = it.descriptor
    const fields: ReactNode[] = []
    if (d) {
      const dst = d.dst
      if (dst.version !== undefined) {
        const v = dst.version
        const known = isPerTrip(v) ? tripEntries<number>(v).some((e) => e.value !== null) : v !== null
        // An unknown version (a range of another node: its owner assigns it) has no code.
        fieldLines(fields, 'version', null, `${n.id}|version`,
          known ? <>{isPerTrip(v) ? perTrip(mapTrips(v, versionText))
            : typeof v === 'string' ? withVersionWords(v) : versionText(v as number)}</> : <span className="src-unknown">?</span>)
      }
      // an item that the dry run never reached and whose build knows nothing of it (version 2:
      // op null): no dst row
      if (dst.expr !== null || dst.value !== null) fieldLines(fields, 'dst', dst, `${n.id}|dst`, value(dst, `t:${n.id}|dst`, true), { strip: true })
      // The mask (per trip in a loop): shown when it is not all ones.
      const masks = tripEntries<string>(dst.mask as Trips<string> | undefined).map((e) => e.value).filter((m) => m !== null)
      if (masks.some((m) => !/^0x[fF]+$/.test(m))) {
        const mask: Field = { expr: dst.expr, value: dst.mask as Trips<string> }
        fieldLines(fields, 'mask', mask, `${n.id}|mask`, value(mask, `t:${n.id}|mask`))
      }
      // deps_expr (version 3): the list as one expression of the source; its keys come from
      // the run
      const depsExpr = d.deps_expr?.expr ?? null
      if (d.deps.length || depsExpr !== null) {
        const open = d.deps.length > 0 && isOpen(`d:${n.id}`, false)
        fields.push(
          <div key={`${n.id}|deps`} className="rd-field">
            <span className="rd-name">{d.deps.length > 0 && <button className="rd-fold" onClick={(e) => { e.stopPropagation(); toggle(`d:${n.id}`, false) }}>{open ? '▾' : '▸'}</button>}deps</span>
            <span className="rd-eq">=</span>
            <span className="rd-value">
              {depsExpr !== null && <><span className="rd-kexpr">{code(depsExpr)}</span>{d.deps.length > 0 && <span className="rd-karrow"> → </span>}</>}
              {d.deps.length > 0 && <>[{d.deps.length}]{!open && d.deps.length === 1 && <> {producers(n, d.deps[0], 0)}</>}</>}
            </span>
          </div>,
        )
        if (open) {
          d.deps.forEach((f, k) => fieldLines(fields, `deps[${k}]`, f, `${n.id}|deps${k}`,
            <>{value(f, `t:${n.id}|deps${k}`)} {producers(n, f, k)}</>, { isKey: true }))
        }
      }
      const args = Object.entries(d.args)
      if (args.length) {
        const open = isOpen(`a:${n.id}`, false)
        fields.push(
          <div key={`${n.id}|args`} className="rd-field">
            <span className="rd-name"><button className="rd-fold" onClick={(e) => { e.stopPropagation(); toggle(`a:${n.id}`, false) }}>{open ? '▾' : '▸'}</button>descriptor arguments</span>
            <span className="rd-eq" /><span className="rd-value rd-dim">{args.length}</span>
          </div>,
        )
        if (open) {
          for (const [k, f] of args) {
            // a Muon task's kernel: its name from the registry ("epilogue (2)"), each trip's
            const named = k === 'kernel' && p.kernels?.length
              ? { ...f, value: mapTrips(f.value, (v) => { const kk = kernelOf(p.kernels, v); return kk ? `${kk.name} (${v})` : v }) }
              : null
            const summaries = named ? [...new Set(tripEntries<string>(f.value).map((e) => kernelOf(p.kernels, e.value)).filter((kk) => kk !== undefined)
              .map((kk) => `${kk.name}: ${kk.summary ?? ''}`))].join('\n') : ''
            fieldLines(fields, k, named ?? f, `${n.id}|arg.${k}`, value(named ?? f, `t:${n.id}|arg.${k}`),
              { dim: f.expr === '(default)', tip: summaries || undefined })
          }
        }
      }
      kernelArgs(fields, n)
    }
    // A spawn: the started program's arguments, by field of its args struct; from the run's
    // bytes when the trace has them.
    const childArgs = Object.entries(it.child_args ?? {})
    const spawn = p.run?.spawn(n) ?? null
    if (spawn) spawn.forEach((g, k) => spawnArgs(fields, n, it, g, spawn.length > 1 ? k : null))
    else if (childArgs.length) {
      const open = isOpen(`g:${n.id}`, false)
      fields.push(
        <div key={`${n.id}|child`} className="rd-field">
          <span className="rd-name"><button className="rd-fold" onClick={(e) => { e.stopPropagation(); toggle(`g:${n.id}`, false) }}>{open ? '▾' : '▸'}</button>
            child arguments ({it.program ?? 'the program'})</span>
          <span className="rd-eq" /><span className="rd-value rd-dim">{childArgs.length}</span>
        </div>,
      )
      if (open) for (const [k, f] of childArgs) fieldLines(fields, k, f, `${n.id}|child.${k}`, value(f, `t:${n.id}|child.${k}`))
    }
    row(`c${n.id}`, a, (
      <div className={cls(n, 'rd-card')} data-id={n.id} onClick={(e) => p.onSelect(n, e)}>
        <div className="rd-card-head">
          {opHead(n)}
          {it.pe !== null && it.pe !== undefined && <span className="src-pe">{perTrip(it.pe)}</span>}
          {badges(n)}
          {taskCount(n)}
          {it.program && <button className="link src-program" onClick={(e) => { e.stopPropagation(); p.goProgram(it.program as string) }}>→ {it.program}</button>}
          {it.child !== undefined && it.child !== null && <span className="src-pe">on {perTrip(it.child)}</span>}
          <span className="spacer" />
          {sourceToggle(n, false)}
        </div>
        {frameChain(n, true)}
        {groupRows(n)}
        {fields.length > 0 && <div className="rd-fields">{fields}</div>}
      </div>
    ), '', indent)
  }

  const wait = (n: Node, grouped = false) => {
    const it = itemOf(n)
    const [a, b] = it.lines
    const raw = isOpen(`c:${n.id}`, false)
    const indent = indentOf(a)
    if (raw) {
      row(`w${n.id}h`, null, <span className="rd-raw-head">{sourceToggle(n, true)}<span className="rd-wait">wait</span></span>, cls(n, 'rd-raw'), indent,
        { 'data-id': n.id, onClick: (e: React.MouseEvent) => p.onSelect(n, e) } as never)
      if (!grouped) for (let l = a; l <= b; l++) codeLine(l)
      return
    }
    levels = n.levels
    current = n
    const k = it.key
    const fence = k && firstValue(k.value) === 'fence'
    const table = k && isPerTrip(k.value) && isOpen(`t:${n.id}|key`, false)
    row(`w${n.id}`, a, (
      <div className={cls(n, 'rd-wait-row')} data-id={n.id} onClick={(e) => p.onSelect(n, e)}>
        <span className="rd-wait">wait</span>
        {k && (fence ? <span className="src-fence">fence</span> : value(k, `t:${n.id}|key`))}
        {k && !fence && firstStatic(k)}
        {badges(n)}
        {taskCount(n)}
        {waitRun(n)}
        {frameChain(n, false)}
        <span className="spacer" />
        {sourceToggle(n, false)}
        {table && <div className="rd-field-table">{tableOf(k, true)}</div>}
        {groupRows(n)}
      </div>
    ), '', indent)
  }

  /** Call statements of a helper or an out-of-line closure (version 2): their lines as code,
   * the first with one marker per call item: what it calls (a link to it) and the tasks that
   * came through it (a click puts them into the focus). */
  const callRow = (group: Node[]) => {
    const [a] = group[0].item.lines
    const end = Math.max(...group.map((g) => g.item.lines[1]))
    const markers = group.map((c) => <CallMarker key={c.id} call={c} links={p.links} onSelect={p.onSelect} focus={p.focus} />)
    for (let l = a; l <= end; l++) codeLine(l, undefined, undefined, l === a ? markers : undefined)
  }

  /** Several calls, invokes and waits of one statement (overlapping lines), with at least one
   * call: its lines once,
   * from the first line to the last end line, the call markers on the first line (as
   * callRow), then the invoke and wait cards in item order. */
  const statement = (group: Node[], order: Map<Node, number>) => {
    const items = [...group].sort((x, y) => (order.get(x) ?? 0) - (order.get(y) ?? 0))
    const [a] = group[0].item.lines
    const end = Math.max(...group.map((g) => g.item.lines[1]))
    const markers = items.filter((g) => g.item.kind === 'call')
      .map((c) => <CallMarker key={c.id} call={c} links={p.links} onSelect={p.onSelect} focus={p.focus} />)
    for (let l = a; l <= end; l++) codeLine(l, undefined, undefined, l === a && markers.length ? markers : undefined)
    for (const g of items) {
      if (g.item.kind === 'invoke') card(g, true)
      else if (g.item.kind === 'wait') wait(g, true)
    }
  }
  const leaf = (g: Node) => g.item.kind === 'call' || g.item.kind === 'invoke' || g.item.kind === 'wait'

  /** The lines a..b of a container: its children in place of their lines, other lines as code. */
  const range = (children: Node[], a: number, b: number) => {
    const order = new Map(children.map((c, k) => [c, k]))
    const kids = children.filter((c) => c.item.file === file).sort((x, y) => x.item.lines[0] - y.item.lines[0])
    let l = a
    for (let i = 0; i < kids.length;) {
      const group = [kids[i]]
      let end = kids[i].item.lines[1]
      let j = i + 1
      while (j < kids.length && kids[j].item.lines[0] <= end) { group.push(kids[j]); end = Math.max(end, kids[j].item.lines[1]); j++ }
      for (; l < group[0].item.lines[0] && l <= b; l++) codeLine(l)
      // a statement with calls among its items (its lines drawn once); invokes and waits
      // alone draw no lines (their cards only), as before
      if (group.length > 1 && group.every(leaf) && group.some((g) => g.item.kind === 'call')) statement(group, order)
      else if (group.every((g) => g.item.kind === 'call')) callRow(group)
      else group.forEach(item)
      l = Math.max(l, end + 1)
      i = j
    }
    for (; l <= b; l++) codeLine(l)
  }

  const facts = (n: Node): ReactNode => {
    const it = n.item
    if (it.kind === 'loop') return <span className="rd-facts"><span className="badge muted">trips {it.trips ?? '?'}</span></span>
    if (it.kind === 'closure') {
      const seen = it.calls === undefined ? seenCalls(n) : null
      const calls = it.call_lines?.length
        ? <button className={isOpen(`k:${n.id}`, false) ? 'badge muted rd-calls open' : 'badge muted rd-calls'}
          onClick={(e) => { e.stopPropagation(); toggle(`k:${n.id}`, false) }}>calls {it.calls ?? '?'} ▾</button>
        : <span className="badge muted">calls {it.calls ?? '?'}</span>
      return <span className="rd-facts">{calls}{seen !== null && <span className="badge muted">seen {seen}</span>}</span>
    }
    return null
  }

  /** A closure's calls by calling line, in source order: the line (a link), what it is (the
   * summary of the region around it, else its source text), and its calls ("27 calls: 1, 5,
   * 9, … 105"; a click on the count lists them all). */
  const callList = (n: Node) => {
    const byLine = new Map<number | null, number[]>()
    ;(n.item.call_lines ?? []).forEach((l, i) => byLine.set(l, [...(byLine.get(l) ?? []), i]))
    const lines = [...byLine.keys()].sort((x, y) => (x ?? Infinity) - (y ?? Infinity))
    // the innermost region with a summary around a line (a call's first line, "run_gemm(GemmArgs {", says little)
    const regionAt = (l: number): string | null => {
      let best: Node | null = null
      const walk = (x: Node) => {
        const [a, b] = x.item.lines
        if (x.item.file !== file || l < a || l > b) return
        if (x.item.kind === 'region' && x.item.summary) best = x
        x.children.forEach(walk)
      }
      p.roots.forEach(walk)
      return (best as Node | null)?.item.summary ?? null
    }
    const source = (l: number) => regionAt(l) ?? (text(l) ?? []).map((t) => t.text).join('').trim()
    row(`k${n.id}`, null, (
      <div className="rd-call-list">
        {lines.map((l) => {
          const calls = byLine.get(l) ?? []
          const key = `kx:${n.id}:${l}`
          const all = isOpen(key, false)
          return (
            <div key={String(l)} className="rd-call-row">
              {l === null ? <span className="src-unknown">line ?</span>
                : <button className="link rd-call-line" onClick={(e) => { e.stopPropagation(); p.goLine(l) }}>line {l}</button>}
              <span className="rd-call-src">{l === null ? '' : source(l)}</span>
              <button className="link rd-call-count" onClick={(e) => { e.stopPropagation(); toggle(key, false) }}>
                {callsLabel(calls)}: {all ? calls.join(', ') : callIndices(calls)}
              </button>
            </div>
          )
        })}
      </div>
    ), '', indentOf(n.item.lines[0]) + 2)
  }

  const container = (n: Node) => {
    const [a, b] = n.item.lines
    // the header line stands for a loop or closure (a marker of a calling line selects it)
    codeLine(a, facts(n), n.item.kind === 'closure' || n.item.kind === 'loop' ? n : undefined)
    if (n.item.kind === 'closure' && n.item.call_lines?.length && isOpen(`k:${n.id}`, false)) callList(n)
    if (b > a) {
      range(n.children, a + 1, b - 1)
      codeLine(b)
    } else range(n.children, a + 1, a)
  }

  /** A region without a summary: its first code line (not a comment), trimmed. */
  const firstCode = (n: Node): string => {
    const raw = (l: number) => (text(l) ?? []).map((t) => t.text).join('').trim()
    for (let l = n.item.lines[0]; l <= n.item.lines[1]; l++) {
      const t = raw(l)
      if (t && !t.startsWith('//')) return t
    }
    return ''
  }

  const region = (n: Node) => {
    const [a, b] = n.item.lines
    const open = isOpen(regionKey(n), active(n))
    const raw = (l: number) => (text(l) ?? []).map((t) => t.text).join('')
    const from = /\/\/\s*region\b/.test(raw(a)) ? a + 1 : a
    const to = /\/\/\s*endregion\b/.test(raw(b)) ? b - 1 : b
    row(`r${n.id}`, a, (
      <div className={cls(n, 'rd-region')} data-id={n.id} onClick={() => toggle(regionKey(n), active(n))}>
        <span className="rd-fold">{open ? '▾' : '▸'}</span>{n.item.summary ? <span className="rd-summary">{n.item.summary}</span>
          : <code className="rd-summary rd-dim rd-src">{firstCode(n)}</code>}
      </div>
    ), '', indentOf(a))
    if (!open) return
    nest++
    range(n.children, from, to)
    nest--
  }

  function item(n: Node) {
    switch (n.item.kind) {
      case 'invoke': card(n); break
      case 'wait': wait(n); break
      case 'region': region(n); break
      case 'scalar': range(n.children, n.item.lines[0], n.item.lines[1]); break
      default: container(n)
    }
  }

  // The top-level items of the file in source order, each with the doc comments and
  // attributes just above it, separated by thin rules.
  const tops = p.roots.filter((n) => n.item.file === file).sort((x, y) => x.item.lines[0] - y.item.lines[0])
  tops.forEach((n, k) => {
    if (k > 0) rows.push(<div key={`sep${n.id}`} className="rd-sep" />)
    let a = n.item.lines[0]
    while (a > 1 && /^\s*(\/\/\/|\/\/!|#\[)/.test((text(a - 1) ?? []).map((t) => t.text).join(''))) a--
    for (let l = a; l < n.item.lines[0]; l++) codeLine(l)
    item(n)
  })
  return <>{rows}</>
}
