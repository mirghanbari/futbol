// Everything about a match that football-data.org doesn't have, from ESPN:
// venue and broadcasts for the whole season, plus team stats, the goal/card
// timeline and player stats for finished matches. Runs after
// ingest-football-data.mjs and patches what it wrote.
//
// Replaced FotMob, which put its API behind a bot check in December 2026. ESPN
// has no xG, ratings or defensive player stats; for matches FotMob did cover,
// those are kept alongside ESPN's numbers (see mergeMatchStats).
//
// Writes, per competition:
//   matches.json             venue, broadcasts, stats
//   events.json              { matchId: MatchEvent[] } — separate because only
//                            the match page needs it
//   player-match-stats.json  { matchId: { playerId: PlayerMatchStats } }
//   player-stats.json        season totals, summed from the file above
//   espn-ids.json            who's who: { players: { ESPN id: our id },
//                            unmatched: { ESPN id: [matchId] } }
//
// Incremental: a match with an events.json entry (even an empty one) is done,
// with two exceptions that are read again every run: the last week's, which
// picks up ESPN's corrections and players who appeared before
// football-data.org had added them to a squad, and any where a side has almost
// nobody on file because its squad list is missing. When a player is first
// identified, or turns out to be someone else, their earlier matches are read
// again too. Delete an entry to fetch any other match again.
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { COMPETITIONS } from "./competitions.mjs";
import { extractEvents, extractPlayers, extractTeamStats } from "./espn-match.mjs";
import {
  ESPN_SLUGS,
  extractBroadcasts,
  extractVenue,
  fetchBirthDates,
  fetchEspnRange,
  fetchSummary,
  findEspnEvent,
  ourTeamIds,
} from "./espn-shared.mjs";
import { mergeMatchStats, rollupSeasonStats, squadsByTeam } from "./player-stats.mjs";

const DATA_DIR = fileURLToPath(new URL("../src/data/", import.meta.url));
const CONCURRENCY = 2; // per competition
const REREAD_MS = 7 * 86400000;
const MIN_PLAYERS = 7; // a side with fewer on file than can legally play is incomplete

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return fallback;
  }
}

const writeJson = (path, data) => writeFile(path, JSON.stringify(data, null, 2) + "\n");

// Padded by 2 days on each side: football-data.org and ESPN sometimes
// disagree by a day on a fixture's placeholder date, which used to drop
// matches sitting right on the season's first or last day.
function dateRange(matches) {
  const days = matches.map((m) => new Date(m.utcDate).getTime());
  const key = (time) => new Date(time).toISOString().slice(0, 10).replace(/-/g, "");
  return [key(Math.min(...days) - 2 * 86400000), key(Math.max(...days) + 2 * 86400000)];
}

// Whether a timeline accounts for exactly the goals in the score.
function addsUp(timeline, { homeTeamId, awayTeamId, homeTeam, awayTeam }) {
  const goals = (teamId) => timeline.filter((e) => e.type === "goal" && e.teamId === teamId).length;
  return Boolean(timeline) && goals(homeTeamId) === homeTeam.goals && goals(awayTeamId) === awayTeam.goals;
}

