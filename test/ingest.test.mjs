import test from "node:test";
import assert from "node:assert/strict";
import { findReissuedIds, hasBothTeams, keepDepartedPlayers, moveReissuedStats, toMatchStatus } from "../scripts/football-data-shared.mjs";
import { extractEvents, extractPlayers, extractTeamStats } from "../scripts/espn-match.mjs";
import { findEspnEvent } from "../scripts/espn-shared.mjs";
import { matchLineup, mergeMatchStats, rollupSeasonStats } from "../scripts/player-stats.mjs";
import { expectedGoals, HOME_ADVANTAGE } from "../src/data/ratings.ts";

test("extra time and shootouts are live; awarded matches are finished", () => {
  assert.equal(toMatchStatus("EXTRA_TIME"), "in-play");
  assert.equal(toMatchStatus("PENALTY_SHOOTOUT"), "in-play");
  assert.equal(toMatchStatus("AWARDED"), "finished");
  assert.equal(toMatchStatus("TIMED"), "scheduled");
});

test("undrawn ties are recognised", () => {
  assert.equal(hasBothTeams({ homeTeam: { id: null }, awayTeam: { id: 5 } }), false);
  assert.equal(hasBothTeams({ homeTeam: { id: 4 }, awayTeam: { id: 5 } }), true);
});

test("departed players are kept only if they have stats this season", () => {
  const current = [{ id: "1", teamId: "a" }];
  const existing = [{ id: "1", teamId: "a" }, { id: "2", teamId: "a" }, { id: "3", teamId: "a" }, { id: "4", teamId: "a" }];
  const stats = { m1: { 1: {}, 2: {} }, lastSeason: { 3: {} } };
  const out = keepDepartedPlayers(current, existing, stats, [{ id: "m1" }]);
  assert.deepEqual(out, [{ id: "1", teamId: "a" }, { id: "2", teamId: "a", former: true }]);
  // Re-signed: back to a plain squad entry, not duplicated.
  const back = keepDepartedPlayers([...current, { id: "2", teamId: "b" }], out, stats, [{ id: "m1" }]);
  assert.deepEqual(back.filter((p) => p.id === "2"), [{ id: "2", teamId: "b" }]);
});

test("a re-issued player id keeps its stats and isn't treated as a departure", () => {
  const current = [{ id: "9", name: "Guéla Doué", teamId: "a" }];
  const existing = [
    { id: "5", name: "Guela Doue", teamId: "a" }, // same person, retired id
    { id: "6", name: "Guéla Doué", teamId: "b" }, // namesake elsewhere
  ];
  const reissued = findReissuedIds(current, existing, {});
  assert.deepEqual([...reissued], [["5", "9"]]);

  // A changed name counts only while the current player has no stats.
  const hein = [[{ id: "2", name: "Karl Jakob Hein", teamId: "a" }], [{ id: "1", name: "Karl Hein", teamId: "a" }]];
  assert.deepEqual([...findReissuedIds(...hein, { m1: { 1: {} } })], [["1", "2"]]);
  assert.equal(findReissuedIds(...hein, { m1: { 1: {}, 2: {} } }).size, 0);
  // One shared word is never enough.
  const gabriel = [[{ id: "2", name: "Gabriel Jesus", teamId: "a" }], [{ id: "1", name: "Gabriel", teamId: "a" }]];
  assert.equal(findReissuedIds(...gabriel, {}).size, 0);

  // ...unless the birth date agrees: then it's one person under two ids.
  const born = { teamId: "a", dateOfBirth: "2001-07-20" };
  const baena = [[{ id: "2", name: "Alejandro Baena", ...born }], [{ id: "1", name: "Álex Baena", ...born }]];
  assert.deepEqual([...findReissuedIds(...baena, { m1: { 1: {}, 2: {} } })], [["1", "2"]]);
  assert.deepEqual(moveReissuedStats({ m1: { 1: { goals: 0, xg: 1 }, 2: { goals: 1 } } }, new Map([["1", "2"]])), { m1: { 2: { goals: 1, xg: 1 } } });

  const stats = moveReissuedStats({ m1: { 5: { goals: 1 } }, m2: { 5: { goals: 1 }, 9: { goals: 2 } } }, reissued);
  assert.deepEqual(stats, { m1: { 9: { goals: 1 } }, m2: { 9: { goals: 2 } } });
  assert.deepEqual(keepDepartedPlayers(current, existing, stats, [{ id: "m1" }, { id: "m2" }]), current);
});

