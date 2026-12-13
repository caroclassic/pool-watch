import test from "node:test";
import assert from "node:assert/strict";
import * as M from "../js/model.js";
import { indexPlayers } from "../js/players-model.js";

const TZ = "America/Los_Angeles";
const NOW = new Date("2026-10-09T17:00:00Z");           // Fri 1:00 PM ET
const TODAY = "2026-10-09";
const iso = (h, dayOffsetHours = 0) => new Date(+NOW + (h * 3600 + dayOffsetHours) * 1000).toISOString();

const players = indexPlayers({ players: [
  { playerId: "11", short_name: "C. Pulisic", score: 70 },
  { playerId: "12", short_name: "G. Reyna", score: 60 },
  { playerId: "13", short_name: "T. Weah", score: 50 },
  { playerId: "14", short_name: "A. Zed", score: 5 },
  { playerId: "15", short_name: "B. Able", score: 5 },
]});

const pm = (id, side = "home") => ({ playerId: String(id), side });
const match = (id, o = {}) => ({
  matchId: String(id), kickoff_utc: o.ko ?? iso(3), competition: "Premier League",
  home: o.home ?? "Chelsea", away: o.away ?? "Fulham", fixture_kind: o.kind ?? "club",
  status: o.status ?? "scheduled", tier: o.tier ?? null, tier_at_kickoff: o.tak ?? null,
  players_basis: o.basis ?? null, broadcast: o.bc ?? null, pool_players: o.pool ?? [pm(11)],
  ...(o.lx === undefined ? {} : { lineups_expected: o.lx }),
});
const feed = (matches, o = {}) => ({ schema_version: 1, window: { start: TODAY, end: "2026-10-23" },
  tier_thresholds: { enabled: o.tiers ?? true }, matches });
const sfeed = (matches = {}, o = {}) => ({ schema_version: 1, updated_at: o.at ?? iso(0, -60), active: !!o.active, matches });
const ctx = (views, o = {}) => ({ views, dayKey: o.day ?? TODAY, todayKey: TODAY, follows: new Set(o.follows ?? []),
  players, now: o.now ?? NOW, tz: TZ, statusFeed: o.statusFeed ?? sfeed(), staleMinutes: 15, tiersEnabled: o.tiers ?? true });
const view = (mf, sf) => M.mergeFeeds(mf, sf);

test("mergeFeeds: status wins, including an explicit null tier; baseline otherwise", () => {
  const mf = feed([match(1, { tier: "worth_a_look" }), match(2, { tier: "worth_a_look" })]);
  const sf = sfeed({ "1": { status: "live", tier: null, tier_at_kickoff: null, lineups_confirmed: true, participation: { 11: "starts" } } });
  const [a, b] = view(mf, sf);
  assert.equal(a.status, "live"); assert.equal(a.tier, null); assert.equal(a.lineupsConfirmed, true);
  assert.equal(a.participation["11"], "starts");
  assert.equal(b.status, "scheduled"); assert.equal(b.tier, "worth_a_look"); assert.equal(b.lineupsConfirmed, false);
});

test("effectiveTier: frozen value once started; none for postponed or when tiers are off", () => {
  const base = { tier: "worth_a_look", tierAtKickoff: "must_watch" };
  assert.equal(M.effectiveTier({ ...base, status: "scheduled" }, true), "worth_a_look");
  assert.equal(M.effectiveTier({ ...base, status: "live" }, true), "must_watch");
  assert.equal(M.effectiveTier({ ...base, status: "full_time" }, true), "must_watch");
  assert.equal(M.effectiveTier({ tier: "must_watch", tierAtKickoff: null, status: "live" }, true), "must_watch"); // first 30 min
  assert.equal(M.effectiveTier({ ...base, status: "postponed" }, true), null);
  assert.equal(M.effectiveTier({ ...base, status: "scheduled" }, false), null);
});

test("freshness: stale only while a match can be changing", () => {
  const live = { status: "live", kickoffUtc: iso(-1) };
  assert.equal(M.freshness(live, sfeed({}, { at: iso(0, -14 * 60) }), NOW, 15).stale, false);
  assert.equal(M.freshness(live, sfeed({}, { at: iso(0, -16 * 60) }), NOW, 15).stale, true);
  const farFuture = { status: "scheduled", kickoffUtc: iso(30) };
  assert.equal(M.freshness(farFuture, sfeed({}, { at: iso(-5) }), NOW, 15).stale, false);
  const soon = { status: "scheduled", kickoffUtc: iso(1) };               // inside the 90 min lineup window
  assert.equal(M.freshness(soon, sfeed({}, { at: iso(0, -40 * 60) }), NOW, 15).stale, true);
  assert.equal(M.freshness(soon, null, NOW, 15).stale, true);
  assert.equal(M.freshness({ status: "full_time", kickoffUtc: iso(-4) }, null, NOW, 15).stale, false);
});

