// Shared football-data.org v4 API helpers + response mapping, used by
// ingest-football-data.mjs.
import { birthTime, normalizePersonName } from "./name-match.mjs";

export const API_BASE = "https://api.football-data.org/v4";
export const PACE_MS = 6500; // stay under the free tier's 10 req/min, with margin

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function fetchFdJson(path, apiKey, tries = 3) {
  for (let i = 0; i < tries; i++) {
    const res = await fetch(`${API_BASE}${path}`, {
      headers: { "X-Auth-Token": apiKey },
    });
    if (res.ok) return res.json();
    // 429 (rate limit) is worth a longer backoff; other errors fail fast.
    if (res.status === 429 && i < tries - 1) {
      console.warn(`  rate limited on ${path}, backing off...`);
      await sleep(15000);
      continue;
    }
    throw new Error(`${path} -> ${res.status} ${res.statusText}: ${await res.text()}`);
  }
}

export function toTeam(team, competitionId) {
  return {
    id: String(team.id),
    name: team.name,
    shortName: team.shortName ?? team.name,
    tla: team.tla ?? "",
    crest: team.crest,
    competitionId,
  };
}

export function toStanding(entry, competitionId) {
  return {
    ...toTeam(entry.team, competitionId),
    position: entry.position,
    playedGames: entry.playedGames,
    won: entry.won,
    draw: entry.draw,
    lost: entry.lost,
    points: entry.points,
    goalsFor: entry.goalsFor,
    goalsAgainst: entry.goalsAgainst,
    goalDifference: entry.goalDifference,
  };
}

export function toMatchStatus(status) {
  switch (status) {
    case "IN_PLAY":
    // Knockout-only, and both mean the match is still being played. Without
    // them a tie in extra time fell through to "scheduled".
    case "EXTRA_TIME":
    case "PENALTY_SHOOTOUT":
      return "in-play";
    case "PAUSED":
      return "paused";
    case "FINISHED":
    // Decided by the league rather than on the pitch — it counts in the table
    // and won't be played, so it must not stay in the remaining fixtures.
    case "AWARDED":
      return "finished";
    case "POSTPONED":
      return "postponed";
    case "CANCELLED":
    case "SUSPENDED":
      return "cancelled";
    default:
      return "scheduled";
  }
}

// football-data.org's own stage classification — confirmed against real
// data: domestic leagues are uniformly REGULAR_SEASON; CL's 2025-26 season
// (used as-is — see PROGRESS.md) breaks out LEAGUE_STAGE (144 matches),
// PLAYOFFS/LAST_16/QUARTER_FINALS/SEMI_FINALS (16/16/8/4, each two-legged),
// FINAL (1, single match). Anything unrecognized falls back to "regular"
// rather than throwing — a new stage value showing up shouldn't break ingest.
const STAGE_MAP = {
  REGULAR_SEASON: "regular",
  LEAGUE_STAGE: "league-phase",
  PLAYOFFS: "playoff",
  LAST_16: "round16",
  QUARTER_FINALS: "quarter",
  SEMI_FINALS: "semi",
  FINAL: "final",
};

export function toStage(rawStage) {
  return STAGE_MAP[rawStage] ?? "regular";
}

// football-data's `fullTime` score BAKES IN the penalty-shootout tally when
// duration is PENALTY_SHOOTOUT (confirmed on the real CL final: fullTime
// 5-4, but regularTime 1-1 + extraTime 0-0 + penalties 4-3 — the "5-4" is
// not goals scored, it's regularTime+extraTime combined with the shootout
// count). The real goal count for ET/shootout matches is
// regularTime + extraTime; only plain REGULAR-duration matches can use
// fullTime directly. Matters for any competition's knockout stage, not just
// CL — was silently wrong for any penalty-shootout match before this fix.
function toGoals(score, side) {
  if (score.duration === "REGULAR") return score.fullTime?.[side] ?? 0;
  return (score.regularTime?.[side] ?? 0) + (score.extraTime?.[side] ?? 0);
}

function toShootout(score) {
  if (score.duration !== "PENALTY_SHOOTOUT" || !score.penalties) return undefined;
  return { home: score.penalties.home, away: score.penalties.away };
}

// Knockout fixtures are published before the draw with null team ids.
// Mapping one would mint a team whose id is the string "null" and whose name
// is null, which breaks every name sort and join downstream — so they're left
// out until both sides are known.
export function hasBothTeams(match) {
  return match.homeTeam?.id != null && match.awayTeam?.id != null;
}

export function toMatch(match, competitionId, season) {
  const shootout = toShootout(match.score);
  return {
    id: String(match.id),
    competitionId,
    season,
    matchday: match.matchday,
    stage: toStage(match.stage),
    utcDate: match.utcDate,
    status: toMatchStatus(match.status),
    homeTeamId: String(match.homeTeam.id),
    awayTeamId: String(match.awayTeam.id),
    homeTeam: { goals: toGoals(match.score, "home") },
    awayTeam: { goals: toGoals(match.score, "away") },
    ...(shootout ? { shootout } : {}),
  };
}