test("ESPN join resolves the clubs that were missing aliases", () => {
  for (const [ours, espn] of [
    ["RC Deportivo La Coruña", "Deportivo"],
    ["Fenerbahçe SK", "Fenerbahce"],
    ["FK Shakhtar Donetsk", "Shakhtar Donetsk"],
    ["PAE AEK", "AEK Athens"],
    ["ŠK Slovan Bratislava", "Slovan Bratislava"],
  ]) {
    const event = { competitions: [{ competitors: [
      { homeAway: "home", team: { displayName: espn } },
      { homeAway: "away", team: { displayName: "Real Madrid" } },
    ] }] };
    assert.equal(findEspnEvent([event], ours, "Real Madrid CF"), event, ours);
  }
});

test("home advantage shifts goals between sides without adding any", () => {
  const avg = { attack: 1, defense: 1 };
  const model = { leagueAvgGoals: 1.5, ratings: new Map([["h", avg], ["a", avg]]) };
  const xg = expectedGoals(model, "h", "a");
  assert.ok(Math.abs(xg.home / xg.away - HOME_ADVANTAGE) < 1e-9);
  assert.ok(Math.abs(xg.home * xg.away - 1.5 ** 2) < 1e-9);
});

const SIDES = new Map([["1", "home"], ["2", "away"]]);
const clock = (displayValue) => ({ displayValue });

test("timeline: order, own goals, penalties, assists, shootouts", () => {
  const goal = (type, minute, names, team = "1", extra = {}) => ({
    type: { type }, clock: clock(minute), team: { id: team }, scoringPlay: true,
    participants: names.map((displayName) => ({ athlete: { displayName } })), ...extra,
  });
  const events = extractEvents({ keyEvents: [
    goal("goal---header", "46'", ["A", "B"]),
    goal("own-goal", "45'+2'", ["C", "D"], "2"),
    goal("penalty---scored", "45'", ["E"]),
    goal("penalty---scored", "120'", ["F"], "1", { shootout: true }),
    { type: { type: "penalty---saved" }, clock: clock("50'"), team: { id: "1" } },
    { type: { type: "red-card" }, clock: clock("90'"), team: { id: "2" }, participants: [{ athlete: { displayName: "G" } }] },
  ] }, SIDES);
  assert.deepEqual(events, [
    { minute: "45'", teamId: "home", playerName: "E", type: "goal", penalty: true },
    { minute: "45'+2'", teamId: "away", playerName: "C", type: "goal", ownGoal: true },
    { minute: "46'", teamId: "home", playerName: "A", type: "goal", method: "header", assist: "B" },
    { minute: "90'", teamId: "away", playerName: "G", type: "red-card" },
  ]);
});

test("minutes come from line-ups, substitutions and red cards; unused subs aren't appearances", () => {
  const sub = (minute) => ({ substitution: true, clock: clock(minute) });
  const player = (id, fields) => ({ athlete: { id, fullName: id }, stats: [], ...fields });
  const roster = [
    player("full", { starter: true }),
    player("off", { starter: true, subbedOut: true, plays: [sub("60'")] }),
    player("on", { subbedIn: true, plays: [sub("60'")] }),
    player("onAndOff", { subbedIn: true, subbedOut: true, plays: [sub("60'"), sub("80'")] }),
    player("late", { subbedIn: true, plays: [sub("90'+3'")] }),
    player("sentOff", { starter: true }),
    player("unused", {}),
  ];
  const summary = {
    rosters: [{ team: { id: "1" }, roster }],
    keyEvents: [{ type: { type: "red-card" }, clock: clock("30'"), participants: [{ athlete: { id: "sentOff" } }] }],
  };
  const minutes = Object.fromEntries(extractPlayers(summary, SIDES).map((p) => [p.name, p.stats.minutes]));
  assert.deepEqual(minutes, { full: 90, off: 60, on: 30, onAndOff: 20, late: 1, sentOff: 30 });
});

