/**
 * sync.js
 * -----------------------------------------------------------------------
 * Background sync engine. Runs independently of the UI's render cycle:
 * - Flushes unsynced log entries to the work item whenever we're online.
 * - Listens for the browser's online/offline events to react immediately
 *   instead of waiting for the next poll.
 * - Uses simple exponential backoff per failed attempt so a flaky network
 *   doesn't hammer the ADO API.
 *
 * This module intentionally knows nothing about the DOM — it only touches
 * the store and the ado module — so it's trivially testable and can't
 * accidentally block rendering.
 */

import {
  applyOperationSuccess,
  ensureOutboxCoverage,
  getPendingOperations,
  markOperationApplied,
  markOperationFailed,
  markOperationInFlight,
  requeueInFlightOlderThan,
  setLogSyncError
} from './store.js';
// NOTE: intentionally a dynamic import below, not a static one. A static
// `import { applyOperationToWorkItem } from './ado.js'` here would pull the
// entire ADO SDK back into the eagerly-loaded module graph (Rollup can't
// split a module into a lazy chunk if anything still imports it
// statically), silently undoing the lazy-load strategy in main.js. Always
// resolve it on demand instead.
async function applyOperationToWorkItem(op) {
  const { applyOperationToWorkItem: impl } = await import('./ado.js');
  return impl(op);
}

const MAX_BACKOFF_MS = 60_000;
const BASE_BACKOFF_MS = 2_000;

export class SyncManager {
  /**
   * @param {number} workItemId
   * @param {(log:object, success:boolean)=>void} [onSyncResult]
   */
  constructor(workItemId, onSyncResult) {
    this.workItemId = workItemId;
    this.onSyncResult = onSyncResult || (() => {});
    this.failCount = 0;
    this.timerHandle = null;
    this.inFlight = false;

    this._handleOnline = () => this.flush();
    window.addEventListener('online', this._handleOnline);
  }

  /** Attempts to push every unsynced log entry. Safe to call concurrently. */
  async flush() {
    if (this.inFlight) return;
    if (!navigator.onLine) return;

    requeueInFlightOlderThan(this.workItemId);
    ensureOutboxCoverage(this.workItemId);

    const pending = getPendingOperations(this.workItemId);
    if (pending.length === 0) return;

    this.inFlight = true;
    try {
      for (const op of pending) {
        markOperationInFlight(this.workItemId, op.id);
        // eslint-disable-next-line no-await-in-loop
        const ok = await applyOperationToWorkItem({
          opId: op.id,
          deltaMinutes: op.deltaMinutes
        });
        if (ok) {
          markOperationApplied(this.workItemId, op.id);
          applyOperationSuccess(this.workItemId, op);
          this.failCount = 0;
        } else {
          markOperationFailed(this.workItemId, op.id, 'Sync failed — will retry automatically');
          setLogSyncError(this.workItemId, op.logId, 'Sync failed — will retry automatically');
          this.failCount += 1;
        }
        this.onSyncResult(op, ok);
      }
    } finally {
      this.inFlight = false;
    }

    this._scheduleNext();
  }

  _scheduleNext() {
    this._clearTimer();
    const hasFailures = this.failCount > 0;
    const delay = hasFailures
      ? Math.min(BASE_BACKOFF_MS * 2 ** this.failCount, MAX_BACKOFF_MS)
      : 30_000; // healthy idle poll: catch anything missed by event listeners
    this.timerHandle = setTimeout(() => this.flush(), delay);
  }

  _clearTimer() {
    if (this.timerHandle) {
      clearTimeout(this.timerHandle);
      this.timerHandle = null;
    }
  }

  start() {
    this._scheduleNext();
    if (navigator.onLine) {
      this.flush();
    }
  }

  destroy() {
    this._clearTimer();
    window.removeEventListener('online', this._handleOnline);
  }
}
