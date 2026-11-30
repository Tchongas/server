import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

export const DEFAULT_RANKED_CONFIG = Object.freeze({
  season: "s1",
  rankedModes: ["time_trial"],
  startingElo: 1000,
  eloFloor: 0,
  scaleDivisor: 400,
  // "normalized" => 1 / (N - 1) so 2..6 player lobbies have consistent rating swings
  // "sqrt"       => 1 / sqrt(N - 1) so larger lobbies carry slightly higher stakes
  lobbyScaleMode: "normalized",
  placements: {
    matchesRequired: 3,
    bestOfCount: 2,
    unrankedElo: 900,
    minElo: 500,
    maxElo: 1500,
    timeAnchors: [
      { minutes: 5, elo: 500 },
      { minutes: 10, elo: 900 },
      { minutes: 12, elo: 1050 },
      { minutes: 15, elo: 1300 },
      { minutes: 19, elo: 1500 },
    ],
  },
  kFactors: {
    provisionalGames: 10,
    provisionalK: 48,
    standardK: 28,
    highEloThreshold: 1800,
    highEloK: 20,
  },
  minFirstPlaceGain: 0,
  marginWeight: 0.6,
  marginScaleMinutes: 1.75,
  maxDeltaPerMatch: 60,
  tieThresholdMs: 0,
  maxRemainingSecondsCap: 3600,
  leaderboard: {
    cacheLimit: 200,
    defaultPageLimit: 50,
    maxPageLimit: 100,
  },
  history: {
    defaultLimit: 15,
    maxLimit: 50,
  },
});

function finiteNumber(val, fallback, min = -Infinity, max = Infinity) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function finiteInt(val, fallback, min = -Infinity, max = Infinity) {
  return Math.floor(finiteNumber(val, fallback, min, max));
}

