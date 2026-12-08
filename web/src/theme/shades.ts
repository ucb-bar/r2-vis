// The colors of the label groups of one opcode (colors.ts): a family of hues around the
// opcode's base hue, the same hues in the light and the dark theme. The family spans
// HUE_BELOW below to HUE_ABOVE above the base hue; a side that has another opcode's hue
// within its span plus HUE_GAP ends HUE_GAP before that hue (the Muon orange: amber above,
// so about 0 to 60 degrees: red, orange, magenta). The base color is the first; each next
// hue (and chroma factor) is chosen greedily, scored on the worse of the two themes: the
// smallest separation, as a fraction of the targets (CVD Delta E 8, normal Delta E 15; Delta E
// in OKLab x100, CVD as Machado 2009 protan and deutan at severity 1), from the colors chosen
// before and from every other opcode color (against another opcode color the target is
// capped at the base color's own separation from it). Per theme only the lightness adapts:
// the base lightness when it meets the targets, else steps of L_STEP up to L_STEPS (the
// smallest step within 5 % of the best). Every color has 2:1 contrast with its surface. A
// color below the targets is listed in `short` (regress logs it), and `bounds` says why the
// family spans what it does.

export const SHADES = 6
const HUE_BELOW = 40
const HUE_ABOVE = 35
/** the distance kept from another opcode's hue next to the family */
const HUE_GAP = 15
const HUE_STEP = 2.5
const L_STEP = 0.06
const L_STEPS = 3
/** chroma factors of a candidate (gamut permitting) */
const CHROMA = [1, 1.3]
const CVD_TARGET = 8
const NORMAL_TARGET = 15
const MIN_CONTRAST = 2

type Rgb = [number, number, number]   // 0..255

const s2l = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
const l2s = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055)
const linear = (c: Rgb): Rgb => c.map((v) => s2l(v / 255)) as Rgb

function toLab([r, g, b]: Rgb): Rgb {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  return [0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s]
}

function fromLab([L, a, b]: Rgb): Rgb {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s]
}

const toRgb = (lin: Rgb): Rgb => lin.map((c) => Math.round(255 * l2s(Math.max(0, Math.min(1, c))))) as Rgb

export function hex(c: Rgb): string {
  return `#${c.map((v) => v.toString(16).padStart(2, '0')).join('')}`
}

const MACHADO: Record<'protan' | 'deutan', number[][]> = {
  protan: [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]],
  deutan: [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.011820, 0.042940, 0.968881]],
}

function simulate(lin: Rgb, kind: 'protan' | 'deutan'): Rgb {
  const M = MACHADO[kind]
  return M.map((row) => Math.max(0, Math.min(1, row[0] * lin[0] + row[1] * lin[1] + row[2] * lin[2]))) as Rgb
}

const dist = (x: Rgb, y: Rgb) => 100 * Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2])

/** Delta E (OKLab x100) of two colors: [worst of protan and deutan, normal vision]. */
export function separation(a: Rgb, b: Rgb): [number, number] {
  const la = linear(a)
  const lb = linear(b)
  const cvd = Math.min(...(['protan', 'deutan'] as const).map((k) => dist(toLab(simulate(la, k)), toLab(simulate(lb, k)))))
  return [cvd, dist(toLab(la), toLab(lb))]
}

