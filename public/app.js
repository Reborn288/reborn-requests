// Public page: anyone finds a title (autocomplete over TMDB, or a pasted TMDB
// link when the server has no key), picks the film, a whole series, a season
// or one episode, and asks; and votes on what others asked for. With a
// collaborator token, each request also gets Accept / Done / Reject.
import { ApiError, call, chip, el, notice, poster, statusChip, titleOf } from "./common.js";
import { initReports, refreshReports, setReportsInfo, showReports } from "./reports.js";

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
  refreshReports();
}

function logout() {
  if ($("detail").open) closeDetail();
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
          : s === "check_id"
            ? "Reborn parece tenerla ya con otra id: está en «Revisar id»."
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
          : h.status === "check_id"
            ? chip("Reborn parece tenerla con otra id: está en «Revisar id»", "info")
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

// ───── list (one card per title) ─────

const DECISIONS = [
  ["in_progress", "En curso", ""],
  ["done", "Hecha", "outline"],
  ["rejected", "Rechazar", "outline"],
  ["check_id", "Revisar id", "outline"],
  ["pending", "A pendiente", "secondary"],
];
const UPLOADER_ALLOWED = new Set(["in_progress", "pending", "done", "check_id"]);
const OPEN_STATUSES = new Set(["pending", "in_progress"]);
/** Shown in a title without «ver cerradas»: open, or waiting for its id to be checked. */
const SHOWN_STATUSES = new Set([...OPEN_STATUSES, "check_id"]);
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const seasonName = (s) => (s === 0 ? "Especiales" : `Temporada ${s}`);

/** «Película», «Serie completa», «12 capítulos en 3 temporadas»… */
function scopeText(g) {
  if (g.type === "movie") return "Película";
  const rs = g.requests;
  const whole = rs.some((r) => r.season === null);
  const fullSeasons = new Set(rs.filter((r) => r.season !== null && r.episode === null).map((r) => r.season));
  const eps = rs.filter((r) => r.episode !== null);
  const epSeasons = new Set(eps.map((r) => r.season));
  const parts = [];
  if (whole) parts.push("Serie completa");
  if (fullSeasons.size) parts.push(fullSeasons.size === 1 ? `${seasonName([...fullSeasons][0])} entera` : `${fullSeasons.size} temporadas enteras`);
  if (eps.length) {
    const where = epSeasons.size === 1 ? seasonName([...epSeasons][0]).toLowerCase() : `${epSeasons.size} temporadas`;
    parts.push(`${plural(eps.length, "capítulo", "capítulos")} (${eps.length === 1 ? `T${eps[0].season}E${eps[0].episode}` : where})`);
  }
  return parts.join(" · ");
}

/** The status chip of a title: the status of all its requests, or how many are «En curso». */
function groupChip(g) {
  const ss = new Set(g.requests.map((r) => r.status));
  if (ss.size === 1) return statusChip([...ss][0]);
  const n = g.requests.filter((r) => r.status === "in_progress").length;
  return n ? chip(`${n} en curso`, "accent") : statusChip(g.requests[0].status);
}

/** The person asking for a request, its source and who has it, as short lines. */
function whoLines(x) {
  return [
    x.nick ? `pedida por ${x.nick}` : null,
    x.source ? `falta respecto a ${x.source}` : null,
    x.handled_by && x.status !== "pending"
      ? `${{ in_progress: "en curso por", done: "hecha", rejected: "rechazada", check_id: "marcada para revisar la id" }[x.status] ?? x.status}${x.status === "in_progress" ? "" : " por"} ${x.handled_by}`
      : x.status === "done"
        ? "hecha (ya en Reborn)"
        : x.status === "check_id"
          ? "Reborn ya tiene este fichero con otra id: no hace falta subirlo"
          : null,
  ].filter(Boolean);
}

function voteButton(x) {
  if (!OPEN_STATUSES.has(x.status)) return chip(`▲ ${x.votes}`);
  const b = el("button", { type: "button", class: "outline small-btn", title: "Votar" }, `▲ ${x.votes}`);
  b.addEventListener("click", (e) => {
    e.stopPropagation();
    ask(x.type, x.tmdb_id, x.season, x.episode, b).then((r) => r && detail && openDetail(detail.type, detail.tmdb_id));
  });
  return b;
}

function card(g) {
  const single = g.requests.length === 1 ? g.requests[0] : null;
  const sources = [...new Set(g.requests.map((r) => r.source).filter(Boolean))];
  const lines = single ? whoLines(single) : sources.map((s) => `falta respecto a ${s}`);
  const inProgress = g.requests.filter((r) => r.status === "in_progress");
  if (!single && inProgress.length) lines.push(`en curso por ${[...new Set(inProgress.map((r) => r.handled_by).filter(Boolean))].join(", ")}`);
  const open = () => openDetail(g.type, g.tmdb_id);
  const box = el(
    "div",
    { class: "hit clickable", tabindex: "0", role: "button", "aria-label": `Ver ${g.title ?? `TMDB ${g.tmdb_id}`}` },
    el("div", { class: "cover" }, poster(g.poster, false, g.title ?? `TMDB ${g.tmdb_id}`), el("div", { class: "badge" }, groupChip(g))),
    el("div", { class: "t" }, titleOf(g)),
    el("div", { class: "muted small" }, el("div", { class: "scope" }, scopeText(g)), ...lines.map((b) => el("div", {}, b))),
    el("div", { class: "actions" }, single ? voteButton(single) : chip(`▲ ${g.votes}`), el("span", { class: "small link" }, "Ver detalles")),
  );
  box.addEventListener("click", open);
  box.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      open();
    }
  });
  return box;
}

