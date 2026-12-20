// End-to-end over HTTP against a local fake of the TMDB API (nothing is sent
// to TMDB). Run with `npm test`.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { type App, ASKS_PER_DAY, createApp, Limiter, parseCatalogQuery, REPORTS_PER_DAY, SEARCHES_PER_MINUTE } from "../src/app.ts";
import { Store } from "../src/db.ts";
import { Reborn } from "../src/reborn.ts";
import { Tmdb } from "../src/tmdb.ts";

const PW = "test-admin-password-123";
/** Fake v3 key accepted by the fake server (not a real key). */
const KEY = "0123456789abcdef0123456789abcdef";
const calls: string[] = [];

function fakeTmdb(): Server {
  return createServer((req, res) => {
    const u = new URL(req.url!, "http://x");
    calls.push(u.pathname);
    const json = (status: number, v: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(v));
    };
    if (u.searchParams.get("api_key") !== KEY) return json(401, {});
    const q = (u.searchParams.get("query") ?? "").toLowerCase();
    switch (u.pathname) {
      case "/3/search/movie":
        return json(200, {
          results: q.includes("blade")
            ? [
                { id: 78, title: "Blade Runner", release_date: "1982-06-25", poster_path: "/abc.jpg" },
                { id: 335984, title: "Blade Runner 2049", release_date: "2017-10-04", poster_path: "https://evil.example/x.jpg" },
                { id: 0, title: "sin id" },
              ]
            : [],
        });
      case "/3/find/tt0083658":
        return json(200, u.searchParams.get("external_source") === "imdb_id" ? { movie_results: [{ id: 78 }], tv_results: [] } : {});
      case "/3/find/tt0944947":
        return json(200, { movie_results: [], tv_results: [{ id: 1399 }] });
      case "/3/find/tt0000001":
        return json(200, { movie_results: [], tv_results: [] });
      case "/3/search/tv":
        return json(200, { results: [{ id: 1399, name: "Juego de tronos", first_air_date: "2011-04-17" }] });
      case "/3/movie/78":
        return json(200, { title: "Blade Runner", release_date: "1982-06-25", poster_path: "/abc.jpg" });
      case "/3/movie/335984":
        return json(200, { title: "Blade Runner 2049", release_date: "2017-10-04" });
      case "/3/tv/1399/season/2":
        return json(200, { episodes: [{ episode_number: 1, name: "El Norte no olvida", air_date: "2012-04-01" }, { episode_number: 2, name: "Las tierras de la noche" }, { episode_number: 0 }] });
      case "/3/tv/1399":
        return json(200, {
          name: "Juego de tronos",
          original_name: "Game of Thrones",
          overview: "Nueve familias nobles luchan por el control de Poniente.",
          genres: [{ id: 1, name: "Drama" }, { id: 2, name: "Sci-Fi & Fantasy" }],
          vote_average: 8.456,
          status: "Ended",
          backdrop_path: "/bd.jpg",
          external_ids: { imdb_id: "tt0944947" },
          first_air_date: "2011-04-17",
          seasons: [
            { season_number: 0, name: "Especiales", episode_count: 3 },
            { season_number: 1, name: "Temporada 1", episode_count: 10 },
            { season_number: 2, name: "Temporada 2", episode_count: 10 },
            { season_number: -4, episode_count: 1 },
          ],
        });
      default:
        if (/^\/3\/movie\/\d+$/.test(u.pathname) && Number(u.pathname.split("/")[3]) >= 1000 && Number(u.pathname.split("/")[3]) < 2000) {
          return json(200, { title: `Película ${u.pathname.split("/")[3]}` });
        }
        return json(404, {});
    }
  });
}

