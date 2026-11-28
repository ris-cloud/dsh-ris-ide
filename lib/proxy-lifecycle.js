/**
 * Proxy service lifecycle: the engine only runs while its upstream SOCKS is up.
 *
 * Three phases, persisted in `<proxyHome>/proxy-state.json` so the plugin, the
 * daemon and the maintenance page all read the same story:
 *
 *   running  the engine + bridge + git entry are up and the upstream answered
 *            the last probe;
 *   pending  待启动 — the user asked for the service but the SOCKS host is not
 *            reachable (or was lost while running): nothing is forwarded, and a
 *            watcher keeps probing so it can come up on its own;
 *   stopped  the user (or a teardown) asked for it to be down.
 *
 * Rules that the phases encode (and that a plain "is the process alive?" check
 * cannot):
 *   - start first probes SOCKS; an unreachable upstream never spawns an engine
 *     that would only fail per-connection, it parks in `pending`;
 *   - a running engine that loses SOCKS for SOCKS_DOWN_STOP_MS is stopped, the
 *     phase becomes `pending`, and the same watcher re-starts it when SOCKS
 *     returns (never with an elevation prompt: see `toggle` in ui.js);
 *   - the system-level bridge (ProxyBridge) follows the service: started with it,
 *     stopped with it, including the automatic stop/restart above.
 *
 * `pending` deliberately does NOT survive the process that owns it: the file names
 * `owner` and a snapshot from another process treats a pending state whose owner
 * is gone as `stopped`. That is the "不跨进程保留" rule — a wait only exists while
 * somebody is there to do the waiting.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pidAlive, probeSocks, proxyHomeDir, proxyPid, readProxyConfig, startProxy, stopProxy } from './proxy.js'
import { startRedirectors, stopRedirector } from './redirector.js'

export const PROXY_STATE_FILENAME = 'proxy-state.json'
export const PHASE_RUNNING = 'running'
export const PHASE_STOPPED = 'stopped'
export const PHASE_PENDING = 'pending'
/** While 待启动: how often to re-probe the SOCKS host. */
export const WAIT_PROBE_MS = 5000
/** While running: how often to check the upstream is still there. */
export const RUNNING_PROBE_MS = 10000
/** How long a running engine may be cut off from SOCKS before it is stopped. */
export const SOCKS_DOWN_STOP_MS = 60000
/** A single probe may not hang the watcher. */
export const SOCKS_PROBE_TIMEOUT_MS = 3000

const defaultDeps = {
  now: () => Date.now(),
  probe: (socks) => probeSocks(socks, { timeoutMs: SOCKS_PROBE_TIMEOUT_MS }),
  startEngine: (cwd) => startProxy(cwd),
  stopEngine: (cwd) => stopProxy(cwd),
  startBridge: (options) => startRedirectors(options),
  stopBridge: (options) => stopRedirector(options),
  readConfig: (cwd) => readProxyConfig(cwd),
  readPid: (cwd) => proxyPid(cwd),
  isAlive: (pid) => pidAlive(pid),
  timers: {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle),
  },
}

/** @type {typeof defaultDeps} */
let deps = { ...defaultDeps }

/** The workspace this process is watching, or null when nothing is armed. */
let watch = null
/** The single pending timer (one probe loop, never one per call). */
let timer = null
let ticking = false
let listener = null
let phase = {
  phase: PHASE_STOPPED,
  since: 0,
  owner: 0,
  cwd: '',
  pid: null,
  socksOk: null,
  socksError: '',
  downSince: null,
  waitingSince: null,
  checkedAt: 0,
  reason: '',
  bridge: null,
}

/** Where the shared phase lives. */
export function proxyStatePath() {
  return join(proxyHomeDir(), PROXY_STATE_FILENAME)
}

/**
 * Raw persisted phase, or null when nothing was ever written.
 * Never throws: a corrupt file must not break the proxy page.
 */
