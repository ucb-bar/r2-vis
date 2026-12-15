// Run-time values of the Source view's cards (S35): op, PE, destination, dependencies,
// descriptor and Muon arguments of an item's tasks, from the trace (tasks, deps, descs,
// blocks, spawn_args; processed 1.15 and 1.16), and the waits of a wait item (waits).
// Richard (2026-12-14): run-time properties come from the run, not from the dry run of the
// build. A trace without these tables keeps the map's values.
import { bytesAt, isBytes, isDict, type BytesColumn, type Column, type DictColumn, type Table } from '../data/columns'
import type { Trace } from '../data/trace'
import { count } from '../ui/format'
import { decodeStruct, hexWords, singleFieldType, type AddressText, type FieldRow, type Types } from './structs'
import { f32Of, flagsOf, type Affine, type Field, type Item, type Kernel, type Node, type Trips } from './srcmap'

/** A field of an opcode's argument area (manifest.desc_fields, raw 1.13). */
export interface DescField {
  name: string
  offset: number
  bytes: number
  kind: 'u' | 'i' | 'addr' | 'imem' | 'child' | 'kernel' | 'dtype' | 'flags'
  bits?: Record<string, number>
}

/** The matmul element type codes (r2-sim nu-rv decode.rs `dtype`). */
const DTYPES = ['bf16', 'f32', 'fp8', 'mxfp4']

/** The most per-task values listed; more tasks show a range with counts. */
export const LISTED = 32

/** The run tables of a trace, by gid. */
export class RunData {
  readonly trace: Trace
  /** the trace records descs, waits (processed 1.15 with the tables not absent) */
  readonly recorded: boolean
  readonly address: AddressText
  private readonly descFields: Record<string, DescField[]>
  private readonly kernels: Kernel[]
  private readonly rowOfGid = new Map<number, number>()
  private readonly dst: { base: Column | undefined; len: Column | undefined; mask: Column | undefined }
  private readonly descs: Index
  private readonly muon: Index
  private readonly spawn: Index
  private readonly spawnArgs: Index
  readonly waits: Table | null
  private readonly opNames: string[]
  private readonly pePaths: (string | null)[]
  /** per node: its children's names in id order (a `child` field is an index of them) */
  private readonly children = new Map<number, string[]>()
  private readonly nodeName = new Map<number, string>()
  /** per spawn task (gid): the node of the program it started */
  private readonly startedOn = new Map<number, number>()
  /** per spawn task (gid): the name of the program it started */
  private readonly startedName = new Map<number, string>()

  private constructor(trace: Trace, tables: Record<string, Table | null>) {
    this.trace = trace
    const m = trace.manifest as unknown as { desc_fields?: Record<string, DescField[]> | null; kernels?: Kernel[] | null }
    const absent = new Set(trace.manifest.source.absent_records ?? [])
    this.recorded = !!tables.descs && !absent.has('descs') && (!!tables.waits && !absent.has('waits'))
    this.descFields = m.desc_fields ?? {}
    this.kernels = m.kernels ?? []
    this.address = addressText(trace)
    const t = trace.facts.tasks.cols
    const gid = t.gid as Int32Array
    for (let r = 0; r < gid.length; r++) this.rowOfGid.set(gid[r], r)
    const dst = tables.dst
    this.dst = { base: dst?.cols.dst_base, len: dst?.cols.dst_len, mask: dst?.cols.dst_mask }
    this.descs = index(tables.descs)
    const blocks = tables.blocks
    this.muon = index(blocks, (r) => (blocks?.cols.kind as Int32Array | Uint8Array)[r] === 0)
    this.spawn = index(blocks, (r) => (blocks?.cols.kind as Int32Array | Uint8Array)[r] === 1)
    this.spawnArgs = index(tables.spawn_args)
    this.waits = tables.waits && tables.waits.rows ? tables.waits : null
    this.opNames = trace.dims.opcodes.map((o) => String(o.name))
    this.pePaths = []
    for (const p of trace.dims.pes) this.pePaths[p.id as number] = p.path === null ? null : String(p.path)
    const nodes = [...trace.dims.nodes].sort((a, b) => (a.id as number) - (b.id as number))
    for (const n of nodes) {
      this.nodeName.set(n.id as number, String(n.name))
      if (n.parent === null) continue
      const list = this.children.get(n.parent as number) ?? []
      list.push(String(n.name))
      this.children.set(n.parent as number, list)
    }
    const pc = trace.facts.programs.cols
    const spawnCol = pc.spawn as Column | undefined
    const nuCol = pc.nu as Int32Array | undefined
    if (spawnCol && nuCol && !isDict(spawnCol) && !isBytes(spawnCol)) {
      for (let r = 0; r < nuCol.length; r++) {
        const s = spawnCol[r]
        if (!(s === s && s >= 0)) continue
        this.startedOn.set(s, nuCol[r])
        const name = pc.name && isDict(pc.name) ? dictText(pc.name, r) : null
        if (name !== null) this.startedName.set(s, name)
      }
    }
  }

