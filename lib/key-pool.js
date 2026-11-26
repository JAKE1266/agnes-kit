/**
 * KeyPool — round-robin pool of API keys with per-key 429 cooldown and
 * permanent invalidation for dead keys. Zero dependencies.
 *
 * - Multiple keys per account region dramatically raise the effective rate
 *   limit; `pick()` rotates deterministically (no RNG — reproducible tests).
 * - A key that hits HTTP 429 is cooled down (default 60s) via `cool()` and
 *   skipped until it recovers.
 * - A key rejected with 401/403 is marked INVALID via `markInvalid()` and is
 *   skipped permanently (bad keys never recover on their own).
 * - When EVERY usable key is cooling, pick() returns the one that recovers
 *   soonest — the caller's own rate limiter owns the actual pacing.
 * - When EVERY key is invalid, pick() still returns one so the caller's API
 *   call surfaces the real upstream 401 instead of a confusing local error.
 * - Raw key values never leave the pool: `snapshot()` exposes masked keys.
 */

export class KeyPool {
  constructor({ keys = [], cooldownMs = 60000, now = () => Date.now() } = {}) {
    this.keys = []
    this.cooldownMs = cooldownMs
    this.now = now
    this.cursor = 0
    for (const k of keys) this.add(k)
  }

  /** Add a key. Returns false for blank input or duplicates. */
  add(raw) {
    const key = String(raw ?? '').trim()
    if (!key) return false
    if (this.keys.some((e) => e.key === key)) return false
    this.keys.push({ key, coolingUntil: 0, uses: 0, errors: 0 })
    return true
  }

  /** Remove by raw or masked value. */
  remove(maskedOrKey) {
    const i = this.keys.findIndex((e) => e.key === maskedOrKey || KeyPool.mask(e.key) === maskedOrKey)
    if (i < 0) return false
    this.keys.splice(i, 1)
    if (this.cursor >= this.keys.length) this.cursor = 0
    return true
  }

  /** Replace the whole pool. */
  set(keys) {
    this.keys = []
    this.cursor = 0
    for (const k of keys || []) this.add(k)
  }

  get size() { return this.keys.length }
  get configured() { return this.keys.length > 0 }

  /** Pick the next available key, round-robin. See class docs for fallbacks. */
  pick() {
    if (!this.keys.length) return null
    const t = this.now()
    const n = this.keys.length
    const usable = this.keys.filter((e) => !e.invalid)
    if (!usable.length) {
      const e = this.keys[this.cursor % n]
      this.cursor = (this.cursor + 1) % n
      e.uses++
      return e.key
    }
    for (let i = 0; i < n; i++) {
      const entry = this.keys[(this.cursor + i) % n]
      if (!entry.invalid && entry.coolingUntil <= t) {
        this.cursor = (this.cursor + i + 1) % n
        entry.uses++
        return entry.key
      }
    }
    // All usable keys cooling: return the one recovering soonest.
    let best = usable[0]
    for (const e of usable) if (e.coolingUntil < best.coolingUntil) best = e
    this.cursor = (this.cursor + 1) % n
    best.uses++
    return best.key
  }

  /** Resolve a masked or raw key back to the raw value (for pinned polling). */
  resolve(maskedOrRaw) {
    const s = String(maskedOrRaw ?? '')
    for (const e of this.keys) {
      if (e.key === s || KeyPool.mask(e.key) === s) return e.key
    }
    return null
  }

  /** Mark a key as rate-limited: cool it down (repeated calls extend). */
  cool(key, ms = this.cooldownMs) {
    const entry = this.keys.find((e) => e.key === key)
    if (!entry) return
    entry.coolingUntil = Math.max(entry.coolingUntil, this.now() + ms)
    entry.errors++
  }

  /** Mark a key as OK: clear cooldown and any invalid flag. */
  ok(key) {
    const entry = this.keys.find((e) => e.key === key)
    if (entry) {
      entry.coolingUntil = 0
      entry.lastError = null
      entry.invalid = false
    }
  }

  /** Mark a key as INVALID after 401/403 — skipped until re-added or ok(). */
  markInvalid(key, status = 401) {
    const entry = this.keys.find((e) => e.key === key)
    if (!entry) return
    entry.invalid = true
    entry.errors++
    entry.lastError = `HTTP ${status} 无效或已过期`
  }

  /** Mask a key for display: `sk-abc...xyz` (or short keys + ***). */
  static mask(key) {
    const s = String(key ?? '')
    if (s.length <= 10) return s ? s.slice(0, 2) + '***' : ''
    return `${s.slice(0, 6)}...${s.slice(-4)}`
  }

  /** Safe snapshot for UI — masked keys + cooldown/invalid state only. */
  snapshot() {
    const t = this.now()
    return this.keys.map((e) => ({
      masked: KeyPool.mask(e.key),
      cooling: e.coolingUntil > t,
      cooldownRemainingMs: Math.max(0, e.coolingUntil - t),
      invalid: !!e.invalid,
      lastError: e.lastError ?? null,
      uses: e.uses,
      errors: e.errors,
    }))
  }
}
