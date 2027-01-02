// Matching providers' player names to our squads, and rolling per-match stats
// up into season totals.
import { birthTime, normalizePersonName } from "./name-match.mjs";

const wordsOf = (name) => normalizePersonName(name).split(" ").filter(Boolean);

// Whether one word becomes the other by adding, dropping or changing a letter.
function oneLetterApart(x, y) {
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  if (long.length - short.length > 1) return false;
  let i = 0;
  while (i < short.length && short[i] === long[i]) i++;
  return long.slice(i + 1) === short.slice(long.length === short.length ? i + 1 : i);
}

// Whether two names have anything in common: a word starting with the same
// three letters or spelled almost the same ("Mousa" / "Musa"), or the same
// letters split differently ("M'Bala Nzola" / "Mbala N'Zola"). Far too weak on
// its own; only used beside a birth date.
function resembles(a, b) {
  if (a.join("") === b.join("")) return true;
  return a.some((x) =>
    b.some(
      (y) =>
        (x.length > 2 && y.startsWith(x.slice(0, 3))) || (Math.min(x.length, y.length) > 3 && oneLetterApart(x, y)),
    ),
  );
}

// How far apart two birth dates are; NaN when either is missing. Right answers
// were at most a few months out.
const YEAR_MS = 365 * 86400000;
const agesApart = (entry, player) => Math.abs(birthTime(entry) - birthTime(player));

// Strictest first. football-data.org often lists a player by their short
// "known as" name ("Martinelli") where ESPN has "Gabriel Martinelli", or the
// other way round, and spellings of the same name differ ("Yarmoliuk" /
// "Yarmolyuk"). Each takes an ESPN entry and one of our players.
const sameName = (entry, player) => wordsOf(entry.name).join(" ") === wordsOf(player.name).join(" ");
// A birth date isn't enough by itself: two squad members can share one. Nor is
// a differing one proof of anything — the two sources disagree on ~3% of
// players whose names are identical.
const sameBirthDate = (entry, player) =>
  agesApart(entry, player) === 0 && resembles(wordsOf(entry.name), wordsOf(player.name));
const TESTS = [
  sameName,
  (entry, player) => {
    const [short, long] = [wordsOf(entry.name), wordsOf(player.name)].sort((a, b) => a.length - b.length);
    if (short.length === 0 || !short.every((word) => long.includes(word))) return false;
    // One shared word ("Danilo") needs the right age behind it. Two are enough
    // unless the age is wrong.
    return short.length > 1 ? !(agesApart(entry, player) > YEAR_MS) : agesApart(entry, player) <= YEAR_MS;
  },
  sameBirthDate,
  // "Andy Robertson" / "Andrew Robertson". Only with birth dates to back it up:
  // two Silvas at one club easily share an initial.
  (entry, player) => {
    const [a, b] = [wordsOf(entry.name), wordsOf(player.name)];
    return (
      a.length > 1 && b.length > 1 && a.at(-1) === b.at(-1) && a[0][0] === b[0][0] && agesApart(entry, player) <= YEAR_MS
    );
  },
];

// Pairs one team's line-up with our squad: [[entry, player | undefined]].
//
// Each test runs over the whole line-up before the next, looser one, and a
// player is only ever used once — so a certain match takes its player out of
// the running before anything less certain is considered. A name that fits
// more than one remaining player, or a player who fits more than one remaining
// name, is left unmatched rather than guessed: a wrong match silently corrupts someone's stats, which is worse than a gap.
//
// The current squad goes first. Departed players stay on file so their stats
// keep a name, but only count when nobody still at the club fits.
export function matchLineup(entries, squad, tests = TESTS) {
  const found = new Map();
  const free = new Set(squad);
  for (const former of [false, true]) {
    for (const test of tests) {
      const squadNow = [...free].filter((p) => Boolean(p.former) === former);
      const open = entries.filter((entry) => !found.has(entry));
      for (const entry of open) {
        const fits = squadNow.filter((p) => test(entry, p));
        if (fits.length !== 1 || open.some((other) => other !== entry && test(other, fits[0]))) continue;
        found.set(entry, fits[0]);
        free.delete(fits[0]);
      }
    }
  }
  return entries.map((entry) => [entry, found.get(entry)]);
}

const ESPN_FIELDS = ["minutes", "goals", "assists", "shots", "shotsOnTarget"];

// FotMob never supplied these, so a player ESPN's line-ups couldn't be matched
// to has none.
const ESPN_ONLY_FIELDS = ["yellowCards", "redCards", "saves"];

// FotMob-only, and FotMob stopped serving us in December 2026. What was
// collected before then is kept; nothing new arrives.
const FOTMOB_FIELDS = ["xg", "xa", "tackles", "interceptions", "clearances", "duelsWon"];

