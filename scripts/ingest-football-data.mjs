// Ingests all 9 tracked competitions from football-data.org's free tier (v4
// API, 10 req/min) into
// src/data/leagues/{code}/{teams,matches,standings,players}.json, plus a
// src/data/competitions.json manifest (static metadata + each competition's
// current season/matchday from the API).
//
// Consumes the /standings response as-is (already points/GD/goals sorted by
// the API) rather than reimplementing tiebreaker logic.
//
// Free tier is 10 req/min: 9 competitions x 3 calls (standings, matches,
// teams-with-squads) = 27 calls, so each call is paced ~6.5s apart (a full
// pass takes ~3 minutes). A single competition's failure (e.g. season not
// yet loaded) is logged and skipped — it doesn't abort the rest of the run
// or touch that competition's last-good JSON on disk.
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { COMPETITIONS } from "./competitions.mjs";
import {
  PACE_MS,
  fetchFdJson,
  findReissuedIds,
  hasBothTeams,
  keepDepartedPlayers,
  moveReissuedStats,
  sleep,
  toMatch,
  toMatchStatus,
  toPlayers,
  toStanding,
  toTeam,
} from "./football-data-shared.mjs";
import { rollupSeasonStats } from "./player-stats.mjs";

async function readJson(path, fallback = []) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return fallback;
  }
}

const DATA_DIR = fileURLToPath(new URL("../src/data/", import.meta.url));

const apiKey = process.env.FOOTBALL_DATA_API_KEY;
if (!apiKey) {
  console.error("Missing FOOTBALL_DATA_API_KEY environment variable.");
  process.exit(1);
}

// At a rollover, sets the finished season's files aside before this run
// replaces them. Until the new season has a result, the site shows these for
// players and stats and seeds predictions from the table (loadLeagueData).
async function keepLastSeason(dir, matches) {
  if (!matches.some((m) => m.status === "finished")) return;
  for (const name of ["standings", "players", "player-stats"]) {
    const data = await readJson(`${dir}${name}.json`);
    if (data.length > 0) await writeFile(`${dir}fallback-${name}.json`, JSON.stringify(data, null, 2) + "\n");
  }
  await writeFile(`${dir}fallback-meta.json`, JSON.stringify({ season: matches[0].season }, null, 2) + "\n");
}

