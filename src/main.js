/**
 * main.js
 * -----------------------------------------------------------------------
 * App entry point. The critical performance sequence is:
 *
 *   1. Read workItemId synchronously if possible / use 'local' fallback.
 *   2. Read timer + log state from localStorage (synchronous, instant).
 *   3. Render the full interactive UI immediately — buttons are clickable
 *      and the timer is ticking before any network/SDK call resolves.
 *   4. THEN, in the background, dynamically import ado.js, complete the
 *      SDK handshake, discover the real work item ID, and start the sync
 *      manager. If this is slow or fails, the UI has already been usable
 *      for however long that took — nothing the user does is blocked on it.
 *
 * This ordering is the entire performance strategy. Everything else
 * (small bundle, single inlined file, no heavy framework) supports this
 * one idea: render from local state first, reconcile with the server
 * later.
 */

import {
  getLogs,
  addLog,
  updateLog,
  markLogDeleted,
  enqueueOperation,
  ensureOutboxCoverage,
  migrateSchema,
  getTotalMinutes,
  getWeeklyMinutes,
  getWeeklyReport
} from './lib/store.js';
import { Timer, formatHMS, roundMinutes } from './lib/timer.js';
import { SyncManager } from './lib/sync.js';
import {
  esc,
  formatDateRange,
  formatDayShort,
  formatMinutes,
  formatRelativeTime,
  showToast
} from './lib/render.js';

/* --------------------------------------------------------------------- */
/* App state                                                               */
/* --------------------------------------------------------------------- */

// 'local' is the dev/standalone fallback id used outside the ADO host so
// the extension is fully clickable/testable in a plain browser tab.
let workItemId = 'local';
let timer = null;
let syncManager = null;
let autoRoundEnabled = loadAutoRoundPref();
let seenLogIds = new Set();

function loadAutoRoundPref() {
  return localStorage.getItem('fastTimeLogger:autoRound') === 'true';
}
function saveAutoRoundPref(val) {
  localStorage.setItem('fastTimeLogger:autoRound', String(val));
}

/* --------------------------------------------------------------------- */
/* DOM refs                                                                */
/* --------------------------------------------------------------------- */

const el = {
  app: document.getElementById('app')
};

/* --------------------------------------------------------------------- */
/* Step 1+2+3: Instant render from local state                            */
/* --------------------------------------------------------------------- */

function renderShell() {
  el.app.innerHTML = `
    <div class="sync-banner" id="offline-banner" style="display:none;">
      <span class="dot"></span><span id="offline-text">Offline — logs will sync automatically</span>
    </div>

    <div class="timer-card">
      <div>
        <div class="timer-display idle" id="timer-display">00:00:00</div>
        <div class="timer-status" id="timer-status">Idle</div>
      </div>
      <div class="btn-group" id="timer-controls"></div>
    </div>

    <div class="manual-log">
      <div class="field">
        <label for="manual-hours">Hours</label>
        <input id="manual-hours" type="number" min="0" max="23" step="1" value="0" />
      </div>
      <div class="field">
        <label for="manual-minutes">Minutes</label>
        <input id="manual-minutes" type="number" min="0" max="59" step="1" value="0" />
      </div>
      <div class="field grow">
        <label for="manual-note">Note (optional)</label>
        <input id="manual-note" type="text" placeholder="What did you work on?" />
      </div>
      <button class="btn-secondary" id="btn-add-manual">+ Add log</button>
    </div>

    <div class="section-header">
      <span class="section-title">Recent logs</span>
      <span class="total-pill" id="total-pill">0m total</span>
    </div>
    <div class="logs-list" id="logs-list"></div>

    <div class="section-header weekly-header">
      <span class="section-title">This week</span>
      <label class="weekly-toggle">
        <input type="checkbox" id="auto-round-toggle" ${autoRoundEnabled ? 'checked' : ''} />
        Round to 15m
      </label>
    </div>
    <div id="weekly-summary" class="weekly-summary"></div>

    <div class="section-header weekly-report-header">
      <span class="section-title">Weekly report</span>
      <button class="btn-secondary" id="btn-export-weekly">Export CSV</button>
    </div>
    <div id="weekly-report" class="weekly-report"></div>
  `;

  bindStaticHandlers();
}

function bindStaticHandlers() {
  document.getElementById('btn-add-manual').addEventListener('click', onAddManualLog);
  document.getElementById('auto-round-toggle').addEventListener('change', (e) => {
    autoRoundEnabled = e.target.checked;
    saveAutoRoundPref(autoRoundEnabled);
  });
  document.getElementById('btn-export-weekly').addEventListener('click', onExportWeeklyCsv);

  document.getElementById('manual-note').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') onAddManualLog();
  });
}

