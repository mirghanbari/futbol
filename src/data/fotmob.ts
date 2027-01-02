// FotMob stopped serving us in December 2026, and ESPN doesn't publish xG,
// ratings or defensive player stats. What FotMob gave us before that is still
// shown, dated so it isn't taken for the whole season.
const FOTMOB_LAST_SEASON = "2026";

// "to early Dec" when `season`'s FotMob numbers are partial, else null:
// earlier seasons are complete, and later ones have none to label. Early
// December rather than a date because it tailed off differently per league.
export function fotmobCutoff(season: string | null): string | null {
  return season === FOTMOB_LAST_SEASON ? "to early Dec" : null;
}

// Who supplied goals, minutes, shots and the like.
export function basicStatsSource(season: string | null): "ESPN" | "FotMob" {
  return season !== null && season < FOTMOB_LAST_SEASON ? "FotMob" : "ESPN";
}
