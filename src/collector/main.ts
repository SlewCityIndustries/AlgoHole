// Data collection service: the sinkhole web server, plus clearing out old records.
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dataDir, env, envInt, onShutdown } from "../shared/config.ts";
import { addEvent, openDb, setMeta } from "../shared/db.ts";
import { readSettings } from "../shared/settings.ts";
import { CertificateAuthority } from "./ca.ts";
import { createCollector } from "./server.ts";

const db = openDb();
const intercept = env("HTTPS_INTERCEPT", "false") === "true";
const ca = intercept ? await CertificateAuthority.open(env("CA_DIR", "./ca")) : null;

// Publish the certificate (not the key) where the admin page can offer it for download.
const publicCert = join(dataDir(), "ca.crt");
if (ca) writeFileSync(publicCert, ca.certificatePem);
else if (existsSync(publicCert)) rmSync(publicCert);
setMeta(db, "collector_status", { intercept });

const known = db.prepare("SELECT 1 FROM sinkholed WHERE domain = ?");
const { http, https } = createCollector({
  ca,
  isBlocked: (domain) => known.get(domain) !== undefined,
  record: (event) => { if (!readSettings(db).noLogClients.includes(event.client)) addEvent(db, event); },
});
const host = env("COLLECTOR_BIND", "0.0.0.0");
http.listen(envInt("HTTP_PORT", 80, 0, 65535), host, () => console.log("Collecting HTTP on", http.address()));
https.listen(envInt("HTTPS_PORT", 443, 0, 65535), host, () =>
  console.log("Collecting HTTPS on", https.address(), intercept ? "with interception" : "(host names only)"));

const maxEvents = envInt("MAX_EVENTS", 1_000_000, 1000);
function clearOld(): void {
  try {
    const newest = (db.prepare("SELECT MAX(id) AS id FROM events").get() as { id: number | null }).id ?? 0;
    const old = db.prepare("DELETE FROM events WHERE id IN (SELECT id FROM events WHERE ts < ? OR id <= ? LIMIT 2000)");
    const { changes } = old.run(Date.now() - readSettings(db).retentionDays * 86_400_000, newest - maxEvents);
    // Small steps with pauses, so the other services never wait long for the database.
    setTimeout(clearOld, changes ? 100 : 10 * 60_000);
  } catch (err) {
    console.error("Clearing old records:", (err as Error).message);
    setTimeout(clearOld, 60_000);
  }
}
clearOld();
onShutdown(() => { http.close(); https.close(); });
