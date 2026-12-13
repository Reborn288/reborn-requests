// Adds what a catalog is missing as pending requests (no votes), tagged with
// where it came from. Titles already requested are left alone.
//
//   node src/import.ts DATA_DIR/requests.db SOURCE FILE.json
//
// FILE.json: [{ "type": "movie"|"series", "tmdb_id": 1, "season": null,
//   "episode": null, "title": "…", "year": 2001, "poster_path": "/x.jpg",
//   "note": "…" }, …]
import { readFileSync } from "node:fs";
import { type Kind, Store } from "./db.ts";

const [db, source, file] = process.argv.slice(2);
if (!db || !source || !file) {
  console.error("usage: node src/import.ts DB SOURCE FILE.json");
  process.exit(2);
}
const rows = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>[];
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const str = (v: unknown) => (typeof v === "string" && v ? v : null);
const store = new Store(db);
const added = store.importMissing(
  source,
  rows.map((r) => ({
    target: { kind: r.type as Kind, tmdbId: Number(r.tmdb_id), season: num(r.season), episode: num(r.episode) },
    info: { title: str(r.title), year: num(r.year), poster_path: str(r.poster_path) },
    note: str(r.note),
  })),
);
store.close();
console.log(`${added} added, ${rows.length - added} already there`);