test("pinning rules", () => {
  const mk = (part, status = "scheduled", pool = [pm(11), pm(12)]) =>
    view(feed([match(1, { pool })]), sfeed({ "1": { status, lineups_confirmed: true, participation: part } }))[0];
  const f = new Set(["11"]);
  assert.equal(M.isPinned(mk({}), f), true);                              // unconfirmed
  assert.equal(M.isPinned(mk({ 11: "starts" }), f), true);
  assert.equal(M.isPinned(mk({ 11: "bench" }), f), true);
  assert.equal(M.isPinned(mk({ 11: "not_in_squad" }), f), false);
  assert.equal(M.isMovedFromPins(mk({ 11: "not_in_squad" }), f), true);
  assert.equal(M.isPinned(mk({ 11: "not_in_squad", 12: "starts" }), new Set(["11", "12"])), true);
  assert.equal(M.isMovedFromPins(mk({ 11: "not_in_squad", 12: "starts" }), new Set(["11", "12"])), false);
  assert.equal(M.isPinned(mk({ 11: "starts" }, "full_time"), f), false);
  assert.equal(M.isPinned(mk({}, "postponed"), f), false);
  assert.equal(M.isPinned(mk({}), new Set()), false);                     // no follows: nothing pinned
});

test("band order and one appearance per match", () => {
  const mf = feed([
    match(1, { ko: iso(1), tier: "worth_a_look", pool: [pm(12)] }),
    match(2, { ko: iso(2), tier: "must_watch", pool: [pm(11)] }),
    match(3, { ko: iso(-1), status: "live", tak: "must_watch", tier: "must_watch", pool: [pm(13)] }),
    match(4, { ko: iso(-4), status: "full_time", pool: [pm(14)] }),
    match(5, { ko: iso(4), pool: [pm(15)] }),
    match(6, { ko: iso(5), status: "postponed", pool: [pm(14)] }),
    match(7, { ko: iso(6), tier: "worth_a_look", pool: [pm(12)] }),
  ]);
  const sf = sfeed({
    "3": { status: "live", tier: "must_watch", tier_at_kickoff: "must_watch", lineups_confirmed: true, participation: {} },
    "4": { status: "full_time", tier: null, tier_at_kickoff: null, lineups_confirmed: true, participation: {} },
  });
  const d = M.buildDay(ctx(view(mf, sf), { statusFeed: sf, follows: ["12"] }));
  const ids = (a) => a.map((c) => c.id);
  assert.deepEqual(ids(d.pinned), ["1", "7"]);          // followed player 12, kickoff order
  assert.deepEqual(ids(d.live), ["3"]);
  assert.deepEqual(ids(d.must), ["2"]);
  assert.deepEqual(ids(d.rest), ["5"]);
  assert.deepEqual(ids(d.disrupted), ["6"]);
  assert.deepEqual(ids(d.earlier), ["4"]);
  const all = [...d.pinned, ...d.live, ...d.must, ...d.rest, ...d.disrupted, ...d.earlier].map((c) => c.id);
  assert.equal(new Set(all).size, all.length); assert.equal(all.length, 7);
});

test("no follows: nothing pinned; Must-watch, then Worth a look, then Also today, each in kickoff order", () => {
  const mf = feed([
    match(1, { ko: iso(1), tier: "worth_a_look" }), match(2, { ko: iso(2), tier: "must_watch" }), match(3, { ko: iso(3) }),
    match(4, { ko: iso(0.5), tier: "worth_a_look" }), match(5, { ko: iso(0.2) })]);
  const d = M.buildDay(ctx(view(mf, sfeed())));
  assert.equal(d.pinned.length, 0);
  assert.deepEqual(d.must.map((c) => c.id), ["2"]);
  assert.deepEqual(d.worth.map((c) => c.id), ["4", "1"]);
  assert.deepEqual(d.rest.map((c) => c.id), ["5", "3"]);
  assert.ok(d.worth.every((c) => c.tier === "worth_a_look"));
});

