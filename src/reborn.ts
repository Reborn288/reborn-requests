// What Reborn already has, read from its open, read-only Newznab API
// (`GET {base}/api?t=movie|tvsearch&tmdbid=…`). Nothing else of Reborn is
// used: no token, no access to the coordinator beyond that public endpoint.
import type { Season } from "./tmdb.ts";

export interface RebornConfig {
  /** Base URL of Reborn's public API (the part before `/api`); null = no check. */
  apiBase: string | null;
  timeoutMs: number;
}

/** Episodes Reborn has, per season; "all" for a whole-season pack. */
export type SeriesHave = Map<number, Set<number> | "all">;

const TTL_MS = 10 * 60_000;
const CACHE_MAX = 5000;
/** Calls per minute to Reborn, all users together (its public limit is 120 per address). */
const CALLS_PER_MINUTE = 90;
const PAGE = 100;
const MAX_PAGES = 10;

export class RebornFailed extends Error {}

export class Reborn {
  cfg: RebornConfig;
  private cache = new Map<string, { at: number; v: unknown }>();
  private window = { start: 0, n: 0 };

  constructor(cfg: RebornConfig) {
    this.cfg = cfg;
  }

  get enabled() {
    return !!this.cfg.apiBase;
  }

  private async get(params: Record<string, string>): Promise<string> {
    const t = Date.now();
    if (t - this.window.start >= 60_000) this.window = { start: t, n: 0 };
    if (++this.window.n > CALLS_PER_MINUTE) throw new RebornFailed("over our own call budget");
    const url = new URL(this.cfg.apiBase!.replace(/\/$/, "") + "/api");
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    let r: Response;
    try {
      r = await fetch(url, { signal: AbortSignal.timeout(this.cfg.timeoutMs), redirect: "error", headers: { accept: "application/rss+xml, application/xml" } });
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
    const v = await f();
    if (this.cache.size >= CACHE_MAX) this.cache.clear();
    this.cache.set(key, { at: Date.now(), v });
    return v;
  }

  /** Drops what is cached of a title (something of it was just uploaded). */
  forget(kind: "movie" | "series", id: number) {
    if (kind === "movie") this.cache.delete(`m:${id}`);
    else for (const k of ["a", "s"]) this.cache.delete(`${k}:${id}`);
  }

  /** True when Reborn has the film. */
  movie(id: number): Promise<boolean> {
    return this.cached(`m:${id}`, async () => total(await this.get({ t: "movie", tmdbid: String(id), limit: "1" })) > 0);
  }

  /** True when Reborn has anything of the series (cheap: one result). */
  seriesAny(id: number): Promise<boolean> {
    return this.cached(`a:${id}`, async () => total(await this.get({ t: "tvsearch", tmdbid: String(id), limit: "1" })) > 0);
  }

  /** Every season and episode Reborn has of a series. */
  series(id: number): Promise<SeriesHave> {
    return this.cached(`s:${id}`, async () => {
      const have: SeriesHave = new Map();
      for (let page = 0; page < MAX_PAGES; page++) {
        const xml = await this.get({ t: "tvsearch", tmdbid: String(id), limit: String(PAGE), offset: String(page * PAGE) });
        const items = xml.split("<item>").slice(1);
        for (const it of items) {
          const s = it.match(/name="season" value="S(\d+)"/);
          if (!s) continue;
          const season = Number(s[1]);
          const e = it.match(/name="episode" value="E(\d+)"/);
          const cur = have.get(season);
          if (!e) have.set(season, "all");
          else if (cur !== "all") have.set(season, (cur ?? new Set()).add(Number(e[1])));
        }
        if ((page + 1) * PAGE >= total(xml) || items.length === 0) break;
      }
      return have;
    });
  }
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
