// «Reportes»: anyone finds a title Reborn already has, picks what fails (the
// film, the series, a season or an episode), says why and sends it; the same
// title, scope and reason adds «a mí también» to the report already open.
// With a collaborator or uploader token, each report also gets En revisión /
// Resuelto / Descartar.
import { ApiError, call, chip, el, notice, poster, REASONS, reasonText, reportStatusChip, reportWho, titleOf, tmdbLink, what } from "./common.js";

const NICK_KEY = "reborn.requests.nick";
const $ = (id) => document.getElementById(id);

const ERRORS = {
  rate_limited: "Has llegado al límite de reportes por hoy. Inténtalo mañana.",
  not_on_tmdb: "Ese título no está en TMDB.",
  busy: "Hay mucha gente buscando; inténtalo en unos segundos.",
  not_in_reborn: "Reborn no tiene eso, así que no hay nada que reportar: pídelo en «Peticiones».",
  no_search: "La búsqueda por título no está disponible.",
  taken: "Ese reporte lo está revisando otra persona.",
  forbidden: "No tienes permiso para esa acción.",
};
const errText = (e) => (e instanceof ApiError ? (ERRORS[e.code] ?? e.message) : "No se pudo completar. Inténtalo más tarde.");

/** { token(), me(), logout() } from the page. */
let ctx = null;
let kind = "movie";
let rebornOn = false;
let listKind = "active";
let listType = "";
let listQuery = "";
let listSeq = 0;
let listTimer = 0;
let shown = 0;
let loaded = false;
/** The title being reported: { kind, tmdb_id, title, year, poster, in_reborn, seasons }. */
let picked = null;

// ───── autocomplete ─────

let suggestions = [];
let active = -1;
let typingTimer = 0;
let seq = 0;

function closeSuggest() {
  $("r-suggest").classList.add("hidden");
  $("rq").setAttribute("aria-expanded", "false");
  active = -1;
}

function renderSuggest() {
  const box = $("r-suggest");
  if (suggestions.length === 0) box.replaceChildren(el("li", { class: "muted empty" }, "Sin resultados."));
  else {
    box.replaceChildren(
      ...suggestions.map((h, i) => {
        const li = el(
          "li",
          { role: "option", id: `r-opt-${i}`, "aria-selected": String(i === active), class: i === active ? "active" : "" },
          poster(h.poster, true),
          el(
            "div",
            { class: "s-body" },
            el("div", { class: "t" }, h.title, h.year ? el("span", { class: "muted" }, ` (${h.year})`) : null),
            h.original_title && h.original_title !== h.title ? el("div", { class: "muted small" }, h.original_title) : null,
          ),
          h.in_reborn === true ? chip("En Reborn", "good") : h.in_reborn === false ? chip("No está en Reborn") : null,
        );
        li.addEventListener("mousedown", (e) => {
          e.preventDefault();
          choose(h);
        });
        return li;
      }),
    );
  }
  box.classList.remove("hidden");
  $("rq").setAttribute("aria-expanded", "true");
  if (active >= 0) $("rq").setAttribute("aria-activedescendant", `r-opt-${active}`);
  else $("rq").removeAttribute("aria-activedescendant");
}

async function suggest(q) {
  const mine = ++seq;
  try {
    const r = await call("GET", `/api/search?${new URLSearchParams({ type: kind, q })}`);
    if (mine !== seq) return;
    suggestions = r.results.slice(0, 10);
    active = -1;
    renderSuggest();
    if (rebornOn && suggestions.length) markReborn(mine, kind, suggestions);
  } catch (e) {
    if (mine === seq) {
      closeSuggest();
      notice($("r-msg"), errText(e), false);
    }
  }
}

async function markReborn(mine, k, hits) {
  try {
    const r = await call("GET", `/api/reborn?${new URLSearchParams({ type: k, ids: hits.map((h) => h.tmdb_id).join(",") })}`);
    for (const h of hits) h.in_reborn = r.have[h.tmdb_id] === true;
    if (mine === seq && !$("r-suggest").classList.contains("hidden")) renderSuggest();
    if (picked && hits.includes(picked.src)) showPickStatus();
  } catch {
    /* no marks */
  }
}

// ───── picked title ─────

const opt = (value, text) => el("option", { value }, text);
const seasonName = (s) => (s === 0 ? "Especiales" : `Temporada ${s}`);

/** Episodes of a season that can be reported: those Reborn has, or all when it cannot tell. */
function reportable(season) {
  if (season.have) return season.complete ? Array.from({ length: season.episodes }, (_, i) => i + 1) : season.have;
  return Array.from({ length: season.episodes }, (_, i) => i + 1);
}

