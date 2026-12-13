// Replaces the copy of Reborn's workers that uploaders sign in with: the
// coordinator's id, nick and token hash (SHA-256, hex) of every worker that is
// not revoked. Workers without a nick are left out. Run by
// `deploy/export-workers.sh` every few minutes.
//
//   node src/import-workers.ts DATA_DIR/requests.db FILE.json
//
// FILE.json: [{ "id": "…", "nick": "ana" | null, "token_hash": "…64 hex…" }, …]
import { readFileSync } from "node:fs";
import { Store, type WorkerRow } from "./db.ts";

const [db, file] = process.argv.slice(2);
if (!db || !file) {
  console.error("usage: node src/import-workers.ts DB FILE.json");
  process.exit(2);
}
const rows = JSON.parse(readFileSync(file, "utf8")) as unknown;
if (!Array.isArray(rows)) {
  console.error("expected a JSON list");
  process.exit(2);
}
const store = new Store(db);
const kept = store.replaceWorkers(rows as WorkerRow[]);
store.close();
console.log(`${kept} uploaders with a nick, of ${rows.length} workers`);
