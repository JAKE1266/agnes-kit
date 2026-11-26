/**
 * Real-ffmpeg tests for media-probe / media-merge. Every ffmpeg-backed test
 * SKIPS (not fails) when no binary is found, so `npm test` stays green on
 * machines without ffmpeg; set FFMPEG_PATH to run them.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { findFfmpeg, ffmpegAvailable, probeDuration, probeHasAudio } from '../lib/media-probe.js'
import { mergeVideos, postProcess } from '../lib/media-merge.js'

let n = 0
// Queue tests and await them at the end: the top-level script must NOT reach
// fs.rmSync(dir) while ffmpeg children are still running (that deleted the
// temp dir out from under in-flight tests on the first run).
const pending = []
function test(name, fn) {
  pending.push(async () => {
    try { await fn(); console.log(`ok   ${name}`); n++ }
    catch (e) { console.error(`FAIL ${name}\n     ${e.stack}`); process.exitCode = 1 }
  })
}
const skip = (msg) => { pending.push(async () => { console.log(`ok   (skip: ${msg})`); n++ }) }

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnes-kit-media-'))
const bin = findFfmpeg(process.env.FFMPEG_PATH)
const hasFfmpeg = bin ? await ffmpegAvailable(bin) : false

const mkVideo = (out, secs = 2, { withAudio = true } = {}) => {
  const args = ['-y', '-f', 'lavfi', '-i', `color=c=red:s=320x180:d=${secs}:r=25`]
  if (withAudio) args.push('-f', 'lavfi', '-i', `sine=frequency=440:duration=${secs}`)
  args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p')
  if (withAudio) args.push('-c:a', 'aac', '-shortest')
  args.push(out)
  const r = spawnSync(bin, args, { encoding: 'utf8' })
  if (r.status !== 0) throw new Error('生成测试视频失败: ' + (r.stderr || '').slice(-300))
  return out
}
const mkAudio = (baseName, secs = 3) => {
  const out = path.join(dir, `${baseName}.m4a`)
  const r = spawnSync(bin, ['-y', '-f', 'lavfi', '-i', `sine=frequency=660:duration=${secs}`, '-c:a', 'aac', out], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error('生成测试音频失败: ' + (r.stderr || '').slice(-300))
  return out
}
const hasAudioStream = (file) => {
  const r = spawnSync(bin, ['-i', file], { encoding: 'utf8' })
  return /stream\s*#\d+:\d+.*audio/i.test(r.stderr || '')
}
const lastTime = (file) => {
  const r = spawnSync(bin, ['-i', file, '-map', '0', '-f', 'null', '-'], { encoding: 'utf8' })
  const times = [...(r.stderr || '').matchAll(/time=(\d+):(\d+):(\d+\.\d+)/g)]
  if (!times.length) return null
  const l = times[times.length - 1]
  return (+l[1]) * 3600 + (+l[2]) * 60 + (+l[3])
}

test('findFfmpeg honours an explicit path and falls back cleanly', async () => {
  if (hasFfmpeg) assert.equal(findFfmpeg(bin), bin)
  // A missing explicit path must fall back to env/PATH discovery, NOT null —
  // the explicit arg is only the first candidate in the chain.
  const fallback = findFfmpeg()
  assert.equal(findFfmpeg(path.join(dir, 'no-such-ffmpeg.exe')), fallback)
})

if (hasFfmpeg) {
  test('ffmpegAvailable true for real bin, false for junk', async () => {
    assert.equal(await ffmpegAvailable(bin), true)
    assert.equal(await ffmpegAvailable(bin + '.nope'), false)
    assert.equal(await ffmpegAvailable(null), false)
  })

  test('probeDuration reads duration without ffprobe', async () => {
    const v = mkVideo(path.join(dir, 'v2.mp4'), 2)
    const d = await probeDuration(bin, v)
    assert.ok(d > 1.5 && d < 2.6, `probeDuration=${d}`)
  })

  test('probeHasAudio distinguishes silent and voiced clips', async () => {
    const voiced = mkVideo(path.join(dir, 'va.mp4'), 2, { withAudio: true })
    const silent = mkVideo(path.join(dir, 'vs.mp4'), 2, { withAudio: false })
    assert.equal(await probeHasAudio(bin, voiced), true)
    assert.equal(await probeHasAudio(bin, silent), false)
  })

  test('mergeVideos concatenates and normalizes mismatched resolutions', async () => {
    const a = mkVideo(path.join(dir, 'a.mp4'), 2, { withAudio: true })
    const b = mkVideo(path.join(dir, 'b.mp4'), 2, { withAudio: true })
    const c = path.join(dir, 'c.mp4')
    spawnSync(bin, ['-y', '-f', 'lavfi', '-i', 'color=c=green:s=1280x720:d=1:r=30', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', c], { encoding: 'utf8' })
    const out = path.join(dir, 'merged.mp4')
    const r = await mergeVideos(bin, [a, b, c], out, { width: 640, height: 360, fps: 25 })
    assert.equal(r.ok, true, r.error)
    assert.ok(fs.statSync(out).size > 1000)
    const secs = lastTime(out)
    assert.ok(secs >= 4.5 && secs <= 5.5, `合并后时长 ${secs}s 应约 5s`)
  })

  test('mergeVideos: single input copies; missing inputs error clearly', async () => {
    const a = path.join(dir, 'a.mp4')
    const single = path.join(dir, 'single.mp4')
    const r1 = await mergeVideos(bin, [a], single)
    assert.equal(r1.ok, true)
    assert.match(r1.note, /复制/)
    const r2 = await mergeVideos(bin, ['/nope/x.mp4'], path.join(dir, 'x.mp4'))
    assert.equal(r2.ok, false)
    assert.match(r2.error, /没有可合并/)
    assert.equal((await mergeVideos(null, [a], single)).ok, false)
  })

  test('postProcess replace: music pads to video length, stream-copied video', async () => {
    const silent = mkVideo(path.join(dir, 'silent.mp4'), 4, { withAudio: false })
    const music = mkAudio('m3', 3)
    const out = path.join(dir, 'replaced.mp4')
    const r = await postProcess(bin, silent, out, { audioPath: music, audioMode: 'replace', durationSec: 4 })
    assert.equal(r.ok, true, r.error)
    assert.equal(hasAudioStream(out), true)
    const d = lastTime(out)
    assert.ok(d > 3.5 && d < 4.5, `duration=${d} 应跟随视频长度`)
  })

  test('postProcess mix keeps video length even when music is longer', async () => {
    const voiced = mkVideo(path.join(dir, 'voiced.mp4'), 4, { withAudio: true })
    const music = mkAudio('m6', 6)
    const out = path.join(dir, 'mixed.mp4')
    const r = await postProcess(bin, voiced, out, { audioPath: music, audioMode: 'mix', audioVolume: 0.5, durationSec: 4 })
    assert.equal(r.ok, true, r.error)
    assert.equal(hasAudioStream(out), true)
    const d = lastTime(out)
    assert.ok(d > 3.5 && d < 4.5, `duration=${d} 不能被更长的音乐拖长`)
  })

  test('postProcess fade-out keeps duration', async () => {
    const silent = mkVideo(path.join(dir, 'fade-v.mp4'), 5, { withAudio: false })
    const music = mkAudio('fade-m', 5)
    const out = path.join(dir, 'faded.mp4')
    const r = await postProcess(bin, silent, out, {
      audioPath: music, audioMode: 'replace', fadeOutSec: 2.5, durationSec: 5,
    })
    assert.equal(r.ok, true, r.error)
    const d = lastTime(out)
    assert.ok(d > 4.5 && d < 5.5, `duration=${d}`)
  })

  test('postProcess burns subtitles when the filter exists', async () => {
    const probe = spawnSync(bin, ['-hide_banner', '-filters'], { encoding: 'utf8' })
    if (!/^\s*[.TSC ]{3}\s+subtitles\s/m.test(probe.stdout || '')) {
      skip('此 ffmpeg 缺 subtitles 滤镜')
      return
    }
    const voiced = mkVideo(path.join(dir, 'sub-v.mp4'), 4, { withAudio: true })
    const srt = path.join(dir, 'sub.srt')
    fs.writeFileSync(srt, '1\n00:00:00,000 --> 00:00:02,000\n你好,世界\n\n2\n00:00:02,000 --> 00:00:04,000\nBye\n', 'utf8')
    const out = path.join(dir, 'subbed.mp4')
    const r = await postProcess(bin, voiced, out, { subtitlePath: srt, subtitleFontSize: 20 })
    assert.equal(r.ok, true, r.error)
    const d = lastTime(out)
    assert.ok(d > 3.5 && d < 4.5, `duration=${d}`)
  })

  test('postProcess reports clear errors for missing input/bin', async () => {
    const r = await postProcess(bin, path.join(dir, 'nope.mp4'), path.join(dir, 'out.mp4'), {})
    assert.equal(r.ok, false)
    assert.ok(r.error)
    assert.equal((await postProcess(null, 'x.mp4', 'y.mp4', {})).ok, false)
  })
} else {
  skip('未找到 ffmpeg(设 FFMPEG_PATH 后重跑可覆盖 9 项真实转码测试)')
}

for (const run of pending) await run()
fs.rmSync(dir, { recursive: true, force: true })
console.log(`\n${n} passed${process.exitCode ? ', some FAILED' : ', 0 failed'}`)