function fillEpisodes() {
  const s = $("r-season-sel").value;
  const season = picked?.seasons?.find((x) => String(x.season) === s);
  const eps = season ? reportable(season) : [];
  $("r-episode-box").classList.toggle("hidden", !season || eps.length === 0);
  if (!season) return;
  $("r-episode-sel").replaceChildren(opt("", "Toda la temporada"), ...eps.map((n) => opt(String(n), `Capítulo ${n}`)));
}

/** `h`: a search hit or { tmdb_id } from a pasted link; `season`/`episode` preselect a series' scope. */
async function choose(h, season = null, episode = null) {
  closeSuggest();
  $("rq").value = "";
  notice($("r-msg"), "");
  picked = { kind, ...h, seasons: null, src: h };
  $("r-pick-poster").replaceChildren(poster(h.poster, false, h.title ?? ""));
  $("r-pick-title").replaceChildren(h.title ? el("span", {}, h.title, h.year ? el("span", { class: "muted" }, ` (${h.year})`) : null) : `TMDB ${h.tmdb_id}`);
  $("r-pick-series").classList.toggle("hidden", kind !== "series");
  $("r-pick").classList.remove("hidden");
  showPickStatus();
  if (kind === "series") {
    // what was typed (a pasted link) stays chosen even if TMDB cannot list the seasons
    $("r-season-sel").replaceChildren(opt("", "La serie en general"), ...(season !== null ? [opt(String(season), seasonName(season))] : []));
    $("r-season-sel").value = season === null ? "" : String(season);
    $("r-episode-sel").replaceChildren(opt("", "Toda la temporada"), ...(episode !== null ? [opt(String(episode), `Capítulo ${episode}`)] : []));
    $("r-episode-sel").value = episode === null ? "" : String(episode);
    $("r-episode-box").classList.toggle("hidden", season === null);
    try {
      const r = await call("GET", `/api/tv/${h.tmdb_id}/seasons`);
      if (picked?.tmdb_id !== h.tmdb_id) return;
      // only seasons Reborn has something of (all when it cannot tell)
      const known = r.seasons.some((s) => s.have !== undefined);
      picked.seasons = r.seasons.filter((s) => !known || s.complete || s.have?.length);
      if (known && picked.seasons.length === 0) picked.src.in_reborn = false;
      $("r-season-sel").replaceChildren(
        opt("", "La serie en general"),
        ...picked.seasons.map((s) => opt(String(s.season), seasonName(s.season))),
      );
      if (season !== null) $("r-season-sel").value = String(season);
      fillEpisodes();
      if (episode !== null) $("r-episode-sel").value = String(episode);
      showPickStatus();
    } catch (e) {
      // without TMDB search (a pasted link), what was typed is what is reported
      if (!(e instanceof ApiError && e.code === "no_search")) notice($("r-msg"), errText(e), false);
    }
  }
  if (rebornOn && h.in_reborn === undefined && h.title) markReborn(-1, kind, [h]);
  $("r-reason").focus();
}

function showPickStatus() {
  const none = picked?.src.in_reborn === false;
  $("r-send").disabled = none;
  $("r-pick-status").replaceChildren(none ? chip("Reborn no lo tiene: no hay nada que reportar. Pídelo en «Peticiones».", "bad") : "");
}

function closePick() {
  picked = null;
  $("r-pick").classList.add("hidden");
}

function syncDetailRequired() {
  const other = $("r-reason").value === "other";
  $("r-detail-req").textContent = other ? "(obligatorio con «Otro»)" : "(opcional)";
  $("r-detail").required = other;
}

async function send() {
  if (!picked) return;
  const reason = $("r-reason").value;
  const detail = $("r-detail").value.trim();
  if (reason === "other" && !detail) return notice($("r-msg"), "Cuenta qué pasa: con «Otro» hace falta.", false);
  const season = picked.kind === "series" && $("r-season-sel").value !== "" ? Number($("r-season-sel").value) : null;
  const episode = season !== null && !$("r-episode-box").classList.contains("hidden") && $("r-episode-sel").value !== "" ? Number($("r-episode-sel").value) : null;
  const nick = $("r-nick").value.trim();
  try {
    localStorage.setItem(NICK_KEY, nick);
  } catch {
    /* ignore */
  }
  $("r-send").disabled = true;
  try {
    const r = await call("POST", "/api/reports", {
      body: {
        type: picked.kind,
        tmdb_id: picked.tmdb_id,
        season,
        episode,
        reason,
        release: $("r-release").value.trim() || undefined,
        detail: detail || undefined,
        nick: nick || undefined,
      },
    });
    notice($("r-msg"), r.created ? "¡Reporte enviado! Gracias." : r.counted ? "Ya estaba reportado: tu reporte suma a ese." : "Ya lo habías reportado hoy.", true);
    $("r-release").value = "";
    $("r-detail").value = "";
    closePick();
    load();
  } catch (e) {
    notice($("r-msg"), errText(e), false);
  } finally {
    $("r-send").disabled = false;
  }
}

