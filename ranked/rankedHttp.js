/**
 * HTTP route handler for ranked endpoints:
 *   GET /api/leaderboard?mode=time_trial&limit=50&offset=0&season=...
 *   GET /api/ranked/player/<uuid-or-name>?mode=time_trial&history=15&season=...
 *   GET /api/ranked/matches/<matchId>
 *   GET /api/ranked/config
 */

function sendJson(res, status, body, cacheControl = "no-store") {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": cacheControl,
    "access-control-allow-origin": "*",
  });
  res.end(JSON.stringify(body));
}

export function createRankedHttpHandler(rankedService, { allowHttpRequest, getClientIp }) {
  return function handleRankedHttp(req, res, parsedUrl) {
    if (req.method !== "GET") return false;
    const pathname = parsedUrl.pathname;

    if (pathname === "/api/leaderboard") {
      if (!allowHttpRequest(getClientIp(req), "leaderboard", 60)) {
        sendJson(res, 429, { error: "rate_limited" });
        return true;
      }
      const cfg = rankedService.getConfig();
      const mode = (parsedUrl.searchParams.get("mode") || cfg.rankedModes[0] || "time_trial").trim();
      const season = (parsedUrl.searchParams.get("season") || cfg.season).trim();
      const rawLimit = Number(parsedUrl.searchParams.get("limit"));
      const rawOffset = Number(parsedUrl.searchParams.get("offset"));
      const limit = Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(cfg.leaderboard.maxPageLimit, Math.floor(rawLimit))
        : cfg.leaderboard.defaultPageLimit;
      const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;

      const board = rankedService.getLeaderboard({ season, mode, limit, offset });
      sendJson(res, 200, board, "public, max-age=5");
      return true;
    }

    if (pathname === "/api/ranked/config") {
      if (!allowHttpRequest(getClientIp(req), "ranked_cfg", 60)) {
        sendJson(res, 429, { error: "rate_limited" });
        return true;
      }
      const cfg = rankedService.getConfig();
      sendJson(res, 200, {
        season: cfg.season,
        rankedModes: cfg.rankedModes,
        startingElo: cfg.startingElo,
        eloFloor: cfg.eloFloor,
        lobbyScaleMode: cfg.lobbyScaleMode,
        provisionalGames: cfg.kFactors.provisionalGames,
      }, "public, max-age=30");
      return true;
    }

    if (pathname.startsWith("/api/ranked/player/")) {
      if (!allowHttpRequest(getClientIp(req), "ranked_player", 60)) {
        sendJson(res, 429, { error: "rate_limited" });
        return true;
      }
      const id = decodeURIComponent(pathname.slice("/api/ranked/player/".length)).trim();
      if (!id) {
        sendJson(res, 400, { error: "missing_identifier" });
        return true;
      }
      const cfg = rankedService.getConfig();
      const mode = (parsedUrl.searchParams.get("mode") || cfg.rankedModes[0] || "time_trial").trim();
      const season = (parsedUrl.searchParams.get("season") || cfg.season).trim();
      const rawHist = Number(parsedUrl.searchParams.get("history"));
      const historyLimit = Number.isFinite(rawHist) && rawHist >= 0
        ? Math.min(cfg.history.maxLimit, Math.floor(rawHist))
        : cfg.history.defaultLimit;

      const data = rankedService.getPlayerProfileByIdentifier(id, { season, mode, historyLimit });
      if (!data) {
        sendJson(res, 404, { error: "ranked_player_not_found" });
        return true;
      }
      sendJson(res, 200, data, "public, max-age=5");
      return true;
    }

    if (pathname.startsWith("/api/ranked/matches/")) {
      if (!allowHttpRequest(getClientIp(req), "ranked_match", 60)) {
        sendJson(res, 429, { error: "rate_limited" });
        return true;
      }
      const matchId = decodeURIComponent(pathname.slice("/api/ranked/matches/".length)).trim();
      if (!matchId) {
        sendJson(res, 400, { error: "missing_match_id" });
        return true;
      }
      const match = rankedService.getMatch(matchId);
      if (!match) {
        sendJson(res, 404, { error: "ranked_match_not_found" });
        return true;
      }
      sendJson(res, 200, match, "public, max-age=60");
      return true;
    }

    return false;
  };
}
