// model.js — pure view-model for the Matches page. No DOM, no fetch, no clock
// (callers pass `now`). Everything here is covered by tests/model.test.mjs.
//
// Spec map:
//   §4   tiers: fixed levels, effective tier at each status
//   §5   card hierarchy and status lifecycle
//   §6   pinning, "Not playing today", "Moved from your pins"
//   §7   day membership by ET date, empty days
//   dec 12  band order: pinned → Live now → Must-watch → Worth a look → Also today
//           (each in kickoff order) → postponed/cancelled → Earlier (finished).
//           Amended 2026-10-10: the spec left Worth a look inline with the rest;
//           it now has its own band, and the unbadged remainder is "Also today".

import { etDateKey, localTime, relativeMinutes, kickoffDisplay, addDays, daysBetween } from "./time.js";
import { chipName } from "./players-model.js";
import { LINEUPS_UNAVAILABLE } from "./copy.js";

export const LIVE_LEAD_MIN = 90;      // lineup window opens this long before kickoff
export const LIVE_TAIL_HOURS = 4;     // a match can be in play this long after kickoff
export const LINEUP_USUAL_MIN = 30;   // lineups usually post about 30 min before kickoff
export const OVERDUE_MIN = 30;        // still "scheduled" this long after kickoff = status unknown, probably playing
export const DROP_HOURS = 3;          // ...and this long after, it leaves the day's main list for Earlier
export const COLLAPSED_CHIPS = 3;
export const POOL_ESTIMATE_MAX = 8;

export const TIER_WORD = { must_watch: "Must-watch", worth_a_look: "Worth a look" };
export const TIER_PIPS = { must_watch: 3, worth_a_look: 2 };
const PART_WORD = { starts: "Starts", bench: "Bench", not_in_squad: "Not in squad" };
// From kickoff the lineup fact is past tense (decided 2026-11-24): true in every competition, with or without live data.
const STARTED = "Started";
const kickedOff = (v) => v.status === "live" || v.status === "full_time";
// status.json `phase` (FEED_CONTRACT): which part of the match, never a minute. Shown next to LIVE, or after
// "Full time" when it went beyond 90 minutes. [on screen, spoken]. Anything else is ignored.
const LIVE_PHASE = {
  first_half: ["1st half", "first half"], half_time: ["Half-time", "half-time"], second_half: ["2nd half", "second half"],
  extra_time: ["Extra time", "extra time"], extra_time_break: ["ET break", "extra-time break"],
  penalties: ["Penalties", "penalties"], interrupted: ["Interrupted", "interrupted"], suspended: ["Suspended", "suspended"],
};
const END_PHASE = { after_extra_time: "after extra time", after_penalties: "on penalties" };
const DISRUPTED = new Set(["postponed", "cancelled"]);
// Live on-pitch states (status.json `live_states`): the word shown, and the lineup status each one
// can follow. A live state is only ever a change to a confirmed lineup status.
export const LIVE_WORD = { subbed_on: "Subbed on", subbed_off: "Subbed off", sent_off: "Sent off" };
const LIVE_FOLLOWS = { subbed_on: ["bench"], subbed_off: ["starts", "bench"], sent_off: ["starts", "bench"] };
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// ── merge ───────────────────────────────────────────────────────────────────

/** matches.json (schedule) + status.json (volatile) → one flat view per match. */
export function mergeFeeds(matchesFeed, statusFeed) {
  const sm = (statusFeed && statusFeed.matches) || {};
  return ((matchesFeed && matchesFeed.matches) || []).map((m, idx) => {
    const s = sm[m.matchId];
    const has = (k) => s && Object.prototype.hasOwnProperty.call(s, k);
    return {
      id: String(m.matchId),
      order: idx,                       // position in matches.json: kickoff, then highest match score first
      kickoffUtc: m.kickoff_utc,
      etDay: etDateKey(m.kickoff_utc),
      competition: m.competition,
      home: m.home,
      away: m.away,
      fixtureKind: m.fixture_kind,
      broadcast: broadcastView(m.broadcast),
      playersBasis: m.players_basis || null,
      status: s ? s.status : m.status,
      tier: has("tier") ? s.tier : m.tier,
      tierAtKickoff: has("tier_at_kickoff") ? s.tier_at_kickoff : m.tier_at_kickoff,
      lineupsConfirmed: s ? !!s.lineups_confirmed : false,
      // false only when the feed says this competition rarely gets lineups; absent (an older feed) means expected
      lineupsExpected: m.lineups_expected !== false,
      participation: (s && s.participation) || {},
      // Present only for a live match in a league whose live updates are published; null means "no live data",
      // and the card is then exactly what it was before live states existed.
      liveStates: s && s.live_states && typeof s.live_states === "object" && !Array.isArray(s.live_states) ? s.live_states : null,
      liveTier: has("live_tier") ? s.live_tier : undefined,
      tierPeak: has("tier_peak") ? s.tier_peak : undefined,   // a finished match: the highest tier it reached
      phase: has("phase") && typeof s.phase === "string" ? s.phase : null,   // "second_half", "after_penalties"...
      carried: !!(s && s.carried_over),
      poolPlayers: m.pool_players || [],
    };
  });
}