function renderTimerControls(status) {
  const controls = document.getElementById('timer-controls');
  if (status === 'idle') {
    controls.innerHTML = `<button class="btn-start" id="btn-start">▶ Start</button>`;
    document.getElementById('btn-start').addEventListener('click', onStart);
  } else if (status === 'running') {
    controls.innerHTML = `
      <button class="btn-pause" id="btn-pause">⏸ Pause</button>
      <button class="btn-stop" id="btn-stop">■ Stop & Log</button>
    `;
    document.getElementById('btn-pause').addEventListener('click', onPause);
    document.getElementById('btn-stop').addEventListener('click', onStop);
  } else if (status === 'paused') {
    controls.innerHTML = `
      <button class="btn-start" id="btn-resume">▶ Resume</button>
      <button class="btn-stop" id="btn-stop">■ Stop & Log</button>
    `;
    document.getElementById('btn-resume').addEventListener('click', onResume);
    document.getElementById('btn-stop').addEventListener('click', onStop);
  }
}

function renderTimerDisplay(elapsedMs, status) {
  const display = document.getElementById('timer-display');
  const statusEl = document.getElementById('timer-status');
  display.textContent = formatHMS(elapsedMs);
  display.classList.toggle('idle', status === 'idle');
  statusEl.textContent = status === 'idle' ? 'Idle' : status === 'running' ? 'Running' : 'Paused';
  statusEl.className = `timer-status ${status}`;
}

function renderLogs() {
  const logs = getLogs(workItemId);
  const list = document.getElementById('logs-list');
  const totalPill = document.getElementById('total-pill');

  totalPill.textContent = `${formatMinutes(getTotalMinutes(workItemId))} total`;

  if (logs.length === 0) {
    list.innerHTML = `<div class="empty-state">No time logged yet. Start the timer or add a manual entry.</div>`;
  } else {
    const currentLogIds = new Set(logs.map((log) => log.id));
    list.innerHTML = logs
      .slice(0, 25)
      .map((log, index) => {
        const syncClass = log.synced ? 'synced' : 'pending';
        const syncLabel = log.synced ? 'Synced' : log.syncError ? 'Retry pending' : 'Syncing…';
        const isNew = !seenLogIds.has(log.id);
        const newClass = isNew ? 'is-new' : '';
        const delay = Math.min(index * 28, 180);
        return `
          <div class="log-row ${syncClass} ${newClass}" data-id="${log.id}" style="--enter-delay:${delay}ms;">
            <div class="log-main">
              <span class="log-duration">${formatMinutes(log.minutes)}</span>
              <span class="log-note">${esc(log.note) || (log.source === 'timer' ? 'Timer session' : 'Manual entry')}</span>
            </div>
            <div class="log-row-right">
              <span class="log-timeago" title="${syncLabel}">${formatRelativeTime(log.createdAt)}</span>
              <div class="log-actions">
                <button class="btn-link" data-action="edit" data-id="${log.id}" title="Edit">✎</button>
                <button class="btn-icon-danger" data-action="delete" data-id="${log.id}" title="Delete">✕</button>
              </div>
            </div>
          </div>
        `;
      })
      .join('');

    seenLogIds = currentLogIds;

    list.querySelectorAll('[data-action="delete"]').forEach((btn) =>
      btn.addEventListener('click', () => onDeleteLog(btn.dataset.id))
    );
    list.querySelectorAll('[data-action="edit"]').forEach((btn) =>
      btn.addEventListener('click', () => onEditLog(btn.dataset.id))
    );
  }

  renderWeeklySummary();
  renderWeeklyReport();
}

function renderWeeklySummary() {
  const weeklyMinutes = getWeeklyMinutes(workItemId);
  document.getElementById('weekly-summary').textContent =
    weeklyMinutes > 0
      ? `${formatMinutes(weeklyMinutes)} logged in the last 7 days`
      : 'No time logged in the last 7 days';
}

