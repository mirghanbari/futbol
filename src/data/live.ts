import { useEffect, useState } from "react";
import type { Match, MatchAdvancedStats, MatchEvent, MatchStatus } from "./types";

export interface LiveMatchPatch {
  status: MatchStatus;
  minute: string | null;
  homeGoals: number;
  awayGoals: number;
  // Present only once a match has kicked off, and narrower than a finished
  // match's set: possession, shots, shots on target, corners and fouls. Both omitted entirely rather than sent empty, so `stats`
  // and `events` being undefined is the normal case, not an error.
  stats?: { home: MatchAdvancedStats; away: MatchAdvancedStats };
  // Goals and cards, already sorted by elapsed time by the ingest.
  events?: MatchEvent[];
}

// competitionId -> matchId -> patch. Mirrors public/live.json, written by
// scripts/ingest-espn-live.mjs.
export type LiveData = Record<string, Record<string, LiveMatchPatch>>;

const POLL_MS = 60_000;

// Today's statuses, scores, stats and timelines — the overlay every page
// applies. Cheap enough to poll every 60s without a full data reload. A failed
// fetch keeps the last-known value, so a transient hiccup can't blank out an
// in-progress score.
//
// Cache-busted on every request because this file changes far more often than
// the build assets around it, and GitHub Pages applies its own caching.
export function useLiveData(): LiveData | null {
  const [data, setData] = useState<LiveData | null>(null);

  useEffect(() => {
    let cancelled = false;

    async function poll() {
      try {
        const res = await fetch(`${import.meta.env.BASE_URL}live.json?t=${Date.now()}`);
        if (!res.ok) return;
        const json = (await res.json()) as LiveData;
        if (!cancelled) setData(json);
      } catch {
        // transient network hiccup — keep the last-known data, retry next tick
      }
    }

    poll();
    const id = setInterval(poll, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  return data;
}

// ESPN's displayClock already carries the apostrophe it wants to be shown
// with ("41'", "45+2'"), so appending one unconditionally renders 41''. Add it
// only when it's missing, since a bare "41" does turn up in the feed too.
// Returns "" for a blank clock (a whitespace-only displayClock does turn up),
// so callers can fall back with `formatMinute(x) || "Live"` rather than
// rendering a lone apostrophe.
export function formatMinute(minute: string): string {
  const trimmed = minute.trim();
  if (trimmed === "") return "";
  return trimmed.endsWith("'") ? trimmed : `${trimmed}'`;
}

export function applyLive(
  matches: Match[],
  live: LiveData | null,
  competitionId: string | undefined,
): Match[] {
  if (!live || !competitionId) return matches;
  const patches = live[competitionId];
  if (!patches) return matches;

  return matches.map((match) => {
    const patch = patches[match.id];
    if (!patch) return match;
    // A result on disk beats an overlay that still says otherwise. live.json
    // normally runs ahead, but if the live job stops mid-match it freezes, and
    // the match would sit at 64' for hours after the real result was ingested.
    // The overlay's stats and timeline go with it: they're frozen partway too,
    // and beside a final score they'd read as the full-time record.
    if (match.status === "finished" && patch.status !== "finished") return match;

    return {
      ...match,
      status: patch.status,
      minute: patch.minute,
      homeTeam: { ...match.homeTeam, goals: patch.homeGoals },
      awayTeam: { ...match.awayTeam, goals: patch.awayGoals },
      // Stats on disk are the fuller, final set. The overlay outlives the match
      // by hours, so without this a finished match would lose some of them.
      stats: match.stats ?? patch.stats,
      events: patch.events,
    };
  });
}