/**
 * Where to watch one match, from matches.json `broadcast`:
 *   { primary, providers }   the match's own listing: every provider, and the ONE the card names
 *   a string                 the older feed: shown exactly as it is
 * Anything else, or a listing with no usable names, is "no listing" and the card shows nothing (it never says a
 * match isn't on anywhere). `more` is how many providers sit behind the link: the others ("+ N more"; 0 = no
 * link). A listing with no primary (the feed sends that for senior national matches, for now), or one naming
 * something that is not in its own list, is never guessed at: the card shows the "Where to watch" link alone
 * with every provider behind it.
 */
export function broadcastView(b) {
  if (typeof b === "string") return b.trim() ? { text: b, primary: null, providers: [], more: 0 } : null;
  if (!b || typeof b !== "object" || !Array.isArray(b.providers)) return null;
  const providers = [...new Set(b.providers.filter((x) => typeof x === "string" && x.trim()))];
  if (!providers.length) return null;
  const primary = typeof b.primary === "string" && providers.includes(b.primary) ? b.primary : null;
  return { text: null, primary, providers, more: primary ? providers.length - 1 : providers.length };
}

export const tiersEnabled = (matchesFeed) =>
  !!(matchesFeed && matchesFeed.tier_thresholds && matchesFeed.tier_thresholds.enabled);

const TIER_RANK = { must_watch: 2, worth_a_look: 1 };
const higherTier = (a, b) => ((TIER_RANK[a] || 0) >= (TIER_RANK[b] || 0) ? a : b) ?? null;

/**
 * The tier a card shows: frozen value once the match has started (spec §4).
 * `liveOk` (the caller is drawing a card and has checked the status feed is fresh):
 *   - a live match that carries a live tier shows that instead, so the badge follows who is on the pitch;
 *   - a finished match that carries a peak tier shows the higher of that and its kickoff tier.
 * The frozen kickoff tier itself is never changed, anything unexpected falls back to it, and callers that
 * do not pass `liveOk` (the day strip) always get the kickoff tier.
 */
export function effectiveTier(v, enabled, liveOk = false) {
  if (!enabled || DISRUPTED.has(v.status)) return null;
  const known = (t) => t === null || own(TIER_WORD, t);
  if (v.status === "live" && liveOk && v.liveStates && v.liveTier !== undefined && known(v.liveTier)) return v.liveTier;
  if (v.status === "live" || v.status === "full_time") {
    const kick = v.tierAtKickoff ?? v.tier ?? null;
    return v.status === "full_time" && liveOk && v.tierPeak !== undefined && known(v.tierPeak) ? higherTier(v.tierPeak, kick) : kick;
  }
  return v.tier ?? null;
}

// ── freshness (spec §5.2 "Poll stale") ──────────────────────────────────────

/** The whole page is running late: some match that can be changing right now (live, or inside its lineup window)
 *  has a status feed older than `staleMinutes`. The same rule as a card's "Status as of" (freshness below), so the
 *  page banner and the cards never disagree. Postponed / cancelled matches do not count. */
export function pageLate(views, statusFeed, now, staleMinutes) {
  return (views || []).some((v) => !DISRUPTED.has(v.status) && freshness(v, statusFeed, now, staleMinutes).stale);
}

/**
 * Is the status feed too old to trust for this match? Only matters while the
 * match can be changing. A dead poller must never show a false "Live".
 */
export function freshness(v, statusFeed, now, staleMinutes) {
  const t = +now;
  const ko = Date.parse(v.kickoffUtc);
  const movable = v.status === "live" ||
    (v.status === "scheduled" && t >= ko - LIVE_LEAD_MIN * 60000 && t <= ko + LIVE_TAIL_HOURS * 3600000);
  const asOf = (statusFeed && statusFeed.updated_at) || null;
  if (!movable) return { stale: false, asOf };
  if (!asOf) return { stale: true, asOf: null };
  return { stale: t - Date.parse(asOf) > staleMinutes * 60000, asOf };
}

/**
 * A match the feed still calls "scheduled" well after kickoff. The poller
 * missing a match must not read as "lineup not posted yet" for hours, so the
 * clock decides what to show — but it never claims LIVE, because we don't know.
 *   "probable" — OVERDUE_MIN..DROP_HOURS after kickoff: shown in Live now, "status not confirmed"
 *   "dropped"  — beyond DROP_HOURS: shown under Earlier
 * Any confirmed status (live / full_time / postponed / cancelled) overrides this.
 */
export function overdueState(v, now) {
  if (v.status !== "scheduled" || !now) return null;
  const mins = (+now - Date.parse(v.kickoffUtc)) / 60000;
  if (mins >= DROP_HOURS * 60) return "dropped";
  if (mins >= OVERDUE_MIN) return "probable";
  return null;
}

// ── pinning ─────────────────────────────────────────────────────────────────

const part = (v, id) => v.participation[String(id)] ?? null;

