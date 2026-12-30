// app.js — the Matches page. Wires data → model → DOM. All decisions live in
// model.js; all markup in ui/*. This file owns state and the render loop.

import { dataBase, STALE_MINUTES, STRIP_BACK, STRIP_AHEAD } from "./config.js";
import { createHttpSource, createPoller, shouldPollFast, pollDelay } from "./data.js";
import {
  mergeFeeds, tiersEnabled, buildDay, dayFacts, stripDays, inWindow, dayGap, daysKept,
  scheduleIndex, calendarBounds, farDayKind,
  nextMatchFor, emptyDayInfo, pageLate, followedChanges, rolledOver, nextAnchorToday,
} from "./model.js";
import { createStorage, createFollowsStore, keepFollowsFresh, createFlags, parseHash, buildHash, decodeShare, readLegacyFollows } from "./storage.js";
import { indexPlayers, chipName } from "./players-model.js";
import { etDateKey, dayHeader, dayHeading, weekdayLong, relativeMinutes, localTime, addDays } from "./time.js";
import { INTRO, LINEUP_NOTE, CALENDAR, EMPTY, ERRORS, FEEDBACK_EMAIL, FEEDBACK_SUBJECT, DISCLAIMER } from "./copy.js";
import { mountThemeButton } from "./theme.js";
import { term, infoTerm, syncPopover } from "./ui/popover.js";
import { h, clear } from "./ui/dom.js";
import { setFollowButton } from "./ui/icons.js";
import { renderCard } from "./ui/card.js";
import { renderStrip } from "./ui/strip.js";
import { calendarSheet, scheduleTime } from "./ui/calendar.js";
import { playerSheet, followingSheet, legendSheet, saveSheet, importSheet, closeSheet } from "./ui/sheets.js";

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

// ── environment (dev overrides only on localhost) ───────────────────────────
const params = new URLSearchParams(location.search);
const isLocal = ["localhost", "127.0.0.1", ""].includes(location.hostname);
const devTz = isLocal && params.get("tz");
const devNow = isLocal && params.get("now") ? Date.parse(params.get("now")) : null;
const bootedAt = Date.now();
const clockMs = () => (devNow !== null && !Number.isNaN(devNow) ? devNow + (Date.now() - bootedAt) : Date.now());
const nowDate = () => new Date(clockMs());
const viewerTz = () => devTz || Intl.DateTimeFormat().resolvedOptions().timeZone || "America/New_York";

// ── state ───────────────────────────────────────────────────────────────────
const storage = createStorage();
const follows = createFollowsStore(storage, nowDate);
const flags = createFlags(storage);
if (!follows.count() && !flags.get("legacy-follows")) { follows.merge(readLegacyFollows(storage)); flags.set("legacy-follows"); }

const S = {
  data: null,            // { matches, status, players }
  views: [],
  schedIdx: new Map(),   // ET day -> far-ahead schedule rows (schedule.json); empty when it did not load
  calendar: null,        // the last calendar sheet opened (repainted if schedule.json lands while it is open)
  players: new Map(),
  error: null,
  selected: null,        // ET day key on screen
  anchorToday: etDateKey(nowDate()),   // the "today" the person is looking at (rollover banner)
  expanded: new Set(),
  introGone: flags.get("intro"),
  earlierOpen: false,
};

const $ = (id) => document.getElementById(id);
const els = { main: $("main"), strip: $("strip"), head: $("follow-count"), live: $("aria-live"), banners: $("banners") };

const todayKey = () => etDateKey(nowDate());

function ctx(dayKey) {
  return {
    views: S.views, dayKey, todayKey: todayKey(), follows: follows.ids(), players: S.players,
    now: nowDate(), tz: viewerTz(), statusFeed: S.data && S.data.status,
    staleMinutes: STALE_MINUTES, tiersEnabled: tiersEnabled(S.data && S.data.matches),
  };
}

