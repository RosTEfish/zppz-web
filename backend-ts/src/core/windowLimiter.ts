/** In-memory sliding-window limiter with bounded key tracking. */
export class SlidingWindowLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly windowSeconds: number;
  private readonly maxKeys: number;

  constructor(options: { windowSeconds: number; maxKeys: number }) {
    this.windowSeconds = options.windowSeconds;
    this.maxKeys = options.maxKeys;
  }

  private trim(list: number[], now: number): void {
    while (list.length && now - list[0]! >= this.windowSeconds) list.shift();
  }

  retryAfter(key: string, limit: number, now: number): number | null {
    const list = this.hits.get(key);
    if (!list) return null;
    this.trim(list, now);
    if (list.length < limit) {
      if (!list.length) this.hits.delete(key);
      return null;
    }
    return Math.max(1, Math.ceil(this.windowSeconds - (now - list[0]!)));
  }

  record(key: string, now: number): void {
    let list = this.hits.get(key);
    if (!list) {
      if (this.hits.size >= this.maxKeys) this.evictOldest();
      list = [];
      this.hits.set(key, list);
    }
    this.trim(list, now);
    list.push(now);
  }

  clear(key: string): void {
    this.hits.delete(key);
  }

  reset(): void {
    this.hits.clear();
  }

  private evictOldest(): void {
    let oldestKey: string | null = null;
    let oldest = Infinity;
    for (const [key, list] of this.hits) {
      const last = list.at(-1) ?? -1;
      if (last < oldest) {
        oldest = last;
        oldestKey = key;
      }
    }
    if (oldestKey !== null) this.hits.delete(oldestKey);
  }
}