test("a followed Worth a look match is pinned, not repeated in its band", () => {
  const mf = feed([match(1, { ko: iso(1), tier: "worth_a_look", pool: [pm(11)] }), match(2, { ko: iso(2), tier: "worth_a_look", pool: [pm(12)] })]);
  const d = M.buildDay(ctx(view(mf, sfeed()), { follows: ["11"] }));
  assert.deepEqual(d.pinned.map((c) => c.id), ["1"]);
  assert.deepEqual(d.worth.map((c) => c.id), ["2"]);
});

test("tiers off: no badges, no Must-watch band, no empty copy", () => {
  const mf = feed([match(1, { tier: "must_watch" }), match(2, { tier: "worth_a_look" })], { tiers: false });
  const d = M.buildDay(ctx(view(mf, sfeed()), { tiers: false }));
  assert.equal(d.must.length, 0); assert.equal(d.noMustCopy, null);
  assert.equal(d.worth.length, 0);
  assert.ok(d.rest.every((c) => c.tier === null && c.pips === 0));
});

test("empty Must-watch copy: only with a Worth a look and nothing above it", () => {
  const worthOnly = feed([match(1, { tier: "worth_a_look" })]);
  assert.match(M.buildDay(ctx(view(worthOnly, sfeed()))).noMustCopy, /^No Must-watch matches today\./);
  assert.match(M.buildDay(ctx(view(worthOnly, sfeed()), { day: "2026-10-09", }) ).noMustCopy, /Worth a look below/);
  const none = feed([match(1, { tier: null })]);
  assert.equal(M.buildDay(ctx(view(none, sfeed()))).noMustCopy, null);
  const hasMust = feed([match(1, { tier: "must_watch" }), match(2, { tier: "worth_a_look" })]);
  assert.equal(M.buildDay(ctx(view(hasMust, sfeed()))).noMustCopy, null);
  const emptyDay = M.buildDay(ctx(view(worthOnly, sfeed()), { day: "2026-10-10" }));
  assert.equal(emptyDay.total, 0); assert.equal(emptyDay.noMustCopy, null);
});

test("a live Must-watch match in its own band still counts as 'has Must-watch'", () => {
  const mf = feed([match(1, { ko: iso(-1), status: "live", tak: "must_watch" }), match(2, { tier: "worth_a_look" })]);
  const sf = sfeed({ "1": { status: "live", tier: "must_watch", tier_at_kickoff: "must_watch", lineups_confirmed: true, participation: {} } });
  assert.equal(M.buildDay(ctx(view(mf, sf), { statusFeed: sf })).noMustCopy, null);
});

test("a stale 'live' match is not put in Live now and does not claim LIVE", () => {
  const mf = feed([match(1, { ko: iso(-1), status: "live" })]);
  const sf = sfeed({ "1": { status: "live", tier: null, tier_at_kickoff: null, lineups_confirmed: true, participation: {} } },
                   { at: iso(0, -40 * 60) });
  const d = M.buildDay(ctx(view(mf, sf), { statusFeed: sf }));
  assert.equal(d.live.length, 0);
  assert.equal(d.rest[0].header.kind, "stale");
  assert.match(d.rest[0].header.text, /^Status as of /);
});

test("a competition that rarely gets lineups says so on the card, never 'not posted yet'", () => {
  const h = (m, s) => M.buildDay(ctx(view(feed([m]), s), { statusFeed: s }));
  const first = (d) => [...d.pinned, ...d.live, ...d.must, ...d.rest, ...d.earlier, ...d.disrupted][0].header;
  const early = first(h(match(1, { ko: iso(5), lx: false }), sfeed()));
  assert.deepEqual([early.kind, early.text], ["no_lineups", "Lineups usually unavailable"]);       // said on the card
  const near = first(h(match(1, { ko: iso(0, 30 * 60), lx: false }), sfeed({}, { at: iso(0, -2 * 60) })));
  assert.equal(near.kind, "no_lineups");                                                           // not "Lineup not posted yet"
  const conf = sfeed({ "1": { status: "scheduled", tier: null, tier_at_kickoff: null, lineups_confirmed: true, participation: {} } });
  assert.equal(first(h(match(1, { ko: iso(1), lx: false }), conf)).text, "Lineups confirmed ✓");  // one did arrive: say so
  const live = sfeed({ "1": { status: "live", tier: null, tier_at_kickoff: null, lineups_confirmed: false, participation: {} } }, { at: iso(0, -120) });
  assert.equal(first(h(match(1, { ko: iso(-1), status: "live", lx: false }), live)).kind, "live");
  assert.equal(first(h(match(1, { ko: iso(5) }), sfeed())).kind, "pre");                          // an older feed: as before
  assert.equal(first(h(match(1, { ko: iso(5), lx: true }), sfeed())).kind, "pre");
});

