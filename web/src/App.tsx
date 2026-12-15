import { useEffect, useRef, useState } from 'react'
import { fromDrop, fromFileList, type TraceFiles } from './data/files'
import { WorkerPool, defaultPoolSize } from './data/pool'
import { loadTrace, type Trace } from './data/trace'
import type { Manifest } from './data/manifest'
import { indexLabels } from './data/labels'
import { ChargeCache } from './data/charges'
import { ViewStore } from './state/viewstore'
import { homeRange } from './timeline/rows'
import { shareTaskKinds } from './state/focusqueries'
import { OpenPanel } from './ui/OpenPanel'
import { ServerMenu } from './ui/ServerMenu'
import { addServer, loadServers, removeServer, serverLabel } from './data/servers'
import { LoadReport } from './ui/LoadReport'
import { Workspace } from './ui/Workspace'
import { ThemeToggle } from './ui/ThemeToggle'
import { mapName, parseSourceMap } from './source/srcmap'
import type { LoadedMap } from './source/links'
import { blobText, fetchIndex, parseServerUrl, readText, resetWhole, servedFiles, startConversion, traceUrl, type ServedTrace } from './data/tracefile'
import { ago, bytes, clock } from './ui/format'
import { SourceView } from './source/SourceView'

/** The source maps in memory (the Source view), in the order opened; the error of the last
 * open. A run can use the images of several crates, one map each. */
export interface OpenSourceMap { maps: LoadedMap[]; error: string | null }

/** How to open a raw dump: its old conversion although it is stale, or convert it again
 * after a failure. */
interface OpenHow { old?: boolean; again?: boolean }

const POLL_MS = 1000

/** The status of a raw dump in the list of served traces. */
function rawLabel(t: ServedTrace): string {
  if (t.incomplete && t.status === 'raw') return `incomplete (no summary, last write ${clock(t.modified ?? 0)})`
  const label = statusLabel(t)
  return t.incomplete ? `${label} · incomplete` : label
}

function statusLabel(t: ServedTrace): string {
  switch (t.status) {
    case 'running': return 'run in progress'
    case 'converting': return `converting · ${Math.round(t.seconds ?? 0)} s`
    case 'ready': return 'converted'
    case 'stale': return 'stale conversion'
    case 'failed': return 'conversion failed'
    default: return 'raw dump'
  }
}

/** The served traces whose names contain `filter` (any case), the last written first. */
function newestFirst(traces: ServedTrace[], filter: string): ServedTrace[] {
  const part = filter.trim().toLowerCase()
  return traces.filter((t) => t.name.toLowerCase().includes(part))
    .sort((a, b) => (b.modified ?? 0) - (a.modified ?? 0) || a.name.localeCompare(b.name))
}

type State =
  | { kind: 'idle' }
  | { kind: 'loading'; name: string; done: number; total: number }
  | { kind: 'loaded'; trace: Trace; charges: ChargeCache; store: ViewStore }
  | { kind: 'converting'; base: string; name: string; seconds: number; stale: boolean }
  | { kind: 'error'; message: string; log?: string[]; retry?: { base: string; name: string } }

declare global {
  interface Window { __r2vis?: { trace?: Trace; charges?: ChargeCache; store?: ViewStore; open?: (tf: TraceFiles) => Promise<void>; openSourceMap?: (f: File) => Promise<void>; openUrl?: (u: string, how?: OpenHow) => Promise<void> } }
}