/**
 * The live state to show for one player, or null. On a live match (only from a fresh status feed) it is
 * where he is now; on a finished match it is the word he ended on. Only one of the three known words,
 * and only where it follows from his lineup status. Anything else (no live data, a stale feed, a word
 * this page does not know) is null, and he keeps his lineup pill.
 */
export function liveState(v, id, stale = false) {
  if (!v.liveStates || !(v.status === "full_time" || (v.status === "live" && !stale))) return null;
  const s = v.liveStates[String(id)];
  return typeof s === "string" && own(LIVE_FOLLOWS, s) && LIVE_FOLLOWS[s].includes(part(v, id)) ? s : null;
}

/** A followed player is in this match and not confirmed out. */
function followedIn(v, follows) {
  return v.poolPlayers.filter((p) => follows.has(p.playerId) && part(v, p.playerId) !== "not_in_squad");
}

export function isPinned(v, follows, now) {
  if (!follows.size) return false;
  if (v.status === "full_time" || DISRUPTED.has(v.status)) return false;
  if (overdueState(v, now) === "dropped") return false;
  return followedIn(v, follows).length > 0;
}

/** A followed player was confirmed out, and nobody else you follow keeps the match pinned. */
export function isMovedFromPins(v, follows, now) {
  if (!follows.size || v.status === "full_time" || DISRUPTED.has(v.status)) return false;
  if (overdueState(v, now) === "dropped") return false;
  const out = v.poolPlayers.some((p) => follows.has(p.playerId) && part(v, p.playerId) === "not_in_squad");
  return out && !isPinned(v, follows, now);
}

// ── cards ───────────────────────────────────────────────────────────────────

// Once lineups are out, who is actually playing leads. Players with no status yet
// (the other team's lineup hasn't posted, or the match is pre-lineup) sit between
// starters and the bench: they are still expected to play. With no statuses at all
// every player is in the same group and the order is the old one: relevance score.
const PART_GROUP = { starts: 0, bench: 2, not_in_squad: 4 };       // no status = 1; taken off or sent off = 3

/**
 * Pill order: a followed player first (unless he is not in the squad, then he
 * sorts to the end with the other absentees), then starters, unconfirmed,
 * bench, not in squad; within a group by relevance score, then name.
 * During a live match with live states: on the pitch (a starter still on, or a
 * substitute who came on), then unconfirmed, the bench, players taken off or sent
 * off, and not in squad last. A followed player who went off still leads.
 */
export function orderedPool(v, follows, players, stale = false) {
  const score = (id) => (players.get(String(id)) || {}).score ?? 0;
  const group = (id) => {
    const live = v.status === "live" ? liveState(v, id, stale) : null;   // the live order is for live matches only
    if (live === "subbed_on") return 0;
    if (live) return 3;
    return PART_GROUP[part(v, id)] ?? 1;
  };
  const lead = (id) => follows.has(id) && group(id) < 4;           // followed, and not known to be out
  return [...v.poolPlayers].sort((a, b) =>
    (lead(b.playerId) - lead(a.playerId)) ||
    (group(a.playerId) - group(b.playerId)) ||
    (score(b.playerId) - score(a.playerId)) ||
    chipName(players, a.playerId).localeCompare(chipName(players, b.playerId)));
}

function statusHeader(v, fresh, now, tz) {
  if (v.status === "postponed") return { kind: "postponed", text: "Postponed" };
  if (v.status === "cancelled") return { kind: "cancelled", text: "Cancelled" };
  if (v.status === "full_time") {
    const end = own(END_PHASE, v.phase) ? END_PHASE[v.phase] : null;   // final: needs no freshness
    return { kind: "full_time", text: end ? `Full time · ${end}` : "Full time", spoken: end ? `full time, ${end}` : "full time" };
  }
  const asOfTime = fresh.asOf ? localTime(fresh.asOf, tz) : null;
  if (fresh.stale) {
    return { kind: "stale", text: asOfTime ? `Status as of ${asOfTime}` : "Status not available" };
  }
  if (v.status === "live") {
    const ph = own(LIVE_PHASE, v.phase) ? LIVE_PHASE[v.phase] : null;   // only here: a stale feed shows no phase
    return { kind: "live", text: ph ? `LIVE · ${ph[0]}` : "LIVE", spoken: ph ? `live, ${ph[1]}` : "live",
             sub: fresh.asOf ? `Updated ${relativeMinutes(fresh.asOf, now)}` : null };
  }
  const od = overdueState(v, now);
  if (od) {
    // One wording for both stages (2026-12-13): "Probably in progress" claimed play the feed had not confirmed,
    // and showed for a match that was not being played at all (Celtic v Hibernian, moved for a cup final).
    return { kind: "unconfirmed", text: "Status not confirmed" };
  }
  if (v.lineupsConfirmed) return { kind: "lineups", text: "Lineups confirmed ✓" };
  // A competition whose lineups rarely reach us: say so on the card, at every point before kickoff, instead of the
  // day's "~30 min" note and "Lineup not posted yet", which imply one is coming.
  if (v.lineupsExpected === false) return { kind: "no_lineups", text: LINEUPS_UNAVAILABLE };
  const minsToKo = (Date.parse(v.kickoffUtc) - +now) / 60000;
  if (minsToKo <= LINEUP_USUAL_MIN) {
    return { kind: "waiting", text: asOfTime ? `Lineup not posted yet · checked ${asOfTime}` : "Lineup not posted yet" };
  }
  return { kind: "pre", text: `Lineups ~${LINEUP_USUAL_MIN} min before kickoff` };
}

