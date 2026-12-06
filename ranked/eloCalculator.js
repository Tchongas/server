import { DEFAULT_RANKED_CONFIG } from "./configLoader.js";

/**
 * Pure, stateless Multiplayer Elo calculator for 2..6 player matches without SBMM.
 *
 * Uses normalized pairwise Elo:
 *   - Every player plays a virtual head-to-head match against every other player.
 *   - Expected score vs opponent j: E_ij = 1 / (1 + 10^((R_j - R_i) / D))
 *   - Actual score vs opponent j:   S_ij = 1 (higher finalTimeMs), 0.5 (tie), 0 (lower)
 *   - Total delta = K_i * scale(N) * sum_{j != i} (S_ij - E_ij)
 *     where scale(N) = 1 / (N - 1) ("normalized") or 1 / sqrt(N - 1) ("sqrt").
 *
 * Complexity: O(N^2) with N <= 6 (at most 15 pairs -> ~0.01ms).
 */

export function resolveKFactor(elo, gamesPlayed, cfg = DEFAULT_RANKED_CONFIG) {
  const kf = cfg.kFactors || DEFAULT_RANKED_CONFIG.kFactors;
  if ((gamesPlayed || 0) < kf.provisionalGames) {
    return kf.provisionalK;
  }
  if ((elo || 0) >= kf.highEloThreshold) {
    return kf.highEloK;
  }
  return kf.standardK;
}

export function expectedPairwiseScore(ratingA, ratingB, scaleDivisor = 400) {
  return 1 / (1 + Math.pow(10, (ratingB - ratingA) / scaleDivisor));
}

export function pairwiseOutcome(timeA, timeB, tieThresholdMs = 0, marginWeight = 0, marginScaleMinutes = 1.75) {
  const diff = (timeA || 0) - (timeB || 0);
  if (Math.abs(diff) <= tieThresholdMs) return 0.5;
  const binary = diff > 0 ? 1 : 0;
  if (!(marginWeight > 0)) return binary;
  const diffMin = diff / 60000;
  const scale = marginScaleMinutes > 0 ? marginScaleMinutes : 1.75;
  const margin = 1 / (1 + Math.exp(-diffMin / scale));
  return (1 - marginWeight) * binary + marginWeight * margin;
}

/**
 * Map an average Time Trial run time (in ms) to a placement Elo using piecewise
 * linear interpolation over `config.placements.timeAnchors`, clamped to [minElo, maxElo].
 */
export function inferPlacementEloFromTimeMs(avgTimeMs, cfg = DEFAULT_RANKED_CONFIG) {
  const pl = cfg.placements || DEFAULT_RANKED_CONFIG.placements;
  const floor = cfg.eloFloor ?? 0;
  const minElo = Math.max(floor, pl.minElo ?? 500);
  const maxElo = Math.max(minElo, pl.maxElo ?? 1500);
  const useScoreAnchors = Array.isArray(pl.scoreAnchors) && pl.scoreAnchors.length >= 2;
  const anchors = useScoreAnchors
    ? pl.scoreAnchors
    : (Array.isArray(pl.timeAnchors) && pl.timeAnchors.length >= 2
      ? pl.timeAnchors
      : DEFAULT_RANKED_CONFIG.placements.timeAnchors);

  const value = useScoreAnchors
    ? Math.max(0, Number(avgTimeMs) || 0)
    : Math.max(0, Number(avgTimeMs) || 0) / 60000;
  const key = useScoreAnchors ? "score" : "minutes";

  let rawElo;
  if (value <= anchors[0][key]) {
    rawElo = anchors[0].elo;
  } else if (value >= anchors[anchors.length - 1][key]) {
    rawElo = anchors[anchors.length - 1].elo;
  } else {
    rawElo = anchors[0].elo;
    for (let i = 0; i < anchors.length - 1; i++) {
      const a = anchors[i];
      const b = anchors[i + 1];
      if (value >= a[key] && value <= b[key]) {
        const span = b[key] - a[key];
        const t = span > 0 ? (value - a[key]) / span : 0;
        rawElo = a.elo + t * (b.elo - a.elo);
        break;
      }
    }
  }

  return Math.max(minElo, Math.min(maxElo, Math.round(rawElo)));
}