export function App() {
  const [state, setState] = useState<State>({ kind: 'idle' })
  const poolRef = useRef<WorkerPool | null>(null)
  const [showLoad, setShowLoad] = useState(false)
  const [src, setSrc] = useState<OpenSourceMap>({ maps: [], error: null })
  // The traces of an r2t-serve base URL, listed on the start page.
  const [served, setServed] = useState<{ base: string; traces: ServedTrace[] } | null>(null)
  // The servers opened before; the open served trace; a saved server that failed to open.
  const [servers, setServers] = useState(loadServers)
  const [opened, setOpened] = useState<{ base: string; name: string } | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  // The filter of the served list (part of a name).
  const [filter, setFilter] = useState('')
  // Each open counts up; the wait for a conversion stops when another open starts.
  const job = useRef(0)
  const forget = (url: string) => { setServers(removeServer(url)); if (failed === url) setFailed(null) }
  /** Adds a source map; a map that the user opened with the same file name replaces the
   * old one. */
  const openSourceMap = async (file: File) => {
    try {
      const map = parseSourceMap(await blobText(file), file.name)
      const name = mapName(file.name)
      setSrc((s) => {
        const at = s.maps.findIndex((m) => m.name === name && !m.inTrace)
        const maps = at < 0 ? [...s.maps, { name, map }] : s.maps.map((m, k) => (k === at ? { name, map } : m))
        return { maps, error: null }
      })
    } catch (err) {
      setSrc((s) => ({ ...s, error: String((err as Error).message ?? err) }))
    }
  }

  const pool = () => (poolRef.current ??= new WorkerPool(defaultPoolSize()))

  /** Keeps #trace= on the open served trace (a reload reopens it); a local trace clears it. */
  const setFragment = (url: string | null) => {
    const hash = url ? `#trace=${encodeURIComponent(url)}` : ''
    if (location.hash !== hash) history.replaceState(null, '', `${location.pathname}${location.search}${hash}`)
  }

  const open = async (tf: TraceFiles) => {
    job.current++
    setState({ kind: 'loading', name: tf.name, done: 0, total: 1 })
    setOpened(null)
    setFragment(tf.url ?? null)
    try {
      pool().reset()
      resetWhole()
      const trace = await loadTrace(tf, pool(), (done, total) =>
        setState({ kind: 'loading', name: tf.name, done, total }))
      void indexLabels(trace, pool())   // which task labels are shared (task names), in a worker
      shareTaskKinds(trace, pool())     // the attribution worker's task kinds, from these columns
      await loadTraceMaps(tf, trace)
      const charges = new ChargeCache(trace)
      const store = new ViewStore(trace.dims.nodes.map((n) => n.id as number), trace.manifest.end_time, homeRange(trace))
      window.__r2vis = { ...window.__r2vis, trace, charges, store }
      setState({ kind: 'loaded', trace, charges, store })
    } catch (err) {
      setState({ kind: 'error', message: String((err as Error).message ?? err) })
    }
  }

  /** The source maps in the trace (manifest `sources`, format 1.10; gzip from 1.11), as if opened by the
   * user, marked "in trace": they replace those of the previous trace; maps the user
   * opened stay. A map that does not read is reported, the trace still opens. */
  const loadTraceMaps = async (tf: TraceFiles, trace: Trace) => {
    const maps: LoadedMap[] = []
    const errors: string[] = []
    for (const s of trace.manifest.sources ?? []) {
      const f = tf.files.get(s.file)
      try {
        if (!f) throw new Error(`${s.file}: listed in manifest.json, not in the trace`)
        maps.push({ name: mapName(s.file), map: parseSourceMap(await readText(f), s.file), inTrace: true })
      } catch (err) {
        errors.push(String((err as Error).message ?? err))
      }
    }
    setSrc((st) => ({ maps: [...maps, ...st.maps.filter((m) => !m.inTrace)], error: errors.length ? errors.join('; ') : st.error }))
  }

  /** Converts a raw dump on the server (unless it converts already) and waits for it,
   * polling index.json; the dump's entry when it is converted, or null when the conversion
   * failed (the state shows its log) or another open started. */
  const convert = async (base: string, t: ServedTrace, mine: number): Promise<ServedTrace | null> => {
    const stale = t.status === 'stale'
    let st = t.status === 'converting' ? t : await startConversion(base, t.name)
    for (;;) {
      if (mine !== job.current) return null
      if (st.status === 'running') throw new Error(`${t.name} is a run in progress (no summary.json, written in the last 2 minutes): open it when the run ends.`)
      if (st.status === 'failed') {
        setState({ kind: 'error', message: `The conversion of ${t.name} failed; the last lines of its log:`, log: st.log ?? [], retry: { base, name: t.name } })
        return null
      }
      // not converting (a conversion by another server ended): start one
      if (st.status === 'raw' || st.status === 'stale') st = await startConversion(base, t.name)
      setState({ kind: 'converting', base, name: t.name, seconds: st.seconds ?? 0, stale })
      await new Promise((r) => setTimeout(r, POLL_MS))
      if (mine !== job.current) return null
      const traces = await fetchIndex(base)
      setServed({ base, traces })
      const now = traces.find((x) => x.name === t.name)
      if (!now) throw new Error(`${base}: the server no longer lists ${t.name}`)
      if (now.status === 'ready') return now
      st = now
    }
  }

  /** A server base URL lists its traces; a trace URL opens that trace (a raw dump after its
   * conversion). A server that answers is kept in the recent servers; a saved one that fails
   * can be removed. */
  const openUrl = async (input: string, how: OpenHow = {}) => {
    const mine = ++job.current
    let base: string | null = null
    try {
      const parsed = parseServerUrl(input)
      base = parsed.base
      const traces = await fetchIndex(parsed.base)
      setServers(addServer(parsed.base))
      setFailed(null)
      setServed({ base: parsed.base, traces })
      if (parsed.trace === null) {
        // the trace (if any) is closed: the workers forget it (footers, decoded groups), and
        // its maps go (else the start page shows them instead of the list)
        pool().reset()
        setSrc((st) => ({ ...st, maps: st.maps.filter((m) => !m.inTrace) }))
        setFragment(parsed.base)
        setState({ kind: 'idle' })
        return
      }
      let t = traces.find((x) => x.name === parsed.trace)
      if (!t) throw new Error(`${parsed.base}: no trace named ${parsed.trace} (the server lists ${traces.map((x) => x.name).join(', ') || 'none'})`)
      if (t.kind === 'raw' && !(t.status === 'ready' || (how.old && t.status === 'stale'))) {
        setFragment(traceUrl(parsed.base, t.name))    // a reload waits for the same conversion
        if (t.status === 'failed' && !how.again) {
          setState({ kind: 'error', message: `The conversion of ${t.name} failed; the last lines of its log:`, log: t.log ?? [], retry: { base: parsed.base, name: t.name } })
          return
        }
        const done = await convert(parsed.base, t, mine)
        if (!done) return
        t = done
      }
      await open({ name: t.name, files: servedFiles(parsed.base, t), url: traceUrl(parsed.base, t.name) })
      setOpened({ base: parsed.base, name: t.name })
    } catch (err) {
      if (base && loadServers().some((s) => s.url === base)) setFailed(base)
      setState({ kind: 'error', message: String((err as Error).message ?? err) })
    }
  }

  // The views of an open trace read the maps from its store (task tooltips, Show source).
  useEffect(() => { if (state.kind === 'loaded') state.store.sourceMaps.set(src.maps) }, [state, src.maps])

  useEffect(() => {
    window.__r2vis = { ...window.__r2vis, open, openSourceMap, openUrl }
    const fromHash = new URLSearchParams(location.hash.slice(1)).get('trace')
    if (fromHash) void openUrl(fromHash)
    return () => poolRef.current?.terminate()
  }, [])

  const onFiles = (list: FileList) => {
    try { void open(fromFileList(list)) } catch (err) { setState({ kind: 'error', message: String((err as Error).message) }) }
  }
  const onDrop = async (dt: DataTransfer) => {
    try { await open(await fromDrop(dt)) } catch (err) { setState({ kind: 'error', message: String((err as Error).message) }) }
  }

  return (
    <div className="app">
      <header className="header">
        <h1>r2-vis</h1>
        {state.kind === 'loaded' && (
          <span className="meta">
            {state.trace.name} · {state.trace.manifest.end_time.toLocaleString()} cycles ·{' '}
            {state.trace.facts.tasks.rows.toLocaleString()} tasks
            <Ended manifest={state.trace.manifest} />
          </span>
        )}
        <span className="spacer" />
        {state.kind === 'loaded' && (
          <button className={showLoad ? 'button active' : 'button'} onClick={() => setShowLoad(!showLoad)}>
            Loaded in {Math.round(state.trace.load.totalMs)} ms
          </button>
        )}
        {state.kind === 'loaded' && (
          <ServerMenu servers={servers} onServer={(u) => void openUrl(u)} onRemove={forget}
            current={opened && served?.base === opened.base ? { base: opened.base, traces: served.traces.map((t) => t.name), open: opened.name } : null}
            onTrace={(base, name) => void openUrl(traceUrl(base, name))} />
        )}
        {(state.kind === 'loaded' || src.maps.length > 0) && <OpenPanel compact onFiles={onFiles} onDrop={onDrop} />}
        <ThemeToggle />
      </header>
      <main className="main">
        {state.kind !== 'loaded' && src.maps.length > 0 && (
          <div className="workspace">
            <nav className="tabs"><button className="tab active">Source</button></nav>
            <div className="workspace-body">
              <div className="pane" style={{ display: 'flex', flex: '1 1 auto' }}>
                <SourceView maps={src.maps} error={src.error} onOpen={(f) => void openSourceMap(f)} />
              </div>
            </div>
          </div>
        )}
        {state.kind !== 'loaded' && !src.maps.length && (
          <OpenPanel onFiles={onFiles} onDrop={onDrop} onSourceMap={(f) => void openSourceMap(f)} onUrl={(u) => void openUrl(u)}
            recent={<ServerMenu servers={servers} onServer={(u) => void openUrl(u)} onRemove={forget} />}>
            {state.kind === 'loading' && (
              <>
                <div>Loading {state.name}…</div>
                <div className="progress"><div style={{ width: `${(100 * state.done) / state.total}%` }} /></div>
              </>
            )}
            {state.kind === 'converting' && (
              <>
                <div className="converting">Converting {state.name} · {Math.round(state.seconds)} s</div>
                {state.stale && (
                  <button className="button small" onClick={() => void openUrl(traceUrl(state.base, state.name), { old: true })}>
                    Open the old conversion instead
                  </button>
                )}
              </>
            )}
            {state.kind === 'error' && <div className="error">{state.message}</div>}
            {state.kind === 'error' && state.log && <pre className="log">{state.log.join('\n')}</pre>}
            {state.kind === 'error' && state.retry && (
              <button className="button small" onClick={() => state.retry && void openUrl(traceUrl(state.retry.base, state.retry.name), { again: true })}>
                Convert again
              </button>
            )}
            {state.kind === 'error' && failed && (
              <button className="button small" onClick={() => forget(failed)}>Remove {serverLabel(failed)} from the recent servers</button>
            )}
            {src.error && <div className="error">{src.error}</div>}
            {served && state.kind !== 'loading' && served.traces.length > 1 && (
              <input className="served-filter" type="search" placeholder={`Filter ${served.traces.length} traces by name`}
                value={filter} onChange={(e) => setFilter(e.target.value)} />
            )}
            {served && state.kind !== 'loading' && (
              // a list of many traces scrolls; the field and the messages above stay in view
              <div className="served-list"><table className="served">
                <tbody>{newestFirst(served.traces, filter).map((t) => (
                  <tr key={t.name}>
                    <td><button className="link" onClick={() => void openUrl(traceUrl(served.base, t.name))}>{t.name}</button></td>
                    <td className="num">{Object.keys(t.files).length ? bytes(Object.values(t.files).reduce((a, b) => a + b, 0)) : ''}</td>
                    <td className="modified" title={t.modified ? new Date(t.modified * 1000).toLocaleString() : undefined}>{t.modified ? ago(t.modified) : ''}</td>
                    <td className="status">{t.kind === 'raw' ? rawLabel(t) : ''}</td>
                  </tr>
                ))}</tbody>
              </table></div>
            )}
          </OpenPanel>
        )}
        {state.kind === 'loaded' && (
          <Workspace key={state.trace.name + state.trace.load.totalMs} trace={state.trace}
            charges={state.charges} pool={pool()} store={state.store} source={src} onOpenSource={(f) => void openSourceMap(f)} />
        )}
        {state.kind === 'loaded' && showLoad && (
          <div className="overlay" onClick={() => setShowLoad(false)}>
            <div onClick={(e) => e.stopPropagation()}><LoadReport trace={state.trace} /></div>
          </div>
        )}
      </main>
    </div>
  )
}

/** How the run ended (format 1.16), when it did not finish normally: a panic (at the trace's
 * last cycle; the message as a tooltip) or a fatal error (a deadlock included). */
function Ended({ manifest }: { manifest: Manifest }) {
  if (manifest.ended === 'panic') {
    return <span className="badge warn ended" title={manifest.panic ?? undefined}>ended: panic at cycle {manifest.end_time.toLocaleString()}</span>
  }
  if (manifest.ended === 'fatal') return <span className="badge warn ended">ended: fatal</span>
  return null
}
