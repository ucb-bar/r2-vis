// Task colors and the legend. A legend group is a task's opcode and its label with the enum
// fields only (labels.ts enumFormat): "muon.vector (epilogue+norm+bias+gelu_tanh)"; a task
// without a label: "OPCODE (no label)". The label groups of one opcode take colors of a hue
// family around the opcode's color (theme/shades.ts familyOf; Muon: red through orange to
// amber), the largest group the color itself; groups after the SHADES-th share the "other
// labels" shade; the opcode's tasks without a label are one more
// group. The kinds of the first label schema (OLD_KINDS, "{kind} s{step} l{layer} u{unit}
// #{idx}") keep their own names and slots, one group across opcodes, no shades. The slots
// are chosen so that the kinds that share a lane pass the palette validator (dataviz,
// --pairs all): DMA lanes blue/aqua, Atlas lanes yellow/magenta/green/violet, Muon orange.
// Old kinds without a slot (router, join, none, ...) are "other" (neutral). RV runs: the
// instruction DMA's imem_copy tasks have a slot; join and spawn stay "other".
import { enumLabels } from '../data/labels'
import type { Trace } from '../data/trace'
import { SHADES } from '../theme/shades'

export const OTHER = 8
/** The first palette index after the series slots (0..7) and OTHER: the shades. */
export const FIRST_SHADE = OTHER + 1

const KIND_SLOT: Record<string, number> = {
  dma_w: 0, vec: 1, dma_act: 2, qkv: 3, attn: 4, wo: 5, ffn_gate: 6, ffn_up: 6, ffn_down: 6,
}
/** The kind enum of the first label schema: a group of its own (the name alone), across
 * opcodes, in its KIND_SLOT or "other". */
const OLD_KINDS = new Set(['none', 'router', 'qkv', 'attn', 'wo', 'ffn_gate', 'ffn_up', 'ffn_down', 'vec',
  'dma_w', 'dma_act', 'join', 'load', 'store', 'matmul', 'softmax', 'norm', 'eltwise', 'rescale'])
const OPCODE_SLOT: Record<string, number> = { dma: 0, 'muon.vector': 1, 'atlas.matmul': 3, imem_copy: 5 }
/** The slots of the opcode colors (a shade keeps apart from them) and OTHER. */
export const OPCODE_SLOTS = [...new Set(Object.values(OPCODE_SLOT)), OTHER]
/** The Source view's op colors: the opcode slots, and join and spawn (tasks of those
 * opcodes stay "other" in the timeline). */
export const SOURCE_OP_SLOT: Record<string, number> = { ...OPCODE_SLOT, join: 6, spawn: 7 }

/** A palette index from FIRST_SHADE on: color `step` of the family of the slot `base`
 * (theme/shades.ts familyOf; SHADES: the "other labels" shade). */
export interface ShadeRef { base: number; step: number }

/** A label group of a shaded opcode: its palette index, its name, its label (the row text). */
export interface LegendGroup { color: number; name: string; label: string; tasks: number }

/** The names in a slot; an opcode with label groups: its name, and its groups (one row
 * each, under the opcode). */
export interface LegendEntry {
  slot: number
  names: string[]
  groups?: LegendGroup[]
}

