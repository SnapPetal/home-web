interface Bucket {
  tokens: number;
  updated: number;
}

/**
 * Token buckets keyed by client and one global bucket.
 * A rejected request consumes the global budget as well.
 */
export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly perClientPerMinute: number,
    private readonly globalPerMinute: number,
  ) {}

  allow(clientKey: string, now = Date.now()): boolean {
    if (this.buckets.size > 10000) this.buckets.clear();
    const clientOk = this.take(`c:${clientKey}`, this.perClientPerMinute, now);
    const globalOk = this.take("global", this.globalPerMinute, now);
    return clientOk && globalOk;
  }

  private take(key: string, limit: number, now: number): boolean {
    const bucket = this.buckets.get(key) ?? { tokens: limit, updated: now };
    const elapsed = Math.max(0, now - bucket.updated);
    bucket.tokens = Math.min(limit, bucket.tokens + (elapsed * limit) / 60000);
    bucket.updated = now;
    if (bucket.tokens < 1) {
      this.buckets.set(key, bucket);
      return false;
    }
    bucket.tokens -= 1;
    this.buckets.set(key, bucket);
    return true;
  }
}

const IP = /^(?:\d{1,3}\.){3}\d{1,3}$|^[0-9a-fA-F:.]{2,64}$/;

export function clientKey(
  remoteAddress: string | undefined,
  forwarded: string | undefined,
): string {
  const candidate = forwarded?.split(",")[0]?.trim() ?? "";
  if (candidate.length > 0 && candidate.length <= 64 && IP.test(candidate)) {
    return candidate;
  }
  return remoteAddress && remoteAddress.length <= 64
    ? remoteAddress
    : "unknown";
}