// ───── one title: TMDB's sheet, its seasons and episodes ─────

/** The title shown in the dialog: { type, tmdb_id, info, requests }. */
let detail = null;
/** Requests ticked in the dialog. */
const selected = new Set();
/** Ticked episodes with no request of their own yet ("season:episode"), covered by a whole request. */
const selectedEps = new Set();
/** Episodes Reborn has, by "id:season" (null when it cannot tell). */
const episodeHave = new Map();
/** Show done and rejected requests too. */
let showClosed = false;
/** Episode names by "id:season" (loaded when a season opens). */
const episodeNames = new Map();
let detailSeq = 0;

async function openDetail(type, id) {
  const mine = ++detailSeq;
  const dlg = $("detail");
  if (!dlg.open) {
    selected.clear();
    selectedEps.clear();
    showClosed = false;
    $("detail-body").replaceChildren(el("p", { class: "muted" }, "Cargando…"));
    dlg.showModal();
  }
  try {
    const r = await call("GET", `/api/titles/${type}/${id}`, { auth: token || undefined });
    if (mine !== detailSeq) return;
    detail = r;
    for (const x of [...selected]) if (!r.requests.some((q) => q.id === x)) selected.delete(x);
    renderDetail();
  } catch (e) {
    if (mine !== detailSeq) return;
    if (e instanceof ApiError && e.status === 401 && token) logout();
    $("detail-body").replaceChildren(el("p", { class: "muted" }, errText(e)));
  }
}

function closeDetail() {
  detailSeq++;
  detail = null;
  selected.clear();
  if ($("detail").open) $("detail").close();
}

/** Requests this caller may change (not «En curso» with someone else). */
const canChange = (x) => !!me && !(x.status === "in_progress" && x.mine === false);

