// Turns an ESPN match summary (summary?event=ID) into our shapes: team stats,
// the goal/card timeline, and per-player stats. Pure functions, no network —
// ingest-espn-matches.mjs does the fetching.

// ESPN name -> MatchAdvancedStats field. ESPN publishes no team xG, duels or
// box touches.
const TEAM_STATS = {
  possessionPct: "possession",
  totalShots: "shots",
  shotsOnTarget: "shotsOnTarget",
  accuratePasses: "accuratePasses",
  foulsCommitted: "fouls",
  wonCorners: "corners",
  offsides: "offsides",
  saves: "saves",
};

// Both sides' team stats, or undefined unless each has at least one. ESPN
// sometimes sends a played match with every stat at zero, which is no stats.
export function extractTeamStats(summary) {
  const sides = {};
  for (const team of summary.boxscore?.teams ?? []) {
    const out = {};
    for (const stat of team.statistics ?? []) {
      const field = TEAM_STATS[stat.name];
      const value = Number.parseFloat(stat.displayValue);
      if (field && Number.isFinite(value)) out[field] = value;
    }
    if (Object.keys(out).length > 0) sides[team.homeAway] = out;
  }
  if (!sides.home || !sides.away) return undefined;
  const allZero = [sides.home, sides.away].every((side) => Object.values(side).every((value) => value === 0));
  return allZero ? undefined : { home: sides.home, away: sides.away };
}

// "45'+2'" -> [45, 2]. Undefined when there's no usable clock.
function parseClock(clock) {
  const match = /^(\d+)'?(?:\+(\d+))?/.exec(clock?.displayValue ?? "");
  return match ? [Number(match[1]), Number(match[2] ?? 0)] : undefined;
}

const GOAL_METHODS = { header: "header", "free-kick": "free kick", volley: "volley" };

function toEvent(event, teamId) {
  const type = event.type?.type ?? "";
  const [player, assister] = event.participants ?? [];
  const base = {
    minute: event.clock?.displayValue ?? "",
    teamId,
    playerName: player?.athlete?.displayName ?? "Unknown",
  };
  if (event.scoringPlay) {
    const ownGoal = type === "own-goal";
    const method = GOAL_METHODS[type.replace(/^goal-+/, "")];
    return {
      ...base,
      type: "goal",
      ...(ownGoal ? { ownGoal: true } : {}),
      ...(type.startsWith("penalty") ? { penalty: true } : {}),
      ...(method ? { method } : {}),
      // The second name on an own goal isn't an assist.
      ...(assister?.athlete?.displayName && !ownGoal ? { assist: assister.athlete.displayName } : {}),
    };
  }
  if (type === "yellow-card") return { ...base, type: "yellow-card" };
  // Includes a second booking, which ESPN files as a red card.
  if (type.includes("red-card")) return { ...base, type: "red-card" };
  return null;
}

// Goals and cards in order. `sides` maps ESPN's team id to ours. Shootout
// penalties are left out: they aren't part of the scoreline shown beside this.
export function extractEvents(summary, sides) {
  return (summary.keyEvents ?? [])
    .filter((event) => !event.shootout && sides.has(String(event.team?.id)))
    .map((event) => ({
      entry: toEvent(event, sides.get(String(event.team.id))),
      clock: parseClock(event.clock) ?? [Infinity, 0],
    }))
    .filter(({ entry }) => entry)
    .sort((a, b) => a.clock[0] - b.clock[0] || a.clock[1] - b.clock[1])
    .map(({ entry }) => entry);
}

const PLAYER_STATS = {
  totalGoals: "goals",
  goalAssists: "assists",
  totalShots: "shots",
  shotsOnTarget: "shotsOnTarget",
  yellowCards: "yellowCards",
  redCards: "redCards",
  saves: "saves",
};

// ESPN doesn't publish minutes, but gives everything needed to work them out:
// who started, and the clock on each substitution and red card. Stoppage time
// isn't counted, so a full match is 90 (or 120).
function minutesPlayed(player, length, sentOffAt) {
  const subs = (player.plays ?? []).filter((play) => play.substitution).map((play) => parseClock(play.clock)?.[0]);
  // A Set because ESPN sometimes lists the same substitution twice.
  const clocks = [...new Set(subs)]
    .filter((clock) => clock !== undefined)
    .map((clock) => Math.min(clock, length))
    .sort((a, b) => a - b);
  // Alternately on and off. Usually one spell, but a player can go off and come
  // back (a concussion substitute, for one).
  const turns = player.starter ? [0, ...clocks] : clocks;
  if (turns.length === 0) return undefined;
  if (turns.length % 2 === 1) turns.push(Math.min(sentOffAt ?? length, length));
  let minutes = 0;
  for (let i = 0; i < turns.length; i += 2) minutes += turns[i + 1] - turns[i];
  // On in the 90th minute is still an appearance, so never zero.
  return Math.max(1, minutes);
}

// Everyone who actually played, as [{ espnId, name, teamId, stats }]. Unused
// substitutes are listed by ESPN but left out: an entry here is an appearance.
export function extractPlayers(summary, sides) {
  const keyEvents = summary.keyEvents ?? [];
  const length = keyEvents.some((e) => /extra-time/.test(e.type?.type ?? "")) ? 120 : 90;
  const sentOff = new Map();
  for (const event of keyEvents) {
    if (!event.type?.type?.includes("red-card")) continue;
    const id = event.participants?.[0]?.athlete?.id;
    const clock = parseClock(event.clock);
    if (id && clock) sentOff.set(id, clock[0]);
  }

  return (summary.rosters ?? []).flatMap((side) => {
    const teamId = sides.get(String(side.team?.id));
    if (!teamId) return [];
    return (side.roster ?? [])
      .filter((player) => player.starter || player.subbedIn)
      .map((player) => {
        const stats = {};
        const minutes = minutesPlayed(player, length, sentOff.get(player.athlete?.id));
        if (minutes !== undefined) stats.minutes = minutes;
        for (const stat of player.stats ?? []) {
          const field = PLAYER_STATS[stat.name];
          if (field && typeof stat.value === "number") stats[field] = stat.value;
        }
        return {
          espnId: String(player.athlete?.id),
          name: player.athlete?.fullName ?? player.athlete?.displayName ?? "",
          teamId,
          stats,
        };
      });
  });
}
