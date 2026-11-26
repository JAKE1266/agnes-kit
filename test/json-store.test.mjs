/** JsonStore tests: round-trip, atomicity, corrupt backup, upsert semantics. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { JsonStore } from '../lib/json-store.js'

let n = 0
function test(name, fn) {
  try { fn(); console.log(`ok   ${name}`); n++ }
  catch (e) { console.error(`FAIL ${name}\n     ${e.stack}`); process.exitCode = 1 }
}

const mk = (file = 'store.json') => new JsonStore(fs.mkdtempSync(path.join(os.tmpdir(), 'agnes-kit-store-')), file)

test('save/get/delete upsert by id', () => {
  const s = mk()
  s.save({ id: 'a', v: 1 })
  s.save({ id: 'b', v: 2 })
  s.save({ id: 'a', v: 3 })            // upsert, not duplicate
  assert.equal(s.all().length, 2)
  assert.equal(s.get('a').v, 3)
  assert.equal(s.get('missing'), null)
  s.delete('a')
  assert.equal(s.all().length, 1)
  assert.equal(s.get('a'), null)
})

test('save without id throws (store integrity over convenience)', () => {
  const s = mk()
  assert.throws(() => s.save({ v: 1 }), /id/)
})

test('writes are atomic: no .tmp residue after save/delete', () => {
  const s = mk()
  s.save({ id: 'a' })
  s.delete('a')
  const residue = fs.readdirSync(s.dir).filter((f) => f.endsWith('.tmp'))
  assert.deepEqual(residue, [])
})

test('replaceAll swaps the whole list atomically', () => {
  const s = mk()
  s.save({ id: 'a' })
  s.replaceAll([{ id: 'x' }, { id: 'y' }])
  assert.deepEqual(s.all().map((x) => x.id), ['x', 'y'])
  s.replaceAll('not-an-array')
  assert.deepEqual(s.all(), [])
})

test('corrupt file is backed up, not silently wiped', () => {
  const s = mk()
  fs.writeFileSync(s.file, '{ oops', 'utf8')
  const logs = []
  const s2 = new JsonStore(s.dir, 'store.json', { log: (m) => logs.push(m) })
  assert.deepEqual(s2.all(), [])
  s2.save({ id: 'fresh' })
  const backups = fs.readdirSync(s.dir).filter((f) => f.includes('.corrupt-'))
  assert.equal(backups.length, 1, 'corrupt 原文件必须有备份')
  assert.match(fs.readFileSync(path.join(s.dir, backups[0]), 'utf8'), /oops/)
  assert.ok(logs.some((m) => m.includes('backed up')))
  // After the backup, the next save writes a clean store.
  assert.deepEqual(s2.all().map((x) => x.id), ['fresh'])
})

test('non-array JSON content degrades to empty without backup', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnes-kit-store-'))
  const s = new JsonStore(dir, 'store.json')
  fs.writeFileSync(s.file, '{"not":"an array"}', 'utf8')
  assert.deepEqual(s.all(), [])
  const backups = fs.readdirSync(dir).filter((f) => f.includes('.corrupt-'))
  assert.equal(backups.length, 0, '合法 JSON 但非数组不算损坏')
})

test('custom file name and nested dir creation', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agnes-kit-store-')), 'nested', 'deep')
  const s = new JsonStore(dir, 'chats.json')
  assert.ok(fs.existsSync(path.join(dir, 'chats.json')))
  s.save({ id: 'c1' })
  assert.equal(s.get('c1').id, 'c1')
})

console.log(`\n${n} passed${process.exitCode ? ', some FAILED' : ', 0 failed'}`)