function sheet(g) {
  const i = g.info;
  const facts = [
    g.year ?? i?.year,
    i?.runtime ? (g.type === "movie" ? `${i.runtime} min` : `${i.runtime} min por capítulo`) : null,
    g.type === "series" && i?.seasons?.length ? plural(i.seasons.filter((s) => s.season > 0).length, "temporada", "temporadas") : null,
    i?.status ? { Ended: "Finalizada", "Returning Series": "En emisión", Canceled: "Cancelada", Released: "Estrenada", "In Production": "En producción", Planned: "Prevista" }[i.status] ?? i.status : null,
  ].filter(Boolean);
  const links = [
    el("a", { href: `https://www.themoviedb.org/${g.type === "series" ? "tv" : "movie"}/${g.tmdb_id}`, target: "_blank", rel: "noreferrer" }, `TMDB ${g.tmdb_id}`),
    i?.imdb_id ? el("a", { href: `https://www.imdb.com/title/${i.imdb_id}/`, target: "_blank", rel: "noreferrer" }, "IMDb") : null,
  ];
  return el(
    "div",
    { class: "sheet" },
    el("div", { class: "sheet-poster" }, poster(i?.poster ?? g.poster, false, g.title ?? "")),
    el(
      "div",
      { class: "sheet-body" },
      el("h2", { id: "detail-title" }, i?.title ?? g.title ?? `TMDB ${g.tmdb_id}`),
      i?.original_title && i.original_title !== (i?.title ?? g.title) ? el("div", { class: "muted small" }, i.original_title) : null,
      el("div", { class: "row facts" }, i?.rating ? chip(`★ ${i.rating.toLocaleString("es-ES")}`, "warn") : null, ...facts.map((f) => el("span", { class: "muted small" }, String(f)))),
      i?.genres?.length ? el("div", { class: "row" }, ...i.genres.map((x) => chip(x))) : null,
      i?.tagline ? el("p", { class: "tagline" }, i.tagline) : null,
      i?.overview ? el("p", { class: "overview" }, i.overview) : el("p", { class: "muted small" }, i ? "Sin sinopsis en TMDB." : "No se pudo cargar la ficha de TMDB."),
      el("div", { class: "row small" }, ...links),
    ),
  );
}

/** One request line: tick, what it is, status, who, votes. */
function line(x, label, sub, commonNote) {
  const tick = me
    ? el("input", { type: "checkbox", "aria-label": `Seleccionar ${label}`, disabled: !canChange(x) })
    : null;
  if (tick) {
    tick.checked = selected.has(x.id);
    tick.addEventListener("change", () => {
      if (tick.checked) selected.add(x.id);
      else selected.delete(x.id);
      renderBar();
      for (const s of document.querySelectorAll(".season")) s.dispatchEvent(new Event("sync"));
    });
  }
  const who = whoLines(x).filter((w) => !w.startsWith("falta respecto"));
  return el(
    "li",
    { class: OPEN_STATUSES.has(x.status) ? "" : "closed" },
    tick ? el("label", { class: "tick" }, tick) : null,
    el(
      "div",
      { class: "body" },
      el("div", { class: "t" }, label, sub ? el("span", { class: "muted" }, ` · ${sub}`) : null),
      who.length || (x.note && x.note !== commonNote) ? el("div", { class: "muted small" }, [...who, x.note && x.note !== commonNote ? x.note : null].filter(Boolean).join(" · ")) : null,
    ),
    statusChip(x.status),
    voteButton(x),
  );
}

async function loadEpisodeNames(id, season, box) {
  const key = `${id}:${season}`;
  if (episodeNames.has(key)) return;
  episodeNames.set(key, null);
  try {
    const r = await call("GET", `/api/tv/${id}/season/${season}`);
    episodeNames.set(key, new Map(r.episodes.map((e) => [e.episode, e])));
    episodeHave.set(key, r.have ? new Set(r.have) : null);
    if (detail?.tmdb_id === id && box.isConnected) renderDetail();
  } catch {
    episodeNames.delete(key);
  }
}

/** A ticked episode no request covers by itself yet: it becomes one when acted on. */
function virtualLine(season, e, label, sub, have) {
  const key = `${season}:${e}`;
  const tick = me && !have ? el("input", { type: "checkbox", "aria-label": `Seleccionar ${label}` }) : null;
  if (tick) {
    tick.checked = selectedEps.has(key);
    tick.addEventListener("change", () => {
      if (tick.checked) selectedEps.add(key);
      else selectedEps.delete(key);
      renderBar();
      for (const s of document.querySelectorAll(".season")) s.dispatchEvent(new Event("sync"));
    });
  }
  return el(
    "li",
    { class: have ? "closed" : "" },
    me ? el("label", { class: "tick" }, tick) : null,
    el(
      "div",
      { class: "body" },
      el("div", { class: "t" }, label, sub ? el("span", { class: "muted" }, ` · ${sub}`) : null),
      have ? el("div", { class: "muted small" }, "ya está en Reborn") : null,
    ),
    have ? chip("En Reborn", "good") : statusChip("pending"),
  );
}

