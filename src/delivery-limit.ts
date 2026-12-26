import type { DatabaseSync } from 'node:sqlite';

// The text and file workers use separate connections to the same relay database.
// A later response from an in-flight call must never shorten an existing pause.
export function deliveryRetryAt(db: DatabaseSync, owner: number): number {
  return Number(db.prepare('SELECT value FROM settings WHERE key=?').get('deliveryRetry/' + owner)?.value ?? 0);
}

/** Shared by the singleton relay's two senders, even while a deadline cannot be persisted. */
export class DeliveryLimit {
  private unsaved = new Map<number, { until: number; retryAt: number }>();
  constructor(private readonly db: DatabaseSync) {}

  defer(owner: number, seconds: number): number {
    const until = Math.min(Number.MAX_SAFE_INTEGER, Date.now() + Math.max(1, seconds) * 1000);
    this.unsaved.set(owner, { until: Math.max(this.unsaved.get(owner)?.until ?? 0, until), retryAt: 0 });
    return this.retryAt(owner);
  }

  retryAt(owner: number): number {
    const pending = this.unsaved.get(owner);
    if (pending && pending.retryAt <= Date.now()) {
      try {
        this.db.prepare(`INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value
          WHERE CAST(value AS INTEGER)<CAST(excluded.value AS INTEGER)`).run('deliveryRetry/' + owner, String(pending.until));
        this.unsaved.delete(owner);
      } catch {
        if (!pending.retryAt) console.error('Could not save the Telegram pause. Retrying locally.');
        pending.retryAt = Date.now() + 1000;
      }
    }
    return Math.max(pending?.until ?? 0, deliveryRetryAt(this.db, owner));
  }

  // The message sender releases this barrier after checking for reachable priority work.
  resumeUploads(owner: number): void {
    this.db.prepare('DELETE FROM settings WHERE key=? AND CAST(value AS INTEGER)<=?').run('deliveryRetry/' + owner, Date.now());
  }

  uploadsPaused(owner: number): boolean {
    const until = this.retryAt(owner);
    return until > Date.now() || (until > 0 && !!this.db.prepare(`SELECT 1 FROM outbox
      WHERE status IN ('pending','deferred','sending') AND retryAt<=?
        AND (key LIKE 'attention/%' OR key LIKE 'prompt/%') LIMIT 1`).get(Date.now()));
  }
}