  /** Loads the run tables of a trace (the ones it has) and the destination columns of its
   * tasks; nothing for a trace without descs and waits. */
  static async load(trace: Trace): Promise<RunData> {
    const r = trace.reader
    // a trace that does not record descs and waits keeps the map's values: read nothing
    const absent = new Set(trace.manifest.source.absent_records ?? [])
    const none = { dst: null, descs: null, blocks: null, waits: null, spawn_args: null }
    if (!r.has('descs') || !r.has('waits') || absent.has('descs') || absent.has('waits')) return new RunData(trace, none)
    const read = (name: string, cols: string[] | null = null) => (r.has(name) ? r.readColumns(name, cols) : Promise.resolve(null))
    const taskCols = new Set(await r.columnNames('tasks'))
    const [dst, descs, blocks, waits, spawnArgs] = await Promise.all([
      read('tasks', ['dst_base', 'dst_len', 'dst_mask'].filter((c) => taskCols.has(c))),
      read('descs'), read('blocks'), read('waits'), read('spawn_args'),
    ])
    return new RunData(trace, { dst, descs, blocks, waits, spawn_args: spawnArgs })
  }

  /** The program that a spawn task (task row) started; null if not known. */
  startedProgram(task: number): string | null {
    return this.startedName.get((this.trace.facts.tasks.cols.gid as Int32Array)[task]) ?? null
  }

  /** The task row of a gid. */
  rowOf(gid: number): number | undefined {
    return this.rowOfGid.get(gid)
  }

  /** Whether the trace has the spawn's argument bytes (spawn_args, or blocks kind 1). */
  get hasSpawnBytes(): boolean {
    return this.spawnArgs.rows.size > 0 || this.spawn.rows.size > 0
  }