/** WCAG contrast ratio. */
export function contrast(a: Rgb, b: Rgb): number {
  const lum = (c: Rgb) => { const [r, g, bl] = linear(c); return 0.2126 * r + 0.7152 * g + 0.0722 * bl }
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

/** A color of OKLCH lightness L, chroma C (reduced until it is in sRGB) and hue H (degrees). */
function oklch(L: number, C: number, H: number): Rgb {
  const r = (H * Math.PI) / 180
  for (let c = C; c > 0; c -= 0.002) {
    const lin = fromLab([L, c * Math.cos(r), c * Math.sin(r)])
    if (lin.every((v) => v >= -1e-4 && v <= 1 + 1e-4)) return toRgb(lin)
  }
  return toRgb(fromLab([L, 0, 0]))
}

/** One theme of an opcode's family: its base color, the surface, the other opcode colors. */
export interface FamilyTheme { base: Rgb; surface: Rgb; others: Rgb[] }

const lchOf = (c: Rgb): [number, number, number] => {
  const [L, a, b] = toLab(linear(c))
  return [L, Math.hypot(a, b), ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360]
}

/** The colors of `n` label groups of an opcode in each theme of `themes` (the first is the
 * base color; see the file text); `short`: the colors below the targets (theme, group,
 * smallest fraction of the targets, nearest: a group index or "opcode N" for others[N]);
 * `bounds`: the hue span around the base hue and why. */
export function familyOf(themes: FamilyTheme[], n = SHADES): {
  colors: Rgb[][]
  short: { theme: number; k: number; fraction: number; nearest: string }[]
  bounds: { below: number; above: number; why: string[] }
} {
  const t0 = themes[0]
  const [, , H0] = lchOf(t0.base)
  // the hue span: a side ends HUE_GAP before another opcode's hue near it
  let below = HUE_BELOW
  let above = HUE_ABOVE
  const why: string[] = []
  t0.others.forEach((o, j) => {
    const [, C, H] = lchOf(o)
    if (C < 0.04) return                          // grey: no hue
    const d = ((H - H0 + 540) % 360) - 180          // signed hue distance from the base
    if (d > 0 && d < HUE_ABOVE + HUE_GAP) { above = Math.min(above, Math.max(0, d - HUE_GAP)); why.push(`opcode ${j} hue +${d.toFixed(1)}: above to +${above.toFixed(1)}`) }
    if (d < 0 && -d < HUE_BELOW + HUE_GAP) { below = Math.min(below, Math.max(0, -d - HUE_GAP)); why.push(`opcode ${j} hue ${d.toFixed(1)}: below to -${below.toFixed(1)}`) }
  })
  if (!why.length) why.push(`no opcode hue within ${HUE_BELOW + HUE_GAP} degrees: -${HUE_BELOW}/+${HUE_ABOVE}`)
  const per = themes.map((t) => {
    const [L0, C0] = lchOf(t.base)
    const need = t.others.map((o) => { const [c, v] = separation(t.base, o); return [Math.min(c, CVD_TARGET), Math.min(v, NORMAL_TARGET)] })
    return { t, L0, C0, need, chosen: [t.base] as Rgb[] }
  })
  // the smallest fraction of the targets of a color in a theme, and what it is nearest to
  const fit = (p: (typeof per)[number], c: Rgb): { fraction: number; nearest: string } => {
    let fraction = Infinity
    let nearest = ''
    p.chosen.forEach((g, j) => { const [cv, nv] = separation(c, g); const f = Math.min(cv / CVD_TARGET, nv / NORMAL_TARGET); if (f < fraction) { fraction = f; nearest = String(j) } })
    p.t.others.forEach((o, j) => { const [cv, nv] = separation(c, o); const f = Math.min(cv / p.need[j][0], nv / p.need[j][1]); if (f < fraction) { fraction = f; nearest = `opcode ${j}` } })
    return { fraction, nearest }
  }
  const steps = [0]
  for (let i = 1; i <= L_STEPS; i++) steps.push(i * L_STEP, -i * L_STEP)
  // the color of a hue and chroma factor in a theme: the base lightness when it meets the
  // targets, else the best step (the smallest within 5 % of the best)
  const inTheme = (p: (typeof per)[number], H: number, k: number) => {
    const opts = steps.map((dL) => ({ dL, c: oklch(p.L0 + dL, p.C0 * k, H) }))
      .filter((o) => contrast(o.c, p.t.surface) >= MIN_CONTRAST).map((o) => ({ ...o, ...fit(p, o.c) }))
    if (!opts.length) return null
    const flat = opts.find((o) => o.dL === 0)
    if (flat && flat.fraction >= 1) return flat
    const top = Math.max(...opts.map((o) => o.fraction))
    return opts.filter((o) => o.fraction >= top * 0.95).sort((x, y) => Math.abs(x.dL) - Math.abs(y.dL) || y.fraction - x.fraction)[0]
  }
  const short: { theme: number; k: number; fraction: number; nearest: string }[] = []
  for (let g = 1; g < n; g++) {
    let best: { score: number; dL: number; picks: NonNullable<ReturnType<typeof inTheme>>[] } | null = null
    for (let H = H0 - below; H <= H0 + above + 1e-9; H += HUE_STEP) {
      for (const k of CHROMA) {
        const picks = per.map((p) => inTheme(p, H, k))
        if (picks.some((x) => x === null)) continue
        const ok = picks as NonNullable<ReturnType<typeof inTheme>>[]
        const score = Math.min(...ok.map((x) => x.fraction))
        const dL = ok.reduce((sum, x) => sum + Math.abs(x.dL), 0)
        if (!best || score > best.score + 1e-9 || (Math.abs(score - best.score) <= 1e-9 && dL < best.dL)) best = { score, dL, picks: ok }
      }
    }
    if (!best) break
    best.picks.forEach((x, i) => {
      if (x.fraction < 1) short.push({ theme: i, k: g, fraction: x.fraction, nearest: x.nearest })
      per[i].chosen.push(x.c)
    })
  }
  return { colors: per.map((p) => p.chosen), short, bounds: { below, above, why } }
}

/** The shade that the label groups after the SHADES-th share: the base color at a third of
 * its chroma. */
export function otherLabelsShade(base: Rgb): Rgb {
  const [L, a, b] = toLab(linear(base))
  return toRgb(fromLab([L, a * 0.35, b * 0.35]))
}
