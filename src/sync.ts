// Brings what a catalog is missing up to date on the site, one request per
// film or episode (see `Store.syncMissing`): new gaps are added as pending,
// imported seasons and whole series become their episodes, and what Reborn
// now has is closed. Requests asked on the site are left alone.
//
//   node src/sync.ts DATA_DIR/requests.db SOURCE FILE.json [--dry-run]
//
// FILE.json: [{ "type": "movie"|"series", "tmdb_id": 1, "season": 1,
//   "episode": 2, "title": "…", "year": 2001, "poster_path": "/x.jpg",
//   "note": "…", "status": "check_id" }, …] (series always by episode).
// "status": "check_id" (or a note saying Reborn has the same file under
// another id) puts it in «Revisar id» instead of pending.
import { readFileSync } from "node:fs";
import { type Kind, Store } from "./db.ts";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const [db, source, file] = args.filter((a) => a !== "--dry-run");
if (!db || !source || !file) {
  console.error("usage: node src/sync.ts DB SOURCE FILE.json [--dry-run]");
  process.exit(2);
}
const rows = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>[];
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const str = (v: unknown) => (typeof v === "string" && v ? v : null);
const store = new Store(db);
const r = store.syncMissing(
  source,
  rows.map((x) => ({
    target: { kind: x.type as Kind, tmdbId: Number(x.tmdb_id), season: num(x.season), episode: num(x.episode) },
    info: { title: str(x.title), year: num(x.year), poster_path: str(x.poster_path) },
    note: str(x.note),
    ...(x.status === "check_id" ? { otherId: true } : {}),
  })),
  dryRun,
);
store.close();
console.log(
  `${dryRun ? "(dry run) " : ""}${r.added} added, ${r.kept} kept, ${r.expanded} episodes from imported seasons or series, ${r.closed} closed (Reborn has them now), ${r.checkId} to «Revisar id»`,
);