  /** The item with the values of its tasks (task rows): op, PE, child, untracked, the
   * descriptor (dst, deps, args from descs) and kernel_args (from blocks kind 0). Fields
   * keep the map's expressions. */
  runItem(item: Item, tasks: readonly number[]): Item {
    if (!tasks.length) return staticItem(item)
    const c = this.trace.facts.tasks.cols
    const gid = c.gid as Int32Array
    const opcode = c.opcode as Int32Array
    const pe = c.pe as Int32Array
    const version = c.version as Float64Array | undefined
    const untracked = c.untracked as Uint8Array | undefined
    const ops = new Set(tasks.map((t) => this.opNames[opcode[t]] ?? String(opcode[t])))
    // one op; tasks of several ops keep the map's op (opHead then lists the tasks' ops)
    const out: Item = { ...item, op: ops.size === 1 ? [...ops][0] : item.op }
    out.pe = aggregate(tasks.map((t) => (pe[t] >= 0 ? this.pePaths[pe[t]] ?? null : null)))
    if (untracked) out.untracked = tasks.every((t) => untracked[t] === 1)
    const d = item.descriptor
    const verOf = (t: number) => (version && version[t] === version[t] ? version[t] : null)
    const dstOf = (t: number): { text: string | null; addr: string | null } => {
      const base = numAt(this.dst.base, t)
      const len = numAt(this.dst.len, t)
      if (base === null) return { text: null, addr: null }
      const v = verOf(t)
      const at = this.address(base) ?? hex(base)
      return { text: `${at}${len !== null ? ` : ${hex(len)}` : ''}${v !== null ? ` @v${v}` : ''}`, addr: hex(base) }
    }
    const dsts = tasks.map(dstOf)
    const versions = tasks.map(verOf)
    const masks = tasks.map((t) => { const m = numAt(this.dst.mask, t); return m === null ? null : hex(m) })
    const dst: Field = {
      expr: d?.dst.expr ?? null,
      value: aggregate(dsts.map((x) => x.text)),
      addr: aggregate(dsts.map((x) => x.addr)),
      mask: aggregate(masks),
    }
    // an unversioned destination (every task's version null) has no version row
    if (versions.some((v) => v !== null)) dst.version = aggregate(versions) as Trips<number>
    if (d?.dst.bytes !== undefined) dst.bytes = d.dst.bytes
    out.descriptor = { dst, deps: this.depsOf(item, tasks), args: this.argsOf(item, tasks) }
    if (d?.deps_expr) out.descriptor.deps_expr = { expr: d.deps_expr.expr, value: null }
    // a spawn's arguments come from spawn_args (spawnView); the map's values only for a trace
    // without the bytes
    if (item.child_args && this.hasSpawnBytes) out.child_args = staticItem({ ...item, descriptor: undefined }).child_args
    const kargs = this.kernelArgsOf(item, tasks)
    if (kargs) out.kernel_args = kargs
    else delete out.kernel_args
    const started = tasks.map((t) => this.startedOn.get(gid[t]))
    if (started.some((s) => s !== undefined)) {
      out.child = aggregate(started.map((node) => (node === undefined ? null : this.nodeName.get(node) ?? null)))
    }
    // the started program, when the build did not know it and every task started the same
    const names = new Set(tasks.map((t) => this.startedName.get(gid[t]) ?? null))
    if (!out.program && names.size === 1 && !names.has(null)) out.program = [...names][0] as string
    return out
  }

  /** The dependencies of an item's tasks: per index, the key of the producer's destination
   * (its address and version); the map's expressions. */
  private depsOf(item: Item, tasks: readonly number[]): Field[] {
    const d = this.trace.facts.deps.cols
    const consumer = d.consumer as Int32Array
    const producer = d.producer as Int32Array
    const idx = d.idx as Int32Array | undefined
    const gid = this.trace.facts.tasks.cols.gid as Int32Array
    const version = this.trace.facts.tasks.cols.version as Float64Array | undefined
    const want = new Map<number, number>()
    tasks.forEach((t, k) => want.set(gid[t], k))
    const keys: (string | null)[][] = []
    for (let r = 0; r < consumer.length; r++) {
      const k = want.get(consumer[r])
      if (k === undefined) continue
      const i = idx ? idx[r] : 0
      const p = this.rowOfGid.get(producer[r])
      let text: string | null = null
      if (p !== undefined) {
        const base = numAt(this.dst.base, p)
        const v = version && version[p] === version[p] ? version[p] : null
        if (base !== null) text = `${this.address(base) ?? hex(base)}${v !== null ? ` @v${v}` : ''}`
      }
      ;(keys[i] ??= new Array(tasks.length).fill(null))[k] = text
    }
    const n = Math.max(keys.length, item.descriptor?.deps.length ?? 0)
    return Array.from({ length: n }, (_, i) => ({
      expr: item.descriptor?.deps[i]?.expr ?? null,
      value: keys[i] ? aggregate(keys[i]) : null,
    }))
  }

