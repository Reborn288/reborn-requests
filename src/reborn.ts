// What Reborn already has, read from its read-only Newznab API
// (`GET {base}/api?t=movie|tvsearch&tmdbid=…`) with this site's own API key
// (made in the coordinator's panel, «API» tab). Nothing else of Reborn is
// used: no worker token, no access to the coordinator beyond that endpoint.
import type { Season } from "./tmdb.ts";

export interface RebornConfig {
  /** Base URL of Reborn's public API (the part before `/api`); null = no check. */
  apiBase: string | null;
  /** This site's key of Reborn's public API (sent as `X-Api-Key`). */
  apiKey?: string | null;
  timeoutMs: number;
  /** Calls per minute to Reborn, all users together (default {@link CALLS_PER_MINUTE}). */
  perMinute?: number;
  /** Calls allowed at once (default {@link BURST}). */
  burst?: number;
  /** Longest wait for our own budget before giving up (default {@link MAX_WAIT_MS}). */
  maxWaitMs?: number;
  /** Longest wait for multi-page series/season scans (default {@link SERIES_MAX_WAIT_MS}). */
  seriesMaxWaitMs?: number;
}

/** Episodes Reborn has, per season; "all" for a whole-season pack. */
export type SeriesHave = Map<number, Set<number> | "all">;

const TTL_MS = 10 * 60_000;
const CACHE_MAX = 5000;
/**
 * Calls per minute to Reborn, all users together. Reborn limits each key to
 * 120 per minute by default, at most 20 at once and then 2 per second; we
 * stay under both.
 */
const CALLS_PER_MINUTE = 90;
const BURST = 15;
const MAX_WAIT_MS = 5000;
/** Multi-page series/season scans tolerate a longer queue wait so concurrent traffic does not abort them mid-scan. */
const SERIES_MAX_WAIT_MS = 15_000;
const PAGE = 100;
const MAX_PAGES = 30;
const MAX_SEASON_PAGES = 10;

export class RebornFailed extends Error {}

export class Reborn {
  cfg: RebornConfig;
  private cache = new Map<string, { at: number; v: unknown }>();
  private inflight = new Map<string, Promise<unknown>>();
  /** Our call budget; negative tokens are calls already waiting. */
  private bucket: { tokens: number; at: number } | null = null;

  constructor(cfg: RebornConfig) {
    this.cfg = cfg;
  }

  get enabled() {
    return !!this.cfg.apiBase;
  }

  /** Takes one call from our budget, waiting a little if needed. */
  private async take(maxWaitMs = this.cfg.maxWaitMs ?? MAX_WAIT_MS): Promise<void> {
    const rate = (this.cfg.perMinute ?? CALLS_PER_MINUTE) / 60_000;
    const burst = this.cfg.burst ?? BURST;
    const t = Date.now();
    const b = (this.bucket ??= { tokens: burst, at: t });
    b.tokens = Math.min(burst, b.tokens + (t - b.at) * rate);
    b.at = t;
    b.tokens -= 1;
    if (b.tokens >= 0) return;
    const wait = -b.tokens / rate;
    if (wait > maxWaitMs) {
      b.tokens += 1;
      throw new RebornFailed("over our own call budget");
    }
    await new Promise((ok) => setTimeout(ok, wait));
  }

  private async get(params: Record<string, string>, maxWaitMs?: number): Promise<string> {
    await this.take(maxWaitMs);
    const url = new URL(this.cfg.apiBase!.replace(/\/$/, "") + "/api");
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    let r: Response;
    try {
      const headers: Record<string, string> = { accept: "application/rss+xml, application/xml" };
      if (this.cfg.apiKey) headers["x-api-key"] = this.cfg.apiKey;
      r = await fetch(url, { signal: AbortSignal.timeout(this.cfg.timeoutMs), redirect: "error", headers });
    } catch {
      throw new RebornFailed("network");
    }
    if (!r.ok) throw new RebornFailed(`HTTP ${r.status}`);
    const text = await r.text();
    if (/<error\b/.test(text)) throw new RebornFailed("API error");
    return text;
  }

  private async cached<T>(key: string, f: () => Promise<T>): Promise<T> {
    const c = this.cache.get(key);
    if (c && Date.now() - c.at < TTL_MS) return c.v as T;
    const pending = this.inflight.get(key);
    if (pending) return pending as Promise<T>;
    const p = f()
      .then((v) => {
        if (this.cache.size >= CACHE_MAX) this.cache.clear();
        this.cache.set(key, { at: Date.now(), v });
        return v;
      })
      .finally(() => {
        this.inflight.delete(key);
      });
    this.inflight.set(key, p);
    return p;
  }