function seasonBlock(g, season, rows, commonNote, wholeSeries) {
  const info = g.info?.seasons?.find((s) => s.season === season);
  const key = `${g.tmdb_id}:${season}`;
  const names = episodeNames.get(key);
  const haveSet = episodeHave.get(key);
  const eps = rows.filter((r) => r.episode !== null);
  const whole = rows.filter((r) => r.episode === null);
  // asked for whole (the season or the series): every episode can be picked
  const coverWhole = whole.some((r) => OPEN_STATUSES.has(r.status)) ? "pedida la temporada entera" : wholeSeries ? "pedida la serie completa" : null;
  const byEp = new Map(eps.map((r) => [r.episode, r]));
  const virtual = coverWhole && names ? [...names.keys()].filter((e) => !byEp.has(e)).sort((a, b) => a - b) : [];
  const freeVirtual = virtual.filter((e) => !haveSet?.has(e));
  const changeable = rows.filter(canChange);
  const all = me && (changeable.length || coverWhole) ? el("input", { type: "checkbox", "aria-label": `Seleccionar ${seasonName(season).toLowerCase()}` }) : null;
  const counts = {};
  for (const r of rows) counts[r.status] = (counts[r.status] ?? 0) + 1;
  const box = el(
    "details",
    { class: "season" },
    el(
      "summary",
      {},
      all ? el("label", { class: "tick", onclick: (e) => e.stopPropagation() }, all) : null,
      el("span", { class: "t" }, info?.name && info.name !== seasonName(season) ? `${seasonName(season)} · ${info.name}` : seasonName(season)),
      el(
        "span",
        { class: "muted small grow-text" },
        coverWhole
          ? `${coverWhole}${info?.episodes ? ` · ${info.episodes} capítulos` : ""}${haveSet?.size ? `, ${haveSet.size} ya en Reborn` : ""}`
          : [whole.length ? "temporada entera" : null, eps.length ? `${eps.length}${info?.episodes ? ` de ${info.episodes}` : ""} ${eps.length === 1 && !info?.episodes ? "capítulo" : "capítulos"}` : null].filter(Boolean).join(" + "),
      ),
      ...Object.entries(counts).map(([s, n]) => chip(`${n} ${STATUS_SHORT[s] ?? s}`, STATUS_TONE[s])),
    ),
    el(
      "ul",
      { class: "list eps" },
      ...whole.map((x) => line(x, "Temporada entera", null, commonNote)),
      ...(coverWhole && !names
        ? [el("li", {}, el("div", { class: "body muted small" }, g.info ? "Cargando los capítulos…" : "TMDB no da la lista de capítulos de esta temporada."))]
        : []),
      ...[...eps.map((x) => [x.episode, x]), ...virtual.map((e) => [e, null])]
        .sort((a, b) => a[0] - b[0])
        .map(([e, x]) => {
          const label = `T${season}E${String(e).padStart(2, "0")}`;
          const name = names?.get?.(e)?.name ?? null;
          return x ? line(x, label, name, commonNote) : virtualLine(season, e, label, name, !!haveSet?.has(e));
        }),
    ),
  );
  const sync = () => {
    if (!all) return;
    const total = changeable.length + freeVirtual.length;
    const n = changeable.filter((r) => selected.has(r.id)).length + freeVirtual.filter((e) => selectedEps.has(`${season}:${e}`)).length;
    all.checked = n > 0 && n === total;
    all.indeterminate = n > 0 && n < total;
  };
  box.addEventListener("sync", sync);
  sync();
  all?.addEventListener("change", () => {
    for (const r of changeable) all.checked ? selected.add(r.id) : selected.delete(r.id);
    for (const e of freeVirtual) all.checked ? selectedEps.add(`${season}:${e}`) : selectedEps.delete(`${season}:${e}`);
    if (coverWhole && !names && g.info) loadEpisodeNames(g.tmdb_id, season, box);
    renderDetail();
  });
  box.addEventListener("toggle", () => {
    if (box.open) {
      openSeasons.add(season);
      if (g.info) loadEpisodeNames(g.tmdb_id, season, box);
    } else openSeasons.delete(season);
  });
  if (openSeasons.has(season)) box.open = true;
  return box;
}
const STATUS_SHORT = { pending: "pendientes", in_progress: "en curso", check_id: "revisar id", done: "hechas", rejected: "no aceptadas" };
const STATUS_TONE = { pending: "warn", in_progress: "accent", check_id: "info", done: "good", rejected: "bad" };
/** Seasons left open in the dialog (kept across reloads of the same title). */
const openSeasons = new Set();

