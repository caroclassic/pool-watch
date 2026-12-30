import test from "node:test";
import assert from "node:assert/strict";
import * as S from "../js/storage.js";
import { POPOVERS } from "../js/copy.js";
import * as P from "../js/players-model.js";

const fakeWin = () => { const m = new Map(); return { localStorage: { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) } }; };
const brokenWin = { get localStorage() { throw new Error("blocked"); } };

test("storage falls back to memory when localStorage is blocked", () => {
  const st = S.createStorage(brokenWin);
  assert.equal(st.persistent, false);
  st.set("a", "1"); assert.equal(st.get("a"), "1"); st.remove("a"); assert.equal(st.get("a"), null);
});

test("follows: add / remove / persist across a reload", () => {
  const win = fakeWin();
  let s = S.createFollowsStore(S.createStorage(win));
  assert.equal(s.count(), 0);
  assert.equal(s.add(11), true); assert.equal(s.add("11"), false); s.add("12");
  assert.deepEqual([...s.ids()].sort(), ["11", "12"]);
  s = S.createFollowsStore(S.createStorage(win));           // "reload"
  assert.deepEqual([...s.ids()].sort(), ["11", "12"]);
  assert.equal(s.remove("11"), true); assert.equal(s.remove("11"), false);
  assert.deepEqual([...S.createFollowsStore(S.createStorage(win)).ids()], ["12"]);
});

test("stored shape is versioned, notify stays false", () => {
  const win = fakeWin(); const st = S.createStorage(win);
  S.createFollowsStore(st, () => new Date("2026-10-09T19:00:00Z")).add("p_001");
  assert.deepEqual(JSON.parse(st.get("sxi.follows")), { v: 1, follows: [{ playerId: "p_001", at: "2026-10-09T19:00:00.000Z", notify: false }] });
});

test("merge and replace", () => {
  const s = S.createFollowsStore(S.createStorage(fakeWin()));
  s.add("1"); s.add("2");
  assert.equal(s.merge(["2", "3", "4"]), 2);
  assert.deepEqual([...s.ids()].sort(), ["1", "2", "3", "4"]);
  s.replace(["9", "9", "8"]);
  assert.deepEqual([...s.ids()].sort(), ["8", "9"]);
});

// Two tabs (or a page the Back button brought back) each hold a copy of the list. Until 2026-12-30 each wrote its whole
// copy over the other's, so a follow made in one tab was lost by the next follow in another.
test("two tabs: a change in one never undoes a change in the other", () => {
  const win = fakeWin(), tab = () => S.createFollowsStore(S.createStorage(win)), saved = () => [...tab().ids()];
  const a = tab(), b = tab();
  a.add("1"); b.add("2");
  assert.deepEqual(saved(), ["1", "2"], "follow in each");
  a.add("3");
  assert.deepEqual(saved(), ["1", "2", "3"], "and back in the first");
  b.remove("1"); a.add("4");
  assert.deepEqual(saved(), ["2", "3", "4"], "an unfollow is not brought back");
  b.merge(["5", "2"]);
  assert.deepEqual(saved(), ["2", "3", "4", "5"], "a share link's Merge");
  a.replace(["9"]);
  assert.deepEqual(saved(), ["9"], "Replace still replaces everything");
});

test("a player already followed in another tab: nothing is doubled, and the page is told", () => {
  const win = fakeWin(), a = S.createFollowsStore(S.createStorage(win)), b = S.createFollowsStore(S.createStorage(win));
  let told = 0; b.subscribe(() => told++);
  a.add("1");
  assert.equal(b.add("1"), false);
  assert.deepEqual([b.count(), told], [1, 1]);
});

test("the page catches up when another tab saves, or when the Back button brings it back", () => {
  const win = fakeWin(), on = {};
  win.addEventListener = (k, fn) => { on[k] = fn; };
  const a = S.createFollowsStore(S.createStorage(win)), b = S.createFollowsStore(S.createStorage(win));
  let told = 0; b.subscribe(() => told++);
  S.keepFollowsFresh(b, win);
  a.add("1");
  on.storage({ key: "sxi.theme" }); assert.equal(b.count(), 0, "another setting is not a follow");
  on.storage({ key: "sxi.follows" }); assert.deepEqual([b.count(), told], [1, 1]);
  on.storage({ key: "sxi.follows" }); assert.equal(told, 1, "nothing new: no redraw");
  a.add("2");
  on.pageshow({ persisted: false }); assert.equal(b.count(), 1);
  on.pageshow({ persisted: true }); assert.equal(b.count(), 2);
});

test("where saving fails, follows made on this page are not dropped by the re-read", () => {
  const win = fakeWin(); let full = false; const set = win.localStorage.setItem;
  win.localStorage.setItem = (k, v) => { if (full) throw new Error("quota"); set(k, v); };
  const s = S.createFollowsStore(S.createStorage(win));
  s.add("1"); full = true; s.add("2"); s.add("3");
  assert.deepEqual([...s.ids()], ["1", "2", "3"]);
  const m = S.createFollowsStore(S.createStorage(brokenWin));
  m.add("1"); m.add("2");
  assert.deepEqual([...m.ids()], ["1", "2"]);
});

test("subscribers are told; a throwing listener does not break saving", () => {
  const s = S.createFollowsStore(S.createStorage(fakeWin()));
  let n = 0; s.subscribe(() => { throw new Error("x"); }); s.subscribe(() => { n += 1; });
  s.add("1"); assert.equal(n, 1); assert.equal(s.count(), 1);
});

