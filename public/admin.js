// Admin page: decide on requests and reports, and manage collaborator tokens.
// The session id lives in sessionStorage (gone when the tab closes).
import { ApiError, call, chip, date, el, notice, poster, reasonText, reportStatusChip, reportWho, statusChip, titleOf, tmdbLink, what } from "./common.js";

const KEY = "reborn.requests.admin";
const $ = (id) => document.getElementById(id);
let session = sessionStorage.getItem(KEY) ?? "";
let status = "pending";

const api = (method, path, body) =>
  call(method, path, { auth: session, body }).catch((e) => {
    if (e instanceof ApiError && e.status === 401) logout();
    throw e;
  });

function show(loggedIn) {
  $("login").classList.toggle("hidden", loggedIn);
  $("app").classList.toggle("hidden", !loggedIn);
  $("logout").classList.toggle("hidden", !loggedIn);
}

function logout() {
  if (session) call("POST", "/api/admin/logout", { auth: session }).catch(() => {});
  session = "";
  sessionStorage.removeItem(KEY);
  show(false);
}

const ACTIONS = [
  ["in_progress", "En curso", ""],
  ["done", "Hecha", "outline"],
  ["rejected", "Rechazar", "outline"],
  ["check_id", "Revisar id", "outline"],
  ["pending", "A pendiente", "secondary"],
];

async function setStatus(x, s) {
  let note;
  if (s === "rejected" || s === "done") {
    const n = prompt(s === "rejected" ? "Motivo (opcional, lo verán los colaboradores):" : "Nota (opcional, p. ej. dónde está):", x.note ?? "");
    if (n === null) return;
    note = n;
  }
  try {
    await api("POST", `/api/admin/requests/${x.id}`, note === undefined ? { status: s } : { status: s, note });
    loadRequests();
  } catch (e) {
    notice($("msg"), e.message, false);
  }
}

/** Requests shown so far (the list grows with «Mostrar más»). */
let shown = 0;

async function loadRequests(more = false) {
  const offset = more ? shown : 0;
  try {
    const r = await api("GET", `/api/admin/requests?status=${status}&offset=${offset}`);
    document.querySelector('[data-status="pending"]').textContent = `Pendientes · ${r.pending}`;
    shown = offset + r.items.length;
    $("requests-more").classList.toggle("hidden", shown >= r.total);
    $("requests")[more ? "append" : "replaceChildren"](
      ...(r.items.length === 0 && !more
        ? [el("li", { class: "muted" }, "No hay peticiones aquí.")]
        : r.items.map((x) => {
            const del = el("button", { type: "button", class: "danger", title: "Borrar" }, "Borrar");
            del.addEventListener("click", async () => {
              if (!confirm(`¿Borrar la petición de «${x.title ?? x.tmdb_id}»?`)) return;
              try {
                await api("DELETE", `/api/admin/requests/${x.id}`);
                loadRequests();
              } catch (e) {
                notice($("msg"), e.message, false);
              }
            });
            const buttons = ACTIONS.filter(([s]) => s !== x.status).map(([s, label, cls]) => {
              const b = el("button", { type: "button", class: cls }, label);
              b.addEventListener("click", () => setStatus(x, s));
              return b;
            });
            return el(
              "li",
              {},
              poster(x.poster, true),
              el(
                "div",
                { class: "body" },
                el("div", { class: "t" }, titleOf(x)),
                el(
                  "div",
                  { class: "muted small" },
                  what(x),
                  ` · TMDB ${x.tmdb_id} · `,
                  tmdbLink(x),
                  x.nick ? ` · pedida por ${x.nick}` : "",
                  x.source ? ` · falta respecto a ${x.source}` : "",
                  x.handled_by && x.status !== "pending"
                    ? ` · ${x.status === "in_progress" ? "en curso" : "decidida"} por ${x.handled_by}`
                    : x.status === "done"
                      ? " · hecha (ya en Reborn)"
                      : "",
                  ` · ${date(x.created_at)}`,
                ),
                x.note ? el("div", { class: "small" }, x.note) : null,
                el("div", { class: "row mt" }, ...buttons, del),
              ),
              statusChip(x.status),
              chip(`▲ ${x.votes}`),
            );
          })),
    );
  } catch (e) {
    notice($("msg"), e.message, false);
  }
}

// ───── reports ─────

let rstatus = "active";
let rshown = 0;
const REPORT_ACTIONS = [
  ["in_review", "En revisión", ""],
  ["resolved", "Resuelto", "outline"],
  ["dismissed", "Descartar", "outline"],
  ["open", "A abierto", "secondary"],
];

async function setReportStatus(x, s) {
  let note;
  if (s === "resolved" || s === "dismissed") {
    const n = prompt(s === "resolved" ? "Qué se ha hecho (opcional, se mostrará):" : "Por qué se descarta (opcional, se mostrará):", x.note ?? "");
    if (n === null) return;
    note = n;
  }
  try {
    await api("POST", `/api/admin/reports/${x.id}`, note === undefined ? { status: s } : { status: s, note });
    loadReports();
  } catch (e) {
    notice($("r-msg"), e.message, false);
  }
}