function renderWeeklyReport() {
  const report = getWeeklyReport(workItemId);
  const host = document.getElementById('weekly-report');
  if (!host) return;

  const rowsHtml = report.rows
    .map((row) => {
      const topNotes = row.notes.slice(0, 2).join(' • ');
      return `
        <div class="weekly-row ${row.totalMinutes > 0 ? 'active' : ''}">
          <div class="weekly-day">${formatDayShort(row.dayStart)}</div>
          <div class="weekly-total">${formatMinutes(row.totalMinutes)}</div>
          <div class="weekly-breakdown">T ${formatMinutes(row.timerMinutes)} / M ${formatMinutes(row.manualMinutes)}</div>
          <div class="weekly-entries">${row.entries} entr${row.entries === 1 ? 'y' : 'ies'}</div>
          <div class="weekly-notes" title="${esc(topNotes)}">${esc(topNotes || '-')}</div>
        </div>
      `;
    })
    .join('');

  host.innerHTML = `
    <div class="weekly-report-meta">
      <span>${formatDateRange(report.start, report.end)}</span>
      <span>${formatMinutes(report.weekTotalMinutes)} total</span>
      <span>${report.weekEntries} entries</span>
    </div>
    <div class="weekly-report-head">
      <span>Day</span>
      <span>Total</span>
      <span>Split</span>
      <span>Entries</span>
      <span>Top notes</span>
    </div>
    <div class="weekly-rows">${rowsHtml}</div>
  `;
}

function onExportWeeklyCsv() {
  const report = getWeeklyReport(workItemId);
  const lines = ['day,total_minutes,timer_minutes,manual_minutes,entries'];
  report.rows.forEach((row) => {
    lines.push(
      `${row.dayKey},${row.totalMinutes},${row.timerMinutes},${row.manualMinutes},${row.entries}`
    );
  });

  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `weekly-report-${report.rows[0].dayKey}-to-${report.rows[6].dayKey}.csv`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  showToast('Weekly report CSV exported');
}

function setOfflineBanner(visible) {
  document.getElementById('offline-banner').style.display = visible ? 'flex' : 'none';
}

/* --------------------------------------------------------------------- */
/* Event handlers                                                         */
/* --------------------------------------------------------------------- */

function onStart() {
  const state = timer.start();
  renderTimerControls(state.status);
}

function onPause() {
  const state = timer.pause();
  renderTimerControls(state.status);
  renderTimerDisplay(state.accumulatedMs, state.status);
}

function onResume() {
  const state = timer.resume();
  renderTimerControls(state.status);
}

function onStop() {
  const { minutes } = timer.stop();
  if (minutes < 0.05) {
    renderTimerControls('idle');
    renderTimerDisplay(0, 'idle');
    return;
  }
  const finalMinutes = autoRoundEnabled ? roundMinutes(minutes) : Math.round(minutes);
  const entry = addLog(workItemId, { minutes: finalMinutes, note: '', source: 'timer' });
  enqueueOperation(workItemId, {
    logId: entry.id,
    type: 'add',
    deltaMinutes: entry.minutes
  });
  renderTimerControls('idle');
  renderTimerDisplay(0, 'idle');
  renderLogs();
  showToast(`Logged ${formatMinutes(finalMinutes)}`);
  syncManager?.flush();
}

function onAddManualLog() {
  const hoursInput = document.getElementById('manual-hours');
  const minsInput = document.getElementById('manual-minutes');
  const noteInput = document.getElementById('manual-note');

  const hours = parseInt(hoursInput.value, 10) || 0;
  const mins = parseInt(minsInput.value, 10) || 0;
  const totalMinutes = hours * 60 + mins;

  if (totalMinutes <= 0) {
    showToast('Enter a duration greater than 0');
    return;
  }

  const entry = addLog(workItemId, {
    minutes: autoRoundEnabled ? roundMinutes(totalMinutes) : totalMinutes,
    note: noteInput.value.trim(),
    source: 'manual'
  });
  enqueueOperation(workItemId, {
    logId: entry.id,
    type: 'add',
    deltaMinutes: entry.minutes
  });

  hoursInput.value = '0';
  minsInput.value = '0';
  noteInput.value = '';

  renderLogs();
  showToast('Time logged');
  syncManager?.flush();
}

function onDeleteLog(id) {
  const logs = getLogs(workItemId);
  const log = logs.find((l) => l.id === id);
  if (!log) return;

  if (log.appliedMinutes > 0) {
    const deleted = markLogDeleted(workItemId, id);
    if (!deleted) return;
    enqueueOperation(workItemId, {
      logId: id,
      type: 'delete',
      deltaMinutes: -log.appliedMinutes
    });
  } else {
    markLogDeleted(workItemId, id);
  }

  renderLogs();
  syncManager?.flush();
}

function onEditLog(id) {
  const logs = getLogs(workItemId);
  const log = logs.find((l) => l.id === id);
  if (!log) return;

  // Lightweight inline prompt rather than a modal component — keeps bundle
  // size down. A modal would be a reasonable v2 enhancement.
  const input = window.prompt('Edit minutes:', String(log.minutes));
  if (input === null) return;
  const newMinutes = parseInt(input, 10);
  if (!Number.isFinite(newMinutes) || newMinutes < 0) {
    showToast('Invalid value');
    return;
  }

  const delta = newMinutes - log.minutes;
  if (delta === 0) return;

  updateLog(workItemId, id, {
    minutes: newMinutes,
    revision: log.revision + 1,
    synced: false,
    syncError: null
  });
  enqueueOperation(workItemId, {
    logId: id,
    type: 'edit',
    deltaMinutes: delta
  });
  renderLogs();
  showToast('Log updated');
  syncManager?.flush();
}