test("migrate: garbage, duplicates, bare ids, and a newer version are all safe", () => {
  assert.deepEqual(S.migrate("not json").follows, []);
  assert.deepEqual(S.migrate(null).follows, []);
  assert.deepEqual(S.migrate({ v: 1, follows: [{ playerId: 1 }, { playerId: "1" }, "2", null, {}] }).follows.map((f) => f.playerId), ["1", "2"]);
  const fut = S.migrate({ v: 2, follows: [{ playerId: "5" }] });
  assert.equal(fut.readOnly, true); assert.deepEqual(fut.follows.map((f) => f.playerId), ["5"]);
  const win = fakeWin(); win.localStorage.setItem("sxi.follows", JSON.stringify({ v: 2, follows: [{ playerId: "5" }], extra: 1 }));
  const s = S.createFollowsStore(S.createStorage(win)); s.add("6");
  assert.equal(JSON.parse(win.localStorage.getItem("sxi.follows")).v, 2);       // never overwritten
});

test("share codes round-trip and reject junk", () => {
  const code = S.encodeShare(["11", "p_002", "13"]);
  assert.match(code, /^v1\.[A-Za-z0-9_-]+$/);
  assert.deepEqual(S.decodeShare(code), ["11", "p_002", "13"]);
  assert.deepEqual(S.decodeShare(`  ${code} `), ["11", "p_002", "13"]);
  assert.equal(S.decodeShare("v2.abc"), null);
  assert.equal(S.decodeShare("v1.!!!"), null);
  assert.equal(S.decodeShare("v1." + Buffer.from('{"f":"no"}').toString("base64url")), null);
  assert.deepEqual(S.decodeShare("v1." + Buffer.from('{"f":["ok","<script>","a b"]}').toString("base64url")), ["ok"]);
  assert.deepEqual(S.decodeShare(S.encodeShare([])), []);
  assert.equal(S.decodeShare(undefined), null);
});

test("hash read/write keeps day and follows apart", () => {
  const code = S.encodeShare(["1"]);
  const h = S.buildHash({ d: "2026-10-12", f: code });
  assert.deepEqual(S.parseHash(h), { d: "2026-10-12", f: code });
  assert.equal(S.buildHash({}), "");
  assert.deepEqual(S.parseHash(""), { d: null, f: null });
});

test("an old root-page bookmark (#2026-11-24) still opens that day", () => {
  assert.deepEqual(S.parseHash("#2026-11-24"), { d: "2026-11-24", f: null });
  assert.deepEqual(S.parseHash("2026-11-24"), { d: "2026-11-24", f: null });
  assert.deepEqual(S.parseHash("#2026-11-24x"), { d: null, f: null });   // anything else is not a date
});

test("flags", () => {
  const f = S.createFlags(S.createStorage(fakeWin()));
  assert.equal(f.get("intro"), false); f.set("intro"); assert.equal(f.get("intro"), true);
});

test("players-model: tier labels, descriptors, last-named line", () => {
  assert.equal(P.tierLabel({ tier: "core" }), "Core");
  assert.equal(P.tierLabel({ tier: "in_the_mix" }), "In the mix");
  assert.equal(P.tierLabel({ tier: "contender" }), "Established");               // renamed 2026-11-23; the feed key is unchanged
  assert.equal(POPOVERS.tier_contender, "Firmly in the squad, just below Core.");
  assert.equal(P.tierLabel({ is_prospect: true, youth_level: "U20", tier: "wider_pool" }), "Prospect · U20");
  assert.equal(P.tierPopoverKey({ is_prospect: true, tier: "core" }), "tier_prospect");
  assert.equal(P.tierPopoverKey({ tier: "in_the_mix" }), "tier_in_the_mix");
  assert.equal(P.tierPopoverKey({ tier: "something_new" }), "tier_wider_pool");
  for (const k of ["tier_core", "tier_contender", "tier_in_the_mix", "tier_wider_pool", "tier_prospect"]) assert.ok(POPOVERS[k], `${k} has a popover`);
  assert.match(POPOVERS.tier_prospect, /Youth international/);
  const tierText = ["tier_core", "tier_contender", "tier_in_the_mix", "tier_wider_pool", "tier_prospect"].map((k) => POPOVERS[k]).join(" ");
  assert.ok(!/(appearance|capped|played|caps?\b|last )/i.test(tierText));      // spec 8.1: no squad-history claims
  assert.equal(P.ageLine({ age: 28 }), "Age 28");
  assert.equal(P.ageLine({ age: 16 }), "Age 16");                                // minors are shown (Derek, 2026-10-26)
  for (const bad of [{}, { age: null }, { age: "28" }, { age: 7 }, { age: 99 }, { age: 27.5 }, null]) assert.equal(P.ageLine(bad), null);
  const now = new Date("2026-10-09T12:00:00Z");
  const a = P.lastNamedLine({ last_named: { date: "2025-09-09", competition: "Friendly", opponent: "Japan" } }, now);
  assert.equal(a.text, "Last named: Sep 9, 2025 · Friendly vs Japan"); assert.equal(a.rel, "13 months ago"); assert.equal(a.muted, true);
  assert.equal(P.lastNamedLine({ last_named: { date: "2026-09-01", competition: "Friendly", opponent: null } }, now).muted, false);
  assert.equal(P.lastNamedLine({ last_named: { date: "2026-09-01", competition: "World Cup qualifier", opponent: null } }, now).text, "Last named: Sep 1, 2026 · World Cup qualifier");
  assert.equal(P.lastNamedLine({ last_named: null }, now).text, "Not yet named to a senior squad");
  assert.equal(P.lastNamedLine({ last_named: null, is_prospect: true, youth_level: "U20" }, now).text, "Youth level: U20");
  assert.equal(P.chipName(P.indexPlayers({ players: [{ playerId: 5, short_name: "A. B" }] }), "5"), "A. B");
  assert.equal(P.chipName(new Map(), "9"), "Player 9");
});