// One match's stats: [{ espnId, name, dateOfBirth, teamId, stats }] from ESPN
// over whatever we already had. Returns { playerId: PlayerMatchStats }, holding
// only players who actually played.
//
// `links` (ESPN player id -> ours) is read and added to. Names and birth dates
// only have to identify someone once; after that they're still recognised when
// they move club or drop off ESPN's squad list, both of which would otherwise
// lose stats on a re-read. A name with nothing in common with ours ("Peke" is
// ESPN's Yeremay Hernández) needs its link added to espn-ids.json by hand.
// `linksBefore` is what they were when `existing` was
// written, if they've been added to since.
export function mergeMatchStats(entries, existing, players, links, onUnmatched, linksBefore = links) {
  const byId = new Map(players.map((p) => [p.id, p]));
  const found = new Map();
  const taken = new Set();
  const open = () => entries.filter((entry) => !found.has(entry));
  const take = (pairs) => {
    for (const [entry, player] of pairs) {
      if (!player || taken.has(player.id)) continue;
      found.set(entry, player);
      taken.add(player.id);
    }
  };
  const teamIds = new Set(entries.map((entry) => entry.teamId));
  const perTeam = (pool, tests) => {
    for (const teamId of teamIds) {
      const squad = pool.filter((p) => p.teamId === teamId && !taken.has(p.id));
      take(matchLineup(open().filter((entry) => entry.teamId === teamId), squad, tests));
    }
  };

  // The same name in the current squad outranks a link, so a player added to
  // the squad late takes over from whoever was mistaken for them. Unless the
  // link is to that name too, or the ages are wrong: then it's a new signing
  // who happens to share a departed player's name.
  const outranksLink = (entry, player) => {
    const linked = byId.get(links.get(entry.espnId));
    if (!sameName(entry, player) || !linked || linked === player) return sameName(entry, player);
    return !sameName(entry, linked) && !(agesApart(entry, player) > YEAR_MS);
  };
  perTeam(players.filter((p) => !p.former), [outranksLink]);
  take(open().map((entry) => [entry, byId.get(links.get(entry.espnId))]));
  perTeam(players);
  // Someone on file for this match who has changed club since. Not to either of
  // these two: their squads have been tried, and the entry may be the opponent's.
  const moved = Object.keys(existing).map((id) => byId.get(id));
  take(matchLineup(open(), moved.filter((p) => p && !taken.has(p.id) && !teamIds.has(p.teamId)), [sameName, sameBirthDate]));
  // Or at another club altogether, when both name and birth date are the same.
  const identical = (entry, player) => sameName(entry, player) && agesApart(entry, player) === 0;
  take(matchLineup(open(), players.filter((p) => !taken.has(p.id)), [identical]));

  const replaced = new Set();
  const inherited = new Map(); // player id -> what was credited to someone else
  for (const [entry, player] of found) {
    const previous = linksBefore.get(entry.espnId);
    if (previous !== undefined && previous !== player.id) {
      replaced.add(previous);
      if (!taken.has(previous)) inherited.set(player.id, existing[previous]);
    }
    links.set(entry.espnId, player.id);
  }

  // Anyone else on file didn't play if both line-ups are full and every name in
  // them is accounted for.
  // If a name is left over it may be theirs, so they stay. Entries without
  // minutes are FotMob's unused substitutes, which used to count as
  // appearances.
  const unmatched = open();
  const full = [...teamIds].filter((teamId) => entries.filter((e) => e.teamId === teamId).length >= 11);
  const allAccounted = full.length === 2 && unmatched.length === 0;
  const merged = {};
  for (const [id, stats] of Object.entries(existing)) {
    if (stats.minutes > 0 && !taken.has(id) && !replaced.has(id) && !allAccounted) merged[id] = stats;
  }
  for (const [entry, player] of found) merged[player.id] = { ...inherited.get(player.id), ...existing[player.id], ...entry.stats };
  for (const entry of unmatched) onUnmatched?.(entry);
  return merged;
}

// Season totals, always summed afresh from the per-match file rather than
// updated in place, so they can't drift or mix two seasons.
export function rollupSeasonStats(playerMatchStats, season) {
  const byPlayer = new Map();
  for (const match of Object.values(playerMatchStats)) {
    for (const [playerId, stats] of Object.entries(match)) {
      if (!byPlayer.has(playerId)) byPlayer.set(playerId, []);
      byPlayer.get(playerId).push(stats);
    }
  }

  const round2 = (n) => Math.round(n * 100) / 100;
  const sum = (values) => round2(values.reduce((total, v) => total + v, 0));
  return [...byPlayer].map(([playerId, matches]) => {
    const values = (field) => matches.map((m) => m[field]).filter((v) => typeof v === "number");
    const ratings = values("rating");
    return {
      playerId,
      season,
      matchesPlayed: matches.length,
      ratedMatches: ratings.length,
      ...Object.fromEntries(ESPN_FIELDS.map((field) => [field, sum(values(field))])),
      // null rather than 0 where nothing was ever recorded: a January signing
      // doesn't have "0 xG", they have no xG data.
      ...Object.fromEntries(
        [...ESPN_ONLY_FIELDS, ...FOTMOB_FIELDS].map((field) => [field, values(field).length > 0 ? sum(values(field)) : null]),
      ),
      avgRating: ratings.length > 0 ? round2(sum(ratings) / ratings.length) : null,
    };
  });
}

export function squadsByTeam(players) {
  const map = new Map();
  for (const p of players) {
    if (!map.has(p.teamId)) map.set(p.teamId, []);
    map.get(p.teamId).push(p);
  }
  return map;
}
