/**
 * JsonStore — a tiny crash-safe array-of-objects store backed by one JSON
 * file. Zero dependencies.
 *
 * Guarantees (learned from running agnes-video-studio in production):
 *   - Atomic writes: every mutation writes to `<file>.tmp` then renames, so a
 *     crash mid-write can never leave a half-written store behind.
 *   - Corrupt files are never silently wiped: on read failure the file is
 *     backed up as `<file>.corrupt-<timestamp>` before the next save() could
 *     overwrite it — this is what keeps years of history survivable.
 *   - Items are addressed by `id`; save() upserts, delete() removes, and
 *     replaceAll() swaps the whole array (used for bulk cancellations).
 */

import fs from 'node:fs'
import path from 'node:path'

export class JsonStore {
  /**
   * @param {string} dir    directory that will be created if missing
   * @param {string} file   file name inside `dir` (e.g. 'jobs.json')
   * @param {object} [opts] { log?: (msg) => void }
   */
  constructor(dir, file = 'store.json', { log = (m) => console.error(`[json-store] ${m}`) } = {}) {
    this.dir = dir
    this.file = path.join(dir, file)
    this.log = log
    fs.mkdirSync(dir, { recursive: true })
    if (!fs.existsSync(this.file)) fs.writeFileSync(this.file, '[]', 'utf8')
  }

  all() {
    if (!fs.existsSync(this.file)) return []
    let text
    try {
      text = fs.readFileSync(this.file, 'utf8')
    } catch {
      return []
    }
    try {
      const data = JSON.parse(text)
      return Array.isArray(data) ? data : []
    } catch (e) {
      // Never silently wipe: MOVE the corrupt file out of the way (rename is
      // atomic) so the next save() starts clean instead of re-backing-up the
      // same corrupt bytes on every read. The original stays in the backup.
      try {
        const backup = this.file + `.corrupt-${Date.now()}`
        fs.renameSync(this.file, backup)
        this.log(`corrupt ${path.basename(this.file)} backed up to ${backup}: ${e.message}`)
      } catch {}
      return []
    }
  }

  get(id) {
    return this.all().find((item) => item?.id === id) ?? null
  }

  save(item) {
    if (!item?.id) throw new Error('JsonStore.save 要求对象含 id 字段')
    const items = this.all()
    const i = items.findIndex((x) => x.id === item.id)
    if (i >= 0) items[i] = item
    else items.push(item)
    this._write(items)
    return item
  }

  /** Atomically delete one item by id. */
  delete(id) {
    this._write(this.all().filter((x) => x.id !== id))
  }

  /** Atomically replace the whole item list. */
  replaceAll(items) {
    this._write(Array.isArray(items) ? items : [])
  }

  _write(items) {
    const tmp = this.file + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(items, null, 2), 'utf8')
    fs.renameSync(tmp, this.file)
  }
}
