/** KeyPool tests: rotation, cooldown, invalidation, masking, snapshots. */
import assert from 'node:assert/strict'
import { KeyPool } from '../lib/key-pool.js'

let n = 0
function test(name, fn) {
  try { fn(); console.log(`ok   ${name}`); n++ }
  catch (e) { console.error(`FAIL ${name}\n     ${e.stack}`); process.exitCode = 1 }
}

let t = 0
const mk = (keys, cooldownMs = 60000) => new KeyPool({ keys, cooldownMs, now: () => t })

test('add/dup/blank semantics', () => {
  const p = mk(['k1'])
  assert.equal(p.add('k1'), false, '重复添加返回 false')
  assert.equal(p.add('  '), false, '空白键返回 false')
  assert.equal(p.add('k2'), true)
  assert.equal(p.size, 2)
  assert.equal(p.configured, true)
  assert.equal(mk([]).configured, false)
})

test('pick rotates round-robin deterministically', () => {
  const p = mk(['a', 'b', 'c'])
  const seq = [p.pick(), p.pick(), p.pick(), p.pick()]
  assert.deepEqual(seq, ['a', 'b', 'c', 'a'])
})

test('cool() skips a cooling key and recovers after cooldown', () => {
  t = 0
  const p = mk(['a', 'b'])
  p.cool('a', 60000)                    // t=0 → cooling until 60000
  assert.equal(p.pick(), 'b', '冷却中的 a 被跳过')
  t = 60000
  assert.equal(p.pick(), 'a', '到期后恢复轮转')
})

test('repeated cool() extends the cooldown instead of shrinking it', () => {
  t = 0
  const p = mk(['a', 'b'])
  p.cool('a', 60000)
  t = 30000
  p.cool('a', 60000)                    // 30s 时再次 429 → 至少到 90000
  assert.equal(p.pick(), 'b')
  t = 60000
  assert.equal(p.pick(), 'b', '60s 时 a 仍未恢复')
  t = 90000
  assert.equal(p.pick(), 'a')
})

test('when all keys cool, pick returns the soonest-recovering one', () => {
  t = 0
  const p = mk(['a', 'b'])
  p.cool('a', 60000)
  p.cool('b', 120000)
  assert.equal(p.pick(), 'a', '选恢复最早的')
})

test('markInvalid permanently skips until ok()', () => {
  const p = mk(['a', 'b'])
  p.markInvalid('a', 401)
  assert.equal(p.pick(), 'b')
  assert.equal(p.pick(), 'b', '轮转也不回到 a')
  const snap = p.snapshot()
  assert.equal(snap[0].invalid, true)
  assert.match(snap[0].lastError, /401/)
  p.ok('a')
  assert.equal(p.pick(), 'a', 'ok() 显式恢复')
})

test('when ALL keys are invalid, pick still returns one (surfacing the real 401)', () => {
  const p = mk(['a', 'b'])
  p.markInvalid('a')
  p.markInvalid('b')
  const k = p.pick()
  assert.ok(['a', 'b'].includes(k), '不能返回 null 把上游 401 藏起来')
})

test('resolve() maps masked or raw keys back to raw', () => {
  const p = mk(['sk-abcdef1234567890xyz'])
  const masked = KeyPool.mask('sk-abcdef1234567890xyz')
  assert.equal(masked, 'sk-abc...0xyz')
  assert.equal(p.resolve(masked), 'sk-abcdef1234567890xyz')
  assert.equal(p.resolve('sk-abcdef1234567890xyz'), 'sk-abcdef1234567890xyz')
  assert.equal(p.resolve('sk-xxx...000'), null)
})

test('remove by masked or raw, set() resets, snapshot never leaks raw keys', () => {
  const K1 = 'sk-abcdef1234567890xyz'
  const K2 = 'sk-qqqq222233334444wwww'
  const p = mk([K1, K2])
  assert.equal(p.remove('sk-abc...0xyz'), true, '按脱敏值删除')
  assert.equal(p.remove(K1), false, '已删的 raw 再删返回 false')
  p.set([K1, K2])
  assert.deepEqual(p.snapshot().map((s) => s.masked), ['sk-abc...0xyz', 'sk-qqq...wwww'])
  const rawLeak = JSON.stringify(p.snapshot())
  assert.ok(!rawLeak.includes(K1) && !rawLeak.includes(K2), '快照绝不能泄漏原始 key')
  assert.ok(rawLeak.includes('uses'), '快照带使用统计')
})

test('short keys mask with *** and empty pool pick returns null', () => {
  assert.equal(KeyPool.mask('short'), 'sh***')
  assert.equal(KeyPool.mask(''), '')
  assert.equal(mk([]).pick(), null)
})

console.log(`\n${n} passed${process.exitCode ? ', some FAILED' : ', 0 failed'}`)
