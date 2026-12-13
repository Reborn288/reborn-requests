// HTTP server: static pages, the public API, the collaborators' API and the
// admin API.
//
// Anyone may search, ask and vote (no account; limited per address, in
// memory). Collaborators send their token as `Authorization: Bearer rq_…` to
// accept, reject or mark requests as done. The admin logs in with the
// password (session id kept in memory) to manage tokens. No cookies are used,
// so there is nothing to forge across sites (no CSRF).
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { checkTarget, type Target, InvalidError, NotFoundError, OPEN, STATUSES, type Info, type Kind, type RequestRow, type Status, Store } from "./db.ts";
import { episodeHave, Reborn, seasonComplete, seriesComplete } from "./reborn.ts";
import { posterUrl, type Season, Tmdb, TmdbNotFound } from "./tmdb.ts";

export interface Config {
  adminPassword: string;
  trustProxy: boolean;
  publicDir: string;
}

const BODY_MAX = 4 * 1024;
const SESSION_TTL_MS = 12 * 3600_000;
/** TMDB searches (and season lists) per minute and address: enough to type with autocomplete. */
export const SEARCHES_PER_MINUTE = 60;
/** Requests and votes per day and address. */
export const ASKS_PER_DAY = 10;
/** Distinct (address, title) votes remembered per day; past it no more votes count. */
const VOTES_SEEN_MAX = 200_000;
const SEARCH_TTL_MS = 10 * 60_000;
const SEARCH_CACHE_MAX = 2000;
const SEASONS_TTL_MS = 60 * 60_000;
const TMDB_SLOTS = 2;
/** Failed logins/tokens per address and window before answering 429. */
const AUTH_FAILURES = 10;
const AUTH_WINDOW_MS = 15 * 60_000;

/** Fixed-window counter per key, in memory. */
class Limiter {
  windowMs: number;
  max: number;
  map = new Map<string, { start: number; n: number }>();
  constructor(windowMs: number, max: number) {
    this.windowMs = windowMs;
    this.max = max;
  }
  private entry(key: string) {
    const t = Date.now();
    if (this.map.size > 50_000) for (const [k, e] of this.map) if (t - e.start >= this.windowMs) this.map.delete(k);
    let e = this.map.get(key);
    if (!e || t - e.start >= this.windowMs) {
      e = { start: t, n: 0 };
      this.map.set(key, e);
    }
    return e;
  }
  hit(key: string): boolean {
    const e = this.entry(key);
    e.n++;
    return e.n <= this.max;
  }
  blocked(key: string): boolean {
    return this.entry(key).n >= this.max;
  }
}

class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const STATIC: Record<string, [string, string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/admin": ["admin.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/admin.js": ["admin.js", "text/javascript; charset=utf-8"],
  "/common.js": ["common.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
  "/favicon.png": ["favicon.png", "image/png"],
  "/logo.png": ["logo.png", "image/png"],
};

const HEADERS = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "content-security-policy":
    "default-src 'self'; img-src 'self' data: https://image.tmdb.org; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { ...HEADERS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(body === undefined ? "" : JSON.stringify(body));
}

function parseKind(v: unknown): Kind {
  if (v === "movie" || v === "series") return v;
  throw new HttpError(400, "invalid", "type must be movie or series");
}

function parseId(s: string | undefined): number {
  const n = Number(s);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(404, "not_found", "not found");
  return n;
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!(req.headers["content-type"] ?? "").startsWith("application/json")) {
    throw new HttpError(415, "invalid", "expected application/json");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > BODY_MAX) throw new HttpError(413, "too_large", "body too large");
    chunks.push(c as Buffer);
  }
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    /* fallthrough */
  }
  throw new HttpError(400, "invalid", "invalid JSON");
}

