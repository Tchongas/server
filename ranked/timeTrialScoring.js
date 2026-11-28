/**
 * Time Trial scoring and forfeit-time resolution.
 *
 * In Time Trials, a player's effective run duration is how long they survive.
 * If a player forfeits or disconnects mid-run, we do NOT auto-fail them to 0:
 * we assume they earned no additional time after leaving, so their final time is:
 *   finalTimeMs = elapsedMs + remainingAtForfeitMs
 * where remainingAtForfeitMs is derived from their latest `tt_rem:<sec>` sync
 * decayed by the wall-clock time elapsed since that sync arrived.
 */

/**
 * Parse a `tt_rem:<seconds>` split message and record it on the match.
 * Returns true if a valid remaining-time value was recorded.
 */
export function recordRemainingSplit(match, uuid, splitType, nowMs = Date.now(), maxRemainingSecondsCap = 3600) {
  if (!match || !uuid || typeof splitType !== "string") return false;
  if (!splitType.startsWith("tt_rem:")) return false;
  if (match.startedAt <= 0) return false;

  const rawSec = Number(splitType.slice("tt_rem:".length));
  if (!Number.isFinite(rawSec) || rawSec < 0) return false;

  const clampedSec = Math.min(maxRemainingSecondsCap, Math.floor(rawSec));
  if (!match.remainingByUuid) {
    match.remainingByUuid = new Map();
  }
  match.remainingByUuid.set(uuid, {
    remainingMs: clampedSec * 1000,
    updatedAt: nowMs,
  });
  return true;
}

/**
 * Compute a forfeiting or disconnecting player's effective Time Trial final time:
 * elapsed survival time + remaining time they still had left at the moment of leaving.
 */
export function computeForfeitFinalTimeMs(match, uuid, nowMs = Date.now(), maxRemainingSecondsCap = 3600) {
  if (!match || match.startedAt <= 0) return 0;
  const elapsedMs = Math.max(0, nowMs - match.startedAt);

  const rec = match.remainingByUuid?.get(uuid);
  if (!rec) {
    return elapsedMs;
  }

  const ageMs = Math.max(0, nowMs - rec.updatedAt);
  const maxRemMs = Math.max(0, maxRemainingSecondsCap) * 1000;
  const remainingAtForfeitMs = Math.min(maxRemMs, Math.max(0, rec.remainingMs - ageMs));
  return Math.max(0, Math.round(elapsedMs + remainingAtForfeitMs));
}

/**
 * Compare two Time Trial player result entries for final standings.
 * Highest effective final time wins; forfeiting does not force last place.
 */
export function compareTimeTrialResults(a, b) {
  const timeDiff = (b.time || 0) - (a.time || 0);
  if (timeDiff !== 0) return timeDiff;
  // Tie-breaker for display order only: non-forfeited ahead of forfeited
  if (Boolean(a.forfeited) !== Boolean(b.forfeited)) {
    return a.forfeited ? 1 : -1;
  }
  return String(a.name || "").localeCompare(String(b.name || ""));
}