// ── actions ─────────────────────────────────────────────────────────────────
function selectDay(key, { focus = false } = {}) {
  if (!DAY_RE.test(key)) return;
  S.selected = key;
  S.anchorToday = nextAnchorToday(S.anchorToday, key, todayKey());     // reaching the new today dismisses the roll-over banner
  try { history.replaceState(null, "", location.pathname + location.search + buildHash({ d: key === todayKey() ? null : key })); } catch { /* file:// etc. */ }
  render();
  if (focus) { const t = els.strip.querySelector(`[data-day="${key}"]`); if (t) t.focus(); }
}

function toggleFollow(id) {
  if (follows.has(id)) { follows.remove(id); return false; }
  follows.add(id);
  try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch { /* best effort */ }
  return true;
}

function openPlayer(id, el) {
  const card = el && el.closest && el.closest(".card");
  const sel = card ? `[data-id="${CSS.escape(card.dataset.id)}"] [data-pid="${CSS.escape(String(id))}"]` : null;
  const from = sel ? () => document.querySelector(sel) || el : el;
  playerSheet(S.players.get(String(id)) || null, String(id), {
    followed: follows.has(id), onToggle: toggleFollow, now: nowDate(), from,
  });
}

function openFollowing(from) {
  followingSheet({
    follows, players: S.players, from,
    nextFor: (id) => nextMatchFor(S.views, id, nowDate(), viewerTz()),
    onUnfollow: (id) => follows.remove(id),
    onSave: () => openSave(from),
  });
}

function openSave(from) {
  saveSheet({
    follows, players: S.players, from, baseUrl: location.origin + location.pathname,
    onImport: (ids) => openImport(ids),
  });
}

function openImport(ids) {
  importSheet({
    ids, follows, players: S.players,
    onMerge: () => follows.merge(ids),
    onReplace: () => follows.replace(ids),
  });
}

function toggleExpand(cardId) {
  if (S.expanded.has(cardId)) S.expanded.delete(cardId); else S.expanded.add(cardId);
  render();
  const btn = document.querySelector(`[data-id="${CSS.escape(cardId)}"] .chip-more`);
  if (btn) btn.focus();
}

// ── rendering ───────────────────────────────────────────────────────────────
let lastSig = { main: "", strip: "", banners: "", head: "" };

let termSeen = new Set();
const cardUi = () => ({ expanded: S.expanded, onPlayer: openPlayer, onToggleExpand: toggleExpand, termSeen });

function section(label, cards, { cls = "", sub = null, termKey = null, band = null } = {}) {
  if (!cards.length) return null;
  // A band without a heading (the day's only band) puts its cards' team names right under the day's h2, so they
  // become h3s there: the outline must not skip a level.
  const ui = { ...cardUi(), band, headLevel: label ? 4 : 3 };
  return h("section", { class: `band ${cls}`, "aria-label": label },
    label ? h("h3", { class: "band-title" }, termKey ? term(label, termKey) : label, sub ? h("span", { class: "band-sub" }, ` ${sub}`) : null) : null,
    cards.map((c) => renderCard(c, ui)));
}

function openCalendar() {
  const c = ctx(S.selected);
  S.calendar = calendarSheet({
    selected: S.selected, todayKey: c.todayKey, windowStart: S.data.matches.window && S.data.matches.window.start,
    facts: dayFacts(S.views, c), inWindow: (k) => inWindow(S.data.matches, k),
    ...calendarSchedule(c), scheduleLoading: S.data.scheduleState === "loading",
    follows: follows.ids(), players: S.players, now: nowDate(), tz: viewerTz(), onPick: (k) => { selectDay(k); const b = document.querySelector(".cal-open"); if (b) b.focus(); },   // the strip re-renders, so focus the new button
    from: () => document.querySelector(".cal-open"),
  });
}

// The calendar's schedule-dependent options; recomputed when schedule.json lands while the calendar is open.
function calendarSchedule(c) {
  return { scheduleIdx: S.schedIdx, schedule: S.data.schedule, bounds: calendarBounds(c.todayKey, S.data.matches, S.data.schedule) };
}

