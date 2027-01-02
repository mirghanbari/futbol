import { useEffect, useState } from "react";
import type { MatchEvent } from "./types";

// Kept out of LeagueData: only the match page shows a timeline, and every
// other page would pay for a season's worth of them.
const eventsGlob = import.meta.glob<{ default: Record<string, MatchEvent[]> }>("./leagues/*/events.json");

// A finished match's goals and cards. Undefined while loading, if the match
// has none on file yet, or if the file can't be loaded — the page then falls
// back to the live overlay's timeline, or shows none.
export function useMatchEvents(competitionId: string | undefined, matchId: string | undefined): MatchEvent[] | undefined {
  const [loaded, setLoaded] = useState<{ competitionId: string; events: Record<string, MatchEvent[]> }>();

  useEffect(() => {
    const load = competitionId && eventsGlob[`./leagues/${competitionId}/events.json`];
    if (!load) return;
    let cancelled = false;
    load().then(
      (mod) => {
        if (!cancelled) setLoaded({ competitionId, events: mod.default });
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [competitionId]);

  return matchId && loaded?.competitionId === competitionId ? loaded?.events[matchId] : undefined;
}
