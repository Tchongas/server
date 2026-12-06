import { loadRankedConfig } from "./configLoader.js";
import { calculateMultiplayerElo } from "./eloCalculator.js";
import { RankedStore } from "./rankedStore.js";
import {
  recordRemainingSplit,
  computeForfeitFinalTimeMs,
  compareTimeTrialResults,
} from "./timeTrialScoring.js";

/**
 * Facade coordinating Multiplayer Elo calculation, Time Trial forfeit-time scoring,
 * batched SQLite persistence, and cached leaderboards.
 */
export class RankedService {
  constructor({ dbPath, configPath } = {}) {
    this.configPath = configPath;
    const { config, sourcePath } = loadRankedConfig(configPath);
    this.config = config;
    this.configSourcePath = sourcePath;
    this.store = new RankedStore(dbPath);
  }

  init() {
    this.store.init();
    console.log(
      `[ranked] config loaded (season=${this.config.season}, modes=${this.config.rankedModes.join(",")}, start=${this.config.startingElo}, scale=${this.config.lobbyScaleMode}${this.configSourcePath ? `, from ${this.configSourcePath}` : ""})`
    );
  }

  reloadConfig() {
    const { config, sourcePath } = loadRankedConfig(this.configPath);
    this.config = config;
    this.configSourcePath = sourcePath;
    console.log(`[ranked] config reloaded (season=${this.config.season}, modes=${this.config.rankedModes.join(",")})`);
  }

  getConfig() {
    return this.config;
  }

  /**
   * Public matchmaking lobbies (roomCode == null) for configured ranked modes (e.g. time_trial)
   * with at least 2 players are ranked — even if all players forfeit.
   */
  isRankedMatch(match) {
    if (!match) return false;
    if (match.roomCode !== null && match.roomCode !== undefined) return false;
    if (!this.config.rankedModes.includes(match.mode)) return false;
    return Array.isArray(match.players) && match.players.length >= 2;
  }

  recordRemainingTime(match, uuid, splitType, nowMs = Date.now()) {
    return recordRemainingSplit(match, uuid, splitType, nowMs, this.config.maxRemainingSecondsCap);
  }

  computeForfeitTime(match, uuid, nowMs = Date.now()) {
    return computeForfeitFinalTimeMs(match, uuid, nowMs, this.config.maxRemainingSecondsCap);
  }

  compareTimeTrialResults(a, b) {
    return compareTimeTrialResults(a, b);
  }

  _getPlacementsConfig(mode = "time_trial") {
    const byMode = this.config.placementsByMode;
    if (byMode && byMode[mode]) {
      return byMode[mode];
    }
    if (mode === "time_trial") {
      return this.config.placements || { matchesRequired: 3 };
    }
    return { matchesRequired: 0 };
  }

  _getPlacementsRequired(mode = "time_trial") {
    const pl = this._getPlacementsConfig(mode);
    return Math.max(0, Math.floor(pl.matchesRequired ?? 0));
  }

  _getUnrankedElo(mode = "time_trial") {
    const pl = this._getPlacementsConfig(mode);
    return pl.unrankedElo ?? this.config.placements?.unrankedElo ?? 900;
  }

  _buildSummary(row, includeRank = true) {
    const placementsRequired = this._getPlacementsRequired(row.mode);
    const placed = placementsRequired > 0 ? row.gamesPlayed >= placementsRequired : row.gamesPlayed >= 1;
    const minGames = Math.max(1, placementsRequired);
    const rank = includeRank && placed
      ? this.store.getPlayerRank(row.season, row.mode, row, this.config.leaderboard.cacheLimit, minGames)
      : null;
    return {
      season: row.season,
      mode: row.mode,
      elo: row.elo,
      peakElo: row.peakElo,
      rank,
      gamesPlayed: row.gamesPlayed,
      wins: row.wins,
      losses: row.losses,
      draws: row.draws,
      forfeits: row.forfeits,
      bestTimeMs: row.bestTimeMs,
      provisional: row.gamesPlayed < this.config.kFactors.provisionalGames,
      placed,
      placementsPlayed: Math.min(row.gamesPlayed, placementsRequired),
      placementsRequired,
    };
  }

  getPlayerSummary(uuid, name = "", mode = "time_trial", season = this.config.season) {
    const row = this.store.getRating(season, mode, uuid, this._getUnrankedElo(), name);
    return this._buildSummary(row, true);
  }

