// Task labels from the label field columns, in the manifest's label format.
import { isDict, type Column, type DictColumn, type NumColumn } from './columns'
import type { WorkerPool } from './pool'
import type { Trace } from './trace'
import { versionText } from '../ui/format'

/** Per trace: the label format without the fields that have one value in every task
 * (views-design 8: `s0` in every name says nothing). The processed data and SQL keep the
 * full label. */
const shortFormats = new WeakMap<Trace, string>()

function displayFormat(trace: Trace): string {
  let f = shortFormats.get(trace)
  if (f !== undefined) return f
  const c = trace.facts.tasks.cols
  const rows = trace.facts.tasks.rows
  const constant = new Set<string>()
  for (const field of trace.manifest.label.fields) {
    const col = c[field.name]
    if (!col || rows === 0) continue
    // One value in every task with a label (NULL: no label, ignored); at least one value.
    const at = (i: number) => (isDict(col) ? col.codes[i] : (col as NumColumn)[i])
    const isNull = (v: number) => v === -1 || v !== v
    let first: number | null = null
    let same = true
    for (let i = 0; i < rows && same; i++) {
      const v = at(i)
      if (isNull(v)) continue
      if (first === null) first = v
      else same = v === first
    }
    if (same && first !== null) constant.add(field.name)
  }
  // Drop the space-separated parts that hold one constant field and no other field; keep at
  // least one field.
  const parts = trace.manifest.label.format.split(' ')
  const fieldsOf = (p: string) => [...p.matchAll(/\{(\w+)\}/g)].map((m) => m[1])
  const kept = parts.filter((p) => { const fs = fieldsOf(p); return !(fs.length === 1 && constant.has(fs[0])) })
  f = kept.some((p) => fieldsOf(p).length > 0) ? kept.join(' ') : trace.manifest.label.format
  shortFormats.set(trace, f)
  return f
}

/** The task's label as displayed (displayFormat), or null if the dump has no label fields
 * or a field is NULL. */
export function taskLabel(trace: Trace, task: number): string | null {
  const c = trace.facts.tasks.cols
  const fields = trace.manifest.label.fields
  if (fields.length === 0) return null
  let missing = false
  const s = displayFormat(trace).replace(/\{(\w+)\}/g, (_, name: string) => {
    const col = c[name]
    if (!col) { missing = true; return '' }
    if (isDict(col)) {
      const code = col.codes[task]
      if (code < 0) missing = true
      return code < 0 ? '' : col.dict[code]
    }
    const v = (col as NumColumn)[task]
    if ((col instanceof Int32Array && v === -1) || v !== v) missing = true
    return String(v)
  })
  return missing ? null : s
}

/** The label format with its enum fields only: the numeric fields and the literal text next
 * to them are left out ("{kind} s{step} l{layer} u{unit} #{idx}" gives "{kind}"); text
 * between two enum fields stays ("{kernel}{norm}{bias}" stays as it is). */
export function enumFormat(format: string, enumFields: Set<string>): string {
  const parts = format.split(/(\{\w+\})/)   // literal text at even indexes, fields at odd
  const numeric = (k: number) => k % 2 === 1 && k < parts.length && !enumFields.has(parts[k].slice(1, -1))
  return parts.filter((p, k) => (k % 2 === 1 ? enumFields.has(p.slice(1, -1)) : !(numeric(k - 1) || numeric(k + 1))))
    .join('').trim()
}

/** Per task, its label with the enum fields only (enumFormat) as an index into `names`; -1
 * for a task whose enum fields are NULL (no label) and in a dump without enum fields. */
export interface EnumLabels { codes: Int32Array; names: string[] }

/** The enum fields of a trace's labels (manifest fields with an enum list) and the label
 * format with those fields only: what the attribution worker needs to label tasks. */
export function enumSchema(trace: Trace): { format: string; fields: string[] } {
  const fields = trace.manifest.label.fields.filter((f) => f.enum?.length).map((f) => f.name)
  return { format: fields.length ? enumFormat(trace.manifest.label.format, new Set(fields)) : '', fields }
}

/** Labels tasks with their enum fields (`format` from enumSchema), one batch of columns at a
 * time (row groups with dictionaries of their own): a label name has one index across the
 * batches. In a batch, new names are added in the order of the dict codes (for one field:
 * its dict order). */
export class EnumLabeler {
  readonly names: string[] = []
  private ids = new Map<string, number>()

  constructor(private format: string, private fields: string[]) {}