  /** The descriptor arguments of an item's tasks (descs, decoded by desc_fields): per field
   * of the opcode, with a `flags` field as one argument per named bit (lowercase); the map's
   * expressions by name. */
  private argsOf(item: Item, tasks: readonly number[]): Record<string, Field> {
    const opcode = this.trace.facts.tasks.cols.opcode as Int32Array
    const nu = this.trace.facts.tasks.cols.nu as Int32Array
    const gid = this.trace.facts.tasks.cols.gid as Int32Array
    const area = this.descs.table?.cols.args as BytesColumn | undefined
    const values = new Map<string, (string | null)[]>()
    tasks.forEach((t, k) => {
      const row = this.descs.rows.get(gid[t])
      if (row === undefined || !area) return
      const bytes = bytesAt(area, row)
      for (const f of this.descFields[this.opNames[opcode[t]]] ?? []) {
        for (const [name, text] of this.fieldTexts(f, bytes, nu[t])) {
          const list = values.get(name) ?? new Array(tasks.length).fill(null)
          list[k] = text
          values.set(name, list)
        }
      }
    })
    const out: Record<string, Field> = {}
    for (const [name, list] of values) out[name] = { expr: item.descriptor?.args[name]?.expr ?? null, value: aggregate(list) }
    return out
  }

  /** The display of one area field: (name, text) pairs (a flags field: one per bit). */
  private fieldTexts(f: DescField, area: Uint8Array, node: number): [string, string | null][] {
    if (f.offset + f.bytes > area.length) return [[f.name, null]]
    const v = readUnsigned(area, f.offset, f.bytes)
    switch (f.kind) {
      case 'addr': return [[f.name, this.address(v) ?? hex(v)]]
      case 'imem': return [[f.name, hex(v)]]
      case 'i': {
        const s = v >= 2 ** (8 * f.bytes - 1) ? v - 2 ** (8 * f.bytes) : v
        return [[f.name, `${s < 0 ? '-' : '+'}${hex(Math.abs(s))}`]]
      }
      case 'child': return [[f.name, this.children.get(node)?.[v] ?? String(v)]]
      case 'kernel': return [[f.name, String(v)]]
      case 'dtype': return [[f.name, [0, 4, 8].map((s) => DTYPES[(v >> s) & 0xf] ?? `type ${(v >> s) & 0xf}`).join(', ')]]
      case 'flags': {
        const bits = Object.entries(f.bits ?? {})
        const known = bits.reduce((a, [, b]) => a | (1 << b), 0)
        const rows: [string, string | null][] = bits.map(([name, b]) => [name.toLowerCase(), String((v >> b) & 1)])
        if (v & ~known) rows.push([f.name, hex(v)])
        return rows
      }
      default: return [[f.name, /bytes|stride/.test(f.name) ? hex(v) : String(v)]]
    }
  }

  /** A Muon item's kernel arguments (blocks kind 0, decoded by the kernel registry): null
   * when its tasks have no block or run more than one kernel. */
  private kernelArgsOf(item: Item, tasks: readonly number[]): Record<string, Field> | null {
    const gid = this.trace.facts.tasks.cols.gid as Int32Array
    const cols = this.muon.table?.cols
    if (!cols) return null
    const data = cols.data as BytesColumn
    const kernelCol = cols.kernel as Int32Array
    const rows = tasks.map((t) => this.muon.rows.get(gid[t]))
    const ids = new Set(rows.filter((r) => r !== undefined).map((r) => kernelCol[r as number]))
    if (ids.size !== 1) return null
    const kernel = this.kernels.find((k) => k.id === [...ids][0])
    if (!kernel) return null
    const out: Record<string, Field> = {}
    for (const f of kernel.fields) {
      const size = f.type === 'u64' ? 8 : 4
      const list = rows.map((r) => {
        if (r === undefined) return null
        const b = bytesAt(data, r)
        if (f.offset + size > b.length) return null
        const v = readUnsigned(b, f.offset, size)
        // the display text (Readable formats only the map's values): an address, a float,
        // the names of the set flags
        if (f.type === 'u64') return this.address(v) ?? String(v)
        if (f.type === 'f32') return f32Of(String(v))
        return f.name === 'flags' ? flagsOf(String(v), kernel.flags) : String(v)
      })
      out[f.name] = { expr: item.kernel_args?.[f.name]?.expr ?? null, value: aggregate(list) }
    }
    return out
  }

