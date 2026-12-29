// Transient failures of read-only checks. Never use this type for an
// unacknowledged reservation, submission or receipt write.
export class NetworkPause extends Error {
  override name = "NetworkPause";
  constructor(
    message = "网络暂不可用，等待重新核验",
    readonly rateLimited = false,
  ) {
    super(message);
  }
}

export function isTransientStatus(status: number) {
  return status === 408 || status === 429 || status >= 500;
}

// A fast timeout must not mask a later permission denial.
export async function checkedReads<T extends readonly unknown[]>(
  ...reads: { [K in keyof T]: Promise<T[K]> }
): Promise<T> {
  const results = await Promise.allSettled(reads);
  for (const result of results)
    if (
      result.status === "rejected" &&
      !(result.reason instanceof NetworkPause)
    )
      throw result.reason;
  return results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  }) as unknown as T;
}

// One object per interruption, never reused by another authorized run.
// The live page clock drives retries. No timer or grant survives unmount.
export class Reconnect {
  since = Date.now();
  private checking = false;
  private failures = 0;
  private next = 0;
  private epoch = 0;
  wake() {
    this.since = Date.now();
    this.next = 0;
    this.epoch++;
  }
  async probe(check: () => Promise<void>) {
    if (this.checking || Date.now() < this.next) return false;
    this.checking = true;
    const epoch = this.epoch;
    try {
      await check();
      return epoch === this.epoch;
    } catch (error) {
      if (!(error instanceof NetworkPause)) throw error;
      if (epoch === this.epoch) {
        this.next =
          Date.now() + Math.min(30000, 2000 * 2 ** Math.min(this.failures, 4));
        this.failures++;
      }
      return false;
    } finally {
      this.checking = false;
    }
  }
}
