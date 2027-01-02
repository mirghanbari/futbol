import test from "node:test";
import assert from "node:assert/strict";
import { findReissuedIds, hasBothTeams, keepDepartedPlayers, moveReissuedStats, toMatchStatus } from "../scripts/football-data-shared.mjs";
import { extractEvents, extractPlayers, extractTeamStats } from "../scripts/espn-match.mjs";
import { findEspnEvent, usableBirthDates } from "../scripts/espn-shared.mjs";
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
  assert.deepEqual([...findReissuedIds(...baena, { m1: { 1: {} }, m2: { 2: {} } })], [["1", "2"]]);
  assert.equal(findReissuedIds(...baena, { m1: { 1: {}, 2: {} } }).size, 0); // played together
  const twins = [[{ id: "2", name: "Josh Ray", ...born }], [{ id: "1", name: "Jacob Ray", ...born }]];
  assert.equal(findReissuedIds(...twins, { m1: { 1: {} }, m2: { 2: {} } }).size, 0);
  const fake = { teamId: "a", dateOfBirth: "2025-06-30" };
  assert.equal(findReissuedIds([{ id: "2", name: "José Silva", ...fake }], [{ id: "1", name: "João Silva", ...fake }], { m1: { 1: {} }, m2: { 2: {} } }).size, 0);
  assert.deepEqual(moveReissuedStats({ m1: { 1: { goals: 0, xg: 1 }, 2: { goals: 1 } } }, new Map([["1", "2"]])), { m1: { 2: { goals: 1, xg: 1 } } });

  // A new signing isn't a departed namesake under a new id.
  for (const name of ["Danilo", "Danilo Silva"]) {
    const danilos = (from, to) => [[{ id: "2", name, teamId: "a", dateOfBirth: to }], [{ id: "1", name, teamId: "a", dateOfBirth: from }]];
    assert.equal(findReissuedIds(...danilos("1991-07-15", "2001-04-29"), { m1: { 1: {} } }).size, 0, name);
    assert.equal(findReissuedIds(...danilos(null, null), { m1: { 1: {}, 2: {} } }).size, 0, name);
    assert.deepEqual([...findReissuedIds(...danilos("2025-06-30", "2001-04-29"), { m1: { 1: {} } })], [["1", "2"]], name);
  }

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
    player("listedTwice", { subbedIn: true, plays: [sub("87'"), sub("87'")] }),
    player("offAndBack", { starter: true, subbedOut: true, subbedIn: true, plays: [sub("25'"), sub("81'")] }),
    player("unused", {}),
  ];
  const summary = {
    rosters: [{ team: { id: "1" }, roster }],
    keyEvents: [{ type: { type: "red-card" }, clock: clock("30'"), participants: [{ athlete: { id: "sentOff" } }] }],
  };
  const minutes = Object.fromEntries(extractPlayers(summary, SIDES).map((p) => [p.name, p.stats.minutes]));
  assert.deepEqual(minutes, { full: 90, off: 60, on: 30, onAndOff: 20, late: 1, sentOff: 30, listedTwice: 3, offAndBack: 34 });
});

test("team stats need both sides", () => {
  const team = (homeAway, displayValue) => ({ homeAway, statistics: [{ name: "totalShots", displayValue }] });
  assert.deepEqual(extractTeamStats({ boxscore: { teams: [team("home", "7"), team("away", "0")] } }), { home: { shots: 7 }, away: { shots: 0 } });
  assert.equal(extractTeamStats({ boxscore: { teams: [team("home", "7")] } }), undefined);
  assert.equal(extractTeamStats({ boxscore: { teams: [team("home", "0"), team("away", "0")] } }), undefined);
});