/** Palette index per task (0..7, OTHER, or a shade), the shades in use, and the legend. */
export function taskSlots(trace: Trace): { slots: Uint8Array; legend: LegendEntry[]; shades: ShadeRef[] } {
  const tasks = trace.facts.tasks
  const { codes: label, names: labels } = enumLabels(trace)
  const opcode = tasks.cols.opcode as Int32Array
  const opNames = trace.dims.opcodes.map((o) => String(o.name))
  const slots = new Uint8Array(tasks.rows)
  const old = labels.map((l) => OLD_KINDS.has(l))
  const opSlot = opNames.map((o) => OPCODE_SLOT[o] ?? OTHER)
  // Tasks per new-schema label group (opcode, label; label -1: no label).
  const count = new Map<number, Map<number, number>>()
  let shaded = false
  for (let i = 0; i < tasks.rows; i++) {
    const l = label[i]
    if (l >= 0 && old[l]) continue
    const op = opcode[i]
    if (!count.has(op)) count.set(op, new Map())
    const m = count.get(op) as Map<number, number>
    m.set(l, (m.get(l) ?? 0) + 1)
    if (l >= 0) shaded = true
  }
  // Per shaded opcode (one with labels): its groups, the largest first, and their colors.
  const shades: ShadeRef[] = []
  const shadeIndex = new Map<string, number>()
  const colorOf = new Map<string, number>()          // `${op}:${label}` -> palette index
  const groupsOf = new Map<number, LegendGroup[]>()
  if (shaded) {
    for (const [op, m] of count) {
      if (![...m.keys()].some((l) => l >= 0)) continue
      const name = (l: number) => (l >= 0 ? labels[l] : '(no label)')
      const order = [...m.entries()].sort((x, y) => y[1] - x[1] || name(x[0]).localeCompare(name(y[0])))
      const base = opSlot[op] ?? OTHER
      groupsOf.set(op, order.map(([l, n], k) => {
        let color = base
        if (k > 0) {
          const step = Math.min(k, SHADES)
          const key = `${base}:${step}`
          if (!shadeIndex.has(key)) { shadeIndex.set(key, FIRST_SHADE + shades.length); shades.push({ base, step }) }
          color = shadeIndex.get(key) as number
        }
        colorOf.set(`${op}:${l}`, color)
        return { color, name: l >= 0 ? `${opNames[op]} (${labels[l]})` : `${opNames[op]} (no label)`, label: name(l), tasks: n }
      }))
    }
  }
  // Groups in the order of their first task: labelled ones, then those without a label.
  const labelled = new Map<string, { slot: number; name: string }>()
  const unlabelled = new Map<number, { slot: number; name: string }>()
  for (let i = 0; i < tasks.rows; i++) {
    const l = label[i]
    const op = opcode[i]
    const shade = groupsOf.has(op) && !(l >= 0 && old[l]) ? colorOf.get(`${op}:${l}`) : undefined
    if (shade !== undefined) {
      slots[i] = shade
    } else if (l >= 0 && old[l]) {
      slots[i] = KIND_SLOT[labels[l]] ?? OTHER
      if (!labelled.has(`${l}`)) labelled.set(`${l}`, { slot: slots[i], name: labels[l] })
    } else {
      slots[i] = opSlot[op] ?? OTHER
      if (!unlabelled.has(op)) unlabelled.set(op, { slot: slots[i], name: `${opNames[op]} (no label)` })
    }
  }
  const used = new Map<number, Set<string>>()
  for (const { slot, name } of [...labelled.values(), ...unlabelled.values()]) {
    if (!used.has(slot)) used.set(slot, new Set())
    used.get(slot)?.add(name)
  }
  const legend: LegendEntry[] = [...used.entries()].map(([slot, names]) => ({ slot, names: [...names] }))
  for (const [op, groups] of groupsOf) legend.push({ slot: opSlot[op] ?? OTHER, names: [opNames[op]], groups })
  // by slot; in a slot, the names before an opcode with groups (a stable sort)
  legend.sort((a, b) => a.slot - b.slot || Number(!!a.groups) - Number(!!b.groups))
  return { slots, legend, shades }
}

/** Line color token of every resource (`--line-<slot>`): fabric in cool families, one
 * step per bus or link level (global blue, local teal, control indigo); memory ports in
 * the family of their bus side; tensor and vector arrays in warm hues; Neutrino scalar and
 * completion ports a warm grey. */
export function lineSlots(trace: Trace): string[] {
  const nodes = trace.dims.nodes
  const depthOf = (node: number) => String(nodes[node].path).split('.').length - 1
  const buses = trace.dims.buses
  const atts = trace.dims.attachments
  const links = trace.dims.links
  const mems = trace.dims.memories
  const step = (d: number) => Math.max(0, Math.min(4, d))
  return trace.dims.resources.map((r) => {
    const role = String(r.role)
    const cls = String(r.class ?? '')
    if (role === 'pe') return r.kind === 'TensorOps' ? 'tensor' : 'vector'
    if (role === 'scalar' || role === 'complete') return 'scalar'
    if (role === 'mem_port') {
      const mem = mems[r.memory as number]
      if (mem?.type === 'dram') {
        const att = atts.find((a) => a.component === mem.path)
        const busNode = att ? (buses[att.bus as number].node as number) : (mem.node as number)
        return `global-${step(2 * depthOf(busNode))}`
      }
      return 'local-1'
    }
    const family = cls === 'control' ? 'control' : cls === 'local' ? 'local' : 'global'
    if (role === 'link') {
      // Between the levels of its two buses (the deeper end sets the step).
      const l = links[r.link as number]
      const deeper = Math.max(depthOf(buses[l.from_bus as number].node as number),
        depthOf(buses[l.to_bus as number].node as number))
      return family === 'local' ? 'local-0' : `${family}-${step(2 * deeper - 1)}`
    }
    const bus = r.bus as number | null
    if (bus === null) return `${family}-0`
    return family === 'local' ? 'local-0' : `${family}-${step(2 * depthOf(buses[bus].node as number))}`
  })
}