// What an empty day can say about what comes next (model.js emptyDayInfo): an international break and when club
// matches resume, the next match day (from the feed, else the schedule; with "in N days" in a quiet stretch), or
// that nothing else is scheduled.
function emptyNext(day, c) {
  const info = emptyDayInfo(S.views, S.schedIdx, day, c.todayKey);
  const out = [];
  if (info.intlBreak) {
    out.push(h("p", { class: "dim" }, info.clubResume ? `${EMPTY.intlBreak} ${EMPTY.clubResume(dayHeading(info.clubResume))}` : EMPTY.intlBreak));
  }
  if (info.next) {
    const label = (info.source === "feed" ? EMPTY.nextDay : EMPTY.nextOnSchedule)(dayHeading(info.next)) + (info.inDays ? EMPTY.inDays(info.inDays) : "");
    out.push(h("p", null, h("button", { type: "button", class: "btn-link", onclick: () => selectDay(info.next) }, label)));
  } else if (!S.data.schedule && S.data.scheduleState === "loading") {
    out.push(h("p", { class: "dim" }, CALENDAR.loading));        // the schedule may still name a next day: claim nothing yet
  } else {
    out.push(h("p", { class: "dim" }, EMPTY.nothingScheduled));
  }
  return out;
}

// A day beyond the 14-day window but inside the schedule: what the schedule knows, and nothing it does not.
function scheduleDay(day, c) {
  const rows = S.schedIdx.get(day) || [];
  if (!rows.length) {
    return h("div", { class: "empty" },
      h("p", { class: "empty-title" }, `No pool matches scheduled on ${weekdayLong(day)}.`),
      ...emptyNext(day, c));
  }
  const fol = follows.ids();
  const score = (id) => (S.players.get(id) && S.players.get(id).score) || 0;
  return h("section", { class: "band sched", "aria-label": "Schedule" },
    h("p", { class: "dim small" }, CALENDAR.schedNote),
    h("ul", { class: "sched-list" }, rows.map((m) => {
      const ids = [...new Set(m.pool_players.map((p) => p.playerId))].sort((a, b) => score(b) - score(a));
      const followed = ids.filter((id) => fol.has(id));
      const shown = ids.slice(0, 4).map((id) => chipName(S.players, id));
      return h("li", { class: "sched-item" },
        h("div", { class: "sched-when" }, scheduleTime(m, c.now, c.tz)),
        h("div", null, h("b", null, `${m.home} v ${m.away}`), h("span", { class: "dim" }, ` · ${m.competition}`)),
        shown.length ? h("div", { class: "dim small" }, `Pool players: ${shown.join(", ")}${ids.length > 4 ? ` +${ids.length - 4}` : ""}`) : null,
        followed.length ? h("div", { class: "small sched-follow" }, `Following: ${followed.map((id) => chipName(S.players, id)).join(", ")}`) : null);
    })));
}

function emptyState(day, c) {
  const w = weekdayLong(day);
  const gap = dayGap(S.data.matches, day, c.todayKey);
  if (gap === "past") {          // before the feed's window: only the days the feed keeps are listed
    const kept = daysKept(S.data.matches, c.todayKey);
    return h("div", { class: "empty" },
      h("p", { class: "empty-title" }, "This day has passed."),
      h("p", { class: "dim" }, kept > 0
        ? `Stateside XI keeps the last ${kept === 1 ? "day" : `${kept} days`} and the days ahead.`
        : "Stateside XI lists today and the days ahead, not past days."));
  }
  const far = gap === "future" ? farDayKind(day, S.data.schedule, S.data.scheduleState) : null;
  if (far === "schedule") return scheduleDay(day, c);
  if (far === "loading") {
    return h("div", { class: "empty", role: "status" }, h("p", { class: "empty-title" }, CALENDAR.loadingDay));
  }
  if (gap === "future") {
    return h("div", { class: "empty" },
      h("p", { class: "empty-title" }, "This day isn't published yet."),
      h("p", { class: "dim" }, "Matches appear here closer to the date."));
  }
  return h("div", { class: "empty" },
    h("p", { class: "empty-title" }, `No pool matches on ${w}.`),
    ...emptyNext(day, c));
}

