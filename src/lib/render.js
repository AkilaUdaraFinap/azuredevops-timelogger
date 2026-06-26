/**
 * render.js
 * -----------------------------------------------------------------------
 * Minimal, framework-free DOM helpers. No virtual DOM, no diffing engine —
 * for a UI this small (one timer, one form, one list capped at a handful
 * of visible rows) a real DOM diffing library is pure overhead. We just
 * target specific elements by id and patch them directly, which is also
 * the fastest possible approach for first paint since there's no
 * framework runtime to parse/execute before anything shows up.
 */

/** Escapes text for safe insertion into innerHTML. */
export function esc(str) {
  const div = document.createElement('div');
  div.textContent = String(str ?? '');
  return div.innerHTML;
}

export function formatMinutes(totalMinutes) {
  const h = Math.floor(totalMinutes / 60);
  const m = Math.round(totalMinutes % 60);
  if (h === 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
}

export function formatRelativeTime(epochMs) {
  const diffSec = Math.round((Date.now() - epochMs) / 1000);
  if (diffSec < 60) return 'just now';
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.round(diffHr / 24);
  return `${diffDay}d ago`;
}

export function formatDayShort(epochMs) {
  return new Date(epochMs).toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric'
  });
}

export function formatDateRange(startMs, endMs) {
  const start = new Date(startMs).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric'
  });
  const end = new Date(endMs - 1).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric'
  });
  return `${start} - ${end}`;
}

let toastTimer = null;
export function showToast(message, durationMs = 2200) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), durationMs);
}
