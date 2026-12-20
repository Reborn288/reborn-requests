// «Reportes»: anyone searches Reborn's catalog, picks the version that fails
// (a film, an episode or a season pack), says why and sends it; the same
// version and reason adds «a mí también» to the report already open. With a
// collaborator or uploader token, each report also gets En revisión /
// Resuelto / Descartar.
import { ApiError, call, chip, el, notice, poster, REASONS, reasonText, reportStatusChip, reportWho, titleOf, tmdbLink, what } from "./common.js";

const NICK_KEY = "reborn.requests.nick";
const $ = (id) => document.getElementById(id);

const ERRORS = {
  rate_limited: "Has llegado al límite por ahora. Inténtalo más tarde.",
  busy: "Hay mucha gente buscando; inténtalo en unos segundos.",
  reborn: "El catálogo de Reborn no responde ahora mismo. Inténtalo más tarde.",
  no_catalog: "El buscador del catálogo no está disponible ahora mismo.",
  search_again: "Vuelve a buscarlo en el catálogo y elígelo otra vez.",
  taken: "Ese reporte lo está revisando otra persona.",
  forbidden: "No tienes permiso para esa acción.",
};
const errText = (e) => (e instanceof ApiError ? (ERRORS[e.code] ?? e.message) : "No se pudo completar. Inténtalo más tarde.");

/** { token(), me(), logout() } from the page. */
let ctx = null;
/** "" (all), "movie" or "series". */
let kind = "";
let listKind = "active";
let listType = "";
let listQuery = "";
let listSeq = 0;
let listTimer = 0;
let shown = 0;
let loaded = false;
/** The version being reported, as the catalog search gave it. */
let picked = null;

// ───── catalog search ─────

let suggestions = [];
let active = -1;
let typingTimer = 0;
let seq = 0;

const opt = (value, text) => el("option", { value }, text);
const pad = (n) => String(n).padStart(2, "0");

/** «Película», «T2 · capítulo 3», «Temporada 2 completa». */
function scopeOf(i) {
  if (i.kind === "movie") return "Película";
  if (i.season === null) return "Serie";
  if (i.episode === null) return `${i.season === 0 ? "Especiales" : `Temporada ${i.season}`} completa`;
  return `S${pad(i.season)}E${pad(i.episode)}`;
}

function size(b) {
  if (!b) return null;
  const gb = b / 1024 ** 3;
  return gb >= 1 ? `${gb.toLocaleString("es-ES", { maximumFractionDigits: 1 })} GB` : `${Math.round(b / 1024 ** 2)} MB`;
}

/** The facts of a version on one line: title, scope, quality, languages, size. */
function facts(i) {
  return [i.show ? `${i.show}${i.year ? ` (${i.year})` : ""}` : null, scopeOf(i), i.resolution, i.language, size(i.size)].filter(Boolean).join(" · ");
}

function closeSuggest() {
  $("r-suggest").classList.add("hidden");
  $("rq").setAttribute("aria-expanded", "false");
  active = -1;
}

function renderSuggest() {
  const box = $("r-suggest");
  if (suggestions.length === 0) box.replaceChildren(el("li", { class: "muted empty" }, "Nada en el catálogo con eso."));
  else {
    box.replaceChildren(
      ...suggestions.map((h, i) => {
        const li = el(
          "li",
          { role: "option", id: `r-opt-${i}`, "aria-selected": String(i === active), class: i === active ? "active" : "" },
          el("div", { class: "s-body" }, el("div", { class: "rel" }, h.name), el("div", { class: "muted small" }, facts(h))),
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
    const params = new URLSearchParams({ q });
    if (kind) params.set("type", kind);
    const r = await call("GET", `/api/catalog?${params}`);
    if (mine !== seq) return;
    suggestions = r.items.slice(0, 30);
    active = -1;
    renderSuggest();
  } catch (e) {
    if (mine === seq) {
      closeSuggest();
      notice($("r-msg"), errText(e), false);
    }
  }
}

/** `h`: a version from the catalog, or null for a report with no title. */
function choose(h) {
  closeSuggest();
  notice($("r-msg"), "");
  picked = h ?? { untitled: true };
  $("r-pick-title").textContent = h ? (h.show ?? h.name) : "Reporte sin título";
  $("r-pick-sub").textContent = h ? facts(h) : "Para lo que no encuentras en el catálogo o no es de un título concreto. Cuéntalo con detalle.";
  $("r-pick-release").textContent = h ? h.name : "";
  $("r-subject-box").classList.toggle("hidden", !!h);
  $("r-pick").classList.remove("hidden");
  syncDetailRequired();
  (h ? $("r-reason") : $("r-subject")).focus();
}

function closePick() {
  picked = null;
  $("r-pick").classList.add("hidden");
}

function syncDetailRequired() {
  const other = $("r-reason").value === "other";
  const untitled = !!picked?.untitled;
  $("r-detail-req").textContent = untitled ? "(obligatorio)" : other ? "(obligatorio con «Otro»)" : "(opcional)";
  $("r-detail").required = other || untitled;
}

async function send() {
  if (!picked) return;
  const reason = $("r-reason").value;
  const detail = $("r-detail").value.trim();
  if ((reason === "other" || picked.untitled) && !detail) return notice($("r-msg"), "Cuenta qué pasa: hace falta para poder revisarlo.", false);
  const nick = $("r-nick").value.trim();
  try {
    localStorage.setItem(NICK_KEY, nick);
  } catch {
    /* ignore */
  }
  $("r-send").disabled = true;
  try {
    const r = await call("POST", "/api/reports", {
      body: picked.untitled
        ? { untitled: true, subject: $("r-subject").value.trim() || undefined, reason, detail, nick: nick || undefined }
        : { release_id: picked.id, reason, detail: detail || undefined, nick: nick || undefined },
    });
    notice($("r-msg"), r.created ? "¡Reporte enviado! Gracias." : r.counted ? "Ya estaba reportado: tu reporte suma a ese." : "Ya lo habías reportado hoy.", true);
    $("r-detail").value = "";
    $("r-subject").value = "";
    $("rq").value = "";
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
    x.tmdb_id ? poster(x.poster, true) : el("div", { class: "poster small" }, el("span", { class: "poster-text" }, "?")),
    el(
      "div",
      { class: "body" },
      el("div", { class: "t" }, titleOf(x)),
      el("div", { class: "small" }, el("strong", {}, reasonText(x.reason)), el("span", { class: "muted" }, ` · ${what(x)}${x.tmdb_id ? " · " : ""}`), tmdbLink(x)),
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
    typingTimer = setTimeout(() => suggest(q), 300);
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
  $("r-pick-close").addEventListener("click", closePick);
  $("r-send").addEventListener("click", send);
  $("r-untitled").addEventListener("click", () => choose(null));
}

/** What the server offers (from /api/info). */
export function setReportsInfo(i) {
  const on = i.catalog !== false;
  $("r-search-box").classList.toggle("hidden", !on);
  $("r-no-catalog").classList.toggle("hidden", on);
}
