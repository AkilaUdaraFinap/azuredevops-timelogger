/**
 * ado.js
 * -----------------------------------------------------------------------
 * All Azure DevOps Extension SDK interaction lives here, isolated from the
 * UI and from the timer/store logic. This module is dynamically imported
 * (see main.js) AFTER first paint, so the SDK handshake (SDK.init / SDK.ready,
 * which involves postMessage round-trips with the host frame) never blocks
 * the initial render of the timer UI.
 *
 * Field write strategy:
 * - We do NOT write to the work item on every tick or every keystroke.
 * - We only write when a log entry is finalized (timer stopped, or manual
 *   entry submitted), and we batch by re-reading the field's current value
 *   and adding to it — this means one save call per log entry, not one per
 *   second.
 */

let SDK = null;
let WorkItemFormService = null;
let sdkReadyPromise = null;

const TIME_FIELD = 'Custom.TimeSpent'; // configurable: minutes spent, numeric field
const SYNC_LEDGER_FIELD = 'Custom.TimeLoggerLedger'; // configurable: string field for op dedupe ids
const MAX_LEDGER_IDS = 500;

function parseLedger(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed
        .map((id) => String(id || '').trim())
        .filter(Boolean)
        .slice(-MAX_LEDGER_IDS);
    }
    return [];
  } catch {
    return [];
  }
}

function encodeLedger(ids) {
  return JSON.stringify(ids.slice(-MAX_LEDGER_IDS));
}

/** Lazily imports and initializes the ADO SDK. Safe to call multiple times. */
export async function ensureSdkReady() {
  if (sdkReadyPromise) return sdkReadyPromise;

  sdkReadyPromise = (async () => {
    const sdkModule = await import('azure-devops-extension-sdk');
    SDK = sdkModule.default ?? sdkModule;
    await SDK.init({ loaded: false });

    const { WorkItemTrackingServiceIds } = await import(
      'azure-devops-extension-api/WorkItemTracking'
    );
    WorkItemFormService = await SDK.getService(
      WorkItemTrackingServiceIds.WorkItemFormService
    );

    SDK.notifyLoadSucceeded();
    return { SDK, WorkItemFormService };
  })();

  return sdkReadyPromise;
}

/** Returns the current work item ID, or null if running outside ADO (local dev). */
export async function getCurrentWorkItemId() {
  try {
    await ensureSdkReady();
    const id = await WorkItemFormService.getId();
    return id || null;
  } catch (err) {
    console.warn('[fast-time-logger] Not running inside ADO host, using dev fallback', err);
    return null;
  }
}

/**
 * Adds `minutes` to the work item's time-tracking field. Reads the current
 * value first so repeated log entries accumulate rather than overwrite.
 * Returns true on success, false on failure (caller should keep the log
 * marked unsynced and retry later).
 */
export async function syncMinutesToWorkItem(minutes) {
  return applyOperationToWorkItem({ opId: `legacy-${Date.now()}`, deltaMinutes: minutes });
}

/**
 * Applies a single operation exactly once using a dedupe ledger field.
 * Returns true when operation is already applied or newly applied.
 */
export async function applyOperationToWorkItem({ opId, deltaMinutes }) {
  try {
    await ensureSdkReady();
    if (!opId) return false;

    const rawLedger = await WorkItemFormService.getFieldValue(SYNC_LEDGER_FIELD, {
      returnOriginalValue: false
    });
    const ledger = parseLedger(rawLedger);

    if (ledger.includes(opId)) {
      return true;
    }

    const currentValue = await WorkItemFormService.getFieldValue(TIME_FIELD, {
      returnOriginalValue: false
    });
    const currentMinutes = typeof currentValue === 'number' ? currentValue : 0;
    const newValue = Math.max(0, currentMinutes + Math.round(deltaMinutes));
    const nextLedger = [...ledger, opId].slice(-MAX_LEDGER_IDS);

    await WorkItemFormService.setFieldValue(TIME_FIELD, newValue);
    await WorkItemFormService.setFieldValue(SYNC_LEDGER_FIELD, encodeLedger(nextLedger));

    // Work item forms require an explicit save to persist field changes.
    await WorkItemFormService.save();
    return true;
  } catch (err) {
    console.error('[fast-time-logger] Failed to sync minutes to work item', err);
    return false;
  }
}

/** True if the extension is actually running inside the ADO host frame. */
export function isInsideAdoHost() {
  try {
    return window.self !== window.top;
  } catch {
    return true; // cross-origin access throwing implies we're framed
  }
}
