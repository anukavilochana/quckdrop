import { env } from '../config/env.js';

// WebSocket traffic never passes through Express middleware, so room-creation
// spam, code brute-forcing and event floods need their own in-memory limiters.
// (Single-node. For multi-node deployments swap for a Redis-backed limiter.)

export class SlidingWindowLimiter {
  #hits = new Map();

  constructor({ windowMs, max }) {
    this.windowMs = windowMs;
    this.max = max;
    const timer = setInterval(() => this.sweep(), Math.max(windowMs, 1000));
    timer.unref();
  }

  #prune(key, now) {
    const arr = this.#hits.get(key);
    if (!arr) return [];
    const cutoff = now - this.windowMs;
    let i = 0;
    while (i < arr.length && arr[i] <= cutoff) i += 1;
    if (i) arr.splice(0, i);
    if (arr.length === 0) this.#hits.delete(key);
    return arr;
  }

  #verdict(arr, now) {
    return arr.length >= this.max
      ? { allowed: false, retryAfterMs: Math.max(0, arr[0] + this.windowMs - now) }
      : { allowed: true, retryAfterMs: 0 };
  }

  /** Check without counting. */
  peek(key, now = Date.now()) {
    return this.#verdict(this.#prune(key, now), now);
  }

  /** Count one hit if allowed. */
  consume(key, now = Date.now()) {
    const arr = this.#prune(key, now);
    const v = this.#verdict(arr, now);
    if (v.allowed) {
      arr.push(now);
      this.#hits.set(key, arr);
    }
    return v;
  }

  /** Count one hit unconditionally (used to record *failures*). */
  record(key, now = Date.now()) {
    const arr = this.#prune(key, now);
    arr.push(now);
    this.#hits.set(key, arr);
  }

  clear() { this.#hits.clear(); }

  sweep(now = Date.now()) {
    for (const key of [...this.#hits.keys()]) this.#prune(key, now);
  }
}

// Per-socket flood control (burst + sustained rate).
export class TokenBucket {
  #tokens;
  #last = Date.now();

  constructor({ capacity, refillPerSec }) {
    this.capacity = capacity;
    this.refillPerSec = refillPerSec;
    this.#tokens = capacity;
  }

  take() {
    const now = Date.now();
    this.#tokens = Math.min(this.capacity, this.#tokens + ((now - this.#last) / 1000) * this.refillPerSec);
    this.#last = now;
    if (this.#tokens < 1) return false;
    this.#tokens -= 1;
    return true;
  }
}

// Only trust X-Forwarded-For for exactly the configured number of proxy hops,
// counted from the right (the part our own proxy appended). Otherwise a client
// could spoof the header and evade every IP-based limit.
export function clientIpFrom({ address, forwardedFor }) {
  const hops = env.trustProxyHops;
  if (hops > 0 && typeof forwardedFor === 'string') {
    const parts = forwardedFor.split(',').map((s) => s.trim()).filter(Boolean);
    const idx = parts.length - hops;
    if (idx >= 0) return parts[idx];
  }
  return address ?? 'unknown';
}

export function createLimiters() {
  const s = env.socketLimits;
  return {
    connections: new SlidingWindowLimiter({ windowMs: s.connectionWindowMs, max: s.connectionMax }),
    // Room / pairing-token generation (AGENTS.md: IP rate limiting on room/token generation)
    roomCreation: new SlidingWindowLimiter({ windowMs: env.rateLimit.tokenWindowMs, max: env.rateLimit.tokenMax }),
    // FAILED code/token/credential attempts only. A 6-digit code has 1M values, so
    // guessing must be throttled hard per IP.
    codeAttempts: new SlidingWindowLimiter({ windowMs: s.codeAttemptWindowMs, max: s.codeAttemptMax }),
  };
}