test("header copy across the lifecycle", () => {
  const h = (m, s, o = {}) => M.buildDay(ctx(view(feed([m]), s), { statusFeed: s, ...o }));
  const first = (d) => [...d.pinned, ...d.live, ...d.must, ...d.rest, ...d.earlier, ...d.disrupted][0].header;
  assert.equal(first(h(match(1, { ko: iso(5) }), sfeed())).kind, "pre");
  assert.equal(first(h(match(1, { ko: iso(0, 30 * 60) }), sfeed({}, { at: iso(0, -2 * 60) }))).kind, "waiting");
  assert.match(first(h(match(1, { ko: iso(0, 30 * 60) }), sfeed({}, { at: iso(0, -2 * 60) }))).text, /^Lineup not posted yet · checked /);
  const conf = sfeed({ "1": { status: "scheduled", tier: null, tier_at_kickoff: null, lineups_confirmed: true, participation: {} } });
  assert.equal(first(h(match(1, { ko: iso(1) }), conf)).text, "Lineups confirmed ✓");
  const live = sfeed({ "1": { status: "live", tier: null, tier_at_kickoff: null, lineups_confirmed: true, participation: {} } }, { at: iso(0, -120) });
  const lh = first(h(match(1, { ko: iso(-1), status: "live" }), live));
  assert.equal(lh.kind, "live"); assert.equal(lh.sub, "Updated 2 min ago");
  assert.equal(first(h(match(1, { ko: iso(-4), status: "full_time" }), sfeed({ "1": { status: "full_time", lineups_confirmed: true, participation: {} } }))).text, "Full time");
  assert.equal(first(h(match(1, { status: "postponed" }), sfeed())).text, "Postponed");
  assert.equal(first(h(match(1, { status: "cancelled" }), sfeed())).text, "Cancelled");
});

test("chips: followed first, then relevance; unconfirmed names carry no status word", () => {
  const mf = feed([match(1, { pool: [pm(14), pm(11), pm(13), pm(12), pm(15)] })]);
  const d = M.buildDay(ctx(view(mf, sfeed()), { follows: ["15"] }));
  const c = d.pinned[0];
  assert.deepEqual(c.chips.map((x) => x.playerId), ["15", "11", "12", "13", "14"]);
  assert.ok(c.chips.every((x) => x.word === null));
  assert.equal(c.collapsedCount, 3);
  assert.deepEqual(c.followingNames, ["B. Able"]);
});

test("confirmed participation words", () => {
  const mf = feed([match(1, { pool: [pm(11), pm(12), pm(13)] })]);
  const sf = sfeed({ "1": { status: "scheduled", tier: null, tier_at_kickoff: null, lineups_confirmed: true,
    participation: { 11: "starts", 12: "bench", 13: "not_in_squad" } } });
  const c = M.buildDay(ctx(view(mf, sf), { statusFeed: sf })).rest[0];
  assert.deepEqual(c.chips.map((x) => x.word), ["Starts", "Bench", "Not in squad"]);
});

test("national pool_estimate: at most 8 printable, note shown", () => {
  const pool = Array.from({ length: 40 }, (_, i) => pm(100 + i));
  const c = M.buildDay(ctx(view(feed([match(1, { kind: "national_senior", basis: "pool_estimate", pool })]), sfeed()))).rest[0];
  assert.equal(c.chips.length, 8); assert.equal(c.collapsedCount, 3);
  assert.equal(c.note, "Call-up not announced yet");
  const c2 = M.buildDay(ctx(view(feed([match(1, { pool: pool.slice(0, 12) })]), sfeed()))).rest[0];
  assert.equal(c2.chips.length, 12); assert.equal(c2.note, null);
});