function renderMain() {
  const day = S.selected;
  const c = ctx(day);
  const d = buildDay(c);
  const today = day === c.todayKey;
  const head = dayHeader(day, c.tz, c.now);
  termSeen = new Set();
  const ui = cardUi();

  const intro = !S.introGone && follows.count() === 0
    ? h("aside", { class: "intro", "aria-label": "How to follow players" },
        h("p", null, h("b", null, term(INTRO.lead, "pool")), INTRO.body, h("b", null, INTRO.strong), INTRO.tail),
        h("button", { type: "button", class: "btn-text", onclick: () => { flags.set("intro"); S.introGone = true; render(); } }, "Got it"))
    : null;

  const nodes = [
    intro,
    h("div", { class: "day-head" },
      h("h2", { class: "day-title" }, head.title),
      infoTerm(head.zoneNote, "et_days")),
  ];

  // Lineup timing is the same on every card, so say it once for the day.
  const allCards = [...d.pinned, ...d.live, ...d.must, ...d.worth, ...d.rest];
  if (allCards.some((x) => x.header.kind === "pre")) nodes.push(h("p", { class: "day-note" }, LINEUP_NOTE));

  // One freshness stamp per Live band instead of one per card.
  const liveSub = (cards) => { const s = cards.find((x) => x.header.sub); return s ? `· ${s.header.sub}` : null; };

  if (today && d.stillLive.length) {
    const byDay = d.stillLive.map((x) => x.card);
    nodes.push(section(`Still live from ${weekdayLong(d.stillLive[0].day)}`, byDay, { cls: "band-live", sub: liveSub(byDay) }));
  }

  if (d.total === 0 && !d.stillLive.length) {
    nodes.push(emptyState(day, c));
  } else {
    nodes.push(section("Your players", d.pinned, { cls: "band-pinned" }));
    nodes.push(section("Live now", d.live, { cls: "band-live", sub: liveSub(d.live) }));
    nodes.push(section("Must-watch", d.must, { cls: "band-must", termKey: "must_watch", band: "must_watch" }));
    if (d.noMustCopy) nodes.push(h("p", { class: "no-must" }, d.noMustCopy));
    nodes.push(section("Worth a look", d.worth, { cls: "band-worth", termKey: "worth_a_look", band: "worth_a_look" }));
    const hasAbove = d.pinned.length || d.live.length || d.must.length || d.worth.length;
    nodes.push(section(hasAbove ? (today ? "Also today" : "Also this day") : "", d.rest));
    nodes.push(section("Postponed or cancelled", d.disrupted, { cls: "band-disrupted" }));
    if (d.earlier.length) {
      nodes.push(h("details", { class: "earlier", open: S.earlierOpen, ontoggle: (e) => { S.earlierOpen = e.target.open; } },
        h("summary", null, `Earlier (${d.earlier.length})`),
        d.earlier.map((x) => renderCard(x, { ...ui, headLevel: nodes.some((n) => n && n.querySelector && n.querySelector(".band-title")) ? 4 : 3 }))));
    }
  }

  if (d.notPlaying.length) {
    nodes.push(h("p", { class: "not-playing" },
      h("b", null, today ? "Not playing today: " : "Not playing this day: "),
      d.notPlaying.map((x, i) => [i ? "; " : "", `${x.name} (${x.reason})`])));
  }

  nodes.push(footer());
  return { nodes, sig: JSON.stringify([d, head, today, S.introGone, follows.count() === 0, [...S.expanded], S.data.schedule && S.data.schedule.updated_at, S.data.scheduleState, [...follows.ids()]]) };
}

function footer() {
  const st = S.data && S.data.status;
  const upd = st && st.updated_at ? `Updated ${localTime(st.updated_at, viewerTz())} · ${relativeMinutes(st.updated_at, nowDate())}` : null;
  return h("footer", { class: "foot" },
    h("p", { class: "dim small", id: "upd" }, upd),
    h("p", { class: "small" }, h("a", { href: "about.html" }, "About"), " · ", h("button", { type: "button", class: "btn-link", onclick: (e) => legendSheet({ from: e.currentTarget }) }, "Legend"),
      " · ", h("a", { href: `mailto:${FEEDBACK_EMAIL}?subject=${encodeURIComponent(FEEDBACK_SUBJECT)}` }, "Feedback")),
    h("p", { class: "small dim" }, DISCLAIMER));
}

