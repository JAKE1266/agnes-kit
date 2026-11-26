/**
 * ffmpeg location + probing helpers. Zero dependencies, no ffprobe required.
 * Extracted from agnes-video-studio, where these run in production.
 *
 * Everything here talks to the ffmpeg binary via spawn and parses its stderr
 * — deliberately, because requiring ffprobe as a second binary is a common
 * source of "works on my machine" failures.
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

/** Run ffmpeg, collecting stdout/stderr. Resolves (never rejects) with { ok, code, stdout, stderr }. */
export function runFfmpeg(bin, args, { timeoutMs = 300000 } = {}) {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let child
    try {
      child = spawn(bin, args, { windowsHide: true })
    } catch (e) {
      return resolve({ ok: false, code: -1, stdout, stderr: e.message })
    }
    const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, timeoutMs)
    child.stdout?.on('data', (d) => { stdout += d.toString() })
    child.stderr?.on('data', (d) => { stderr += d.toString() })
    child.on('error', (e) => {
      clearTimeout(timer)
      resolve({ ok: false, code: -1, stdout, stderr: e.message })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ ok: code === 0, code, stdout, stderr })
    })
  })
}

/**
 * Locate an ffmpeg binary: explicit path → FFMPEG_PATH env → PATH → a few
 * known Windows install locations. Returns the path or null.
 */
export function findFfmpeg(explicit) {
  const candidates = [
    explicit,
    process.env.FFMPEG_PATH,
    'ffmpeg',
    'C:\\ffmpeg\\bin\\ffmpeg.exe',
    path.join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe'),
  ].filter(Boolean)
  for (const c of candidates) {
    if (c === 'ffmpeg') {
      // Assume PATH resolution; verified lazily by ffmpegAvailable().
      return c
    }
    if (fs.existsSync(c)) return c
  }
  return null
}

/** Probe availability by running -version. */
export async function ffmpegAvailable(bin) {
  if (!bin) return false
  const r = await runFfmpeg(bin, ['-version'], { timeoutMs: 10000 })
  return r.ok && /ffmpeg version/i.test(r.stdout + r.stderr)
}

/**
 * Total duration (seconds) by decoding to null and reading the LAST time=
 * marker. Returns null when it cannot be determined. Slow (full decode) but
 * needs no ffprobe — the whole point of this helper.
 */
export async function probeDuration(bin, file, { timeoutMs = 120000 } = {}) {
  const r = await runFfmpeg(bin, ['-i', file, '-map', '0', '-f', 'null', '-'], { timeoutMs })
  const times = [...(r.stderr || '').matchAll(/time=(\d+):(\d+):(\d+\.\d+)/g)]
  if (!times.length) return null
  const last = times[times.length - 1]
  return (+last[1]) * 3600 + (+last[2]) * 60 + (+last[3])
}

/**
 * Does the file contain an audio stream? Parses the header dump from a bare
 * `-i` run (which exits non-zero by design; only stderr matters).
 */
export async function probeHasAudio(bin, file, { timeoutMs = 30000 } = {}) {
  const r = await runFfmpeg(bin, ['-i', file], { timeoutMs })
  return /stream\s*#\d+:\d+.*\baudio\b/i.test(r.stderr || '')
}
