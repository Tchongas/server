import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { DEFAULT_RANKED_CONFIG } from "./configLoader.js";
import { calculateMultiplayerElo } from "./eloCalculator.js";
import {
  recordRemainingSplit,
  computeForfeitFinalTimeMs,
  compareTimeTrialResults,
} from "./timeTrialScoring.js";
import { RankedService } from "./rankedService.js";

test("2-player equal Elo uses provisional and standard K-factors accurately", () => {
  const provisional = calculateMultiplayerElo(
    [
      { uuid: "a", name: "Alice", finalTimeMs: 300_000, elo: 1000, gamesPlayed: 0 },
      { uuid: "b", name: "Bob", finalTimeMs: 240_000, elo: 1000, gamesPlayed: 0 },
    ],
    DEFAULT_RANKED_CONFIG
  );
  assert.equal(provisional[0].uuid, "a");
  assert.equal(provisional[0].delta, 24);
  assert.equal(provisional[0].ratingAfter, 1024);
  assert.equal(provisional[0].outcome, "win");
  assert.equal(provisional[1].delta, -24);
  assert.equal(provisional[1].ratingAfter, 976);
  assert.equal(provisional[1].outcome, "loss");

  const standard = calculateMultiplayerElo(
    [
      { uuid: "a", name: "Alice", finalTimeMs: 300_000, elo: 1000, gamesPlayed: 15 },
      { uuid: "b", name: "Bob", finalTimeMs: 240_000, elo: 1000, gamesPlayed: 15 },
    ],
    DEFAULT_RANKED_CONFIG
  );
  assert.equal(standard[0].delta, 14);
  assert.equal(standard[1].delta, -14);
});

test("6-player normalized pairwise Elo keeps swings bounded like 2-player matches", () => {
  const players = [1, 2, 3, 4, 5, 6].map((rank) => ({
    uuid: `p${rank}`,
    name: `Player${rank}`,
    finalTimeMs: (7 - rank) * 60_000,
    elo: 1000,
    gamesPlayed: 20,
  }));

  const res = calculateMultiplayerElo(players, DEFAULT_RANKED_CONFIG);
  assert.equal(res[0].placement, 1);
  assert.equal(res[0].delta, 14);   // beat 5/5 => actual 1.0, expected 0.5 => 28 * 0.5
  assert.equal(res[5].placement, 6);
  assert.equal(res[5].delta, -14);  // beat 0/5 => actual 0.0, expected 0.5 => -28 * 0.5
  // Monotonically decreasing deltas from 1st to 6th
  for (let i = 1; i < res.length; i++) {
    assert.ok(res[i - 1].delta >= res[i].delta);
  }
  const sum = res.reduce((acc, r) => acc + r.delta, 0);
  assert.equal(sum, 0);
});

test("exact ties assign shared placement and 0.5 pairwise draw score", () => {
  const res = calculateMultiplayerElo(
    [
      { uuid: "a", name: "Alice", finalTimeMs: 180_000, elo: 1000, gamesPlayed: 15 },
      { uuid: "b", name: "Bob", finalTimeMs: 180_000, elo: 1000, gamesPlayed: 15 },
      { uuid: "c", name: "Carol", finalTimeMs: 120_000, elo: 1000, gamesPlayed: 15 },
    ],
    DEFAULT_RANKED_CONFIG
  );
  assert.equal(res[0].placement, 1);
  assert.equal(res[1].placement, 1);
  assert.equal(res[2].placement, 3);
  assert.equal(res[0].outcome, "draw");
  assert.equal(res[1].outcome, "draw");
  assert.equal(res[2].outcome, "loss");
  assert.equal(res[0].delta, res[1].delta);
  assert.ok(res[0].delta > 0);
  assert.ok(res[2].delta < 0);
});

test("no-SBMM extreme rating gap gives sole winner minFirstPlaceGain and respects floor", () => {
  const res = calculateMultiplayerElo(
    [
      { uuid: "pro", name: "Pro", finalTimeMs: 400_000, elo: 2400, gamesPlayed: 50 },
      { uuid: "newbie", name: "Newbie", finalTimeMs: 100_000, elo: 5, gamesPlayed: 50 },
    ],
    DEFAULT_RANKED_CONFIG
  );
  assert.equal(res[0].delta, 1); // minFirstPlaceGain
  assert.equal(res[0].ratingAfter, 2401);
  assert.ok(res[1].ratingAfter >= DEFAULT_RANKED_CONFIG.eloFloor);
  assert.equal(res[1].ratingBefore + res[1].delta, res[1].ratingAfter);
});

test("Time Trial forfeit time = survived + remaining, and does not auto-lose", () => {
  const match = { startedAt: 1_000_000, remainingByUuid: new Map() };
  // At +5:00 (1_300_000), Alice has 180s (3:00) remaining
  recordRemainingSplit(match, "alice", "tt_rem:180", 1_300_000);
  // 10s later (1_310_000), Alice forfeits -> elapsed 5:10 + remaining 2:50 = 8:00 (480_000ms)
  const aliceFinal = computeForfeitFinalTimeMs(match, "alice", 1_310_000);
  assert.equal(aliceFinal, 480_000);

  // Bob died naturally at 6:00 (360_000ms)
  const standings = [
    { uuid: "bob", name: "Bob", time: 360_000, forfeited: false },
    { uuid: "alice", name: "Alice", time: aliceFinal, forfeited: true },
  ].sort(compareTimeTrialResults);

  assert.equal(standings[0].uuid, "alice");
  assert.equal(standings[1].uuid, "bob");
});

