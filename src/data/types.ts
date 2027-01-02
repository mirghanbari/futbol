export type MatchStatus =
  | "scheduled"
  | "in-play"
  | "paused"
  | "finished"
  | "postponed"
  | "cancelled";

// "league-phase" is the Champions League's Swiss-format round-robin
// (matchdays 1-8, 36 teams, single table). "playoff" | "round16" | "quarter"
// | "semi" are two-legged aggregate ties (src/data/knockout.ts pairs the two
// legs); "final" is single-match. Sourced directly from football-data.org's
// own stage classification (REGULAR_SEASON/LEAGUE_STAGE/PLAYOFFS/LAST_16/
// QUARTER_FINALS/SEMI_FINALS/FINAL) — see toStage() in
// scripts/football-data-shared.mjs.
export type MatchStage = "regular" | "league-phase" | "playoff" | "round16" | "quarter" | "semi" | "final";

export type Position = "Goalkeeper" | "Defender" | "Midfielder" | "Forward";

export interface Competition {
  id: string; // football-data.org code, e.g. "PL"
  name: string;
  country: string;
  tier: number;
  season: string; // e.g. "2025"
  currentMatchday: number | null;
  logo?: string;
  // Whether `season` has any finished matches yet. Drives the player-stats
  // fallback: when false, Players/Stats show last season's numbers
  // (fallback-players.json / fallback-player-stats.json) instead of an
  // all-empty current season — and switch over automatically the moment
  // this flips true, no "wait for a meaningful sample" threshold.
  hasFinishedMatches: boolean;
}

export interface Team {
  id: string;
  name: string;
  shortName: string;
  tla: string;
  crest?: string;
  competitionId: string;
}

export interface Standing extends Team {
  position: number;
  playedGames: number;
  won: number;
  draw: number;
  lost: number;
  points: number;
  goalsFor: number;
  goalsAgainst: number;
  goalDifference: number;
}

export interface MatchTeamStats {
  goals: number;
}

// Team stats for one side of a match, from ESPN. `xg`, `duelsWon` and
// `boxTouches` came from FotMob, which stopped in December 2026: matches
// before that keep FotMob's full set, later ones don't have those three.
export interface MatchAdvancedStats {
  possession?: number; // %
  xg?: number;
  shots?: number;
  shotsOnTarget?: number;
  accuratePasses?: number;
  duelsWon?: number;
  boxTouches?: number; // touches in the opposition box — field-tilt proxy
  fouls?: number;
  corners?: number;
  offsides?: number;
  saves?: number;
}

// One entry on a match timeline. For a finished match these come from
// events.json (scripts/ingest-espn-matches.mjs, loaded by matchEvents.ts);
// during play, from the live overlay (scripts/ingest-espn-live.mjs).
export interface MatchEvent {
  // ESPN's display clock, NOT a number — "45'+1'" has to survive the round
  // trip, and stoppage time is exactly when things happen. Match.events is
  // written already sorted by elapsed time, so nothing needs to parse this
  // back into a number to order it.
  minute: string;
  // "substitution" is in the union because ESPN publishes them, but the
  // ingest filters them out today — see toEvent's note on why.
  type: "goal" | "yellow-card" | "red-card" | "substitution";
  // In OUR id namespace (football-data), not ESPN's — the ingest maps it.
  teamId: string;
  playerName: string;
  // Goals only, and only ever set when true. An own goal is credited to the
  // team that BENEFITS (teamId is the scoring side), matching the scoreline.
  ownGoal?: boolean;
  penalty?: boolean;
  // Both only once the match is finished: the live scoreboard names the
  // scorer and nothing else.
  // How the goal was scored ("header", "free kick"), already in the words
  // it should be printed in. Penalties and own goals are the booleans above
  // rather than a method — they change how the goal READS, not just how it
  // was struck.
  method?: string;
  // The assisting player's bare name.
  assist?: string;
}