function renderDetail() {
  const g = detail;
  if (!g) return;
  const rows = g.requests.filter((r) => showClosed || SHOWN_STATUSES.has(r.status));
  const closedN = g.requests.length - g.requests.filter((r) => SHOWN_STATUSES.has(r.status)).length;
  const noteCount = new Map();
  for (const r of rows) if (r.note) noteCount.set(r.note, (noteCount.get(r.note) ?? 0) + 1);
  const commonNote = rows.length > 1 ? [...noteCount].sort((a, b) => b[1] - a[1])[0]?.[0] : undefined;
  const parts = [];
  if (g.type === "movie" || rows.some((r) => r.season === null)) {
    parts.push(el("ul", { class: "list eps" }, ...rows.filter((r) => r.season === null).map((x) => line(x, g.type === "movie" ? "Película" : "Serie completa", g.type === "movie" ? null : "abre una temporada y marca los capítulos que puedas subir", commonNote))));
  }
  // a whole series asked for: every season shows, so a few episodes can be picked
  const wholeSeries = g.type === "series" && g.requests.some((r) => r.season === null && OPEN_STATUSES.has(r.status));
  const fromSheet = wholeSeries ? (g.info?.seasons ?? []).filter((s) => s.season > 0 && s.episodes > 0).map((s) => s.season) : [];
  const seasons = [...new Set([...rows.filter((r) => r.season !== null).map((r) => r.season), ...fromSheet])].sort((a, b) => (a === 0 ? 1 : b === 0 ? -1 : a - b));
  if (seasons.length === 1 && openSeasons.size === 0) openSeasons.add(seasons[0]);
  for (const s of seasons) parts.push(seasonBlock(g, s, rows.filter((r) => r.season === s), commonNote, wholeSeries));
  const changeable = rows.filter(canChange);
  const head = el(
    "div",
    { class: "row head-row" },
    el("h3", {}, "Peticiones ", el("span", { class: "muted small" }, String(rows.length))),
    commonNote ? el("span", { class: "muted small grow-text" }, commonNote) : el("span", { class: "grow-text" }),
    closedN
      ? el("label", { class: "inline small" }, el("input", { type: "checkbox", checked: showClosed || undefined, onchange: (e) => ((showClosed = e.target.checked), renderDetail()) }), ` Ver también hechas o no aceptadas (${closedN})`)
      : null,
    me && changeable.length > 1
      ? el("button", { type: "button", class: "outline small-btn", onclick: () => (changeable.every((r) => selected.has(r.id)) ? changeable.forEach((r) => selected.delete(r.id)) : changeable.forEach((r) => selected.add(r.id)), renderDetail()) }, changeable.every((r) => selected.has(r.id)) ? "Quitar selección" : "Seleccionar todo")
      : null,
  );
  $("detail-body").replaceChildren(
    sheet(g),
    el("div", { class: "reqs" }, head, rows.length ? parts : el("p", { class: "muted" }, "No queda nada abierto de este título."), !me ? el("p", { class: "muted small" }, "Los colaboradores y subidores pueden marcar capítulos sueltos o temporadas enteras entrando con su token.") : null),
  );
  renderBar();
}

/** The bar of actions for the ticked requests. */
function renderBar() {
  const bar = $("detail-bar");
  const ids = [...selected];
  const eps = [...selectedEps];
  const n = ids.length + eps.length;
  if (!me || !detail || n === 0) return bar.replaceChildren(), bar.classList.add("hidden");
  // episodes with no request of their own are pending
  const rows = [...detail.requests.filter((r) => selected.has(r.id)), ...eps.map(() => ({ status: "pending" }))];
  const allowed = DECISIONS.filter(([s]) => (!me.uploader || UPLOADER_ALLOWED.has(s)) && rows.some((r) => r.status !== s));
  bar.classList.remove("hidden");
  bar.replaceChildren(
    el("span", { class: "grow-text" }, plural(n, "seleccionada", "seleccionadas")),
    ...allowed.map(([s, label, cls]) => {
      const text = s === "pending" && rows.every((r) => r.status === "in_progress") ? "Soltar" : label;
      const b = el("button", { type: "button", class: cls }, text);
      b.addEventListener("click", () => decideMany(ids, s, b));
      return b;
    }),
    el("button", { type: "button", class: "secondary", onclick: () => (selected.clear(), selectedEps.clear(), renderDetail()) }, "Cancelar"),
  );
}

