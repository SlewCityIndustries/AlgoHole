// The admin password. A new installation starts with ADMIN_TOKEN, or "AlgoHole" without one. Once it is changed on the
// admin page, only a salted hash is kept, in the database, and that wins over ADMIN_TOKEN.
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { type Db, getMeta, setMeta } from "../shared/db.ts";

export const DEFAULT_PASSWORD = "AlgoHole";
const KEY = "admin_password";
interface Stored { salt: string; hash: string }

const digest = (s: string) => createHash("sha256").update(s).digest();
const slowHash = (password: string, salt: string) => scryptSync(password, Buffer.from(salt, "hex"), 32);

export class AdminPassword {
  #db: Db;
  #initial: string;
  // The last password that was right, so that scripts calling every few seconds skip the slow hash.
  #known: { hash: string; digest: Buffer } | null = null;

  constructor(db: Db, initial: string) { this.#db = db; this.#initial = initial; }

  get changed(): boolean { return getMeta(this.#db, KEY) !== undefined; }
  /** True while anybody who has read the README knows the password. */
  get isDefault(): boolean { return !this.changed && this.#initial === DEFAULT_PASSWORD; }

  matches(given: string): boolean {
    const stored = getMeta<Stored>(this.#db, KEY);
    if (!stored) return timingSafeEqual(digest(given), digest(this.#initial));
    if (this.#known?.hash === stored.hash && timingSafeEqual(digest(given), this.#known.digest)) return true;
    if (!timingSafeEqual(slowHash(given, stored.salt), Buffer.from(stored.hash, "hex"))) return false;
    this.#known = { hash: stored.hash, digest: digest(given) };
    return true;
  }

  change(password: string): void {
    const salt = randomBytes(16).toString("hex");
    setMeta(this.#db, KEY, { salt, hash: slowHash(password, salt).toString("hex") } satisfies Stored);
  }

  static reset(db: Db): void { db.prepare("DELETE FROM meta WHERE key = ?").run(KEY); }
}
