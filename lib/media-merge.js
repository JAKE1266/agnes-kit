/**
 * ffmpeg concat + one-pass post-processing (music mix / fade-out / subtitle
 * burn). Zero dependencies. Extracted from agnes-video-studio.
 *
 * Strategy: normalize every input first (same codec/resolution/fps), then
 * concat. Straight `-c copy` concat fails when sources differ in resolution
 * or parameters — likely when clips were generated independently.
 */
import fs from 'node:fs'
import path from 'node:path'
import { runFfmpeg, probeHasAudio } from './media-probe.js'

/** Escape a path for use inside an ffmpeg filter argument. */
function filterPath(p) {
  return String(p).replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\\\'")
}

const DEFAULT_SUB_STYLE = 'FontName=Microsoft YaHei,FontSize=16,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BorderStyle=1,Outline=1,Shadow=0,MarginV=24'

/** Default burn-in style with the caller's font size (clamped 10–48). */
function subStyleFor(fontSize) {
  const size = Math.max(10, Math.min(48, Number(fontSize) || 16))
  return DEFAULT_SUB_STYLE.replace(/FontSize=\d+/, `FontSize=${size}`)
}

/**
 * Normalize one input to a consistent intermediate (same size/fps/codec/audio).
 * Returns { ok, path, error }.
 */
