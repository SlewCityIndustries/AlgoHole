// A set of millions of names in little memory: keeps a 53-bit fingerprint of each name instead of its text.
// 6 million names take about 130 MB this way and over 700 MB as text. The chance that some unlisted name
// has the same fingerprint as a listed one is about one in a billion per lookup.

function fingerprint(s: string): number {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return 4294967296 * (2097151 & b) + (a >>> 0) || 1; // 0 marks an empty slot
}

const CHUNK = 65_536;

/** Fingerprints in the order they were added, collected while reading a list. */
export class NameBag {
  #chunks: Float64Array[] = [];
  length = 0;

  push(name: string): void {
    const at = this.length % CHUNK;
    if (at === 0) this.#chunks.push(new Float64Array(CHUNK));
    this.#chunks.at(-1)![at] = fingerprint(name);
    this.length++;
  }

  *chunks(): Iterable<Float64Array> {
    for (const [i, chunk] of this.#chunks.entries()) yield chunk.subarray(0, Math.min(CHUNK, this.length - i * CHUNK));
  }
}

export class NameSet {
  #slots = new Float64Array(2);
  size = 0;

  /** Pauses between chunks, so that queries are still answered while millions of names are added. */
  static async from(bags: NameBag[]): Promise<NameSet> {
    const set = new NameSet();
    const total = bags.reduce((n, bag) => n + bag.length, 0);
    let slots = 2;
    while (slots < total * 1.33) slots *= 2;  // never full, so searches always end
    set.#slots = new Float64Array(slots);
    for (const bag of bags) {
      for (const chunk of bag.chunks()) {
        for (const f of chunk) {
          const at = set.#find(f);
          if (set.#slots[at] === 0) { set.#slots[at] = f; set.size++; }
        }
        await new Promise(setImmediate);
      }
    }
    return set;
  }

  /** The slot holding this fingerprint, or the empty slot where it belongs. */
  #find(f: number): number {
    const mask = this.#slots.length - 1;
    let at = (f % 4294967296) & mask;
    while (this.#slots[at] !== 0 && this.#slots[at] !== f) at = (at + 1) & mask;
    return at;
  }

  has(name: string): boolean { return this.#slots[this.#find(fingerprint(name))] !== 0; }
}
