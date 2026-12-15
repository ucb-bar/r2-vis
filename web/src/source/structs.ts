// Decoding argument bytes of the run (spawn_args, blocks) into field rows: by a struct layout
// of the source map (version 3 `types`), or, without a layout, as hex words.

/** A field of a struct layout (source map version 3 `types`). */
export interface StructField {
  name: string
  offset: number
  bytes: number
  /** a primitive (u8 ... i64, f32, f64, bool, ptr, char), "bytes" (hex), or a struct name */
  type: string
  /** array dimensions, outermost first (`bytes` covers the whole array) */
  dims?: number[]
  meaning?: string
  /** a C-like enum: the names of its values */
  variants?: Record<string, number>
}

export interface StructType {
  bytes: number
  fields: StructField[]
}

export type Types = Record<string, StructType>

/** A decoded field: a value (null: past the bytes in the trace), or children (a nested
 * struct or an array; `hidden`: elements past the shown ones). */
export interface FieldRow {
  name: string
  type: string
  offset: number
  bytes: number
  value: string | null
  meaning?: string
  children?: FieldRow[]
  hidden?: FieldRow[]
}

/** Formats an unsigned 64-bit value as an address when it lies in a memory, else null. */
export type AddressText = (v: number) => string | null

/** The most elements of an array shown before a fold. */
export const ARRAY_SHOWN = 16

const SIZES: Record<string, number> = {
  u8: 1, u16: 2, u32: 4, u64: 8, i8: 1, i16: 2, i32: 4, i64: 8, f32: 4, f64: 8, bool: 1, ptr: 8, char: 4,
}

/** The fields of struct `type` decoded from `data` (the bytes in the trace; a field past
 * them has the value null). An unknown type gives no rows. */
export function decodeStruct(types: Types, type: string, data: Uint8Array, address: AddressText): FieldRow[] {
  const t = types[type]
  if (!t) return []
  return t.fields.map((f) => decodeField(types, f, 0, data, address))
}

function decodeField(types: Types, f: StructField, base: number, data: Uint8Array, address: AddressText): FieldRow {
  const offset = base + f.offset
  if (f.dims?.length) return decodeArray(types, f, f.dims, f.name, offset, f.bytes, data, address)
  return decodeValue(types, f, f.name, offset, f.bytes, data, address)
}

function decodeArray(types: Types, f: StructField, dims: number[], name: string, offset: number, bytes: number,
  data: Uint8Array, address: AddressText): FieldRow {
  const [n, ...inner] = dims
  const size = n > 0 ? bytes / n : 0
  const element = (i: number): FieldRow => (inner.length
    ? decodeArray(types, f, inner, `${name}[${i}]`, offset + i * size, size, data, address)
    : decodeValue(types, f, `${name}[${i}]`, offset + i * size, size, data, address))
  const shown = Array.from({ length: Math.min(n, ARRAY_SHOWN) }, (_, i) => element(i))
  const hidden = n > ARRAY_SHOWN ? Array.from({ length: n - ARRAY_SHOWN }, (_, i) => element(ARRAY_SHOWN + i)) : undefined
  return { name, type: `${f.type}[${dims.join('][')}]`, offset, bytes, value: null, meaning: f.meaning, children: shown, hidden }
}

function decodeValue(types: Types, f: StructField, name: string, offset: number, bytes: number,
  data: Uint8Array, address: AddressText): FieldRow {
  const row: FieldRow = { name, type: f.type, offset, bytes, value: null, meaning: f.meaning }
  const nested = types[f.type]
  if (nested) {
    row.children = nested.fields.map((g) => decodeField(types, g, offset, data, address))
    return row
  }
  if (offset + bytes > data.length) return row
  row.value = primitiveText(f.type, data.subarray(offset, offset + bytes), address, f.variants)
  return row
}

/** The display text of a primitive value: an address for a u64 or ptr in a memory, else a
 * decimal number; a float; true or false; an enum's variant name; hex for "bytes" and for
 * a type it does not know. */
export function primitiveText(type: string, b: Uint8Array, address: AddressText,
  variants?: Record<string, number>): string {
  const size = SIZES[type]
  if (size === undefined || size !== b.length) return hexText(b)
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength)
  let num: number | bigint
  switch (type) {
    case 'u8': num = view.getUint8(0); break
    case 'u16': num = view.getUint16(0, true); break
    case 'u32': num = view.getUint32(0, true); break
    case 'i8': num = view.getInt8(0); break
    case 'i16': num = view.getInt16(0, true); break
    case 'i32': num = view.getInt32(0, true); break
    case 'i64': num = view.getBigInt64(0, true); break
    case 'f32': return String(view.getFloat32(0, true))
    case 'f64': return String(view.getFloat64(0, true))
    case 'bool': return view.getUint8(0) ? 'true' : 'false'
    case 'char': return JSON.stringify(String.fromCodePoint(view.getUint32(0, true) & 0x1fffff))
    default: {                        // u64, ptr
      const v = view.getBigUint64(0, true)
      const text = v <= BigInt(Number.MAX_SAFE_INTEGER) ? address(Number(v)) : null
      if (text) return text
      num = v
    }
  }
  if (variants) {
    const name = Object.entries(variants).find(([, x]) => BigInt(x) === BigInt(num))?.[0]
    if (name) return `${name} (${num})`
  }
  return String(num)
}

/** Bytes as hex, low address first ("00 01 ff"). */
export function hexText(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join(' ')
}

/** Bytes as rows of 8-byte words, each with its offset ("+0x10"): the first `shown` bytes,
 * and the rest. */
export function hexWords(data: Uint8Array, shown: number): { shown: FieldRow[]; hidden: FieldRow[] } {
  const rows: FieldRow[] = []
  for (let o = 0; o < data.length; o += 8) {
    const b = data.subarray(o, Math.min(o + 8, data.length))
    rows.push({ name: `+0x${o.toString(16)}`, type: 'bytes', offset: o, bytes: b.length, value: hexText(b) })
  }
  const k = Math.ceil(shown / 8)
  return { shown: rows.slice(0, k), hidden: rows.slice(k) }
}

/** The layout of a program's arguments (map version 3 `programs[].args`): its struct in
 * `types`, or, for a type that is not a struct (`u64`), one field `args` of that type; null
 * for a type the map does not describe. */
export function argsLayout(types: Types | undefined, type: string | undefined, bytes: number):
  { types: Types; type: string } | null {
  if (!type) return null
  if (types?.[type]) return { types, type }
  if (SIZES[type] === undefined) return null
  return { types: { args: { bytes, fields: [{ name: 'args', offset: 0, bytes: SIZES[type], type }] } }, type: 'args' }
}

/** A layout of one unsigned field that fills a struct of 1, 2, 4 or 8 bytes (the only layout
 * certain without the map's types: map version 2 child_args with one field). */
export function singleFieldType(name: string, bytes: number): Types | null {
  const type = { 1: 'u8', 2: 'u16', 4: 'u32', 8: 'u64' }[bytes]
  return type ? { single: { bytes, fields: [{ name, offset: 0, bytes, type }] } } : null
}