test("Not playing today: reasons", () => {
  const mf = feed([
    match(1, { ko: iso(1), pool: [pm(12)] }),                       // 12 is out
    match(2, { ko: iso(2), pool: [pm(14)] }),                       // 14 postponed
    match(3, { ko: iso(-4), status: "full_time", pool: [pm(15)] }), // 15 already played
  ]);
  mf.matches[1].status = "postponed";
  const sf = sfeed({
    "1": { status: "scheduled", lineups_confirmed: true, participation: { 12: "not_in_squad" } },
    "3": { status: "full_time", lineups_confirmed: true, participation: { 15: "starts" } },
  });
  const d = M.buildDay(ctx(view(mf, sf), { statusFeed: sf, follows: ["11", "12", "14", "15"] }));
  const by = Object.fromEntries(d.notPlaying.map((n) => [n.playerId, n.reason]));
  assert.equal(by["11"], "no match listed");
  assert.equal(by["12"], "not in squad");
  assert.equal(by["14"], "match postponed or cancelled");
  assert.equal(by["15"], undefined);                                  // played: lives in Earlier, not here
  assert.equal(d.pinned.length, 0);
  const moved = [...d.rest].find((c) => c.id === "1");
  assert.equal(moved.movedFromPins, true);
});

test("Still live from yesterday: only on today, only when fresh", () => {
  const mf = feed([match(9, { ko: iso(-20), status: "scheduled" })]);   // Thu 5 PM ET: yesterday's slate
  const sf = sfeed({ "9": { status: "live", tier: null, tier_at_kickoff: null, lineups_confirmed: true, participation: {}, carried_over: true } });
  const v = view(mf, sf);
  assert.equal(M.buildDay(ctx(v, { statusFeed: sf })).stillLive.length, 1);
  assert.equal(M.buildDay(ctx(v, { statusFeed: sf, day: "2026-10-10" })).stillLive.length, 0);
  const stale = sfeed(sf.matches, { at: iso(0, -60 * 60) });
  assert.equal(M.buildDay(ctx(view(mf, stale), { statusFeed: stale })).stillLive.length, 0);
  assert.equal(M.buildDay(ctx(v, { statusFeed: sf })).rest.length + M.buildDay(ctx(v, { statusFeed: sf })).live.length, 0); // not in today's list
});

test("accessible name matches the spec's example", () => {
  const mf = feed([match(1, { tier: "must_watch", pool: [pm(11), pm(12)] })]);
  const sf = sfeed({ "1": { status: "scheduled", tier: "must_watch", tier_at_kickoff: null, lineups_confirmed: true,
    participation: { 11: "starts", 12: "starts" } } });
  const c = M.buildDay(ctx(view(mf, sf), { statusFeed: sf, follows: ["11", "12"] })).pinned[0];
  assert.equal(c.ariaLabel, "Chelsea vs Fulham, Must-watch, lineups confirmed, 2 of your players starting");
});

test("day facts, strip and next-match jump", () => {
  const mf = feed([match(1, { tier: "must_watch" }), match(2, { ko: iso(26) }), match(3, { ko: iso(80), status: "cancelled" }), match(4, { ko: iso(0, 3 * 86400) })]);
  const v = view(mf, sfeed());
  const f = M.dayFacts(v, ctx(v, { follows: ["11"] }));
  assert.equal(f.get(TODAY).total, 1); assert.equal(f.get(TODAY).pins, 1); assert.equal(f.get(TODAY).must, true);
  const days = M.stripDays(TODAY);
  assert.equal(days.length, 18); assert.equal(days[0], "2026-10-06"); assert.equal(days[3], TODAY); assert.equal(days[17], "2026-10-23");
  assert.equal(M.nextMatchDay(v, TODAY), "2026-10-10");
  assert.equal(M.nextMatchDay(v, "2026-10-12"), null);                 // cancelled match does not count
  assert.equal(M.dayGap(mf, "2026-10-08", TODAY), "past");              // before the window: earlier days are not kept
  assert.equal(M.dayGap(mf, "2027-03-01", TODAY), "future");            // after it: not published yet
  assert.equal(M.dayGap(mf, TODAY, TODAY), "none"); assert.equal(M.dayGap({}, "2020-01-01", TODAY), "none");
  assert.equal(M.daysKept({ window: { start: "2026-10-06", end: "2026-10-23" } }, TODAY), 3);      // 3 past days kept
  assert.equal(M.daysKept({ window: { start: TODAY, end: "2026-10-23" } }, TODAY), 0);            // none kept
  assert.equal(M.daysKept({}, TODAY), 0);
  assert.equal(M.inWindow(mf, "2026-10-08"), false); assert.equal(M.inWindow(mf, TODAY), true); assert.equal(M.inWindow({}, "2020-01-01"), true);
});