  /** The label index per row of a batch (-1: a field NULL, or not a dict column). */
  label(cols: (Column | undefined)[], rows: number): Int32Array {
    const codes = new Int32Array(rows).fill(-1)
    if (!this.fields.length || cols.some((c) => !c || !isDict(c))) return codes
    const dicts = cols as DictColumn[]
    const at = new Map(this.fields.map((f, k) => [f, k]))
    // a key per combination of dict codes (a mixed-radix number; a string where the number
    // would not be exact)
    const radix = dicts.map((col) => Math.max(1, col.dict.length))
    const exact = radix.reduce((x, y) => x * y, 1) <= Number.MAX_SAFE_INTEGER
    const keys: (number | string | null)[] = new Array(rows)
    const first = new Map<number | string, number>()   // key -> its first row
    for (let i = 0; i < rows; i++) {
      let key: number | string = exact ? 0 : ''
      let none = false
      for (let k = 0; k < dicts.length; k++) {
        const code = dicts[k].codes[i]
        if (code < 0) { none = true; break }
        key = exact ? (key as number) * radix[k] + code : `${key},${code}`
      }
      keys[i] = none ? null : key
      if (!none && !first.has(key)) first.set(key, i)
    }
    const order = [...first.keys()].sort((x, y) => (exact ? (x as number) - (y as number) : String(x).localeCompare(String(y))))
    const idOf = new Map<number | string, number>()
    for (const key of order) {
      const row = first.get(key) as number
      const name = this.format.replace(/\{(\w+)\}/g, (_, f: string) => {
        const col = dicts[at.get(f) as number]
        return col.dict[col.codes[row]]
      })
      let id = this.ids.get(name)
      if (id === undefined) { id = this.names.length; this.names.push(name); this.ids.set(name, id) }
      idOf.set(key, id)
    }
    for (let i = 0; i < rows; i++) { const key = keys[i]; if (key !== null) codes[i] = idOf.get(key) as number }
    return codes
  }
}

const enumLabels_ = new WeakMap<Trace, EnumLabels>()

/** The tasks' labels with the enum fields only (cached per trace). */
export function enumLabels(trace: Trace): EnumLabels {
  let out = enumLabels_.get(trace)
  if (!out) {
    const { format, fields } = enumSchema(trace)
    const labeler = new EnumLabeler(format, fields)
    const codes = labeler.label(fields.map((f) => trace.facts.tasks.cols[f]), trace.facts.tasks.rows)
    out = { codes, names: labeler.names }
    enumLabels_.set(trace, out)
  }
  return out
}

/** Per task: 1 if another task has the same label (sharedLabels, built in a worker at
 * load by indexLabels); until it is ready, no label counts as shared. */
const labelShared_ = new WeakMap<Trace, Uint8Array>()

/** Which tasks share their label with another task, from the label field columns (dict
 * codes or values): a 52-bit hash of the fields, counted. */
export function sharedLabels(fields: (Int32Array | Float64Array)[], rows: number): Uint8Array {
  let h1 = new Int32Array(rows).fill(0x9e3779b9 | 0)
  let h2 = new Int32Array(rows).fill(0x85ebca6b | 0)
  for (const col of fields) {
    const n1 = new Int32Array(rows)
    const n2 = new Int32Array(rows)
    for (let i = 0; i < rows; i++) {
      const x = col[i] | 0
      n1[i] = Math.imul(h1[i] ^ x, 0x01000193)
      n2[i] = Math.imul(h2[i] + x, 0x5bd1e995) ^ (h2[i] >>> 15)
    }
    h1 = n1
    h2 = n2
  }
  const hash = new Float64Array(rows)
  const count = new Map<number, number>()
  for (let i = 0; i < rows; i++) {
    const k = (h1[i] >>> 0) * 2 ** 20 + (h2[i] >>> 12)
    hash[i] = k
    count.set(k, (count.get(k) ?? 0) + 1)
  }
  const out = new Uint8Array(rows)
  for (let i = 0; i < rows; i++) out[i] = (count.get(hash[i]) ?? 0) > 1 ? 1 : 0
  return out
}

/** Starts building the shared-label flags of a trace in a worker (at load). */
export function indexLabels(trace: Trace, pool: WorkerPool): Promise<void> {
  const c = trace.facts.tasks.cols
  const fields = trace.manifest.label.fields.map((f) => c[f.name]).filter((col) => col !== undefined)
    .map((col) => (isDict(col) ? Int32Array.from(col.codes) : Float64Array.from(col as ArrayLike<number>)))
  return pool.compute<Uint8Array>({ op: 'sharedLabels', args: [fields, trace.facts.tasks.rows] })
    .then((flags) => { labelShared_.set(trace, flags) })
}

/** Another task has the same label (false until indexLabels is done). */
export function labelShared(trace: Trace, task: number): boolean {
  return labelShared_.get(trace)?.[task] === 1
}

/** A task's name: its label, with the version appended when another task has the same
 * label (`dma_w s0 l2 u4 #57347 v21`); the opcode name for a task without a label. */
export function taskName(trace: Trace, task: number): string {
  const label = taskLabel(trace, task)
  const c = trace.facts.tasks.cols
  if (label === null) {
    const op = (c.opcode as Int32Array | undefined)?.[task] ?? -1
    return String(trace.dims.opcodes[op]?.name ?? `task ${(c.gid as Int32Array)[task]}`)
  }
  // the version column reads as unsigned (NaN: none), see parquet/decode.ts
  const version = (c.version as Float64Array | undefined)?.[task] ?? NaN
  return version === version && labelShared(trace, task) ? `${label} ${versionText(version)}` : label
}