/** What clients see of a request. */
function view(r: RequestRow) {
  return {
    id: r.id,
    type: r.kind,
    tmdb_id: r.tmdb_id,
    season: r.season,
    episode: r.episode,
    status: r.status,
    votes: r.votes,
    nick: r.nick,
    title: r.title,
    year: r.year,
    poster: posterUrl(r.poster_path),
    note: r.note,
    handled_by: r.handled_by,
    source: r.source,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

export function createApp(cfg: Config, store: Store, tmdb: Tmdb, reborn = new Reborn({ apiBase: null, timeoutMs: 5000 })): Server {
  const adminHash = createHash("sha256").update(cfg.adminPassword).digest();
  const sessions = new Map<string, number>();
  const authFailures = new Limiter(AUTH_WINDOW_MS, AUTH_FAILURES);
  const searches = new Limiter(60_000, SEARCHES_PER_MINUTE);
  const asks = new Limiter(86_400_000, ASKS_PER_DAY);
  /** "address|title" already counted today: one vote per address, title and day. */
  let voted = { day: -1, seen: new Set<string>() };
  const firstVote = (ip: string, key: string) => {
    const day = Math.floor(Date.now() / 86_400_000);
    if (voted.day !== day) voted = { day, seen: new Set() };
    const k = `${ip}|${key}`;
    if (voted.seen.has(k) || voted.seen.size >= VOTES_SEEN_MAX) return false;
    voted.seen.add(k);
    return true;
  };
  const cache = new Map<string, { at: number; hits: Awaited<ReturnType<Tmdb["search"]>> }>();
  const seasonsCache = new Map<number, { at: number; seasons: Season[] }>();
  let tmdbBusy = 0;
  /** Runs one TMDB call, at most TMDB_SLOTS at once (the page cannot pile them up). */
  const tmdbCall = async <T>(f: () => Promise<T>): Promise<T> => {
    if (tmdbBusy >= TMDB_SLOTS) throw new HttpError(503, "busy", "busy; try again");
    tmdbBusy++;
    try {
      return await f();
    } catch (e) {
      if (e instanceof TmdbNotFound) throw new HttpError(404, "not_on_tmdb", "that title is not on TMDB");
      console.warn("TMDB call failed:", (e as Error).message);
      throw new HttpError(502, "tmdb", "TMDB failed; try again later");
    } finally {
      tmdbBusy--;
    }
  };
  const files = new Map<string, Buffer>();
  for (const [, [f]] of Object.entries(STATIC)) files.set(f, readFileSync(join(cfg.publicDir, f)));

  const ipOf = (req: IncomingMessage): string => {
    if (cfg.trustProxy) {
      const xff = req.headers["x-forwarded-for"];
      const last = (Array.isArray(xff) ? xff.join(",") : (xff ?? "")).split(",").pop()?.trim();
      if (last) return last;
    }
    return req.socket.remoteAddress ?? "?";
  };

  const bearer = (req: IncomingMessage) => {
    const h = req.headers.authorization ?? "";
    return h.startsWith("Bearer ") ? h.slice(7).trim() : "";
  };

  const collaborator = (req: IncomingMessage) => {
    const ip = ipOf(req);
    if (authFailures.blocked(ip)) throw new HttpError(429, "rate_limited", "too many failed attempts; wait a while");
    const me = store.authenticate(bearer(req));
    if (!me) {
      authFailures.hit(ip);
      throw new HttpError(401, "unauthorized", "invalid or revoked token");
    }
    return me;
  };

  const admin = (req: IncomingMessage) => {
    const s = bearer(req);
    const exp = sessions.get(s);
    if (!s || !exp || exp < Date.now()) {
      if (s) sessions.delete(s);
      throw new HttpError(401, "unauthorized", "log in again");
    }
  };

  /** A series' seasons from TMDB, cached for an hour. */
  const seasonsOf = async (id: number): Promise<Season[]> => {
    let c = seasonsCache.get(id);
    if (!c || Date.now() - c.at > SEASONS_TTL_MS) {
      c = { at: Date.now(), seasons: await tmdbCall(() => tmdb.seasons(id)) };
      if (seasonsCache.size >= SEARCH_CACHE_MAX) seasonsCache.clear();
      seasonsCache.set(id, c);
    }
    return c.seasons;
  };

  /**
   * True when Reborn already has what the target asks for: the film, the
   * episode, every episode of the season, or every season of the series.
   * When Reborn (or TMDB, for episode counts) cannot be asked, false: the
   * request goes through and a collaborator decides.
   */
  const inReborn = async (t: Target): Promise<boolean> => {
    if (!reborn.enabled) return false;
    try {
      if (t.kind === "movie") return await reborn.movie(t.tmdbId);
      const have = await reborn.series(t.tmdbId);
      if (t.season !== null && t.episode !== null) return episodeHave(have, t.season, t.episode);
      const seasons = tmdb.enabled ? await seasonsOf(t.tmdbId).catch(() => [] as Season[]) : [];
      if (t.season !== null) return seasonComplete(have, t.season, seasons.find((s) => s.season === t.season)?.episodes);
      return seriesComplete(have, seasons);
    } catch (e) {
      console.warn("Reborn check failed:", (e as Error).message);
      return false;
    }
  };

  /** Title details from TMDB for a new request; null info when TMDB is off or down. */
  const infoFor = async (kind: Kind, id: number): Promise<Info> => {
    const none = { title: null, year: null, poster_path: null };
    if (!tmdb.enabled) return none;
    try {
      return await tmdb.details(kind, id);
    } catch (e) {
      if (e instanceof TmdbNotFound) throw new HttpError(400, "not_on_tmdb", "that title is not on TMDB");
      console.warn("TMDB details failed:", (e as Error).message);
      return none;
    }
  };

  async function route(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://x");
    const path = url.pathname;
    const m = req.method ?? "GET";

    if (m === "GET" && STATIC[path]) {
      const [f, type] = STATIC[path];
      res.writeHead(200, { ...HEADERS, "content-type": type, "cache-control": "no-cache" });
      res.end(files.get(f));
      return;
    }
    if (m === "GET" && path === "/healthz") return send(res, 200, { ok: true });

    // ───── public ─────
    if (path === "/api/info" && m === "GET") return send(res, 200, { search: tmdb.enabled, reborn: reborn.enabled });
    if (path === "/api/reborn" && m === "GET") {
      // which of these titles Reborn has (films: the film; series: anything)
      if (!searches.hit(ipOf(req))) throw new HttpError(429, "rate_limited", "too many searches; wait a minute");
      const kind = parseKind(url.searchParams.get("type"));
      const ids = [...new Set((url.searchParams.get("ids") ?? "").split(",").filter(Boolean).map((v) => parseId(v)))];
      if (ids.length === 0 || ids.length > 20) throw new HttpError(400, "invalid", "1 to 20 ids");
      const have: Record<number, boolean> = {};
      if (reborn.enabled) {
        await Promise.all(
          ids.map(async (id) => {
            try {
              have[id] = await (kind === "movie" ? reborn.movie(id) : reborn.seriesAny(id));
            } catch (e) {
              console.warn("Reborn check failed:", (e as Error).message);
            }
          }),
        );
      }
      return send(res, 200, { have });
    }
    if (path === "/api/search" && m === "GET") {
      if (!searches.hit(ipOf(req))) throw new HttpError(429, "rate_limited", "too many searches; wait a minute");
      const kind = parseKind(url.searchParams.get("type"));
      const q = (url.searchParams.get("q") ?? "").replace(/\p{Cc}/gu, "").trim();
      if ([...q].length < 2 || [...q].length > 100) throw new HttpError(400, "invalid", "the search must have 2 to 100 characters");
      if (!tmdb.enabled) throw new HttpError(503, "no_search", "title search is not available");
      const key = `${kind}:${q.toLowerCase()}`;
      let c = cache.get(key);
      if (!c || Date.now() - c.at > SEARCH_TTL_MS) {
        c = { at: Date.now(), hits: await tmdbCall(() => tmdb.search(kind, q)) };
        if (cache.size >= SEARCH_CACHE_MAX) cache.clear();
        cache.set(key, c);
      }
      const marks = store.marks(kind, c.hits.map((h) => h.tmdb_id));
      return send(res, 200, {
        results: c.hits.map((h) => ({
          tmdb_id: h.tmdb_id,
          title: h.title,
          original_title: h.original_title,
          year: h.year,
          poster: posterUrl(h.poster_path),
          status: marks.get(h.tmdb_id) ?? null,
        })),
      });
    }
    const tv = path.match(/^\/api\/tv\/(\d+)\/seasons$/);
    if (tv && m === "GET") {
      if (!searches.hit(ipOf(req))) throw new HttpError(429, "rate_limited", "too many searches; wait a minute");
      if (!tmdb.enabled) throw new HttpError(503, "no_search", "title search is not available");
      const id = parseId(tv[1]);
      const seasons = await seasonsOf(id);
      let have = null;
      if (reborn.enabled) {
        try {
          have = await reborn.series(id);
        } catch (e) {
          console.warn("Reborn check failed:", (e as Error).message);
        }
      }
      if (!have) return send(res, 200, { complete: null, seasons });
      const h = have;
      return send(res, 200, {
        complete: seriesComplete(h, seasons),
        seasons: seasons.map((s) => {
          const got = h.get(s.season);
          return {
            ...s,
            complete: seasonComplete(h, s.season, s.episodes),
            have: got === "all" ? Array.from({ length: s.episodes }, (_, i) => i + 1) : [...(got ?? [])].sort((a, b) => a - b),
          };
        }),
      });
    }
    if (path === "/api/requests" && m === "GET") {
      const which = url.searchParams.get("status") ?? "open";
      const statuses: Status[] = which === "done" ? ["done"] : which === "rejected" ? ["rejected"] : [...OPEN];
      const type = url.searchParams.get("type");
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const { items, total } = store.listRequests({
        statuses,
        kind: type === "movie" || type === "series" ? type : undefined,
        limit: 200,
        offset: Number.isInteger(offset) && offset > 0 ? offset : 0,
      });
      return send(res, 200, { total, items: items.map(view) });
    }
    if (path === "/api/requests" && m === "POST") {
      const ip = ipOf(req);
      // every attempt counts, so repeats cannot be used to make TMDB lookups
      if (!asks.hit(ip)) throw new HttpError(429, "rate_limited", "daily limit reached; try again tomorrow");
      const b = await readJson(req);
      const kind = parseKind(b.type);
      const tmdbId = Number(b.tmdb_id);
      const num = (v: unknown) => (v === undefined || v === null || v === "" ? null : Number(v));
      const target: Target = { kind, tmdbId, season: num(b.season), episode: num(b.episode) };
      checkTarget(target);
      // known titles need no TMDB lookup
      const known =
        store.findRequest(target) ??
        store.findRequest({ ...target, episode: null }) ??
        store.findRequest({ ...target, season: null, episode: null });
      if (await inReborn(target)) throw new HttpError(409, "in_reborn", "Reborn already has it");
      const info = known?.title ? { title: known.title, year: known.year, poster_path: known.poster_path } : await infoFor(kind, tmdbId);
      const vote = firstVote(ip, `${kind}:${tmdbId}:${target.season ?? -1}:${target.episode ?? -1}`);
      const r = store.submit(target, typeof b.nick === "string" ? b.nick : null, info, vote);
      return send(res, r.created ? 201 : 200, { request: view(r.request), created: r.created, counted: r.counted });
    }

    // ───── collaborators ─────
    if (path === "/api/me" && m === "GET") {
      const me = collaborator(req);
      return send(res, 200, { label: me.label });
    }
    const decide = path.match(/^\/api\/requests\/(\d+)\/status$/);
    if (decide && m === "POST") {
      const me = collaborator(req);
      const b = await readJson(req);
      if (!STATUSES.includes(b.status as Status)) throw new HttpError(400, "invalid", "unknown status");
      store.setStatus(parseId(decide[1]), b.status as Status, b.note === undefined ? undefined : String(b.note ?? ""), { label: me.label, token: me.id });
      return send(res, 204, undefined);
    }

    // ───── admin ─────
    if (path === "/api/admin/login" && m === "POST") {
      const ip = ipOf(req);
      if (authFailures.blocked(ip)) throw new HttpError(429, "rate_limited", "too many failed attempts; wait a while");
      const b = await readJson(req);
      const got = createHash("sha256").update(typeof b.password === "string" ? b.password : "").digest();
      if (!timingSafeEqual(got, adminHash)) {
        authFailures.hit(ip);
        throw new HttpError(401, "unauthorized", "wrong password");
      }
      const t = Date.now();
      for (const [k, exp] of sessions) if (exp < t) sessions.delete(k);
      const session = randomBytes(32).toString("base64url");
      sessions.set(session, t + SESSION_TTL_MS);
      return send(res, 200, { session });
    }
    if (path === "/api/admin/logout" && m === "POST") {
      sessions.delete(bearer(req));
      return send(res, 204, undefined);
    }
    if (path.startsWith("/api/admin/")) {
      admin(req);
      const parts = path.split("/").slice(3); // after /api/admin
      if (parts[0] === "tokens") {
        if (parts.length === 1 && m === "GET") return send(res, 200, { tokens: store.listTokens() });
        if (parts.length === 1 && m === "POST") {
          const b = await readJson(req);
          return send(res, 201, store.createToken(String(b.label ?? "")));
        }
        if (parts.length === 3 && parts[2] === "revoke" && m === "POST") {
          store.revokeToken(parseId(parts[1]));
          return send(res, 204, undefined);
        }
      }
      if (parts[0] === "requests") {
        if (parts.length === 1 && m === "GET") {
          const st = url.searchParams.get("status") ?? "pending";
          const statuses = (st === "all" ? [...STATUSES] : st.split(",")).filter((x): x is Status => STATUSES.includes(x as Status));
          const kind = url.searchParams.get("type");
          const offset = Number(url.searchParams.get("offset") ?? 0);
          const { items, total } = store.listRequests({
            statuses,
            kind: kind === "movie" || kind === "series" ? kind : undefined,
            limit: 500,
            offset: Number.isInteger(offset) && offset > 0 ? offset : 0,
          });
          return send(res, 200, { total, pending: store.pendingCount(), items: items.map(view) });
        }
        if (parts.length === 2 && m === "POST") {
          const b = await readJson(req);
          if (!STATUSES.includes(b.status as Status)) throw new HttpError(400, "invalid", "unknown status");
          store.setStatus(parseId(parts[1]), b.status as Status, b.note === undefined ? undefined : String(b.note ?? ""), { label: "admin", token: null });
          return send(res, 204, undefined);
        }
        if (parts.length === 2 && m === "DELETE") {
          store.deleteRequest(parseId(parts[1]));
          return send(res, 204, undefined);
        }
      }
    }
    throw new HttpError(404, "not_found", "not found");
  }

  return createServer((req, res) => {
    route(req, res).catch((e: unknown) => {
      if (res.headersSent) return res.end();
      if (e instanceof HttpError) return send(res, e.status, { error: e.message, code: e.code });
      if (e instanceof InvalidError) return send(res, 400, { error: e.message, code: "invalid" });
      if (e instanceof NotFoundError) return send(res, 404, { error: "not found", code: "not_found" });
      console.error("internal error:", e);
      send(res, 500, { error: "internal error", code: "internal" });
    });
  });
}