test("nextMatchFor and followedChanges", () => {
  const mf = feed([match(1, { ko: iso(30), pool: [pm(11)] }), match(2, { ko: iso(200), pool: [pm(11)] }), match(3, { ko: iso(5), pool: [pm(12)] })]);
  const v = view(mf, sfeed());
  assert.equal(M.nextMatchFor(v, "11", NOW, TZ).id, "1");
  assert.equal(M.nextMatchFor(v, "13", NOW, TZ), null);
  const sf2 = sfeed({ "1": { status: "scheduled", lineups_confirmed: true, participation: { 11: "starts" } } });
  const v2 = view(mf, sf2);
  assert.deepEqual(M.followedChanges(v, v2, new Set(["11"]), players), ["C. Pulisic is starting in Chelsea vs Fulham"]);
  assert.deepEqual(M.followedChanges(v, v2, new Set(["12"]), players), []);
  assert.deepEqual(M.followedChanges(v2, v2, new Set(["11"]), players), []);
});

test("overdue 'scheduled' match: probable in Live now (30 min–3 h), then Earlier; confirmed status always wins", () => {
  const day = (ko, status = "scheduled", o = {}) => M.buildDay(ctx(view(feed([match(1, { ko })]),
    sfeed(status === "scheduled" ? {} : { "1": { status, lineups_confirmed: true, participation: {} } })), o));
  // 29 min after kickoff: still the normal pre-match path
  assert.equal(day(iso(0, -29 * 60)).live.length, 0);
  // 31 min: Live now, but never claims LIVE
  const d1 = day(iso(0, -31 * 60));
  assert.equal(d1.live.length, 1);
  assert.equal(d1.live[0].header.kind, "unconfirmed");
  assert.equal(d1.live[0].header.text, "Status not confirmed");   // never "Probably in progress" (2026-12-13)
  // 3 h: Earlier, dimmed, still says status not confirmed
  const d2 = day(iso(-3));
  assert.equal(d2.live.length, 0); assert.equal(d2.earlier.length, 1);
  assert.equal(d2.earlier[0].header.text, "Status not confirmed"); assert.equal(d2.earlier[0].dim, true);
  // a confirmed live match at 3.5 h is NOT dropped; confirmed postponed stays disrupted
  assert.equal(day(iso(-3.5), "live").live.length, 1);
  assert.equal(day(iso(-3.5), "postponed").disrupted.length, 1);
  // a dead status feed must not put an unconfirmed match in Live now
  const stale = day(iso(0, -31 * 60), "scheduled", { statusFeed: sfeed({}, { at: iso(-2) }) });
  assert.equal(stale.live.length, 0); assert.equal(stale.rest[0].header.kind, "stale");
});

test("overdue match and follows: stays pinned while probable, leaves pins at 3 h and the player isn't 'not playing'", () => {
  const mk = (ko) => M.buildDay(ctx(view(feed([match(1, { ko, pool: [pm(11)] })]), sfeed()), { follows: ["11"] }));
  const p = mk(iso(0, -31 * 60));
  assert.equal(p.pinned.length, 1); assert.equal(p.pinned[0].header.kind, "unconfirmed");
  const g = mk(iso(-3));
  assert.equal(g.pinned.length, 0); assert.equal(g.earlier.length, 1); assert.equal(g.notPlaying.length, 0);
});

test("chip order once lineups are out: followed first (unless not in squad), then starters, unconfirmed, bench, not in squad; score within a group", () => {
  // scores: 11=70, 12=60, 13=50, 14=5, 15=5.  Statuses: 11 out of the squad, 12 bench, 13 starts, 14 starts, 15 unconfirmed.
  const mf = feed([match(1, { pool: [pm(11), pm(12), pm(13), pm(14), pm(15)] })]);
  const sf = sfeed({ "1": { status: "scheduled", tier: null, tier_at_kickoff: null, lineups_confirmed: true,
    participation: { 11: "not_in_squad", 12: "bench", 13: "starts", 14: "starts" } } });
  const order = (follows = []) => M.buildDay(ctx(view(mf, sf), { follows })).rest.concat(M.buildDay(ctx(view(mf, sf), { follows })).pinned)[0].chips.map((x) => x.playerId);
  // starters by score (13 then 14), then unconfirmed 15, then bench 12, then the absentee 11 despite his top score
  assert.deepEqual(order(), ["13", "14", "15", "12", "11"]);
  // following the bench player puts him first; following the absentee does NOT (he sorts to the end)
  assert.deepEqual(order(["12"]), ["12", "13", "14", "15", "11"]);
  assert.deepEqual(order(["11"]), ["13", "14", "15", "12", "11"]);
  // the three visible pills on the collapsed card are the people playing, not the not-in-squad star
  assert.deepEqual(order().slice(0, 3), ["13", "14", "15"]);
});