function renderBanners() {
  const out = [];
  const asOf = S.data && S.data.status && S.data.status.updated_at;
  if (S.error && !S.data) {
    out.push(h("div", { class: "banner banner-error", role: "alert" },
      h("p", null, ERRORS.loadMatches),
      h("button", { type: "button", class: "btn", onclick: () => poller.refresh() }, ERRORS.tryAgain)));
  } else if (S.error) {
    // the viewer's refresh failed: say how old what they are looking at is
    out.push(h("div", { class: "banner", role: "status" }, asOf ? ERRORS.refreshAt(localTime(asOf, viewerTz())) : ERRORS.refresh));
  } else if (S.data && pageLate(S.views, S.data.status, nowDate(), STALE_MINUTES)) {
    // the refresh worked but the data itself is old during a match: the pipeline is behind, not the viewer
    out.push(h("div", { class: "banner banner-late", role: "status" }, ERRORS.late));
  }
  const t = todayKey();
  if (S.data && rolledOver(S.anchorToday, t)) {
    out.push(h("div", { class: "banner banner-roll", role: "status" },
      h("span", null, `It's now ${dayHeading(t)}.`),
      h("button", { type: "button", class: "btn-link", onclick: () => { S.anchorToday = t; selectDay(t); } }, "Go to today")));
  }
  return out;
}

function render() {
  if (!S.data) {
    const b = renderBanners();
    clear(els.banners).append(...b);
    // record what is on screen, or a successful Try again leaves the error banner up (no banners = "" = the initial sig)
    lastSig.banners = b.map((n) => n.textContent).join("|");
    // "Loading matches…" would contradict "Couldn't load matches" right above it
    const loading = els.main.querySelector(".loading");
    if (loading) loading.hidden = !!S.error;
    if (!S.error) els.main.setAttribute("aria-busy", "true");
    return;
  }
  els.main.removeAttribute("aria-busy");

  if (!S.selected) S.selected = todayKey();

  // banners
  const bn = renderBanners();
  const bsig = bn.map((n) => n.textContent).join("|");
  if (bsig !== lastSig.banners) { clear(els.banners).append(...bn); lastSig.banners = bsig; }

  // header chip
  const hsig = String(follows.count());
  if (hsig !== lastSig.head) {
    setFollowButton($("follow-btn"), els.head, follows.count());
    lastSig.head = hsig;
  }

  // strip
  const c = ctx(S.selected);
  const days = stripDays(c.todayKey, STRIP_BACK, STRIP_AHEAD);
  if (!days.includes(S.selected)) days.push(S.selected), days.sort();
  const facts = dayFacts(S.views, c);
  const ssig = JSON.stringify([S.selected, c.todayKey, days, [...facts], S.data.schedule && S.data.schedule.updated_at]);   // the schedule marks a far selected day
  if (ssig !== lastSig.strip) {
    const prev = els.strip.querySelector(".strip");
    const left = prev ? prev.scrollLeft : null;
    clear(els.strip).append(renderStrip({
      days, selected: S.selected, today: c.todayKey, facts,
      inWindow: (k) => inWindow(S.data.matches, k), inSchedule: (k) => S.schedIdx.has(k),
      onSelect: selectDay, onToday: () => selectDay(c.todayKey), onOpenCalendar: openCalendar,
    }));
    const strip = els.strip.querySelector(".strip");
    const sel = strip.querySelector(".is-selected");
    if (left !== null && !S.scrollStrip) strip.scrollLeft = left;
    else if (sel) strip.scrollLeft = Math.max(0, sel.offsetLeft - (strip.clientWidth - sel.offsetWidth) / 2);
    S.scrollStrip = false;
    lastSig.strip = ssig;
  }

  // body
  const { nodes, sig } = renderMain();
  if (sig !== lastSig.main) {
    const y = window.scrollY;
    const key = focusKey();
    clear(els.main).append(...nodes.flat().filter(Boolean));
    lastSig.main = sig;
    if (y) window.scrollTo(0, y);
    restoreFocus(key);
    syncPopover();
  }
  const upd = document.getElementById("upd");
  const st = S.data.status;
  if (upd) upd.textContent = st && st.updated_at ? `Updated ${localTime(st.updated_at, viewerTz())} · ${relativeMinutes(st.updated_at, nowDate())}` : "";
}