/**
 * Compute a player's initial placed Elo from their placement match times (ms),
 * taking the average of the best `bestOfCount` (default 2 of 3) runs.
 */
export function computePlacementElo(timesMs, cfg = DEFAULT_RANKED_CONFIG) {
  const pl = cfg.placements || DEFAULT_RANKED_CONFIG.placements;
  const bestOfCount = Math.max(1, pl.bestOfCount ?? 2);
  const sorted = (Array.isArray(timesMs) ? timesMs : [])
    .map((t) => Math.max(0, Number(t) || 0))
    .sort((a, b) => b - a);
  const picked = sorted.slice(0, bestOfCount);
  if (picked.length === 0) {
    return inferPlacementEloFromTimeMs(0, cfg);
  }
  const avg = picked.reduce((sum, t) => sum + t, 0) / picked.length;
  return inferPlacementEloFromTimeMs(avg, cfg);
}

/**
 * Compute Multiplayer Elo updates for all participants of a completed match.
 *
 * @param {Array<{
 *   uuid: string,
 *   name: string,
 *   finalTimeMs: number,
 *   forfeited?: boolean,
 *   elo: number,
 *   gamesPlayed?: number
 * }>} participants
 * @param {object} config
 * @returns {Array<{
 *   uuid: string,
 *   name: string,
 *   placement: number,
 *   outcome: "win" | "loss" | "draw",
 *   finalTimeMs: number,
 *   forfeited: boolean,
 *   ratingBefore: number,
 *   ratingAfter: number,
 *   delta: number,
 *   kFactor: number,
 *   expectedScore: number,
 *   actualScore: number
 * }>}
 */
