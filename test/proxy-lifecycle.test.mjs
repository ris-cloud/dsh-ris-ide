/**
 * The proxy service state machine: SOCKS probe → 待启动 → start, and 60 s of a dead
 * upstream while running → stop → 待启动.
 *
 * Timers are recorded, not fired: each test drives `proxyLifecycleTick()` by hand so
 * the assertions do not race wall-clock waits. `probe` / `startEngine` / `syncGit`
 * are injected for the same reason — the point is the decisions, not the side effects.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'

const HOME = mkdtempSync(join(tmpdir(), 'dsh-ris-ide-lifecycle-'))
process.env.DSH_RIS_IDE_PROXY_HOME = HOME

const {
  PHASE_PENDING,
  PHASE_RUNNING,
  PHASE_STOPPED,
  proxyLifecycleTick,
  proxyServiceSnapshot,
  proxyStatePath,
  readProxyServiceState,
  releaseProxyLifecycle,
  resetProxyLifecycle,
  configureProxyLifecycle,
  startProxyService,
  stopProxyService,
} = await import('../lib/proxy-lifecycle.js')

/** One fake world: clock, probe answer, engine pid, bridge/git call log, timers. */
function world(options = {}) {
  const state = {
    now: 1_000_000,
    probe: options.probe ?? { ok: true },
    pid: options.pid ?? null,
    alive: new Set(options.alive ?? []),
    engineStarts: 0,
    engineStops: 0,
    bridgeStarts: 0,
    bridgeStops: 0,
    git: [],
    armed: [],
    config: options.config ?? { socks: { host: 'socks.example', port: 1080 }, rules: [] },
  }
  configureProxyLifecycle({
    now: () => state.now,
    probe: async () => state.probe,
    readConfig: () => state.config,
    readPid: () => state.pid,
    isAlive: (pid) => state.alive.has(pid),
    startEngine: async () => {
      state.engineStarts += 1
      state.pid = 4242
      state.alive.add(4242)
      return { ok: true, pid: 4242 }
    },
    stopEngine: async () => {
      state.engineStops += 1
      state.alive.delete(state.pid)
      state.pid = null
      return { ok: true }
    },
    startBridge: async () => {
      state.bridgeStarts += 1
      return { started: [], skipped: [], running: true }
    },
    stopBridge: async () => {
      state.bridgeStops += 1
      return { ok: true }
    },
    timers: {
      setTimeout: (fn, ms) => {
        state.armed.push({ fn, ms })
        return { unref() {} }
      },
      clearTimeout: () => {},
    },
  })
  state.syncGit = async (plan) => {
    state.git.push(plan)
    return { ok: true }
  }
  state.start = (extra = {}) => startProxyService(Object.assign({ cwd: '/w', syncGit: state.syncGit }, extra))
  state.stop = (extra = {}) => stopProxyService(Object.assign({ cwd: '/w', syncGit: state.syncGit }, extra))
  /** Forward the clock by `ms` and run one probe cycle at the new time. */
  state.advance = async (ms) => {
    state.now += ms
    return proxyLifecycleTick()
  }
  return state
}

function persisted() {
  return JSON.parse(readFileSync(proxyStatePath(), 'utf8'))
}

beforeEach(() => {
  resetProxyLifecycle()
  rmSync(join(HOME, 'proxy-state.json'), { force: true })
})

afterEach(() => {
  resetProxyLifecycle()
})

test('a start whose SOCKS is unreachable parks in 待启动 and spawns nothing', async () => {
  const w = world({ probe: { ok: false, error: 'ECONNREFUSED' } })
  const started = await w.start()
  assert.equal(started.phase, PHASE_PENDING)
  assert.equal(started.waiting, true)
  assert.match(started.reason, /已进入待启动/)
  assert.equal(w.engineStarts, 0, 'no engine behind an upstream that cannot be reached')
  assert.equal(w.bridgeStarts, 0)
  assert.equal(w.git.length, 0)
  assert.equal(w.armed.at(-1).ms, 5000, 'the watcher polls every 5 s while waiting')
  assert.equal(proxyServiceSnapshot().phase, PHASE_PENDING)
  assert.match(proxyServiceSnapshot().socksError, /ECONNREFUSED/)
  const file = persisted()
  assert.equal(file.phase, PHASE_PENDING)
  assert.equal(file.owner, process.pid)
  assert.equal(file.cwd, '/w')
})

test('the watcher brings the engine up as soon as SOCKS answers', async () => {
  const w = world({ probe: { ok: false, error: 'EHOSTUNREACH' } })
  await w.start()
  w.probe = { ok: true }
  const snapshot = await w.advance(5000)
  assert.equal(snapshot.phase, PHASE_RUNNING)
  assert.equal(w.engineStarts, 1)
  assert.equal(w.bridgeStarts, 1, 'the bridge follows the service')
  assert.deepEqual(w.git, [{ cwd: '/w', host: '', enabled: true }])
  assert.equal(w.armed.at(-1).ms, 10000, 'the running loop probes every 10 s')
  assert.equal(persisted().phase, PHASE_RUNNING)
  assert.equal(persisted().pid, 4242)
})