// A re-render must never drop the keyboard user's place (spec §10).
function focusKey() {
  const a = document.activeElement;
  if (!a || !els.main.contains(a)) return null;
  const card = a.closest(".card");
  if (a.classList.contains("chip") && card) return a.classList.contains("chip-more") ? `[data-id="${CSS.escape(card.dataset.id)}"] .chip-more` : `[data-id="${CSS.escape(card.dataset.id)}"] [data-pid="${CSS.escape(a.dataset.pid)}"]`;
  if (a.dataset.term) return `[data-term="${a.dataset.term}"]`;
  if (a.tagName === "SUMMARY") return "details.earlier > summary";
  if (a.classList.contains("btn-link")) return ".btn-link";
  return null;
}
function restoreFocus(key) { if (!key) return; const el = els.main.querySelector(key); if (el) el.focus(); }

// ── data flow ───────────────────────────────────────────────────────────────
const source = createHttpSource({ base: dataBase(), clock: clockMs });
let poller;

function onData(data, { first }) {
  const prevViews = S.views;
  S.data = data;
  S.views = mergeFeeds(data.matches, data.status);
  S.schedIdx = scheduleIndex(data.schedule);
  S.players = indexPlayers(data.players);
  S.error = null;

  if (!first) {
    const msgs = followedChanges(prevViews, S.views, follows.ids(), S.players);
    if (msgs.length) els.live.textContent = msgs.join(". ");
  }
  if (first) {
    const hash = parseHash(location.hash);
    S.selected = hash.d && DAY_RE.test(hash.d) ? hash.d : todayKey();
    S.scrollStrip = true;
    handleShare(hash.f);
  }
  render();
}

// schedule.json arrived after the page was drawn (it is never waited for). Not a first load, and it leaves any
// error the main feeds reported in place.
function onSchedule(data) {
  S.data = { ...S.data, schedule: data.schedule, scheduleState: data.scheduleState };
  S.schedIdx = scheduleIndex(data.schedule);
  if (S.calendar) S.calendar.update({ ...calendarSchedule(ctx(S.selected)), scheduleLoading: false });
  render();
}

function onError(err) {
  S.error = err;
  render();
}

function handleShare(code) {
  if (!code) return;
  const ids = decodeShare(code);
  try { history.replaceState(null, "", location.pathname + location.search + buildHash({ d: parseHash(location.hash).d })); } catch { /* ignore */ }
  if (ids && ids.length) openImport(ids);
}

// ── boot ────────────────────────────────────────────────────────────────────
function boot() {
  mountThemeButton($("theme-btn"), storage);
  $("legend-btn").addEventListener("click", (e) => legendSheet({ from: e.currentTarget }));
  $("follow-btn").addEventListener("click", (e) => openFollowing(e.currentTarget));
  follows.subscribe(() => render());
  keepFollowsFresh(follows);
  window.addEventListener("hashchange", () => {
    const hash = parseHash(location.hash);
    if (hash.f) handleShare(hash.f);
    else if (S.data) {
      // No d= in the URL means today (selectDay drops it for today), so browser back to a bare URL must land on today too.
      const d = hash.d && DAY_RE.test(hash.d) ? hash.d : todayKey();
      if (d !== S.selected) selectDay(d);
    }
  });
  window.addEventListener("pageshow", (e) => { if (e.persisted) poller.refresh(); });

  poller = createPoller({
    source, clock: clockMs,
    delay: (data) => pollDelay(shouldPollFast(mergeFeeds(data.matches, data.status), data.status, nowDate())),
    onData, onError, onSchedule,
  });
  poller.start();
  setInterval(() => { if (S.data && document.visibilityState !== "hidden") render(); }, 30_000);
  render();
}

boot();
