// SQLite storage (node:sqlite): requests (anyone may ask, no account) and
// collaborator tokens (hashed). No IP address is ever stored: per-address
// limits and "one vote per address" live in memory in the HTTP layer.
import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export type Kind = "movie" | "series";
/**
 * «check_id» («Revisar id»): imported as missing from a catalog, but the
 * catalog's file is one Reborn already has under another TMDB id or
 * numbering. Nothing has to be uploaded; someone has to decide which id is
 * right. It is not open (no votes, not in «Abiertas», not taken for upload).
 */
export type Status = "pending" | "in_progress" | "check_id" | "rejected" | "done";
export const STATUSES: readonly Status[] = ["pending", "in_progress", "check_id", "rejected", "done"];
/** Still open: anyone may vote, a collaborator may take it. */
export const OPEN: readonly Status[] = ["pending", "in_progress"];
/** Not finished: open, or waiting for its id to be checked (closed when Reborn has it). */
export const UNFINISHED: readonly Status[] = [...OPEN, "check_id"];

/**
 * Whether a catalog's note says Reborn already has that file under another
 * id («El enlace de Moria es el mismo fichero que Reborn tiene como serie
 * TMDB 42444 T7E1: revisar», «Está completa en Reborn (TMDB 224024)»).
 */
export function otherIdNote(note: string | null | undefined): boolean {
  return !!note && /mismo fichero que Reborn tiene|completa en Reborn \(TMDB \d+/i.test(note);
}

/** Stored in `season` for a film or a whole series, and in `episode` for a whole season. */
const WHOLE = -1;
/** Requests from the public waiting for a decision; past it new titles are refused (imported ones do not count). */
export const MAX_PENDING = 2000;
export const MAX_LABEL = 40;
export const MAX_NICK = 32;
export const MAX_NOTE = 300;

const MIGRATIONS = [
  `CREATE TABLE tokens (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     label TEXT NOT NULL,
     hash TEXT NOT NULL UNIQUE,
     created_at INTEGER NOT NULL,
     last_used_at INTEGER,
     revoked INTEGER NOT NULL DEFAULT 0
   );
   CREATE TABLE requests (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     kind TEXT NOT NULL CHECK (kind IN ('movie','series')),
     tmdb_id INTEGER NOT NULL CHECK (tmdb_id > 0),
     season INTEGER NOT NULL DEFAULT -1,
     episode INTEGER NOT NULL DEFAULT -1,
     status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','done')),
     votes INTEGER NOT NULL DEFAULT 1,
     nick TEXT,
     title TEXT,
     year INTEGER,
     poster_path TEXT,
     note TEXT,
     handled_by TEXT,
     handled_by_token INTEGER REFERENCES tokens(id) ON DELETE SET NULL,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     UNIQUE (kind, tmdb_id, season, episode)
   );
   CREATE INDEX requests_status ON requests(status, votes DESC);`,
  // «En curso» (a collaborator is preparing it, so nobody else does) and
  // where a request came from: NULL = asked on the site, else an import tag.
  `CREATE TABLE requests2 (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     kind TEXT NOT NULL CHECK (kind IN ('movie','series')),
     tmdb_id INTEGER NOT NULL CHECK (tmdb_id > 0),
     season INTEGER NOT NULL DEFAULT -1,
     episode INTEGER NOT NULL DEFAULT -1,
     status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','in_progress','rejected','done')),
     votes INTEGER NOT NULL DEFAULT 1,
     nick TEXT,
     title TEXT,
     year INTEGER,
     poster_path TEXT,
     note TEXT,
     handled_by TEXT,
     handled_by_token INTEGER REFERENCES tokens(id) ON DELETE SET NULL,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     source TEXT,
     UNIQUE (kind, tmdb_id, season, episode)
   );
   INSERT INTO requests2 (id, kind, tmdb_id, season, episode, status, votes, nick, title, year, poster_path, note,
       handled_by, handled_by_token, created_at, updated_at)
     SELECT id, kind, tmdb_id, season, episode, status, votes, nick, title, year, poster_path, note,
       handled_by, handled_by_token, created_at, updated_at FROM requests;
   DROP TABLE requests;
   ALTER TABLE requests2 RENAME TO requests;
   CREATE INDEX requests_status ON requests(status, votes DESC);`,
  // Uploaders sign in with their Reborn worker token: `workers` is a copy of
  // the coordinator's (id, nick, token hash) for workers that are not revoked
  // and have a nick, replaced whole by `src/import-workers.ts`. A request
  // taken by one of them keeps its id in `handled_by_worker`.
  `CREATE TABLE workers (
     id TEXT PRIMARY KEY,
     nick TEXT NOT NULL,
     token_hash TEXT NOT NULL UNIQUE,
     synced_at INTEGER NOT NULL
   );
   ALTER TABLE requests ADD COLUMN handled_by_worker TEXT;`,
  // Requests grouped by title (a series with its seasons and episodes), and
  // a cache of TMDB's sheet of each title and of each season's episodes.
  `CREATE INDEX requests_title ON requests(kind, tmdb_id, status);
   CREATE TABLE tmdb_cache (
     key TEXT PRIMARY KEY,
     json TEXT NOT NULL,
     fetched_at INTEGER NOT NULL
   );`,
  // «Aceptada» (approved) is gone: letting a request go puts it back to
  // pending, and the ones left «approved» are pending and nobody's again.
  // (The column's CHECK still allows it; nothing writes it any more.)
  `UPDATE requests SET status = 'pending', handled_by = NULL, handled_by_token = NULL, handled_by_worker = NULL
     WHERE status = 'approved';`,
  // Reports: something that does not work (does not download, wrong
  // content, AllDebrid's advert…), usually a version picked from Reborn's
  // catalog (same target as a request plus `release_id`), or with no title
  // at all (kind and tmdb_id NULL; `title` is what the reporter wrote).
  // «A mí también» adds to `votes` while it is still active.
  `CREATE TABLE IF NOT EXISTS reports (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     kind TEXT CHECK (kind IS NULL OR kind IN ('movie','series')),
     tmdb_id INTEGER CHECK (tmdb_id IS NULL OR tmdb_id > 0),
     season INTEGER NOT NULL DEFAULT -1,
     episode INTEGER NOT NULL DEFAULT -1,
     reason TEXT NOT NULL CHECK (reason IN ('unavailable','wrong','advert','audio','subtitles','quality','other')),
     release TEXT,
     release_id TEXT,
     detail TEXT,
     status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_review','resolved','dismissed')),
     votes INTEGER NOT NULL DEFAULT 1,
     nick TEXT,
     title TEXT,
     year INTEGER,
     poster_path TEXT,
     note TEXT,
     handled_by TEXT,
     handled_by_token INTEGER REFERENCES tokens(id) ON DELETE SET NULL,
     handled_by_worker TEXT,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   );
   CREATE INDEX IF NOT EXISTS reports_status ON reports(status, votes DESC);
   CREATE INDEX IF NOT EXISTS reports_title ON reports(kind, tmdb_id, season, episode, reason, release_id);`,
  // «Revisar id» (check_id): imported as missing, but Reborn has the same file
  // under another id. The CHECK gains it (table rebuilt) and the pending
  // imported requests whose note says so move to it.
  `CREATE TABLE requests2 (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     kind TEXT NOT NULL CHECK (kind IN ('movie','series')),
     tmdb_id INTEGER NOT NULL CHECK (tmdb_id > 0),
     season INTEGER NOT NULL DEFAULT -1,
     episode INTEGER NOT NULL DEFAULT -1,
     status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','in_progress','check_id','rejected','done')),
     votes INTEGER NOT NULL DEFAULT 1,
     nick TEXT,
     title TEXT,
     year INTEGER,
     poster_path TEXT,
     note TEXT,
     handled_by TEXT,
     handled_by_token INTEGER REFERENCES tokens(id) ON DELETE SET NULL,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     source TEXT,
     handled_by_worker TEXT,
     UNIQUE (kind, tmdb_id, season, episode)
   );
   INSERT INTO requests2 (id, kind, tmdb_id, season, episode, status, votes, nick, title, year, poster_path, note,
       handled_by, handled_by_token, created_at, updated_at, source, handled_by_worker)
     SELECT id, kind, tmdb_id, season, episode, status, votes, nick, title, year, poster_path, note,
       handled_by, handled_by_token, created_at, updated_at, source, handled_by_worker FROM requests;
   DROP TABLE requests;
   ALTER TABLE requests2 RENAME TO requests;
   CREATE INDEX requests_status ON requests(status, votes DESC);
   CREATE INDEX requests_title ON requests(kind, tmdb_id, status);
   UPDATE requests SET status = 'check_id'
     WHERE status = 'pending' AND source IS NOT NULL
       AND (note LIKE '%mismo fichero que Reborn tiene%' OR note LIKE '%completa en Reborn (TMDB %');`,
];

export type ReportReason = "unavailable" | "wrong" | "advert" | "audio" | "subtitles" | "quality" | "other";
export const REPORT_REASONS: readonly ReportReason[] = ["unavailable", "wrong", "advert", "audio", "subtitles", "quality", "other"];
export type ReportStatus = "open" | "in_review" | "resolved" | "dismissed";
export const REPORT_STATUSES: readonly ReportStatus[] = ["open", "in_review", "resolved", "dismissed"];
/** Still to be looked at: anyone may add «a mí también». */
export const REPORT_ACTIVE: readonly ReportStatus[] = ["open", "in_review"];
/** Active reports from the public; past it new ones are refused. */
export const MAX_ACTIVE_REPORTS = 2000;
export const MAX_RELEASE = 200;
export const MAX_DETAIL = 500;

export interface ReportRow {
  id: number;
  /** null: a report with no title (not in the catalog, or about something else). */
  kind: Kind | null;
  tmdb_id: number | null;
  season: number | null;
  episode: number | null;
  reason: ReportReason;
  /** Which version: its release name in Reborn's catalog (or as the reporter wrote it). */
  release: string | null;
  /** Reborn's id of that version, when it was picked from the catalog. */
  release_id: string | null;
  detail: string | null;
  status: ReportStatus;
  votes: number;
  nick: string | null;
  title: string | null;
  year: number | null;
  poster_path: string | null;
  /** What the collaborator who handled it says. */
  note: string | null;
  handled_by: string | null;
  handled_by_token: number | null;
  handled_by_worker: string | null;
  created_at: number;
  updated_at: number;
}

export interface NewReport {
  /** null: no title; then `subject` (optional) says what it is about and `detail` is required. */
  target: Target | null;
  subject?: unknown;
  reason: ReportReason;
  release?: unknown;
  releaseId?: string | null;
  detail?: unknown;
  nick?: unknown;
}

const REPORT_SELECT = `SELECT id, kind, tmdb_id, season, episode, reason, release, release_id, detail, status, votes, nick, title, year, poster_path,
    note, handled_by, handled_by_token, handled_by_worker, created_at, updated_at FROM reports`;

function toReport(r: Record<string, unknown>): ReportRow {
  const season = Number(r.season);
  const episode = Number(r.episode);
  const s = (k: string) => (r[k] as string | null) ?? null;
  return {
    id: Number(r.id),
    kind: (r.kind as Kind | null) ?? null,
    tmdb_id: r.tmdb_id == null ? null : Number(r.tmdb_id),
    season: season === WHOLE ? null : season,
    episode: episode === WHOLE ? null : episode,
    reason: r.reason as ReportReason,
    release: s("release"),
    release_id: s("release_id"),
    detail: s("detail"),
    status: r.status as ReportStatus,
    votes: Number(r.votes),
    nick: s("nick"),
    title: s("title"),
    year: r.year == null ? null : Number(r.year),
    poster_path: s("poster_path"),
    note: s("note"),
    handled_by: s("handled_by"),
    handled_by_token: r.handled_by_token == null ? null : Number(r.handled_by_token),
    handled_by_worker: s("handled_by_worker"),
    created_at: Number(r.created_at),
    updated_at: Number(r.updated_at),
  };
}

/** True when the report is «En revisión» with someone other than `by`. */
export function reportTakenByOther(r: ReportRow, by: Who): boolean {
  if (r.status !== "in_review") return false;
  if (r.handled_by_worker) return r.handled_by_worker !== (by.worker ?? null);
  if (r.handled_by_token !== null) return r.handled_by_token !== by.token;
  return false;
}

export const now = () => Math.floor(Date.now() / 1000);
export const hashToken = (t: string) => createHash("sha256").update(t).digest("hex");

export class InvalidError extends Error {}
export class NotFoundError extends Error {}
/** The request is «En curso» with someone else. */
export class TakenError extends Error {}

/** Who changes a request: a collaborator token, an uploader (worker) or the admin. */
export interface Who {
  label: string;
  token: number | null;
  worker?: string | null;
  admin?: boolean;
}

/** A worker copied from the coordinator. */
export interface WorkerRow {
  id: string;
  nick: string;
  token_hash: string;
}

export interface Info {
  title: string | null;
  year: number | null;
  poster_path: string | null;
}

export interface RequestRow {
  id: number;
  kind: Kind;
  tmdb_id: number;
  season: number | null;
  /** Only with a season; null = the whole season. */
  episode: number | null;
  status: Status;
  votes: number;
  nick: string | null;
  title: string | null;
  year: number | null;
  poster_path: string | null;
  note: string | null;
  handled_by: string | null;
  /** Collaborator token that last handled it (never sent to clients). */
  handled_by_token: number | null;
  /** Worker id that last handled it (never sent to clients). */
  handled_by_worker: string | null;
  /** NULL = asked on the site; else where it was imported from (e.g. "moria"). */
  source: string | null;
  created_at: number;
  updated_at: number;
}

export interface TokenRow {
  id: number;
  label: string;
  created_at: number;
  last_used_at: number | null;
  revoked: boolean;
  handled: number;
}

const SELECT = `SELECT id, kind, tmdb_id, season, episode, status, votes, nick, title, year, poster_path, note,
    handled_by, handled_by_token, handled_by_worker, source, created_at, updated_at FROM requests`;

function toRow(r: Record<string, unknown>): RequestRow {
  const season = Number(r.season);
  const episode = Number(r.episode);
  const s = (k: string) => (r[k] as string | null) ?? null;
  return {
    id: Number(r.id),
    kind: r.kind as Kind,
    tmdb_id: Number(r.tmdb_id),
    season: season === WHOLE ? null : season,
    episode: episode === WHOLE ? null : episode,
    status: r.status as Status,
    votes: Number(r.votes),
    nick: s("nick"),
    title: s("title"),
    year: r.year == null ? null : Number(r.year),
    poster_path: s("poster_path"),
    note: s("note"),
    handled_by: s("handled_by"),
    handled_by_token: r.handled_by_token == null ? null : Number(r.handled_by_token),
    handled_by_worker: s("handled_by_worker"),
    source: s("source"),
    created_at: Number(r.created_at),
    updated_at: Number(r.updated_at),
  };
}

/** True when the request is «En curso» with someone other than `by`. */
export function takenByOther(r: RequestRow, by: Who): boolean {
  if (r.status !== "in_progress") return false;
  if (r.handled_by_worker) return r.handled_by_worker !== (by.worker ?? null);
  if (r.handled_by_token !== null) return r.handled_by_token !== by.token;
  return false;
}

/** Trims, drops control characters and bounds free text. */
export function cleanText(s: unknown, max: number): string | null {
  if (typeof s !== "string") return null;
  const t = [...s.replace(/\p{Cc}/gu, "")].slice(0, max).join("").trim();
  return t || null;
}

/** What is asked for: a film, a whole series, a season or one episode. */
export interface Target {
  kind: Kind;
  tmdbId: number;
  season: number | null;
  episode: number | null;
}

/** Throws InvalidError unless the target is valid. */
export function checkTarget(t: Target) {
  if (!Number.isInteger(t.tmdbId) || t.tmdbId <= 0 || t.tmdbId > 99_999_999) throw new InvalidError("invalid TMDB id");
  if (t.kind === "movie" && (t.season !== null || t.episode !== null)) throw new InvalidError("a film has no seasons");
  if (t.season !== null && (!Number.isInteger(t.season) || t.season < 0 || t.season > 500)) throw new InvalidError("invalid season");
  if (t.episode !== null && t.season === null) throw new InvalidError("an episode needs its season");
  if (t.episode !== null && (!Number.isInteger(t.episode) || t.episode < 1 || t.episode > 5000)) throw new InvalidError("invalid episode");
}

/**
 * Adds a search to a list query: the text (`likes` placeholders in `text`, each
 * given the same pattern) or, when the search is an id, those TMDB ids.
 */
function textOrIds(where: string[], args: (string | number)[], text: string, likes: number, q: string | undefined, ids: number[] | undefined) {
  const t = cleanText(q, 100);
  const good = (ids ?? []).filter((n) => Number.isInteger(n) && n > 0).slice(0, 20);
  if (!t && good.length === 0) return;
  const parts: string[] = [];
  if (t) {
    parts.push(text);
    const like = `%${t.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    for (let i = 0; i < likes; i++) args.push(like);
  }
  if (good.length) {
    parts.push(`tmdb_id IN (${good.map(() => "?").join(",")})`);
    args.push(...good);
  }
  where.push(`(${parts.join(" OR ")})`);
}

export class Store {
  db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    const v = Number((this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
    // table rebuilds need foreign keys off (they cannot change inside a transaction)
    this.db.exec("PRAGMA foreign_keys = OFF");
    for (let i = v; i < MIGRATIONS.length; i++) {
      this.db.exec("BEGIN");
      try {
        this.db.exec(MIGRATIONS[i]!);
        this.db.exec(`PRAGMA user_version = ${i + 1}`);
        this.db.exec("COMMIT");
      } catch (e) {
        this.db.exec("ROLLBACK");
        throw e;
      }
    }
    this.db.exec("PRAGMA foreign_keys = ON");
  }

  close() {
    this.db.close();
  }

  // ───────── collaborator tokens ─────────

  /** Creates a collaborator token; the clear token is returned only here. */
  createToken(label: string): { id: number; token: string } {
    const l = cleanText(label, MAX_LABEL);
    if (!l) throw new InvalidError("label required");
    const token = `rq_${randomBytes(32).toString("base64url")}`;
    const r = this.db.prepare("INSERT INTO tokens (label, hash, created_at) VALUES (?, ?, ?)").run(l, hashToken(token), now());
    return { id: Number(r.lastInsertRowid), token };
  }

  /** Id and label of a valid, not revoked token (and marks it used). */
  authenticate(token: string): { id: number; label: string } | null {
    if (!token.startsWith("rq_") || token.length > 100) return null;
    const r = this.db.prepare("SELECT id, label FROM tokens WHERE hash = ? AND revoked = 0").get(hashToken(token)) as
      | { id: number; label: string }
      | undefined;
    if (!r) return null;
    this.db.prepare("UPDATE tokens SET last_used_at = ? WHERE id = ?").run(now(), r.id);
    return { id: Number(r.id), label: r.label };
  }

  listTokens(): TokenRow[] {
    return (
      this.db
        .prepare(
          `SELECT t.id, t.label, t.created_at, t.last_used_at, t.revoked,
             (SELECT COUNT(*) FROM requests r WHERE r.handled_by_token = t.id) AS handled
           FROM tokens t ORDER BY t.revoked, t.id DESC`,
        )
        .all() as Record<string, unknown>[]
    ).map((r) => ({
      id: Number(r.id),
      label: String(r.label),
      created_at: Number(r.created_at),
      last_used_at: r.last_used_at == null ? null : Number(r.last_used_at),
      revoked: Number(r.revoked) === 1,
      handled: Number(r.handled),
    }));
  }

  revokeToken(id: number) {
    if (this.db.prepare("UPDATE tokens SET revoked = 1 WHERE id = ?").run(id).changes === 0) throw new NotFoundError();
  }

  // ───────── uploaders (workers copied from the coordinator) ─────────

  /**
   * Replaces the copy of the coordinator's workers (only those not revoked
   * and with a nick). Returns how many were kept.
   */
  replaceWorkers(rows: WorkerRow[]): number {
    const clean: WorkerRow[] = [];
    for (const r of rows) {
      const nick = cleanText(r.nick, MAX_NICK);
      if (typeof r.id !== "string" || !r.id || r.id.length > 100) throw new InvalidError("invalid worker id");
      if (typeof r.token_hash !== "string" || !/^[0-9a-f]{64}$/.test(r.token_hash)) throw new InvalidError("invalid token hash");
      if (nick) clean.push({ id: r.id, nick, token_hash: r.token_hash });
    }
    const t = now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec("DELETE FROM workers");
      const ins = this.db.prepare("INSERT OR IGNORE INTO workers (id, nick, token_hash, synced_at) VALUES (?, ?, ?, ?)");
      let n = 0;
      for (const r of clean) n += Number(ins.run(r.id, r.nick, r.token_hash, t).changes);
      this.db.exec("COMMIT");
      return n;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  /** Id and nick of the worker whose Reborn token this is. */
  authenticateWorker(token: string): { id: string; nick: string } | null {
    // the coordinator hands out `wkr_<random>`; only its hash is compared
    if (token.length < 8 || token.length > 256 || /[\s\x00-\x1f]/.test(token)) return null;
    const r = this.db.prepare("SELECT id, nick FROM workers WHERE token_hash = ?").get(hashToken(token)) as
      | { id: string; nick: string }
      | undefined;
    return r ? { id: String(r.id), nick: String(r.nick) } : null;
  }

  // ───────── requests ─────────

  getRequest(id: number): RequestRow | null {
    const r = this.db.prepare(`${SELECT} WHERE id = ?`).get(id);
    return r ? toRow(r as Record<string, unknown>) : null;
  }

  findRequest(t: Target): RequestRow | null {
    const r = this.db
      .prepare(`${SELECT} WHERE kind = ? AND tmdb_id = ? AND season = ? AND episode = ?`)
      .get(t.kind, t.tmdbId, t.season ?? WHOLE, t.episode ?? WHOLE);
    return r ? toRow(r as Record<string, unknown>) : null;
  }

  /**
   * Asks for a title, or adds a vote to an existing request when `vote`
   * (the caller decides whether this address may vote). Closed requests
   * (rejected or done) take no votes. `counted` says whether a vote was added.
   */
  submit(
    target: Target,
    nick: string | null,
    info: Info,
    vote: boolean,
  ): { request: RequestRow; created: boolean; counted: boolean } {
    checkTarget(target);
    const t = now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.findRequest(target);
      let id: number;
      let created = false;
      let counted = false;
      if (existing) {
        id = existing.id;
        if (vote && OPEN.includes(existing.status)) {
          this.db
            .prepare(
              `UPDATE requests SET votes = votes + 1, updated_at = ?, title = COALESCE(title, ?),
                 year = COALESCE(year, ?), poster_path = COALESCE(poster_path, ?) WHERE id = ?`,
            )
            .run(t, info.title, info.year, info.poster_path, id);
          counted = true;
        }
      } else {
        const pending = Number(
          (this.db.prepare("SELECT COUNT(*) AS n FROM requests WHERE status = 'pending' AND source IS NULL").get() as { n: number }).n,
        );
        if (pending >= MAX_PENDING) throw new InvalidError("too many requests waiting; try again later");
        const r = this.db
          .prepare(
            `INSERT INTO requests (kind, tmdb_id, season, episode, nick, title, year, poster_path, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(target.kind, target.tmdbId, target.season ?? WHOLE, target.episode ?? WHOLE, cleanText(nick, MAX_NICK), info.title, info.year, info.poster_path, t, t);
        id = Number(r.lastInsertRowid);
        created = counted = true;
      }
      this.db.exec("COMMIT");
      return { request: this.getRequest(id)!, created, counted };
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  /**
   * Requests in the given statuses, most voted first; optionally only some
   * TMDB ids or titles containing `q`.
   */
  listRequests(f: { statuses: Status[]; kind?: Kind; tmdbIds?: number[]; q?: string; qIds?: number[]; limit?: number; offset?: number; max?: number }): {
    items: RequestRow[];
    total: number;
  } {
    const statuses = f.statuses.filter((s) => STATUSES.includes(s));
    if (statuses.length === 0) return { items: [], total: 0 };
    const where = [`status IN (${statuses.map((s) => `'${s}'`).join(",")})`];
    const args: (string | number)[] = [];
    if (f.kind) where.push(`kind = '${f.kind === "series" ? "series" : "movie"}'`);
    if (f.tmdbIds) {
      const ids = f.tmdbIds.filter((n) => Number.isInteger(n) && n > 0);
      if (ids.length === 0) return { items: [], total: 0 };
      where.push(`tmdb_id IN (${ids.map(() => "?").join(",")})`);
      args.push(...ids);
    }
    textOrIds(where, args, "title LIKE ? ESCAPE '\\'", 1, f.q, f.qIds);
    const w = where.join(" AND ");
    const total = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM requests WHERE ${w}`).get(...args) as { n: number }).n);
    const order = statuses.length === 1 && statuses[0] === "done" ? "updated_at DESC" : "votes DESC, created_at DESC";
    const items = (
      this.db
        .prepare(`${SELECT} WHERE ${w} ORDER BY ${order}, id DESC LIMIT ? OFFSET ?`)
        .all(...args, Math.min(Math.max(f.limit ?? 100, 0), f.max ?? 500), Math.max(f.offset ?? 0, 0)) as Record<string, unknown>[]
    ).map(toRow);
    return { items, total };
  }

  /** Status of the whole-title request for each id (search results). */
  marks(kind: Kind, ids: number[]): Map<number, Status> {
    const out = new Map<number, Status>();
    for (const id of ids) {
      const r = this.findRequest({ kind, tmdbId: id, season: null, episode: null });
      if (r) out.set(id, r.status);
    }
    return out;
  }

  /**
   * Changes a request's status; `by` is who decided (a collaborator, an
   * uploader or the admin). A request «En curso» with someone else can only
   * be changed by them or the admin.
   */
  setStatus(id: number, status: Status, note: string | undefined, by: Who) {
    if (!STATUSES.includes(status)) throw new InvalidError("unknown status");
    const cur = this.getRequest(id);
    if (!cur) throw new NotFoundError();
    if (!by.admin && takenByOther(cur, by)) throw new TakenError();
    const t = now();
    const reset = status === "pending";
    const worker = reset ? null : (by.worker ?? null);
    const token = reset ? null : by.token;
    const label = reset ? null : by.label;
    if (note === undefined) {
      this.db
        .prepare("UPDATE requests SET status = ?, handled_by = ?, handled_by_token = ?, handled_by_worker = ?, updated_at = ? WHERE id = ?")
        .run(status, label, token, worker, t, id);
    } else {
      this.db
        .prepare("UPDATE requests SET status = ?, note = ?, handled_by = ?, handled_by_token = ?, handled_by_worker = ?, updated_at = ? WHERE id = ?")
        .run(status, cleanText(note, MAX_NOTE), label, token, worker, t, id);
    }
  }

  /**
   * Marks an open request (or one waiting for its id to be checked) as done
   * because Reborn has it now. With `by`, it
   * is recorded as theirs (an upload); without, whoever had it keeps it.
   * Returns false when it was not open.
   */
  closeDone(id: number, by?: Who): boolean {
    const t = now();
    const open = UNFINISHED.map((s) => `'${s}'`).join(",");
    const r = by
      ? this.db
          .prepare(`UPDATE requests SET status = 'done', handled_by = ?, handled_by_token = ?, handled_by_worker = ?, updated_at = ? WHERE id = ? AND status IN (${open})`)
          .run(by.label, by.token, by.worker ?? null, t, id)
      : this.db.prepare(`UPDATE requests SET status = 'done', updated_at = ? WHERE id = ? AND status IN (${open})`).run(t, id);
    return Number(r.changes) > 0;
  }

  /** «En curso» requests after id `after`, by id (the periodic check walks them in turns). */
  inProgress(after: number, limit: number): RequestRow[] {
    return (
      this.db.prepare(`${SELECT} WHERE status = 'in_progress' AND id > ? ORDER BY id LIMIT ?`).all(after, limit) as Record<string, unknown>[]
    ).map(toRow);
  }

  /**
   * Adds what is missing from a catalog as pending requests with no votes,
   * tagged with `source`. A title already requested is left as it is.
   * Returns how many were added.
   */
  importMissing(source: string, items: { target: Target; info: Info; note: string | null }[]): number {
    const tag = cleanText(source, MAX_LABEL);
    if (!tag) throw new InvalidError("source required");
    for (const it of items) checkTarget(it.target);
    const t = now();
    const ins = this.db.prepare(
      `INSERT OR IGNORE INTO requests (kind, tmdb_id, season, episode, votes, title, year, poster_path, note, source, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
    );
    let n = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const { target: g, info, note } of items) {
        n += Number(
          ins.run(g.kind, g.tmdbId, g.season ?? WHOLE, g.episode ?? WHOLE, cleanText(info.title, 300), info.year, info.poster_path, cleanText(note, MAX_NOTE), tag, t, t)
            .changes,
        );
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return n;
  }

  /**
   * Titles (a film, or a series with all its requests) with requests in the
   * given statuses, most voted first («done»: last closed first). Each title
   * comes with those requests, by season and episode.
   */
  listTitles(f: { statuses: Status[]; kind?: Kind; q?: string; qIds?: number[]; limit?: number; offset?: number }): {
    items: { kind: Kind; tmdb_id: number; requests: RequestRow[] }[];
    total: number;
  } {
    const statuses = f.statuses.filter((s) => STATUSES.includes(s));
    if (statuses.length === 0) return { items: [], total: 0 };
    const where = [`status IN (${statuses.map((s) => `'${s}'`).join(",")})`];
    const args: (string | number)[] = [];
    if (f.kind) where.push(`kind = '${f.kind === "series" ? "series" : "movie"}'`);
    textOrIds(where, args, "title LIKE ? ESCAPE '\\'", 1, f.q, f.qIds);
    const w = where.join(" AND ");
    const total = Number(
      (this.db.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM requests WHERE ${w} GROUP BY kind, tmdb_id)`).get(...args) as { n: number }).n,
    );
    const order =
      statuses.length === 1 && statuses[0] === "done" ? "MAX(updated_at) DESC" : "SUM(votes) DESC, MAX(status = 'in_progress') DESC, MIN(created_at) DESC";
    const groups = this.db
      .prepare(`SELECT kind, tmdb_id FROM requests WHERE ${w} GROUP BY kind, tmdb_id ORDER BY ${order}, tmdb_id DESC LIMIT ? OFFSET ?`)
      .all(...args, Math.min(Math.max(f.limit ?? 40, 0), 200), Math.max(f.offset ?? 0, 0)) as { kind: Kind; tmdb_id: number }[];
    const rows = this.db.prepare(`${SELECT} WHERE ${w} AND kind = ? AND tmdb_id = ? ORDER BY season, episode, id`);
    return {
      total,
      items: groups.map((g) => ({
        kind: g.kind,
        tmdb_id: Number(g.tmdb_id),
        requests: (rows.all(...args, g.kind, g.tmdb_id) as Record<string, unknown>[]).map(toRow),
      })),
    };
  }

  /** Every request for one title, whatever its status, by season and episode. */
  titleRequests(kind: Kind, tmdbId: number): RequestRow[] {
    return (
      this.db.prepare(`${SELECT} WHERE kind = ? AND tmdb_id = ? ORDER BY season, episode, id LIMIT 20000`).all(kind, tmdbId) as Record<string, unknown>[]
    ).map(toRow);
  }

  /**
   * Changes the status of several requests at once (all or nothing per
   * request): those «En curso» with someone else are skipped.
   */
  setStatusMany(ids: number[], status: Status, note: string | undefined, by: Who): { changed: number[]; skipped: number[] } {
    if (!STATUSES.includes(status)) throw new InvalidError("unknown status");
    const changed: number[] = [];
    const skipped: number[] = [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const id of new Set(ids)) {
        const cur = this.getRequest(id);
        if (!cur || (!by.admin && takenByOther(cur, by))) {
          skipped.push(id);
          continue;
        }
        if (cur.status === status && note === undefined) continue;
        this.setStatus(id, status, note, by);
        changed.push(id);
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return { changed, skipped };
  }

  /**
   * Requests for single episodes covered by an open request for the whole
   * series or the whole season: the existing one, or a new pending one
   * (no votes, same title and source as the request that covers it). Lets
   * someone take a few episodes of a series asked for whole; the whole
   * request stays open until Reborn has all of it. Returns the requests' ids;
   * episodes no open request covers are left out.
   */
  episodeRequests(tmdbId: number, episodes: { season: number; episode: number }[]): number[] {
    const open = OPEN.map((s) => `'${s}'`).join(",");
    const covers = this.db.prepare(
      `${SELECT} WHERE kind = 'series' AND tmdb_id = ? AND episode = ${WHOLE} AND (season = ${WHOLE} OR season = ?) AND status IN (${open})
       ORDER BY season DESC LIMIT 1`,
    );
    const ins = this.db.prepare(
      `INSERT OR IGNORE INTO requests (kind, tmdb_id, season, episode, votes, title, year, poster_path, source, created_at, updated_at)
       VALUES ('series', ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
    );
    const ids: number[] = [];
    const t = now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const { season, episode } of episodes) {
        checkTarget({ kind: "series", tmdbId, season, episode });
        const target: Target = { kind: "series", tmdbId, season, episode };
        let r = this.findRequest(target);
        if (!r) {
          const parent = covers.get(tmdbId, season) as Record<string, unknown> | undefined;
          if (!parent) continue;
          const p = toRow(parent);
          ins.run(tmdbId, season, episode, p.title, p.year, p.poster_path, p.source, t, t);
          r = this.findRequest(target);
        }
        if (r) ids.push(r.id);
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return ids;
  }

  /** A cached TMDB answer younger than `maxAgeS`, or null. */
  cached<T>(key: string, maxAgeS: number): T | null {
    const r = this.db.prepare("SELECT json, fetched_at FROM tmdb_cache WHERE key = ?").get(key) as { json: string; fetched_at: number } | undefined;
    if (!r || now() - Number(r.fetched_at) > maxAgeS) return null;
    try {
      return JSON.parse(r.json) as T;
    } catch {
      return null;
    }
  }

  cache(key: string, value: unknown) {
    this.db.prepare("INSERT INTO tmdb_cache (key, json, fetched_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json, fetched_at = excluded.fetched_at").run(
      key,
      JSON.stringify(value),
      now(),
    );
  }

  /**
   * Brings what a catalog is missing (`source`) up to date, one request per
   * film or episode:
   * - a film or episode still missing keeps its request (note refreshed) or
   *   gets a new pending one with no votes;
   * - an imported season or whole series becomes one request per missing
   *   episode; if someone had taken it, the episodes keep their status and
   *   who has it;
   * - imported requests for what is no longer missing are closed as done
   *   (Reborn has it now).
   * Requests asked on the site are never touched. With `dryRun`, nothing is
   * written and only the counts are returned.
   */
  syncMissing(
    source: string,
    items: { target: Target; info: Info; note: string | null; otherId?: boolean }[],
    dryRun = false,
  ): { added: number; kept: number; expanded: number; closed: number; checkId: number } {
    const tag = cleanText(source, MAX_LABEL);
    if (!tag) throw new InvalidError("source required");
    for (const it of items) checkTarget(it.target);
    const key = (k: string, t: number, s: number, e: number) => `${k}|${t}|${s}|${e}`;
    const want = new Map<string, (typeof items)[number]>();
    const bySeason = new Map<string, (typeof items)[number][]>();
    for (const it of items) {
      const g = it.target;
      if (g.kind === "series" && (g.season === null || g.episode === null)) throw new InvalidError("series must come by episode");
      want.set(key(g.kind, g.tmdbId, g.season ?? WHOLE, g.episode ?? WHOLE), it);
      if (g.kind === "series") {
        for (const sk of [key("series", g.tmdbId, g.season!, WHOLE), key("series", g.tmdbId, WHOLE, WHOLE)]) {
          const l = bySeason.get(sk) ?? [];
          l.push(it);
          bySeason.set(sk, l);
        }
      }
    }
    const t = now();
    const out = { added: 0, kept: 0, expanded: 0, closed: 0, checkId: 0 };
    // missing, or (by the catalog's word or its note) in Reborn under another id
    const fresh = (it: (typeof items)[number]): Status => ((it.otherId ?? otherIdNote(it.note)) ? "check_id" : "pending");
    const ins = this.db.prepare(
      `INSERT OR IGNORE INTO requests (kind, tmdb_id, season, episode, status, votes, title, year, poster_path, note, source,
         handled_by, handled_by_token, handled_by_worker, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insert = (it: (typeof items)[number], status: Status, from: RequestRow | null) => {
      const g = it.target;
      if (dryRun) return this.findRequest(g) ? 0 : 1;
      if (status === "check_id" && !this.findRequest(g)) out.checkId++;
      return Number(
        ins.run(
          g.kind, g.tmdbId, g.season ?? WHOLE, g.episode ?? WHOLE, status,
          cleanText(it.info.title, 300) ?? from?.title ?? null, it.info.year ?? from?.year ?? null, it.info.poster_path ?? from?.poster_path ?? null,
          cleanText(it.note, MAX_NOTE), tag, from?.handled_by ?? null, from?.handled_by_token ?? null, from?.handled_by_worker ?? null, t, t,
        ).changes,
      );
    };
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = (this.db.prepare(`${SELECT} WHERE source = ?`).all(tag) as Record<string, unknown>[]).map(toRow);
      const seen = new Set<string>();
      for (const r of existing) {
        const k = key(r.kind, r.tmdb_id, r.season ?? WHOLE, r.episode ?? WHOLE);
        const open = UNFINISHED.includes(r.status);
        const grouped = r.kind === "series" && (r.season === null || r.episode === null);
        if (!grouped) {
          const it = want.get(k);
          if (it) {
            seen.add(k);
            out.kept++;
            if (!dryRun) this.db.prepare("UPDATE requests SET note = ?, updated_at = ? WHERE id = ? AND note IS NOT ?").run(cleanText(it.note, MAX_NOTE), t, r.id, cleanText(it.note, MAX_NOTE));
            // «Revisar id» follows the catalog: in, or back to pending when it is really missing
            const next = fresh(it);
            if ((r.status === "pending" && next === "check_id") || (r.status === "check_id" && next === "pending")) {
              if (next === "check_id") out.checkId++;
              if (!dryRun) this.db.prepare("UPDATE requests SET status = ?, updated_at = ? WHERE id = ?").run(next, t, r.id);
            }
          } else if (open) {
            out.closed++;
            if (!dryRun) this.closeDone(r.id);
          }
          continue;
        }
        if (!open) continue;
        const eps = bySeason.get(k) ?? [];
        if (eps.length === 0) {
          out.closed++;
          if (!dryRun) this.closeDone(r.id);
          continue;
        }
        // one request per missing episode, keeping who had it
        for (const it of eps) {
          const ek = key("series", it.target.tmdbId, it.target.season!, it.target.episode!);
          if (seen.has(ek)) continue;
          seen.add(ek);
          out.expanded += insert(it, r.status === "in_progress" ? "in_progress" : fresh(it), r);
        }
        if (!dryRun) this.db.prepare("DELETE FROM requests WHERE id = ?").run(r.id);
      }
      for (const [k, it] of want) {
        if (seen.has(k)) continue;
        out.added += insert(it, fresh(it), null);
      }
      if (dryRun) this.db.exec("ROLLBACK");
      else this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return out;
  }

  // ───────── reports ─────────

  getReport(id: number): ReportRow | null {
    const r = this.db.prepare(`${REPORT_SELECT} WHERE id = ?`).get(id);
    return r ? toReport(r as Record<string, unknown>) : null;
  }

  /**
   * The active report of the same version (or title and scope, without one)
   * and reason («otro» never matches: each is its own).
   */
  findActiveReport(t: Target, reason: ReportReason, releaseId: string | null = null): ReportRow | null {
    if (reason === "other") return null;
    const r = this.db
      .prepare(
        `${REPORT_SELECT} WHERE kind = ? AND tmdb_id = ? AND season = ? AND episode = ? AND reason = ? AND release_id IS ?
           AND status IN (${REPORT_ACTIVE.map((s) => `'${s}'`).join(",")}) ORDER BY id LIMIT 1`,
      )
      .get(t.kind, t.tmdbId, t.season ?? WHOLE, t.episode ?? WHOLE, reason, releaseId);
    return r ? toReport(r as Record<string, unknown>) : null;
  }

  /**
   * Reports a problem, or adds «a mí también» to the active report of the
   * same title, scope and reason when `vote` (the caller decides whether this
   * address may). A version or detail the existing report lacked is filled in.
   */
  report(n: NewReport, info: Info, vote: boolean): { report: ReportRow; created: boolean; counted: boolean } {
    if (n.target) checkTarget(n.target);
    if (!REPORT_REASONS.includes(n.reason)) throw new InvalidError("unknown reason");
    const release = cleanText(n.release, MAX_RELEASE);
    const detail = cleanText(n.detail, MAX_DETAIL);
    if ((n.reason === "other" || !n.target) && !detail) throw new InvalidError("say what is wrong");
    if (!n.target) info = { title: cleanText(n.subject, MAX_RELEASE), year: null, poster_path: null };
    const t = now();
    const g = n.target;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const releaseId = cleanText(n.releaseId, 100);
      // a report with no title is always its own
      const existing = g ? this.findActiveReport(g, n.reason, releaseId) : null;
      let id: number;
      let created = false;
      let counted = false;
      if (existing) {
        id = existing.id;
        if (vote) {
          this.db
            .prepare(
              `UPDATE reports SET votes = votes + 1, updated_at = ?, release = COALESCE(release, ?), detail = COALESCE(detail, ?),
                 title = COALESCE(title, ?), year = COALESCE(year, ?), poster_path = COALESCE(poster_path, ?) WHERE id = ?`,
            )
            .run(t, release, detail, info.title, info.year, info.poster_path, id);
          counted = true;
        }
      } else {
        const active = Number(
          (this.db.prepare(`SELECT COUNT(*) AS n FROM reports WHERE status IN (${REPORT_ACTIVE.map((s) => `'${s}'`).join(",")})`).get() as { n: number }).n,
        );
        if (active >= MAX_ACTIVE_REPORTS) throw new InvalidError("too many reports waiting; try again later");
        const r = this.db
          .prepare(
            `INSERT INTO reports (kind, tmdb_id, season, episode, reason, release, release_id, detail, nick, title, year, poster_path, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(g?.kind ?? null, g?.tmdbId ?? null, g?.season ?? WHOLE, g?.episode ?? WHOLE, n.reason, release, releaseId, detail, cleanText(n.nick, MAX_NICK), info.title, info.year, info.poster_path, t, t);
        id = Number(r.lastInsertRowid);
        created = counted = true;
      }
      this.db.exec("COMMIT");
      return { report: this.getReport(id)!, created, counted };
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  /** «A mí también» on an active report; false when it is closed. */
  voteReport(id: number): boolean {
    const act = REPORT_ACTIVE.map((s) => `'${s}'`).join(",");
    const r = this.db.prepare(`UPDATE reports SET votes = votes + 1, updated_at = ? WHERE id = ? AND status IN (${act})`).run(now(), id);
    if (Number(r.changes) > 0) return true;
    if (!this.getReport(id)) throw new NotFoundError();
    return false;
  }

  /**
   * Reports in the given statuses: active ones most voted first, closed ones
   * last closed first; optionally only one kind, a title containing `q` or
   * one TMDB title.
   */
  listReports(f: { statuses: ReportStatus[]; kind?: Kind; q?: string; qIds?: number[]; tmdbId?: number; limit?: number; offset?: number }): {
    items: ReportRow[];
    total: number;
  } {
    const statuses = f.statuses.filter((s) => REPORT_STATUSES.includes(s));
    if (statuses.length === 0) return { items: [], total: 0 };
    const where = [`status IN (${statuses.map((s) => `'${s}'`).join(",")})`];
    const args: (string | number)[] = [];
    if (f.kind) where.push(`kind = '${f.kind === "series" ? "series" : "movie"}'`);
    if (f.tmdbId !== undefined) {
      where.push("tmdb_id = ?");
      args.push(f.tmdbId);
    }
    textOrIds(where, args, "title LIKE ? ESCAPE '\\' OR release LIKE ? ESCAPE '\\'", 2, f.q, f.qIds);
    const w = where.join(" AND ");
    const total = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM reports WHERE ${w}`).get(...args) as { n: number }).n);
    const closed = statuses.every((s) => !REPORT_ACTIVE.includes(s));
    const order = closed ? "updated_at DESC" : "status = 'in_review' DESC, votes DESC, created_at DESC";
    const items = (
      this.db
        .prepare(`${REPORT_SELECT} WHERE ${w} ORDER BY ${order}, id DESC LIMIT ? OFFSET ?`)
        .all(...args, Math.min(Math.max(f.limit ?? 50, 0), 500), Math.max(f.offset ?? 0, 0)) as Record<string, unknown>[]
    ).map(toReport);
    return { items, total };
  }

  /**
   * Changes a report's status (a collaborator, an uploader or the admin). One
   * «En revisión» with someone else can only be changed by them or the admin;
   * back to «Abierto» it is nobody's. Reopening one when another active
   * report of the same title, scope and reason exists is refused.
   */
  setReportStatus(id: number, status: ReportStatus, note: string | undefined, by: Who) {
    if (!REPORT_STATUSES.includes(status)) throw new InvalidError("unknown status");
    const cur = this.getReport(id);
    if (!cur) throw new NotFoundError();
    if (!by.admin && reportTakenByOther(cur, by)) throw new TakenError();
    if (REPORT_ACTIVE.includes(status) && !REPORT_ACTIVE.includes(cur.status) && cur.kind && cur.tmdb_id) {
      const twin = this.findActiveReport({ kind: cur.kind, tmdbId: cur.tmdb_id, season: cur.season, episode: cur.episode }, cur.reason, cur.release_id);
      if (twin && twin.id !== id) throw new InvalidError("there is another active report like this one");
    }
    const reset = status === "open";
    const vals = [status, reset ? null : by.label, reset ? null : by.token, reset ? null : (by.worker ?? null), now()];
    if (note === undefined) {
      this.db.prepare("UPDATE reports SET status = ?, handled_by = ?, handled_by_token = ?, handled_by_worker = ?, updated_at = ? WHERE id = ?").run(...vals, id);
    } else {
      this.db
        .prepare("UPDATE reports SET status = ?, handled_by = ?, handled_by_token = ?, handled_by_worker = ?, updated_at = ?, note = ? WHERE id = ?")
        .run(...vals, cleanText(note, MAX_NOTE), id);
    }
  }

  deleteReport(id: number) {
    if (this.db.prepare("DELETE FROM reports WHERE id = ?").run(id).changes === 0) throw new NotFoundError();
  }

  activeReportCount(): number {
    return Number(
      (this.db.prepare(`SELECT COUNT(*) AS n FROM reports WHERE status IN (${REPORT_ACTIVE.map((s) => `'${s}'`).join(",")})`).get() as { n: number }).n,
    );
  }

  deleteRequest(id: number) {
    if (this.db.prepare("DELETE FROM requests WHERE id = ?").run(id).changes === 0) throw new NotFoundError();
  }

  pendingCount(): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM requests WHERE status = 'pending'").get() as { n: number }).n);
  }
}