export function sanitizeRankedConfig(raw) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const season = typeof src.season === "string" && /^[a-zA-Z0-9_-]{1,32}$/.test(src.season.trim())
    ? src.season.trim()
    : DEFAULT_RANKED_CONFIG.season;

  const rankedModes = Array.isArray(src.rankedModes)
    ? [...new Set(src.rankedModes.map((m) => String(m || "").trim()).filter(Boolean))]
    : [...DEFAULT_RANKED_CONFIG.rankedModes];

  const lobbyScaleMode = src.lobbyScaleMode === "sqrt" ? "sqrt" : "normalized";

  const kf = src.kFactors && typeof src.kFactors === "object" ? src.kFactors : {};
  const pl = src.placements && typeof src.placements === "object" ? src.placements : {};
  const lb = src.leaderboard && typeof src.leaderboard === "object" ? src.leaderboard : {};
  const hist = src.history && typeof src.history === "object" ? src.history : {};

  const matchesRequired = finiteInt(pl.matchesRequired, DEFAULT_RANKED_CONFIG.placements.matchesRequired, 0, 20);
  const bestOfCount = Math.max(1, Math.min(Math.max(1, matchesRequired), finiteInt(pl.bestOfCount, DEFAULT_RANKED_CONFIG.placements.bestOfCount, 1, 20)));
  const plMinElo = finiteInt(pl.minElo, DEFAULT_RANKED_CONFIG.placements.minElo, 0, 10000);
  const plMaxElo = Math.max(plMinElo, finiteInt(pl.maxElo, DEFAULT_RANKED_CONFIG.placements.maxElo, 0, 10000));
  const rawAnchors = Array.isArray(pl.timeAnchors) ? pl.timeAnchors : DEFAULT_RANKED_CONFIG.placements.timeAnchors;
  const parsedAnchors = rawAnchors
    .filter((a) => a && Number.isFinite(Number(a.minutes)) && Number.isFinite(Number(a.elo)))
    .map((a) => ({ minutes: Math.max(0, Number(a.minutes)), elo: Math.round(Number(a.elo)) }))
    .sort((a, b) => a.minutes - b.minutes);
  const timeAnchors = parsedAnchors.length >= 2
    ? parsedAnchors
    : DEFAULT_RANKED_CONFIG.placements.timeAnchors.map((a) => ({ ...a }));

  const defaultPageLimit = finiteInt(lb.defaultPageLimit, DEFAULT_RANKED_CONFIG.leaderboard.defaultPageLimit, 1, 200);
  const maxPageLimit = Math.max(defaultPageLimit, finiteInt(lb.maxPageLimit, DEFAULT_RANKED_CONFIG.leaderboard.maxPageLimit, 1, 500));
  const cacheLimit = Math.max(maxPageLimit, finiteInt(lb.cacheLimit, DEFAULT_RANKED_CONFIG.leaderboard.cacheLimit, 10, 2000));

  const defaultHistLimit = finiteInt(hist.defaultLimit, DEFAULT_RANKED_CONFIG.history.defaultLimit, 1, 100);
  const maxHistLimit = Math.max(defaultHistLimit, finiteInt(hist.maxLimit, DEFAULT_RANKED_CONFIG.history.maxLimit, 1, 200));

  return {
    season,
    rankedModes: rankedModes.length > 0 ? rankedModes : [...DEFAULT_RANKED_CONFIG.rankedModes],
    startingElo: finiteInt(src.startingElo, DEFAULT_RANKED_CONFIG.startingElo, 0, 10000),
    eloFloor: finiteInt(src.eloFloor, DEFAULT_RANKED_CONFIG.eloFloor, 0, 5000),
    scaleDivisor: finiteNumber(src.scaleDivisor, DEFAULT_RANKED_CONFIG.scaleDivisor, 50, 2000),
    lobbyScaleMode,
    placements: {
      matchesRequired,
      bestOfCount,
      unrankedElo: finiteInt(pl.unrankedElo, DEFAULT_RANKED_CONFIG.placements.unrankedElo, 0, 10000),
      minElo: plMinElo,
      maxElo: plMaxElo,
      timeAnchors,
    },
    kFactors: {
      provisionalGames: finiteInt(kf.provisionalGames, DEFAULT_RANKED_CONFIG.kFactors.provisionalGames, 0, 100),
      provisionalK: finiteNumber(kf.provisionalK, DEFAULT_RANKED_CONFIG.kFactors.provisionalK, 1, 200),
      standardK: finiteNumber(kf.standardK, DEFAULT_RANKED_CONFIG.kFactors.standardK, 1, 200),
      highEloThreshold: finiteInt(kf.highEloThreshold, DEFAULT_RANKED_CONFIG.kFactors.highEloThreshold, 0, 10000),
      highEloK: finiteNumber(kf.highEloK, DEFAULT_RANKED_CONFIG.kFactors.highEloK, 1, 200),
    },
    minFirstPlaceGain: finiteInt(src.minFirstPlaceGain, DEFAULT_RANKED_CONFIG.minFirstPlaceGain, 0, 50),
    marginWeight: finiteNumber(src.marginWeight, DEFAULT_RANKED_CONFIG.marginWeight, 0, 1),
    marginScaleMinutes: finiteNumber(src.marginScaleMinutes, DEFAULT_RANKED_CONFIG.marginScaleMinutes, 0.1, 60),
    maxDeltaPerMatch: finiteInt(src.maxDeltaPerMatch, DEFAULT_RANKED_CONFIG.maxDeltaPerMatch, 1, 500),
    tieThresholdMs: finiteInt(src.tieThresholdMs, DEFAULT_RANKED_CONFIG.tieThresholdMs, 0, 60000),
    maxRemainingSecondsCap: finiteInt(src.maxRemainingSecondsCap, DEFAULT_RANKED_CONFIG.maxRemainingSecondsCap, 0, 86400),
    leaderboard: {
      cacheLimit,
      defaultPageLimit,
      maxPageLimit,
    },
    history: {
      defaultLimit: defaultHistLimit,
      maxLimit: maxHistLimit,
    },
  };
}

export function loadRankedConfig(customPath) {
  const candidates = [
    customPath,
    process.env.RANKED_CONFIG,
    resolve(__dirname, "./config.json"),
  ].filter(Boolean);

  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue;
    try {
      const raw = JSON.parse(readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
      const cfg = sanitizeRankedConfig(raw);
      return { config: cfg, sourcePath: filePath };
    } catch (err) {
      console.warn(`[ranked] failed to parse config ${filePath}: ${err.message}`);
    }
  }
  return { config: sanitizeRankedConfig(DEFAULT_RANKED_CONFIG), sourcePath: null };
}