  /** The argument bytes of a spawn's started program (spawn_args, else the first 96 bytes
   * in blocks kind 1) and the struct's size, per task row; null without a record. */
  spawnBytes(task: number): { data: Uint8Array; size: number } | null {
    const gid = (this.trace.facts.tasks.cols.gid as Int32Array)[task]
    const a = this.spawnArgs.rows.get(gid)
    if (a !== undefined && this.spawnArgs.table) {
      const data = bytesAt(this.spawnArgs.table.cols.data as BytesColumn, a)
      return { data, size: data.length }
    }
    const b = this.spawn.rows.get(gid)
    if (b !== undefined && this.spawn.table) {
      const size = (this.spawn.table.cols.bytes as Int32Array)[b]
      return { data: bytesAt(this.spawn.table.cols.data as BytesColumn, b), size }
    }
    return null
  }
}

/** The waits placed at a wait item: their count, the open ones (end null), the stall (sum of
 * end - start over the closed ones) and the producers' task rows. */
export interface WaitRun {
  count: number
  open: number
  stall: number
  producers: number[]
}

/** The argument structs of a spawn item's tasks that started one program: the program, the
 * struct's size, the field rows (decoded by `how`), and the tasks that have bytes. */
export interface SpawnRun {
  /** the program that the group's tasks started (null: not known) */
  program: string | null
  size: string
  /** the bytes of the struct in the trace, when fewer than its size (raw 1.13 blocks kind 1:
   * the first 96) */
  stored: number | null
  how: 'types' | 'single' | 'hex'
  rows: FieldRow[]
  hidden: FieldRow[]
  tasks: number
}

/** The bytes of hex words shown before a fold. */
export const HEX_SHOWN = 96

export interface WaitsView { item: Item; run: WaitRun }

/** A wait item with the values of its waits (rows of the waits table): the key (address and
 * version; "fence" for base 0), and the counts and stall. */
export function waitView(rd: RunData, item: Item, rows: readonly number[]): WaitsView | null {
  const w = rd.waits
  if (!w || !rows.length) return null
  const base = w.cols.base as Float64Array
  const version = w.cols.version as Float64Array
  const start = w.cols.start as Float64Array
  const end = w.cols.end as Float64Array
  const producer = w.cols.producer as Int32Array
  const texts = rows.map((r) => (base[r] === 0 ? 'fence'
    : `${rd.address(base[r]) ?? hex(base[r])}${version[r] === version[r] ? ` @v${version[r]}` : ''}`))
  const key: Field = {
    expr: item.key?.expr ?? null,
    value: aggregate(texts),
    addr: aggregate(rows.map((r) => (base[r] === 0 ? null : hex(base[r])))),
    version: aggregate(rows.map((r) => (version[r] === version[r] ? version[r] : null))) as Trips<number>,
  }
  let open = 0
  let stall = 0
  const gids = new Set<number>()
  for (const r of rows) {
    if (end[r] !== end[r]) open++
    else stall += end[r] - start[r]
    if (producer[r] >= 0) gids.add(producer[r])
  }
  const producers = [...gids].map((g) => rd.rowOf(g)).filter((t): t is number => t !== undefined).sort((a, b) => a - b)
  return { item: { ...item, key }, run: { count: rows.length, open, stall, producers } }
}

/** The argument structs of a spawn item's tasks, one group per started program (each with
 * its program's layout from `typeOf`: map version 3 `types[args.type]`). Values that differ
 * between the tasks of a group show as a range with counts. Null when no task has bytes. */