async function enrichCompetition(code) {
  const dir = `${DATA_DIR}leagues/${code}/`;
  const matches = await readJson(`${dir}matches.json`, []);
  if (matches.length === 0) return;
  const teams = await readJson(`${dir}teams.json`, []);
  const nameOf = new Map(teams.map((t) => [t.id, t.name]));
  const espnEvents = await fetchEspnRange(ESPN_SLUGS[code], ...dateRange(matches));

  // Only this season's matches, so a rollover starts both files afresh.
  const ids = new Set(matches.map((m) => m.id));
  const thisSeason = (byMatch) => Object.fromEntries(Object.entries(byMatch).filter(([id]) => ids.has(id)));
  const events = thisSeason(await readJson(`${dir}events.json`, {}));
  const playerMatchStats = thisSeason(await readJson(`${dir}player-match-stats.json`, {}));
  const roster = await readJson(`${dir}players.json`, []);
  const squads = squadsByTeam(roster);
  const known = await readJson(`${dir}espn-ids.json`, { players: {}, unmatched: {} });
  const links = new Map(Object.entries(known.players));
  const linksBefore = new Map(links);

  const isComplete = (match) =>
    [match.homeTeamId, match.awayTeamId].every((teamId) => {
      const played = (squads.get(teamId) ?? []).filter((p) => playerMatchStats[match.id]?.[p.id]);
      return played.length >= MIN_PLAYERS;
    });

  let joined = 0;
  const toFetch = [];
  const finished = new Map(); // matchId -> { match, event }
  for (const match of matches) {
    const home = nameOf.get(match.homeTeamId);
    const away = nameOf.get(match.awayTeamId);
    const event = home && away && findEspnEvent(espnEvents, home, away, match.utcDate.slice(0, 10));
    if (!event) continue;
    joined++;

    // Set or removed, never just set: ingest-football-data.mjs carries both
    // keys across rebuilds, so a withdrawn channel would otherwise stay on the
    // match all season. Only for a match ESPN actually returned — a failed
    // fetch or join leaves the last-known values alone.
    delete match.venue;
    delete match.broadcasts;
    const venue = extractVenue(event);
    if (venue) match.venue = venue;
    const broadcasts = extractBroadcasts(event);
    if (broadcasts.length > 0) match.broadcasts = broadcasts;

    if (match.status !== "finished") continue;
    finished.set(match.id, { match, event });
    // The score has been corrected since, perhaps long after the match.
    if (!addsUp(events[match.id], match)) delete events[match.id];
    const recent = Date.now() - Date.parse(match.utcDate) < REREAD_MS;
    if (recent || !match.stats || !events[match.id] || !isComplete(match)) toFetch.push({ match, event });
  }

  // One request per club however many of its matches are being read.
  const birthDates = new Map();
  const birthDatesOf = (teamId) => {
    if (!birthDates.has(teamId)) {
      // They only help with matching names, so a club can go without: anyone
      // missed is recorded as unmatched, and read again once known.
      const request = fetchBirthDates(ESPN_SLUGS[code], teamId).catch((err) => {
        console.warn(`[${code}] no birth dates: ${err.message}`);
        return [];
      });
      birthDates.set(teamId, request);
    }
    return birthDates.get(teamId);
  };

  const results = [];
  let total = 0;
  const worker = async (jobs) => {
    for (let job = jobs.pop(); job; job = jobs.pop()) {
      const { match, event } = job;
      try {
        const summary = await fetchSummary(ESPN_SLUGS[code], event.id);
        const stats = extractTeamStats(summary);
        const sides = ourTeamIds(event, match);
        // FotMob's set is fuller (xG, duels, box touches), so it stays.
        if (stats && match.stats?.home.xg === undefined) match.stats = stats;
        // A timeline that doesn't add up to the score is incomplete. Without an
        // entry the match is read again next run.
        const timeline = extractEvents(summary, sides);
        if (addsUp(timeline, match)) events[match.id] = timeline;

        // No line-ups yet: isComplete brings the match back next run.
        const players = extractPlayers(summary, sides);
        if (players.length === 0) continue;
        const born = new Map((await Promise.all([...sides.keys()].map(birthDatesOf))).flat());
        for (const player of players) player.dateOfBirth = born.get(player.espnId);
        results.push({ match, players });
      } catch (err) {
        console.warn(`[${code}] match ${match.id} failed, will retry next run: ${err.message}`);
      }
    }
  };
  const read = async (jobs) => {
    total += jobs.length;
    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker(jobs)));
    // In date order, so runs are repeatable.
    results.sort((a, b) => a.match.utcDate.localeCompare(b.match.utcDate) || a.match.id.localeCompare(b.match.id));
  };
  const merge = ({ match, players }, onUnmatched) =>
    mergeMatchStats(players, playerMatchStats[match.id] ?? {}, roster, links, onUnmatched, linksBefore);

  // A first pass just to identify people: some are only recognisable in some
  // matches (say, those since a transfer).
  await read(toFetch);
  for (const result of results) merge(result);

  // Older matches that credited someone under the wrong id, or not at all
  // (including anyone linked by hand since).
  const wasRead = new Set(results.map(({ match }) => match.id));
  const outdated = new Map(); // ESPN player id -> [matchId]
  for (const [espnId, id] of links) {
    const before = linksBefore.get(espnId);
    const moved = before !== undefined && before !== id;
    const credited = Object.keys(playerMatchStats).filter((m) => moved && playerMatchStats[m][before]);
    const older = [...(known.unmatched[espnId] ?? []), ...credited].filter((m) => !wasRead.has(m));
    if (older.length > 0) outdated.set(espnId, older);
  }
  await read([...new Set([...outdated.values()].flat())].filter((id) => finished.has(id)).map((id) => finished.get(id)));

  // Then for real, with everyone's link known.
  const nowRead = new Set(results.map(({ match }) => match.id));
  const unmatched = {};
  for (const [espnId, matchIds] of Object.entries(known.unmatched)) {
    const rest = matchIds.filter((id) => ids.has(id) && !nowRead.has(id));
    if (rest.length > 0) unmatched[espnId] = rest;
  }
  const unmatchedNames = new Set();
  const merged = results.map((result) => [
    result.match.id,
    merge(result, ({ espnId, name }) => {
      unmatchedNames.add(name);
      (unmatched[espnId] ??= []).push(result.match.id);
    }),
  ]);
  Object.assign(playerMatchStats, Object.fromEntries(merged));
  // If an older match couldn't be read, or ESPN's schedule left it out, forget
  // the change so the next run notices it again.
  for (const [espnId, matchIds] of outdated) {
    if (matchIds.every((id) => nowRead.has(id))) continue;
    if (linksBefore.has(espnId)) links.set(espnId, linksBefore.get(espnId));
    else links.delete(espnId);
  }
  const onFile = new Set(roster.map((p) => p.id));
  const whosWho = { players: Object.fromEntries([...links].filter(([, id]) => onFile.has(id))), unmatched };

  await writeJson(`${dir}matches.json`, matches);
  await writeJson(`${dir}events.json`, events);
  await writeJson(`${dir}espn-ids.json`, whosWho);
  await writeJson(`${dir}player-match-stats.json`, playerMatchStats);
  await writeJson(`${dir}player-stats.json`, rollupSeasonStats(playerMatchStats, matches[0].season));
  console.log(
    `[${code}] ${joined}/${matches.length} matched, ${results.length}/${total} results read` +
      (unmatchedNames.size > 0
        ? `, ${unmatchedNames.size} players not in our squads: ${[...unmatchedNames].join(", ")}`
        : ""),
  );
}

// Independent per competition, and a failed one keeps its last-good files.
const results = await Promise.allSettled(COMPETITIONS.map(({ code }) => enrichCompetition(code)));
results.forEach((result, i) => {
  if (result.status === "rejected") {
    console.warn(`::warning::[${COMPETITIONS[i].code}] ESPN ingest failed: ${result.reason.message}`);
  }
});
