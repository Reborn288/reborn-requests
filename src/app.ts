// HTTP server: static pages, the public API, the collaborators' API and the
// admin API.
//
// Anyone may search, ask and vote (no account; limited per address, in
// memory). Collaborators send their token as `Authorization: Bearer rq_…` to
// accept, reject or mark requests as done. Uploaders send their Reborn worker
// token instead (checked against the copy in `workers`): they take requests
// («En curso»), let them go, and report what they uploaded so the requests
// it answers close by themselves. The admin logs in with the
// password (session id kept in memory) to manage tokens. No cookies are used,
// so there is nothing to forge across sites (no CSRF).
//
// Reports work like requests, for what Reborn already has and does not work
// (does not download, wrong content, AllDebrid's advert…): anyone reports
// and adds «a mí también»; collaborators and uploaders review, resolve or
// dismiss them.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import {
  checkTarget,
  type Target,
  InvalidError,
  NotFoundError,
  OPEN,
  UNFINISHED,
  REPORT_ACTIVE,
  REPORT_REASONS,
  REPORT_STATUSES,
  type ReportReason,
  type ReportRow,
  type ReportStatus,
  STATUSES,
  type Info,
  type Kind,
  type RequestRow,
  type Status,
  Store,
  TakenError,
  type Who,
} from "./db.ts";
import { type CatalogItem, Reborn, seasonComplete, seriesComplete } from "./reborn.ts";
import { backdropUrl, type Episode, type Hit, parseIdQuery, posterUrl, type Season, type Sheet, Tmdb, TmdbNotFound } from "./tmdb.ts";

export interface Config {
  adminPassword: string;
  trustProxy: boolean;
  publicDir: string;
  /** How often to check «En curso» requests against Reborn; 0/absent = never (tests call `sweep`). */
  sweepMs?: number;
}

/** The HTTP server plus the periodic check, which tests run by hand. */
export type App = Server & { sweep(): Promise<number> };

/**
 * Statuses an uploader may set: take it, let it go (back to pending), say it
 * is done, or that Reborn has it under another id («Revisar id»).
 */
const UPLOADER_STATUSES: readonly Status[] = ["in_progress", "pending", "done", "check_id"];
/**
 * A status from a client. «approved» («Aceptada») no longer exists: apps
 * before 0.1.45 let a request go with it, so it means pending.
 */
function parseStatus(v: unknown): Status {
  const s = v === "approved" ? "pending" : v;
  if (!STATUSES.includes(s as Status)) throw new HttpError(400, "invalid", "unknown status");
  return s as Status;
}
/** Uploads reported per hour and uploader. */
export const UPLOADS_PER_HOUR = 600;
/** «En curso» requests checked against Reborn per sweep. */
const SWEEP_BATCH = 40;

const BODY_MAX = 32 * 1024;
/** Requests changed by one bulk call (a long season fits). */
const BULK_MAX = 2000;
/** How long a title's TMDB sheet and a season's episodes are kept. */
const SHEET_TTL_S = 7 * 86_400;
/** Titles per page of the grouped list. */
const TITLES_PAGE = 40;
const SESSION_TTL_MS = 12 * 3600_000;
/** TMDB searches (and season lists) per minute and address: enough to type with autocomplete. */
export const SEARCHES_PER_MINUTE = 60;
/** Requests and votes per day and address. */
export const ASKS_PER_DAY = 10;
/** Reports and «a mí también» per day and address. */
/**
 * What a catalog search asks for: Reborn matches the title only, so an
 * episode («S03E02», «3x02», «S03», «temporada 3»), a year and a quality
 * («1080p», «4K») are taken out of the text and asked or filtered apart.
 */
export function parseCatalogQuery(q: string): {
  title: string;
  season: number | null;
  episode: number | null;
  year: number | null;
  resolution: string | null;
} {
  let text = ` ${q} `;
  let season: number | null = null;
  let episode: number | null = null;
  let year: number | null = null;
  let resolution: string | null = null;
  const take = (re: RegExp, f: (m: RegExpMatchArray) => void) => {
    const m = text.match(re);
    if (!m) return;
    f(m);
    text = text.replace(m[0], " ");
  };
  take(/[\s._-]S(\d{1,3})\s*E(\d{1,4})(?=[\s._-])/i, (m) => ((season = Number(m[1])), (episode = Number(m[2]))));
  if (season === null) take(/[\s._-](\d{1,2})x(\d{1,3})(?=[\s._-])/i, (m) => ((season = Number(m[1])), (episode = Number(m[2]))));
  if (season === null) take(/[\s._-](?:S|temporada\s*|season\s*)(\d{1,3})(?=[\s._-])/i, (m) => (season = Number(m[1])));
  take(/[\s._-](2160p|4k|uhd|1080p|720p|576p|480p)(?=[\s._-])/i, (m) => {
    const r = m[1].toLowerCase();
    resolution = r === "4k" || r === "uhd" ? "2160p" : r;
  });
  const rest = text.replace(/[\s._-]+/g, " ").trim();
  const y = rest.match(/(?:^|\s)\(?((?:19[2-9]|20[0-4])\d)\)?(?=\s|$)/);
  // a year is only taken out when something else is left («1917» is a title)
  if (y && rest.replace(y[0], " ").trim().length >= 2) {
    year = Number(y[1]);
    text = rest.replace(y[0], " ");
  } else text = rest;
  const title = text.replace(/\s+/g, " ").trim();
  return { title: title.length >= 2 ? title : q.trim(), season, episode, year, resolution };
}