export function spawnView(rd: RunData, item: Item, tasks: readonly number[],
  typeOf: (program: string | null) => { types: Types; type: string } | null): SpawnRun[] | null {
  // per started program, its tasks (in the item's order)
  const groups = new Map<string | null, number[]>()
  for (const t of tasks) {
    const name = rd.startedProgram(t)
    const list = groups.get(name)
    if (list) list.push(t)
    else groups.set(name, [t])
  }
  const out = [...groups].map(([program, list]) => spawnGroup(rd, item, program, list, typeOf(program)))
    .filter((g): g is SpawnRun => g !== null)
  return out.length ? out : null
}

/** The argument structs of the tasks of one started program: decoded by the program's struct
 * type (map version 3), else by a version 2 child_args of one field that fills the struct (the
 * map's program), else as hex words. */
function spawnGroup(rd: RunData, item: Item, program: string | null, tasks: readonly number[],
  layout: { types: Types; type: string } | null): SpawnRun | null {
  const got = tasks.map((t) => rd.spawnBytes(t)).filter((x): x is { data: Uint8Array; size: number } => x !== null)
  if (!got.length) return null
  const lo = Math.min(...got.map((g) => g.size))
  const hi = Math.max(...got.map((g) => g.size))
  const size = lo === hi ? String(lo) : `${lo} … ${hi}`
  const names = Object.keys(item.child_args ?? {})
  const mapProgram = !item.program || program === null || program === item.program
  const single = mapProgram && names.length === 1 && lo === hi ? singleFieldType(names[0], lo) : null
  let how: SpawnRun['how'] = 'hex'
  let perTask: { shown: FieldRow[]; hidden: FieldRow[] }[]
  if (layout) {
    how = 'types'
    perTask = got.map((g) => ({ shown: decodeStruct(layout.types, layout.type, g.data, rd.address), hidden: [] }))
  } else if (single) {
    how = 'single'
    perTask = got.map((g) => ({ shown: decodeStruct(single, 'single', g.data, rd.address), hidden: [] }))
  } else {
    perTask = got.map((g) => hexWords(g.data, HEX_SHOWN))
  }
  const least = Math.min(...got.map((g) => g.data.length))
  const stored = got.some((g) => g.data.length < g.size) ? least : null
  return {
    program, size, stored, how, tasks: got.length,
    rows: mergeRows(perTask.map((p) => p.shown)), hidden: mergeRows(perTask.map((p) => p.hidden)),
  }
}

/** Field rows of several tasks as one: per row (by position) the values summarized. */
function mergeRows(perTask: FieldRow[][]): FieldRow[] {
  const first = perTask.reduce((a, b) => (b.length > a.length ? b : a), [] as FieldRow[])
  return first.map((row, i) => {
    const same = perTask.map((rows) => rows[i]).filter((r): r is FieldRow => r !== undefined)
    const out: FieldRow = { ...row, value: summary(same.map((r) => r.value)) }
    if (row.children) out.children = mergeRows(same.map((r) => r.children ?? []))
    if (row.hidden) out.hidden = mergeRows(same.map((r) => r.hidden ?? []))
    return out
  })
}

/** Per-task texts as one: the text when all agree, else a range with counts (rangeText). */
export function summary(values: (string | null)[]): string | null {
  const distinct = [...new Set(values)]
  if (distinct.length === 1) return distinct[0]
  return rangeText(values)
}

/** The most distinct values that a range text lists each with its count. */
const COUNTED = 4

/** Values that differ between tasks as one text: up to COUNTED distinct values each with its
 * count, most frequent first ("16 ×60k, 8 ×33k"); numbers as "min … max (N values)"; addresses
 * that differ only in their node as "(smem)+0x0 on N nodes"; other texts as the first and last
 * in natural order with the number of values. Null when every value is null. */