test("players are matched strictly first, and never guessed", () => {
  const match = (names, squad) =>
    matchLineup(names.map((n) => (typeof n === "string" ? { name: n } : n)), squad.map((p, i) => ({ id: String(i), ...p })))
      .map(([, p]) => p?.name);
  assert.deepEqual(match(["Gabriel"], [{ name: "Gabriel Jesus" }, { name: "Gabriel Magalhães" }]), [undefined]);
  // Settling Jesus exactly leaves only one Gabriel.
  const magalhaes = { name: "Gabriel Magalhães", dateOfBirth: "1997-12-19" };
  const jesus = { name: "Gabriel Jesus", dateOfBirth: "1997-04-03" };
  const short = { name: "Gabriel", dateOfBirth: "1997-12-19" };
  assert.deepEqual(match([short, jesus], [jesus, magalhaes]), ["Gabriel Magalhães", "Gabriel Jesus"]);
  assert.deepEqual(match(
    ["Frederik Ronnow", { name: "Andy Robertson", dateOfBirth: "1994-03-11" }],
    [{ name: "Frederik Rønnow" }, { name: "Andrew Robertson", dateOfBirth: "1994-03-11" }],
  ), ["Frederik Rønnow", "Andrew Robertson"]);
  const dateOfBirth = "2004-08-05";
  assert.deepEqual(match([{ name: "Gavi", dateOfBirth }], [{ name: "Pablo Gavira", dateOfBirth }]), ["Pablo Gavira"]);
  assert.deepEqual(match([{ name: "Mousa Al-Tamari", dateOfBirth }], [{ name: "Musa Al Taamari", dateOfBirth }]), ["Musa Al Taamari"]);
  // Same birthday, different person.
  assert.deepEqual(match([{ name: "Riccardo Ciervo", dateOfBirth }], [{ name: "Ignace Van Der Brempt", dateOfBirth }]), [undefined]);
  // A made-up birth date is no evidence either way.
  assert.deepEqual(match([{ name: "Jacobo Ortega Conde", dateOfBirth: "2006-05-29" }], [{ name: "Jacobo Ortega", dateOfBirth: "2025-06-30" }]), ["Jacobo Ortega"]);
  // One shared word needs the right age behind it; two don't.
  assert.deepEqual(match(["Danilo Pereira"], [{ name: "Danilo", dateOfBirth: "2001-04-29" }]), [undefined]);
  assert.deepEqual(match([{ name: "Gabriel Martinelli", dateOfBirth: "2001-06-18" }], [{ name: "Martinelli", dateOfBirth: "2001-06-18" }]), ["Martinelli"]);
  // Two names for one player: the birth date decides, or nobody does.
  const danilo = [{ name: "Danilo", dateOfBirth: "2001-04-29" }];
  assert.deepEqual(match([{ name: "Danilo Pereira", dateOfBirth: "1991-09-09" }, { name: "Danilo Silva", dateOfBirth: "2001-04-29" }], danilo), [undefined, "Danilo"]);
  assert.deepEqual(match(["Danilo Pereira", "Danilo Silva"], danilo), [undefined, undefined]);
  // Same initial and surname, a generation apart.
  assert.deepEqual(match([{ name: "Joel Ward", dateOfBirth: "2007-01-01" }], [{ name: "James Ward", dateOfBirth: "1995-01-01" }]), [undefined]);
  // Initial and surname need birth dates behind them.
  assert.deepEqual(match(["João Silva"], [{ name: "José Silva" }]), [undefined]);
  // Current squad before departed players.
  assert.deepEqual(match(["Ander Herrera Ruiz"], [{ name: "Herrera Ruiz", former: true }, { name: "Ander Herrera" }]), ["Ander Herrera"]);
});

test("ESPN's numbers go over FotMob's, keeping what only FotMob had", () => {
  const ann = { id: "1", name: "Ann Lee", teamId: "a" };
  const bo = { id: "2", name: "Bo Ek", teamId: "a" };
  const cy = { id: "3", name: "Cy Fo", teamId: "b" };
  const entry = (espnId, name, teamId, stats) => ({ espnId, name, teamId, stats });
  const existing = { 1: { minutes: 88, goals: 0, xg: 0.4 }, 2: { rating: 6 }, 3: { minutes: 90 } };
  const annPlayed = entry("e1", "Ann Lee", "a", { minutes: 90, goals: 1 });

  // Both line-ups full and accounted for, so Cy, who isn't in them, didn't play.
  const squad = ["a", "b"].flatMap((teamId) =>
    [..."qrstuvwxyz"].map((c) => ({ id: teamId + c, name: `${teamId}${c} Player`, teamId })),
  );
  const di = { id: "4", name: "Di Ho", teamId: "b" };
  const played = [...squad, di].map((p) => entry(`e${p.id}`, p.name, p.teamId, { minutes: 90 }));
  const players = [ann, bo, cy, di, ...squad];
  const full = mergeMatchStats([annPlayed, ...played], existing, players, new Map());
  assert.deepEqual([full[1].xg, full[3], Object.keys(full).length], [0.4, undefined, 22]);
  // A line-up with players missing says nothing about who didn't play.
  assert.deepEqual(mergeMatchStats([annPlayed, ...played.slice(0, -1)], existing, players, new Map())[3], { minutes: 90 });
  // With a name left over, Cy may be that person and stays. Bo never played.
  const missed = [];
  const merged = mergeMatchStats([annPlayed, entry("e9", "Zed Um", "b", { minutes: 90 })], existing, [ann, bo, cy], new Map(), (e) => missed.push(e.name));
  assert.deepEqual(merged, { 1: { minutes: 90, goals: 1, xg: 0.4 }, 3: { minutes: 90 } });
  assert.deepEqual(missed, ["Zed Um"]);

  const [annTotal, cyTotal] = rollupSeasonStats({ m1: merged, m2: { 1: { minutes: 10, goals: 1 } } }, "2026");
  assert.deepEqual([annTotal.matchesPlayed, annTotal.minutes, annTotal.goals, annTotal.xg], [2, 100, 2, 0.4]);
  assert.deepEqual([cyTotal.xg, cyTotal.ratedMatches, cyTotal.yellowCards], [null, 0, null]);
});

