// SQLite storage (node:sqlite): requests (anyone may ask, no account) and
// collaborator tokens (hashed). No IP address is ever stored: per-address
// limits and "one vote per address" live in memory in the HTTP layer.
import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export type Kind = "movie" | "series";
export type Status = "pending" | "approved" | "in_progress" | "rejected" | "done";
export const STATUSES: readonly Status[] = ["pending", "approved", "in_progress", "rejected", "done"];
/** Still open: anyone may vote, a collaborator may take it. */
export const OPEN: readonly Status[] = ["pending", "approved", "in_progress"];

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
];

export const now = () => Math.floor(Date.now() / 1000);
export const hashToken = (t: string) => createHash("sha256").update(t).digest("hex");

export class InvalidError extends Error {}
export class NotFoundError extends Error {}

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
    handled_by, source, created_at, updated_at FROM requests`;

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
    source: s("source"),
    created_at: Number(r.created_at),
    updated_at: Number(r.updated_at),
  };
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

  /** Requests in the given statuses, most voted first. */
  listRequests(f: { statuses: Status[]; kind?: Kind; limit?: number; offset?: number }): { items: RequestRow[]; total: number } {
    const statuses = f.statuses.filter((s) => STATUSES.includes(s));
    if (statuses.length === 0) return { items: [], total: 0 };
    const where = [`status IN (${statuses.map((s) => `'${s}'`).join(",")})`];
    if (f.kind) where.push(`kind = '${f.kind === "series" ? "series" : "movie"}'`);
    const w = where.join(" AND ");
    const total = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM requests WHERE ${w}`).get() as { n: number }).n);
    const order = statuses.length === 1 && statuses[0] === "done" ? "updated_at DESC" : "votes DESC, created_at DESC";
    const items = (
      this.db
        .prepare(`${SELECT} WHERE ${w} ORDER BY ${order}, id DESC LIMIT ? OFFSET ?`)
        .all(Math.min(Math.max(f.limit ?? 100, 0), 500), Math.max(f.offset ?? 0, 0)) as Record<string, unknown>[]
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

  /** Changes a request's status; `by` is who decided (a collaborator or the admin). */
  setStatus(id: number, status: Status, note: string | undefined, by: { label: string; token: number | null }) {
    if (!STATUSES.includes(status)) throw new InvalidError("unknown status");
    const t = now();
    const reset = status === "pending";
    const n =
      note === undefined
        ? this.db
            .prepare("UPDATE requests SET status = ?, handled_by = ?, handled_by_token = ?, updated_at = ? WHERE id = ?")
            .run(status, reset ? null : by.label, reset ? null : by.token, t, id)
        : this.db
            .prepare("UPDATE requests SET status = ?, note = ?, handled_by = ?, handled_by_token = ?, updated_at = ? WHERE id = ?")
            .run(status, cleanText(note, MAX_NOTE), reset ? null : by.label, reset ? null : by.token, t, id);
    if (n.changes === 0) throw new NotFoundError();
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

  deleteRequest(id: number) {
    if (this.db.prepare("DELETE FROM requests WHERE id = ?").run(id).changes === 0) throw new NotFoundError();
  }

  pendingCount(): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM requests WHERE status = 'pending'").get() as { n: number }).n);
  }
}