export function rangeText(values: (string | number | null)[]): string | null {
  const counts = new Map<string | number, number>()
  let none = 0
  for (const v of values) {
    if (v === null) none++
    else counts.set(v, (counts.get(v) ?? 0) + 1)
  }
  if (!counts.size) return null
  const nulls = none ? `, none ×${count(none)}` : ''
  if (counts.size <= COUNTED) {
    return [...counts].sort((a, b) => b[1] - a[1]).map(([v, n]) => `${v} ×${count(n)}`).join(', ') + nulls
  }
  const keys = [...counts.keys()]
  const n = `${count(counts.size)} values${nulls}`
  if (keys.every((k) => typeof k === 'number' || /^-?(0x[0-9a-f]+|\d+)$/i.test(k))) {
    const num = keys.map((k) => ({ k, v: typeof k === 'number' ? k : Number(k) })).sort((a, b) => a.v - b.v)
    return `${num[0].k} … ${num[num.length - 1].k} (${n})`
  }
  const tails = new Set(keys.map((k) => /^(?:\([^()]*\)\.)*(\([^()]*\)\+.*)$/.exec(String(k))?.[1] ?? null))
  if (tails.size === 1 && !tails.has(null)) return `${[...tails][0]} on ${count(counts.size)} nodes${nulls}`
  const sorted = keys.map(String).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  return `${sorted[0]} … ${sorted[sorted.length - 1]} (${n})`
}

/** The run values of the Source view's cards (Readable): per item, the item with the values
 * of its tasks or waits, a wait item's counts, a spawn's argument structs, and the label of
 * row i of a per-task list. */
export interface RunView {
  item: (n: Node) => Item
  waits: (n: Node) => WaitRun | null
  spawn: (n: Node) => SpawnRun[] | null
  taskLabel: (n: Node, i: number) => string
}

/** The rows of a table by gid (the rows that `keep` accepts). */
interface Index { table: Table | null; rows: Map<number, number> }

function index(table: Table | null, keep?: (row: number) => boolean): Index {
  const rows = new Map<number, number>()
  const gid = table?.cols.gid as Int32Array | undefined
  if (table && gid) for (let r = 0; r < table.rows; r++) if (!keep || keep(r)) rows.set(gid[r], r)
  return { table, rows }
}

/** An unsigned little-endian value of 1 to 8 bytes (exact below 2^53). */
export function readUnsigned(b: Uint8Array, offset: number, bytes: number): number {
  let v = 0
  for (let i = bytes - 1; i >= 0; i--) v = v * 256 + b[offset + i]
  return v
}

function numAt(col: Column | undefined, row: number): number | null {
  if (!col || isDict(col) || isBytes(col)) return null
  const v = col[row]
  return v === v && !(col instanceof Int32Array && v === -1) ? v : null
}

export const hex = (v: number) => `0x${v.toString(16)}`

/** Per-task values as one field value: the value when all tasks agree, the list when there
 * are at most LISTED tasks, an Affine sequence for hex values with one step, else a range
 * with counts (rangeText; a text also for numbers). */
export function aggregate<T extends string | number>(values: (T | null)[]): Trips<T> {
  const distinct = [...new Set(values)]
  if (distinct.length === 1) return distinct[0]
  if (values.length <= LISTED) return values as Trips<T>
  const affine = affineOf(values)
  if (affine) return affine as unknown as Trips<T>
  return rangeText(values) as T | null
}

/** Hex values with one step between neighbors as an Affine sequence (more than LISTED of
 * them: the trip table lists each); null for other values. */
function affineOf(values: (string | number | null)[]): Affine | null {
  if (!values.every((v) => typeof v === 'string' && /^0x[0-9a-f]+$/i.test(v))) return null
  const n = (values as string[]).map((v) => BigInt(v))
  const step = n[1] - n[0]
  for (let i = 2; i < n.length; i++) if (n[i] - n[i - 1] !== step) return null
  return { first: values[0] as string, step: Number(step), count: n.length }
}

/** An item without the values of a dry run (the static part of a map): fields keep their
 * expressions; op, PE, child and the per-trip values are gone. */
