/**
 * store.js
 * -----------------------------------------------------------------------
 * Local persistence for timer state, logs, and an operation outbox.
 *
 * The outbox model makes sync idempotent and edit/delete-safe:
 * - UI mutations update local logs immediately for instant responsiveness.
 * - Each mutation also creates an explicit delta operation.
 * - Sync applies operations remotely and marks them applied locally.
 */

const NS = 'fastTimeLogger';
const CURRENT_SCHEMA_VERSION = 2;

function keyTimer(workItemId) {
  return `${NS}:timer:${workItemId}`;
}
function keyLogs(workItemId) {
  return `${NS}:logs:${workItemId}`;
}
function keyOps(workItemId) {
  return `${NS}:ops:${workItemId}`;
}
function keySchema(workItemId) {
  return `${NS}:schema:${workItemId}`;
}

/** Safe JSON read; never throws, never blocks on a corrupt value. */
function readJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (err) {
    console.warn('[fast-time-logger] localStorage write failed', err);
  }
}

function toInt(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : fallback;
}

function createId(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function normalizeLog(raw, workItemId) {
  const minutes = Math.max(0, toInt(raw?.minutes, 0));
  const synced = raw?.synced === true;
  const appliedMinutes = raw?.appliedMinutes ?? (synced ? minutes : 0);
  const deleted = raw?.deleted === true;
  return {
    id: String(raw?.id || createId('log')),
    workItemId,
    minutes,
    note: String(raw?.note || ''),
    createdAt: Number(raw?.createdAt) || Date.now(),
    source: raw?.source === 'manual' ? 'manual' : 'timer',
    revision: Math.max(1, toInt(raw?.revision, 1)),
    appliedMinutes: Math.max(0, toInt(appliedMinutes, 0)),
    deleted,
    deletedAt: deleted ? Number(raw?.deletedAt) || Date.now() : null,
    synced: synced && !deleted,
    syncError: raw?.syncError || null
  };
}

function normalizeOp(raw, workItemId) {
  return {
    id: String(raw?.id || createId('op')),
    workItemId,
    logId: String(raw?.logId || ''),
    type: raw?.type || 'adjust',
    deltaMinutes: toInt(raw?.deltaMinutes, 0),
    createdAt: Number(raw?.createdAt) || Date.now(),
    status: ['pending', 'in_flight', 'applied', 'failed'].includes(raw?.status)
      ? raw.status
      : 'pending',
    attemptCount: Math.max(0, toInt(raw?.attemptCount, 0)),
    lastError: raw?.lastError || null,
    lastTriedAt: Number(raw?.lastTriedAt) || null
  };
}

function getStoredLogs(workItemId) {
  return readJSON(keyLogs(workItemId), []).map((l) => normalizeLog(l, workItemId));
}

function saveStoredLogs(workItemId, logs) {
  writeJSON(keyLogs(workItemId), logs);
}

function getStoredOps(workItemId) {
  return readJSON(keyOps(workItemId), []).map((op) => normalizeOp(op, workItemId));
}

function saveStoredOps(workItemId, ops) {
  writeJSON(keyOps(workItemId), ops);
}

export function migrateSchema(workItemId) {
  const version = toInt(localStorage.getItem(keySchema(workItemId)), 1);
  if (version >= CURRENT_SCHEMA_VERSION) return;
  const migratedLogs = getStoredLogs(workItemId);
  saveStoredLogs(workItemId, migratedLogs);
  localStorage.setItem(keySchema(workItemId), String(CURRENT_SCHEMA_VERSION));
}

/* ----------------------------- Timer state ----------------------------- */
/**
 * Shape:
 * {
 *   status: 'idle' | 'running' | 'paused',
 *   startedAt: number | null,   // epoch ms of current running segment start
 *   accumulatedMs: number,      // ms already banked from prior run/pause cycles this session
 * }
 */

export function getTimerState(workItemId) {
  migrateSchema(workItemId);
  return readJSON(keyTimer(workItemId), {
    status: 'idle',
    startedAt: null,
    accumulatedMs: 0
  });
}

export function saveTimerState(workItemId, state) {
  migrateSchema(workItemId);
  writeJSON(keyTimer(workItemId), state);
}

export function clearTimerState(workItemId) {
  migrateSchema(workItemId);
  localStorage.removeItem(keyTimer(workItemId));
}

/** Returns total elapsed ms for the current session, live, with no drift. */
export function computeElapsedMs(state) {
  if (state.status === 'running' && state.startedAt) {
    return state.accumulatedMs + (Date.now() - state.startedAt);
  }
  return state.accumulatedMs;
}

/* ------------------------------ Log entries ----------------------------- */
/**
 * Shape:
 * {
 *   id: string,
 *   workItemId: number,
 *   minutes: number,          // total logged minutes (source of truth)
 *   note: string,
 *   createdAt: number,        // epoch ms
 *   source: 'timer' | 'manual',
 *   synced: boolean,          // false until confirmed written to ADO
 *   syncError: string | null
 * }
 */

export function getLogs(workItemId) {
  migrateSchema(workItemId);
  return getStoredLogs(workItemId).filter((l) => !l.deleted);
}

export function saveLogs(workItemId, logs) {
  migrateSchema(workItemId);
  saveStoredLogs(
    workItemId,
    logs.map((l) => normalizeLog(l, workItemId))
  );
}

export function addLog(workItemId, { minutes, note, source }) {
  migrateSchema(workItemId);
  const logs = getStoredLogs(workItemId);
  const entry = {
    id: createId('log'),
    workItemId,
    minutes: Math.round(minutes),
    note: note || '',
    createdAt: Date.now(),
    source,
    revision: 1,
    appliedMinutes: 0,
    deleted: false,
    deletedAt: null,
    synced: false,
    syncError: null
  };
  logs.unshift(entry); // newest first
  saveStoredLogs(workItemId, logs);
  return entry;
}

export function updateLog(workItemId, id, patch) {
  migrateSchema(workItemId);
  const logs = getStoredLogs(workItemId);
  const idx = logs.findIndex((l) => l.id === id);
  if (idx === -1) return null;
  const next = { ...logs[idx], ...patch };
  next.minutes = Math.max(0, toInt(next.minutes, logs[idx].minutes));
  next.revision = Math.max(logs[idx].revision, toInt(next.revision, logs[idx].revision));
  logs[idx] = next;
  saveStoredLogs(workItemId, logs);
  return logs[idx];
}

export function deleteLog(workItemId, id) {
  migrateSchema(workItemId);
  const logs = getStoredLogs(workItemId).filter((l) => l.id !== id);
  saveStoredLogs(workItemId, logs);
  return logs;
}

export function markLogDeleted(workItemId, id) {
  migrateSchema(workItemId);
  const logs = getStoredLogs(workItemId);
  const idx = logs.findIndex((l) => l.id === id);
  if (idx === -1) return null;
  const previous = logs[idx];
  logs[idx] = {
    ...previous,
    minutes: 0,
    deleted: true,
    deletedAt: Date.now(),
    revision: previous.revision + 1,
    synced: false,
    syncError: null
  };
  saveStoredLogs(workItemId, logs);
  return { previous, next: logs[idx] };
}

export function enqueueOperation(workItemId, { logId, type, deltaMinutes }) {
  migrateSchema(workItemId);
  const ops = getStoredOps(workItemId);
  const op = normalizeOp(
    {
      id: createId('op'),
      workItemId,
      logId,
      type,
      deltaMinutes,
      createdAt: Date.now(),
      status: 'pending',
      attemptCount: 0,
      lastError: null,
      lastTriedAt: null
    },
    workItemId
  );
  ops.push(op);
  saveStoredOps(workItemId, ops);
  return op;
}

export function getPendingOperations(workItemId) {
  migrateSchema(workItemId);
  return getStoredOps(workItemId)
    .filter((op) => op.status === 'pending' || op.status === 'failed')
    .sort((a, b) => a.createdAt - b.createdAt);
}

export function markOperationInFlight(workItemId, opId) {
  migrateSchema(workItemId);
  const ops = getStoredOps(workItemId);
  const idx = ops.findIndex((o) => o.id === opId);
  if (idx === -1) return null;
  ops[idx] = {
    ...ops[idx],
    status: 'in_flight',
    attemptCount: ops[idx].attemptCount + 1,
    lastTriedAt: Date.now(),
    lastError: null
  };
  saveStoredOps(workItemId, ops);
  return ops[idx];
}

export function markOperationApplied(workItemId, opId) {
  migrateSchema(workItemId);
  const ops = getStoredOps(workItemId);
  const idx = ops.findIndex((o) => o.id === opId);
  if (idx === -1) return null;
  ops[idx] = { ...ops[idx], status: 'applied', lastError: null };
  saveStoredOps(workItemId, ops);
  return ops[idx];
}

export function markOperationFailed(workItemId, opId, errorMessage) {
  migrateSchema(workItemId);
  const ops = getStoredOps(workItemId);
  const idx = ops.findIndex((o) => o.id === opId);
  if (idx === -1) return null;
  ops[idx] = {
    ...ops[idx],
    status: 'failed',
    lastError: errorMessage || 'Sync failed'
  };
  saveStoredOps(workItemId, ops);
  return ops[idx];
}

export function requeueInFlightOlderThan(workItemId, maxAgeMs = 120000) {
  migrateSchema(workItemId);
  const cutoff = Date.now() - maxAgeMs;
  const ops = getStoredOps(workItemId);
  let changed = false;
  const next = ops.map((op) => {
    if (op.status !== 'in_flight') return op;
    if (!op.lastTriedAt || op.lastTriedAt < cutoff) {
      changed = true;
      return { ...op, status: 'pending' };
    }
    return op;
  });
  if (changed) saveStoredOps(workItemId, next);
  return changed;
}

export function ensureOutboxCoverage(workItemId) {
  migrateSchema(workItemId);
  const logs = getStoredLogs(workItemId);
  const ops = getStoredOps(workItemId);
  const queuedByLog = new Map();

  ops.forEach((op) => {
    if (op.status === 'applied') return;
    const current = queuedByLog.get(op.logId) || 0;
    queuedByLog.set(op.logId, current + op.deltaMinutes);
  });

  const created = [];
  logs.forEach((log) => {
    const target = log.deleted ? 0 : log.minutes;
    const outstanding = target - log.appliedMinutes;
    const queued = queuedByLog.get(log.id) || 0;
    const missing = outstanding - queued;
    if (missing === 0) return;
    const type = log.deleted ? 'delete' : outstanding > 0 ? 'add' : 'adjust';
    const op = normalizeOp(
      {
        id: createId('op'),
        workItemId,
        logId: log.id,
        type,
        deltaMinutes: missing,
        createdAt: Date.now(),
        status: 'pending',
        attemptCount: 0,
        lastError: null,
        lastTriedAt: null
      },
      workItemId
    );
    ops.push(op);
    created.push(op);
  });

  if (created.length > 0) saveStoredOps(workItemId, ops);
  return created;
}

export function applyOperationSuccess(workItemId, op) {
  migrateSchema(workItemId);
  const logs = getStoredLogs(workItemId);
  const idx = logs.findIndex((l) => l.id === op.logId);
  if (idx === -1) return null;
  const current = logs[idx];
  const nextApplied = Math.max(0, current.appliedMinutes + op.deltaMinutes);
  const next = {
    ...current,
    appliedMinutes: nextApplied,
    syncError: null,
    synced: !current.deleted && nextApplied === current.minutes
  };
  logs[idx] = next;

  // Cleanup: once a tombstoned log's remote contribution is fully removed,
  // drop it permanently from storage.
  const cleaned = logs.filter((l) => !(l.deleted && l.appliedMinutes === 0));
  saveStoredLogs(workItemId, cleaned);
  return next;
}

export function setLogSyncError(workItemId, logId, message) {
  migrateSchema(workItemId);
  const logs = getStoredLogs(workItemId);
  const idx = logs.findIndex((l) => l.id === logId);
  if (idx === -1) return null;
  logs[idx] = { ...logs[idx], synced: false, syncError: message || 'Sync failed' };
  saveStoredLogs(workItemId, logs);
  return logs[idx];
}

export function getTotalMinutes(workItemId) {
  return getLogs(workItemId).reduce((sum, l) => sum + l.minutes, 0);
}

/** Sum of minutes logged within the last 7 days — used by the weekly report. */
export function getWeeklyMinutes(workItemId) {
  const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  return getLogs(workItemId)
    .filter((l) => l.createdAt >= weekAgo)
    .reduce((sum, l) => sum + l.minutes, 0);
}

function startOfDay(ts) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function dayKey(ts) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Returns a 7-day report ending today with per-day totals and source splits.
 */
export function getWeeklyReport(workItemId) {
  const logs = getLogs(workItemId);
  const todayStart = startOfDay(Date.now());
  const start = todayStart - 6 * 24 * 60 * 60 * 1000;
  const end = todayStart + 24 * 60 * 60 * 1000;

  const rows = [];
  for (let i = 0; i < 7; i += 1) {
    const ts = start + i * 24 * 60 * 60 * 1000;
    rows.push({
      dayStart: ts,
      dayKey: dayKey(ts),
      totalMinutes: 0,
      timerMinutes: 0,
      manualMinutes: 0,
      entries: 0,
      notes: []
    });
  }

  const byKey = new Map(rows.map((r) => [r.dayKey, r]));

  logs.forEach((log) => {
    if (log.createdAt < start || log.createdAt >= end) return;
    const key = dayKey(log.createdAt);
    const row = byKey.get(key);
    if (!row) return;
    row.totalMinutes += log.minutes;
    row.entries += 1;
    if (log.source === 'timer') row.timerMinutes += log.minutes;
    else row.manualMinutes += log.minutes;
    if (log.note) row.notes.push(log.note);
  });

  const weekTotalMinutes = rows.reduce((sum, r) => sum + r.totalMinutes, 0);
  const weekTimerMinutes = rows.reduce((sum, r) => sum + r.timerMinutes, 0);
  const weekManualMinutes = rows.reduce((sum, r) => sum + r.manualMinutes, 0);
  const weekEntries = rows.reduce((sum, r) => sum + r.entries, 0);

  return {
    start,
    end,
    rows,
    weekTotalMinutes,
    weekTimerMinutes,
    weekManualMinutes,
    weekEntries
  };
}
