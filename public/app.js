// Public page: anyone finds a title (autocomplete over TMDB, or a pasted TMDB
// link when the server has no key), picks the film, a whole series, a season
// or one episode, and asks; and votes on what others asked for. With a
// collaborator token, each request also gets Accept / Done / Reject.
import { ApiError, call, chip, el, notice, poster, statusChip, titleOf, tmdbLink, what } from "./common.js";

const TOKEN_KEY = "reborn.requests.token";
const NICK_KEY = "reborn.requests.nick";
const $ = (id) => document.getElementById(id);
let token = localStorage.getItem(TOKEN_KEY) ?? "";
let me = null;
let kind = "movie";
let listKind = "open";
/** "" (all), "movie" or "series". */
let listType = "";
let listQuery = "";
let listSeq = 0;
let listTimer = 0;
/** Requests shown so far in the list (it grows with «Mostrar más»). */
let shown = 0;
/** The title being asked for: { kind, tmdb_id, title, year, poster, status, seasons }. */
let picked = null;
/** The server checks Reborn: titles it has show as available and cannot be asked for. */
let rebornOn = false;
const IN_REBORN = "Ya en Reborn";

const ERRORS = {
  rate_limited: "Has llegado al límite por ahora. Inténtalo más tarde.",
  not_on_tmdb: "Ese título no está en TMDB.",
  busy: "Hay mucha gente buscando; inténtalo en unos segundos.",
  in_reborn: "Ya está disponible en Reborn, no hace falta pedirlo.",
  no_search: "La búsqueda por título no está disponible.",
  taken: "Ya la tiene otra persona en curso.",
  forbidden: "No tienes permiso para esa acción.",
  too_large: "Petición demasiado grande.",
};
const errText = (e) => (e instanceof ApiError ? (ERRORS[e.code] ?? e.message) : "No se pudo completar. Inténtalo más tarde.");

// ───── collaborator session ─────

function setCollaborator(m) {
  me = m;
  $("who").textContent = m ? `${m.uploader ? "Subidor" : "Colaborador"}: ${m.label}` : "";
  $("who").classList.toggle("hidden", !m);
  $("logout").classList.toggle("hidden", !m);
  $("collab").classList.toggle("hidden", !!m);
  const canReject = !!m && !m.uploader;
  $("tab-rejected").classList.toggle("hidden", !canReject);
  if (!canReject && listKind === "rejected") selectList("open");
}

function logout() {
  token = "";
  localStorage.removeItem(TOKEN_KEY);
  setCollaborator(null);
  loadList();
}

async function checkToken() {
  if (!token) return setCollaborator(null);
  try {
    setCollaborator(await call("GET", "/api/me", { auth: token }));
    $("login-msg").replaceChildren();
  } catch (e) {
    if (e instanceof ApiError && (e.status === 401 || e.status === 429)) {
      notice($("login-msg"), e.status === 401 ? "Token no válido o revocado." : ERRORS.rate_limited, false);
      $("collab").open = true;
      token = "";
      localStorage.removeItem(TOKEN_KEY);
    }
    setCollaborator(null);
  }
}

// ───── asking ─────

/** Sends a request; returns the answer, or null after showing the error. */
async function ask(k, id, season, episode, button) {
  if (button) button.disabled = true;
  try {
    const nick = $("nick").value.trim();
    try {
      localStorage.setItem(NICK_KEY, nick);
    } catch {
      /* ignore */
    }
    const r = await call("POST", "/api/requests", { body: { type: k, tmdb_id: id, season, episode, nick: nick || undefined } });
    const s = r.request.status;
    const text = r.created
      ? "¡Petición enviada!"
      : s === "done"
        ? "Ya está hecha."
        : s === "rejected"
          ? "Esa petición no se aceptó."
          : r.counted
            ? "Voto añadido a una petición que ya existía."
            : "Ya la habías votado hoy.";
    notice($("msg"), text, true);
    loadList();
    return r;
  } catch (e) {
    notice($("msg"), errText(e), false);
    if (e instanceof ApiError && e.code === "in_reborn") loadList();
    return null;
  } finally {
    if (button) button.disabled = false;
  }
}

