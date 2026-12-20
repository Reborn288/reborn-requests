// Minimal TMDB client: title search and one title's details. Only talks to
// the configured API base (api.themoviedb.org by default).
import type { Info, Kind } from "./db.ts";
import { cleanText } from "./db.ts";

export interface TmdbConfig {
  apiKey: string | null;
  apiBase: string;
  language: string;
  timeoutMs: number;
}

export interface Hit {
  tmdb_id: number;
  title: string;
  original_title: string | null;
  year: number | null;
  poster_path: string | null;
}

export interface Season {
  season: number;
  name: string | null;
  episodes: number;
}

/** TMDB's sheet of a title, as the request pages show it. */
export interface Sheet {
  title: string | null;
  original_title: string | null;
  year: number | null;
  poster_path: string | null;
  backdrop_path: string | null;
  overview: string | null;
  tagline: string | null;
  genres: string[];
  rating: number | null;
  /** Minutes (films; for series, a usual episode). */
  runtime: number | null;
  /** «Ended», «Returning Series», «Released»… as TMDB says it. */
  status: string | null;
  imdb_id: string | null;
  /** Series only. */
  seasons: (Season & { air_date: string | null })[];
}

/** One episode of a season. */
export interface Episode {
  episode: number;
  name: string | null;
  air_date: string | null;
}

export class TmdbNotFound extends Error {}
export class TmdbFailed extends Error {}

const POSTER = /^\/[A-Za-z0-9_-]{1,90}\.(jpg|jpeg|png|webp)$/;
export const posterPath = (p: unknown) => (typeof p === "string" && POSTER.test(p) ? p : null);
export const posterUrl = (p: string | null) => (p && POSTER.test(p) ? `https://image.tmdb.org/t/p/w342${p}` : null);
export const backdropUrl = (p: string | null) => (p && POSTER.test(p) ? `https://image.tmdb.org/t/p/w780${p}` : null);

function yearOf(d: unknown): number | null {
  if (typeof d !== "string") return null;
  const y = Number(d.slice(0, 4));
  return Number.isInteger(y) && y >= 1870 && y <= 2200 ? y : null;
}

/**
 * An id typed in a search box: an IMDb id («tt0133093» or an IMDb link), a
 * TMDB id («tmdb:603» or a TMDB link), or a bare number (a TMDB id, or part
 * of a title like «1917»).
 */
export type IdQuery = { imdb: string } | { tmdb: number; kind: Kind | null; bare: boolean };

