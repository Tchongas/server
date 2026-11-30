import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const MAX_RATING_CACHE_SIZE = 2000;

/**
 * Low-overhead SQLite store for ranked ratings, match history, and cached leaderboards.
 *
 * Designed for weak hardware:
 *   - WAL mode + synchronous=NORMAL + 4MB page cache cap
 *   - Single atomic transaction per completed match (1 disk sync for all 2..6 players + history)
 *   - Write-through in-memory player rating cache
 *   - In-memory top-N leaderboard cache invalidated only when a ranked match finishes
 */
export class RankedStore {
  constructor(dbPath) {
    this.dbPath = dbPath === ":memory:"
      ? ":memory:"
      : resolve(dbPath || process.env.RANKED_DB || "./data/ranked.db");
    this.db = null;
    this.ratingCache = new Map();       // `${season}:${mode}:${uuid}` -> ratingRow
    this.leaderboardCache = new Map();  // `${season}:${mode}` -> { entries, totalPlayers, rankByUuid, updatedAt }
  }

  init() {
    if (this.dbPath !== ":memory:") {
      mkdirSync(dirname(this.dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA temp_store = MEMORY;");
    this.db.exec("PRAGMA cache_size = -4000;");

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ranked_ratings (
        season       TEXT    NOT NULL,
        mode         TEXT    NOT NULL,
        uuid         TEXT    NOT NULL,
        name         TEXT    NOT NULL,
        elo          INTEGER NOT NULL,
        peak_elo     INTEGER NOT NULL,
        games_played INTEGER NOT NULL DEFAULT 0,
        wins         INTEGER NOT NULL DEFAULT 0,
        losses       INTEGER NOT NULL DEFAULT 0,
        draws        INTEGER NOT NULL DEFAULT 0,
        forfeits     INTEGER NOT NULL DEFAULT 0,
        best_time_ms INTEGER NOT NULL DEFAULT 0,
        updated_at   INTEGER NOT NULL,
        PRIMARY KEY (season, mode, uuid)
      );

      CREATE INDEX IF NOT EXISTS idx_ranked_leaderboard
        ON ranked_ratings (season, mode, elo DESC, wins DESC, games_played DESC, uuid ASC);

      CREATE INDEX IF NOT EXISTS idx_ranked_name
        ON ranked_ratings (season, mode, name COLLATE NOCASE);

      CREATE TABLE IF NOT EXISTS ranked_matches (
        match_id     TEXT    PRIMARY KEY,
        season       TEXT    NOT NULL,
        mode         TEXT    NOT NULL,
        player_count INTEGER NOT NULL,
        seed_changed INTEGER NOT NULL DEFAULT 0,
        started_at   INTEGER NOT NULL,
        finished_at  INTEGER NOT NULL,
        winner_uuid  TEXT,
        winner_name  TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_ranked_matches_recent
        ON ranked_matches (season, mode, finished_at DESC);

      CREATE TABLE IF NOT EXISTS ranked_match_players (
        match_id      TEXT    NOT NULL,
        uuid          TEXT    NOT NULL,
        name          TEXT    NOT NULL,
        placement     INTEGER NOT NULL,
        outcome       TEXT    NOT NULL,
        final_time_ms INTEGER NOT NULL,
        forfeited     INTEGER NOT NULL DEFAULT 0,
        elo_before    INTEGER NOT NULL,
        elo_after     INTEGER NOT NULL,
        elo_delta     INTEGER NOT NULL,
        k_factor      INTEGER NOT NULL,
        PRIMARY KEY (match_id, uuid)
      );

      CREATE INDEX IF NOT EXISTS idx_rmp_player
        ON ranked_match_players (uuid, match_id);
    `);

    this._prepareStatements();
    console.log(`[ranked] SQLite store ready at ${this.dbPath}`);
  }

  _prepareStatements() {
    this.stmtGetRating = this.db.prepare(
      `SELECT season, mode, uuid, name, elo, peak_elo, games_played, wins, losses, draws, forfeits, best_time_ms, updated_at
       FROM ranked_ratings WHERE season = ? AND mode = ? AND uuid = ?`
    );

    this.stmtGetRatingByName = this.db.prepare(
      `SELECT season, mode, uuid, name, elo, peak_elo, games_played, wins, losses, draws, forfeits, best_time_ms, updated_at
       FROM ranked_ratings WHERE season = ? AND mode = ? AND name = ? COLLATE NOCASE LIMIT 1`
    );

    this.stmtUpsertRating = this.db.prepare(`
      INSERT INTO ranked_ratings (
        season, mode, uuid, name, elo, peak_elo, games_played, wins, losses, draws, forfeits, best_time_ms, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(season, mode, uuid) DO UPDATE SET
        name         = excluded.name,
        elo          = excluded.elo,
        peak_elo     = excluded.peak_elo,
        games_played = excluded.games_played,
        wins         = excluded.wins,
        losses       = excluded.losses,
        draws        = excluded.draws,
        forfeits     = excluded.forfeits,
        best_time_ms = excluded.best_time_ms,
        updated_at   = excluded.updated_at
    `);

    this.stmtInsertMatch = this.db.prepare(`
      INSERT OR IGNORE INTO ranked_matches (
        match_id, season, mode, player_count, seed_changed, started_at, finished_at, winner_uuid, winner_name
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    this.stmtInsertMatchPlayer = this.db.prepare(`
      INSERT OR IGNORE INTO ranked_match_players (
        match_id, uuid, name, placement, outcome, final_time_ms, forfeited, elo_before, elo_after, elo_delta, k_factor
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    this.stmtTopLeaderboard = this.db.prepare(`
      SELECT uuid, name, elo, peak_elo, games_played, wins, losses, draws, forfeits, best_time_ms, updated_at
      FROM ranked_ratings
      WHERE season = ? AND mode = ? AND games_played >= ?
      ORDER BY elo DESC, wins DESC, games_played DESC, uuid ASC
      LIMIT ?
    `);

    this.stmtCountRankedPlayers = this.db.prepare(`
      SELECT COUNT(*) AS cnt FROM ranked_ratings
      WHERE season = ? AND mode = ? AND games_played >= ?
    `);

    this.stmtCountHigherRank = this.db.prepare(`
      SELECT COUNT(*) AS cnt FROM ranked_ratings
      WHERE season = ? AND mode = ? AND games_played >= ?
        AND (
          elo > ?
          OR (elo = ? AND wins > ?)
          OR (elo = ? AND wins = ? AND games_played > ?)
          OR (elo = ? AND wins = ? AND games_played = ? AND uuid < ?)
        )
    `);

    this.stmtPlayerPlacementTimes = this.db.prepare(`
      SELECT p.final_time_ms
      FROM ranked_match_players p
      INNER JOIN ranked_matches m ON m.match_id = p.match_id
      WHERE p.uuid = ? AND m.season = ? AND m.mode = ?
      ORDER BY m.finished_at ASC
      LIMIT ?
    `);

    this.stmtPlayerHistory = this.db.prepare(`
      SELECT
        m.match_id, m.season, m.mode, m.player_count, m.seed_changed, m.started_at, m.finished_at,
        m.winner_uuid, m.winner_name,
        p.placement, p.outcome, p.final_time_ms, p.forfeited, p.elo_before, p.elo_after, p.elo_delta, p.k_factor
      FROM ranked_match_players p
      INNER JOIN ranked_matches m ON m.match_id = p.match_id
      WHERE p.uuid = ? AND m.season = ? AND m.mode = ?
      ORDER BY m.finished_at DESC
      LIMIT ?
    `);

    this.stmtGetMatch = this.db.prepare(`
      SELECT match_id, season, mode, player_count, seed_changed, started_at, finished_at, winner_uuid, winner_name
      FROM ranked_matches WHERE match_id = ?
    `);

    this.stmtGetMatchPlayers = this.db.prepare(`
      SELECT uuid, name, placement, outcome, final_time_ms, forfeited, elo_before, elo_after, elo_delta, k_factor
      FROM ranked_match_players WHERE match_id = ?
      ORDER BY placement ASC, final_time_ms DESC
    `);

    this.stmtTotalMatches = this.db.prepare("SELECT COUNT(*) AS cnt FROM ranked_matches");
    this.stmtTotalRatings = this.db.prepare("SELECT COUNT(*) AS cnt FROM ranked_ratings WHERE games_played > 0");
  }

  _cacheKey(season, mode, uuid) {
    return `${season}:${mode}:${uuid}`;
  }

  _setCache(season, mode, uuid, row) {
    if (this.ratingCache.size >= MAX_RATING_CACHE_SIZE) {
      // Evict oldest entry (Map preserves insertion order)
      const firstKey = this.ratingCache.keys().next().value;
      if (firstKey !== undefined) this.ratingCache.delete(firstKey);
    }
    this.ratingCache.set(this._cacheKey(season, mode, uuid), row);
  }

  _formatRow(row) {
    return {
      season: row.season,
      mode: row.mode,
      uuid: row.uuid,
      name: row.name,
      elo: row.elo,
      peakElo: row.peak_elo,
      gamesPlayed: row.games_played,
      wins: row.wins,
      losses: row.losses,
      draws: row.draws,
      forfeits: row.forfeits,
      bestTimeMs: row.best_time_ms,
      updatedAt: row.updated_at,
    };
  }

  getRating(season, mode, uuid, startingElo = 1000, fallbackName = "") {
    const key = this._cacheKey(season, mode, uuid);
    const cached = this.ratingCache.get(key);
    if (cached) return cached;

    const row = this.stmtGetRating.get(season, mode, uuid);
    if (!row) {
      return {
        season,
        mode,
        uuid,
        name: fallbackName,
        elo: startingElo,
        peakElo: startingElo,
        gamesPlayed: 0,
        wins: 0,
        losses: 0,
        draws: 0,
        forfeits: 0,
        bestTimeMs: 0,
        updatedAt: 0,
      };
    }

    const formatted = this._formatRow(row);
    this._setCache(season, mode, uuid, formatted);
    return formatted;
  }

  getRatingByIdentifier(season, mode, identifier) {
    if (!identifier || typeof identifier !== "string") return null;
    const trimmed = identifier.trim();
    if (!trimmed) return null;

    const byUuid = this.stmtGetRating.get(season, mode, trimmed);
    if (byUuid) return this._formatRow(byUuid);

    const byName = this.stmtGetRatingByName.get(season, mode, trimmed);
    if (byName) return this._formatRow(byName);

    return null;
  }

  /**
   * Atomically persist a completed ranked match and all player rating updates in ONE SQLite transaction.
   * Returns a Map<uuid, updatedRatingRow>.
   */
  recordMatch({
    matchId,
    season,
    mode,
    seedChanged = false,
    startedAt = 0,
    finishedAt = Date.now(),
    winnerUuid = null,
    winnerName = null,
    playerResults = [],
    startingElo = 1000,
    placementsRequired = 3,
  }) {
    const updatedMap = new Map();
    const now = finishedAt || Date.now();

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.stmtInsertMatch.run(
        matchId,
        season,
        mode,
        playerResults.length,
        seedChanged ? 1 : 0,
        startedAt || 0,
        now,
        winnerUuid,
        winnerName
      );

      for (const r of playerResults) {
        const prev = this.getRating(season, mode, r.uuid, startingElo, r.name);
        const nextGames = prev.gamesPlayed + 1;
        const nextWins = prev.wins + (r.outcome === "win" ? 1 : 0);
        const nextLosses = prev.losses + (r.outcome === "loss" ? 1 : 0);
        const nextDraws = prev.draws + (r.outcome === "draw" ? 1 : 0);
        const nextForfeits = prev.forfeits + (r.forfeited ? 1 : 0);
        const nextPeak = prev.gamesPlayed >= placementsRequired
          ? Math.max(prev.peakElo, r.ratingAfter)
          : r.ratingAfter;
        const nextBestTime = Math.max(prev.bestTimeMs, r.finalTimeMs || 0);

        this.stmtUpsertRating.run(
          season,
          mode,
          r.uuid,
          r.name,
          r.ratingAfter,
          nextPeak,
          nextGames,
          nextWins,
          nextLosses,
          nextDraws,
          nextForfeits,
          nextBestTime,
          now
        );

        this.stmtInsertMatchPlayer.run(
          matchId,
          r.uuid,
          r.name,
          r.placement,
          r.outcome,
          r.finalTimeMs || 0,
          r.forfeited ? 1 : 0,
          r.ratingBefore,
          r.ratingAfter,
          r.delta,
          Math.round(r.kFactor)
        );

        const nextRow = {
          season,
          mode,
          uuid: r.uuid,
          name: r.name,
          elo: r.ratingAfter,
          peakElo: nextPeak,
          gamesPlayed: nextGames,
          wins: nextWins,
          losses: nextLosses,
          draws: nextDraws,
          forfeits: nextForfeits,
          bestTimeMs: nextBestTime,
          updatedAt: now,
        };
        updatedMap.set(r.uuid, nextRow);
      }

      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback error if transaction already aborted
      }
      throw err;
    }

    // Update write-through cache & invalidate leaderboard cache only after commit succeeds
    for (const [uuid, nextRow] of updatedMap) {
      this._setCache(season, mode, uuid, nextRow);
    }
    const lbPrefix = `${season}:${mode}:`;
    for (const key of this.leaderboardCache.keys()) {
      if (key.startsWith(lbPrefix)) this.leaderboardCache.delete(key);
    }

    return updatedMap;
  }

  _getOrBuildLeaderboard(season, mode, cacheLimit = 200, minGames = 1) {
    const safeMinGames = Math.max(1, Math.floor(minGames));
    const key = `${season}:${mode}:${safeMinGames}`;
    const existing = this.leaderboardCache.get(key);
    if (existing && existing.cacheLimit >= cacheLimit) {
      return existing;
    }

    const rows = this.stmtTopLeaderboard.all(season, mode, safeMinGames, cacheLimit);
    const totalRow = this.stmtCountRankedPlayers.get(season, mode, safeMinGames);
    const totalPlayers = totalRow ? Number(totalRow.cnt) : rows.length;
    const rankByUuid = new Map();
    const entries = rows.map((row, idx) => {
      const rank = idx + 1;
      rankByUuid.set(row.uuid, rank);
      return {
        rank,
        uuid: row.uuid,
        name: row.name,
        elo: row.elo,
        peakElo: row.peak_elo,
        gamesPlayed: row.games_played,
        wins: row.wins,
        losses: row.losses,
        draws: row.draws,
        forfeits: row.forfeits,
        bestTimeMs: row.best_time_ms,
        updatedAt: row.updated_at,
      };
    });

    const snapshot = {
      season,
      mode,
      cacheLimit,
      totalPlayers,
      entries,
      rankByUuid,
      updatedAt: Date.now(),
    };
    this.leaderboardCache.set(key, snapshot);
    return snapshot;
  }

  getLeaderboard(season, mode, { limit = 50, offset = 0, cacheLimit = 200, minGames = 1 } = {}) {
    const safeOffset = Math.max(0, Math.floor(offset));
    const safeLimit = Math.max(1, Math.floor(limit));
    const needed = Math.max(cacheLimit, safeOffset + safeLimit);
    const snap = this._getOrBuildLeaderboard(season, mode, needed, minGames);
    return {
      season,
      mode,
      totalPlayers: snap.totalPlayers,
      updatedAt: snap.updatedAt,
      offset: safeOffset,
      limit: safeLimit,
      entries: snap.entries.slice(safeOffset, safeOffset + safeLimit),
    };
  }

  getPlayerRank(season, mode, ratingRow, cacheLimit = 200, minGames = 1) {
    const safeMinGames = Math.max(1, Math.floor(minGames));
    if (!ratingRow || ratingRow.gamesPlayed < safeMinGames) return null;
    const snap = this._getOrBuildLeaderboard(season, mode, cacheLimit, safeMinGames);
    const cachedRank = snap.rankByUuid.get(ratingRow.uuid);
    if (cachedRank !== undefined) return cachedRank;

    const higher = this.stmtCountHigherRank.get(
      season,
      mode,
      safeMinGames,
      ratingRow.elo,
      ratingRow.elo,
      ratingRow.wins,
      ratingRow.elo,
      ratingRow.wins,
      ratingRow.gamesPlayed,
      ratingRow.elo,
      ratingRow.wins,
      ratingRow.gamesPlayed,
      ratingRow.uuid
    );
    return (higher ? Number(higher.cnt) : 0) + 1;
  }

  getPlayerPlacementTimes(season, mode, uuid, limit = 3) {
    const rows = this.stmtPlayerPlacementTimes.all(uuid, season, mode, Math.max(1, Math.floor(limit)));
    return rows.map((row) => Math.max(0, Number(row.final_time_ms) || 0));
  }

  getPlayerHistory(season, mode, uuid, limit = 15) {
    const rows = this.stmtPlayerHistory.all(uuid, season, mode, Math.max(1, Math.floor(limit)));
    return rows.map((row) => ({
      matchId: row.match_id,
      season: row.season,
      mode: row.mode,
      playerCount: row.player_count,
      seedChanged: Boolean(row.seed_changed),
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      winnerUuid: row.winner_uuid,
      winnerName: row.winner_name,
      placement: row.placement,
      outcome: row.outcome,
      finalTimeMs: row.final_time_ms,
      forfeited: Boolean(row.forfeited),
      eloBefore: row.elo_before,
      eloAfter: row.elo_after,
      eloDelta: row.elo_delta,
      kFactor: row.k_factor,
    }));
  }

  getMatch(matchId) {
    const match = this.stmtGetMatch.get(matchId);
    if (!match) return null;
    const players = this.stmtGetMatchPlayers.all(matchId).map((p) => ({
      uuid: p.uuid,
      name: p.name,
      placement: p.placement,
      outcome: p.outcome,
      finalTimeMs: p.final_time_ms,
      forfeited: Boolean(p.forfeited),
      eloBefore: p.elo_before,
      eloAfter: p.elo_after,
      eloDelta: p.elo_delta,
      kFactor: p.k_factor,
    }));
    return {
      matchId: match.match_id,
      season: match.season,
      mode: match.mode,
      playerCount: match.player_count,
      seedChanged: Boolean(match.seed_changed),
      startedAt: match.started_at,
      finishedAt: match.finished_at,
      winnerUuid: match.winner_uuid,
      winnerName: match.winner_name,
      players,
    };
  }

  getStats() {
    const matches = this.stmtTotalMatches.get();
    const players = this.stmtTotalRatings.get();
    return {
      rankedPlayers: players ? Number(players.cnt) : 0,
      rankedMatches: matches ? Number(matches.cnt) : 0,
      cachedRatings: this.ratingCache.size,
      cachedLeaderboards: this.leaderboardCache.size,
    };
  }

  close() {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }
}