async function normalize(bin, input, output, { width, height, fps = 30 }) {
  const vf = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black,fps=${fps},format=yuv420p`
  const args = [
    '-y', '-i', input,
    '-vf', vf,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20',
    '-c:a', 'aac', '-ar', '44100', '-ac', '2',
    '-movflags', '+faststart',
    output,
  ]
  const r = await runFfmpeg(bin, args)
  return { ok: r.ok, path: output, error: r.ok ? null : (r.stderr || '').split('\n').slice(-6).join('\n') }
}

/**
 * Concatenate ordered video files into one MP4.
 * @returns { ok, path, error, note }
 */
export async function mergeVideos(bin, inputs, outputPath, { width = 1280, height = 720, fps = 30 } = {}) {
  if (!bin) return { ok: false, error: '未找到 ffmpeg(可显式传入 bin 路径)' }
  const usable = inputs.filter((p) => p && fs.existsSync(p))
  if (!usable.length) return { ok: false, error: '没有可合并的视频文件' }
  if (usable.length === 1) {
    // Nothing to merge; copy through so downstream logic stays uniform.
    try {
      fs.copyFileSync(usable[0], outputPath)
      return { ok: true, path: outputPath, note: '只有一个镜头,已直接复制' }
    } catch (e) { return { ok: false, error: e.message } }
  }

  const tmpDir = path.join(path.dirname(outputPath), `.merge-${Date.now()}`)
  fs.mkdirSync(tmpDir, { recursive: true })
  try {
    // 1. Normalize each input so concat demuxer can stream-copy.
    const normalized = []
    for (let i = 0; i < usable.length; i++) {
      const out = path.join(tmpDir, `n${String(i).padStart(2, '0')}.mp4`)
      const r = await normalize(bin, usable[i], out, { width, height, fps })
      if (!r.ok) return { ok: false, error: `镜头 ${i + 1} 转码失败: ${r.error}` }
      normalized.push(out)
    }
    // 2. Concat list + merge.
    const listFile = path.join(tmpDir, 'list.txt')
    fs.writeFileSync(listFile, normalized.map((p) => `file '${p.replace(/\\/g, '/')}'`).join('\n'), 'utf8')
    const r = await runFfmpeg(bin, ['-y', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', '-movflags', '+faststart', outputPath])
    if (!r.ok) return { ok: false, error: (r.stderr || '').split('\n').slice(-8).join('\n') }
    return { ok: true, path: outputPath, note: `已合并 ${usable.length} 个文件` }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
  }
}

/**
 * One ffmpeg pass over a merged video: optional music track (mix over the
 * existing audio, or replace it entirely), optional ending fade-out, and
 * optional subtitle burn-in. Runs on a temp copy — never in place.
 *
 * Video is stream-copied unless subtitles force a re-encode.
 * @returns { ok, error } — merge.js convention.
 */
export async function postProcess(bin, videoPath, outputPath, opts = {}) {
  if (!bin) return { ok: false, error: '未找到 ffmpeg(可显式传入 bin 路径)' }
  const {
    audioPath = null,
    audioMode = 'mix',          // 'mix' | 'replace'
    audioVolume = 1,
    fadeOutSec = 0,
    durationSec = 0,
    subtitlePath = null,
    subtitleFontSize = 16,
    subtitleStyle = subStyleFor(subtitleFontSize),
  } = opts

  const args = ['-y', '-i', videoPath]
  if (audioPath) args.push('-i', audioPath)

  const subFilters = subtitlePath
    ? [`subtitles='${filterPath(subtitlePath)}'` + (subtitleStyle ? `:force_style='${subtitleStyle}'` : '')]
    : []

  // Music chain. amix/afade assume the video's own audio; when it has none we
  // pad the music to video length instead (apad) so -shortest caps at video.
  let audioChain = null
  let useShortest = false
  if (audioPath) {
    const vol = Math.max(0, Math.min(2, Number(audioVolume) || 1))
    const fade = fadeOutSec > 0 && durationSec > fadeOutSec + 0.5
      ? `,afade=t=out:st=${Math.max(0, durationSec - fadeOutSec).toFixed(2)}:d=${fadeOutSec}`
      : ''
    const hasOwnAudio = await probeHasAudio(bin, videoPath)
    if (audioMode === 'mix' && hasOwnAudio) {
      audioChain = `[1:a]volume=${vol}[m];[0:a][m]amix=inputs=2:duration=first:dropout_transition=2${fade}[aout]`
    } else {
      // Silent video (or replace mode): music becomes the sole audio track.
      // A bare `apad` is infinite. When combined with -shortest AND a subtitles
      // filter_complex, some ffmpeg builds never see a "shortest" stream end and
      // transcode for hours (observed: time=15:xx:xx, killed at the 5min cap).
      // Bound the padded audio to the video duration explicitly so the mux
      // always terminates, independent of -shortest / filter-graph quirks.
      const dur = Number(durationSec) > 0.3 ? Number(durationSec) : null
      const pad = dur
        ? `atrim=duration=${dur.toFixed(2)},apad,atrim=duration=${dur.toFixed(2)}`
        : 'apad'
      audioChain = `[1:a]volume=${vol},${pad}${fade}[aout]`
      useShortest = true
    }
    // apad produces an INFINITE audio stream and -shortest alone does not
    // terminate such filtergraphs reliably; an explicit -t cap (the video's
    // measured duration) is what actually stops the encode.
    if (durationSec > 0.5) {
      args.push('-t', String(Math.ceil(durationSec * 100) / 100))
      useShortest = false
    }
  }

  if (audioChain) {
    const chains = subFilters.length ? [`[0:v]${subFilters.join(',')}[vout]`, audioChain] : [audioChain]
    args.push('-filter_complex', chains.join(';'))
    if (subFilters.length) args.push('-map', '[vout]', '-map', '[aout]')
    else args.push('-map', '0:v', '-map', '[aout]')
  } else if (subFilters.length) {
    args.push('-vf', subFilters.join(','))
  }

  if (subFilters.length) args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20')
  else args.push('-c:v', 'copy')
  args.push('-c:a', 'aac', '-b:a', '192k', '-ar', '44100', '-ac', '2', '-movflags', '+faststart')
  if (useShortest) args.push('-shortest')
  args.push(outputPath)

  const r = await runFfmpeg(bin, args)
  return { ok: r.ok, error: r.ok ? null : (r.stderr || '').split('\n').slice(-8).join('\n') }
}
