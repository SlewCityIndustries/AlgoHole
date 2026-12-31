// Decides whether a name is blocked. Knows nothing about networking, storage or payments.
import { NameBag, NameSet } from "./nameset.ts";

const DOMAIN = /^(?=.{4,253}$)([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?\.)+(?!\d+$)[a-z0-9-]{2,63}$/;
export const isDomain = (s: string) => DOMAIN.test(s);

/** "/^ads?[0-9]+\\./" -> RegExp, or null if it is not a valid regular expression rule. */
export function ruleRegex(rule: string): RegExp | null {
  if (rule.length < 3 || rule[0] !== "/" || !rule.endsWith("/")) return null;
  try { return new RegExp(rule.slice(1, -1), "i"); } catch { return null; }
}

export interface ParsedList {
  exact: NameBag;         // hosts files and plain lists: only that name
  suffix: NameBag;        // adblock "||name^": the name and everything under it
  patterns: string[];     // adblock names containing "*"
  allowExact: NameBag;
  allowSuffix: NameBag;
}

/** Reads hosts files, plain domain lists, and the DNS-level subset of adblock syntax. */
export async function parseList(source: AsyncIterable<string> | Iterable<string>): Promise<ParsedList> {
  const out: ParsedList = { exact: new NameBag(), suffix: new NameBag(), patterns: [], allowExact: new NameBag(), allowSuffix: new NameBag() };
  let rest = "";
  // Piece by piece: some lists are over 100 MB, and queries have to be answered in between.
  for await (const piece of source) {
    const lines = (rest + piece).split("\n");
    rest = lines.pop()!.slice(-10_000);
    for (const line of lines) readLine(line, out);
  }
  readLine(rest, out);
  return out;
}

function readLine(line: string, out: ParsedList): void {
  line = line.trim().toLowerCase();
  if (!line || line[0] === "!" || line[0] === "#" || line[0] === "[") return;

  if (/^(@@)?\|/.test(line)) {
    const m = /^(@@)?(\|\|?)([^\^|$/]+)\^?\|?(\$important)?$/.exec(line);
    if (!m) return;                      // needs the full page to decide (paths, regexes, options): not for DNS
    const [, allow, bars] = m;
    const name = m[3]!;
    if (isDomain(name)) (allow ? (bars === "||" ? out.allowSuffix : out.allowExact) : bars === "||" ? out.suffix : out.exact).push(name);
    else if (!allow && bars === "||" && name.includes("*") && isDomain(name.replaceAll("*", "x"))) out.patterns.push(name);
    return;
  }
  const words = line.replace(/\s*#.*$/, "").split(/\s+/);
  const names = words.length > 1 && /^(0\.0\.0\.0|127\.0\.0\.1|::1?)$/.test(words[0]!) ? words.slice(1) : words.length === 1 ? words : [];
  for (const name of names) if (isDomain(name) && name !== "localhost.localdomain") out.exact.push(name);
}

export interface Verdict {
  blocked: boolean;
  allowed: boolean;       // a rule says to let it through
  fixed: boolean;         // blocked by the operator's own rule or a protective list: a site pass does not unblock it
}

export const inSuffixes = (set: { has(name: string): boolean }, name: string) => {
  for (let at = 0; at >= 0; at = name.indexOf(".", at + 1)) {
    if (set.has(at === 0 ? name : name.slice(at + 1))) return true;
  }
  return false;
};

/** The names from a group of lists. */
class Names {
  #exact = new NameSet();
  #suffix = new NameSet();
  #patterns: RegExp[] = [];

  static async from(lists: ParsedList[]): Promise<Names> {
    const out = new Names();
    [out.#exact, out.#suffix] = await Promise.all([NameSet.from(lists.map((l) => l.exact)), NameSet.from(lists.map((l) => l.suffix))]);
    out.#patterns = [...new Set(lists.flatMap((list) => list.patterns))].map((p) =>
      new RegExp(`(^|\\.)${p.split(/\*+/).map((s) => s.replaceAll(".", "\\.")).join("[a-z0-9_.-]*")}$`));
    return out;
  }

  get size(): number { return this.#exact.size + this.#suffix.size + this.#patterns.length; }
  has(name: string): boolean { return this.#exact.has(name) || inSuffixes(this.#suffix, name) || this.#patterns.some((p) => p.test(name)); }
}

export class Blocklist {
  #names = new Names();
  #fixed = new Names();                      // from protective lists
  #allowExact = new NameSet();
  #allowSuffix = new NameSet();
  #ownBlock = new Set<string>();
  #ownAllow = new Set<string>();
  #ownBlockRegex: RegExp[] = [];
  #ownAllowRegex: RegExp[] = [];

  get size(): number { return this.#names.size + this.#fixed.size; }

  /** Replace everything that came from downloaded lists. Names on `protective` lists are not for sale. */
  async setLists(lists: ParsedList[], protective: ParsedList[] = []): Promise<void> {
    const all = [...lists, ...protective];
    const [names, fixed, allowExact, allowSuffix] = await Promise.all([Names.from(lists), Names.from(protective),
      NameSet.from(all.map((l) => l.allowExact)), NameSet.from(all.map((l) => l.allowSuffix))]);
    [this.#names, this.#fixed, this.#allowExact, this.#allowSuffix] = [names, fixed, allowExact, allowSuffix]; // all at once
  }

  /** The operator's own rules: a domain (covers subdomains) or a /regular expression/. They beat the lists; allow beats block. */
  setRules(rules: { domain: string; action: string }[]): void {
    const pick = (action: string) => rules.filter((r) => r.action === action).map((r) => r.domain);
    const regexes = (action: string) => pick(action).map(ruleRegex).filter((r) => r !== null);
    this.#ownBlock = new Set(pick("block"));
    this.#ownAllow = new Set(pick("allow"));
    this.#ownBlockRegex = regexes("block");
    this.#ownAllowRegex = regexes("allow");
  }

  check(name: string): Verdict {
    const open = { blocked: false, allowed: true, fixed: false };
    if (inSuffixes(this.#ownAllow, name) || this.#ownAllowRegex.some((r) => r.test(name))) return open;
    if (inSuffixes(this.#ownBlock, name) || this.#ownBlockRegex.some((r) => r.test(name))) return { blocked: true, allowed: false, fixed: true };
    if (this.#allowExact.has(name) || inSuffixes(this.#allowSuffix, name)) return open;
    const fixed = this.#fixed.has(name);
    return { blocked: fixed || this.#names.has(name), allowed: false, fixed };
  }
}