export function staticItem(item: Item): Item {
  const clear = (f: Field): Field => ({ expr: f.expr, value: null, ...(f.bytes !== undefined ? { bytes: f.bytes } : {}) })
  const out: Item = { ...item }
  delete out.op
  delete out.pe
  delete out.child
  delete out.uncertain
  if (item.descriptor) {
    out.descriptor = {
      dst: clear(item.descriptor.dst),
      deps: item.descriptor.deps.map(clear),
      args: Object.fromEntries(Object.entries(item.descriptor.args).map(([k, f]) => [k, clear(f)])),
    }
    if (item.descriptor.deps_expr) out.descriptor.deps_expr = clear(item.descriptor.deps_expr)
  }
  if (item.kernel_args) out.kernel_args = Object.fromEntries(Object.entries(item.kernel_args).map(([k, f]) => [k, clear(f)]))
  if (item.child_args) out.child_args = Object.fromEntries(Object.entries(item.child_args).map(([k, f]) => [k, clear(f)]))
  if (item.key) out.key = clear(item.key)
  return out
}

/** Global addresses as the map writes them: "(gpc0).(sm0).(smem)+0x8000" (node path without
 * root, then the memory without its bank, then the offset from the memory's lowest address);
 * the root's own memories "(root).(sync)+0x0"; an address hash window of a link
 * "(root).(hash sbus_to_mbus)+0x0". Null outside every memory and window. */
export function addressText(trace: Trace): AddressText {
  const nodePath = new Map(trace.dims.nodes.map((n) => [n.id as number, String(n.path)]))
  const groups = new Map<string, { label: string; base: number }>()
  const ranges: { lo: number; hi: number; key: string }[] = []
  const mems = new Map(trace.dims.memories.map((m) => [m.id as number, m]))
  for (const r of trace.dims.memory_ranges) {
    const m = mems.get(r.memory as number)
    if (!m) continue
    const node = nodePath.get(m.node as number) ?? ''
    const local = String(m.path).startsWith(`${node}.`) ? String(m.path).slice(node.length + 1) : String(m.path)
    const name = local.replace(/\.b\d+$/, '')
    const parts = node.split('.').slice(1)
    const label = `${parts.length ? parts.map((p) => `(${p})`).join('.') : '(root)'}.(${name})`
    const key = `${node}|${name}`
    const lo = r.lo as number
    const g = groups.get(key)
    if (!g || lo < g.base) groups.set(key, { label, base: lo })
    ranges.push({ lo, hi: r.hi as number, key })
  }
  // the address hash windows of the fabric (links hash_lo/hash_hi, format 1.4): an address in
  // one goes to several memories; it reads "(root).(hash sbus_to_mbus)+0x1235280", the offset
  // from the window's low end
  for (const l of trace.dims.links) {
    const lo = l.hash_lo
    const hi = l.hash_hi
    if (typeof lo !== 'number' || typeof hi !== 'number' || !(hi > lo)) continue
    const path = String(l.path)
    const dot = path.lastIndexOf('.')
    const parts = path.slice(0, Math.max(dot, 0)).split('.').slice(1)
    const label = `${parts.length ? parts.map((x) => `(${x})`).join('.') : '(root)'}.(hash ${path.slice(dot + 1)})`
    const key = `hash|${path}`
    groups.set(key, { label, base: lo })
    ranges.push({ lo, hi, key })
  }
  ranges.sort((a, b) => a.lo - b.lo)
  return (v: number) => {
    let lo = 0
    let hi = ranges.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const r = ranges[mid]
      if (v < r.lo) hi = mid - 1
      else if (v >= r.hi) lo = mid + 1
      else {
        const g = groups.get(r.key) as { label: string; base: number }
        return `${g.label}+${hex(v - g.base)}`
      }
    }
    return null
  }
}

/** The text of a dict column at a row (null for a null). */
export function dictText(col: DictColumn, row: number): string | null {
  return col.codes[row] < 0 ? null : col.dict[col.codes[row]]
}
