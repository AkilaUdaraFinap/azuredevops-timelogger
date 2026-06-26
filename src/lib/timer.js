/**
 * timer.js
 * -----------------------------------------------------------------------
 * Drift-corrected timer. We never trust setInterval's accumulated ticks as
 * the source of truth (setInterval drifts under tab throttling). Instead
 * every tick recomputes elapsed time from real Date.now() deltas against a
 * stored startedAt timestamp. This means even if the browser throttles our
 * interval to once every few seconds while the tab is backgrounded, the
 * displayed time is still exactly correct the moment it ticks again.
 *
 * Idle detection: if the user hasn't interacted with mouse/keyboard/touch
 * inside the iframe for IDLE_THRESHOLD_MS while the timer is running, we
 * auto-pause and surface a prompt. This is a bonus feature that prevents
 * the classic "forgot the timer was running over lunch" problem.
 */

import {
  getTimerState,
  saveTimerState,
  clearTimerState,
  computeElapsedMs
} from './store.js';

const TICK_MS = 1000;
const IDLE_THRESHOLD_MS = 10 * 60 * 1000; // 10 minutes of no interaction

export class Timer {
  /**
   * @param {number} workItemId
   * @param {object} callbacks
   * @param {(elapsedMs:number, status:string)=>void} callbacks.onTick
   * @param {()=>void} [callbacks.onIdleAutoPause]
   */
  constructor(workItemId, { onTick, onIdleAutoPause } = {}) {
    this.workItemId = workItemId;
    this.onTick = onTick || (() => {});
    this.onIdleAutoPause = onIdleAutoPause || (() => {});
    this.intervalHandle = null;
    this.lastActivityAt = Date.now();
    this.activityListeners = [];
    this._bindActivityListeners();
  }

  _bindActivityListeners() {
    const mark = () => {
      this.lastActivityAt = Date.now();
    };
    ['mousemove', 'mousedown', 'keydown', 'touchstart', 'wheel'].forEach((evt) => {
      window.addEventListener(evt, mark, { passive: true });
      this.activityListeners.push({ evt, handler: mark });
    });
  }

  getState() {
    return getTimerState(this.workItemId);
  }

  /** Starts a fresh timer (only valid from idle). */
  start() {
    const state = this.getState();
    if (state.status === 'running') return state;
    const next = { status: 'running', startedAt: Date.now(), accumulatedMs: 0 };
    saveTimerState(this.workItemId, next);
    this._startTicking();
    return next;
  }

  /** Pauses a running timer, banking elapsed time into accumulatedMs. */
  pause() {
    const state = this.getState();
    if (state.status !== 'running') return state;
    const elapsed = computeElapsedMs(state);
    const next = { status: 'paused', startedAt: null, accumulatedMs: elapsed };
    saveTimerState(this.workItemId, next);
    this._stopTicking();
    return next;
  }

  /** Resumes from paused. */
  resume() {
    const state = this.getState();
    if (state.status !== 'paused') return state;
    const next = { status: 'running', startedAt: Date.now(), accumulatedMs: state.accumulatedMs };
    saveTimerState(this.workItemId, next);
    this._startTicking();
    return next;
  }

  /**
   * Stops the timer entirely and returns the final elapsed minutes so the
   * caller can create a log entry from it. Clears persisted timer state.
   */
  stop() {
    const state = this.getState();
    const elapsedMs = computeElapsedMs(state);
    clearTimerState(this.workItemId);
    this._stopTicking();
    return { minutes: elapsedMs / 60000, elapsedMs };
  }

  /** Resumes ticking on tab/page reload if a timer was left running. */
  resumeFromPersistedState() {
    const state = this.getState();
    if (state.status === 'running') {
      this._startTicking();
    }
    return state;
  }

  _startTicking() {
    this._stopTicking();
    this.lastActivityAt = Date.now();
    this.intervalHandle = setInterval(() => this._tick(), TICK_MS);
    this._tick(); // immediate tick so UI doesn't wait a full second
  }

  _stopTicking() {
    if (this.intervalHandle) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
  }

  _tick() {
    const state = this.getState();
    if (state.status !== 'running') {
      this._stopTicking();
      return;
    }

    // Idle auto-pause check
    if (Date.now() - this.lastActivityAt > IDLE_THRESHOLD_MS) {
      this.pause();
      this.onIdleAutoPause();
      return;
    }

    this.onTick(computeElapsedMs(state), state.status);
  }

  destroy() {
    this._stopTicking();
    this.activityListeners.forEach(({ evt, handler }) => {
      window.removeEventListener(evt, handler);
    });
    this.activityListeners = [];
  }
}

/** Formats milliseconds as HH:MM:SS for the live display. */
export function formatHMS(ms) {
  const totalSeconds = Math.floor(ms / 1000);
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(h)}:${pad(m)}:${pad(s)}`;
}

/**
 * Rounds minutes to the nearest configured increment (bonus: auto-round).
 * Default rounds up to nearest 15 minutes, since that's the most common
 * timesheet/billing convention; minimum 1 minute so a sub-minute stop
 * doesn't silently vanish as a zero-minute log.
 */
export function roundMinutes(minutes, incrementMinutes = 15) {
  if (minutes <= 0) return 0;
  const rounded = Math.ceil(minutes / incrementMinutes) * incrementMinutes;
  return Math.max(rounded, 1);
}