test("birth dates can't tell twins apart", () => {
  const athlete = (id, displayName, dateOfBirth) => ({ id, displayName, dateOfBirth });
  const born = "2001-06-17T07:00Z";
  assert.deepEqual(
    usableBirthDates([athlete(1, "Ed Timber", born), athlete(2, "Al Timber", born), athlete(3, "Someone Else", born), athlete(4, "No Date")]),
    [["3", "2001-06-17"]],
  );
});

test("a player once matched is still recognised after a transfer or a lost birth date", () => {
  const born = "2000-05-05";
  const links = new Map();
  const line = (dateOfBirth) => [{ espnId: "e1", name: "Gavi", dateOfBirth, teamId: "a", stats: { minutes: 90, goals: 1 } }];
  const gavi = { id: "1", name: "Pablo Gavira", dateOfBirth: born, teamId: "a" };
  const first = mergeMatchStats(line(born), {}, [gavi], links);
  assert.deepEqual(first, { 1: { minutes: 90, goals: 1 } });
  assert.deepEqual(mergeMatchStats(line(undefined), first, [{ ...gavi, teamId: "b" }], links), first);

  // Moved club before ever being linked, but on file for this match.
  const moved = { id: "2", name: "Enzo Fer", teamId: "z" };
  const enzo = [{ espnId: "e2", name: "Enzo Fer", teamId: "a", stats: { minutes: 80, yellowCards: 1 } }];
  assert.deepEqual(mergeMatchStats(enzo, { 2: { minutes: 79, rating: 7 } }, [moved], new Map()), { 2: { minutes: 80, rating: 7, yellowCards: 1 } });
  // Never the opponents' player, even if one is on file.
  const pedros = [
    { espnId: "e5", name: "Pedro", teamId: "a", stats: { minutes: 90 } },
    { espnId: "e6", name: "Somebody Else", teamId: "b", stats: { minutes: 90 } },
  ];
  const onFile = { 3: { minutes: 90, goals: 2 } };
  assert.deepEqual(mergeMatchStats(pedros, onFile, [{ id: "3", name: "Pedro", teamId: "b" }], new Map()), onFile);
  // Not on file: a namesake at another club isn't enough without the birth date.
  assert.deepEqual(mergeMatchStats(enzo, {}, [moved], new Map()), {});
  const dated = enzo.map((e) => ({ ...e, dateOfBirth: born }));
  assert.deepEqual(mergeMatchStats(dated, {}, [{ ...moved, dateOfBirth: "1999-01-01" }], new Map()), {});
  assert.deepEqual(mergeMatchStats(dated, {}, [{ ...moved, dateOfBirth: born }], new Map()), { 2: enzo[0].stats });
});

test("a new signing doesn't inherit a departed namesake's stats", () => {
  const line = (dateOfBirth) => [{ espnId: "e1", name: "Danilo", dateOfBirth, teamId: "a", stats: { minutes: 90, goals: 2 } }];
  const old = { id: "1", name: "Danilo", teamId: "a", dateOfBirth: "1991-07-15", former: true };
  const signing = { id: "2", name: "Danilo", teamId: "a", dateOfBirth: "2001-04-29" };
  for (const born of ["1991-07-15", undefined]) {
    const links = new Map([["e1", "1"]]);
    assert.deepEqual(mergeMatchStats(line(born), { 1: { minutes: 90, goals: 2 } }, [old, signing], links), { 1: { minutes: 90, goals: 2 } });
    assert.equal(links.get("e1"), "1");
  }
  // A loose link survives too, if the newcomer is clearly the wrong age.
  const links = new Map([["e1", "1"]]);
  mergeMatchStats(line("1991-07-15"), {}, [{ ...old, name: "Danilo Luiz" }, signing], links);
  assert.equal(links.get("e1"), "1");
});

test("the right player takes over from one matched by mistake", () => {
  const links = new Map([["e1", "1"]]);
  const before = new Map(links);
  const wrong = { id: "1", name: "Gabriel", teamId: "a" };
  const right = { id: "2", name: "Gabriel Costa", teamId: "a" };
  const line = [{ espnId: "e1", name: "Gabriel Costa", teamId: "a", stats: { minutes: 90, goals: 2 } }];
  assert.deepEqual(mergeMatchStats(line, { 1: { minutes: 90, goals: 2 } }, [wrong, right], links), { 2: { minutes: 90, goals: 2 } });
  assert.equal(links.get("e1"), "2");
  // FotMob's numbers go with them: they can't be fetched again.
  assert.deepEqual(mergeMatchStats(line, { 1: { minutes: 88, goals: 2, xg: 0.6 } }, [wrong, right], new Map([["e1", "1"]])), { 2: { minutes: 90, goals: 2, xg: 0.6 } });
  // The ingest merges twice; the second pass has to reach the same answer.
  assert.deepEqual(mergeMatchStats(line, { 1: { minutes: 90, goals: 2 } }, [wrong, right], links, undefined, before), { 2: { minutes: 90, goals: 2 } });
});