const listen = (s: Server) =>
  new Promise<string>((ok) => s.listen(0, "127.0.0.1", () => ok(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));

interface Env {
  base: string;
  server: App;
  store: Store;
  dir: string;
}

/** Fake of Reborn's public Newznab API: film 78; series 1399 with a season 1 pack and S02E01-E03. */
const rebornCalls: string[] = [];
const REBORN_KEY = "rbk_test";
function fakeReborn(): Server {
  return createServer((req, res) => {
    const u = new URL(req.url!, "http://x");
    rebornCalls.push(u.search);
    if (req.headers["x-api-key"] !== REBORN_KEY) {
      res.writeHead(200, { "content-type": "application/xml" });
      res.end('<?xml version="1.0"?><error code="100" description="Incorrect user credentials"/>');
      return;
    }
    const p = (k: string) => u.searchParams.get(k);
    let items: { season?: number; episode?: number; tmdb?: string | null; name?: string; cat?: string }[] = [];
    if (p("t") === "movie" && p("tmdbid") === "78") items = [{}];
    if (p("t") === "tvsearch" && p("tmdbid") === "1399") {
      items = [{ season: 1 }, { season: 2, episode: 1 }, { season: 2, episode: 2 }, { season: 2, episode: 3 }];
      if (p("season") !== null) items = items.filter((i) => i.season === Number(p("season")));
    }
    if (p("t") === "tvsearch" && p("tmdbid") === "9999") {
      // Long multi-quality series (>2500 NZBs): season 1 sits past page 25 (offset 2550..2599).
      items = Array.from({ length: 2600 }, (_, i) =>
        i < 2550 ? { season: 20, episode: (i % 25) + 1 } : { season: 1, episode: (i - 2550) + 1 },
      );
      if (p("season") !== null) items = items.filter((i) => i.season === Number(p("season")));
    }
    if (p("t") === "search") {
      const q = (p("q") ?? "").toLowerCase();
      const all = [
        { tmdb: "78", cat: "2040", name: "Blade.Runner.1982.Final.Cut.1080p & co" },
        { tmdb: null, cat: "2040", name: "Blade.Runner.sin.tmdb.720p" },
        { tmdb: "1399", cat: "5040", name: "Juego.de.tronos.S02E02.1080p", season: 2, episode: 2 },
        { tmdb: "1399", cat: "5040", name: "Juego.de.tronos.S01.720p", season: 1 },
      ];
      items = all.filter((i) => i.name.toLowerCase().includes(q) && (!p("cat") || i.cat[0] === p("cat")![0]));
    }
    const offset = Number(p("offset") ?? 0);
    const page = items.slice(offset, offset + Number(p("limit") ?? 100));
    const attr = (n: string, v: string) => `<newznab:attr name="${n}" value="${v}"/>`;
    res.writeHead(200, { "content-type": "application/rss+xml" });
    res.end(
      `<?xml version="1.0"?><rss><channel><newznab:response offset="${offset}" total="${items.length}"/>` +
        page
          .map((i, n) => `<item><title>${(i.name ?? "x").replace(/&/g, "&amp;")}</title><guid isPermaLink="false">g${offset + n}-${i.name ?? p("tmdbid")}</guid>${attr("category", i.cat ?? "2000")}${(i.tmdb === undefined ? p("tmdbid") : i.tmdb) ? attr("tmdbid", (i.tmdb ?? p("tmdbid"))!) : ""}${i.season !== undefined ? attr("season", `S${String(i.season).padStart(2, "0")}`) : ""}${i.episode !== undefined ? attr("episode", `E${String(i.episode).padStart(2, "0")}`) : ""}</item>`)
          .join("") +
        "</channel></rss>",
    );
  });
}

async function start(withKey: boolean, tmdbBase: string, trustProxy = false, rebornBase: string | null = null, rebornKey: string | null = REBORN_KEY): Promise<Env> {
  const dir = mkdtempSync(join(tmpdir(), "reborn-requests-"));
  const store = new Store(join(dir, "t.db"));
  const tmdb = new Tmdb({ apiKey: withKey ? KEY : null, apiBase: `${tmdbBase}/3`, language: "es-ES", timeoutMs: 2000 });
  const reborn = new Reborn({ apiBase: rebornBase, apiKey: rebornKey, timeoutMs: 2000 });
  const server = createApp({ adminPassword: PW, trustProxy, publicDir: join(import.meta.dirname, "..", "public") }, store, tmdb, reborn);
  return { base: await listen(server), server, store, dir };
}

async function stop(e: Env) {
  await new Promise((ok) => e.server.close(ok));
  e.store.close();
  rmSync(e.dir, { recursive: true, force: true });
}

async function req(base: string, method: string, path: string, opts: { auth?: string; body?: unknown; from?: string } = {}) {
  const r = await fetch(base + path, {
    method,
    headers: {
      ...(opts.auth ? { authorization: `Bearer ${opts.auth}` } : {}),
      ...(opts.from ? { "x-forwarded-for": opts.from } : {}),
      ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : undefined, headers: r.headers };
}

async function adminSession(base: string) {
  const r = await req(base, "POST", "/api/admin/login", { body: { password: PW } });
  assert.equal(r.status, 200);
  return r.body.session as string;
}

async function newToken(base: string, admin: string, label: string) {
  const r = await req(base, "POST", "/api/admin/tokens", { auth: admin, body: { label } });
  assert.equal(r.status, 201);
  assert.match(r.body.token, /^rq_/);
  return r.body as { id: number; token: string };
}

let fake: Server;
let fakeBase: string;
before(async () => {
  fake = fakeTmdb();
  fakeBase = await listen(fake);
});
after(() => new Promise((ok) => fake.close(ok)));

describe("with TMDB", () => {
  let e: Env;
  before(async () => (e = await start(true, fakeBase)));
  after(() => stop(e));

  test("pages are served with a strict CSP", async () => {
    for (const p of ["/", "/admin", "/app.js", "/reports.js", "/admin.js", "/common.js", "/style.css", "/logo.png", "/favicon.png"]) {
      const r = await fetch(e.base + p);
      assert.equal(r.status, 200, p);
      assert.match(r.headers.get("content-security-policy")!, /script-src 'self'/);
    }
    assert.equal((await fetch(`${e.base}/../src/db.ts`)).status, 404);
  });

  test("deciding needs a collaborator token; tokens need the admin", async () => {
    assert.equal((await req(e.base, "GET", "/api/me", { auth: "rq_nope" })).status, 401);
    assert.equal((await req(e.base, "POST", "/api/requests/1/status", { auth: "rq_nope", body: { status: "done" } })).status, 401);
    assert.equal((await req(e.base, "POST", "/api/requests/1/status", { body: { status: "done" } })).status, 401);
    for (const p of ["/api/admin/requests", "/api/admin/tokens"]) {
      assert.equal((await req(e.base, "GET", p)).status, 401, p);
      assert.equal((await req(e.base, "GET", p, { auth: "rq_nope" })).status, 401, p);
    }
    assert.equal((await req(e.base, "POST", "/api/admin/login", { body: { password: "wrong" } })).status, 401);
    // a collaborator token is not an admin session
    const admin = await adminSession(e.base);
    const c = await newToken(e.base, admin, "Colab");
    assert.equal((await req(e.base, "GET", "/api/admin/tokens", { auth: c.token })).status, 401);
  });

  test("anyone searches, asks and votes; collaborators decide", async () => {
    assert.deepEqual((await req(e.base, "GET", "/api/info")).body, { search: true, reborn: false, reports: true, catalog: false });
    const s = await req(e.base, "GET", "/api/search?type=movie&q=Blade");
    assert.equal(s.status, 200);
    assert.equal(s.body.results.length, 2, "results without an id are dropped");
    assert.equal(s.body.results[0].poster, "https://image.tmdb.org/t/p/w342/abc.jpg");
    assert.equal(s.body.results[1].poster, null, "unsafe poster dropped");
    assert.equal(s.body.results[0].status, null);
    await req(e.base, "GET", "/api/search?type=movie&q=blade");
    assert.equal(calls.filter((c) => c === "/3/search/movie").length, 1, "second search from the cache");
    assert.equal((await req(e.base, "GET", "/api/search?type=movie&q=a")).status, 400);
    assert.equal((await req(e.base, "GET", "/api/search?type=book&q=blade")).status, 400);

    const a = await req(e.base, "POST", "/api/requests", { body: { type: "movie", tmdb_id: 78, nick: "  Ana  " } });
    assert.equal(a.status, 201);
    assert.equal(a.body.request.title, "Blade Runner");
    assert.equal(a.body.request.year, 1982);
    assert.equal(a.body.request.nick, "Ana");
    assert.equal(a.body.request.votes, 1);
    const id = a.body.request.id;
    // the same address again: no new row, no second vote, no TMDB lookup
    const lookups = calls.filter((c) => c === "/3/movie/78").length;
    const again = await req(e.base, "POST", "/api/requests", { body: { type: "movie", tmdb_id: 78 } });
    assert.equal(again.status, 200);
    assert.equal(again.body.counted, false);
    assert.equal(again.body.request.votes, 1);
    assert.equal(calls.filter((c) => c === "/3/movie/78").length, lookups);

    // invalid input
    assert.equal((await req(e.base, "POST", "/api/requests", { body: { type: "movie", tmdb_id: 4242 } })).body.code, "not_on_tmdb");
    assert.equal((await req(e.base, "POST", "/api/requests", { body: { type: "movie", tmdb_id: 78, season: 1 } })).status, 400);
    assert.equal((await req(e.base, "POST", "/api/requests", { body: { type: "series", tmdb_id: 1399, season: 501 } })).status, 400);
    const bad = await fetch(`${e.base}/api/requests`, { method: "POST", body: "x" });
    assert.equal(bad.status, 415);

    // a season and the whole series are different requests
    const s2 = await req(e.base, "POST", "/api/requests", { body: { type: "series", tmdb_id: 1399, season: 2 } });
    assert.equal(s2.status, 201);
    assert.equal(s2.body.request.season, 2);
    assert.equal(s2.body.request.title, "Juego de tronos");
    assert.equal(s2.body.request.nick, null);

    const marks = await req(e.base, "GET", "/api/search?type=movie&q=blade");
    assert.equal(marks.body.results[0].status, "pending");
    const open = await req(e.base, "GET", "/api/requests");
    assert.equal(open.body.total, 2);

    // a collaborator takes it and then marks it done, with a note; «approved»
    // (from older apps) no longer exists and means pending
    const admin = await adminSession(e.base);
    const luis = await newToken(e.base, admin, "Luis");
    assert.deepEqual((await req(e.base, "GET", "/api/me", { auth: luis.token })).body, { label: "Luis" });
    assert.equal((await req(e.base, "POST", `/api/requests/${id}/status`, { auth: luis.token, body: { status: "in_progress" } })).status, 204);
    let r = (await req(e.base, "GET", "/api/requests")).body.items.find((x: { id: number }) => x.id === id);
    assert.equal(r.status, "in_progress");
    assert.equal(r.handled_by, "Luis");
    assert.equal((await req(e.base, "POST", `/api/requests/${id}/status`, { auth: luis.token, body: { status: "approved" } })).status, 204);
    r = (await req(e.base, "GET", "/api/requests")).body.items.find((x: { id: number }) => x.id === id);
    assert.equal(r.status, "pending");
    assert.equal(r.handled_by, null);
    assert.equal((await req(e.base, "POST", `/api/requests/${id}/status`, { auth: luis.token, body: { status: "done", note: " Ya está " } })).status, 204);
    assert.equal((await req(e.base, "POST", `/api/requests/${id}/status`, { auth: luis.token, body: { status: "nope" } })).status, 400);
    assert.equal((await req(e.base, "POST", "/api/requests/9999/status", { auth: luis.token, body: { status: "done" } })).status, 404);
    const done = await req(e.base, "GET", "/api/requests?status=done");
    assert.equal(done.body.items[0].note, "Ya está");
    assert.equal(done.body.items[0].handled_by, "Luis");
    assert.equal((await req(e.base, "GET", "/api/requests")).body.total, 1);
    // done requests take no votes
    const closed = await req(e.base, "POST", "/api/requests", { body: { type: "movie", tmdb_id: 78 } });
    assert.equal(closed.body.counted, false);
    assert.equal(closed.body.request.status, "done");
    // back to pending forgets who decided
    await req(e.base, "POST", `/api/requests/${id}/status`, { auth: luis.token, body: { status: "pending" } });
    r = (await req(e.base, "GET", "/api/requests")).body.items.find((x: { id: number }) => x.id === id);
    assert.equal(r.handled_by, null);

    // the admin sees everything, counts decisions per token, and deletes
    const list = await req(e.base, "GET", "/api/admin/requests?status=all", { auth: admin });
    assert.equal(list.body.total, 2);
    assert.equal((await req(e.base, "DELETE", `/api/admin/requests/${s2.body.request.id}`, { auth: admin })).status, 204);
    assert.equal((await req(e.base, "DELETE", `/api/admin/requests/${s2.body.request.id}`, { auth: admin })).status, 404);
    await req(e.base, "POST", `/api/requests/${id}/status`, { auth: luis.token, body: { status: "rejected", note: "No" } });
    const tokens = await req(e.base, "GET", "/api/admin/tokens", { auth: admin });
    assert.ok(!JSON.stringify(tokens.body).includes(luis.token), "tokens are never returned");
    assert.equal(tokens.body.tokens.find((t: { id: number }) => t.id === luis.id).handled, 1);
    assert.equal((await req(e.base, "GET", "/api/requests?status=rejected")).body.items[0].note, "No");

    // revoked tokens stop working
    assert.equal((await req(e.base, "POST", `/api/admin/tokens/${luis.id}/revoke`, { auth: admin })).status, 204);
    assert.equal((await req(e.base, "GET", "/api/me", { auth: luis.token })).status, 401);
    assert.equal((await req(e.base, "POST", `/api/requests/${id}/status`, { auth: luis.token, body: { status: "done" } })).status, 401);
    // logout ends the admin session
    assert.equal((await req(e.base, "POST", "/api/admin/logout", { auth: admin })).status, 204);
    assert.equal((await req(e.base, "GET", "/api/admin/tokens", { auth: admin })).status, 401);
  });
});

describe("seasons and episodes", () => {
  let e: Env;
  before(async () => (e = await start(true, fakeBase, true)));
  after(() => stop(e));

  test("a series lists its seasons; a season and an episode are requests of their own", async () => {
    const s = await req(e.base, "GET", "/api/tv/1399/seasons");
    assert.equal(s.status, 200);
    assert.deepEqual(
      s.body.seasons.map((x: { season: number; episodes: number }) => [x.season, x.episodes]),
      [
        [1, 10],
        [2, 10],
        [0, 3],
      ],
      "bad seasons dropped, specials last",
    );
    const before = calls.filter((c) => c === "/3/tv/1399").length;
    await req(e.base, "GET", "/api/tv/1399/seasons");
    assert.equal(calls.filter((c) => c === "/3/tv/1399").length, before, "seasons from the cache");
    assert.equal((await req(e.base, "GET", "/api/tv/4242/seasons")).body.code, "not_on_tmdb");

    // an episode needs a season, and films have neither
    const bad = [
      { type: "series", tmdb_id: 1399, episode: 3 },
      { type: "series", tmdb_id: 1399, season: 1, episode: 0 },
      { type: "series", tmdb_id: 1399, season: 1, episode: 5001 },
      { type: "movie", tmdb_id: 78, season: 1, episode: 1 },
    ];
    for (const [i, body] of bad.entries()) {
      assert.equal((await req(e.base, "POST", "/api/requests", { body, from: `10.1.0.${i}` })).status, 400, JSON.stringify(body));
    }

    const whole = await req(e.base, "POST", "/api/requests", { body: { type: "series", tmdb_id: 1399 }, from: "10.2.0.1" });
    const season = await req(e.base, "POST", "/api/requests", { body: { type: "series", tmdb_id: 1399, season: 1 }, from: "10.2.0.1" });
    const ep = await req(e.base, "POST", "/api/requests", { body: { type: "series", tmdb_id: 1399, season: 1, episode: 5 }, from: "10.2.0.1" });
    const ep6 = await req(e.base, "POST", "/api/requests", { body: { type: "series", tmdb_id: 1399, season: 1, episode: 6 }, from: "10.2.0.1" });
    for (const r of [whole, season, ep, ep6]) assert.equal(r.status, 201);
    assert.equal(new Set([whole, season, ep, ep6].map((r) => r.body.request.id)).size, 4);
    assert.equal(ep.body.request.season, 1);
    assert.equal(ep.body.request.episode, 5);
    assert.equal(ep.body.request.title, "Juego de tronos");
    assert.equal(season.body.request.episode, null);
    assert.equal(whole.body.request.season, null);

    // someone else votes the episode: one more vote on that row only
    const vote = await req(e.base, "POST", "/api/requests", { body: { type: "series", tmdb_id: 1399, season: 1, episode: 5 }, from: "10.2.0.2" });
    assert.equal(vote.status, 200);
    assert.equal(vote.body.counted, true);
    assert.equal(vote.body.request.id, ep.body.request.id);
    assert.equal(vote.body.request.votes, 2);
    const open = await req(e.base, "GET", "/api/requests");
    assert.equal(open.body.total, 4);
    assert.equal(open.body.items[0].episode, 5, "most voted first");
  });
});

describe("titles already in Reborn", () => {
  let e: Env;
  let rb: Server;
  let rbBase: string;
  before(async () => {
    rb = fakeReborn();
    rbBase = await listen(rb);
    e = await start(true, fakeBase, true, rbBase);
  });
  after(async () => {
    await stop(e);
    await new Promise((ok) => rb.close(ok));
  });
  const ask = (body: object, from: string) => req(e.base, "POST", "/api/requests", { body, from });

  test("show as available and cannot be asked for", async () => {
    assert.deepEqual((await req(e.base, "GET", "/api/info")).body, { search: true, reborn: true, reports: true, catalog: true });
    assert.deepEqual((await req(e.base, "GET", "/api/reborn?type=movie&ids=78,335984")).body, { have: { 78: true, 335984: false } });
    assert.deepEqual((await req(e.base, "GET", "/api/reborn?type=series&ids=1399")).body, { have: { 1399: true } });
    assert.equal((await req(e.base, "GET", "/api/reborn?type=movie&ids=")).status, 400);

    const film = await ask({ type: "movie", tmdb_id: 78 }, "10.3.0.1");
    assert.equal(film.status, 409);
    assert.equal(film.body.code, "in_reborn");
    assert.equal((await ask({ type: "movie", tmdb_id: 335984 }, "10.3.0.1")).status, 201);

    const s = await req(e.base, "GET", "/api/tv/1399/seasons");
    assert.equal(s.body.complete, false);
    const byNumber = new Map(s.body.seasons.map((x: { season: number }) => [x.season, x]));
    assert.deepEqual(byNumber.get(1), { season: 1, name: "Temporada 1", episodes: 10, complete: true, have: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] });
    assert.deepEqual(byNumber.get(2), { season: 2, name: "Temporada 2", episodes: 10, complete: false, have: [1, 2, 3] });

    assert.equal((await ask({ type: "series", tmdb_id: 1399, season: 1 }, "10.3.0.2")).body.code, "in_reborn");
    assert.equal((await ask({ type: "series", tmdb_id: 1399, season: 1, episode: 4 }, "10.3.0.2")).body.code, "in_reborn", "inside a season pack");
    assert.equal((await ask({ type: "series", tmdb_id: 1399, season: 2, episode: 2 }, "10.3.0.2")).body.code, "in_reborn");
    assert.equal((await ask({ type: "series", tmdb_id: 1399, season: 2, episode: 5 }, "10.3.0.2")).status, 201);
    assert.equal((await ask({ type: "series", tmdb_id: 1399, season: 2 }, "10.3.0.2")).status, 201);
    assert.equal((await ask({ type: "series", tmdb_id: 1399 }, "10.3.0.2")).status, 201);
    // answers are cached: one full series read
    assert.equal(rebornCalls.filter((c) => c.includes("t=tvsearch") && c.includes("limit=100")).length, 1);
  });

  test("with a wrong key Reborn refuses, and asking still works", async () => {
    const bad = await start(true, fakeBase, false, rbBase, "rbk_wrong");
    try {
      assert.deepEqual((await req(bad.base, "GET", "/api/reborn?type=movie&ids=78")).body, { have: {} });
      assert.equal((await req(bad.base, "POST", "/api/requests", { body: { type: "movie", tmdb_id: 78 } })).status, 201);
    } finally {
      await stop(bad);
    }
  });

  test("calls are paced: a short burst, then a wait, then giving up", async () => {
    const r = new Reborn({ apiBase: rbBase, apiKey: REBORN_KEY, timeoutMs: 2000, perMinute: 600, burst: 2, maxWaitMs: 150 });
    const t0 = Date.now();
    assert.equal(await r.movie(78), true);
    assert.equal(await r.movie(1), false);
    assert.ok(Date.now() - t0 < 100, "the burst does not wait");
    // the third call waits for a token (100 ms at 10 per second)
    assert.equal(await r.movie(2), false);
    assert.ok(Date.now() - t0 >= 90, "the third call waited");
    // a long queue gives up instead of waiting past maxWaitMs
    const results = await Promise.allSettled([3, 4, 5, 6].map((id) => r.movie(id)));
    assert.ok(results.some((x) => x.status === "rejected"));
  });

  test("when Reborn cannot be reached, asking still works", async () => {
    const down = await start(true, fakeBase, false, "http://127.0.0.1:9");
    try {
      assert.equal((await req(down.base, "POST", "/api/requests", { body: { type: "movie", tmdb_id: 78 } })).status, 201);
      assert.deepEqual((await req(down.base, "GET", "/api/reborn?type=movie&ids=78")).body, { have: {} });
    } finally {
      await stop(down);
    }
  });

  test("singleflight deduplicates concurrent checks, targeted seasons work, and >1000-NZB series are not truncated", async () => {
    const r = new Reborn({ apiBase: rbBase, apiKey: REBORN_KEY, timeoutMs: 2000, perMinute: 6000, burst: 50 });
    const before = rebornCalls.length;
    const same = await Promise.all([r.movie(78), r.movie(78), r.movie(78)]);
    assert.deepEqual(same, [true, true, true]);
    assert.equal(rebornCalls.length - before, 1, "concurrent identical checks share one call");

    // Targeted season query sends `season=` instead of downloading the entire series
    const beforeSeason = rebornCalls.length;
    const s2 = await r.season(1399, 2);
    assert.ok(s2 instanceof Set && s2.has(1) && s2.has(3) && !s2.has(4));
    assert.equal(rebornCalls.length - beforeSeason, 1);
    assert.ok(rebornCalls.at(-1)!.includes("season=2"), "season filter sent to Reborn");
    r.forget("series", 1399);
    await r.season(1399, 2);
    assert.equal(rebornCalls.length - beforeSeason, 2, "forget() clears per-season cache too");

    // Long multi-quality series (26 pages / 2600 NZBs): completes past page 25 even when
    // single lookups hit maxWaitMs under a concurrent burst.
    const paced = new Reborn({
      apiBase: rbBase,
      apiKey: REBORN_KEY,
      timeoutMs: 2000,
      perMinute: 3000,
      burst: 2,
      maxWaitMs: 60,
      seriesMaxWaitMs: 1000,
    });
    const [longRes, ...burstRes] = await Promise.allSettled([
      paced.series(9999),
      ...Array.from({ length: 12 }, (_, i) => paced.movie(500 + i)),
    ]);
    assert.equal(longRes.status, "fulfilled", "26-page series survives concurrent burst");
    assert.ok(burstRes.some((x) => x.status === "rejected"), "single calls still fail fast on overflow");
    const s1 = longRes.value.get(1);
    assert.ok(s1 instanceof Set && s1.has(1) && s1.has(50), "26-page series past page 25 is not truncated");
  });

  test("voting an already-open request that Reborn now has closes it automatically", async () => {
    const id = e.store.submit(
      { kind: "movie", tmdbId: 78, season: null, episode: null },
      null,
      { title: "Blade Runner", year: 1982, poster_path: null },
      true,
    ).request.id;
    assert.equal(e.store.getRequest(id)!.status, "pending");
    const r = await ask({ type: "movie", tmdb_id: 78 }, "10.3.0.99");
    assert.equal(r.status, 409);
    assert.equal(r.body.code, "in_reborn");
    assert.equal(e.store.getRequest(id)!.status, "done");
  });
});

test("Limiter stays bounded and does not insert entries on blocked() checks", () => {
  const lim = new Limiter(60_000, 3, 10);
  for (let i = 0; i < 50; i++) assert.equal(lim.blocked(`read-${i}`), false);
  assert.equal(lim.map.size, 0, "blocked() never allocates map entries");
  for (let i = 0; i < 30; i++) assert.equal(lim.hit(`write-${i}`), true);
  assert.equal(lim.map.size, 10, "map size stays strictly bounded at maxKeys");
});

describe("limits per address", () => {
  let e: Env;
  before(async () => (e = await start(true, fakeBase)));
  after(() => stop(e));

  test("searches and asks are limited", async () => {
    for (let i = 0; i < SEARCHES_PER_MINUTE; i++) {
      assert.equal((await req(e.base, "GET", `/api/search?type=movie&q=nada${i}`)).status, 200);
    }
    const s = await req(e.base, "GET", "/api/search?type=movie&q=otra");
    assert.equal(s.status, 429);
    assert.equal(s.body.code, "rate_limited");
    for (let i = 0; i < ASKS_PER_DAY; i++) {
      assert.equal((await req(e.base, "POST", "/api/requests", { body: { type: "movie", tmdb_id: 1000 + i } })).status, 201);
    }
    assert.equal((await req(e.base, "POST", "/api/requests", { body: { type: "movie", tmdb_id: 1500 } })).status, 429);
  });
});

describe("votes", () => {
  let e: Env;
  before(async () => (e = await start(true, fakeBase, true)));
  after(() => stop(e));

  test("one vote per address and title; most voted first", async () => {
    const ask = (from: string, tmdb_id: number) => req(e.base, "POST", "/api/requests", { from, body: { type: "movie", tmdb_id } });
    assert.equal((await ask("10.0.0.1", 78)).body.request.votes, 1);
    assert.equal((await ask("10.0.0.2", 335984)).body.request.votes, 1);
    for (const ip of ["10.0.0.2", "10.0.0.3", "10.0.0.3"]) await ask(ip, 78);
    const list = (await req(e.base, "GET", "/api/requests")).body.items;
    assert.deepEqual(
      list.map((x: { tmdb_id: number; votes: number }) => [x.tmdb_id, x.votes]),
      [
        [78, 3],
        [335984, 1],
      ],
    );
    // the proxy's own address (rightmost) is what counts, not a spoofed left entry
    const spoof = await req(e.base, "POST", "/api/requests", { from: "1.2.3.4, 10.0.0.3", body: { type: "movie", tmdb_id: 78 } });
    assert.equal(spoof.body.counted, false);
  });
});

describe("without TMDB", () => {
  let e: Env;
  before(async () => (e = await start(false, fakeBase)));
  after(() => stop(e));

  test("requests go by id and search is off", async () => {
    const n = calls.length;
    assert.equal((await req(e.base, "GET", "/api/info")).body.search, false);
    assert.equal((await req(e.base, "GET", "/api/search?type=movie&q=blade")).body.code, "no_search");
    const r = await req(e.base, "POST", "/api/requests", { body: { type: "series", tmdb_id: 1399 } });
    assert.equal(r.status, 201);
    assert.equal(r.body.request.title, null);
    assert.equal(calls.length, n, "no TMDB calls");
  });

  test("failed logins and tokens are throttled per address", async () => {
    let last = 0;
    for (let i = 0; i < 12; i++) last = (await req(e.base, "POST", "/api/admin/login", { body: { password: "nope" } })).status;
    assert.equal(last, 429);
    assert.equal((await req(e.base, "POST", "/api/admin/login", { body: { password: PW } })).status, 429);
    assert.equal((await req(e.base, "GET", "/api/me", { auth: "rq_x" })).status, 429);
  });
});

describe("imported missing titles and «En curso»", () => {
  let e: Env;
  before(async () => (e = await start(false, fakeBase, true)));
  after(() => stop(e));

  test("an import adds pending requests without votes that do not block the public", async () => {
    const items: Parameters<Store["importMissing"]>[1] = Array.from({ length: 2100 }, (_, i) => ({
      target: { kind: "movie", tmdbId: 5000 + i, season: null, episode: null },
      info: { title: `Película ${i}`, year: 2001, poster_path: null },
      note: "Enlaces caídos",
    }));
    items.push({ target: { kind: "series", tmdbId: 77, season: 2, episode: null }, info: { title: "Serie", year: 2010, poster_path: null }, note: "Faltan E03, E05–E07" });
    assert.equal(e.store.importMissing("Moria", items), 2101);
    // again: nothing new
    assert.equal(e.store.importMissing("Moria", items.slice(0, 5)), 0);
    // over MAX_PENDING imported, the public can still ask, and it goes first (it has a vote)
    const asked = await req(e.base, "POST", "/api/requests", { body: { type: "movie", tmdb_id: 42 }, from: "10.0.0.1" });
    assert.equal(asked.status, 201);
    assert.equal(asked.body.request.source, null);
    const page1 = await req(e.base, "GET", "/api/requests");
    assert.equal(page1.body.total, 2102);
    assert.equal(page1.body.items.length, 200);
    assert.equal(page1.body.items[0].tmdb_id, 42);
    assert.equal(page1.body.items[1].source, "Moria");
    assert.equal(page1.body.items[1].votes, 0);
    const last = await req(e.base, "GET", "/api/requests?offset=2100");
    assert.equal(last.body.items.length, 2);
    const series = await req(e.base, "GET", "/api/requests?type=series");
    assert.equal(series.body.total, 1);
    assert.equal(series.body.items[0].season, 2);
    assert.equal(series.body.items[0].note, "Faltan E03, E05–E07");
    // voting an imported one counts
    const v = await req(e.base, "POST", "/api/requests", { body: { type: "series", tmdb_id: 77, season: 2 }, from: "10.0.0.1" });
    assert.equal(v.body.counted, true);
    assert.equal(v.body.request.votes, 1);
  });

  test("a collaborator marks one «En curso»; it stays open and shows who", async () => {
    const admin = await adminSession(e.base);
    const ana = await newToken(e.base, admin, "Ana");
    const id = (await req(e.base, "GET", "/api/requests?type=series")).body.items[0].id;
    assert.equal((await req(e.base, "POST", `/api/requests/${id}/status`, { auth: ana.token, body: { status: "in_progress" } })).status, 204);
    const r = (await req(e.base, "GET", "/api/requests?type=series")).body.items[0];
    assert.equal(r.status, "in_progress");
    assert.equal(r.handled_by, "Ana");
    // still takes votes
    const v = await req(e.base, "POST", "/api/requests", { body: { type: "series", tmdb_id: 77, season: 2 }, from: "10.0.0.9" });
    assert.equal(v.body.counted, true);
    const inProgress = await req(e.base, "GET", "/api/admin/requests?status=in_progress", { auth: admin });
    assert.equal(inProgress.body.total, 1);
  });
});

describe("titles with their seasons and episodes", () => {
  let e: Env;
  before(async () => (e = await start(true, fakeBase, true)));
  after(() => stop(e));
  const ep = (season: number, episode: number, note = "Enlace de Moria caído") => ({
    target: { kind: "series" as const, tmdbId: 1399, season, episode },
    info: { title: "Juego de tronos", year: 2011, poster_path: "/got.jpg" },
    note,
  });
  const film = (id: number) => ({ target: { kind: "movie" as const, tmdbId: id, season: null, episode: null }, info: { title: `Película ${id}`, year: 2001, poster_path: null }, note: "Enlace de Moria caído" });

  test("imported seasons become episodes; what Reborn now has closes; asked ones are left alone", async () => {
    // the old way: a season with its gaps as text, a whole series, a film
    e.store.importMissing("Moria", [
      { target: { kind: "series", tmdbId: 1399, season: 2, episode: null }, info: { title: "Juego de tronos", year: 2011, poster_path: null }, note: "Faltan E01–E03" },
      { target: { kind: "series", tmdbId: 1400, season: null, episode: null }, info: { title: "Otra", year: 2000, poster_path: null }, note: null },
      film(5001),
      film(5002),
    ]);
    const asked = await req(e.base, "POST", "/api/requests", { body: { type: "series", tmdb_id: 1399, season: 2, episode: 3 }, from: "10.7.0.1" });
    assert.equal(asked.status, 201);
    const admin = await adminSession(e.base);
    const ana = await newToken(e.base, admin, "Ana");
    const season = e.store.findRequest({ kind: "series", tmdbId: 1399, season: 2, episode: null })!;
    e.store.setStatus(season.id, "in_progress", undefined, { label: "Ana", token: ana.id });

    const items = [ep(2, 1), ep(2, 2), ep(2, 3), ep(1, 5), film(5001)];
    assert.deepEqual(e.store.syncMissing("Moria", items, true), { added: 1, kept: 1, expanded: 2, closed: 2, checkId: 0 });
    assert.equal(e.store.findRequest({ kind: "series", tmdbId: 1399, season: 2, episode: null })?.status, "in_progress", "a dry run changes nothing");
    assert.deepEqual(e.store.syncMissing("Moria", items), { added: 1, kept: 1, expanded: 2, closed: 2, checkId: 0 });
    assert.equal(e.store.findRequest({ kind: "series", tmdbId: 1399, season: 2, episode: null }), null, "the season became its episodes");
    const e1 = e.store.findRequest({ kind: "series", tmdbId: 1399, season: 2, episode: 1 })!;
    assert.equal(e1.status, "in_progress", "the episodes keep who had the season");
    assert.equal(e1.handled_by, "Ana");
    assert.equal(e1.note, "Enlace de Moria caído");
    const e3 = e.store.findRequest({ kind: "series", tmdbId: 1399, season: 2, episode: 3 })!;
    assert.equal(e3.source, null, "the one asked on the site stays as it was");
    assert.equal(e3.votes, 1);
    assert.equal(e.store.findRequest({ kind: "series", tmdbId: 1399, season: 1, episode: 5 })?.status, "pending");
    assert.equal(e.store.findRequest({ kind: "series", tmdbId: 1400, season: null, episode: null })?.status, "done");
    assert.equal(e.store.findRequest({ kind: "movie", tmdbId: 5002, season: null, episode: null })?.status, "done");
    assert.throws(() => e.store.syncMissing("Moria", [{ ...ep(1, 1), target: { kind: "series", tmdbId: 1, season: 1, episode: null } }]), /by episode/);
    // again: nothing changes
    assert.deepEqual(e.store.syncMissing("Moria", items), { added: 0, kept: 4, expanded: 0, closed: 0, checkId: 0 });
  });

  test("the list goes by title, and a title shows TMDB's sheet and its episodes", async () => {
    const list = await req(e.base, "GET", "/api/titles");
    assert.equal(list.status, 200);
    assert.equal(list.body.total, 2);
    const got = list.body.items[0];
    assert.equal(got.type, "series", "the voted one first");
    assert.equal(got.tmdb_id, 1399);
    assert.equal(got.votes, 1);
    assert.deepEqual(got.requests.map((r: { season: number; episode: number }) => `${r.season}x${r.episode}`), ["1x5", "2x1", "2x2", "2x3"]);
    assert.equal(list.body.items[1].type, "movie");
    assert.equal((await req(e.base, "GET", "/api/titles?status=in_progress")).body.items[0].requests.length, 2);
    assert.equal((await req(e.base, "GET", "/api/titles?type=movie")).body.total, 1);
    assert.equal((await req(e.base, "GET", "/api/titles?q=tronos")).body.total, 1);
    assert.equal((await req(e.base, "GET", "/api/titles?status=done")).body.total, 2);

    const one = await req(e.base, "GET", "/api/titles/series/1399");
    assert.equal(one.status, 200);
    assert.equal(one.body.requests.length, 4);
    assert.equal(one.body.info.original_title, "Game of Thrones");
    assert.deepEqual(one.body.info.genres, ["Drama", "Sci-Fi & Fantasy"]);
    assert.equal(one.body.info.rating, 8.5);
    assert.equal(one.body.info.imdb_id, "tt0944947");
    assert.equal(one.body.info.backdrop, "https://image.tmdb.org/t/p/w780/bd.jpg");
    assert.equal(one.body.info.seasons.length, 3);
    // the sheet is kept: the second time TMDB is not asked
    const before = calls.filter((c) => c === "/3/tv/1399").length;
    await req(e.base, "GET", "/api/titles/series/1399");
    assert.equal(calls.filter((c) => c === "/3/tv/1399").length, before);
    const eps = await req(e.base, "GET", "/api/tv/1399/season/2");
    assert.deepEqual(eps.body.episodes, [
      { episode: 1, name: "El Norte no olvida", air_date: "2012-04-01" },
      { episode: 2, name: "Las tierras de la noche", air_date: null },
    ]);
    // a title not on TMDB still shows its requests
    const other = await req(e.base, "GET", "/api/titles/series/1400");
    assert.equal(other.body.info, null);
    assert.equal(other.body.requests.length, 1);
  });

  test("several episodes change at once; someone else's are skipped", async () => {
    const admin = await adminSession(e.base);
    const luis = await newToken(e.base, admin, "Luis");
    const reqs = (await req(e.base, "GET", "/api/titles/series/1399")).body.requests as { id: number; season: number; episode: number; status: string }[];
    const ids = reqs.map((r) => r.id);
    assert.equal((await req(e.base, "POST", "/api/requests/status", { body: { ids, status: "in_progress" } })).status, 401);
    assert.equal((await req(e.base, "POST", "/api/requests/status", { auth: luis.token, body: { ids: [], status: "in_progress" } })).status, 400);
    const r = await req(e.base, "POST", "/api/requests/status", { auth: luis.token, body: { ids, status: "in_progress" } });
    assert.equal(r.status, 200);
    const anas = reqs.filter((x) => x.status === "in_progress").map((x) => x.id);
    assert.deepEqual(r.body.skipped.sort(), anas.sort(), "Ana's stay with Ana");
    assert.equal(r.body.changed.length, 2);
    const after = (await req(e.base, "GET", "/api/titles/series/1399", { auth: luis.token })).body.requests as { mine: boolean; handled_by: string }[];
    assert.deepEqual(after.map((x) => x.handled_by).sort(), ["Ana", "Ana", "Luis", "Luis"]);
    assert.equal(after.filter((x) => x.mine).length, 2);
  });

  test("a few episodes of a series asked for whole can be taken; the whole stays open", async () => {
    const admin = await adminSession(e.base);
    const eva = await newToken(e.base, admin, "Eva");
    e.store.importMissing("Moria", [{ target: { kind: "series", tmdbId: 1500, season: null, episode: null }, info: { title: "Entera", year: 2010, poster_path: "/e.jpg" }, note: null }]);
    const whole = e.store.findRequest({ kind: "series", tmdbId: 1500, season: null, episode: null })!;
    const set = (body: object) => req(e.base, "POST", "/api/requests/status", { auth: eva.token, body });
    const r = await set({ ids: [], status: "in_progress", tmdb_id: 1500, episodes: [{ season: 1, episode: 2 }, { season: 2, episode: 7 }] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.changed.length, 2);
    const e12 = e.store.findRequest({ kind: "series", tmdbId: 1500, season: 1, episode: 2 })!;
    assert.equal(e12.status, "in_progress");
    assert.equal(e12.handled_by, "Eva");
    assert.equal(e12.title, "Entera", "the episode takes the title of the whole request");
    assert.equal(e12.source, "Moria");
    assert.equal(e12.votes, 0);
    assert.equal(e.store.getRequest(whole.id)!.status, "pending", "the whole series stays open");
    // again: the same requests, not new ones
    assert.deepEqual((await set({ ids: [], status: "done", tmdb_id: 1500, episodes: [{ season: 1, episode: 2 }] })).body.changed, [e12.id]);
    // nothing covers a series nobody asked for, and bad episodes are refused
    assert.equal((await set({ ids: [], status: "in_progress", tmdb_id: 1501, episodes: [{ season: 1, episode: 1 }] })).status, 400);
    assert.equal((await set({ ids: [], status: "in_progress", tmdb_id: 1500, episodes: [{ season: 1, episode: 0 }] })).status, 400);
    assert.equal((await set({ ids: [], status: "in_progress", tmdb_id: 1500, episodes: "1x1" })).status, 400);
    // a whole season covers its own episodes only
    e.store.importMissing("Moria", [{ target: { kind: "series", tmdbId: 1502, season: 3, episode: null }, info: { title: "Temporada", year: 2010, poster_path: null }, note: null }]);
    const s = await set({ ids: [], status: "in_progress", tmdb_id: 1502, episodes: [{ season: 3, episode: 1 }, { season: 4, episode: 1 }] });
    assert.equal(s.body.changed.length, 1);
    assert.equal(e.store.findRequest({ kind: "series", tmdbId: 1502, season: 4, episode: 1 }), null);
  });

  test("what Reborn has under another id goes to «Revisar id», not to the open list", async () => {
    const other = "El enlace de Moria es el mismo fichero que Reborn tiene como serie TMDB 42444 T7E1: revisar";
    const items = [
      { ...ep(1, 1, other), target: { kind: "series" as const, tmdbId: 61389, season: 1, episode: 1 } },
      { ...ep(1, 2), target: { kind: "series" as const, tmdbId: 61389, season: 1, episode: 2 } },
      { ...film(5101), otherId: true },
    ];
    assert.deepEqual(e.store.syncMissing("Check", items), { added: 3, kept: 0, expanded: 0, closed: 0, checkId: 2 });
    const e1 = e.store.findRequest({ kind: "series", tmdbId: 61389, season: 1, episode: 1 })!;
    assert.equal(e1.status, "check_id");
    assert.equal(e.store.findRequest({ kind: "series", tmdbId: 61389, season: 1, episode: 2 })!.status, "pending");
    assert.equal(e.store.findRequest({ kind: "movie", tmdbId: 5101, season: null, episode: null })!.status, "check_id", "the catalog may say so itself");

    // «Abiertas» leaves them out; «Revisar id» lists them
    const open = await req(e.base, "GET", "/api/titles?type=series&q=Juego");
    const g = open.body.items.find((x: { tmdb_id: number }) => x.tmdb_id === 61389);
    assert.deepEqual(g.requests.map((r: { status: string }) => r.status), ["pending"]);
    const check = await req(e.base, "GET", "/api/titles?status=check_id");
    assert.deepEqual(check.body.items.map((x: { tmdb_id: number }) => x.tmdb_id).sort(), [5101, 61389]);
    // no votes: it is not open
    const voted = await req(e.base, "POST", "/api/requests", { body: { type: "series", tmdb_id: 61389, season: 1, episode: 1 }, from: "10.7.0.9" });
    assert.equal(voted.body.request.status, "check_id");
    assert.equal(voted.body.counted, false);

    // the catalog changes its mind: really missing again, or another id after all
    const again = [{ ...items[0]!, note: "Enlace de Moria caído" }, { ...items[1]!, note: other }, items[2]!];
    assert.deepEqual(e.store.syncMissing("Check", again), { added: 0, kept: 3, expanded: 0, closed: 0, checkId: 1 });
    assert.equal(e.store.getRequest(e1.id)!.status, "pending");
    assert.equal(e.store.findRequest({ kind: "series", tmdbId: 61389, season: 1, episode: 2 })!.status, "check_id");
    // no longer in the catalog's list: Reborn has it, closed like an open one
    assert.deepEqual(e.store.syncMissing("Check", again.slice(0, 2)), { added: 0, kept: 2, expanded: 0, closed: 1, checkId: 0 });
    assert.equal(e.store.findRequest({ kind: "movie", tmdbId: 5101, season: null, episode: null })!.status, "done");
  });
});

describe("uploaders with their Reborn worker token", () => {
  let e: Env;
  let rb: Server;
  before(async () => {
    rb = fakeReborn();
    e = await start(true, fakeBase, true, await listen(rb));
  });
  after(async () => {
    await stop(e);
    await new Promise((ok) => rb.close(ok));
  });
  const sha = (t: string) => createHash("sha256").update(t).digest("hex");
  const ANA = "wkr_" + "a".repeat(43); // the coordinator's format
  const LUIS = "wkr_" + "b".repeat(43);
  const NONICK = "wkr_" + "c".repeat(43);
  const ask = async (body: object, from: string) => {
    const r = await req(e.base, "POST", "/api/requests", { body, from });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.request.id as number;
  };
  const status = (id: number) => e.store.getRequest(id)!;

  test("sign in, take, let go, report uploads; the sweep closes what Reborn has", async () => {
    const workers = [
      { id: "w-ana", nick: "ana", token_hash: sha(ANA) },
      { id: "w-luis", nick: "luis", token_hash: sha(LUIS) },
      { id: "w-none", nick: null as unknown as string, token_hash: sha(NONICK) },
    ];
    assert.equal(e.store.replaceWorkers(workers), 2, "workers without a nick are left out");
    assert.throws(() => e.store.replaceWorkers([{ id: "x", nick: "x", token_hash: "nothex" }]));
    assert.deepEqual((await req(e.base, "GET", "/api/me", { auth: ANA })).body, { label: "ana", uploader: true });
    assert.equal((await req(e.base, "GET", "/api/me", { auth: NONICK })).status, 401);
    assert.equal((await req(e.base, "GET", "/api/me", { auth: "wkr_" + "d".repeat(43) })).status, 401);

    const film = await ask({ type: "movie", tmdb_id: 335984 }, "10.5.0.1");
    const ep5 = await ask({ type: "series", tmdb_id: 1399, season: 2, episode: 5 }, "10.5.0.2");
    const s2 = await ask({ type: "series", tmdb_id: 1399, season: 2 }, "10.5.0.3");
    const whole = await ask({ type: "series", tmdb_id: 1399 }, "10.5.0.4");

    // Ana takes the film; Luis cannot change it, nor reject anything
    const set = (auth: string, id: number, st: string) => req(e.base, "POST", `/api/requests/${id}/status`, { auth, body: { status: st } });
    assert.equal((await set(ANA, film, "in_progress")).status, 204);
    assert.equal(status(film).handled_by, "ana");
    const other = await set(LUIS, film, "done");
    assert.equal(other.status, 409);
    assert.equal(other.body.code, "taken");
    assert.equal((await set(LUIS, ep5, "rejected")).status, 403);
    // a collaborator token cannot take it from her either; the admin can
    const admin = await adminSession(e.base);
    const col = await newToken(e.base, admin, "Col");
    assert.equal((await set(col.token, film, "approved")).status, 409);

    // signed in, the list says which are mine; anonymous lists do not
    const mine = await req(e.base, "GET", "/api/requests?type=movie", { auth: ANA });
    assert.equal(mine.body.items.find((x: { id: number }) => x.id === film).mine, true);
    assert.equal((await req(e.base, "GET", "/api/requests?type=movie", { auth: LUIS })).body.items[0].mine, false);
    assert.equal("mine" in (await req(e.base, "GET", "/api/requests?type=movie")).body.items[0], false);
    // filters: by TMDB id and by title
    const by = await req(e.base, "GET", "/api/requests?tmdb=1399,42");
    assert.deepEqual(by.body.items.map((x: { id: number }) => x.id).sort(), [ep5, s2, whole].sort());
    assert.equal((await req(e.base, "GET", "/api/requests?tmdb=abc")).status, 400);
    assert.equal((await req(e.base, "GET", "/api/requests?q=2049")).body.items[0].id, film);

    // Ana lets it go (as apps before 0.1.45 do, with «approved»): back to pending, nobody's
    assert.equal((await set(ANA, film, "approved")).status, 204);
    assert.equal(status(film).status, "pending");
    assert.equal(status(film).handled_by, null);
    // taking and letting go with «pending» does the same
    assert.equal((await set(ANA, film, "in_progress")).status, 204);
    assert.equal((await set(ANA, film, "pending")).status, 204);
    assert.equal(status(film).status, "pending");
    // Luis uploads the film: closed as his
    const up = (auth: string, body: object) => req(e.base, "POST", "/api/uploads", { auth, body });
    assert.deepEqual((await up(LUIS, { type: "movie", tmdb_id: 335984 })).body, { closed: [film], taken: [] });
    assert.equal(status(film).status, "done");
    assert.equal(status(film).handled_by, "luis");

    // Ana uploads S02E05: the episode closes; the season and the series are not
    // complete in Reborn, so they become hers
    const r = await up(ANA, { type: "series", tmdb_id: 1399, season: 2, episodes: [5] });
    assert.deepEqual(r.body.closed, [ep5]);
    assert.deepEqual([...r.body.taken].sort(), [s2, whole].sort());
    assert.equal(status(s2).status, "in_progress");
    assert.equal(status(s2).handled_by, "ana");
    // Luis uploading another episode does not take them from her
    assert.deepEqual((await up(LUIS, { type: "series", tmdb_id: 1399, season: 2, episodes: [6] })).body, { closed: [], taken: [] });
    assert.equal(status(s2).handled_by, "ana");

    assert.equal((await up(ANA, { type: "series", tmdb_id: 1399 })).status, 400, "a series upload needs its season");
    assert.equal((await up(ANA, { type: "movie", tmdb_id: 1, episodes: [1] })).status, 400);
    assert.equal((await req(e.base, "POST", "/api/uploads", { body: { type: "movie", tmdb_id: 1 } })).status, 401);

    // the sweep closes an «En curso» request Reborn has (inside the S1 pack), not the others
    const inPack = e.store.submit({ kind: "series", tmdbId: 1399, season: 1, episode: 4 }, null, { title: null, year: null, poster_path: null }, true).request.id;
    e.store.setStatus(inPack, "in_progress", undefined, { label: "ana", token: null, worker: "w-ana" });
    assert.equal(await e.server.sweep(), 1);
    assert.equal(status(inPack).status, "done");
    assert.equal(status(inPack).handled_by, "ana", "whoever had it keeps it");
    assert.equal(status(s2).status, "in_progress");

    // a worker revoked in the coordinator is gone at the next import
    e.store.replaceWorkers(workers.filter((w) => w.id !== "w-ana"));
    assert.equal((await req(e.base, "GET", "/api/me", { auth: ANA })).status, 401);
  });
});

test("a database from before «En curso» keeps its requests and tokens", () => {
  const dir = mkdtempSync(join(tmpdir(), "reborn-requests-"));
  try {
    const path = join(dir, "old.db");
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE tokens (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL, hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL, last_used_at INTEGER, revoked INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE requests (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL CHECK (kind IN ('movie','series')),
        tmdb_id INTEGER NOT NULL CHECK (tmdb_id > 0), season INTEGER NOT NULL DEFAULT -1, episode INTEGER NOT NULL DEFAULT -1,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','done')),
        votes INTEGER NOT NULL DEFAULT 1, nick TEXT, title TEXT, year INTEGER, poster_path TEXT, note TEXT, handled_by TEXT,
        handled_by_token INTEGER REFERENCES tokens(id) ON DELETE SET NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        UNIQUE (kind, tmdb_id, season, episode));
      CREATE INDEX requests_status ON requests(status, votes DESC);
      INSERT INTO tokens (label, hash, created_at) VALUES ('Luis', 'h', 1);
      INSERT INTO requests (kind, tmdb_id, status, votes, title, handled_by, handled_by_token, created_at, updated_at)
        VALUES ('movie', 78, 'approved', 3, 'Blade Runner', 'Luis', 1, 1, 1);
      PRAGMA user_version = 1;`);
    old.close();
    const s = new Store(path);
    const r = s.getRequest(1)!;
    assert.equal(r.status, "pending", "«Aceptada» is gone: pending again");
    assert.equal(r.handled_by, null);
    assert.equal(r.title, "Blade Runner");
    assert.equal(r.votes, 3);
    assert.equal(r.source, null);
    assert.equal(s.listTokens()[0]!.label, "Luis", "tokens are kept (its «Aceptada» went back to nobody)");
    s.setStatus(r.id, "in_progress", undefined, { label: "Luis", token: 1 });
    assert.equal(s.getRequest(r.id)!.status, "in_progress");
    s.close();
    // one left «approved» (an uploader's or a collaborator's) is pending again once migrated
    const db = new DatabaseSync(path);
    db.exec(`UPDATE requests SET status = 'approved', handled_by = 'ana', handled_by_worker = 'w-ana';
      INSERT INTO requests (kind, tmdb_id, status, votes, title, handled_by, handled_by_token, created_at, updated_at)
        VALUES ('movie', 79, 'approved', 1, 'Aceptada por Luis', 'Luis', 1, 1, 1);
      PRAGMA user_version = 4;`);
    db.close();
    const again = new Store(path);
    for (const x of [again.getRequest(r.id)!, again.findRequest({ kind: "movie", tmdbId: 79, season: null, episode: null })!]) {
      assert.equal(x.status, "pending");
      assert.equal(x.handled_by, null);
      assert.equal(x.handled_by_worker, null);
      assert.equal(x.handled_by_token, null);
    }
    again.close();
    // «Revisar id»: imported pending ones whose note says Reborn has the file under another id
    const db2 = new DatabaseSync(path);
    db2.exec(`INSERT INTO requests (kind, tmdb_id, season, episode, status, votes, title, note, source, created_at, updated_at) VALUES
        ('series', 61389, 1, 1, 'pending', 0, 'Lienzo', 'El enlace de Moria es el mismo fichero que Reborn tiene como serie TMDB 42444 T7E1: revisar', 'Moria', 1, 1),
        ('series', 279319, 1, -1, 'pending', 0, 'Max', 'Está completa en Reborn (TMDB 224024)', 'Moria', 1, 1),
        ('movie', 80, -1, -1, 'pending', 0, 'Caído', 'Enlace de Moria caído', 'Moria', 1, 1),
        ('movie', 81, -1, -1, 'done', 0, 'Hecha', 'El enlace de Moria es el mismo fichero que Reborn tiene como película TMDB 9: revisar', 'Moria', 1, 1);
      PRAGMA user_version = 6;`);
    db2.close();
    const third = new Store(path);
    const st = (kind: "movie" | "series", tmdbId: number, season: number | null, episode: number | null) => third.findRequest({ kind, tmdbId, season, episode })!.status;
    assert.equal(st("series", 61389, 1, 1), "check_id");
    assert.equal(st("series", 279319, 1, null), "check_id");
    assert.equal(st("movie", 80, null, null), "pending", "really missing stays pending");
    assert.equal(st("movie", 81, null, null), "done", "closed ones stay closed");
    assert.equal(st("movie", 79, null, null), "pending", "the rest is kept");
    assert.equal(third.listTokens()[0]!.label, "Luis");
    third.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("reports of what Reborn has", () => {
  let e: Env;
  let rb: Server;
  before(async () => {
    rb = fakeReborn();
    e = await start(true, fakeBase, true, await listen(rb));
  });
  after(async () => {
    await stop(e);
    await new Promise((ok) => rb.close(ok));
  });
  const sha = (t: string) => createHash("sha256").update(t).digest("hex");
  const ANA = "wkr_" + "e".repeat(43);
  const LUIS = "wkr_" + "f".repeat(43);
  const report = (body: object, from: string) => req(e.base, "POST", "/api/reports", { body, from });

  const pick = async (q: string, name: string, type?: string) => {
    const r = await req(e.base, "GET", `/api/catalog?${new URLSearchParams({ q, ...(type ? { type } : {}) })}`, { from: "10.6.9.9" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const it = r.body.items.find((i: { name: string }) => i.name === name);
    assert.ok(it, `${name} in ${JSON.stringify(r.body.items)}`);
    return it as { id: string; kind: string; tmdb_id: number; season: number | null; episode: number | null };
  };

  test("anyone picks a version from Reborn's catalog and reports it; the same problem adds «a mí también»", async () => {
    // the catalog search: only versions with a TMDB id, by kind
    const found = await req(e.base, "GET", "/api/catalog?q=blade", { from: "10.6.9.9" });
    assert.deepEqual(found.body.items.map((i: { name: string }) => i.name), ["Blade.Runner.1982.Final.Cut.1080p & co"]);
    assert.equal(found.body.items[0].kind, "movie");
    assert.equal(found.body.items[0].tmdb_id, 78);
    assert.equal((await req(e.base, "GET", "/api/catalog?q=b")).status, 400);
    const series = await req(e.base, "GET", "/api/catalog?q=tronos&type=series", { from: "10.6.9.9" });
    assert.deepEqual(series.body.items.map((i: { season: number; episode: number | null }) => [i.season, i.episode]), [[2, 2], [1, null]]);
    assert.equal((await req(e.base, "GET", "/api/catalog?q=tronos&type=movie", { from: "10.6.9.9" })).body.items.length, 0);

    const film = await pick("blade", "Blade.Runner.1982.Final.Cut.1080p & co");
    const r = await report({ release_id: film.id, reason: "advert", detail: "sale el anuncio en bucle", nick: "Eva", type: "series", tmdb_id: 1 }, "10.6.0.1");
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.report.status, "open");
    assert.equal(r.body.report.type, "movie", "the version says what it is, not the client");
    assert.equal(r.body.report.tmdb_id, 78);
    assert.equal(r.body.report.title, "Blade Runner", "title from TMDB");
    assert.equal(r.body.report.release, "Blade.Runner.1982.Final.Cut.1080p & co");
    assert.equal(r.body.report.release_id, film.id);
    const id = r.body.report.id as number;
    assert.equal((await report({ release_id: "nope", reason: "advert" }, "10.6.0.1")).body.code, "search_again");

    // by TMDB id too (only what Reborn has)
    const none = await report({ type: "movie", tmdb_id: 335984, reason: "unavailable" }, "10.6.0.1");
    assert.equal(none.status, 409);
    assert.equal(none.body.code, "not_in_reborn");
    assert.equal((await report({ type: "series", tmdb_id: 1399, season: 2, episode: 5, reason: "audio" }, "10.6.0.1")).body.code, "not_in_reborn");
    // bad input
    assert.equal((await report({ release_id: film.id, reason: "nope" }, "10.6.0.1")).status, 400);
    assert.equal((await report({ release_id: film.id, reason: "other" }, "10.6.0.1")).status, 400, "«Otro» needs a detail");

    // the same version and problem from someone else counts once per address
    const again = await report({ release_id: film.id, reason: "advert" }, "10.6.0.2");
    assert.equal(again.status, 200);
    assert.equal(again.body.created, false);
    assert.equal(again.body.counted, true);
    assert.equal(again.body.report.id, id);
    assert.equal(again.body.report.votes, 2);
    assert.equal((await report({ release_id: film.id, reason: "advert" }, "10.6.0.2")).body.counted, false);
    const v = await req(e.base, "POST", `/api/reports/${id}/vote`, { from: "10.6.0.3" });
    assert.equal(v.status, 200);
    assert.equal(v.body.counted, true);
    assert.equal(v.body.report.votes, 3);
    assert.equal((await req(e.base, "POST", `/api/reports/${id}/vote`, { from: "10.6.0.3" })).body.counted, false);
    assert.equal((await req(e.base, "POST", "/api/reports/99999/vote", { from: "10.6.0.3" })).status, 404);

    // another reason, «Otro», or the whole film without a version are their own reports
    assert.equal((await report({ release_id: film.id, reason: "subtitles" }, "10.6.0.4")).status, 201);
    assert.equal((await report({ release_id: film.id, reason: "other", detail: "uno" }, "10.6.0.4")).status, 201);
    assert.equal((await report({ release_id: film.id, reason: "other", detail: "dos" }, "10.6.0.4")).status, 201);
    assert.equal((await report({ type: "movie", tmdb_id: 78, reason: "advert" }, "10.6.0.4")).status, 201);
    // an episode and a season pack of a series
    const ep = await pick("tronos", "Juego.de.tronos.S02E02.1080p");
    const ep2 = await report({ release_id: ep.id, reason: "wrong" }, "10.6.0.5");
    assert.equal(ep2.status, 201);
    assert.deepEqual([ep2.body.report.type, ep2.body.report.season, ep2.body.report.episode], ["series", 2, 2]);
    const pack = await pick("tronos", "Juego.de.tronos.S01.720p");
    const s1 = await report({ release_id: pack.id, reason: "quality" }, "10.6.0.5");
    assert.deepEqual([s1.body.report.season, s1.body.report.episode], [1, null]);

    // something not in the catalog (or no title at all): its own report, with a detail
    assert.equal((await report({ untitled: true, reason: "unavailable" }, "10.6.0.5")).status, 400, "a detail is needed");
    const free = await report({ untitled: true, subject: "Los Simpson T35", reason: "unavailable", detail: "No aparece en el catálogo aunque se subió" }, "10.6.0.5");
    assert.equal(free.status, 201);
    assert.equal(free.body.report.type, null);
    assert.equal(free.body.report.tmdb_id, null);
    assert.equal(free.body.report.title, "Los Simpson T35");
    assert.equal((await report({ untitled: true, subject: "Los Simpson T35", reason: "unavailable", detail: "otra vez" }, "10.6.0.6")).body.created, true);
    assert.equal((await req(e.base, "POST", `/api/reports/${free.body.report.id}/vote`, { from: "10.6.0.7" })).body.counted, true);

    const list = await req(e.base, "GET", "/api/reports");
    assert.equal(list.status, 200);
    assert.equal(list.body.total, 9);
    assert.equal(list.body.items[0].id, id, "most voted first");
    assert.equal(list.body.items[0].mine, undefined);
    assert.equal((await req(e.base, "GET", "/api/reports?type=series")).body.total, 2);
    assert.equal((await req(e.base, "GET", "/api/reports?q=1080p")).body.total, 5, "the version is searched too");
    assert.equal((await req(e.base, "GET", "/api/reports?q=simpson")).body.total, 2);
    assert.equal((await req(e.base, "GET", "/api/reports?status=resolved")).body.total, 0);
  });

  test("collaborators and uploaders review, resolve or dismiss; someone else's review is theirs", async () => {
    e.store.replaceWorkers([
      { id: "w-ana", nick: "ana", token_hash: sha(ANA) },
      { id: "w-luis", nick: "luis", token_hash: sha(LUIS) },
    ]);
    const film = await pick("blade", "Blade.Runner.1982.Final.Cut.1080p & co");
    const id = e.store.findActiveReport({ kind: "movie", tmdbId: 78, season: null, episode: null }, "advert", film.id)!.id;
    const set = (auth: string | undefined, st: string, note?: string) =>
      req(e.base, "POST", `/api/reports/${id}/status`, { auth, body: note === undefined ? { status: st } : { status: st, note } });
    assert.equal((await set(undefined, "resolved")).status, 401);
    assert.equal((await set(ANA, "nope")).status, 400);
    assert.equal((await set(ANA, "in_review")).status, 204);
    assert.equal(e.store.getReport(id)!.handled_by, "ana");
    const mine = await req(e.base, "GET", "/api/reports", { auth: ANA });
    assert.equal(mine.body.items.find((x: { id: number }) => x.id === id).mine, true);
    assert.equal(mine.body.items[0].id, id, "«En revisión» first");
    const taken = await set(LUIS, "dismissed");
    assert.equal(taken.status, 409);
    assert.equal(taken.body.code, "taken");
    assert.equal((await set(ANA, "resolved", "retirado el NZB con anuncio")).status, 204);
    const done = e.store.getReport(id)!;
    assert.equal(done.status, "resolved");
    assert.equal(done.note, "retirado el NZB con anuncio");
    assert.equal((await req(e.base, "POST", `/api/reports/${id}/vote`, { from: "10.6.0.9" })).body.counted, false, "closed: no more «a mí también»");
    assert.equal((await req(e.base, "GET", "/api/reports?status=resolved")).body.items[0].note, "retirado el NZB con anuncio");

    // once resolved, the same problem is a new report; the old one cannot be reopened beside it
    const fresh = await report({ release_id: film.id, reason: "advert" }, "10.6.0.10");
    assert.equal(fresh.status, 201);
    assert.notEqual(fresh.body.report.id, id);
    assert.equal((await set(LUIS, "open")).status, 400);

    // the admin sees them all, changes any and deletes
    const admin = await adminSession(e.base);
    const all = await req(e.base, "GET", "/api/admin/reports?status=all", { auth: admin });
    assert.equal(all.status, 200);
    assert.equal(all.body.total, 10);
    assert.equal(all.body.active, 9);
    assert.equal((await req(e.base, "GET", "/api/admin/reports")).status, 401);
    assert.equal((await req(e.base, "POST", `/api/reports/${fresh.body.report.id}/status`, { auth: LUIS, body: { status: "in_review" } })).status, 204);
    assert.equal((await req(e.base, "POST", `/api/admin/reports/${fresh.body.report.id}`, { auth: admin, body: { status: "dismissed", note: "duplicado" } })).status, 204);
    assert.equal(e.store.getReport(fresh.body.report.id)!.status, "dismissed");
    assert.equal((await req(e.base, "DELETE", `/api/admin/reports/${id}`, { auth: admin })).status, 204);
    assert.equal(e.store.getReport(id), null);
    assert.equal((await req(e.base, "DELETE", `/api/admin/reports/${id}`, { auth: admin })).status, 404);
  });

  test("reports are limited per address and day", async () => {
    for (let i = 0; i < REPORTS_PER_DAY; i++) await report({ type: "movie", tmdb_id: 78, reason: "quality" }, "10.6.1.1");
    const r = await report({ type: "movie", tmdb_id: 78, reason: "quality" }, "10.6.1.1");
    assert.equal(r.status, 429);
    assert.equal((await req(e.base, "GET", "/api/info")).body.reports, true);
  });
});

describe("search by IMDb or TMDB id", () => {
  let e: Env;
  let rb: Server;
  before(async () => {
    rb = fakeReborn();
    e = await start(true, fakeBase, true, await listen(rb));
  });
  after(async () => {
    await stop(e);
    await new Promise((ok) => rb.close(ok));
  });
  const ids = (r: { body: { results: { tmdb_id: number }[] } }) => r.body.results.map((x) => x.tmdb_id);

  test("asking: an IMDb id, a TMDB id or link, or a number that may be a title", async () => {
    assert.deepEqual(ids(await req(e.base, "GET", "/api/search?type=movie&q=tt0083658", { from: "10.8.0.1" })), [78]);
    assert.deepEqual(ids(await req(e.base, "GET", "/api/search?type=movie&q=https%3A%2F%2Fwww.imdb.com%2Fes-es%2Ftitle%2Ftt0083658%2F", { from: "10.8.0.1" })), [78]);
    assert.deepEqual(ids(await req(e.base, "GET", "/api/search?type=series&q=TT0944947", { from: "10.8.0.1" })), [1399]);
    assert.deepEqual(ids(await req(e.base, "GET", "/api/search?type=movie&q=tmdb%3A78", { from: "10.8.0.2" })), [78]);
    assert.deepEqual(ids(await req(e.base, "GET", "/api/search?type=movie&q=https%3A%2F%2Fwww.themoviedb.org%2Fmovie%2F78-blade-runner", { from: "10.8.0.2" })), [78]);
    assert.deepEqual(ids(await req(e.base, "GET", "/api/search?type=series&q=https%3A%2F%2Fwww.themoviedb.org%2Fmovie%2F78", { from: "10.8.0.2" })), [], "a film link is not a series");
    // a bare number: the TMDB id first, then the title search
    assert.deepEqual(ids(await req(e.base, "GET", "/api/search?type=movie&q=78", { from: "10.8.0.3" })), [78]);
    assert.deepEqual(ids(await req(e.base, "GET", "/api/search?type=movie&q=tt0000001", { from: "10.8.0.3" })), []);
  });

  test("lists of requests and reports, and Reborn's catalog, take an id too", async () => {
    // (Reborn has both, so they are imported rather than asked)
    e.store.importMissing("Moria", [
      { target: { kind: "movie", tmdbId: 78, season: null, episode: null }, info: { title: "Blade Runner", year: 1982, poster_path: null }, note: null },
      { target: { kind: "series", tmdbId: 1399, season: 3, episode: 1 }, info: { title: "Juego de tronos", year: 2011, poster_path: null }, note: null },
    ]);
    const titles = async (q: string, type = "") =>
      (await req(e.base, "GET", `/api/titles?${new URLSearchParams({ q, ...(type ? { type } : {}) })}`, { from: "10.8.1.2" })).body.items.map((x: { tmdb_id: number }) => x.tmdb_id);
    assert.deepEqual(await titles("tt0083658"), [78]);
    assert.deepEqual(await titles("tt0944947"), [1399]);
    assert.deepEqual(await titles("1399"), [1399]);
    assert.deepEqual(await titles("1399", "movie"), []);
    assert.deepEqual(await titles("blade"), [78], "text as before");
    const list = await req(e.base, "GET", "/api/requests?q=tt0083658", { from: "10.8.1.2" });
    assert.deepEqual(list.body.items.map((x: { tmdb_id: number }) => x.tmdb_id), [78]);

    // Reborn's catalog by id: every version of that title
    const cat = await req(e.base, "GET", "/api/catalog?q=tt0944947", { from: "10.8.1.3" });
    assert.equal(cat.status, 200, JSON.stringify(cat.body));
    assert.equal(cat.body.items.length, 4);
    assert.ok(cat.body.items.every((i: { tmdb_id: number }) => i.tmdb_id === 1399));
    const film = await req(e.base, "GET", "/api/catalog?q=78&type=movie", { from: "10.8.1.3" });
    assert.deepEqual(film.body.items.map((i: { tmdb_id: number }) => i.tmdb_id), [78]);

    // a report picked by id, then found by id
    const r = await req(e.base, "POST", "/api/reports", { body: { reason: "advert", release_id: film.body.items[0].id }, from: "10.8.1.4" });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const reports = await req(e.base, "GET", "/api/reports?q=tt0083658", { from: "10.8.1.4" });
    assert.deepEqual(reports.body.items.map((x: { tmdb_id: number }) => x.tmdb_id), [78]);
    assert.equal((await req(e.base, "GET", "/api/reports?q=tt0944947", { from: "10.8.1.4" })).body.items.length, 0);
  });
});

describe("catalog searches", () => {
  const p = parseCatalogQuery;
  test("takes the episode, year and quality out of the title", () => {
    assert.deepEqual(p("the bear s03e02"), { title: "the bear", season: 3, episode: 2, year: null, resolution: null });
    assert.deepEqual(p("The.Bear.S03E02.1080p"), { title: "The Bear", season: 3, episode: 2, year: null, resolution: "1080p" });
    assert.deepEqual(p("bear 3x02"), { title: "bear", season: 3, episode: 2, year: null, resolution: null });
    assert.deepEqual(p("los simpson temporada 35"), { title: "los simpson", season: 35, episode: null, year: null, resolution: null });
    assert.deepEqual(p("Breaking Bad S05"), { title: "Breaking Bad", season: 5, episode: null, year: null, resolution: null });
    assert.deepEqual(p("dune 2021 4k"), { title: "dune", season: null, episode: null, year: 2021, resolution: "2160p" });
    assert.deepEqual(p("Dune (1984)"), { title: "Dune", season: null, episode: null, year: 1984, resolution: null });
  });
  test("keeps a number that is the title", () => {
    assert.deepEqual(p("1917"), { title: "1917", season: null, episode: null, year: null, resolution: null });
    assert.equal(p("1917 1080p").title, "1917");
    assert.equal(p("Superman").title, "Superman");
    assert.equal(p("Salvar al soldado Ryan").season, null);
  });
});