test("team stats need both sides", () => {
  const team = (homeAway, displayValue) => ({ homeAway, statistics: [{ name: "totalShots", displayValue }] });
  assert.deepEqual(extractTeamStats({ boxscore: { teams: [team("home", "7"), team("away", "0")] } }), { home: { shots: 7 }, away: { shots: 0 } });
  assert.equal(extractTeamStats({ boxscore: { teams: [team("home", "7")] } }), undefined);
});

test("players are matched strictly first, and never guessed", () => {
  const match = (names, squad) =>
    matchLineup(names.map((n) => (typeof n === "string" ? { name: n } : n)), squad.map((p, i) => ({ id: String(i), ...p })))
      .map(([, p]) => p?.name);
  assert.deepEqual(match(["Gabriel"], [{ name: "Gabriel Jesus" }, { name: "Gabriel Magalhães" }]), [undefined]);
  // Settling Jesus exactly leaves only one Gabriel.
  assert.deepEqual(match(["Gabriel", "Gabriel Jesus"], [{ name: "Gabriel Jesus" }, { name: "Gabriel Magalhães" }]), ["Gabriel Magalhães", "Gabriel Jesus"]);
  assert.deepEqual(match(["Frederik Ronnow", "Andy Robertson"], [{ name: "Frederik Rønnow" }, { name: "Andrew Robertson" }]), ["Frederik Rønnow", "Andrew Robertson"]);
  const dateOfBirth = "2004-08-05";
  assert.deepEqual(match([{ name: "Gavi", dateOfBirth }], [{ name: "Pablo Gavira", dateOfBirth }]), ["Pablo Gavira"]);
  // Same birthday, different person.
  assert.deepEqual(match([{ name: "Riccardo Ciervo", dateOfBirth }], [{ name: "Ignace Van Der Brempt", dateOfBirth }]), [undefined]);
  assert.deepEqual(match(["Khayal Aliyev"], [{ name: "Xayal Əliyev" }]), ["Xayal Əliyev"]);
  // Two names for one player: the birth date decides, or nobody does.
  const danilo = [{ name: "Danilo", dateOfBirth: "2001-04-29" }];
  assert.deepEqual(match([{ name: "Danilo Pereira", dateOfBirth: "1991-09-09" }, { name: "Danilo Silva", dateOfBirth: "2001-04-29" }], danilo), [undefined, "Danilo"]);
  assert.deepEqual(match(["Danilo Pereira", "Danilo Silva"], danilo), [undefined, undefined]);
  // Same initial and surname, a generation apart.
  assert.deepEqual(match([{ name: "Joel Ward", dateOfBirth: "2007-01-01" }], [{ name: "James Ward", dateOfBirth: "1995-01-01" }]), [undefined]);
  // Current squad before departed players.
  assert.deepEqual(match(["Ander"], [{ name: "Ander Herrera", former: true }, { name: "Ander Barrenetxea" }]), ["Ander Barrenetxea"]);
});

test("ESPN's numbers go over FotMob's, keeping what only FotMob had", () => {
  const squads = new Map([["a", [{ id: "1", name: "Ann Lee" }, { id: "2", name: "Bo Ek" }, { id: "3", name: "Cy Fo" }]]]);
  const existing = { 1: { minutes: 88, goals: 0, xg: 0.4 }, 2: { rating: 6 }, 3: { minutes: 90 } };
  const line = [{ name: "Ann Lee", teamId: "a", stats: { minutes: 90, goals: 1 } }];
  // ESPN's line-up decides who played: 2 and 3 aren't in it.
  assert.deepEqual(mergeMatchStats(line, existing, squads), { 1: { minutes: 90, goals: 1, xg: 0.4 } });
  // A player of a team it gave no line-up for is left alone.
  const merged = mergeMatchStats(line, existing, new Map([["a", [{ id: "1", name: "Ann Lee" }]]]));
  assert.deepEqual(merged, { 1: { minutes: 90, goals: 1, xg: 0.4 }, 3: { minutes: 90 } });

  const [ann, cy] = rollupSeasonStats({ m1: merged, m2: { 1: { minutes: 10, goals: 1 } } }, "2026");
  assert.deepEqual([ann.matchesPlayed, ann.minutes, ann.goals, ann.xg], [2, 100, 2, 0.4]);
  assert.deepEqual([cy.xg, cy.ratedMatches], [null, 0]);
});
