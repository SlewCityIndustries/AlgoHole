// Decides what a buyer gets to see of a stored record. The database keeps everything; this only shapes copies.
//
//   always      cookie values, logins and access tokens are replaced by a fingerprint. Ad domains often share
//               cookies with real sites (.facebook.com, .google.com), so a sold cookie could be a stolen login.
//   by default  the device's address becomes a stable pseudonym, page addresses are cut to the site name,
//               e-mail and IP addresses are masked, and request bodies are left out.
//   SELL_RAW    turns the "by default" part off.
import { createHmac } from "node:crypto";
import type { EventRow } from "../shared/db.ts";

const SECRET_NAME = /pass(word|wd|phrase)?$|^pwd$|secret|token|session|^sid$|auth|credential|api[-_]?key|^key$|signature|^sig$|jwt|cookie|^code$|otp|csrf|xsrf/i;
const EMAIL = /[a-z0-9._%+-]+(@|%40)[a-z0-9.-]+\.[a-z]{2,}/gi;
const IPV4 = /\b\d{1,3}(\.\d{1,3}){3}\b/g;
const JWT = /\beyJ[\w-]{8,}\.[\w-]+\.[\w-]*/g;

type Pairs = [string, string][];

export function makeRedactor(salt: string, raw: boolean) {
  const fingerprint = (value: string) => `fp:${createHmac("sha256", salt).update(value).digest("hex").slice(0, 16)}`;

  const clean = (name: string, value: string): string => {
    if (SECRET_NAME.test(name)) return fingerprint(value);
    value = value.replace(JWT, fingerprint);
    if (raw) return value;
    if (/^https?(:|%3a)/i.test(value)) {
      try { return new URL(/^https?:/i.test(value) ? value : decodeURIComponent(value)).origin; } catch { return "[url]"; }
    }
    return value.replace(EMAIL, "[email]").replace(IPV4, "[ip]");
  };
  const cleanPairs = (json: string | null): Pairs | undefined =>
    json ? (JSON.parse(json) as Pairs).map(([name, value]) => [name, clean(name, value)]) : undefined;

  // Best effort inside bodies: "password":"x" and password=x
  const cleanBody = (body: string) => body
    .replace(/"([\w.-]+)"\s*:\s*"((?:[^"\\]|\\.)*)"/g, (all, name, value) => (SECRET_NAME.test(name) ? `"${name}":"${fingerprint(value)}"` : all))
    .replace(/(^|[&?\s])([\w.-]+)=([^&\s]+)/g, (all, before, name, value) => (SECRET_NAME.test(name) ? `${before}${name}=${fingerprint(value)}` : all))
    .replace(JWT, fingerprint);

  return (e: EventRow) => ({
    id: e.id,
    time: new Date(e.ts).toISOString(),
    kind: e.kind,
    client: raw ? e.client : `device-${fingerprint(`client ${e.client}`).slice(3, 13)}`,
    domain: e.domain,
    ...(e.kind === "dns" && { queryType: e.qtype }),
    ...(e.kind === "http" && {
      method: e.method,
      path: raw ? e.path : e.path?.replace(EMAIL, "[email]").replace(JWT, fingerprint),
      query: cleanPairs(e.query),
      headers: cleanPairs(e.headers),
      cookies: e.cookies ? (JSON.parse(e.cookies) as Pairs).map(([name, value]) => [name, fingerprint(value)]) : undefined,
      bodyBytes: e.body_bytes,
      ...(raw && e.body && { body: cleanBody(e.body) }),
    }),
  });
}