  /** Drops what is cached of a title (something of it was just uploaded). */
  forget(kind: "movie" | "series", id: number) {
    if (kind === "movie") this.cache.delete(`m:${id}`);
    else {
      this.cache.delete(`a:${id}`);
      this.cache.delete(`s:${id}`);
      const prefix = `ss:${id}:`;
      for (const k of this.cache.keys()) if (k.startsWith(prefix)) this.cache.delete(k);
    }
  }

  /** True when Reborn has the film. */
  movie(id: number): Promise<boolean> {
    return this.cached(`m:${id}`, async () => total(await this.get({ t: "movie", tmdbid: String(id), limit: "1" })) > 0);
  }

  /** True when Reborn has anything of the series (cheap: one result). */
  seriesAny(id: number): Promise<boolean> {
    return this.cached(`a:${id}`, async () => total(await this.get({ t: "tvsearch", tmdbid: String(id), limit: "1" })) > 0);
  }

  /** Episodes Reborn has of one season ("all" for a whole-season pack). */
  season(id: number, season: number): Promise<Set<number> | "all"> {
    const full = this.cache.get(`s:${id}`);
    if (full && Date.now() - full.at < TTL_MS) {
      return Promise.resolve((full.v as SeriesHave).get(season) ?? new Set<number>());
    }
    return this.cached(`ss:${id}:${season}`, async () => {
      const have: SeriesHave = new Map();
      const maxWait = this.cfg.seriesMaxWaitMs ?? Math.max(this.cfg.maxWaitMs ?? 0, SERIES_MAX_WAIT_MS);
      for (let page = 0; page < MAX_SEASON_PAGES; page++) {
        const xml = await this.get(
          {
            t: "tvsearch",
            tmdbid: String(id),
            season: String(season),
            limit: String(PAGE),
            offset: String(page * PAGE),
          },
          maxWait,
        );
        const count = parseSeriesItems(xml, have, season);
        if ((page + 1) * PAGE >= total(xml) || count === 0) break;
      }
      return have.get(season) ?? new Set<number>();
    });
  }

  /** Every season and episode Reborn has of a series. */
  series(id: number): Promise<SeriesHave> {
    return this.cached(`s:${id}`, async () => {
      const have: SeriesHave = new Map();
      const maxWait = this.cfg.seriesMaxWaitMs ?? Math.max(this.cfg.maxWaitMs ?? 0, SERIES_MAX_WAIT_MS);
      for (let page = 0; page < MAX_PAGES; page++) {
        const xml = await this.get(
          { t: "tvsearch", tmdbid: String(id), limit: String(PAGE), offset: String(page * PAGE) },
          maxWait,
        );
        const count = parseSeriesItems(xml, have);
        if ((page + 1) * PAGE >= total(xml) || count === 0) break;
      }
      return have;
    });
  }
}

function parseSeriesItems(xml: string, have: SeriesHave, onlySeason?: number): number {
  const items = xml.split("<item>").slice(1);
  for (const it of items) {
    const s = it.match(/name="season" value="S(\d+)"/);
    if (!s) continue;
    const season = Number(s[1]);
    if (onlySeason !== undefined && season !== onlySeason) continue;
    const e = it.match(/name="episode" value="E(\d+)"/);
    const cur = have.get(season);
    if (!e) have.set(season, "all");
    else if (cur !== "all") have.set(season, (cur ?? new Set()).add(Number(e[1])));
  }
  return items.length;
}

function total(xml: string): number {
  const m = xml.match(/<newznab:response[^>]*\btotal="(\d+)"/);
  if (!m) throw new RebornFailed("unexpected answer");
  return Number(m[1]);
}

/** True when Reborn has every episode of the season (TMDB gives the count). */
export function seasonComplete(have: SeriesHave, season: number, episodes: number | undefined): boolean {
  const h = have.get(season);
  if (h === "all") return true;
  if (!h || !episodes) return false;
  for (let e = 1; e <= episodes; e++) if (!h.has(e)) return false;
  return true;
}

/** True when Reborn has every regular season complete (specials don't count). */
export function seriesComplete(have: SeriesHave, seasons: Season[]): boolean {
  const regular = seasons.filter((s) => s.season > 0 && s.episodes > 0);
  return regular.length > 0 && regular.every((s) => seasonComplete(have, s.season, s.episodes));
}

export function episodeHave(have: SeriesHave, season: number, episode: number): boolean {
  const h = have.get(season);
  return h === "all" || !!h?.has(episode);
}
