/** Handle returned when acquiring a per-market orderbook lock. */
export interface MarketLockAcquisition {
  marketId: string;
  reason: string;
  release: () => void;
}

/**
 * Synchronous per-market lock registry that prevents concurrent mutations
 * against the same market's orderbook while allowing independent markets to
 * trade concurrently.
 */
export class MarketOrderbookLockRegistry {
  private readonly locks = new Map<string, { token: symbol; reason: string }>();

  /** Returns true when the given marketId currently has an active mutation lock. */
  isLocked(marketId: string): boolean {
    return this.locks.has(marketId);
  }

  /** Returns the active lock reason for marketId, or null if unlocked. */
  getReason(marketId: string): string | null {
    return this.locks.get(marketId)?.reason ?? null;
  }

  /** Returns an immutable map snapshot of marketId -> lock reason for React state. */
  getSnapshot(): ReadonlyMap<string, string> {
    const next = new Map<string, string>();
    for (const [id, entry] of this.locks) {
      next.set(id, entry.reason);
    }
    return next;
  }

  /**
   * Synchronously attempts to acquire an exclusive lock for marketId.
   * Returns null if marketId is already locked.
   */
  tryAcquire(
    marketId: string,
    reason: string,
  ): MarketLockAcquisition | null {
    const normalizedId = marketId.trim();
    if (!normalizedId || this.locks.has(normalizedId)) {
      return null;
    }

    const token = Symbol(normalizedId);
    this.locks.set(normalizedId, { token, reason });

    let released = false;
    return {
      marketId: normalizedId,
      reason,
      release: () => {
        if (released) {
          return;
        }
        released = true;
        const current = this.locks.get(normalizedId);
        if (current?.token === token) {
          this.locks.delete(normalizedId);
        }
      },
    };
  }

  /**
   * Runs an async task exclusively for marketId, guaranteeing lock release on
   * both success and error.
   */
  async runExclusive<T>(
    marketId: string,
    reason: string,
    task: () => Promise<T>,
  ): Promise<{ acquired: true; result: T } | { acquired: false }> {
    const acquisition = this.tryAcquire(marketId, reason);
    if (!acquisition) {
      return { acquired: false };
    }
    try {
      const result = await task();
      return { acquired: true, result };
    } finally {
      acquisition.release();
    }
  }
}