// ───── list ─────

const ACTIONS = [
  ["in_review", "En revisión", ""],
  ["resolved", "Resuelto", "outline"],
  ["dismissed", "Descartar", "outline"],
  ["open", "A abierto", "secondary"],
];
const ACTIVE = new Set(["open", "in_review"]);

async function decide(x, status, button) {
  let note;
  if (status === "resolved" || status === "dismissed") {
    const n = prompt(status === "resolved" ? "Qué se ha hecho (opcional, se mostrará):" : "Por qué se descarta (opcional, se mostrará):", x.note ?? "");
    if (n === null) return;
    note = n;
  }
  button.disabled = true;
  try {
    await call("POST", `/api/reports/${x.id}/status`, { auth: ctx.token(), body: note === undefined ? { status } : { status, note } });
    load();
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return ctx.logout();
    notice($("r-list-msg"), errText(e), false);
    button.disabled = false;
  }
}

function meToo(x) {
  if (!ACTIVE.has(x.status)) return chip(`+${x.votes}`);
  const b = el("button", { type: "button", class: "outline small-btn", title: "A mí también me pasa" }, `A mí también · ${x.votes}`);
  b.addEventListener("click", async () => {
    b.disabled = true;
    try {
      const r = await call("POST", `/api/reports/${x.id}/vote`);
      b.textContent = `A mí también · ${r.report.votes}`;
      notice($("r-list-msg"), r.counted ? "Anotado: a ti también te pasa." : "Ya lo habías marcado hoy.", true);
    } catch (e) {
      notice($("r-list-msg"), errText(e), false);
      b.disabled = false;
    }
  });
  return b;
}

function row(x) {
  const me = ctx.me();
  const canChange = !!me && !(x.status === "in_review" && x.mine === false);
  const buttons = canChange
    ? ACTIONS.filter(([s]) => s !== x.status).map(([s, label, cls]) => {
        const b = el("button", { type: "button", class: `${cls} small-btn` }, label);
        b.addEventListener("click", () => decide(x, s, b));
        return b;
      })
    : [];
  return el(
    "li",
    {},
    poster(x.poster, true),
    el(
      "div",
      { class: "body" },
      el("div", { class: "t" }, titleOf(x)),
      el("div", { class: "small" }, el("strong", {}, reasonText(x.reason)), el("span", { class: "muted" }, ` · ${what(x)} · `), tmdbLink(x)),
      x.release ? el("div", { class: "release muted" }, x.release) : null,
      x.detail ? el("div", { class: "detail small" }, x.detail) : null,
      x.note ? el("div", { class: "small note" }, el("span", { class: "muted" }, "Respuesta: "), x.note) : null,
      el("div", { class: "muted small" }, reportWho(x).join(" · ")),
      buttons.length ? el("div", { class: "decide mt" }, ...buttons) : null,
    ),
    el("div", { class: "side" }, reportStatusChip(x.status), meToo(x)),
  );
}

async function load(more = false) {
  loaded = true;
  const mine = ++listSeq;
  const offset = more ? shown : 0;
  const params = new URLSearchParams({ status: listKind, offset: String(offset) });
  if (listType) params.set("type", listType);
  if (listQuery) params.set("q", listQuery);
  try {
    const r = await call("GET", `/api/reports?${params}`, { auth: ctx.token() || undefined });
    if (mine !== listSeq) return;
    const empty = listQuery
      ? "No hay reportes que coincidan."
      : { active: "No hay nada reportado ahora mismo.", resolved: "Todavía no hay reportes resueltos.", dismissed: "No hay reportes descartados." }[listKind];
    shown = offset + r.items.length;
    if (more) $("r-list").append(...r.items.map(row));
    else $("r-list").replaceChildren(...(r.items.length === 0 ? [el("li", { class: "muted" }, empty)] : r.items.map(row)));
    $("r-count").textContent = r.total ? `${r.total}` : "";
    $("r-more").classList.toggle("hidden", shown >= r.total);
    if (!more) notice($("r-list-msg"), "");
  } catch (e) {
    if (mine !== listSeq) return;
    if (e instanceof ApiError && e.status === 401 && ctx.token()) return ctx.logout();
    if (!more) $("r-list").replaceChildren(el("li", { class: "muted" }, errText(e)));
    else notice($("r-list-msg"), errText(e), false);
  }
}

/** Reloads the list if it was ever shown (e.g. after signing in or out). */
export function refreshReports() {
  if (loaded) load();
}

/** Called when the «Reportes» tab opens. */
export function showReports() {
  if (!loaded) load();
}

