// Just enough of the DNS wire format (RFC 1035) to read a question, answer it, and inspect a reply.
// Replies from upstream are passed on as received, so record types unknown to this file still work.

export const TYPE = { A: 1, CNAME: 5, SOA: 6, PTR: 12, AAAA: 28, OPT: 41, HTTPS: 65 } as const;
export const RCODE = { NOERROR: 0, FORMERR: 1, SERVFAIL: 2, NXDOMAIN: 3, NOTIMP: 4 } as const;
const TYPE_NAMES: Record<number, string> = { 1: "A", 2: "NS", 5: "CNAME", 12: "PTR", 15: "MX", 16: "TXT", 28: "AAAA", 33: "SRV", 64: "SVCB", 65: "HTTPS" };
export const typeName = (t: number) => TYPE_NAMES[t] ?? `TYPE${t}`;

export interface Query {
  id: number;
  name: string;          // lower case, no trailing dot
  type: number;
  class: number;
  opcode: number;
  recursionDesired: boolean;
  checkingDisabled: boolean;
  question: Buffer;      // the question exactly as sent, including the client's capitalisation
  edns: boolean;
  dnssec: boolean;
  maxUdp: number;        // largest reply the client accepts over UDP
}

function readName(buf: Buffer, start: number): { name: string; next: number } {
  const labels: string[] = [];
  let at = start;
  let next = -1;
  for (let jumps = 0; ;) {
    const len = buf.readUInt8(at);
    if (len === 0) { if (next < 0) next = at + 1; break; }
    if ((len & 0xc0) === 0xc0) {             // pointer to an earlier name
      if (++jumps > 20) throw new Error("name loops");
      if (next < 0) next = at + 2;
      at = buf.readUInt16BE(at) & 0x3fff;
      continue;
    }
    if (len > 63 || at + 1 + len > buf.length) throw new Error("bad label");
    labels.push(buf.toString("latin1", at + 1, at + 1 + len));
    if (labels.length > 127) throw new Error("name too long");
    at += 1 + len;
  }
  return { name: labels.join(".").toLowerCase(), next };
}

export function parseQuery(buf: Buffer): Query {
  if (buf.readUInt16BE(4) !== 1) throw new Error("expected one question");
  const flags = buf.readUInt16BE(2);
  if (flags & 0x8000) throw new Error("not a query");
  const { name, next } = readName(buf, 12);
  const q: Query = {
    id: buf.readUInt16BE(0), name, type: buf.readUInt16BE(next), class: buf.readUInt16BE(next + 2),
    opcode: (flags >> 11) & 15, recursionDesired: Boolean(flags & 0x0100), checkingDisabled: Boolean(flags & 0x0010),
    question: Buffer.from(buf.subarray(12, next + 4)), edns: false, dnssec: false, maxUdp: 512,
  };
  for (const r of records(buf)) {
    if (r.type !== TYPE.OPT) continue;
    q.edns = true;
    q.maxUdp = Math.max(512, buf.readUInt16BE(r.ttlAt - 2));
    q.dnssec = Boolean(buf.readUInt16BE(r.ttlAt + 2) & 0x8000);
  }
  return q;
}

export interface Rr { name: string; type: number; ttl: number; ttlAt: number; dataAt: number }

/** All records after the question: answers, authority and additional. */
export function records(buf: Buffer): Rr[] {
  const total = buf.readUInt16BE(6) + buf.readUInt16BE(8) + buf.readUInt16BE(10);
  let at = 12;
  for (let i = buf.readUInt16BE(4); i > 0; i--) at = readName(buf, at).next + 4;
  const out: Rr[] = [];
  for (let i = 0; i < total; i++) {
    const { name, next } = readName(buf, at);
    out.push({ name, type: buf.readUInt16BE(next), ttl: buf.readUInt32BE(next + 4), ttlAt: next + 4, dataAt: next + 10 });
    at = next + 10 + buf.readUInt16BE(next + 8);
    if (at > buf.length) throw new Error("record runs past the end");
  }
  return out;
}

export function cnameTargets(buf: Buffer): string[] {
  return records(buf).filter((r) => r.type === TYPE.CNAME).map((r) => readName(buf, r.dataAt).name);
}

export const rcodeOf = (reply: Buffer) => reply.readUInt16BE(2) & 15;
export const isTruncated = (reply: Buffer) => Boolean(reply.readUInt16BE(2) & 0x0200);

function optRecord(dnssec: boolean): Buffer {
  const opt = Buffer.alloc(11);
  opt.writeUInt16BE(TYPE.OPT, 1);
  opt.writeUInt16BE(1232, 3);               // the size that avoids fragmented UDP packets
  if (dnssec) opt.writeUInt16BE(0x8000, 7);
  return opt;
}

/** The query sent upstream: only what is needed, so no client-specific options leak out. */
export function upstreamQuery(q: Query, id: number): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id, 0);
  header.writeUInt16BE(0x0100 | (q.checkingDisabled ? 0x0010 : 0), 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(q.edns ? 1 : 0, 10);
  return Buffer.concat([header, q.question, q.edns ? optRecord(q.dnssec) : Buffer.alloc(0)]);
}

/** Record contents for an address, and for a name (used in answers to "which name has this address?"). */
export function addressData(ip: string): Buffer {
  if (!ip.includes(":")) return Buffer.from(ip.split(".").map(Number));
  const [head = "", tail] = ip.split("::");
  const words = (s: string | undefined) => (s ? s.split(":").map((w) => parseInt(w, 16)) : []);
  const [left, right] = [words(head), words(tail)];
  const all = [...left, ...Array(8 - left.length - right.length).fill(0), ...right];
  return Buffer.from(all.flatMap((w) => [w >> 8, w & 255]));
}
export function nameData(name: string): Buffer {
  return Buffer.concat([...name.split(".").map((l) => Buffer.from([l.length, ...Buffer.from(l, "latin1")])), Buffer.from([0])]);
}

/** A reply made here rather than upstream. Each item of `data` becomes one record of the type asked for. */
export function localReply(q: Query, rcode: number, data: Buffer[] = [], ttl = 0, truncated = false): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(q.id, 0);
  header.writeUInt16BE(0x8080 | (q.opcode << 11) | (truncated ? 0x0200 : 0) | (q.recursionDesired ? 0x0100 : 0) | rcode, 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(data.length, 6);
  header.writeUInt16BE(q.edns ? 1 : 0, 10);
  const parts = [header, q.question];
  for (const item of data) {
    const record = Buffer.alloc(12);
    record.writeUInt16BE(0xc00c, 0);        // "same name as in the question"
    record.writeUInt16BE(q.type, 2);
    record.writeUInt16BE(1, 4);
    record.writeUInt32BE(ttl, 6);
    record.writeUInt16BE(item.length, 10);
    parts.push(record, item);
  }
  if (q.edns) parts.push(optRecord(q.dnssec));
  return Buffer.concat(parts);
}