export const REPORTS_PER_DAY = 10;
/** Reports per page of the list. */
const REPORTS_PAGE = 40;
/** Versions found in Reborn's catalog that a report may name, and for how long. */
const SEEN_MAX = 20_000;
const SEEN_TTL_MS = 6 * 3600_000;
/** Distinct (address, title) votes remembered per day; past it no more votes count. */
const VOTES_SEEN_MAX = 200_000;
const SEARCH_TTL_MS = 10 * 60_000;
const SEARCH_CACHE_MAX = 2000;
const SEASONS_TTL_MS = 60 * 60_000;
const TMDB_SLOTS = 2;
/** Failed logins/tokens per address and window before answering 429. */
const AUTH_FAILURES = 10;
const AUTH_WINDOW_MS = 15 * 60_000;

const LIMITER_MAX_KEYS = 50_000;

/** Fixed-window counter per key, in memory (strictly bounded, O(1) amortized). */
export class Limiter {
  windowMs: number;
  max: number;
  maxKeys: number;
  map = new Map<string, { start: number; n: number }>();
  constructor(windowMs: number, max: number, maxKeys = LIMITER_MAX_KEYS) {
    this.windowMs = windowMs;
    this.max = max;
    this.maxKeys = maxKeys;
  }
  private entry(key: string) {
    const t = Date.now();
    let e = this.map.get(key);
    if (e && t - e.start < this.windowMs) return e;
    if (e) this.map.delete(key);
    if (this.map.size >= this.maxKeys) {
      // Insertion order matches `start` order because expired keys are deleted before re-insert.
      for (const [k, v] of this.map) {
        if (t - v.start >= this.windowMs) this.map.delete(k);
        else break;
      }
      if (this.map.size >= this.maxKeys) {
        const oldest = this.map.keys().next().value;
        if (oldest !== undefined) this.map.delete(oldest);
      }
    }
    e = { start: t, n: 0 };
    this.map.set(key, e);
    return e;
  }
  hit(key: string): boolean {
    const e = this.entry(key);
    e.n++;
    return e.n <= this.max;
  }
  blocked(key: string): boolean {
    const e = this.map.get(key);
    if (!e) return false;
    if (Date.now() - e.start >= this.windowMs) {
      this.map.delete(key);
      return false;
    }
    return e.n >= this.max;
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
  "/reports.js": ["reports.js", "text/javascript; charset=utf-8"],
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

/** What clients see of a request; `mine` only for a signed-in caller. */
function view(r: RequestRow, me?: Who) {
  return {
    ...(me ? { mine: r.handled_by_worker ? r.handled_by_worker === me.worker : r.handled_by_token !== null && r.handled_by_token === me.token } : {}),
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

/** A title with its requests, as the grouped list shows it. */
function titleView(kind: Kind, tmdbId: number, rows: RequestRow[], me?: Who) {
  const first = rows.find((r) => r.title) ?? rows[0];
  return {
    type: kind,
    tmdb_id: tmdbId,
    title: first?.title ?? null,
    year: rows.find((r) => r.year)?.year ?? null,
    poster: posterUrl(rows.find((r) => r.poster_path)?.poster_path ?? null),
    votes: rows.reduce((n, r) => n + r.votes, 0),
    requests: rows.map((r) => view(r, me)),
  };
}

function sheetView(s: Sheet) {
  const { poster_path, backdrop_path, ...rest } = s;
  return { ...rest, poster: posterUrl(poster_path), backdrop: backdropUrl(backdrop_path) };
}

/** What clients see of a report; `mine` only for a signed-in caller. */
function reportView(r: ReportRow, me?: Who) {
  return {
    ...(me ? { mine: r.handled_by_worker ? r.handled_by_worker === me.worker : r.handled_by_token !== null && r.handled_by_token === me.token } : {}),
    id: r.id,
    type: r.kind,
    tmdb_id: r.tmdb_id,
    season: r.season,
    episode: r.episode,
    reason: r.reason,
    release: r.release,
    release_id: r.release_id,
    detail: r.detail,
    status: r.status,
    votes: r.votes,
    nick: r.nick,
    title: r.title,
    year: r.year,
    poster: posterUrl(r.poster_path),
    note: r.note,
    handled_by: r.handled_by,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

/** Which report statuses a list name means («active»: open and in review). */
function reportStatusesOf(which: string | null): ReportStatus[] {
  return which && (REPORT_STATUSES as readonly string[]).includes(which) ? [which as ReportStatus] : [...REPORT_ACTIVE];
}

function parseReportStatus(v: unknown): ReportStatus {
  if (!REPORT_STATUSES.includes(v as ReportStatus)) throw new HttpError(400, "invalid", "unknown status");
  return v as ReportStatus;
}

/** Which statuses a list name means. */
function statusesOf(which: string | null): Status[] {
  return which === "done" || which === "rejected" || which === "in_progress" || which === "check_id" ? [which] : [...OPEN];
}

export function createApp(cfg: Config, store: Store, tmdb: Tmdb, reborn = new Reborn({ apiBase: null, timeoutMs: 5000 })): App {
  const adminHash = createHash("sha256").update(cfg.adminPassword).digest();
  const sessions = new Map<string, number>();
  const authFailures = new Limiter(AUTH_WINDOW_MS, AUTH_FAILURES);
  const searches = new Limiter(60_000, SEARCHES_PER_MINUTE);
  const asks = new Limiter(86_400_000, ASKS_PER_DAY);
  const uploads = new Limiter(3600_000, UPLOADS_PER_HOUR);
  const reportsLimit = new Limiter(86_400_000, REPORTS_PER_DAY);
  /**
   * Versions this site showed from Reborn's catalog search, by id: a report
   * names one by its id and the rest (title, season, episode, release name)
   * is taken from here, not from the client.
   */
  const seen = new Map<string, { at: number; item: CatalogItem }>();
  const remember = (items: CatalogItem[]) => {
    const t = Date.now();
    for (const it of items) {
      seen.delete(it.id);
      if (seen.size >= SEEN_MAX) {
        const oldest = seen.keys().next().value;
        if (oldest !== undefined) seen.delete(oldest);
      }
      seen.set(it.id, { at: t, item: it });
    }
  };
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
  const searchInflight = new Map<string, Promise<Awaited<ReturnType<Tmdb["search"]>>>>();
  const seasonsCache = new Map<number, { at: number; seasons: Season[] }>();
  const seasonsInflight = new Map<number, Promise<Season[]>>();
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

  /** A collaborator (`rq_` token) or an uploader (Reborn worker token). */
  const collaborator = (req: IncomingMessage): Who => {
    const ip = ipOf(req);
    if (authFailures.blocked(ip)) throw new HttpError(429, "rate_limited", "too many failed attempts; wait a while");
    const token = bearer(req);
    const c = store.authenticate(token);
    if (c) return { label: c.label, token: c.id, worker: null };
    const w = store.authenticateWorker(token);
    if (w) return { label: w.nick, token: null, worker: w.id };
    authFailures.hit(ip);
    throw new HttpError(401, "unauthorized", "invalid or revoked token");
  };

  const admin = (req: IncomingMessage) => {
    const s = bearer(req);
    const exp = sessions.get(s);
    if (!s || !exp || exp < Date.now()) {
      if (s) sessions.delete(s);
      throw new HttpError(401, "unauthorized", "log in again");
    }
  };

  /** A series' seasons from TMDB, cached for an hour (deduplicated while in flight). */
  const seasonsOf = async (id: number): Promise<Season[]> => {
    const c = seasonsCache.get(id);
    if (c && Date.now() - c.at <= SEASONS_TTL_MS) return c.seasons;
    const pending = seasonsInflight.get(id);
    if (pending) return pending;
    const p = tmdbCall(() => tmdb.seasons(id))
      .then((seasons) => {
        if (seasonsCache.size >= SEARCH_CACHE_MAX) seasonsCache.clear();
        seasonsCache.set(id, { at: Date.now(), seasons });
        return seasons;
      })
      .finally(() => {
        seasonsInflight.delete(id);
      });
    seasonsInflight.set(id, p);
    return p;
  };

  /** The TMDB ids an IMDb id stands for (cached; none when TMDB is off or fails). */
  const imdbIds = async (imdb: string): Promise<{ movie: number[]; series: number[] }> => {
    const key = `find:${imdb}`;
    const hit = store.cached<{ movie: number[]; series: number[] }>(key, SHEET_TTL_S);
    if (hit) return hit;
    if (!tmdb.enabled) return { movie: [], series: [] };
    try {
      const v = await tmdbCall(() => tmdb.find(imdb));
      store.cache(key, v);
      return v;
    } catch {
      return { movie: [], series: [] };
    }
  };

  /**
   * The titles a search box names by id (IMDb, TMDB or a bare number), by
   * kind; empty when it is plain text. A bare number may also be a title.
   */
  const idsIn = async (q: string | null | undefined): Promise<{ movie: number[]; series: number[] }> => {
    const p = q ? parseIdQuery(q) : null;
    if (!p) return { movie: [], series: [] };
    if ("imdb" in p) return imdbIds(p.imdb);
    return { movie: p.kind === "series" ? [] : [p.tmdb], series: p.kind === "movie" ? [] : [p.tmdb] };
  };
  const idsFor = async (q: string | null | undefined, kind?: Kind): Promise<number[]> => {
    const ids = await idsIn(q);
    return kind ? ids[kind] : [...new Set([...ids.movie, ...ids.series])];
  };

  /** A title's TMDB sheet, from the cache or TMDB; null when TMDB is off or fails. */
  const sheetOf = async (kind: Kind, id: number): Promise<Sheet | null> => {
    const key = `sheet:${kind}:${id}`;
    const hit = store.cached<Sheet>(key, SHEET_TTL_S);
    if (hit) return hit;
    if (!tmdb.enabled) return null;
    try {
      const v = await tmdbCall(() => tmdb.sheet(kind, id));
      store.cache(key, v);
      return v;
    } catch (e) {
      if (e instanceof HttpError && e.code === "not_on_tmdb") return null;
      throw e;
    }
  };

  /** A season's episodes, from the cache or TMDB. */
  const episodesOf = async (id: number, n: number): Promise<Episode[]> => {
    const key = `season:${id}:${n}`;
    const hit = store.cached<Episode[]>(key, SHEET_TTL_S);
    if (hit) return hit;
    if (!tmdb.enabled) throw new HttpError(503, "no_search", "title search is not available");
    const v = await tmdbCall(() => tmdb.season(id, n));
    store.cache(key, v);
    return v;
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
      if (t.season !== null) {
        const got = await reborn.season(t.tmdbId, t.season);
        if (t.episode !== null) return got === "all" || got.has(t.episode);
        const seasons = tmdb.enabled ? await seasonsOf(t.tmdbId).catch(() => [] as Season[]) : [];
        return seasonComplete(new Map([[t.season, got]]), t.season, seasons.find((s) => s.season === t.season)?.episodes);
      }
      const have = await reborn.series(t.tmdbId);
      const seasons = tmdb.enabled ? await seasonsOf(t.tmdbId).catch(() => [] as Season[]) : [];
      return seriesComplete(have, seasons);
    } catch (e) {
      console.warn("Reborn check failed:", (e as Error).message);
      return false;
    }
  };

  /**
   * Whether Reborn has anything of the target (the film, the episode, some
   * of the season or of the series): only that can be reported. null when
   * Reborn cannot be asked (then the report goes through).
   */
  const rebornHasAny = async (t: Target): Promise<boolean | null> => {
    if (!reborn.enabled) return null;
    try {
      if (t.kind === "movie") return await reborn.movie(t.tmdbId);
      if (t.season === null) return await reborn.seriesAny(t.tmdbId);
      const got = await reborn.season(t.tmdbId, t.season);
      if (got === "all") return true;
      return t.episode === null ? got.size > 0 : got.has(t.episode);
    } catch (e) {
      console.warn("Reborn check failed:", (e as Error).message);
      return null;
    }
  };

  const targetOf = (r: RequestRow): Target => ({ kind: r.kind, tmdbId: r.tmdb_id, season: r.season, episode: r.episode });

  /**
   * An uploader published `kind`/`tmdbId` (for a series, `season` and its
   * `episodes`; none = a season pack). The film or the exact episodes close
   * at once; a season or a whole series closes only when Reborn now has all
   * of it, and otherwise is taken («En curso») by the uploader unless it is
   * already someone's.
   */
  const reportUpload = async (me: Who, kind: Kind, tmdbId: number, season: number | null, episodes: number[]) => {
    reborn.forget(kind, tmdbId);
    const closed: number[] = [];
    const taken: number[] = [];
    // «Revisar id» too: an upload with this id settles it
    const open = store.listRequests({ statuses: [...UNFINISHED], kind, tmdbIds: [tmdbId], limit: 20_000, max: 20_000 }).items;
    for (const r of open) {
      let exact: boolean;
      if (kind === "movie") exact = true;
      else if (r.season === null) exact = false;
      else if (r.season !== season) continue;
      else if (r.episode !== null) {
        if (episodes.length > 0 && !episodes.includes(r.episode)) continue;
        exact = true;
      } else exact = episodes.length === 0;
      if (exact || (await inReborn(targetOf(r)))) {
        if (store.closeDone(r.id, me)) closed.push(r.id);
      } else if (r.status !== "in_progress") {
        store.setStatus(r.id, "in_progress", undefined, me);
        taken.push(r.id);
      }
    }
    return { closed, taken };
  };

  let sweepFrom = 0;
  /** Closes «En curso» requests Reborn now has, a batch per call. Returns how many. */
  const sweep = async (): Promise<number> => {
    if (!reborn.enabled) return 0;
    const batch = store.inProgress(sweepFrom, SWEEP_BATCH);
    sweepFrom = batch.length < SWEEP_BATCH ? 0 : batch[batch.length - 1]!.id;
    let n = 0;
    for (const r of batch) if ((await inReborn(targetOf(r))) && store.closeDone(r.id)) n++;
    return n;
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
    if (path === "/api/info" && m === "GET") return send(res, 200, { search: tmdb.enabled, reborn: reborn.enabled, reports: true, catalog: reborn.enabled });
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
      // an IMDb or TMDB id (or link) finds that title; a bare number may also be a title («1917»)
      const asId = parseIdQuery(q);
      let byId: Hit[] = [];
      if (asId) {
        const ids = (await idsIn(q))[kind].slice(0, 5);
        const sheets = await Promise.all(ids.map((id) => sheetOf(kind, id).catch(() => null)));
        byId = sheets.flatMap((sh, i) =>
          sh?.title ? [{ tmdb_id: ids[i]!, title: sh.title, original_title: sh.original_title, year: sh.year, poster_path: sh.poster_path }] : [],
        );
      }
      const key = `${kind}:${q.toLowerCase()}`;
      let hits: Awaited<ReturnType<Tmdb["search"]>>;
      const c = cache.get(key);
      if (asId && !("bare" in asId && asId.bare)) {
        hits = [];
      } else if (c && Date.now() - c.at <= SEARCH_TTL_MS) {
        hits = c.hits;
      } else {
        let p = searchInflight.get(key);
        if (!p) {
          p = tmdbCall(() => tmdb.search(kind, q))
            .then((res) => {
              if (cache.size >= SEARCH_CACHE_MAX) cache.clear();
              cache.set(key, { at: Date.now(), hits: res });
              return res;
            })
            .finally(() => {
              searchInflight.delete(key);
            });
          searchInflight.set(key, p);
        }
        hits = await p;
      }
      hits = [...byId, ...hits.filter((h) => !byId.some((b) => b.tmdb_id === h.tmdb_id))];
      const marks = store.marks(kind, hits.map((h) => h.tmdb_id));
      return send(res, 200, {
        results: hits.map((h) => ({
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
    if (path === "/api/titles" && m === "GET") {
      // grouped by title: a film, or a series with its seasons and episodes
      const me = req.headers.authorization ? collaborator(req) : undefined;
      const type = url.searchParams.get("type");
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const kindOf = type === "movie" || type === "series" ? type : undefined;
      const { items, total } = store.listTitles({
        statuses: statusesOf(url.searchParams.get("status")),
        kind: kindOf,
        q: url.searchParams.get("q") ?? undefined,
        qIds: await idsFor(url.searchParams.get("q"), kindOf),
        limit: TITLES_PAGE,
        offset: Number.isInteger(offset) && offset > 0 ? offset : 0,
      });
      return send(res, 200, { total, items: items.map((g) => titleView(g.kind, g.tmdb_id, g.requests, me)) });
    }
    const title = path.match(/^\/api\/titles\/(movie|series)\/(\d+)$/);
    if (title && m === "GET") {
      // one title: TMDB's sheet and every request for it
      const me = req.headers.authorization ? collaborator(req) : undefined;
      const kind = parseKind(title[1]);
      const id = parseId(title[2]);
      const rows = store.titleRequests(kind, id);
      let sheet: Sheet | null = null;
      if (searches.hit(ipOf(req))) {
        try {
          sheet = await sheetOf(kind, id);
        } catch {
          /* the requests are shown without the sheet */
        }
      }
      return send(res, 200, { ...titleView(kind, id, rows, me), info: sheet ? sheetView(sheet) : null });
    }
    const episodes = path.match(/^\/api\/tv\/(\d+)\/season\/(\d+)$/);
    if (episodes && m === "GET") {
      if (!searches.hit(ipOf(req))) throw new HttpError(429, "rate_limited", "too many searches; wait a minute");
      const n = Number(episodes[2]);
      if (!Number.isInteger(n) || n > 500) throw new HttpError(404, "not_found", "not found");
      const id = parseId(episodes[1]);
      const list = await episodesOf(id, n);
      // which of them Reborn already has (null when it cannot tell)
      let have: number[] | null = null;
      if (reborn.enabled) {
        try {
          const got = await reborn.season(id, n);
          have = got === "all" ? list.map((e) => e.episode) : [...got].sort((x, y) => x - y);
        } catch (e) {
          console.warn("Reborn check failed:", (e as Error).message);
        }
      }
      return send(res, 200, { episodes: list, have });
    }
    if (path === "/api/requests" && m === "GET") {
      // signed in (optional): each item says whether it is the caller's
      const me = req.headers.authorization ? collaborator(req) : undefined;
      const statuses = statusesOf(url.searchParams.get("status"));
      const type = url.searchParams.get("type");
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const tmdb = url.searchParams.get("tmdb");
      const tmdbIds = tmdb === null ? undefined : [...new Set(tmdb.split(",").filter(Boolean).map(Number))];
      if (tmdbIds && (tmdbIds.length === 0 || tmdbIds.length > 200 || tmdbIds.some((n) => !Number.isInteger(n) || n <= 0))) {
        throw new HttpError(400, "invalid", "1 to 200 TMDB ids");
      }
      const kindOf = type === "movie" || type === "series" ? type : undefined;
      const { items, total } = store.listRequests({
        statuses,
        kind: kindOf,
        tmdbIds,
        q: url.searchParams.get("q") ?? undefined,
        qIds: await idsFor(url.searchParams.get("q"), kindOf),
        limit: tmdbIds ? 500 : 200,
        offset: Number.isInteger(offset) && offset > 0 ? offset : 0,
      });
      return send(res, 200, { total, items: items.map((r) => view(r, me)) });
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
      const exact = store.findRequest(target);
      const known =
        exact ??
        store.findRequest({ ...target, episode: null }) ??
        store.findRequest({ ...target, season: null, episode: null });
      if (await inReborn(target)) {
        if (exact && OPEN.includes(exact.status)) store.closeDone(exact.id);
        throw new HttpError(409, "in_reborn", "Reborn already has it");
      }
      const info = known?.title ? { title: known.title, year: known.year, poster_path: known.poster_path } : await infoFor(kind, tmdbId);
      const vote = firstVote(ip, `${kind}:${tmdbId}:${target.season ?? -1}:${target.episode ?? -1}`);
      const r = store.submit(target, typeof b.nick === "string" ? b.nick : null, info, vote);
      return send(res, r.created ? 201 : 200, { request: view(r.request), created: r.created, counted: r.counted });
    }

    // ───── reports ─────
    if (path === "/api/catalog" && m === "GET") {
      // Reborn's catalog by text: what can be reported, version by version
      if (!searches.hit(ipOf(req))) throw new HttpError(429, "rate_limited", "too many searches; wait a minute");
      if (!reborn.enabled) throw new HttpError(503, "no_catalog", "Reborn's catalog cannot be searched");
      const q = (url.searchParams.get("q") ?? "").replace(/\p{Cc}/gu, "").trim();
      if ([...q].length < 2 || [...q].length > 100) throw new HttpError(400, "invalid", "the search must have 2 to 100 characters");
      const type = url.searchParams.get("type");
      const kind = type === "movie" || type === "series" ? type : null;
      const want = parseCatalogQuery(q);
      const fits = (i: CatalogItem) =>
        i.tmdb_id !== null &&
        (want.year === null || i.year === want.year) &&
        (want.resolution === null || i.resolution?.toLowerCase() === want.resolution);
      let items: CatalogItem[];
      try {
        // by id (IMDb, TMDB, or a number that may also be a title): that title's versions
        const asId = parseIdQuery(q);
        const ids = asId ? await idsIn(q) : { movie: [], series: [] };
        const byId = (
          await Promise.all([
            ...(kind === "series" ? [] : ids.movie.slice(0, 3).map((id) => reborn.byTmdb("movie", id))),
            ...(kind === "movie" ? [] : ids.series.slice(0, 3).map((id) => reborn.byTmdb("series", id))),
          ])
        ).flat();
        if (asId && !("bare" in asId && asId.bare)) {
          remember(byId);
          return send(res, 200, { items: byId.filter((i) => i.tmdb_id !== null) });
        }
        items = (await reborn.search(want.title, want.season === null ? kind : "series", undefined, want.season, want.episode)).filter(fits);
        items = [...byId.filter((i) => i.tmdb_id !== null), ...items.filter((i) => !byId.some((b) => b.id === i.id))];
        // a number that is part of the title («1917», «2001: una odisea…»)
        if (items.length === 0 && want.year !== null && want.season === null) {
          items = (await reborn.search(`${want.title} ${want.year}`, kind)).filter(
            (i) => i.tmdb_id !== null && (want.resolution === null || i.resolution?.toLowerCase() === want.resolution),
          );
        }
      } catch (e) {
        console.warn("Reborn search failed:", (e as Error).message);
        throw new HttpError(502, "reborn", "Reborn's catalog did not answer; try again later");
      }
      remember(items);
      return send(res, 200, { items });
    }
    if (path === "/api/reports" && m === "GET") {
      const me = req.headers.authorization ? collaborator(req) : undefined;
      const type = url.searchParams.get("type");
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const tmdb = url.searchParams.get("tmdb");
      const kindOf = type === "movie" || type === "series" ? type : undefined;
      const { items, total } = store.listReports({
        statuses: reportStatusesOf(url.searchParams.get("status")),
        kind: kindOf,
        tmdbId: tmdb === null ? undefined : parseId(tmdb),
        q: url.searchParams.get("q") ?? undefined,
        qIds: await idsFor(url.searchParams.get("q"), kindOf),
        limit: REPORTS_PAGE,
        offset: Number.isInteger(offset) && offset > 0 ? offset : 0,
      });
      return send(res, 200, { total, items: items.map((r) => reportView(r, me)) });
    }
    if (path === "/api/reports" && m === "POST") {
      const ip = ipOf(req);
      if (!reportsLimit.hit(ip)) throw new HttpError(429, "rate_limited", "daily limit reached; try again tomorrow");
      const b = await readJson(req);
      if (!REPORT_REASONS.includes(b.reason as ReportReason)) throw new HttpError(400, "invalid", "unknown reason");
      const reason = b.reason as ReportReason;
      // a version picked from Reborn's catalog (`release_id`), a title by its
      // TMDB id, or nothing (`untitled`: not in the catalog, or something else)
      if (b.untitled === true) {
        const r = store.report({ target: null, reason, subject: b.subject, detail: b.detail, nick: b.nick }, { title: null, year: null, poster_path: null }, true);
        return send(res, 201, { report: reportView(r.report), created: true, counted: true });
      }
      let target: Target;
      let picked: CatalogItem | null = null;
      if (b.release_id !== undefined && b.release_id !== null) {
        const s = seen.get(String(b.release_id));
        if (!s || Date.now() - s.at > SEEN_TTL_MS) throw new HttpError(400, "search_again", "search for it again in the catalog");
        picked = s.item;
        target = { kind: picked.kind, tmdbId: picked.tmdb_id!, season: picked.season, episode: picked.episode };
        checkTarget(target);
      } else {
        const num = (v: unknown) => (v === undefined || v === null || v === "" ? null : Number(v));
        target = { kind: parseKind(b.type), tmdbId: Number(b.tmdb_id), season: num(b.season), episode: num(b.episode) };
        checkTarget(target);
        if ((await rebornHasAny(target)) === false) throw new HttpError(409, "not_in_reborn", "Reborn does not have it; ask for it instead");
      }
      const kind = target.kind;
      const known =
        store.findActiveReport(target, reason, picked?.id ?? null) ??
        store.findRequest(target) ??
        store.findRequest({ ...target, episode: null }) ??
        store.findRequest({ ...target, season: null, episode: null });
      let info = known?.title ? { title: known.title, year: known.year, poster_path: known.poster_path } : await infoFor(kind, target.tmdbId);
      if (!info.title && picked?.show) info = { ...info, title: picked.show, year: info.year ?? picked.year };
      const vote = firstVote(ip, `report:${kind}:${target.tmdbId}:${target.season ?? -1}:${target.episode ?? -1}:${reason}:${picked?.id ?? ""}`);
      const r = store.report(
        { target, reason, release: picked ? picked.name : b.release, releaseId: picked?.id ?? null, detail: b.detail, nick: b.nick },
        info,
        vote,
      );
      return send(res, r.created ? 201 : 200, { report: reportView(r.report), created: r.created, counted: r.counted });
    }
    const reportVote = path.match(/^\/api\/reports\/(\d+)\/vote$/);
    if (reportVote && m === "POST") {
      const ip = ipOf(req);
      if (!reportsLimit.hit(ip)) throw new HttpError(429, "rate_limited", "daily limit reached; try again tomorrow");
      const id = parseId(reportVote[1]);
      const cur = store.getReport(id);
      if (!cur) throw new HttpError(404, "not_found", "not found");
      const key = `report:${cur.kind}:${cur.tmdb_id ?? `none${id}`}:${cur.season ?? -1}:${cur.episode ?? -1}:${cur.reason === "other" ? `other${id}` : cur.reason}:${cur.release_id ?? ""}`;
      const counted = REPORT_ACTIVE.includes(cur.status) && firstVote(ip, key) && store.voteReport(id);
      return send(res, 200, { counted, report: reportView(store.getReport(id)!) });
    }
    const reportStatus = path.match(/^\/api\/reports\/(\d+)\/status$/);
    if (reportStatus && m === "POST") {
      const me = collaborator(req);
      const b = await readJson(req);
      store.setReportStatus(parseId(reportStatus[1]), parseReportStatus(b.status), b.note === undefined ? undefined : String(b.note ?? ""), me);
      return send(res, 204, undefined);
    }

    // ───── collaborators ─────
    if (path === "/api/me" && m === "GET") {
      const me = collaborator(req);
      return send(res, 200, me.worker ? { label: me.label, uploader: true } : { label: me.label });
    }
    if (path === "/api/uploads" && m === "POST") {
      const me = collaborator(req);
      if (!uploads.hit(me.worker ?? `t${me.token}`)) throw new HttpError(429, "rate_limited", "too many uploads reported; wait a while");
      const b = await readJson(req);
      const kind = parseKind(b.type);
      const tmdbId = Number(b.tmdb_id);
      const season = b.season === undefined || b.season === null ? null : Number(b.season);
      const raw = b.episodes ?? [];
      if (!Array.isArray(raw) || raw.length > 500) throw new HttpError(400, "invalid", "episodes must be a list");
      const episodes = [...new Set(raw.map(Number))];
      checkTarget({ kind, tmdbId, season, episode: null });
      if (kind === "series" && season === null) throw new HttpError(400, "invalid", "a series upload needs its season");
      if (kind === "movie" && episodes.length > 0) throw new HttpError(400, "invalid", "a film has no episodes");
      for (const e of episodes) checkTarget({ kind, tmdbId, season, episode: e });
      return send(res, 200, await reportUpload(me, kind, tmdbId, season, episodes));
    }
    if (path === "/api/requests/status" && m === "POST") {
      // several at once: a few episodes, a whole season…
      const me = collaborator(req);
      const b = await readJson(req);
      const status = parseStatus(b.status);
      if (me.worker && !UPLOADER_STATUSES.includes(status)) throw new HttpError(403, "forbidden", "uploaders can take, let go or finish requests");
      const ids = Array.isArray(b.ids) ? b.ids.map(Number) : [];
      // single episodes of a series asked for whole (or a whole season): { tmdb_id, episodes: [{ season, episode }] }
      const more = b.episodes === undefined ? [] : b.episodes;
      if (!Array.isArray(more) || more.length > BULK_MAX) throw new HttpError(400, "invalid", "episodes must be a list");
      if (more.length > 0) {
        const tmdbId = Number(b.tmdb_id);
        const eps = more.map((x: { season?: unknown; episode?: unknown }) => ({ season: Number(x?.season), episode: Number(x?.episode) }));
        for (const x of eps) checkTarget({ kind: "series", tmdbId, season: x.season, episode: x.episode });
        ids.push(...store.episodeRequests(tmdbId, eps));
      }
      if (ids.length === 0 || ids.length > BULK_MAX || ids.some((n: number) => !Number.isInteger(n) || n <= 0)) {
        throw new HttpError(400, "invalid", `1 to ${BULK_MAX} request ids`);
      }
      return send(res, 200, store.setStatusMany(ids, status, b.note === undefined ? undefined : String(b.note ?? ""), me));
    }
    const decide = path.match(/^\/api\/requests\/(\d+)\/status$/);
    if (decide && m === "POST") {
      const me = collaborator(req);
      const b = await readJson(req);
      const status = parseStatus(b.status);
      if (me.worker && !UPLOADER_STATUSES.includes(status)) throw new HttpError(403, "forbidden", "uploaders can take, let go or finish requests");
      store.setStatus(parseId(decide[1]), status, b.note === undefined ? undefined : String(b.note ?? ""), me);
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
      if (parts[0] === "reports") {
        if (parts.length === 1 && m === "GET") {
          const st = url.searchParams.get("status") ?? "active";
          const offset = Number(url.searchParams.get("offset") ?? 0);
          const { items, total } = store.listReports({
            statuses: st === "all" ? [...REPORT_STATUSES] : reportStatusesOf(st),
            limit: 500,
            offset: Number.isInteger(offset) && offset > 0 ? offset : 0,
          });
          return send(res, 200, { total, active: store.activeReportCount(), items: items.map((r) => reportView(r)) });
        }
        if (parts.length === 2 && m === "POST") {
          const b = await readJson(req);
          store.setReportStatus(parseId(parts[1]), parseReportStatus(b.status), b.note === undefined ? undefined : String(b.note ?? ""), { label: "admin", token: null, admin: true });
          return send(res, 204, undefined);
        }
        if (parts.length === 2 && m === "DELETE") {
          store.deleteReport(parseId(parts[1]));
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
          return send(res, 200, { total, pending: store.pendingCount(), items: items.map((r) => view(r)) });
        }
        if (parts.length === 2 && m === "POST") {
          const b = await readJson(req);
          store.setStatus(parseId(parts[1]), parseStatus(b.status), b.note === undefined ? undefined : String(b.note ?? ""), { label: "admin", token: null, admin: true });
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

  const server = createServer((req, res) => {
    route(req, res).catch((e: unknown) => {
      if (res.headersSent) return res.end();
      if (e instanceof HttpError) return send(res, e.status, { error: e.message, code: e.code });
      if (e instanceof TakenError) return send(res, 409, { error: "someone else is on it", code: "taken" });
      if (e instanceof InvalidError) return send(res, 400, { error: e.message, code: "invalid" });
      if (e instanceof NotFoundError) return send(res, 404, { error: "not found", code: "not_found" });
      console.error("internal error:", e);
      send(res, 500, { error: "internal error", code: "internal" });
    });
  });
  if (cfg.sweepMs && cfg.sweepMs > 0) {
    let running = false;
    const timer = setInterval(() => {
      if (running) return;
      running = true;
      sweep()
        .then((n) => n > 0 && console.log(`${n} «En curso» request(s) closed: Reborn has them now`))
        .catch((e: unknown) => console.warn("sweep failed:", (e as Error).message))
        .finally(() => (running = false));
    }, cfg.sweepMs);
    timer.unref();
    server.on("close", () => clearInterval(timer));
  }
  return Object.assign(server, { sweep });
}
