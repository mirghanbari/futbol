// Fails when the data has quietly gone bad. Run daily by health.yml, whose red
// run is the alert; run by hand with `npm run check:health`.
//
// The ingest workflows are deliberately forgiving — one provider having a bad
// hour shouldn't block the others — so a provider that is down for GOOD looks
// exactly like a healthy run. Both outages this was written after stayed
// green throughout: FotMob refusing every request from 2026-12-01, and the
// Cloudflare Worker not dispatching from 2026-12-11. So this looks at results
// (is the data there?) rather than at whether the jobs succeeded.
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { COMPETITIONS } from "./competitions.mjs";
import { ESPN_SLUGS, fetchEspnRange, findEspnEvent } from "./espn-shared.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const REPO = process.env.GITHUB_REPOSITORY ?? "mirghanbari/futbol";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const now = Date.now();

const STATS_GRACE = 2 * DAY; // time a finished match gets to pick up its stats
const STATS_WINDOW = 21 * DAY; // only recent matches, so an old gap can't alert forever
const MAX_MISSING_STATS = 0.2;
const WORKER_MAX_SILENCE = 7 * HOUR; // it dispatches every 3h even with nothing on
const DATA_MAX_AGE = DAY;
const ESPN_WINDOW = 21 * DAY; // either side of today
const MAX_MATCH_LENGTH = 4 * HOUR;

const problems = [];
const readJson = async (path) => JSON.parse(await readFile(`${ROOT}${path}`, "utf8"));

async function checkCompetition(code, live) {
  const matches = await readJson(`src/data/leagues/${code}/matches.json`);
  const teams = await readJson(`src/data/leagues/${code}/teams.json`);
  const age = (m) => now - Date.parse(m.utcDate);

  const recent = matches.filter(
    (m) => m.status === "finished" && age(m) > STATS_GRACE && age(m) < STATS_WINDOW,
  );
  const missing = recent.filter((m) => !m.stats);
  if (missing.length > recent.length * MAX_MISSING_STATS) {
    problems.push(`[${code}] ${missing.length} of ${recent.length} recent finished matches have no stats`);
  }

  // football-data.org should have moved these on long ago. Catches one
  // competition going stale, which the all-or-nothing workflow check can't.
  const overdue = matches.filter((m) => ["scheduled", "in-play", "paused"].includes(m.status) && age(m) > DATA_MAX_AGE);
  if (overdue.length > 0) problems.push(`[${code}] ${overdue.length} match(es) have no result a day after kickoff`);

  // Asks ESPN directly instead of looking for venues on disk: those are
  // carried across rebuilds, so they'd look fine long after ESPN broke. An
  // unmatched match also gets no live scores. Usually a name missing from
  // ALIASES in espn-shared.mjs.
  // Postponed matches keep their old date here while ESPN moves them.
  const nearby = matches.filter(
    (m) => Math.abs(age(m)) < ESPN_WINDOW && !["postponed", "cancelled"].includes(m.status),
  );
  if (nearby.length > 0) {
    const day = (t) => new Date(t).toISOString().slice(0, 10).replace(/-/g, "");
    try {
      // Padded: the providers can disagree by a day on a fixture's date.
      const pad = ESPN_WINDOW + 3 * DAY;
      const events = await fetchEspnRange(ESPN_SLUGS[code], day(now - pad), day(now + pad));
      const nameOf = new Map(teams.map((t) => [t.id, t.name]));
      const unmatched = nearby
        .map((m) => [nameOf.get(m.homeTeamId), nameOf.get(m.awayTeamId), m.utcDate.slice(0, 10)])
        .filter(([home, away, date]) => !home || !away || !findEspnEvent(events, home, away, date));
      if (unmatched.length > 0) {
        const sample = unmatched.slice(0, 3).map(([home, away]) => `${home} v ${away}`);
        problems.push(`[${code}] ${unmatched.length} of ${nearby.length} matches not found on ESPN, e.g. ${sample.join("; ")}`);
      }
    } catch (err) {
      problems.push(`[${code}] ESPN schedule request failed: ${err.message}`);
    }
  }

  const stuck = matches.filter(
    (m) => ["in-play", "paused"].includes(live[code]?.[m.id]?.status) && age(m) > MAX_MATCH_LENGTH,
  );
  if (stuck.length > 0) problems.push(`[${code}] ${stuck.length} match(es) still live 4h after kickoff`);
}

async function hoursSinceRun(workflow, query) {
  const res = await fetch(
    `https://api.github.com/repos/${REPO}/actions/workflows/${workflow}/runs?per_page=1&${query}`,
    {
      headers: {
        Accept: "application/vnd.github+json",
        ...(process.env.GH_TOKEN ? { Authorization: `Bearer ${process.env.GH_TOKEN}` } : {}),
      },
      signal: AbortSignal.timeout(15000),
    },
  );
  if (!res.ok) throw new Error(`GitHub API ${res.status} for ${workflow}`);
  const [run] = (await res.json()).workflow_runs;
  return run ? (now - Date.parse(run.created_at)) / HOUR : Infinity;
}

const live = await readJson("public/live.json");
await Promise.all(COMPETITIONS.map(({ code }) => checkCompetition(code, live)));

// Caught so a GitHub hiccup can't swallow the data problems found above.
try {
  const workerSilence = await hoursSinceRun("update-live.yml", "event=workflow_dispatch");
  if (workerSilence * HOUR > WORKER_MAX_SILENCE) {
    problems.push(
      `Cloudflare Worker last dispatched ${Math.round(workerSilence)}h ago — live scores are on GitHub's slow cron. ` +
        "Usually an expired GH_TOKEN; see cron-trigger/README.md",
    );
  }
  const dataAge = await hoursSinceRun("update-data.yml", "status=success");
  if (dataAge * HOUR > DATA_MAX_AGE) problems.push(`Update data last succeeded ${Math.round(dataAge)}h ago`);
} catch (err) {
  problems.push(`Couldn't check workflow runs: ${err.message}`);
}

if (problems.length === 0) {
  console.log("Healthy.");
} else {
  for (const problem of problems) console.log(`::error::${problem}`);
  process.exitCode = 1;
}