/**
 * How a card states its level (brand refresh; addendum §3): only outside that level's own band, because inside it the
 * heading already says it (Fixed decision 12: tier stated once). Must-watch outside its band is the coral banner
 * across the top of the card; Worth a look outside its band is a small label in the head line; an unbadged match,
 * or a card in its level's own band, shows nothing. `band` is the band the card is drawn in ("must_watch",
 * "worth_a_look", or null for Your players, Live now, Still live, Earlier, Postponed and the unbadged band).
 */
export function levelMark(tier, band) {
  if (!tier || tier === band) return null;
  if (tier === "must_watch") return "banner";
  if (tier === "worth_a_look") return "label";
  return null;
}

// Interrupted / suspended: play has stopped, so the column shows the word alone, in ink, never LIVE (addendum §1).
const HALTED = new Set(["interrupted", "suspended"]);
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * The card's 64 px time column (brand refresh, decided 2026-11-26) and the kickoff the metadata line carries once
 * the column holds something else.
 *   time       kickoff over the zone: { time: "1:45", zone: "PM CT" } (with the viewer's weekday when it differs)
 *   live       LIVE over the phase (confirmed live only: a stale feed falls back to the kickoff time)
 *   halted     "Interrupted" / "Suspended", alone, in ink
 *   full_time / postponed / cancelled: the word; the kickoff moves to the metadata line (struck when not played),
 *              and a long match's "After extra time" / "On penalties" follows it there
 * Unconfirmed states ("Status not confirmed", "Status as of …") keep the kickoff time: the head line says the rest.
 */
export function timeColumn(v, header, k) {
  const meta = (struck = false, extra = null) => ({ text: k.text, struck, extra });
  if (header.kind === "live") {
    if (HALTED.has(v.phase)) return { column: { kind: "halted", word: LIVE_PHASE[v.phase][0] }, metaTime: meta() };
    const ph = own(LIVE_PHASE, v.phase) ? LIVE_PHASE[v.phase][0] : null;
    return { column: { kind: "live", word: "LIVE", phase: ph }, metaTime: meta() };
  }
  if (header.kind === "full_time") {
    const end = own(END_PHASE, v.phase) ? cap(END_PHASE[v.phase]) : null;
    return { column: { kind: "full_time", word: "Full time" }, metaTime: meta(false, end) };
  }
  if (header.kind === "postponed" || header.kind === "cancelled") return { column: { kind: header.kind, word: header.text }, metaTime: meta(true) };
  const m = /^(.*?)[\s\u202f]*([AP]\.?M\.?)$/i.exec(k.time || "");
  const time = m ? m[1] : k.time, suffix = m ? m[2] : "";
  return { column: { kind: "time", time, zone: [k.weekday, suffix, k.zone].filter(Boolean).join(" ") }, metaTime: null };
}

function ariaLabel(card) {
  const bits = [`${card.home} vs ${card.away}`];
  if (card.tier) bits.push(TIER_WORD[card.tier]);
  const s = card.header;
  bits.push(s.spoken || { lineups: "lineups confirmed", postponed: "postponed",
              cancelled: "cancelled", unconfirmed: "status not confirmed", stale: s.text.toLowerCase(), waiting: "lineup not posted yet",
              no_lineups: "lineups usually unavailable",
              pre: "lineups not out yet" }[s.kind]);
  const starting = card.chips.filter((c) => c.followed && c.participation === "starts").length;
  if (starting) bits.push(`${starting} of your players ${card.kickedOff ? "started" : "starting"}`);
  return bits.join(", ");
}

/**
 * One card's worth of display data. `ctx` = { follows:Set, players:Map,
 * now:Date, tz, statusFeed, staleMinutes, tiersEnabled }.
 */
export function cardView(v, ctx) {
  const fresh = freshness(v, ctx.statusFeed, ctx.now, ctx.staleMinutes);
  const tier = effectiveTier(v, ctx.tiersEnabled, !fresh.stale);
  const pinned = isPinned(v, ctx.follows, ctx.now);
  const pool = orderedPool(v, ctx.follows, ctx.players, fresh.stale);
  const chips = pool.map((p) => {
    const pt = part(v, p.playerId);
    const live = liveState(v, p.playerId, fresh.stale);
    return {
      playerId: p.playerId,
      name: chipName(ctx.players, p.playerId),
      participation: pt,
      live,
      shape: live || pt,                      // which circle to draw: always paired with `word`
      word: live ? LIVE_WORD[live] : pt === "starts" && kickedOff(v) ? STARTED : pt ? PART_WORD[pt] : null,
      followed: ctx.follows.has(p.playerId),
    };
  });
  const cap = v.playersBasis === "pool_estimate" ? POOL_ESTIMATE_MAX : Infinity;
  const expandable = chips.slice(0, cap);
  const followedNames = chips.filter((c) => c.followed && c.participation !== "not_in_squad").map((c) => c.name);

  const card = {
    id: v.id, home: v.home, away: v.away, competition: v.competition, broadcast: v.broadcast,
    kickoff: kickoffDisplay(v.kickoffUtc, ctx.tz), kickoffUtc: v.kickoffUtc,
    youth: v.fixtureKind === "national_youth",
    status: v.status, tier, tierWord: tier ? TIER_WORD[tier] : null, pips: tier ? TIER_PIPS[tier] : 0,
    header: statusHeader(v, fresh, ctx.now, ctx.tz),
    kickedOff: kickedOff(v),
    stale: fresh.stale,
    pinned, followingNames: pinned ? followedNames : [],
    movedFromPins: isMovedFromPins(v, ctx.follows, ctx.now),
    chips: expandable,
    collapsedCount: Math.min(COLLAPSED_CHIPS, expandable.length),
    note: v.playersBasis === "pool_estimate" ? "Call-up not announced yet"
        : v.playersBasis === "prior_window" ? "Based on the previous squad" : null,
    // Finished matches are dimmed on TODAY's page (they are history there); a past day is all history, so nothing on it is.
    dim: ((v.status === "full_time" || overdueState(v, ctx.now) === "dropped") && ctx.dayKey === ctx.todayKey) || DISRUPTED.has(v.status),
  };
  Object.assign(card, timeColumn(v, card.header, card.kickoff));
  card.ariaLabel = ariaLabel(card);
  return card;
}

// ── a day ───────────────────────────────────────────────────────────────────

// Same kickoff: the feed's own order (highest match score first), then id.
const byKickoff = (a, b) => (Date.parse(a.kickoffUtc) - Date.parse(b.kickoffUtc)) || ((a.order ?? 0) - (b.order ?? 0)) || a.id.localeCompare(b.id);

// Cards at the same kickoff: the higher level the CARD shows first (its live level while a match is live, the highest
// it reached once finished), so a match that rises to Must-watch during play moves ahead of a Worth a look that kicked
// off with it (decided 2026-11-28). Kickoff time still leads. The sort is stable and the cards arrive in byKickoff
// order, so equal levels keep the feed's order. A band holding one level (Must-watch, Worth a look) is unchanged.
export const byShownLevel = (a, b) =>
  (Date.parse(a.kickoffUtc) - Date.parse(b.kickoffUtc)) || ((TIER_RANK[b.tier] || 0) - (TIER_RANK[a.tier] || 0));

/**
 * The whole page body for one ET day, in band order.
 * ctx adds: dayKey, todayKey, views (from mergeFeeds).
 */
export function buildDay(ctx) {
  const { views, dayKey, todayKey, follows, players } = ctx;
  const dayViews = views.filter((v) => v.etDay === dayKey).sort(byKickoff);
  const card = (v) => cardView(v, ctx);

  // On a past day every match is finished, so "Earlier" (today's collapsed history) would hide the whole day: they sit in
  // the ordinary bands instead, by the tier frozen at kickoff, each showing how it ended.
  const pastDay = dayKey < todayKey;
  const live = [], must = [], worth = [], rest = [], disrupted = [], earlier = [], pinned = [];
  for (const v of dayViews) {
    const fresh = freshness(v, ctx.statusFeed, ctx.now, ctx.staleMinutes);
    const od = overdueState(v, ctx.now);
    if (isPinned(v, follows, ctx.now)) { pinned.push(card(v)); continue; }
    if (!pastDay && (v.status === "full_time" || od === "dropped")) { earlier.push(card(v)); continue; }
    if (DISRUPTED.has(v.status)) { disrupted.push(card(v)); continue; }
    if ((v.status === "live" || od === "probable") && !fresh.stale) { live.push(card(v)); continue; }
    const c = card(v);
    (c.tier === "must_watch" ? must : c.tier === "worth_a_look" ? worth : rest).push(c);
  }
  for (const band of [pinned, live, must, worth, rest, disrupted, earlier]) band.sort(byShownLevel);

  // Followed players with no pinned match this day.
  const notPlaying = [];
  const pinnedIds = new Set(pinned.flatMap((c) => c.chips.filter((x) => x.followed && x.participation !== "not_in_squad").map((x) => x.playerId)));
  for (const id of follows) {
    if (pinnedIds.has(id)) continue;
    const name = chipName(players, id);
    const inMatches = dayViews.filter((v) => v.poolPlayers.some((p) => p.playerId === id));
    if (inMatches.some((v) => (v.status === "full_time" || overdueState(v, ctx.now) === "dropped") && part(v, id) !== "not_in_squad")) continue; // he played (or probably did); see Earlier
    if (inMatches.some((v) => part(v, id) === "not_in_squad")) { notPlaying.push({ playerId: id, name, reason: "not in squad" }); continue; }
    if (inMatches.some((v) => DISRUPTED.has(v.status))) { notPlaying.push({ playerId: id, name, reason: "match postponed or cancelled" }); continue; }
    notPlaying.push({ playerId: id, name, reason: "no match listed" });
  }
  notPlaying.sort((a, b) => a.name.localeCompare(b.name));

  // Empty-Must-watch copy (spec §4): only when tiers are on, the day has matches,
  // nothing qualifies, and there is at least a Worth a look to point at.
  const all = [...pinned, ...live, ...must, ...worth, ...rest, ...earlier];
  const hasMust = all.some((c) => c.tier === "must_watch");
  // Where is the Worth a look match the message points at? The "Worth a look" band is
  // below the message; a Worth a look match can also sit ABOVE it, pinned in Your
  // players or in Live now (those cards carry the badge). One that has already
  // finished sits in Earlier and is not something to point a viewer at.
  const worthBelow = worth.length > 0;
  const worthAbove = [...pinned, ...live].some((c) => c.tier === "worth_a_look");
  const when = dayKey === todayKey ? "today" : "this day";
  const noMustCopy = ctx.tiersEnabled && dayViews.length > 0 && !hasMust && (worthBelow || worthAbove)
    ? (worthBelow ? `No Must-watch matches ${when}. Best of the day is Worth a look below.`
                  : `No Must-watch matches ${when}. Best of the day is Worth a look, shown above.`)
    : null;

  const stillLive = dayKey === todayKey
    ? views.filter((v) => v.carried && v.status === "live" && !freshness(v, ctx.statusFeed, ctx.now, ctx.staleMinutes).stale)
        .sort(byKickoff).map((v) => ({ day: v.etDay, card: card(v) })).sort((a, b) => byShownLevel(a.card, b.card))
    : [];

  return {
    dayKey, total: dayViews.length,
    pinned, live, must, worth, rest, disrupted, earlier, notPlaying, noMustCopy, stillLive,
  };
}

// ── the "it's now <day>" roll-over banner ───────────────────────────────────

/** The banner shows while the "today" the person last looked at differs from the real today. */
export const rolledOver = (anchorToday, todayKey) => anchorToday !== todayKey;

/**
 * Landing on the real today, by ANY route (the banner's link, the Today button, a strip
 * tile, the date picker, the arrow keys, browser back), acknowledges the new day, so the
 * banner has nothing left to say. Any other day leaves it as it was.
 */
export const nextAnchorToday = (anchorToday, selectedKey, todayKey) =>
  (selectedKey === todayKey ? todayKey : anchorToday);

// ── day strip ───────────────────────────────────────────────────────────────

/** Per-day facts for the strip tiles. */
export function dayFacts(views, ctx) {
  const out = new Map();
  const get = (k) => { if (!out.has(k)) out.set(k, { total: 0, pins: 0, must: false, live: false }); return out.get(k); };
  for (const v of views) {
    const f = get(v.etDay);
    f.total += 1;
    if (isPinned(v, ctx.follows, ctx.now)) f.pins += 1;
    if (effectiveTier(v, ctx.tiersEnabled) === "must_watch") f.must = true;
    if (v.status === "live" && !freshness(v, ctx.statusFeed, ctx.now, ctx.staleMinutes).stale) f.live = true;
  }
  return out;
}

/** The strip's days: 3 back to 14 ahead of today's ET date (spec decision 15). */
export function stripDays(todayKey, back = 3, ahead = 14) {
  const days = [];
  for (let i = -back; i <= ahead; i++) days.push(addDays(todayKey, i));
  return days;
}

/** Is `dayKey` inside the dates the feed says it covers? */
export function inWindow(matchesFeed, dayKey) {
  const w = matchesFeed && matchesFeed.window;
  if (!w) return true; // older feed without a window: assume covered
  return dayKey >= w.start && dayKey <= w.end;
}

/** Why an empty day is empty: "none" (the feed covers it, nothing on), "past" (before the feed's
 *  window: earlier days are not kept) or "future" (after it: not published yet). */
export function dayGap(matchesFeed, dayKey, todayKey) {
  if (inWindow(matchesFeed, dayKey)) return "none";
  return dayKey < todayKey ? "past" : "future";
}

/** How many past days the feed keeps (window start to today), 0 when it keeps none or has no window. */
export function daysKept(matchesFeed, todayKey) {
  const w = matchesFeed && matchesFeed.window;
  if (!w || !w.start || w.start >= todayKey) return 0;
  const ms = (k) => Date.UTC(+k.slice(0, 4), +k.slice(5, 7) - 1, +k.slice(8, 10));
  return Math.round((ms(todayKey) - ms(w.start)) / 86400000);
}

// ── far-ahead schedule (schedule.json): the calendar and the schedule-only day ─────────────────────

/** ET day key -> schedule rows for that day, in kickoff order. An empty Map when there is no schedule. */
export function scheduleIndex(schedule) {
  const out = new Map();
  if (!schedule || !Array.isArray(schedule.matches)) return out;
  for (const m of schedule.matches) {
    const k = etDateKey(m.kickoff_utc);
    if (!out.has(k)) out.set(k, []);
    out.get(k).push(m);
  }
  for (const rows of out.values()) rows.sort((a, b) => a.kickoff_utc.localeCompare(b.kickoff_utc) || a.matchId.localeCompare(b.matchId));
  return out;
}

/** Is this kickoff time one to trust? Beyond `firmDays` the leagues still use placeholder slots. */
export function timeFirm(kickoffUtc, now, firmDays = 30) {
  return Date.parse(kickoffUtc) - +now <= firmDays * 86400000;
}

const keyParts = (k) => k.split("-").map(Number);
const noon = (k) => { const [y, m, d] = keyParts(k); return new Date(Date.UTC(y, m - 1, d, 12)); };
const pad2 = (n) => String(n).padStart(2, "0");
const dayKey = (y, m, d) => `${y}-${pad2(m)}-${pad2(d)}`;
const monthLen = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/** The weeks of a month, Sunday first: arrays of 7 day keys, null where the week spills into another month. */
export function monthWeeks(ym) {
  const [y, m] = ym.split("-").map(Number);
  const lead = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
  const cells = [...Array(lead).fill(null), ...Array.from({ length: monthLen(y, m) }, (_, i) => dayKey(y, m, i + 1))];
  while (cells.length % 7) cells.push(null);
  const weeks = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
  return weeks;
}

/** "2026-11" shifted by n months. */
export function shiftMonth(ym, n) {
  const [y, m] = ym.split("-").map(Number);
  const t = y * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${pad2((t % 12) + 1)}`;
}

/** The same day number n months on, kept inside the target month (31 Jan + 1 month = 28 Feb). */
export function shiftMonthDay(key, n) {
  const [y, m, d] = keyParts(key);
  const ym = shiftMonth(`${y}-${pad2(m)}`, n);
  const [ty, tm] = ym.split("-").map(Number);
  return dayKey(ty, tm, Math.min(d, monthLen(ty, tm)));
}

/** Where keyboard focus goes in the month grid, or null for a key the grid does not handle. */
export function moveFocus(key, pressed) {
  const dow = noon(key).getUTCDay();
  switch (pressed) {
    case "ArrowLeft": return addDays(key, -1);
    case "ArrowRight": return addDays(key, 1);
    case "ArrowUp": return addDays(key, -7);
    case "ArrowDown": return addDays(key, 7);
    case "Home": return addDays(key, -dow);
    case "End": return addDays(key, 6 - dow);
    case "PageUp": return shiftMonthDay(key, -1);
    case "PageDown": return shiftMonthDay(key, 1);
    default: return null;
  }
}

/**
 * A day after the feed's window: "schedule" when the far-ahead schedule covers it, "loading" while the schedule
 * has not arrived yet (the page draws before it; it must never call such a day empty), else "unpublished".
 * `scheduleState` is the poller's ("loading" | "ready" | "unavailable").
 */
export function farDayKind(day, schedule, scheduleState) {
  if (schedule && schedule.window && day <= schedule.window.end) return "schedule";
  if (!schedule && scheduleState === "loading") return "loading";
  return "unpublished";
}

/** First and last month ("YYYY-MM") the calendar can show: the feed's window start to the schedule's end. */
export function calendarBounds(todayKey, matchesFeed, schedule) {
  const start = (matchesFeed && matchesFeed.window && matchesFeed.window.start) || addDays(todayKey, -3);
  const end = (schedule && schedule.window && schedule.window.end)
    || (matchesFeed && matchesFeed.window && matchesFeed.window.end) || addDays(todayKey, 14);
  const min = start.slice(0, 7), max = end.slice(0, 7);
  return { min, max: max < min ? min : max };
}

/**
 * Each followed player's next match in the schedule (not yet kicked off), merged by match and in kickoff order:
 * { matches: [{ match, playerIds }], none: [playerId] }. Every followed player is in one of the two lists, so
 * none is dropped (2026-11-22: it used to keep only the six most relevant, and players 7+ vanished without a
 * word). `none` holds followed players with nothing in the schedule. A followed id that is no longer in
 * players.json is in neither: the Players page already lists those (players-list.js).
 */
export function nextForFollows(schedule, followIds, now, players = new Map()) {
  const empty = { matches: [], none: [] };
  if (!schedule || !Array.isArray(schedule.matches)) return empty;
  const want = new Set([...followIds].map(String).filter((id) => players.has(id)));
  if (!want.size) return empty;
  const next = new Map();                         // playerId -> his next match
  for (const m of schedule.matches) {
    if (Date.parse(m.kickoff_utc) < +now) continue;
    for (const p of m.pool_players || []) {
      const id = String(p.playerId);
      if (!want.has(id)) continue;
      const cur = next.get(id);
      if (!cur || Date.parse(m.kickoff_utc) < Date.parse(cur.kickoff_utc)) next.set(id, m);
    }
  }
  const score = (id) => (players.get(id) && players.get(id).score) || 0;
  const byRelevance = (a, b) => score(b) - score(a) || chipName(players, a).localeCompare(chipName(players, b));
  const merged = new Map();                       // matchId -> { match, playerIds }
  for (const [id, m] of next) {
    const g = merged.get(m.matchId) || { match: m, playerIds: [] };
    g.playerIds.push(id);
    merged.set(m.matchId, g);
  }
  const matches = [...merged.values()]
    .sort((a, b) => Date.parse(a.match.kickoff_utc) - Date.parse(b.match.kickoff_utc)
      || String(a.match.matchId).localeCompare(String(b.match.matchId)));
  for (const g of matches) g.playerIds.sort(byRelevance);
  const none = [...want].filter((id) => !next.has(id)).sort(byRelevance);
  return { matches, none };
}

/** First ET day after `fromKey` that has a scheduled pool match, or null. */
export function nextScheduleDay(index, fromKey) {
  let best = null;
  for (const k of index.keys()) if (k > fromKey && (best === null || k < best)) best = k;
  return best;
}

/** First ET day after `fromKey` that has any match, or null. */
export function nextMatchDay(views, fromKey) {
  let best = null;
  for (const v of views) {
    if (DISRUPTED.has(v.status)) continue;
    if (v.etDay > fromKey && (best === null || v.etDay < best)) best = v.etDay;
  }
  return best;
}

/**
 * What an empty day can truthfully say (approved wording 2026-11-23). Everything comes from the feed and the
 * far-ahead schedule; nothing is claimed that they do not show.
 *   next        the next ET day with a pool match: from the feed's days ("feed"), else from the schedule
 *               ("schedule"); null when neither has one
 *   inDays      days to `next`, given only on TODAY's page in a quiet stretch (3+ days away), else null: on any
 *               other day a count from today reads as if it were counted from that day ("Sat, Apr 3 (in 131 days)")
 *   intlBreak   a senior national match within 7 days either side of the empty day
 *   clubResume  with intlBreak: the first day after the empty day that has a club match, or null
 */
export function emptyDayInfo(views, schedIdx, day, todayKey) {
  const idx = schedIdx || new Map();
  const live = (views || []).filter((v) => !DISRUPTED.has(v.status));
  const inFeed = nextMatchDay(live, day);
  const next = inFeed || nextScheduleDay(idx, day);
  const source = next === null ? null : inFeed ? "feed" : "schedule";
  const quiet = next !== null && day === todayKey && daysBetween(day, next) >= 3;
  const lo = addDays(day, -7), hi = addDays(day, 7);
  const kinds = [];                                   // [day, fixture kind] from both sources
  for (const v of live) kinds.push([v.etDay, v.fixtureKind]);
  for (const [k, rows] of idx) for (const r of rows) kinds.push([k, r.fixture_kind]);
  const intlBreak = kinds.some(([k, kind]) => kind === "national_senior" && k >= lo && k <= hi);
  let clubResume = null;
  if (intlBreak) {
    for (const [k, kind] of kinds) if (kind === "club" && k > day && (clubResume === null || k < clubResume)) clubResume = k;
  }
  return { next, source, inDays: quiet ? daysBetween(todayKey, next) : null, intlBreak, clubResume };
}

// ── following ───────────────────────────────────────────────────────────────

/** A followed player's next match within `withinDays`, or null. */
export function nextMatchFor(views, playerId, now, tz, withinDays = 7) {
  const id = String(playerId);
  const limit = +now + withinDays * 86400000;
  let best = null;
  for (const v of views) {
    if (v.status !== "scheduled" && v.status !== "live") continue;
    if (!v.poolPlayers.some((p) => p.playerId === id)) continue;
    if (part(v, id) === "not_in_squad") continue;
    const ko = Date.parse(v.kickoffUtc);
    if (ko > limit) continue;
    if (v.status === "scheduled" && ko < +now - LIVE_TAIL_HOURS * 3600000) continue;
    if (!best || ko < Date.parse(best.kickoffUtc)) best = v;
  }
  if (!best) return null;
  return { id: best.id, home: best.home, away: best.away, kickoff: kickoffDisplay(best.kickoffUtc, tz),
           live: best.status === "live", dayKey: best.etDay };
}

/** Changes in followed players' confirmed status between two merged snapshots, for aria-live. */
export function followedChanges(prevViews, nextViews, follows, players) {
  const key = (v, id) => `${v.id}|${id}`;
  const before = new Map();
  for (const v of prevViews) for (const p of v.poolPlayers) if (follows.has(p.playerId)) before.set(key(v, p.playerId), part(v, p.playerId));
  const msgs = [];
  for (const v of nextViews) {
    for (const p of v.poolPlayers) {
      if (!follows.has(p.playerId)) continue;
      const was = before.get(key(v, p.playerId));
      const now = part(v, p.playerId);
      if (was === undefined || was === now || now === null) continue;
      const name = chipName(players, p.playerId);
      const verb = { starts: "is starting", bench: "is on the bench", not_in_squad: "is not in the squad" }[now];
      msgs.push(`${name} ${verb} in ${v.home} vs ${v.away}`);
    }
  }
  return msgs;
}

export { daysBetween };
