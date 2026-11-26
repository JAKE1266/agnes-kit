/** Deterministic tests for the rate governor — no real waiting. */
import assert from 'node:assert/strict'
import { RateGovernor } from '../lib/rate-governor.js'

function makeGovernor(opts = {}) {
  let t = 0
  const waits = []
  const g = new RateGovernor({
    createIntervalMs: 4000,
    penaltyMs: 60000,
    pollIntervalMs: 20000,
    cb: { enabled: true, windowMs: 120000, minSamples: 5, errorRateThreshold: 0.4, openMs: 180000 },
    now: () => t,
    sleep: async (ms) => { waits.push(ms); t += ms },
    ...opts,
  })
  return { g, waits, advance: (ms) => { t += ms }, time: () => t }
}

let n = 0
const pending = []
function test(name, fn) {
  // Queue every test and ALWAYS await the result. A synchronous try/catch here
  // silently swallowed async assertion failures: the async test returned a
  // rejected promise that nobody awaited, producing fake "ok" lines.
  pending.push(async () => {
    try { await fn(); console.log(`ok   ${name}`); n++ }
    catch (e) { console.error(`FAIL ${name}\n     ${e.stack}`); process.exitCode = 1 }
  })
}

test('create slot enforces the 4s gap', async () => {
  const { g, waits } = makeGovernor()
  await g.acquireCreateSlot()          // t=0, first call, no wait
  assert.equal(g.snapshot().createWaitMs, 4000)
  await g.acquireCreateSlot()          // should wait 4000
  assert.equal(waits[0], 4000)
})

test('429 applies a 60s penalty, not just the 4s gap', async () => {
  const { g, waits } = makeGovernor()
  g.recordRateLimit()
  await g.acquireCreateSlot()
  assert.ok(waits.includes(60000), `expected a 60000ms wait, got ${waits}`)
})

test('normal outcome after 429 does not cancel the penalty', async () => {
  const { g, waits } = makeGovernor()
  g.recordRateLimit()                  // penalty to t+60000
  g.recordOutcome()
  await g.acquireCreateSlot()
  assert.ok(waits.includes(60000))
})

test('poll slot enforces the 20s gap', async () => {
  const { g, waits } = makeGovernor()
  await g.acquirePollSlot()
  await g.acquirePollSlot()
  assert.equal(waits[0], 20000)
})

test('breaker trips when 429 rate exceeds 40% over 5+ samples', () => {
  const { g, time } = makeGovernor()
  // 3 rate limits + 2 successes = 60% > 40%
  g.recordRateLimit(); g.recordRateLimit(); g.recordRateLimit()
  g.recordOutcome(); g.recordOutcome()
  assert.equal(g.state, 'open')
  assert.equal(g.snapshot().state, 'open')
  assert.equal(g.snapshot().openUntil, time() + 180000)
})

test('breaker does NOT trip at exactly 40%', () => {
  const { g } = makeGovernor()
  // 2/5 = 40%, not > 40%
  g.recordRateLimit(); g.recordRateLimit()
  g.recordOutcome(); g.recordOutcome(); g.recordOutcome()
  assert.equal(g.state, 'closed')
})

test('breaker needs minimum 5 samples', () => {
  const { g } = makeGovernor()
  g.recordRateLimit(); g.recordRateLimit(); g.recordRateLimit() // 3/3 = 100%
  assert.equal(g.state, 'closed', 'must not trip before minSamples')
})

test('breaker can be disabled via cb.enabled=false', () => {
  const { g } = makeGovernor({ cb: { enabled: false } })
  for (let i = 0; i < 10; i++) g.recordRateLimit()
  assert.equal(g.state, 'closed', '禁用熔断时永不 trip,但罚时仍生效')
  assert.ok(g.snapshot().createWaitMs > 0, '罚时仍然推进创建槽')
})