test("chip order before any lineup: unchanged, relevance score order", () => {
  const mf = feed([match(1, { pool: [pm(14), pm(11), pm(13), pm(12)] })]);
  const c = M.buildDay(ctx(view(mf, sfeed()))).rest[0];
  assert.deepEqual(c.chips.map((x) => x.playerId), ["11", "12", "13", "14"]);
});

test("empty-Must-watch copy points the right way: below, above, or nowhere", () => {
  const T = "scheduled";
  const sf = (m) => sfeed(m);
  const day = (mf, o = {}, s = sfeed()) => M.buildDay(ctx(view(mf, s), o));
  // Worth a look in its own band -> "below" (unchanged)
  const below = feed([match(1, { tier: "worth_a_look" })]);
  assert.match(day(below).noMustCopy, /Worth a look below\./);
  // the ONLY Worth a look match is pinned in Your players (the reported case) -> "above", never "below"
  const pinnedOnly = feed([match(1, { tier: "worth_a_look", pool: [pm(11)] }), match(2, { ko: iso(4), pool: [pm(12)] })]);
  const d = day(pinnedOnly, { follows: ["11"] });
  assert.equal(d.worth.length, 0); assert.equal(d.pinned.length, 1);
  assert.match(d.noMustCopy, /^No Must-watch matches today\. Best of the day is Worth a look, shown above\.$/);
  assert.doesNotMatch(d.noMustCopy, /below/);
  // the only Worth a look match is live (Live now sits above too)
  const liveOnly = feed([match(1, { tier: "worth_a_look", ko: iso(-1), status: "live" })]);
  const lf = sf({ "1": { status: "live", tier: "worth_a_look", tier_at_kickoff: "worth_a_look", lineups_confirmed: true, participation: {} } });
  assert.match(day(liveOnly, {}, lf).noMustCopy, /shown above\./);
  // Worth a look in BOTH places -> still "below"
  const both = feed([match(1, { tier: "worth_a_look", pool: [pm(11)] }), match(2, { tier: "worth_a_look", ko: iso(4), pool: [pm(12)] })]);
  assert.match(day(both, { follows: ["11"] }).noMustCopy, /below\./);
  // the only Worth a look match has finished (Earlier, collapsed) -> no message at all
  const finished = feed([match(1, { tier: "worth_a_look", ko: iso(-4), status: "full_time" })]);
  const ff = sf({ "1": { status: "full_time", tier: "worth_a_look", tier_at_kickoff: "worth_a_look", lineups_confirmed: true, participation: {} } });
  assert.equal(day(finished, {}, ff).noMustCopy, null);
  // another day's wording: a pinned Worth a look match on tomorrow's slate says "this day"
  const tomorrow = feed([match(1, { tier: "worth_a_look", ko: iso(30), pool: [pm(11)] })]);
  assert.match(day(tomorrow, { follows: ["11"], day: "2026-10-10" }).noMustCopy, /^No Must-watch matches this day\. Best of the day is Worth a look, shown above\.$/);
});

test("roll-over banner: shows when the remembered today is stale; any route to the real today dismisses it", () => {
  // Page opened on Sat Oct 17; it is now Sun Oct 18.
  assert.equal(M.rolledOver("2026-10-17", "2026-10-17"), false);
  assert.equal(M.rolledOver("2026-10-17", "2026-10-18"), true);
  // viewing another day does not dismiss it (still the old day's page)
  assert.equal(M.nextAnchorToday("2026-10-17", "2026-10-20", "2026-10-18"), "2026-10-17");
  assert.equal(M.nextAnchorToday("2026-10-17", "2026-10-17", "2026-10-18"), "2026-10-17");
  // landing on the new today (Today button / date picker / strip tile / back) acknowledges it
  const anchor = M.nextAnchorToday("2026-10-17", "2026-10-18", "2026-10-18");
  assert.equal(anchor, "2026-10-18");
  assert.equal(M.rolledOver(anchor, "2026-10-18"), false);
  // ...and it stays dismissed while you browse other days afterwards
  const later = M.nextAnchorToday(anchor, "2026-10-25", "2026-10-18");
  assert.equal(M.rolledOver(later, "2026-10-18"), false);
  // a second midnight brings it back
  assert.equal(M.rolledOver(later, "2026-10-19"), true);
});