export function calculateMultiplayerElo(participants, config = DEFAULT_RANKED_CONFIG) {
  const n = Array.isArray(participants) ? participants.length : 0;
  if (n < 2) {
    return (participants || []).map((p) => {
      const rating = Math.max(config.eloFloor ?? 0, Math.round(Number(p.elo) || config.startingElo || 1000));
      return {
        uuid: p.uuid,
        name: p.name,
        placement: 1,
        outcome: "draw",
        finalTimeMs: Math.max(0, Math.round(Number(p.finalTimeMs) || 0)),
        forfeited: Boolean(p.forfeited),
        ratingBefore: rating,
        ratingAfter: rating,
        delta: 0,
        kFactor: resolveKFactor(rating, p.gamesPlayed || 0, config),
        expectedScore: 0,
        actualScore: 0,
      };
    });
  }

  const divisor = config.scaleDivisor || 400;
  const floor = config.eloFloor ?? 0;
  const tieThresholdMs = config.tieThresholdMs ?? 0;
  const marginWeight = config.marginWeight ?? 0;
  const marginScaleMinutes = config.marginScaleMinutes ?? 1.75;
  const maxDelta = config.maxDeltaPerMatch ?? 60;
  const minFirstPlaceGain = config.minFirstPlaceGain ?? 0;
  const plCfg = config.placements || DEFAULT_RANKED_CONFIG.placements;
  const placementsRequired = Math.max(0, Math.floor(plCfg.matchesRequired ?? 3));
  const unrankedElo = Math.max(floor, Math.round(plCfg.unrankedElo ?? 900));
  const scale = config.lobbyScaleMode === "sqrt"
    ? 1 / Math.sqrt(n - 1)
    : 1 / (n - 1);

  // Sort a shallow copy descending by finalTimeMs to assign placements (1, 1, 3 on ties)
  const ordered = participants
    .map((p) => {
      const gamesPlayed = Math.max(0, Math.floor(Number(p.gamesPlayed) || 0));
      const wasPlaced = gamesPlayed >= placementsRequired;
      const elo = Math.max(floor, Math.round(Number(p.elo) ?? config.startingElo ?? 1000));
      return {
        uuid: p.uuid,
        name: p.name,
        finalTimeMs: Math.max(0, Math.round(Number(p.finalTimeMs) || 0)),
        forfeited: Boolean(p.forfeited),
        elo,
        effectiveElo: wasPlaced ? elo : unrankedElo,
        gamesPlayed,
        wasPlaced,
        placementTimesMs: Array.isArray(p.placementTimesMs) ? p.placementTimesMs : [],
      };
    })
    .sort((a, b) => b.finalTimeMs - a.finalTimeMs);

  const placements = new Array(n);
  for (let i = 0; i < n; i++) {
    if (i === 0) {
      placements[i] = 1;
    } else if (Math.abs(ordered[i - 1].finalTimeMs - ordered[i].finalTimeMs) <= tieThresholdMs) {
      placements[i] = placements[i - 1];
    } else {
      placements[i] = i + 1;
    }
  }

  const firstPlaceCount = placements.filter((pl) => pl === 1).length;
  const results = new Array(n);

  for (let i = 0; i < n; i++) {
    const p = ordered[i];
    const outcome = placements[i] === 1
      ? (firstPlaceCount === 1 ? "win" : "draw")
      : "loss";

    if (!p.wasPlaced) {
      const nextGames = p.gamesPlayed + 1;
      const isNowPlaced = nextGames >= placementsRequired;
      const allTimes = [...p.placementTimesMs, p.finalTimeMs];
      const ratingAfter = isNowPlaced
        ? computePlacementElo(allTimes, config)
        : unrankedElo;

      results[i] = {
        uuid: p.uuid,
        name: p.name,
        placement: placements[i],
        outcome,
        finalTimeMs: p.finalTimeMs,
        forfeited: p.forfeited,
        ratingBefore: unrankedElo,
        ratingAfter,
        delta: 0,
        kFactor: 0,
        expectedScore: 0,
        actualScore: 0,
        placed: isNowPlaced,
        placementMatch: true,
        placementsPlayed: Math.min(nextGames, placementsRequired),
        placementsRequired,
      };
      continue;
    }

    let expectedSum = 0;
    let actualSum = 0;

    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const opp = ordered[j];
      expectedSum += expectedPairwiseScore(p.effectiveElo, opp.effectiveElo, divisor);
      actualSum += pairwiseOutcome(p.finalTimeMs, opp.finalTimeMs, tieThresholdMs, marginWeight, marginScaleMinutes);
    }

    const kFactor = resolveKFactor(p.elo, p.gamesPlayed, config);
    const rawDelta = kFactor * (actualSum - expectedSum) * scale;
    let delta = Math.round(rawDelta);

    const isSoleWinner = placements[i] === 1 && firstPlaceCount === 1;
    if (isSoleWinner && minFirstPlaceGain > 0 && delta < minFirstPlaceGain) {
      delta = minFirstPlaceGain;
    }

    if (delta > maxDelta) delta = maxDelta;
    if (delta < -maxDelta) delta = -maxDelta;

    const ratingAfter = Math.max(floor, p.elo + delta);
    const effectiveDelta = ratingAfter - p.elo;

    results[i] = {
      uuid: p.uuid,
      name: p.name,
      placement: placements[i],
      outcome,
      finalTimeMs: p.finalTimeMs,
      forfeited: p.forfeited,
      ratingBefore: p.elo,
      ratingAfter,
      delta: effectiveDelta,
      kFactor,
      expectedScore: Number((expectedSum / (n - 1)).toFixed(4)),
      actualScore: Number((actualSum / (n - 1)).toFixed(4)),
      placed: true,
      placementMatch: false,
      placementsPlayed: placementsRequired,
      placementsRequired,
    };
  }

  return results;
}
