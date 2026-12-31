// Names for machines on this network, plus questions about private names and addresses. None of these are
// ever sent to the internet, which could not answer them anyway.
import { isIP } from "node:net";
import { isLocalIp } from "../shared/config.ts";
import { type Query, RCODE, TYPE, addressData, localReply, nameData } from "./wire.ts";

const TTL = 60;
const PRIVATE_ZONES = /(^|\.)(lan|local|localdomain|internal|home\.arpa)$/;
export const isHostName = (s: string) => s.length <= 253 && /^([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?)(\.[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?)*$/.test(s) && !isIP(s);

const hex = (ip: string) => addressData(ip).toString("hex");

/** "5.1.168.192.in-addr.arpa" -> the address, as hex digits. Null if it is not a complete address. */
function reverseName(name: string): { key: string; isLocal: boolean } | null {
  let m = /^((?:\d{1,3}\.){4})in-addr\.arpa$/.exec(name);
  if (m) {
    const ip = m[1]!.split(".").slice(0, 4).reverse().join(".");
    return isIP(ip) ? { key: hex(ip), isLocal: isLocalIp(ip) } : null;
  }
  m = /^((?:[0-9a-f]\.){32})ip6\.arpa$/.exec(name);
  if (!m) return null;
  const key = m[1]!.replaceAll(".", "").split("").reverse().join("");
  return { key, isLocal: isLocalIp(key.replace(/(....)(?=.)/g, "$1:")) };
}

export class LocalNames {
  #byName = new Map<string, string[]>();
  #byAddress = new Map<string, string[]>();

  set(hosts: { name: string; ip: string }[]): void {
    this.#byName = new Map([...Map.groupBy(hosts, (h) => h.name)].map(([name, all]) => [name, all.map((h) => h.ip)]));
    this.#byAddress = new Map([...Map.groupBy(hosts, (h) => hex(h.ip))].map(([ip, all]) => [ip, all.map((h) => h.name)]));
  }

  /** The reply, or null if the question is about the outside world. */
  answer(q: Query): Buffer | null {
    const ips = this.#byName.get(q.name);
    if (ips) {
      const wanted = ips.filter((ip) => (q.type === TYPE.A && isIP(ip) === 4) || (q.type === TYPE.AAAA && isIP(ip) === 6));
      return localReply(q, RCODE.NOERROR, wanted.map(addressData), TTL);
    }
    if (q.type === TYPE.PTR) {
      const address = reverseName(q.name);
      const names = address && this.#byAddress.get(address.key);
      if (names) return localReply(q, RCODE.NOERROR, names.map(nameData), TTL);
      return address?.isLocal ? localReply(q, RCODE.NXDOMAIN) : null;
    }
    const bare = !q.name.includes(".") && (q.type === TYPE.A || q.type === TYPE.AAAA) && q.name !== "";
    return bare || PRIVATE_ZONES.test(q.name) ? localReply(q, RCODE.NXDOMAIN) : null;
  }
}