test('breaker moves to half-open after window elapses and closes on success', () => {
  const { g, advance } = makeGovernor()
  g.recordRateLimit(); g.recordRateLimit(); g.recordRateLimit()
  g.recordOutcome(); g.recordOutcome()  // trip at t=0, open until 180000
  advance(180001)
  assert.equal(g.snapshot().state, 'half-open')
  g.recordOutcome()                      // probe success
  assert.equal(g.state, 'closed')
  assert.equal(g.snapshot().windowSamples, 0, 'samples reset after close')
})

test('429 on half-open probe re-trips the breaker', () => {
  const { g, advance } = makeGovernor()
  g.recordRateLimit(); g.recordRateLimit(); g.recordRateLimit()
  g.recordOutcome(); g.recordOutcome()
  advance(180001)
  assert.equal(g.snapshot().state, 'half-open')
  g.recordRateLimit()                    // probe failed with 429
  assert.equal(g.state, 'open')
  assert.equal(g.stats.tripped, 2, 'should have re-tripped')
})

test('old samples outside the sliding window are pruned', () => {
  const { g, advance } = makeGovernor()
  g.recordRateLimit(); g.recordRateLimit(); g.recordRateLimit()
  advance(120001)                        // window elapsed
  const snap = g.snapshot()
  assert.equal(snap.windowSamples, 0)
  assert.equal(snap.window429Rate, 0)
})

test('emit fires for open / half-open / closed transitions', () => {
  const events = []
  const { g, advance } = makeGovernor({ emit: (e) => events.push(e.type) })
  g.recordRateLimit(); g.recordRateLimit(); g.recordRateLimit()
  g.recordOutcome(); g.recordOutcome()
  assert.ok(events.includes('open'))
  // isBlocking()/snapshot() are pure views — the transition itself fires on
  // the next recordOutcome(), which emits half-open then closed together.
  advance(180001)
  g.recordOutcome()
  assert.ok(events.includes('half-open'))
  assert.ok(events.includes('closed'))
  assert.equal(g.state, 'closed')
})

test('acquireCreateSlot waits out an open breaker', async () => {
  const { g, waits } = makeGovernor()
  g.recordRateLimit(); g.recordRateLimit(); g.recordRateLimit()
  g.recordOutcome(); g.recordOutcome()    // open until 180000
  await g.acquireCreateSlot()
  assert.ok(waits.includes(180000), `expected breaker wait, got ${waits}`)
})

test('acquirePollSlot respects an open breaker too', async () => {
  const { g, waits } = makeGovernor()
  g.recordRateLimit(); g.recordRateLimit(); g.recordRateLimit()
  g.recordOutcome(); g.recordOutcome()
  await g.acquirePollSlot()
  assert.ok(waits.includes(180000), '熔断开启时轮询也必须等待')
})

test('concurrent callers reserve staggered slots (4s apart)', () => {
  // The invariant that prevents the race: each caller synchronously reserves
  // its slot BEFORE yielding. Three callers at t=0 must push nextCreateAt to
  // 12000 (tickets at 0/4000/8000), not leave it at 4000. Calling the
  // reservation directly avoids the fake-clock interleaving artifact.
  const { g } = makeGovernor()
  const d1 = g._reserveSlot('nextCreateAt') // 0
  const d2 = g._reserveSlot('nextCreateAt') // 4000
  const d3 = g._reserveSlot('nextCreateAt') // 8000
  assert.deepEqual([d1, d2, d3], [0, 4000, 8000])
  assert.equal(g.nextCreateAt, 12000)
})

test('a 429 penalty extends an already-reserved future slot', () => {
  const { g } = makeGovernor()
  g._reserveSlot('nextCreateAt')          // caller A reserves t=0 -> next=4000
  assert.equal(g.nextCreateAt, 4000)
  g.recordRateLimit()                      // 429 at t=0 -> penalty extends to t=60000
  assert.equal(g.nextCreateAt, 60000, 'penalty must extend the pending slot')
  const next = g._reserveSlot('nextCreateAt') // caller B
  assert.equal(next, 60000, 'next caller must wait out the 60s penalty')
})

for (const run of pending) await run()
console.log(`\n${n} passed${process.exitCode ? ', some FAILED' : ', 0 failed'}`)