/** A TMDB id from a pasted link (themoviedb.org/movie/78-…, /tv/1399) or a bare number. */
function parseTmdb(text) {
  const t = text.trim();
  const m = t.match(/themoviedb\.org\/(movie|tv)\/(\d+)/i);
  if (m) return { kind: m[1].toLowerCase() === "tv" ? "series" : "movie", id: Number(m[2]) };
  if (/^\d{1,8}$/.test(t) && Number(t) > 0) return { kind: null, id: Number(t) };
  return null;
}

export function initReports(c) {
  ctx = c;
  $("r-nick").value = localStorage.getItem(NICK_KEY) ?? "";
  $("r-reason").replaceChildren(...REASONS.map(([k, t]) => opt(k, t)));
  $("r-reason").addEventListener("change", syncDetailRequired);
  syncDetailRequired();
  for (const b of document.querySelectorAll("[data-rkind]")) {
    b.addEventListener("click", () => {
      kind = b.dataset.rkind;
      for (const o of document.querySelectorAll("[data-rkind]")) o.setAttribute("aria-pressed", String(o === b));
      $("r-manual-series").classList.toggle("hidden", kind !== "series");
      $("rq").placeholder = kind === "series" ? "Escribe el nombre de una serie que esté en Reborn" : "Escribe un título que esté en Reborn";
      closePick();
      closeSuggest();
      suggestions = [];
      if ($("rq").value.trim().length >= 2) suggest($("rq").value.trim());
      notice($("r-msg"), "");
    });
  }
  for (const b of document.querySelectorAll("[data-r-list]")) {
    b.addEventListener("click", () => {
      listKind = b.dataset.rList;
      for (const o of document.querySelectorAll("[data-r-list]")) o.setAttribute("aria-pressed", String(o === b));
      load();
    });
  }
  for (const b of document.querySelectorAll("[data-r-type]")) {
    b.addEventListener("click", () => {
      listType = b.dataset.rType;
      for (const o of document.querySelectorAll("[data-r-type]")) o.setAttribute("aria-pressed", String(o === b));
      load();
    });
  }
  $("r-more").addEventListener("click", () => load(true));
  $("r-q").addEventListener("input", () => {
    clearTimeout(listTimer);
    listTimer = setTimeout(() => {
      const next = $("r-q").value.trim();
      if (next === listQuery) return;
      listQuery = next;
      load();
    }, 250);
  });
  $("rq").addEventListener("input", () => {
    clearTimeout(typingTimer);
    const q = $("rq").value.trim();
    if (q.length < 2) {
      seq++;
      return closeSuggest();
    }
    typingTimer = setTimeout(() => suggest(q), 250);
  });
  $("rq").addEventListener("keydown", (e) => {
    const openList = !$("r-suggest").classList.contains("hidden") && suggestions.length > 0;
    if (e.key === "ArrowDown" && openList) {
      e.preventDefault();
      active = (active + 1) % suggestions.length;
      renderSuggest();
    } else if (e.key === "ArrowUp" && openList) {
      e.preventDefault();
      active = (active - 1 + suggestions.length) % suggestions.length;
      renderSuggest();
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (openList) choose(suggestions[Math.max(active, 0)]);
    } else if (e.key === "Escape") closeSuggest();
  });
  $("rq").addEventListener("blur", () => setTimeout(closeSuggest, 100));
  $("rq").addEventListener("focus", () => {
    if (suggestions.length && $("rq").value.trim().length >= 2) renderSuggest();
  });
  $("r-season-sel").addEventListener("change", fillEpisodes);
  $("r-pick-close").addEventListener("click", closePick);
  $("r-send").addEventListener("click", send);
  for (const [id, max] of [["r-m-season", 3], ["r-m-episode", 4]]) {
    $(id).addEventListener("input", () => ($(id).value = $(id).value.replace(/\D/g, "").slice(0, max)));
  }
  const fromLink = (e) => {
    e.preventDefault();
    const p = parseTmdb($("r-link").value);
    if (!p) return notice($("r-msg"), "No es un enlace ni un id de TMDB válido.", false);
    if (p.kind && p.kind !== kind) document.querySelector(`[data-rkind="${p.kind}"]`).click();
    const num = (v) => (v.trim() === "" ? null : Number(v));
    const season = kind === "series" ? num($("r-m-season").value) : null;
    choose({ tmdb_id: p.id, title: null }, season, season !== null ? num($("r-m-episode").value) : null);
  };
  $("r-link-form").addEventListener("submit", fromLink);
  $("r-link-go").addEventListener("click", fromLink);
}

/** What the server offers (from /api/info). */
export function setReportsInfo(i) {
  rebornOn = !!i.reborn;
  $("r-search-box").classList.toggle("hidden", !i.search);
  $("r-link-form").classList.toggle("hidden", !!i.search);
}
