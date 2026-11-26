/**
 * RateGovernor — rate limiter + 429-aware circuit breaker for upstream APIs
 * with strict per-call pacing (extracted from agnes-video-studio).
 *
 * Spec (all configurable):
 *   - createIntervalMs: minimum gap between "create" calls (default 4s)
 *   - penaltyMs: extra cooldown applied after any HTTP 429 (default 60s)
 *   - pollIntervalMs: gap between "poll" calls (default 20s)
 *   - circuit breaker: over a sliding window, if 429s exceed errorRateThreshold
 *     of samples (with a minimum sample count), trip open for openMs.
 *
 * Design notes (battle-tested in agnes-video-studio):
 *   - The create slot and the penalty share ONE timer: `nextCreateAt`. A 429
 *     pushes it out by penaltyMs; normal calls push it out by
 *     createIntervalMs. A penalty therefore subsumes the normal gap instead
 *     of stacking on top of it.
 *   - Slot reservation happens SYNCHRONOUSLY before any await — otherwise two
 *     concurrent callers compute the same wait and wake up together,
 *     defeating the gap. Serial ticket queue: caller N gets nextCreateAt + N*interval.
 *   - Time source is injectable (`now`, `sleep`) so tests run instantly and
 *     deterministically.
 *   - Only 429 counts toward the breaker's error rate. Auth (401/403),
 *     validation (400) and transport errors are NOT the "rate pressure" this
 *     breaker targets; they surface to the caller directly.
 */

export class RateGovernor {
  constructor(opts = {}) {
    this.createIntervalMs = opts.createIntervalMs ?? 4000
    this.penaltyMs = opts.penaltyMs ?? 60000
    this.pollIntervalMs = opts.pollIntervalMs ?? 20000
    this.cb = {
      enabled: opts.cb?.enabled ?? true,
      windowMs: opts.cb?.windowMs ?? 120000,
      minSamples: opts.cb?.minSamples ?? 5,
      errorRateThreshold: opts.cb?.errorRateThreshold ?? 0.4,
      openMs: opts.cb?.openMs ?? 180000,
    }
    this.now = opts.now ?? (() => Date.now())
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
    this.emit = opts.emit ?? null

    this.nextCreateAt = 0
    this.nextPollAt = 0
    this.samples = [] // { t, rateLimited }
    this.openUntil = 0
    this.state = 'closed' // closed | open | half-open
    this.stats = {
      created: 0,
      polled: 0,
      rateLimited: 0,
      tripped: 0,
      totalWaitMs: 0,
    }
  }

  _trip(t, reason) {
    this.state = 'open'
    this.openUntil = t + this.cb.openMs
    this.stats.tripped++
    // A trip also blocks creates until the breaker reopens.
    this.nextCreateAt = Math.max(this.nextCreateAt, this.openUntil)
    this.emit?.({ type: 'open', reason, until: this.openUntil })
  }

  /**
   * Advance open -> half-open once the breaker window has elapsed.
   * Called by every public entry so the state is consistent regardless of
   * whether the caller went through acquireCreateSlot() first.
   */
  _refreshState(t) {
    if (this.state === 'open' && t >= this.openUntil) {
      this.state = 'half-open'
      this.samples = []
      this.emit?.({ type: 'half-open' })
    }
  }

  /** Record one observed 429 and apply the penalty to the create slot. */
  recordRateLimit() {
    const t = this.now()
    this._refreshState(t)
    this.samples.push({ t, rateLimited: true })
    this.stats.rateLimited++
    this.nextCreateAt = Math.max(this.nextCreateAt, t + this.penaltyMs)

    if (!this.cb.enabled) return
    // A 429 on a half-open probe immediately re-trips the breaker.
    if (this.state === 'half-open') {
      this._trip(t, 'probe-429')
      return
    }
    if (this.state === 'open') return
    this._maybeTrip(t)
  }

  /** Record a non-429 outcome (success or other error). */
  recordOutcome() {
    const t = this.now()
    this._refreshState(t)
    this.samples.push({ t, rateLimited: false })
    if (this.state === 'half-open') {
      this.state = 'closed'
      this.samples = []
      this.emit?.({ type: 'closed' })
      return
    }
    this._maybeTrip(t)
  }

  _prune(t) {
    const cutoff = t - this.cb.windowMs
    while (this.samples.length && this.samples[0].t < cutoff) this.samples.shift()
  }

  _maybeTrip(t) {
    this._prune(t)
    if (this.samples.length < this.cb.minSamples) return
    const limited = this.samples.filter((s) => s.rateLimited).length
    const rate = limited / this.samples.length
    if (rate > this.cb.errorRateThreshold) {
      this._trip(t, `rate=${(rate * 100).toFixed(0)}%`)
    }
  }

  /** Pure check: is the breaker currently blocking traffic? No side effects. */
  isBlocking() {
    return this.state === 'open' && this.now() < this.openUntil
  }

  /**
   * Gate check that advances open -> half-open once the window elapses.
   * Returns true when the caller must wait.
   */
  _awaitBreaker() {
    this._refreshState(this.now())
    return this.state === 'open'
  }

  /**
   * Reserve the next available slot SYNCHRONOUSLY, then sleep until it is due.
   * See class docs for why the reservation must precede any await.
   */
  _reserveSlot(field) {
    const t = this.now()
    const due = Math.max(t, this[field])
    this[field] = due + (field === 'nextCreateAt' ? this.createIntervalMs : this.pollIntervalMs)
    return due
  }

  /** Wait out an open breaker (shared by create and poll paths). */
  async _waitBreaker() {
    while (this._awaitBreaker()) {
      const wait = Math.max(1, this.openUntil - this.now())
      this.stats.totalWaitMs += wait
      await this.sleep(wait)
    }
  }

  /** Gate one "create" call: wait out breaker + penalty/interval ticket. */
  async acquireCreateSlot() {
    await this._waitBreaker()
    const due = this._reserveSlot('nextCreateAt')
    const wait = due - this.now()
    if (wait > 0) {
      this.stats.totalWaitMs += wait
      await this.sleep(wait)
    }
    this.stats.created++
  }

  /** Gate one "poll" call. An open breaker blocks polls too — an open
   *  breaker that still gets hammered every pollIntervalMs is useless. */
  async acquirePollSlot() {
    await this._waitBreaker()
    const due = this._reserveSlot('nextPollAt')
    const wait = due - this.now()
    if (wait > 0) {
      this.stats.totalWaitMs += wait
      await this.sleep(wait)
    }
    this.stats.polled++
  }

  /** Human-readable snapshot for the UI (no state mutation). */
  snapshot() {
    const t = this.now()
    this._prune(t)
    const limited = this.samples.filter((s) => s.rateLimited).length
    let state = this.state
    if (state === 'open' && t >= this.openUntil) state = 'half-open'
    return {
      state,
      openUntil: this.openUntil,
      openRemainingMs: Math.max(0, this.openUntil - t),
      createWaitMs: Math.max(0, this.nextCreateAt - t),
      pollWaitMs: Math.max(0, this.nextPollAt - t),
      windowSamples: this.samples.length,
      window429: limited,
      window429Rate: this.samples.length ? limited / this.samples.length : 0,
      threshold: this.cb.errorRateThreshold,
      stats: { ...this.stats },
    }
  }
}
