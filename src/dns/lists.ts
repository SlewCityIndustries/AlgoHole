// Downloads blocklists and keeps the last good copy on disk, so blocking works even if the internet
// connection or a list's website is down at start.
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { rename } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Db } from "../shared/db.ts";
import { type Blocklist, type ParsedList, parseList } from "./blocklist.ts";

const REFRESH_MS = 24 * 3_600_000;
const RETRY_MS = 10 * 60_000;
const MAX_BYTES = 500 * 1024 * 1024;

interface ListRow { id: number; url: string; enabled: number; updated_at: number | null; for_sale: number }
const readList = (file: string) => parseList(createReadStream(file, { encoding: "utf8" }));
const count = (l: ParsedList) => l.exact.length + l.suffix.length + l.patterns.length;

export class ListManager {
  #db: Db;
  #dir: string;
  #blocklist: Blocklist;
  #busy = false;
  #again = false;
  #loaded = "";                              // which lists the blocklist currently holds
  #lastTry = new Map<number, number>();

  constructor(db: Db, dir: string, blocklist: Blocklist) {
    this.#db = db;
    this.#dir = join(dir, "lists");
    this.#blocklist = blocklist;
    mkdirSync(this.#dir, { recursive: true });
  }

  #file(id: number): string { return join(this.#dir, `${id}.txt`); }

  /** Called often; does nothing unless a list was added, removed, switched or is due for a refresh. */
  async sync(force = false): Promise<void> {
    if (this.#busy) { this.#again ||= force; return; }
    this.#busy = true;
    force ||= this.#again;
    this.#again = false;
    try {
      const rows = this.#db.prepare("SELECT id, url, enabled, updated_at, for_sale FROM lists ORDER BY id").all() as unknown as ListRow[];
      const enabled = rows.filter((r) => r.enabled);
      await this.#load(enabled);            // use the copies on disk first, then look for newer ones
      let changed = false;
      for (const row of enabled) {
        const stale = !existsSync(this.#file(row.id)) || Date.now() - (row.updated_at ?? 0) > REFRESH_MS;
        const waited = Date.now() - (this.#lastTry.get(row.id) ?? 0) > RETRY_MS;
        if (force || (stale && waited)) changed = await this.#download(row) || changed;
      }
      if (changed) await this.#load(enabled, true);
      for (const name of readdirSync(this.#dir)) {
        if (!rows.some((r) => name === `${r.id}.txt`)) rmSync(join(this.#dir, name), { force: true });
      }
    } finally { this.#busy = false; }
  }

  async #load(rows: ListRow[], force = false): Promise<void> {
    const present = rows.filter((r) => existsSync(this.#file(r.id)));
    const key = present.map((r) => `${r.id} ${r.url} ${r.for_sale}`).join("\n");
    if (key === this.#loaded && !force) return;
    const lists: ParsedList[] = [];
    const protective: ParsedList[] = [];
    for (const row of present) (row.for_sale ? lists : protective).push(await readList(this.#file(row.id)));
    await this.#blocklist.setLists(lists, protective);
    this.#loaded = key;
    console.log(`Blocking ${this.#blocklist.size} names from ${present.length} lists`);
  }

  async #download(row: ListRow): Promise<boolean> {
    this.#lastTry.set(row.id, Date.now());
    const fresh = `${this.#file(row.id)}.new`;
    try {
      const res = await fetch(row.url, { signal: AbortSignal.timeout(300_000) });
      if (!res.ok || !res.body) throw new Error(`status ${res.status}`);
      let bytes = 0;
      const limit = new Transform({
        transform(chunk, _encoding, done) { bytes += chunk.length; done(bytes > MAX_BYTES ? new Error("file is too big") : null, chunk); },
      });
      await pipeline(Readable.fromWeb(res.body as never), limit, createWriteStream(fresh));
      const domains = count(await readList(fresh));
      if (!domains) throw new Error("no domains found in it");  // an error page, perhaps: keep the old copy
      await rename(fresh, this.#file(row.id));
      this.#db.prepare("UPDATE lists SET domains = ?, updated_at = ?, error = NULL WHERE id = ?").run(domains, Date.now(), row.id);
      return true;
    } catch (err) {
      rmSync(fresh, { force: true });
      const reason = (err as Error).cause ? String((err as { cause: Error }).cause.message) : (err as Error).message;
      console.error(`Could not refresh ${row.url}: ${reason}`);
      this.#db.prepare("UPDATE lists SET error = ? WHERE id = ?").run(reason, row.id);
      return false;
    }
  }
}
