import test from "node:test";
import assert from "node:assert/strict";
import * as L from "../js/players-list.js";
import { createStorage, readLegacyFollows } from "../js/storage.js";

const P = (id, name, score, extra = {}) => ({ playerId: String(id), display_name: name, short_name: name, club: "X FC", score, is_prospect: false, ...extra });
const list = L.prepare([
  P(1, "Chris Richards", 100), P(2, "Lucas de la Torre", 60), P(3, "Słonina Gabriel", 12),
  P(4, "Tim Weah", 60), P(5, "Cavan Sullivan", 15, { is_prospect: true, youth_level: "U20" }),
  P(6, "Matt Freese", 60, { club: "Évian" }),
]);

test("fold handles accents and non-decomposing letters", () => {
  assert.equal(L.fold("Słonina Évian Ø"), "slonina evian o");
});
test("surname key keeps particles with the surname", () => {
  assert.equal(L.surnameKey("Lucas de la Torre"), "de la torre lucas");
  assert.equal(L.surnameKey("Chris Richards"), "richards chris");
  assert.equal(L.surnameKey("Pelé"), "pele");
});
test("initials", () => {
  assert.equal(L.initials("Chris Richards"), "CR");
  assert.equal(L.initials("Pelé"), "P");
  assert.equal(L.initials(""), "?");
});
test("relevance sort: ties share a number and keep the feed's order (A-Z in the feed)", () => {
  // the feed publishes ties already A-Z by surname; the page keeps that order
  const fed = L.prepare([
    P(1, "Chris Richards", 100), P(2, "Lucas de la Torre", 60), P(6, "Matt Freese", 60),
    P(4, "Tim Weah", 60), P(3, "Słonina Gabriel", 12),
  ]);
  const out = L.sortPlayers(fed, "rel").map((p) => p.display_name);
  assert.deepEqual(out, ["Chris Richards", "Lucas de la Torre", "Matt Freese", "Tim Weah", "Słonina Gabriel"]);
});
test("relevance sort: a tie the feed ordered by starter credit is not re-sorted A-Z", () => {
  const fed = L.prepare([
    P(1, "Chris Richards", 100), P(2, "Patrick Schulte", 12), P(3, "Sean Johnson", 12), P(4, "Chris Brady", 12),
  ]);
  assert.deepEqual(L.sortPlayers(fed, "rel").map((p) => p.display_name),
    ["Chris Richards", "Patrick Schulte", "Sean Johnson", "Chris Brady"]);
});
test("A-Z sort is by surname", () => {
  const out = L.sortPlayers(list, "az").map((p) => p.display_name);
  assert.equal(out[0], "Lucas de la Torre");   // "de la Torre" sorts under D
  assert.equal(out[out.length - 1], "Tim Weah");
});
test("filters: prospects are exactly the badge wearers; capped prospects are seniors", () => {
  const f = new Set();
  assert.deepEqual(L.visible(list, { filter: "prospects", query: "", sort: "az", follows: f }).map((p) => p.playerId), ["5"]);
  assert.equal(L.visible(list, { filter: "seniors", query: "", sort: "az", follows: f }).length, 5);
});
test("following filter + counts", () => {
  const f = new Set(["1", "5", "99"]);
  assert.deepEqual(L.counts(list, f), { all: 6, seniors: 5, prospects: 1, following: 2 });
  assert.equal(L.visible(list, { filter: "following", query: "", sort: "rel", follows: f }).length, 2);
  assert.deepEqual(L.missingFollows(list, f), ["99"]);
});
test("search: every word, accent-insensitive, name or club", () => {
  const f = new Set();
  const q = (query) => L.visible(list, { filter: "all", query, sort: "az", follows: f }).map((p) => p.playerId);
  assert.deepEqual(q("slonina"), ["3"]);
  assert.deepEqual(q("evian freese"), ["6"]);
  assert.deepEqual(q("torre lucas"), ["2"]);
  assert.deepEqual(q("zzz"), []);
  assert.equal(q("  ").length, 6);
});
test("legacy follows are read, junk is dropped", () => {
  const st = createStorage({ localStorage: null });
  st.set("slate-follows", JSON.stringify([123, "456", "bad id!", null]));
  assert.deepEqual(readLegacyFollows(st), ["123", "456"]);
  st.set("slate-follows", "not json");
  assert.deepEqual(readLegacyFollows(st), []);
});

test("indexPlayers: the feed publishes no number; order becomes an internal ordinal, earlier = higher", async () => {
  const { indexPlayers } = await import("../js/players-model.js");
  const m = indexPlayers({ players: [{ playerId: "1" }, { playerId: "2" }, { playerId: "3" }] });
  assert.ok(m.get("1").score > m.get("2").score && m.get("2").score > m.get("3").score);
});

test("involvementBands: one band per senior tier in feed order; prospects stay inside the surrounding band", () => {
  const P = (id, tier, prospect = false) => ({ playerId: id, tier, is_prospect: prospect });
  const tierOf = (p) => p.tier;
  const rows = [P("a", "Core"), P("b", "Core"), P("p1", null, true), P("c", "Established"), P("p2", null, true), P("d", "Established"), P("e", "In the mix")];
  const bands = L.involvementBands(rows, tierOf);
  assert.deepEqual(bands.map((b) => [b.label, b.rows.map((r) => r.playerId)]),
    [["Core", ["a", "b", "p1"]], ["Established", ["c", "p2", "d"]], ["In the mix", ["e"]]]);
  // prospects ahead of every senior join the first senior's band; a prospects-only list has one unlabelled band
  assert.deepEqual(L.involvementBands([P("p1", null, true), P("a", "Core")], tierOf).map((b) => b.label), ["Core"]);
  assert.deepEqual(L.involvementBands([P("p1", null, true), P("p2", null, true)], tierOf).map((b) => [b.label, b.rows.length]), [[null, 2]]);
  assert.deepEqual(L.involvementBands([], tierOf), []);
});

test("rowTier: a prospect never named to a senior squad says its tier on the third line, once", async () => {
  const { rowTier } = await import("../js/players-model.js");
  const prospect = { is_prospect: true, youth_level: "U21", last_named: null };
  assert.deepEqual(rowTier(prospect, true), { tierInDetails: false, tierLine: true });    // Involvement, inside a band
  assert.deepEqual(rowTier(prospect, false), { tierInDetails: false, tierLine: true });   // A–Z
  // with no youth level ("Prospect · Youth") the same layout (2026-11-29: it kept the old one)
  const noLevel = { is_prospect: true, youth_level: null, last_named: null };
  assert.deepEqual(rowTier(noLevel, true), { tierInDetails: false, tierLine: true });
  assert.deepEqual(rowTier(noLevel, false), { tierInDetails: false, tierLine: true });
  // a prospect already named to a senior squad keeps "Last named"; its tier leads the details line
  const named = { is_prospect: true, youth_level: "U20", last_named: { date: "2026-11-17" } };
  assert.deepEqual(rowTier(named, true), { tierInDetails: true, tierLine: false });
  // seniors: the band heading says it in Involvement; the details line in A–Z
  assert.deepEqual(rowTier({ is_prospect: false, tier: "core" }, true), { tierInDetails: false, tierLine: false });
  assert.deepEqual(rowTier({ is_prospect: false, tier: "core" }, false), { tierInDetails: true, tierLine: false });
});