// football-data.org uses British-football position terms; only Goalkeeper
// matches our Position type as-is.
export function toPosition(position) {
  switch (position) {
    case "Goalkeeper":
      return "Goalkeeper";
    case "Defence":
      return "Defender";
    case "Midfield":
      return "Midfielder";
    case "Offence":
      return "Forward";
    default:
      return null;
  }
}

// football-data.org sometimes re-issues a player's id: the old record drops out
// of the squad and a new one appears for the same person (11 cases in the
// first half of 2026-27). Stats are keyed by id, so without moving them the
// player is split in two — one half looking like a departure.
//
// Matched on name + team. Birth dates can't be required to agree: the retired
// records are the bad ones and often carry a placeholder ("2025-06-30"). Two
// real ones over a year apart do rule a match out.
//
// The name can change too ("Karl Hein" came back as "Karl Jakob Hein"), so a
// longer or shorter form also counts — but only with two words in common and
// only if the current player has no stats yet. Anyone who has already played
// under the current id is a different person, and merging them would corrupt
// both — unless the birth date agrees as well and they were never in the same
// match ("Álex Baena" and "Alejandro Baena"). Returns old id -> new id; anything ambiguous is left
// alone.
export function findReissuedIds(players, existingPlayers, playerMatchStats) {
  const hasStats = new Set(Object.values(playerMatchStats).flatMap((byPlayer) => Object.keys(byPlayer)));
  const words = (p) => normalizePersonName(p.name).split(" ");
  const isOtherForm = (a, b) => {
    const [short, long] = a.length <= b.length ? [a, b] : [b, a];
    return short.length >= 2 && short.every((word) => long.includes(word));
  };
  const playedTogether = (a, b) =>
    Object.values(playerMatchStats).some((byPlayer) => byPlayer[a.id] && byPlayer[b.id]);
  const isSamePerson = (a, b) =>
    birthTime(a) === birthTime(b) &&
    words(a).at(-1) === words(b).at(-1) &&
    words(a)[0].slice(0, 3) === words(b)[0].slice(0, 3); // twins share the rest
  // A new signing who happens to share a departed player's name.
  const isNamesake = (a, b) => Math.abs(birthTime(a) - birthTime(b)) > 365 * 86400000 || playedTogether(a, b);
  const currentIds = new Set(players.map((p) => p.id));
  const key = (p) => `${p.teamId}|${normalizePersonName(p.name)}`;
  const byKey = new Map();
  for (const p of players) byKey.set(key(p), [...(byKey.get(key(p)) ?? []), p]);

  const reissued = new Map();
  for (const p of existingPlayers) {
    if (currentIds.has(p.id)) continue;
    let same = (byKey.get(key(p)) ?? []).filter((c) => !isNamesake(c, p));
    if (same.length === 0) {
      same = players.filter(
        (c) =>
          c.teamId === p.teamId &&
          !isNamesake(c, p) &&
          (isSamePerson(c, p) || (!hasStats.has(c.id) && isOtherForm(words(c), words(p)))),
      );
    }
    if (same.length === 1) reissued.set(p.id, same[0].id);
  }
  return reissued;
}

// Re-keys per-match stats from retired ids to their replacements. If a match
// has both, the current id's numbers win and the old one fills any gaps.
export function moveReissuedStats(playerMatchStats, reissued) {
  return Object.fromEntries(
    Object.entries(playerMatchStats).map(([matchId, byPlayer]) => {
      const moved = {};
      for (const [id, stats] of Object.entries(byPlayer)) {
        const newId = reissued.get(id);
        if (newId === undefined) moved[id] = { ...moved[id], ...stats };
        else moved[newId] = { ...stats, ...moved[newId] };
      }
      return [matchId, moved];
    }),
  );
}

// Players who have left every squad in the competition but still have stats
// for it this season. A squad list only ever shows who's there NOW, so
// without this a January departure took the player's name with it and left
// leaderboards printing a raw id. Flagged `former` so squad lists can skip them.
export function keepDepartedPlayers(players, existingPlayers, playerMatchStats, matches) {
  const currentIds = new Set(players.map((p) => p.id));
  const withStats = new Set();
  // Only this season's matches: a rollover replaces every match id, which is
  // what retires last season's departures.
  for (const match of matches) {
    for (const id of Object.keys(playerMatchStats[match.id] ?? {})) withStats.add(id);
  }
  const departed = existingPlayers.filter((p) => !currentIds.has(p.id) && withStats.has(p.id));
  return [...players, ...departed.map((p) => ({ ...p, former: true }))];
}

export function toPlayers(teamsRes, competitionId) {
  const players = [];
  for (const team of teamsRes.teams) {
    for (const p of team.squad ?? []) {
      players.push({
        id: String(p.id),
        name: p.name,
        position: toPosition(p.position),
        nationality: p.nationality,
        dateOfBirth: p.dateOfBirth ?? null,
        teamId: String(team.id),
        competitionId,
      });
    }
  }
  return players;
}