async function loadReports(more = false) {
  const offset = more ? rshown : 0;
  try {
    const r = await api("GET", `/api/admin/reports?status=${rstatus}&offset=${offset}`);
    document.querySelector('[data-rstatus="active"]').textContent = `Activos · ${r.active}`;
    rshown = offset + r.items.length;
    $("reports-more").classList.toggle("hidden", rshown >= r.total);
    $("reports")[more ? "append" : "replaceChildren"](
      ...(r.items.length === 0 && !more
        ? [el("li", { class: "muted" }, "No hay reportes aquí.")]
        : r.items.map((x) => {
            const del = el("button", { type: "button", class: "danger" }, "Borrar");
            del.addEventListener("click", async () => {
              if (!confirm(`¿Borrar el reporte de «${x.title ?? x.tmdb_id}»?`)) return;
              try {
                await api("DELETE", `/api/admin/reports/${x.id}`);
                loadReports();
              } catch (e) {
                notice($("r-msg"), e.message, false);
              }
            });
            const buttons = REPORT_ACTIONS.filter(([s]) => s !== x.status).map(([s, label, cls]) => {
              const b = el("button", { type: "button", class: cls }, label);
              b.addEventListener("click", () => setReportStatus(x, s));
              return b;
            });
            return el(
              "li",
              {},
              poster(x.poster, true),
              el(
                "div",
                { class: "body" },
                el("div", { class: "t" }, titleOf(x)),
                el("div", { class: "small" }, el("strong", {}, reasonText(x.reason)), el("span", { class: "muted" }, ` · ${what(x)}${x.tmdb_id ? ` · TMDB ${x.tmdb_id} · ` : ""}`), tmdbLink(x)),
                x.release ? el("div", { class: "release muted" }, x.release) : null,
                x.detail ? el("div", { class: "detail small" }, x.detail) : null,
                x.note ? el("div", { class: "small" }, el("span", { class: "muted" }, "Respuesta: "), x.note) : null,
                el("div", { class: "muted small" }, reportWho(x).join(" · ")),
                el("div", { class: "row mt" }, ...buttons, del),
              ),
              el("div", { class: "side" }, reportStatusChip(x.status), chip(`+${x.votes}`)),
            );
          })),
    );
  } catch (e) {
    notice($("r-msg"), e.message, false);
  }
}

async function loadTokens() {
  try {
    const r = await api("GET", "/api/admin/tokens");
    $("tokens").replaceChildren(
      ...(r.tokens.length === 0
        ? [el("li", { class: "muted" }, "Aún no hay tokens.")]
        : r.tokens.map((t) => {
            const revoke = el("button", { type: "button", class: "danger" }, "Revocar");
            revoke.addEventListener("click", async () => {
              if (!confirm(`¿Revocar el token de «${t.label}»? Dejará de poder entrar.`)) return;
              await api("POST", `/api/admin/tokens/${t.id}/revoke`);
              loadTokens();
            });
            return el(
              "li",
              {},
              el(
                "div",
                { class: "body" },
                el("div", { class: "t" }, t.label),
                el(
                  "div",
                  { class: "muted small" },
                  `Creado ${date(t.created_at)} · ${t.last_used_at ? `último uso ${date(t.last_used_at)}` : "sin usar"} · ${t.handled} peticiones decididas`,
                ),
              ),
              t.revoked ? chip("Revocado", "bad") : revoke,
            );
          })),
    );
  } catch (e) {
    notice($("new-token"), e.message, false);
  }
}

$("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const r = await call("POST", "/api/admin/login", { body: { password: $("password").value } });
    $("password").value = "";
    session = r.session;
    sessionStorage.setItem(KEY, session);
    notice($("login-msg"), "");
    show(true);
    loadRequests();
    loadReports();
    loadTokens();
  } catch (err) {
    notice($("login-msg"), err.status === 429 ? "Demasiados intentos. Espera un rato." : "Contraseña incorrecta.", false);
  }
});
$("logout").addEventListener("click", logout);
$("requests-more").addEventListener("click", () => loadRequests(true));
$("reports-more").addEventListener("click", () => loadReports(true));
for (const b of document.querySelectorAll("[data-rstatus]")) {
  b.addEventListener("click", () => {
    rstatus = b.dataset.rstatus;
    for (const o of document.querySelectorAll("[data-rstatus]")) o.setAttribute("aria-pressed", String(o === b));
    loadReports();
  });
}
for (const b of document.querySelectorAll("[data-status]")) {
  b.addEventListener("click", () => {
    status = b.dataset.status;
    for (const o of document.querySelectorAll("[data-status]")) o.setAttribute("aria-pressed", String(o === b));
    loadRequests();
  });
}
$("token-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const r = await api("POST", "/api/admin/tokens", { label: $("label").value });
    $("label").value = "";
    const copy = el("button", { type: "button", class: "secondary" }, "Copiar");
    copy.addEventListener("click", () => navigator.clipboard?.writeText(r.token).then(() => (copy.textContent = "Copiado")));
    $("new-token").replaceChildren(
      el(
        "div",
        { class: "notice good" },
        el("p", {}, "Token creado. Cópialo ahora: no se volverá a mostrar."),
        el("div", { class: "row" }, el("div", { class: "token grow" }, r.token), copy),
      ),
    );
    loadTokens();
  } catch (err) {
    notice($("new-token"), err.message, false);
  }
});

if (session) {
  show(true);
  loadRequests();
  loadReports();
  loadTokens();
} else show(false);