/* --------------------------------------------------------------------- */
/* Boot sequence                                                          */
/* --------------------------------------------------------------------- */

function bootLocalUiImmediately() {
  migrateSchema(workItemId);
  ensureOutboxCoverage(workItemId);
  renderShell();

  timer = new Timer(workItemId, {
    onTick: (elapsedMs, status) => renderTimerDisplay(elapsedMs, status),
    onIdleAutoPause: () => {
      renderTimerControls('paused');
      showToast('Timer auto-paused after 10 minutes of inactivity');
    }
  });

  const state = timer.resumeFromPersistedState();
  renderTimerControls(state.status);
  renderTimerDisplay(
    state.status === 'running'
      ? state.accumulatedMs + (Date.now() - state.startedAt)
      : state.accumulatedMs,
    state.status
  );

  renderLogs();

  setOfflineBanner(!navigator.onLine);
  window.addEventListener('online', () => setOfflineBanner(false));
  window.addEventListener('offline', () => setOfflineBanner(true));
}

/**
 * Connects to the real Azure DevOps host in the background. Deliberately
 * decoupled from bootLocalUiImmediately() — if this step is slow, errors,
 * or never resolves (e.g. extension opened directly in a browser tab for
 * testing), the UI above has already been fully usable.
 */
async function connectToAdoInBackground() {
  try {
    const { getCurrentWorkItemId, isInsideAdoHost } = await import('./lib/ado.js');

    if (!isInsideAdoHost()) {
      console.info('[fast-time-logger] Running standalone (outside ADO) — local-only mode');
      return;
    }

    const realId = await getCurrentWorkItemId();
    if (realId && realId !== workItemId) {
      migrateLocalStateTo(realId);
      workItemId = realId;
      timer.destroy();
      timer = new Timer(workItemId, {
        onTick: (elapsedMs, status) => renderTimerDisplay(elapsedMs, status),
        onIdleAutoPause: () => {
          renderTimerControls('paused');
          showToast('Timer auto-paused after 10 minutes of inactivity');
        }
      });
      const state = timer.resumeFromPersistedState();
      renderTimerControls(state.status);
      renderLogs();
    }

    syncManager = new SyncManager(workItemId, (log, success) => {
      if (success) renderLogs();
    });
    syncManager.start();
  } catch (err) {
    // Never let SDK/connectivity issues surface as a broken UI — the timer
    // and manual logging already work fully offline.
    console.warn('[fast-time-logger] ADO connection failed, continuing in local mode', err);
  }
}

function migrateLocalStateTo(realId) {
  migrateSchema('local');
  migrateSchema(realId);

  const localLogs = getLogs('local');
  if (localLogs.length > 0) {
    const existing = getLogs(realId);
    localLogs.forEach((l) => existing.unshift({ ...l, workItemId: realId }));
    localStorage.setItem(`fastTimeLogger:logs:${realId}`, JSON.stringify(existing));
    localStorage.removeItem('fastTimeLogger:logs:local');
  }
  const localOps = localStorage.getItem('fastTimeLogger:ops:local');
  if (localOps) {
    const existingOps = JSON.parse(localStorage.getItem(`fastTimeLogger:ops:${realId}`) || '[]');
    const parsedLocalOps = JSON.parse(localOps).map((op) => ({ ...op, workItemId: realId }));
    localStorage.setItem(
      `fastTimeLogger:ops:${realId}`,
      JSON.stringify([...existingOps, ...parsedLocalOps])
    );
    localStorage.removeItem('fastTimeLogger:ops:local');
  }
  const localTimer = localStorage.getItem('fastTimeLogger:timer:local');
  if (localTimer) {
    localStorage.setItem(`fastTimeLogger:timer:${realId}`, localTimer);
    localStorage.removeItem('fastTimeLogger:timer:local');
  }
  localStorage.setItem('fastTimeLogger:schema:local', '2');
  localStorage.setItem(`fastTimeLogger:schema:${realId}`, '2');
}

/* --------------------------------------------------------------------- */
/* Go                                                                      */
/* --------------------------------------------------------------------- */

bootLocalUiImmediately(); // synchronous, instant
connectToAdoInBackground(); // async, never blocks the above