test("buildDay: same kickoff keeps the feed's order (highest match score first), kickoff still wins", () => {
  // Feed order is what feed.py publishes: kickoff, then score. ids are deliberately out of numeric order.
  const mf = feed([
    match("900", { ko: iso(3), tier: "worth_a_look" }),
    match("100", { ko: iso(3), tier: "worth_a_look" }),
    match("500", { ko: iso(2), tier: "worth_a_look" }),
  ]);
  const d = M.buildDay(ctx(view(mf, sfeed())));
  assert.deepEqual(d.worth.map((c) => c.id), ["500", "900", "100"]);
});

test("a past day shows every finished match in the ordinary bands, undimmed, with how each player's match ended", () => {
  // Two ET days ago: three finished matches (kickoff tiers frozen: must, worth, none) with final participation.
  const D2 = "2026-10-07";
  const ko = (h) => `${D2}T${h}:00:00Z`;
  const mf = feed([
    match(1, { ko: ko("15"), status: "full_time", tak: "must_watch", pool: [pm(11), pm(12)] }),
    match(2, { ko: ko("17"), status: "full_time", tak: "worth_a_look", pool: [pm(13)] }),
    match(3, { ko: ko("19"), status: "full_time", tak: null, pool: [pm(14)] }),
  ]);
  mf.window = { start: D2, end: "2026-10-23" };
  const sf = sfeed({
    "1": { status: "full_time", lineups_confirmed: true, tier_at_kickoff: "must_watch", participation: { 11: "starts", 12: "bench" } },
    "2": { status: "full_time", lineups_confirmed: true, tier_at_kickoff: "worth_a_look", participation: { 13: "not_in_squad" } },
    "3": { status: "full_time", lineups_confirmed: true, tier_at_kickoff: null, participation: { 14: "starts" } },
  });
  const views = view(mf, sf);
  const d = M.buildDay(ctx(views, { day: D2 }));                                  // TODAY is 2026-10-09, so D2 is a past day
  assert.deepEqual(d.earlier, [], "nothing hides under Earlier on a past day");
  assert.deepEqual(d.must.map((c) => c.id), ["1"]); assert.deepEqual(d.worth.map((c) => c.id), ["2"]); assert.deepEqual(d.rest.map((c) => c.id), ["3"]);
  assert.ok([...d.must, ...d.worth, ...d.rest].every((c) => c.dim === false), "past-day cards are not dimmed");
  assert.deepEqual(d.must[0].chips.map((c) => [c.name, c.word]), [["C. Pulisic", "Started"], ["G. Reyna", "Bench"]]);
  assert.equal(d.worth[0].chips[0].word, "Not in squad");
  assert.equal(d.must[0].header.text, "Full time");
});

test("the same finished matches on TODAY's page still go under Earlier, dimmed", () => {
  const mf = feed([match(1, { ko: iso(-4), status: "full_time", tak: "must_watch", pool: [pm(11)] })]);
  const sf = sfeed({ "1": { status: "full_time", lineups_confirmed: true, tier_at_kickoff: "must_watch", participation: { 11: "starts" } } });
  const d = M.buildDay(ctx(view(mf, sf)));
  assert.deepEqual(d.earlier.map((c) => c.id), ["1"]); assert.equal(d.earlier[0].dim, true); assert.deepEqual(d.must, []);
});

test("pageLate: the page is running late only when a match that can be changing has an old status feed", () => {
  const live = (at) => sfeed({ "1": { status: "live", tier: null, tier_at_kickoff: null, lineups_confirmed: true, participation: {} } }, { at });
  const lv = (s) => view(feed([match(1, { ko: iso(-1), status: "live" })]), s);
  assert.equal(M.pageLate(lv(live(iso(0, -20 * 60))), live(iso(0, -20 * 60)), NOW, 15), true);    // 20 min old during a live match
  assert.equal(M.pageLate(lv(live(iso(0, -5 * 60))), live(iso(0, -5 * 60)), NOW, 15), false);     // 5 min old: fine
  const later = sfeed({}, { at: iso(-5) });                                                        // 5 hours old, but...
  assert.equal(M.pageLate(view(feed([match(1, { ko: iso(6) })]), later), later, NOW, 15), false);  // ...nothing is on yet
  const off = sfeed({ "1": { status: "postponed", participation: {} } }, { at: iso(-5) });
  assert.equal(M.pageLate(view(feed([match(1, { ko: iso(0, 10 * 60), status: "postponed" })]), off), off, NOW, 15), false);
  assert.equal(M.pageLate([], null, NOW, 15), false);
});
