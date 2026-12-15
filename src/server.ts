// Entry point: configuration from the environment.
//
//   ADMIN_PASSWORD   required (12+ characters), or ADMIN_PASSWORD_FILE
//   PORT             default 8090; BIND default 127.0.0.1 (behind Caddy)
//   DATA_DIR         default ./data (SQLite database requests.db)
//   TMDB_API_KEY     optional (v3 key or v4 read token); enables title search
//   TMDB_LANGUAGE    default es-ES
//   TRUST_PROXY      1 = use X-Forwarded-For (only behind your own proxy)
//   REBORN_API_BASE  optional, e.g. https://reborn.example (its public Newznab
//                    API at /api): titles Reborn already has cannot be asked for,
//                    and «En curso» requests close when Reborn has them
//   REBORN_API_KEY   this site's key of that API (coordinator panel, «API»
//                    tab), or REBORN_API_KEY_FILE; required by Reborn
//   SWEEP_MINUTES    default 15: how often «En curso» requests are checked
//                    against Reborn (0 = never)
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "./app.ts";
import { Store } from "./db.ts";
import { Reborn } from "./reborn.ts";
import { Tmdb } from "./tmdb.ts";

const env = process.env;
const password = (env.ADMIN_PASSWORD_FILE ? readFileSync(env.ADMIN_PASSWORD_FILE, "utf8") : (env.ADMIN_PASSWORD ?? "")).trim();
if (password.length < 12) {
  console.error("ADMIN_PASSWORD (or ADMIN_PASSWORD_FILE) must have at least 12 characters");
  process.exit(1);
}
const dataDir = env.DATA_DIR ?? "data";
mkdirSync(dataDir, { recursive: true });
const store = new Store(join(dataDir, "requests.db"));
const tmdb = new Tmdb({
  apiKey: env.TMDB_API_KEY?.trim() || null,
  apiBase: env.TMDB_API_BASE ?? "https://api.themoviedb.org/3",
  language: env.TMDB_LANGUAGE ?? "es-ES",
  timeoutMs: 10_000,
});
const rebornKey = (env.REBORN_API_KEY_FILE ? readFileSync(env.REBORN_API_KEY_FILE, "utf8") : (env.REBORN_API_KEY ?? "")).trim() || null;
const reborn = new Reborn({ apiBase: env.REBORN_API_BASE?.trim() || null, apiKey: rebornKey, timeoutMs: 5000 });
if (reborn.enabled && !rebornKey) console.warn("REBORN_API_BASE is set without REBORN_API_KEY: Reborn will refuse every check");
const numEnv = (v: string | undefined, fallback: number): number => {
  if (v === undefined || v.trim() === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};
const server = createApp(
  {
    adminPassword: password,
    trustProxy: env.TRUST_PROXY === "1" || env.TRUST_PROXY === "true",
    publicDir: join(dirname(fileURLToPath(import.meta.url)), "..", "public"),
    sweepMs: numEnv(env.SWEEP_MINUTES, 15) * 60_000,
  },
  store,
  tmdb,
  reborn,
);
const port = numEnv(env.PORT, 8090);
const host = env.BIND ?? "127.0.0.1";
server.listen(port, host, () => {
  console.log(`reborn-requests on http://${host}:${port} (TMDB ${tmdb.enabled ? "on" : "off"}, Reborn check ${reborn.enabled ? "on" : "off"})`);
});
const stop = () => server.close(() => (store.close(), process.exit(0)));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