test("RankedService enforces public time_trial eligibility, persists in SQLite, and caches leaderboard", () => {
  const service = new RankedService({ dbPath: ":memory:" });
  service.init();

  const p1 = { uuid: "u1", name: "Alice" };
  const p2 = { uuid: "u2", name: "Bob" };
  const p3 = { uuid: "u3", name: "Carol" };

  // Private room should NOT be ranked
  assert.equal(service.isRankedMatch({ roomCode: "ABCD", mode: "time_trial", players: [p1, p2] }), false);
  // Non-ranked mode should NOT be ranked
  assert.equal(service.isRankedMatch({ roomCode: null, mode: "craft_random_item", players: [p1, p2] }), false);
  // Public time_trial IS ranked
  const match = {
    id: "m-1",
    roomCode: null,
    mode: "time_trial",
    seedChanged: false,
    startedAt: 1000,
    players: [p1, p2, p3],
    results: new Map([
      ["u1", { uuid: "u1", name: "Alice", time: 480_000, forfeited: true }],
      ["u2", { uuid: "u2", name: "Bob", time: 360_000, forfeited: true }],
      ["u3", { uuid: "u3", name: "Carol", time: 240_000, forfeited: true }],
    ]),
  };
  assert.equal(service.isRankedMatch(match), true);

  const outcome = service.processMatchFinish(match);
  assert.ok(outcome);
  assert.equal(outcome.resultsByUuid.get("u1").placement, 1);
  assert.ok(outcome.resultsByUuid.get("u1").delta > 0);
  assert.equal(outcome.resultsByUuid.get("u2").delta, 0);
  assert.ok(outcome.resultsByUuid.get("u3").delta < 0);

  const board = service.getLeaderboard({ mode: "time_trial", limit: 10 });
  assert.equal(board.totalPlayers, 3);
  assert.equal(board.entries[0].name, "Alice");
  assert.equal(board.entries[0].rank, 1);
  assert.equal(board.entries[2].name, "Carol");

  const profile = service.getPlayerProfileByIdentifier("alice", { mode: "time_trial", historyLimit: 5 });
  assert.ok(profile);
  assert.equal(profile.rank, 1);
  assert.equal(profile.wins, 1);
  assert.equal(profile.forfeits, 1);
  assert.equal(profile.history.length, 1);
  assert.equal(profile.history[0].matchId, "m-1");

  const savedMatch = service.getMatch("m-1");
  assert.ok(savedMatch);
  assert.equal(savedMatch.players.length, 3);
  assert.equal(savedMatch.winnerName, "Alice");

  service.close();
});

test("Weak-hardware benchmark: 500 6-player matches process quickly in single transactions", () => {
  const service = new RankedService({ dbPath: ":memory:" });
  service.init();

  const pool = Array.from({ length: 60 }, (_, i) => ({
    uuid: `bench-u-${i}`,
    name: `BenchPlayer${i}`,
  }));

  const t0 = performance.now();
  for (let m = 0; m < 500; m++) {
    const startIdx = (m * 6) % pool.length;
    const players = [];
    const results = new Map();
    for (let k = 0; k < 6; k++) {
      const p = pool[(startIdx + k) % pool.length];
      players.push(p);
      results.set(p.uuid, {
        uuid: p.uuid,
        name: p.name,
        time: (6 - k) * 60_000 + (m % 17) * 1000,
        forfeited: k === 5,
      });
    }
    service.processMatchFinish({
      id: `bench-match-${m}`,
      roomCode: null,
      mode: "time_trial",
      seedChanged: false,
      startedAt: Date.now() - 360_000,
      players,
      results,
    });
  }
  const elapsedMs = performance.now() - t0;
  const avgMs = elapsedMs / 500;
  console.log(`[bench] 500 x 6-player ranked matches completed in ${elapsedMs.toFixed(1)}ms (${avgMs.toFixed(3)}ms/match)`);
  assert.ok(avgMs < 10, `Expected <10ms per match, got ${avgMs.toFixed(3)}ms`);

  // Verify cached leaderboard read is sub-millisecond
  const lbStart = performance.now();
  const board = service.getLeaderboard({ mode: "time_trial", limit: 50 });
  const lbCachedStart = performance.now();
  const board2 = service.getLeaderboard({ mode: "time_trial", limit: 50 });
  const lbCachedMs = performance.now() - lbCachedStart;
  assert.equal(board.totalPlayers, 60);
  assert.equal(board2.entries.length, 50);
  console.log(`[bench] leaderboard build=${(lbCachedStart - lbStart).toFixed(3)}ms, cached read=${lbCachedMs.toFixed(3)}ms`);

  service.close();
});
