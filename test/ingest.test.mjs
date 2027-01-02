import test from "node:test";
import assert from "node:assert/strict";
import { findReissuedIds, hasBothTeams, keepDepartedPlayers, moveReissuedStats, toMatchStatus } from "../scripts/football-data-shared.mjs";
import { findEspnEvent } from "../scripts/espn-shared.mjs";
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
