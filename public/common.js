// Shared helpers for both pages. Data is always put in the page with
// textContent (never innerHTML), so titles and nicks cannot inject markup.

/** Builds an element: el("div", { class: "x", onclick }, child, "text"). */
export function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (k === "class") e.className = v;
    else e.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    e.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return e;
}

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** JSON call with an optional Bearer credential. */
export async function call(method, path, { auth, body } = {}) {
  const headers = {};
  if (auth) headers.authorization = `Bearer ${auth}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const r = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: "omit" });
  if (r.status === 204) return undefined;
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError(r.status, data.code ?? "error", data.error ?? r.statusText);
  return data;
}

export const STATUS = {
  pending: ["Pendiente", "warn"],
  approved: ["Aceptada", "info"],
  in_progress: ["En curso", "accent"],
  done: ["Hecha", "good"],
  rejected: ["No aceptada", "bad"],
};

export function chip(text, tone = "") {
  return el("span", { class: `chip ${tone}` }, text);
}

export function statusChip(s) {
  const [t, tone] = STATUS[s] ?? [s, ""];
  return chip(t, tone);
}

/** TMDB cover (2:3); without one (or if it fails), the title on a plain card. */
export function poster(src, small = false, fallback = "") {
  const box = el("div", { class: small ? "poster small" : "poster" });
  const text = () => (fallback && !small ? el("span", { class: "poster-text" }, fallback) : "");
  if (src) {
    const img = el("img", { src, alt: "", loading: "lazy", referrerpolicy: "no-referrer" });
    img.addEventListener("error", () => img.replaceWith(text()));
    box.append(img);
  } else box.append(text());
  return box;
}

export function what(r) {
  if (r.type === "movie") return "Película";
  if (r.season === null) return "Serie completa";
  const season = r.season === 0 ? "especiales" : `temporada ${r.season}`;
  return r.episode === null || r.episode === undefined ? `Serie · ${season}` : `Serie · ${season} · capítulo ${r.episode}`;
}

export function titleOf(r) {
  return el("span", {}, r.title ?? `TMDB ${r.tmdb_id}`, r.year ? el("span", { class: "muted" }, ` (${r.year})`) : null);
}

export function tmdbLink(r) {
  return el(
    "a",
    { href: `https://www.themoviedb.org/${r.type === "series" ? "tv" : "movie"}/${r.tmdb_id}`, target: "_blank", rel: "noreferrer" },
    "TMDB",
  );
}

export function notice(box, text, ok) {
  box.replaceChildren(text ? el("div", { class: `notice ${ok ? "good" : "bad"}`, role: ok ? "status" : "alert" }, text) : "");
}

export function date(ts) {
  return new Date(ts * 1000).toLocaleDateString("es-ES", { day: "numeric", month: "short", year: "numeric" });
}