test('an engine that loses SOCKS keeps running through the grace, then stops and waits', async () => {
  const w = world()
  await w.start()
  assert.equal(w.engineStarts, 1)
  w.probe = { ok: false, error: 'ETIMEDOUT' }
  // The first failure only starts the clock; six more cycles reach the 60 s mark.
  for (let cycle = 0; cycle < 6; cycle += 1) {
    const snapshot = await w.advance(10000)
    assert.equal(snapshot.phase, PHASE_RUNNING, `still running after ${(cycle + 1) * 10}s of a blip`)
    assert.equal(w.engineStops, 0)
    assert.equal(snapshot.downSince !== null, true)
  }
  const snapshot = await w.advance(10000)
  assert.equal(snapshot.phase, PHASE_PENDING, '60 s of a dead upstream parks the service')
  assert.equal(w.engineStops, 1)
  assert.equal(w.bridgeStops, 1)
  assert.deepEqual(w.git.at(-1), { cwd: '/w', host: '', enabled: false }, 'git entry goes away with the engine')
  assert.match(snapshot.reason, /连续 60 秒不通/)
  assert.equal(w.armed.at(-1).ms, 5000)
})

test('a recovering upstream inside the grace never stops the engine', async () => {
  const w = world()
  await w.start()
  w.probe = { ok: false, error: 'ETIMEDOUT' }
  await w.advance(10000)
  await w.advance(10000)
  w.probe = { ok: true }
  const snapshot = await w.advance(10000)
  assert.equal(snapshot.phase, PHASE_RUNNING)
  assert.equal(snapshot.downSince, null)
  assert.equal(w.engineStops, 0)
})

test('stopping while 待启动 cancels the wait and records stopped', async () => {
  const w = world({ probe: { ok: false, error: 'ECONNREFUSED' } })
  await w.start()
  const stopped = await w.stop()
  assert.equal(stopped.phase, PHASE_STOPPED)
  assert.equal(persisted().phase, PHASE_STOPPED)
  assert.equal(persisted().reason, '已停止')
  w.probe = { ok: true }
  // Nothing is watching any more: a later probe must not resurrect the engine.
  await w.advance(5000)
  assert.equal(w.engineStarts, 0)
})

test('an engine that exited on its own stops the service instead of probing forever', async () => {
  const w = world()
  await w.start()
  assert.equal(w.engineStarts, 1)
  w.pid = null
  w.alive.clear()
  const snapshot = await w.advance(10000)
  assert.equal(snapshot.phase, PHASE_STOPPED)
  assert.match(snapshot.reason, /代理引擎已退出/)
  assert.equal(w.bridgeStops, 1)
  assert.deepEqual(w.git.at(-1), { cwd: '/w', host: '', enabled: false })
})

test('starting over a running engine adopts it instead of spawning a second one', async () => {
  const w = world({ pid: 7777, alive: [7777] })
  const started = await w.start()
  assert.equal(started.phase, PHASE_RUNNING)
  assert.equal(started.alreadyRunning, true)
  assert.equal(w.engineStarts, 0)
  assert.equal(w.bridgeStarts, 0)
})

test('an unconfigured upstream is refused instead of waiting forever', async () => {
  const w = world({ config: { socks: { host: '', port: 0 }, rules: [] } })
  const started = await w.start()
  assert.equal(started.ok, false)
  assert.equal(started.phase, PHASE_STOPPED)
  assert.match(started.error, /未配置上游 SOCKS 地址/)
  assert.equal(w.engineStarts, 0, 'the engine cannot be armed without an upstream')
  assert.equal(w.armed.length, 0, 'nothing will configure itself: no watcher')
  assert.equal(proxyServiceSnapshot().phase, PHASE_STOPPED)
})

test('a wait does not outlive the process that owns it', async () => {
  const w = world({ probe: { ok: false, error: 'ECONNREFUSED' } })
  await w.start()
  // Another process reading the file: the owner is gone, so 待启动 is history.
  const file = persisted()
  writeFileSync(proxyStatePath(), JSON.stringify(Object.assign({}, file, { owner: 999999 })))
  resetProxyLifecycle()
  const snapshot = proxyServiceSnapshot()
  assert.equal(snapshot.phase, PHASE_STOPPED)
  assert.equal(snapshot.watching, false)
})

test('releaseProxyLifecycle records the exit instead of leaving a live wait', async () => {
  const w = world({ probe: { ok: false, error: 'ECONNREFUSED' } })
  await w.start()
  releaseProxyLifecycle()
  assert.equal(readProxyServiceState().phase, PHASE_STOPPED)
  assert.match(readProxyServiceState().reason, /等待已随进程退出结束/)
})

test('the phase listener hears each transition once', async () => {
  const w = world({ probe: { ok: false, error: 'ECONNREFUSED' } })
  const seen = []
  const { setProxyPhaseListener } = await import('../lib/proxy-lifecycle.js')
  setProxyPhaseListener((snapshot) => seen.push(snapshot.phase))
  await w.start()
  w.probe = { ok: true }
  await w.advance(5000)
  await w.stop()
  assert.deepEqual(seen, [PHASE_PENDING, PHASE_RUNNING, PHASE_STOPPED])
})
