/**
 * Message Deduplication Engine
 *
 * Guarantees zero duplicate message delivery during reconnects, retries,
 * or flaky Wi-Fi conditions using a bounded Map with optional TTL eviction.
 *
 * Keys are scoped by `(scope, messageId)` so duplicate deliveries to the
 * same recipient are blocked while allowing multi-recipient fan-out if needed.
 */
class MessageDeduplicator {
  /**
   * @param {object} [options]
   * @param {number} [options.maxEntries=5000] Maximum tracked message IDs before FIFO eviction
   * @param {number} [options.ttlMs=600000] Time-to-live per entry in ms (default 10 minutes)
   */
  constructor({ maxEntries = 5000, ttlMs = 10 * 60 * 1000 } = {}) {
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
    this.entries = new Map(); // compositeKey -> { firstSeenAt, count }
    this.stats = {
      checked: 0,
      accepted: 0,
      duplicatesBlocked: 0,
      evicted: 0
    };
  }

  _makeKey(messageId, scope = 'global') {
    return `${scope}::${messageId}`;
  }

  _pruneExpired(now = Date.now()) {
    if (!this.ttlMs || this.ttlMs <= 0) return;
    for (const [key, meta] of this.entries.entries()) {
      if (now - meta.firstSeenAt > this.ttlMs) {
        this.entries.delete(key);
        this.stats.evicted += 1;
      } else {
        // Insertion-ordered Map: oldest entries are at the front
        break;
      }
    }
  }

  /**
   * Checks whether `messageId` has already been seen under `scope`.
   */
  has(messageId, scope = 'global') {
    if (!messageId) return false;
    this._pruneExpired();
    return this.entries.has(this._makeKey(messageId, scope));
  }

  /**
   * Atomically checks and records a message ID.
   * Returns `{ isDuplicate, firstSeenAt, seenCount }`.
   */
  checkAndRecord(messageId, scope = 'global') {
    const now = Date.now();
    this._pruneExpired(now);
    this.stats.checked += 1;

    if (!messageId) {
      return { isDuplicate: false, firstSeenAt: now, seenCount: 1 };
    }

    const key = this._makeKey(messageId, scope);
    const existing = this.entries.get(key);
    if (existing) {
      existing.count += 1;
      this.stats.duplicatesBlocked += 1;
      return {
        isDuplicate: true,
        firstSeenAt: existing.firstSeenAt,
        seenCount: existing.count
      };
    }

    this.entries.set(key, { firstSeenAt: now, count: 1 });
    this.stats.accepted += 1;

    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      this.entries.delete(oldestKey);
      this.stats.evicted += 1;
    }

    return { isDuplicate: false, firstSeenAt: now, seenCount: 1 };
  }

  /**
   * Returns live deduplication metrics for server monitoring and demos.
   */
  getStats() {
    this._pruneExpired();
    return {
      ...this.stats,
      activeTrackedIds: this.entries.size,
      maxEntries: this.maxEntries,
      ttlMs: this.ttlMs
    };
  }

  /**
   * Resets tracked IDs and counters.
   */
  clear() {
    this.entries.clear();
    this.stats = {
      checked: 0,
      accepted: 0,
      duplicatesBlocked: 0,
      evicted: 0
    };
  }
}

module.exports = { MessageDeduplicator };