async function decideMany(ids, status, button) {
  let note;
  if (status === "done" || status === "rejected") {
    const n = prompt(status === "done" ? "Nota para quien lo pidió (opcional):" : "Motivo (opcional, se mostrará):", "");
    if (n === null) return;
    note = n || undefined;
  }
  button.disabled = true;
  try {
    const episodes = [...selectedEps].map((k) => {
      const [season, episode] = k.split(":").map(Number);
      return { season, episode };
    });
    const body = { ids, status, ...(note === undefined ? {} : { note }), ...(episodes.length ? { tmdb_id: detail.tmdb_id, episodes } : {}) };
    const r = await call("POST", "/api/requests/status", { auth: token, body });
    selected.clear();
    selectedEps.clear();
    notice($("detail-msg"), r.skipped.length ? `${plural(r.changed.length, "cambiada", "cambiadas")}; ${plural(r.skipped.length, "la tiene", "las tiene")} otra persona en curso.` : `${plural(r.changed.length, "cambiada", "cambiadas")}.`, r.skipped.length === 0);
    await openDetail(detail.type, detail.tmdb_id);
    loadList();
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) logout();
    notice($("detail-msg"), errText(e), false);
  } finally {
    button.disabled = false;
  }
}

/** Loads the list from the start, or the next page when `more`. */
async function loadList(more = false) {
  const mine = ++listSeq;
  const offset = more ? shown : 0;
  const params = new URLSearchParams({ status: listKind, offset: String(offset) });
  if (listType) params.set("type", listType);
  if (listQuery) params.set("q", listQuery);
  try {
    const r = await call("GET", `/api/titles?${params}`, { auth: token || undefined });
    if (mine !== listSeq) return;
    const empty = listQuery
      ? "No hay peticiones que coincidan."
      : {
          open: "Todavía no hay peticiones.",
          in_progress: "No hay peticiones en curso.",
          done: "Todavía no hay nada hecho.",
          check_id: "No hay nada pendiente de revisar la id.",
          rejected: "No hay peticiones rechazadas.",
        }[listKind];
    shown = offset + r.items.length;
    if (more) $("list").append(...r.items.map(card));
    else $("list").replaceChildren(...(r.items.length === 0 ? [el("p", { class: "muted" }, empty)] : r.items.map(card)));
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

// ───── sections: «Peticiones» and «Reportes» (#reportes) ─────

function showView(v) {
  for (const o of document.querySelectorAll("[data-view]")) {
    o.setAttribute("aria-pressed", String(o.dataset.view === v));
    o.setAttribute("aria-selected", String(o.dataset.view === v));
  }
  $("view-requests").classList.toggle("hidden", v !== "requests");
  $("view-reports").classList.toggle("hidden", v !== "reports");
  if (v === "reports") showReports();
}

// ───── wiring ─────

initReports({ token: () => token, me: () => me, logout });
for (const b of document.querySelectorAll("[data-view]")) {
  b.addEventListener("click", () => {
    history.replaceState(null, "", b.dataset.view === "reports" ? "#reportes" : location.pathname);
    showView(b.dataset.view);
  });
}
window.addEventListener("hashchange", () => showView(location.hash === "#reportes" ? "reports" : "requests"));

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
    $("q").placeholder = kind === "series" ? "Escribe el nombre de la serie o su id de IMDb (tt…) o TMDB" : "Escribe un título, p. ej. Blade Runner, o su id de IMDb (tt…) o TMDB";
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
$("detail-close").addEventListener("click", closeDetail);
$("detail").addEventListener("close", () => {
  detail = null;
  selected.clear();
  openSeasons.clear();
  notice($("detail-msg"), "");
});
$("detail").addEventListener("click", (e) => {
  if (e.target === $("detail")) closeDetail();
});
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
    setReportsInfo(i);
    $("search-box").classList.toggle("hidden", !i.search);
    $("link-form").classList.toggle("hidden", i.search);
  })
  .catch(() => $("link-form").classList.remove("hidden"));
checkToken().then(() => {
  loadList();
  if (location.hash === "#reportes") showView("reports");
});