export interface Match {
  id: string;
  competitionId: string;
  season: string;
  matchday: number | null; // null for one-off matches with no matchday concept (e.g. CL's Final)
  stage: MatchStage;
  utcDate: string; // ISO 8601
  status: MatchStatus;
  homeTeamId: string;
  awayTeamId: string;
  homeTeam: MatchTeamStats;
  awayTeam: MatchTeamStats;
  // Sourced from ESPN's scoreboard API (scripts/ingest-espn-matches.mjs),
  // not football-data.org — the latter's own `venue` field is always null
  // on this plan (confirmed even on a finished match). "Stadium, City" —
  // no country, to avoid repeating it on every card within a domestic
  // league. Absent when the ESPN join fails for a given match.
  venue?: string | null;
  // US TV/streaming rightsholders for this match, from the same ESPN
  // source. Sparse for fixtures far in the future — ESPN assigns these
  // closer to matchday — dense for decided/finished ones.
  broadcasts?: { name: string; kind: "tv" | "streaming" }[];
  // ESPN's live display clock (e.g. "23", "45+2"), overlaid client-side by
  // src/data/live.ts. Absent from the football-data.org-sourced build data;
  // only ever present after a live.json patch is applied.
  minute?: string | null;
  events?: MatchEvent[];
  // Set only for knockout matches decided on penalties. homeTeam.goals/
  // awayTeam.goals are always the REAL goal count (regular + extra time,
  // never the shootout tally) — see toGoals() in football-data-shared.mjs.
  shootout?: { home: number; away: number };
  // On disk once a match is finished; from the live overlay during play
  // (a narrower set — see applyLive).
  stats?: { home: MatchAdvancedStats; away: MatchAdvancedStats };
}

export interface Player {
  id: string;
  name: string;
  position: Position | null;
  nationality: string;
  dateOfBirth: string | null;
  teamId: string;
  competitionId: string;
  // No longer in any squad in this competition, but has stats for it this
  // season — kept so those stats still have a name. `teamId` is the club they
  // were last listed at. See keepDepartedPlayers in football-data-shared.mjs.
  former?: boolean;
}

// Per-match player stats — the source of truth, stored keyed by match id
// (scripts/ingest-espn-matches.mjs writes player-match-stats.json). Season
// totals (PlayerSeasonStats) are always a fresh sum over these, never an
// incrementally-updated running total — see PROGRESS.md for why that matters
// across a season rollover (CL's data source will eventually flip from
// 2025-26 to 2026-27; a running total would silently mix the two seasons,
// a recomputed sum just naturally starts over with the new match set).
export interface PlayerMatchStats {
  minutes?: number;
  goals?: number;
  assists?: number;
  xg?: number;
  xa?: number;
  shots?: number;
  shotsOnTarget?: number;
  tackles?: number;
  interceptions?: number;
  clearances?: number;
  duelsWon?: number;
  rating?: number;
  yellowCards?: number;
  redCards?: number;
  saves?: number;
}

// A season aggregate, summed from PlayerMatchStats (rating is averaged, not
// summed). Written to player-stats.json (current season) or
// fallback-player-stats.json (last season, domestic leagues only — see
// Competition.hasFinishedMatches).
export interface PlayerSeasonStats {
  playerId: string;
  season: string;
  matchesPlayed: number;
  // How many of those avgRating covers. Absent from 2025's files: all of them.
  ratedMatches?: number;
  minutes: number;
  goals: number;
  assists: number;
  shots: number;
  shotsOnTarget: number;
  // Absent from 2025's files, which are FotMob's.
  // Null when a player has only FotMob's matches.
  yellowCards?: number | null;
  redCards?: number | null;
  saves?: number | null;
  // FotMob's, so they stop in December 2026 (see fotmob.ts).
  // Null when a player has none at all.
  xg: number | null;
  xa: number | null;
  tackles: number | null;
  interceptions: number | null;
  clearances: number | null;
  duelsWon: number | null;
  avgRating: number | null;
}
