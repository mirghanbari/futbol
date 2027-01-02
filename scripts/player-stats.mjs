// Matching providers' player names to our squads, and rolling per-match stats
// up into season totals.
import { normalizePersonName } from "./name-match.mjs";

const wordsOf = (name) => normalizePersonName(name).split(" ").filter(Boolean);

// Whether two names have anything in common: a word starting with the same
// three letters, or the same letters split differently ("M'Bala Nzola" /
// "Mbala N'Zola"). Far too weak on its own; only used beside a birth date.
function resembles(a, b) {
  if (a.join("") === b.join("")) return true;
  return a.some((x) => x.length > 2 && b.some((y) => y.startsWith(x.slice(0, 3))));
}

// ESPN's name -> ours, where the two have nothing in common to match on. Each
// was confirmed by birth date, or by FotMob having recorded the same minutes
// and shots for our player in every match.
const ALIASES = new Map(
  Object.entries({
    "Abdulakh Khaybulaev": "Abdulla Xaybulayev",
    "Djé": "José Tavares",
    "Fran Vieites": "Francisco Barbosa",
    "Francisco Esteban Sánchez": "Paco Esteban",
    "Frederico Silva": "Fredy",
    "Joao Victor": "João Mário Lopes",
    "João Gonçalves": "Vasconcelos",
    "Khayal Aliyev": "Xayal Əliyev",
    "Lucas Oliveira": "Lucas França",
    Sorriso: "Marcos Vinicios",
    Vitinha: "Vitor Oliveira",
    "Yeremay Hernández": "Peke",
    "Youssef Lekhedim": "Yusi",
  }).map(([espn, ours]) => [normalizePersonName(espn), normalizePersonName(ours)]),
);

const YEAR_MS = 365 * 86400000;

// Strictest first. football-data.org often lists a player by their short
// "known as" name ("Martinelli") where ESPN has "Gabriel Martinelli", or the
// other way round, and spellings of the same name differ ("Yarmoliuk" /
// "Yarmolyuk"). Each takes an ESPN entry and one of our players.
const TESTS = [
  (entry, player) => ALIASES.get(normalizePersonName(entry.name)) === normalizePersonName(player.name),
  (entry, player) => wordsOf(entry.name).join(" ") === wordsOf(player.name).join(" "),
  (entry, player) => {
    const [short, long] = [wordsOf(entry.name), wordsOf(player.name)].sort((a, b) => a.length - b.length);
    return short.length > 0 && short.every((word) => long.includes(word));
  },
  // A birth date isn't enough by itself: two squad members can share one. Nor
  // is a differing one proof of anything — the two sources disagree on ~3% of
  // players whose names are identical.
  (entry, player) =>
    Boolean(entry.dateOfBirth) &&
    entry.dateOfBirth === player.dateOfBirth &&
    resembles(wordsOf(entry.name), wordsOf(player.name)),
  // "Andy Robertson" / "Andrew Robertson" — but not his brother Alan, hence
  // the age check. Right answers were at most a few months out.
  (entry, player) => {
    const [a, b] = [wordsOf(entry.name), wordsOf(player.name)];
    const apart = Math.abs(Date.parse(entry.dateOfBirth) - Date.parse(player.dateOfBirth));
    return a.length > 1 && b.length > 1 && a.at(-1) === b.at(-1) && a[0][0] === b[0][0] && !(apart > YEAR_MS);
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
export function matchLineup(entries, squad) {
  const found = new Map();
  const free = new Set(squad);
  for (const former of [false, true]) {
    for (const test of TESTS) {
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

// Every match comes from ESPN, so these cover the whole season.
const ESPN_FIELDS = ["minutes", "goals", "assists", "shots", "shotsOnTarget", "yellowCards", "redCards", "saves"];

// FotMob-only, and FotMob stopped serving us in December 2026. What was
// collected before then is kept; nothing new arrives.
const FOTMOB_FIELDS = ["xg", "xa", "tackles", "interceptions", "clearances", "duelsWon"];

// One match's stats: [{ name, dateOfBirth, teamId, stats }] from ESPN over whatever we
// already had. Returns { playerId: PlayerMatchStats }, holding only players
// who actually played.
export function mergeMatchStats(players, existing, squads, onUnmatched) {
  // For a team ESPN gave a line-up for, that line-up decides who played. An
  // earlier entry it doesn't support is someone who stayed on the bench, or
  // the same person under an old id, and would count twice beside the new one.
  const reread = new Set(players.flatMap((p) => squads.get(p.teamId) ?? []).map((p) => p.id));
  const merged = Object.fromEntries(
    Object.entries(existing).filter(([id, stats]) => stats.minutes > 0 && !reread.has(id)),
  );
  for (const teamId of new Set(players.map((p) => p.teamId))) {
    const lineup = players.filter((p) => p.teamId === teamId);
    for (const [entry, player] of matchLineup(lineup, squads.get(teamId) ?? [])) {
      if (player) merged[player.id] = { ...existing[player.id], ...entry.stats };
      else onUnmatched?.(entry.name);
    }
  }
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
        FOTMOB_FIELDS.map((field) => [field, values(field).length > 0 ? sum(values(field)) : null]),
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