async function ingestCompetition(meta) {
  const { code } = meta;
  console.log(`[${code}] fetching standings...`);
  const standingsRes = await fetchFdJson(`/competitions/${code}/standings`, apiKey);
  await sleep(PACE_MS);

  console.log(`[${code}] fetching matches...`);
  const matchesRes = await fetchFdJson(`/competitions/${code}/matches`, apiKey);
  await sleep(PACE_MS);

  console.log(`[${code}] fetching squads...`);
  const teamsRes = await fetchFdJson(`/competitions/${code}/teams`, apiKey);
  await sleep(PACE_MS);

  const season = String(standingsRes.season.startDate.slice(0, 4));

  // In the close-season window, football-data.org has been observed to serve
  // the *new* season's metadata (correct startDate/currentMatchday) paired
  // with the *previous* season's standings table (full playedGames/points) —
  // stale data mislabeled under the new season, not a "one game played"
  // rounding artifact. Detect it by cross-checking against the matches feed
  // (always correctly scoped to the current season): if nothing's finished
  // yet but the table shows games played, the table doesn't belong to this
  // season — discard it rather than show a fabricated-looking "current"
  // table that's actually last year's final standings.
  const drawnMatches = matchesRes.matches.filter(hasBothTeams);
  const finishedCount = matchesRes.matches.filter((m) => toMatchStatus(m.status) === "finished").length;
  let table = standingsRes.standings.find((s) => s.type === "TOTAL") ?? standingsRes.standings[0];
  if (table && finishedCount === 0 && table.table.some((row) => row.playedGames > 0)) {
    console.warn(`[${code}] standings look stale (0 finished matches, but table shows games played) — dropping.`);
    table = undefined;
  }
  const standings = table ? table.table.map((entry) => toStanding(entry, code)) : [];

  const teamMap = new Map();
  for (const entry of table?.table ?? []) {
    teamMap.set(String(entry.team.id), toTeam(entry.team, code));
  }
  // Standings can be empty (pre-season, or just discarded as stale above);
  // matches always carry both teams, so backfill the team list from there
  // too (keeps Teams/TeamDetail working even before a ball's been kicked).
  for (const match of drawnMatches) {
    for (const side of [match.homeTeam, match.awayTeam]) {
      if (!teamMap.has(String(side.id))) {
        teamMap.set(String(side.id), toTeam(side, code));
      }
    }
  }
  const teams = [...teamMap.values()];

  const matches = drawnMatches.map((match) => toMatch(match, code, season));

  // Carry forward what ingest-espn-matches.mjs added — `stats`, `venue`,
  // `broadcasts` — across this rebuild. This script is the source of truth for
  // teams/standings/matches/players but for none of those, and a fresh
  // football-data.org pull would otherwise wipe them, leaving the page
  // depending on that step succeeding on every single run.
  const outDir = `${DATA_DIR}leagues/${code}/`;
  const existingMatches = await readJson(`${outDir}matches.json`);
  if (existingMatches[0]?.season !== season) await keepLastSeason(outDir, existingMatches);
  const existingById = new Map(existingMatches.map((m) => [m.id, m]));
  for (const match of matches) {
    const existing = existingById.get(match.id);
    for (const key of ["stats", "venue", "broadcasts"]) {
      if (existing?.[key]) match[key] = existing[key];
    }
  }

  const squads = toPlayers(teamsRes, code);
  const existingPlayers = await readJson(`${outDir}players.json`);
  // This season's matches only. After a rollover the file still holds last
  // season's until ingest-espn-matches.mjs next prunes it, and the rollup below
  // would otherwise add those up under the new season's label.
  const matchIds = new Set(matches.map((m) => m.id));
  let playerMatchStats = Object.fromEntries(
    Object.entries(await readJson(`${outDir}player-match-stats.json`, {})).filter(([id]) => matchIds.has(id)),
  );
  const reissued = findReissuedIds(squads, existingPlayers, playerMatchStats);
  if (reissued.size > 0) {
    // Our ids in ingest-espn-matches.mjs's record of who's who.
    const espnIds = await readJson(`${outDir}espn-ids.json`, null);
    if (espnIds) {
      for (const [espnId, id] of Object.entries(espnIds.players)) {
        if (reissued.has(id)) espnIds.players[espnId] = reissued.get(id);
      }
      await writeFile(`${outDir}espn-ids.json`, JSON.stringify(espnIds, null, 2) + "\n");
    }
  }
  const usesRetiredId = Object.values(playerMatchStats).some((byPlayer) =>
    Object.keys(byPlayer).some((id) => reissued.has(id)),
  );
  if (usesRetiredId) {
    // Season totals are rebuilt here too rather than left for
    // ingest-espn-matches.mjs, which doesn't get that far when ESPN is down.
    playerMatchStats = moveReissuedStats(playerMatchStats, reissued);
    await writeFile(`${outDir}player-match-stats.json`, JSON.stringify(playerMatchStats, null, 2) + "\n");
    await writeFile(
      `${outDir}player-stats.json`,
      JSON.stringify(rollupSeasonStats(playerMatchStats, season), null, 2) + "\n",
    );
  }
  const players = keepDepartedPlayers(squads, existingPlayers, playerMatchStats, matches);

  await writeFile(`${outDir}teams.json`, JSON.stringify(teams, null, 2) + "\n");
  await writeFile(`${outDir}standings.json`, JSON.stringify(standings, null, 2) + "\n");
  await writeFile(`${outDir}matches.json`, JSON.stringify(matches, null, 2) + "\n");
  await writeFile(`${outDir}players.json`, JSON.stringify(players, null, 2) + "\n");

  console.log(
    `[${code}] wrote ${teams.length} teams, ${standings.length} standings rows, ${matches.length} matches, ${players.length} players.`,
  );

  return {
    id: meta.code,
    name: meta.name,
    country: meta.country,
    tier: meta.tier,
    season,
    currentMatchday: standingsRes.season.currentMatchday ?? null,
    hasFinishedMatches: matches.some((m) => m.status === "finished"),
    // Same public crest CDN already used for team crests (toTeam() in
    // football-data-shared.mjs) — competition emblems live at this exact
    // URL pattern for 8 of the 9 tracked competitions (confirmed via direct
    // HEAD checks; Eredivisie/DED 404s, no emblem hosted there). Not
    // special-cased here: the UI falls back to a monogram badge on a 404
    // rather than this script hardcoding which competitions have one, so it
    // self-heals if football-data.org ever adds DED's crest.
    logo: `https://crests.football-data.org/${code}.png`,
  };
}

async function main() {
  // On a per-competition failure, reuse its PRIOR manifest entry (season,
  // matchday, hasFinishedMatches) rather than writing a degraded stub — the
  // per-competition JSON on disk is untouched by the failure, so competitions.json
  // shouldn't regress to say otherwise (that was flipping hasFinishedMatches to
  // false and spuriously switching Players/Stats to fallback data on a transient
  // API error). Only a competition with no prior entry (first-ever run) falls
  // back to the degraded stub, since there's nothing better to report.
  const priorManifest = await readJson(`${DATA_DIR}competitions.json`);
  const priorByCode = new Map(priorManifest.map((c) => [c.id, c]));

  const manifest = [];
  let failures = 0;
  for (const meta of COMPETITIONS) {
    try {
      manifest.push(await ingestCompetition(meta));
    } catch (err) {
      console.error(`[${meta.code}] ingest failed (non-fatal, leaving prior data in place):`, err.message);
      failures += 1;
      const prior = priorByCode.get(meta.code);
      manifest.push({
        id: meta.code,
        name: meta.name,
        country: meta.country,
        tier: meta.tier,
        season: prior?.season ?? null,
        currentMatchday: prior?.currentMatchday ?? null,
        hasFinishedMatches: prior?.hasFinishedMatches ?? false,
        logo: prior?.logo ?? `https://crests.football-data.org/${meta.code}.png`,
      });
    }
  }

  await writeFile(`${DATA_DIR}competitions.json`, JSON.stringify(manifest, null, 2) + "\n");
  console.log(`Wrote competitions.json (${manifest.length} competitions).`);

  // One competition failing is survivable; all of them failing means the key
  // or the API is gone, and nothing was ingested worth a green run.
  if (failures === COMPETITIONS.length) {
    console.error("Every competition failed.");
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
