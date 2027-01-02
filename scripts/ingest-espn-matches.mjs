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
//   espn-ids.json            { ESPN player id: our player id }, once matched
//
// Incremental: a match with an events.json entry (even an empty one) is done,
// with two exceptions that are read again every run: the last week's, which
// picks up ESPN's corrections and players who appeared before
// football-data.org had added them to a squad, and any where a side has almost
// nobody on file because its squad list is missing. Delete an entry to fetch
// any other match again.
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
  const links = new Map(Object.entries(await readJson(`${dir}espn-ids.json`, {})));

  const isComplete = (match) =>
    [match.homeTeamId, match.awayTeamId].every((teamId) => {
      const played = (squads.get(teamId) ?? []).filter((p) => playerMatchStats[match.id]?.[p.id]);
      return played.length >= MIN_PLAYERS;
    });

  let joined = 0;
  const toFetch = [];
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

    const recent = Date.now() - Date.parse(match.utcDate) < REREAD_MS;
    if (match.status === "finished" && (recent || !events[match.id] || !isComplete(match))) toFetch.push({ match, event });
  }

  // One request per club however many of its matches are being read.
  const birthDates = new Map();
  const birthDatesOf = (teamId) => {
    if (!birthDates.has(teamId)) birthDates.set(teamId, fetchBirthDates(ESPN_SLUGS[code], teamId));
    return birthDates.get(teamId);
  };

  const results = [];
  const total = toFetch.length;
  const worker = async () => {
    for (let job = toFetch.pop(); job; job = toFetch.pop()) {
      const { match, event } = job;
      try {
        const summary = await fetchSummary(ESPN_SLUGS[code], event.id);
        const stats = extractTeamStats(summary);
        const sides = ourTeamIds(event, match);
        const players = extractPlayers(summary, sides);
        // Not filled in yet — leave it for the next run rather than marking
        // an empty match as done.
        if (!stats || players.length === 0) continue;
        // Birth dates only help with matching, so a match can go without. One
        // already on file waits instead: re-reading it blind could lose players.
        try {
          const born = new Map((await Promise.all([...sides.keys()].map(birthDatesOf))).flat());
          for (const player of players) player.dateOfBirth = born.get(player.espnId);
        } catch (err) {
          console.warn(`[${code}] match ${match.id}: no birth dates: ${err.message}`);
          if (events[match.id]) continue;
        }

        // FotMob's set is fuller (xG, duels, box touches), so it stays.
        if (match.stats?.home.xg === undefined) match.stats = stats;
        // A timeline that doesn't add up to the score is incomplete. Without an
        // entry the match is read again next run.
        const timeline = extractEvents(summary, sides);
        const goals = timeline.filter((event) => event.type === "goal").length;
        if (goals === match.homeTeam.goals + match.awayTeam.goals) events[match.id] = timeline;
        results.push({ match, players });
      } catch (err) {
        console.warn(`[${code}] match ${match.id} failed, will retry next run: ${err.message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  // Twice over, because a player may only be recognisable in some matches
  // (say, those since a transfer). The first pass collects everyone's link and
  // the second applies them all. In date order, so runs are repeatable.
  results.sort((a, b) => a.match.utcDate.localeCompare(b.match.utcDate) || a.match.id.localeCompare(b.match.id));
  const unmatched = new Set();
  const linksBefore = new Map(links);
  const merge = ({ match, players }, onUnmatched) =>
    mergeMatchStats(players, playerMatchStats[match.id] ?? {}, roster, links, onUnmatched, linksBefore);
  for (const result of results) merge(result);
  for (const result of results) playerMatchStats[result.match.id] = merge(result, (name) => unmatched.add(name));
  const onFile = new Set(roster.map((p) => p.id));
  const currentLinks = Object.fromEntries([...links].filter(([, id]) => onFile.has(id)));

  await writeJson(`${dir}matches.json`, matches);
  await writeJson(`${dir}events.json`, events);
  await writeJson(`${dir}espn-ids.json`, currentLinks);
  await writeJson(`${dir}player-match-stats.json`, playerMatchStats);
  await writeJson(`${dir}player-stats.json`, rollupSeasonStats(playerMatchStats, matches[0].season));
  console.log(
    `[${code}] ${joined}/${matches.length} matched, ${results.length}/${total} results read` +
      (unmatched.size > 0 ? `, ${unmatched.size} players not in our squads: ${[...unmatched].join(", ")}` : ""),
  );
}

// Independent per competition, and a failed one keeps its last-good files.
const results = await Promise.allSettled(COMPETITIONS.map(({ code }) => enrichCompetition(code)));
results.forEach((result, i) => {
  if (result.status === "rejected") {
    console.warn(`::warning::[${COMPETITIONS[i].code}] ESPN ingest failed: ${result.reason.message}`);
  }
});