export function readProxyServiceState() {
  try {
    const parsed = JSON.parse(readFileSync(proxyStatePath(), 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return null
    if (parsed.phase !== PHASE_RUNNING && parsed.phase !== PHASE_PENDING && parsed.phase !== PHASE_STOPPED) return null
    return parsed
  } catch {
    return null
  }
}

function persist() {
  try {
    mkdirSync(dirname(proxyStatePath()), { recursive: true, mode: 0o700 })
    writeFileSync(proxyStatePath(), `${JSON.stringify(phase, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  } catch {
    /* the in-memory phase is still authoritative for this process */
  }
}

function snapshotOf() {
  const inMemory = watch !== null
  const source = inMemory ? phase : (readProxyServiceState() ?? phase)
  // In this process the phase is authoritative by definition: the waiter is right
  // here, even if a pid check for our own pid would say whatever it says.
  const ownerAlive = inMemory || (source.owner > 0 ? deps.isAlive(source.owner) === true : false)
  // 待启动 only lives as long as the process doing the waiting.
  const effective = source.phase === PHASE_PENDING && ownerAlive !== true ? PHASE_STOPPED : source.phase
  const waitingSince = typeof source.waitingSince === 'number' ? source.waitingSince : null
  const downSince = typeof source.downSince === 'number' ? source.downSince : null
  return {
    phase: effective,
    since: typeof source.since === 'number' ? source.since : 0,
    cwd: typeof source.cwd === 'string' ? source.cwd : '',
    owner: typeof source.owner === 'number' ? source.owner : 0,
    socksOk: typeof source.socksOk === 'boolean' ? source.socksOk : null,
    socksError: typeof source.socksError === 'string' ? source.socksError : '',
    waitingSince: effective === PHASE_PENDING ? waitingSince : null,
    waitingMs: effective === PHASE_PENDING && waitingSince !== null ? Math.max(0, deps.now() - waitingSince) : 0,
    downSince: effective === PHASE_RUNNING ? downSince : null,
    downMs: effective === PHASE_RUNNING && downSince !== null ? Math.max(0, deps.now() - downSince) : 0,
    stopAfterMs: SOCKS_DOWN_STOP_MS,
    checkedAt: typeof source.checkedAt === 'number' ? source.checkedAt : 0,
    reason: typeof source.reason === 'string' ? source.reason : '',
    bridge: source.bridge ?? null,
    watching: inMemory,
  }
}

/** Phase + diagnostics for views; safe from any process. */
export function proxyServiceSnapshot() {
  return snapshotOf()
}

function emit() {
  if (listener === null) return
  try {
    listener(snapshotOf())
  } catch {
    /* a broken listener must not stop the probe loop */
  }
}

/** Observe phase transitions (the daemon uses this for idle-exit bookkeeping). */
export function setProxyPhaseListener(fn) {
  listener = typeof fn === 'function' ? fn : null
}

function setPhase(next, patch = {}) {
  const nowMs = deps.now()
  const changed = phase.phase !== next
  phase = Object.assign({}, phase, patch, {
    phase: next,
    owner: process.pid,
    cwd: watch !== null ? watch.cwd : (typeof patch.cwd === 'string' ? patch.cwd : phase.cwd),
    since: changed ? nowMs : phase.since,
    checkedAt: nowMs,
  })
  persist()
  if (changed) emit()
  return phase
}

function updatePhase(patch) {
  phase = Object.assign({}, phase, patch, { owner: process.pid, cwd: watch !== null ? watch.cwd : phase.cwd })
  persist()
}

function disarm() {
  if (timer !== null) {
    try {
      deps.timers.clearTimeout(timer)
    } catch {
      /* ignore */
    }
    timer = null
  }
}

function arm(ms) {
  disarm()
  const handle = deps.timers.setTimeout(() => {
    timer = null
    void tick()
  }, ms)
  timer = handle ?? null
  if (timer !== null && typeof timer.unref === 'function') timer.unref()
}

async function probeOnce(config) {
  try {
    const result = await deps.probe(config.socks)
    return result !== null && typeof result === 'object' ? result : { ok: false, error: '探测没有返回结果' }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  }
}

function bridgeSummary(result) {
  if (result === null || typeof result !== 'object') return null
  const started = Array.isArray(result.started) ? result.started : []
  const skipped = Array.isArray(result.skipped) ? result.skipped : []
  return { running: result.running === true, started: started.length, skipped: skipped.length, reason: skipped[0]?.reason ?? '' }
}

async function syncGit(enabled) {
  if (watch === null || typeof watch.syncGit !== 'function') return null
  try {
    return await watch.syncGit({ cwd: watch.cwd, host: watch.gitHost, enabled })
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  }
}

async function startBridge() {
  const start = watch !== null && typeof watch.startBridge === 'function' ? watch.startBridge : deps.startBridge
  try {
    return await start({ interactive: watch !== null && watch.interactive === true })
  } catch (error) {
    return { started: [], skipped: [{ side: '', reason: String(error?.message ?? error) }], running: false }
  }
}

async function stopBridge() {
  const stop = watch !== null && typeof watch.stopBridge === 'function' ? watch.stopBridge : deps.stopBridge
  try {
    return await stop()
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  }
}

/** Spawn engine → bridge → git entry, in that order (a tunnel nobody intercepts). */
async function launch() {
  const cwd = watch.cwd
  const engine = await deps.startEngine(cwd)
  if (engine === null || typeof engine !== 'object' || engine.ok !== true) {
    setPhase(PHASE_STOPPED, {
      pid: null,
      socksOk: true,
      socksError: '',
      downSince: null,
      waitingSince: null,
      bridge: null,
      reason: engine?.error ?? '代理未能启动',
    })
    disarm()
    watch = null
    emit()
    return { ok: false, phase: PHASE_STOPPED, engine: engine ?? { ok: false }, reason: engine?.error ?? '代理未能启动' }
  }
  const redirector = await startBridge()
  const git = await syncGit(true)
  setPhase(PHASE_RUNNING, {
    pid: typeof engine.pid === 'number' ? engine.pid : null,
    socksOk: true,
    socksError: '',
    downSince: null,
    waitingSince: null,
    bridge: bridgeSummary(redirector),
    reason: '',
  })
  const pendingReason = redirector !== null && redirector.running === false && Array.isArray(redirector.skipped) && redirector.skipped.length > 0
    ? '系统层拦截未启动，可在代理页手动启动桥接'
    : ''
  if (pendingReason !== '') updatePhase({ reason: pendingReason })
  arm(RUNNING_PROBE_MS)
  return { ok: true, phase: PHASE_RUNNING, engine, redirector, git }
}

/** Stop git entry → bridge → engine (the documented teardown order). */
async function teardownNetwork() {
  const git = await syncGit(false)
  const redirector = await stopBridge()
  const engine = watch === null ? { ok: true, stopped: false } : await deps.stopEngine(watch.cwd)
  return { engine, redirector, git }
}

async function autoStop(socksError) {
  const wasRunning = phase.phase === PHASE_RUNNING
  const stopped = await teardownNetwork()
  setPhase(PHASE_PENDING, {
    pid: null,
    socksOk: false,
    socksError,
    downSince: null,
    waitingSince: deps.now(),
    bridge: null,
    reason: wasRunning
      ? `SOCKS 连续 ${Math.round(SOCKS_DOWN_STOP_MS / 1000)} 秒不通，代理已停止，正在等待恢复`
      : `SOCKS 不通（${socksError}），已进入待启动`,
  })
  arm(WAIT_PROBE_MS)
  return stopped
}

/**
 * One probe. Exported so tests drive the state machine without wall-clock waits.
 */
export async function proxyLifecycleTick() {
  if (ticking) return snapshotOf()
  if (watch === null) return snapshotOf()
  ticking = true
  try {
    if (phase.phase === PHASE_PENDING) {
      const config = deps.readConfig(watch.cwd)
      const probe = await probeOnce(config)
      updatePhase({ socksOk: probe.ok === true, socksError: probe.ok === true ? '' : (probe.error ?? ''), checkedAt: deps.now() })
      if (probe.ok === true) {
        await launch()
        return snapshotOf()
      }
      arm(WAIT_PROBE_MS)
      return snapshotOf()
    }
    // Running: the engine must still be there, and the upstream must still answer.
    if (deps.readPid(watch.cwd) === null) {
      await syncGit(false)
      await stopBridge()
      setPhase(PHASE_STOPPED, { pid: null, downSince: null, waitingSince: null, bridge: null, reason: '代理引擎已退出，服务已停止' })
      disarm()
      watch = null
      emit()
      return snapshotOf()
    }
    const config = deps.readConfig(watch.cwd)
    const probe = await probeOnce(config)
    if (probe.ok === true) {
      if (phase.downSince !== null) updatePhase({ downSince: null, socksOk: true, socksError: '', checkedAt: deps.now() })
      arm(RUNNING_PROBE_MS)
      return snapshotOf()
    }
    const downSince = typeof phase.downSince === 'number' ? phase.downSince : deps.now()
    updatePhase({ downSince, socksOk: false, socksError: probe.error ?? '', checkedAt: deps.now() })
    if (deps.now() - downSince >= SOCKS_DOWN_STOP_MS) {
      await autoStop(probe.error ?? '')
      return snapshotOf()
    }
    arm(RUNNING_PROBE_MS)
    return snapshotOf()
  } finally {
    ticking = false
  }
}

/**
 * Start the service. Probes SOCKS first; an unreachable upstream parks in
 * `pending` and a watcher retries until it answers.
 *
 * @param options - `{ cwd, gitHost, interactive, syncGit, startBridge, stopBridge }`.
 *   `syncGit({ cwd, host, enabled })` is the caller's git wiring (host and daemon
 *   own different modules), and the bridge hooks let the daemon serialise them.
 */
export async function startProxyService(options = {}) {
  const cwd = typeof options.cwd === 'string' && options.cwd !== '' ? options.cwd : process.cwd()
  watch = {
    cwd,
    gitHost: typeof options.gitHost === 'string' ? options.gitHost : '',
    interactive: options.interactive === true,
    syncGit: typeof options.syncGit === 'function' ? options.syncGit : null,
    startBridge: typeof options.startBridge === 'function' ? options.startBridge : null,
    stopBridge: typeof options.stopBridge === 'function' ? options.stopBridge : null,
  }
  const config = deps.readConfig(cwd)
  const existing = deps.readPid(cwd)
  if (existing !== null) {
    setPhase(PHASE_RUNNING, { pid: existing, reason: '', downSince: null, waitingSince: null })
    arm(RUNNING_PROBE_MS)
    return { ok: true, phase: PHASE_RUNNING, alreadyRunning: true, engine: { ok: true, pid: existing, config }, redirector: null, git: null }
  }
  if (config.socks.host === '' || config.socks.port === 0) {
    // Not a wait: there is nothing to wait FOR. An address the user never set will not
    // appear on its own, so this stays the old hard refusal (the page shows the error
    // next to 保存, where the field lives) instead of a watcher polling forever.
    const error = '未配置上游 SOCKS 地址（.env 的 socks.host / socks.port）'
    setPhase(PHASE_STOPPED, {
      pid: null,
      socksOk: false,
      socksError: error,
      waitingSince: null,
      downSince: null,
      bridge: null,
      reason: error,
    })
    watch = null
    disarm()
    emit()
    return { ok: false, phase: PHASE_STOPPED, error, engine: { ok: false, error, config } }
  }
  const probe = await probeOnce(config)
  if (probe.ok !== true) {
    setPhase(PHASE_PENDING, {
      pid: null,
      socksOk: false,
      socksError: probe.error ?? '',
      waitingSince: deps.now(),
      downSince: null,
      bridge: null,
      reason: `SOCKS ${config.socks.host}:${config.socks.port} 暂时不通，已进入待启动`,
    })
    arm(WAIT_PROBE_MS)
    return {
      ok: true,
      phase: PHASE_PENDING,
      waiting: true,
      reason: `SOCKS ${config.socks.host}:${config.socks.port} 不通（${probe.error ?? '未知原因'}），已进入待启动，连通后会自动启动`,
      engine: { ok: false, config, waitingSocks: true },
    }
  }
  return await launch()
}

/**
 * Stop the service and cancel any wait. Bridge and git entry follow.
 */
export async function stopProxyService(options = {}) {
  const cwd = typeof options.cwd === 'string' && options.cwd !== '' ? options.cwd : (watch !== null ? watch.cwd : process.cwd())
  if (watch === null) {
    watch = {
      cwd,
      gitHost: typeof options.gitHost === 'string' ? options.gitHost : '',
      interactive: false,
      syncGit: typeof options.syncGit === 'function' ? options.syncGit : null,
      startBridge: typeof options.startBridge === 'function' ? options.startBridge : null,
      stopBridge: typeof options.stopBridge === 'function' ? options.stopBridge : null,
    }
  }
  disarm()
  const stopped = await teardownNetwork()
  watch = null
  const changed = phase.phase !== PHASE_STOPPED
  setPhase(PHASE_STOPPED, { pid: null, socksOk: null, socksError: '', downSince: null, waitingSince: null, bridge: null, reason: '已停止' })
  // setPhase already notifies on a transition; a stop that was already stopped is
  // still worth telling the listener (idle bookkeeping), but only once.
  if (changed !== true) emit()
  return { ok: true, phase: PHASE_STOPPED, engine: stopped.engine, redirector: stopped.redirector, git: stopped.git }
}

/**
 * Drop the wait of a process that is going away: `pending` must not outlive it.
 * Called from the plugin's unload path and the daemon's shutdown.
 */
export function releaseProxyLifecycle() {
  disarm()
  const wasPending = phase.phase === PHASE_PENDING
  watch = null
  phase = Object.assign({}, phase, {
    phase: PHASE_STOPPED,
    owner: process.pid,
    since: deps.now(),
    downSince: null,
    waitingSince: null,
    reason: wasPending ? '等待已随进程退出结束' : phase.reason,
  })
  persist()
  if (wasPending) emit()
}

/** Test hook: swap probes/engine/timers, or reset to the real ones. */
export function configureProxyLifecycle(overrides = {}) {
  deps = Object.assign({}, deps, overrides, {
    timers: Object.assign({}, deps.timers, overrides.timers ?? {}),
  })
}

/** Test hook: forget phase, watcher and timers. */
export function resetProxyLifecycle() {
  disarm()
  watch = null
  listener = null
  ticking = false
  deps = { ...defaultDeps, timers: { ...defaultDeps.timers } }
  phase = {
    phase: PHASE_STOPPED,
    since: 0,
    owner: 0,
    cwd: '',
    pid: null,
    socksOk: null,
    socksError: '',
    downSince: null,
    waitingSince: null,
    checkedAt: 0,
    reason: '',
    bridge: null,
  }
}