export function parseIdQuery(q: string): IdQuery | null {
  const t = q.trim();
  const imdb = t.match(/^(?:https?:\/\/(?:www\.|m\.)?imdb\.com\/(?:[a-z-]+\/)?title\/)?(tt\d{1,10})\/?(?:[?#].*)?$/i);
  if (imdb) return { imdb: imdb[1]!.toLowerCase() };
  const link = t.match(/^https?:\/\/(?:www\.)?themoviedb\.org\/(movie|tv)\/(\d{1,9})(?:[-/?#].*)?$/i);
  if (link) return { tmdb: Number(link[2]), kind: link[1]!.toLowerCase() === "movie" ? "movie" : "series", bare: false };
  const tag = t.match(/^tmdb\s*[:#]?\s*(\d{1,9})$/i);
  if (tag && Number(tag[1]) > 0) return { tmdb: Number(tag[1]), kind: null, bare: false };
  if (/^\d{1,9}$/.test(t) && Number(t) > 0) return { tmdb: Number(t), kind: null, bare: true };
  return null;
}

export class Tmdb {
  cfg: TmdbConfig;

  constructor(cfg: TmdbConfig) {
    this.cfg = cfg;
  }

  get enabled() {
    return !!this.cfg.apiKey;
  }

  private async get(path: string, params: Record<string, string> = {}): Promise<Record<string, unknown>> {
    const key = this.cfg.apiKey;
    if (!key) throw new TmdbFailed("no TMDB key");
    const url = new URL(this.cfg.apiBase.replace(/\/$/, "") + path);
    url.searchParams.set("language", this.cfg.language);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    const v4 = key.startsWith("eyJ");
    if (!v4) url.searchParams.set("api_key", key);
    let r: Response;
    try {
      r = await fetch(url, {
        headers: v4 ? { authorization: `Bearer ${key}`, accept: "application/json" } : { accept: "application/json" },
        signal: AbortSignal.timeout(this.cfg.timeoutMs),
        redirect: "error",
      });
    } catch {
      throw new TmdbFailed("network");
    }
    if (r.status === 404) throw new TmdbNotFound();
    if (!r.ok) throw new TmdbFailed(`HTTP ${r.status}`);
    return (await r.json()) as Record<string, unknown>;
  }

  async search(kind: Kind, q: string): Promise<Hit[]> {
    const v = await this.get(kind === "movie" ? "/search/movie" : "/search/tv", { query: q, include_adult: "false" });
    const [t, o, d] = kind === "movie" ? ["title", "original_title", "release_date"] : ["name", "original_name", "first_air_date"];
    const out: Hit[] = [];
    for (const it of Array.isArray(v.results) ? (v.results as Record<string, unknown>[]) : []) {
      const id = Number(it.id);
      const title = cleanText(it[t!], 200) ?? cleanText(it[o!], 200);
      if (!Number.isInteger(id) || id <= 0 || !title) continue;
      out.push({ tmdb_id: id, title, original_title: cleanText(it[o!], 200), year: yearOf(it[d!]), poster_path: posterPath(it.poster_path) });
      if (out.length >= 20) break;
    }
    return out;
  }

  /** The TMDB ids of the films and series with this IMDb id. */
  async find(imdb: string): Promise<{ movie: number[]; series: number[] }> {
    const v = await this.get(`/find/${encodeURIComponent(imdb)}`, { external_source: "imdb_id" });
    const ids = (list: unknown) =>
      (Array.isArray(list) ? (list as Record<string, unknown>[]) : [])
        .map((it) => Number(it.id))
        .filter((id) => Number.isInteger(id) && id > 0 && id <= 99_999_999)
        .slice(0, 5);
    return { movie: ids(v.movie_results), series: ids(v.tv_results) };
  }

  /** Seasons of a series with their episode counts (specials, season 0, last). */
  async seasons(id: number): Promise<Season[]> {
    const v = await this.get(`/tv/${id}`);
    const out: Season[] = [];
    for (const it of Array.isArray(v.seasons) ? (v.seasons as Record<string, unknown>[]) : []) {
      const n = Number(it.season_number);
      const episodes = Number(it.episode_count);
      if (!Number.isInteger(n) || n < 0 || n > 500 || !Number.isInteger(episodes) || episodes < 0 || episodes > 5000) continue;
      out.push({ season: n, name: cleanText(it.name, 100), episodes });
      if (out.length >= 200) break;
    }
    return out.sort((a, b) => (a.season === 0 ? 1 : b.season === 0 ? -1 : a.season - b.season));
  }

  /** The whole sheet of a title (one call: details with its external ids). */
  async sheet(kind: Kind, id: number): Promise<Sheet> {
    const v = await this.get(kind === "movie" ? `/movie/${id}` : `/tv/${id}`, { append_to_response: "external_ids" });
    const ext = (v.external_ids ?? {}) as Record<string, unknown>;
    const imdb = typeof v.imdb_id === "string" ? v.imdb_id : typeof ext.imdb_id === "string" ? ext.imdb_id : null;
    const rating = Number(v.vote_average);
    const runtime = kind === "movie" ? Number(v.runtime) : Number(Array.isArray(v.episode_run_time) ? v.episode_run_time[0] : NaN);
    const seasons: Sheet["seasons"] = [];
    for (const it of Array.isArray(v.seasons) ? (v.seasons as Record<string, unknown>[]) : []) {
      const n = Number(it.season_number);
      const episodes = Number(it.episode_count);
      if (!Number.isInteger(n) || n < 0 || n > 500 || !Number.isInteger(episodes) || episodes < 0 || episodes > 5000) continue;
      seasons.push({ season: n, name: cleanText(it.name, 100), episodes, air_date: typeof it.air_date === "string" ? it.air_date.slice(0, 10) : null });
      if (seasons.length >= 200) break;
    }
    seasons.sort((a, b) => (a.season === 0 ? 1 : b.season === 0 ? -1 : a.season - b.season));
    return {
      title: cleanText(kind === "movie" ? (v.title ?? v.original_title) : (v.name ?? v.original_name), 200),
      original_title: cleanText(kind === "movie" ? v.original_title : v.original_name, 200),
      year: yearOf(kind === "movie" ? v.release_date : v.first_air_date),
      poster_path: posterPath(v.poster_path),
      backdrop_path: posterPath(v.backdrop_path),
      overview: cleanText(v.overview, 2000),
      tagline: cleanText(v.tagline, 300),
      genres: (Array.isArray(v.genres) ? (v.genres as Record<string, unknown>[]) : []).map((g) => cleanText(g.name, 40)).filter((g): g is string => !!g).slice(0, 8),
      rating: Number.isFinite(rating) && rating > 0 ? Math.round(rating * 10) / 10 : null,
      runtime: Number.isInteger(runtime) && runtime > 0 && runtime < 2000 ? runtime : null,
      status: cleanText(v.status, 40),
      imdb_id: imdb && /^tt\d{1,10}$/.test(imdb) ? imdb : null,
      seasons,
    };
  }

  /** The episodes of one season, with their names. */
  async season(id: number, n: number): Promise<Episode[]> {
    const v = await this.get(`/tv/${id}/season/${n}`);
    const out: Episode[] = [];
    for (const it of Array.isArray(v.episodes) ? (v.episodes as Record<string, unknown>[]) : []) {
      const e = Number(it.episode_number);
      if (!Number.isInteger(e) || e < 1 || e > 5000) continue;
      out.push({ episode: e, name: cleanText(it.name, 200), air_date: typeof it.air_date === "string" ? it.air_date.slice(0, 10) : null });
      if (out.length >= 5000) break;
    }
    return out;
  }

  async details(kind: Kind, id: number): Promise<Info> {
    const v = await this.get(kind === "movie" ? `/movie/${id}` : `/tv/${id}`);
    return {
      title: cleanText(kind === "movie" ? (v.title ?? v.original_title) : (v.name ?? v.original_name), 200),
      year: yearOf(kind === "movie" ? v.release_date : v.first_air_date),
      poster_path: posterPath(v.poster_path),
    };
  }
}