  getPlayerProfileByIdentifier(identifier, { season = this.config.season, mode = "time_trial", historyLimit } = {}) {
    const row = this.store.getRatingByIdentifier(season, mode, identifier);
    if (!row) return null;
    const limit = historyLimit === undefined ? this.config.history.defaultLimit : historyLimit;
    const history = limit > 0 ? this.store.getPlayerHistory(season, mode, row.uuid, limit) : [];
    return {
      uuid: row.uuid,
      name: row.name,
      ...this._buildSummary(row, true),
      history,
    };
  }

  getLeaderboard({ season = this.config.season, mode = "time_trial", limit, offset = 0 } = {}) {
    return this.store.getLeaderboard(season, mode, {
      limit: limit || this.config.leaderboard.defaultPageLimit,
      offset,
      cacheLimit: this.config.leaderboard.cacheLimit,
      minGames: Math.max(1, this._getPlacementsRequired(mode)),
    });
  }

  getMatch(matchId) {
    return this.store.getMatch(matchId);
  }

  getStats() {
    return {
      season: this.config.season,
      ...this.store.getStats(),
    };
  }

  /**
   * Compute and atomically persist Multiplayer Elo for a completed ranked match.
   *
   * Returns null if the match is not ranked; otherwise returns:
   *   {
   *     season,
   *     resultsByUuid: Map<uuid, EloResult>,
   *     summaryByUuid: Map<uuid, RankedSummary>,
   *   }
   */
  processMatchFinish(match) {
    if (!this.isRankedMatch(match)) return null;

    // In score modes (e.g. only_strongholds), if everyone forfeited with 0 score,
    // treat the match as void (no Elo gained/lost, no placement consumed).
    if (match.scoreMode) {
      const allForfeitedAtZero = match.players.every((session) => {
        const res = match.results.get(session.uuid);
        return res && res.forfeited && (Number(res.score) || 0) <= 0;
      });
      if (allForfeitedAtZero) {
        return null;
      }
    }

    const season = this.config.season;
    const mode = match.mode;
    const plCfg = this._getPlacementsConfig(mode);
    const placementsRequired = this._getPlacementsRequired(mode);
    const unrankedElo = this._getUnrankedElo(mode);
    const defaultElo = placementsRequired > 0 ? unrankedElo : (this.config.startingElo ?? 1000);
    const participants = match.players.map((session) => {
      const res = match.results.get(session.uuid);
      const rating = this.store.getRating(season, mode, session.uuid, defaultElo, session.name);
      const placementTimesMs = rating.gamesPlayed > 0 && rating.gamesPlayed < placementsRequired
        ? this.store.getPlayerPlacementTimes(season, mode, session.uuid, placementsRequired)
        : [];
      const metric = match.scoreMode
        ? (res ? Math.max(0, Math.round(Number(res.score) || 0)) : 0)
        : (res ? Math.max(0, Math.round(Number(res.time) || 0)) : 0);
      return {
        uuid: session.uuid,
        name: session.name,
        finalTimeMs: metric,
        forfeited: Boolean(res?.forfeited),
        elo: rating.elo,
        gamesPlayed: rating.gamesPlayed,
        placementTimesMs,
      };
    });

    const calcConfig = { ...this.config, placements: plCfg };
    const eloResults = calculateMultiplayerElo(participants, calcConfig);
    const soleWinner = eloResults.find((r) => r.outcome === "win") || null;

    const updatedRows = this.store.recordMatch({
      matchId: match.id,
      season,
      mode,
      seedChanged: Boolean(match.seedChanged),
      startedAt: match.startedAt || 0,
      finishedAt: Date.now(),
      winnerUuid: soleWinner ? soleWinner.uuid : null,
      winnerName: soleWinner ? soleWinner.name : null,
      playerResults: eloResults,
      startingElo: unrankedElo,
      placementsRequired,
    });

    const resultsByUuid = new Map();
    const summaryByUuid = new Map();
    for (const r of eloResults) {
      resultsByUuid.set(r.uuid, r);
      const updated = updatedRows.get(r.uuid);
      if (updated) {
        summaryByUuid.set(r.uuid, this._buildSummary(updated, true));
      }
    }

    return {
      season,
      resultsByUuid,
      summaryByUuid,
    };
  }

  close() {
    this.store.close();
  }
}