// ───── autocomplete ─────

let suggestions = [];
let active = -1;
let typingTimer = 0;
let seq = 0;

function closeSuggest() {
  $("suggest").classList.add("hidden");
  $("q").setAttribute("aria-expanded", "false");
  active = -1;
}

function renderSuggest() {
  const box = $("suggest");
  if (suggestions.length === 0) {
    box.replaceChildren(el("li", { class: "muted empty" }, "Sin resultados."));
  } else {
    box.replaceChildren(
      ...suggestions.map((h, i) => {
        const li = el(
          "li",
          { role: "option", id: `opt-${i}`, "aria-selected": String(i === active), class: i === active ? "active" : "" },
          poster(h.poster, true),
          el(
            "div",
            { class: "s-body" },
            el("div", { class: "t" }, h.title, h.year ? el("span", { class: "muted" }, ` (${h.year})`) : null),
            h.original_title && h.original_title !== h.title ? el("div", { class: "muted small" }, h.original_title) : null,
          ),
          h.in_reborn ? chip(kind === "movie" ? IN_REBORN : "En Reborn", "good") : h.status ? statusChip(h.status) : null,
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
  $("q").setAttribute("aria-expanded", "true");
  if (active >= 0) $("q").setAttribute("aria-activedescendant", `opt-${active}`);
  else $("q").removeAttribute("aria-activedescendant");
}

async function suggest(q) {
  const mine = ++seq;
  try {
    const r = await call("GET", `/api/search?${new URLSearchParams({ type: kind, q })}`);
    if (mine !== seq) return; // a newer keystroke won
    suggestions = r.results.slice(0, 10);
    active = -1;
    renderSuggest();
    if (rebornOn && suggestions.length) markReborn(mine, kind, suggestions);
  } catch (e) {
    if (mine === seq) {
      closeSuggest();
      notice($("msg"), errText(e), false);
    }
  }
}

/** Marks the suggestions Reborn already has (after they show, so typing stays quick). */
async function markReborn(mine, k, hits) {
  try {
    const r = await call("GET", `/api/reborn?${new URLSearchParams({ type: k, ids: hits.map((h) => h.tmdb_id).join(",") })}`);
    for (const h of hits) h.in_reborn = r.have[h.tmdb_id] === true;
    if (mine === seq && !$("suggest").classList.contains("hidden")) renderSuggest();
    if (picked && picked.kind === "movie" && hits.includes(picked.src)) showPickStatus();
  } catch {
    /* no marks */
  }
}

// ───── picked title ─────

const opt = (value, text) => el("option", { value }, text);

function fillEpisodes() {
  const s = $("season-sel").value;
  const season = picked?.seasons?.find((x) => String(x.season) === s);
  $("episode-box").classList.toggle("hidden", !season || season.episodes === 0);
  if (!season) return;
  const have = new Set(season.have ?? []);
  $("episode-sel").replaceChildren(
    opt("", "Toda la temporada"),
    ...Array.from({ length: season.episodes }, (_, i) => {
      const o = opt(String(i + 1), `Capítulo ${i + 1}${have.has(i + 1) ? " · ya en Reborn" : ""}`);
      o.disabled = have.has(i + 1);
      return o;
    }),
  );
}

async function choose(h) {
  closeSuggest();
  $("q").value = "";
  notice($("msg"), "");
  picked = { kind, ...h, seasons: null, src: h };
  $("pick-poster").replaceChildren(poster(h.poster, false, h.title));
  $("pick-title").replaceChildren(el("span", {}, h.title, h.year ? el("span", { class: "muted" }, ` (${h.year})`) : null));
  showPickStatus();
  $("pick-series").classList.toggle("hidden", kind !== "series");
  $("pick").classList.remove("hidden");
  if (kind === "series") {
    $("season-sel").replaceChildren(opt("", "La serie completa"));
    $("episode-box").classList.add("hidden");
    try {
      const r = await call("GET", `/api/tv/${h.tmdb_id}/seasons`);
      if (picked?.tmdb_id !== h.tmdb_id) return;
      picked.seasons = r.seasons;
      const done = " · ya en Reborn";
      const whole = opt("", `La serie completa${r.complete ? done : ""}`);
      whole.disabled = r.complete === true;
      $("season-sel").replaceChildren(
        whole,
        ...r.seasons.map((s) => {
          const partial = !s.complete && s.have?.length ? ` · ${s.have.length} en Reborn` : "";
          const o = opt(String(s.season), `${s.season === 0 ? "Especiales" : `Temporada ${s.season}`}${s.episodes ? ` (${s.episodes} cap.)` : ""}${s.complete ? done : partial}`);
          o.disabled = s.complete === true;
          return o;
        }),
      );
      firstEnabled($("season-sel"));
      fillEpisodes();
      showPickStatus();
    } catch (e) {
      notice($("msg"), errText(e), false);
    }
  }
  if (rebornOn && kind === "movie" && h.in_reborn === undefined) markReborn(-1, "movie", [h]);
  if (!$("pick-ask").disabled) $("pick-ask").focus();
}

function showPickStatus() {
  const h = picked;
  let all = false;
  if (h.kind === "movie") all = h.src.in_reborn === true;
  else all = !!h.seasons && [...$("season-sel").options].every((o) => o.disabled);
  $("pick-ask").disabled = all;
  $("pick-status").replaceChildren(
    all
      ? chip(h.kind === "movie" ? "Ya disponible en Reborn" : "Todo está ya disponible en Reborn", "good")
      : h.status === "done"
        ? chip("Ya está hecha", "good")
        : h.status === "rejected"
          ? chip("Se pidió y no se aceptó", "bad")
          : h.status
            ? chip("Ya está pedida: tu petición suma un voto", "info")
            : h.kind === "series" && h.src.in_reborn
              ? chip("Reborn ya tiene parte: lo que ya está sale marcado", "info")
              : "",
  );
}

/** Keeps a select on an option that can be asked for (or the first one). */
function firstEnabled(sel) {
  if (!sel.selectedOptions[0]?.disabled) return;
  const o = [...sel.options].find((x) => !x.disabled);
  if (o) sel.value = o.value;
}

function closePick() {
  picked = null;
  $("pick").classList.add("hidden");
}

// ───── list ─────

const DECISIONS = [
  ["in_progress", "En curso", ""],
  ["approved", "Aceptar", "outline"],
  ["done", "Hecha", "outline"],
  ["rejected", "Rechazar", "outline"],
  ["pending", "A pendiente", "secondary"],
];
const UPLOADER_ALLOWED = new Set(["in_progress", "approved", "done"]);

async function decide(x, status) {
  let note;
  if (status === "done" || status === "rejected") {
    const n = prompt(status === "done" ? "Nota para quien lo pidió (opcional):" : "Motivo (opcional, se mostrará):", x.note ?? "");
    if (n === null) return;
    note = n;
  }
  try {
    await call("POST", `/api/requests/${x.id}/status`, { auth: token, body: note === undefined ? { status } : { status, note } });
    notice($("list-msg"), "");
    loadList();
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) logout();
    notice($("list-msg"), errText(e), false);
  }
}

function item(x) {
  const open = x.status === "pending" || x.status === "approved" || x.status === "in_progress";
  const vote = open ? el("button", { type: "button", class: "outline", title: "Votar" }, `▲ ${x.votes}`) : chip(`▲ ${x.votes}`);
  if (open) vote.addEventListener("click", () => ask(x.type, x.tmdb_id, x.season, x.episode, vote));
  const by = [
    x.nick ? `pedida por ${x.nick}` : null,
    x.source ? `falta respecto a ${x.source}` : null,
    x.handled_by && x.status !== "pending"
      ? `${{ approved: "aceptada", in_progress: "en curso por", done: "hecha", rejected: "rechazada" }[x.status] ?? x.status}${x.status === "in_progress" ? "" : " por"} ${x.handled_by}`
      : x.status === "done"
        ? "hecha (ya en Reborn)"
        : null,
  ].filter(Boolean);
  const takenByOther = x.status === "in_progress" && x.mine === false;
  const allowed =
    me && !takenByOther
      ? DECISIONS.filter(([s]) => s !== x.status && (!me.uploader || UPLOADER_ALLOWED.has(s)))
      : [];
  const actions = allowed.length
    ? el(
        "div",
        { class: "decide" },
        ...allowed.map(([s, label, cls]) => {
          const text = me.uploader && s === "approved" && x.status === "in_progress" ? "Soltar" : label;
          const b = el("button", { type: "button", class: cls }, text);
          b.addEventListener("click", () => decide(x, s));
          return b;
        }),
      )
    : null;
  return el(
    "div",
    { class: "hit" },
    el("div", { class: "cover" }, poster(x.poster, false, x.title ?? `TMDB ${x.tmdb_id}`), el("div", { class: "badge" }, statusChip(x.status))),
    el("div", { class: "t" }, titleOf(x)),
    el("div", { class: "muted small" }, what(x), ...by.map((b) => el("div", {}, b))),
    x.note ? el("div", { class: "small note" }, x.note) : null,
    el("div", { class: "actions" }, vote, el("span", { class: "small" }, tmdbLink(x))),
    actions,
  );
}

/** Loads the list from the start, or the next page when `more`. */
async function loadList(more = false) {
  const mine = ++listSeq;
  const offset = more ? shown : 0;
  const params = new URLSearchParams({ status: listKind, offset: String(offset) });
  if (listType) params.set("type", listType);
  if (listQuery) params.set("q", listQuery);
  try {
    const r = await call("GET", `/api/requests?${params}`, { auth: token || undefined });
    if (mine !== listSeq) return;
    const empty = listQuery
      ? "No hay peticiones que coincidan."
      : {
          open: "Todavía no hay peticiones.",
          in_progress: "No hay peticiones en curso.",
          done: "Todavía no hay nada hecho.",
          rejected: "No hay peticiones rechazadas.",
        }[listKind];
    shown = offset + r.items.length;
    if (more) $("list").append(...r.items.map(item));
    else $("list").replaceChildren(...(r.items.length === 0 ? [el("p", { class: "muted" }, empty)] : r.items.map(item)));
    $("list-count").textContent = r.total ? `${r.total}` : "";
    $("list-more").classList.toggle("hidden", shown >= r.total);
  } catch (e) {
    if (mine !== listSeq) return;
    if (e instanceof ApiError && e.status === 401 && token) return logout();
    if (!more) $("list").replaceChildren(el("p", { class: "muted" }, errText(e)));
    else notice($("list-msg"), errText(e), false);
  }
}

function selectList(v) {
  listKind = v;
  for (const o of document.querySelectorAll("[data-list]")) o.setAttribute("aria-pressed", String(o.dataset.list === v));
  loadList();
}

/** A TMDB id from a pasted link (themoviedb.org/movie/78-…, /tv/1399) or a bare number. */
function parseTmdb(text) {
  const t = text.trim();
  const m = t.match(/themoviedb\.org\/(movie|tv)\/(\d+)/i);
  if (m) return { kind: m[1].toLowerCase() === "tv" ? "series" : "movie", id: Number(m[2]) };
  if (/^\d{1,8}$/.test(t) && Number(t) > 0) return { kind: null, id: Number(t) };
  return null;
}

const digits = (input, max) => input.addEventListener("input", () => (input.value = input.value.replace(/\D/g, "").slice(0, max)));
const numOrNull = (v) => (v.trim() === "" ? null : Number(v));

// ───── wiring ─────

$("nick").value = localStorage.getItem(NICK_KEY) ?? "";
$("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  token = $("token").value.trim();
  $("token").value = "";
  localStorage.setItem(TOKEN_KEY, token);
  await checkToken();
  loadList();
});
$("logout").addEventListener("click", logout);
for (const b of document.querySelectorAll("[data-kind]")) {
  b.addEventListener("click", () => {
    kind = b.dataset.kind;
    for (const o of document.querySelectorAll("[data-kind]")) o.setAttribute("aria-pressed", String(o === b));
    $("manual-series").classList.toggle("hidden", kind !== "series");
    $("q").placeholder = kind === "series" ? "Escribe el nombre de la serie" : "Escribe un título, p. ej. Blade Runner";
    closePick();
    closeSuggest();
    suggestions = [];
    if ($("q").value.trim().length >= 2) suggest($("q").value.trim());
    notice($("msg"), "");
  });
}
for (const b of document.querySelectorAll("[data-list]")) b.addEventListener("click", () => selectList(b.dataset.list));
for (const b of document.querySelectorAll("[data-list-type]")) {
  b.addEventListener("click", () => {
    listType = b.dataset.listType;
    for (const o of document.querySelectorAll("[data-list-type]")) o.setAttribute("aria-pressed", String(o === b));
    loadList();
  });
}
$("list-more").addEventListener("click", () => loadList(true));
$("list-q").addEventListener("input", () => {
  clearTimeout(listTimer);
  listTimer = setTimeout(() => {
    const next = $("list-q").value.trim();
    if (next === listQuery) return;
    listQuery = next;
    loadList();
  }, 250);
});

$("q").addEventListener("input", () => {
  clearTimeout(typingTimer);
  const q = $("q").value.trim();
  if (q.length < 2) {
    seq++;
    return closeSuggest();
  }
  typingTimer = setTimeout(() => suggest(q), 250);
});
$("q").addEventListener("keydown", (e) => {
  const openList = !$("suggest").classList.contains("hidden") && suggestions.length > 0;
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
$("q").addEventListener("blur", () => setTimeout(closeSuggest, 100));
$("q").addEventListener("focus", () => {
  if (suggestions.length && $("q").value.trim().length >= 2) renderSuggest();
});

$("season-sel").addEventListener("change", fillEpisodes);
$("pick-close").addEventListener("click", closePick);
$("pick-ask").addEventListener("click", async () => {
  if (!picked) return;
  const season = picked.kind === "series" ? numOrNull($("season-sel").value) : null;
  const episode = season !== null && !$("episode-box").classList.contains("hidden") ? numOrNull($("episode-sel").value) : null;
  const r = await ask(picked.kind, picked.tmdb_id, season, episode, $("pick-ask"));
  if (r) closePick();
});

digits($("m-season"), 3);
digits($("m-episode"), 4);
$("link-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const p = parseTmdb($("link").value);
  if (!p) return notice($("msg"), "No es un enlace ni un id de TMDB válido.", false);
  const k = p.kind ?? kind;
  const season = k === "series" ? numOrNull($("m-season").value) : null;
  if (k === "series" && season === null && $("m-episode").value.trim()) {
    return notice($("msg"), "Para pedir un capítulo indica también la temporada.", false);
  }
  const episode = season !== null ? numOrNull($("m-episode").value) : null;
  if (await ask(k, p.id, season, episode)) {
    $("link").value = "";
    $("m-season").value = "";
    $("m-episode").value = "";
  }
});

call("GET", "/api/info")
  .then((i) => {
    rebornOn = !!i.reborn;
    $("search-box").classList.toggle("hidden", !i.search);
    $("link-form").classList.toggle("hidden", i.search);
  })
  .catch(() => $("link-form").classList.remove("hidden"));
checkToken().then(() => loadList());
