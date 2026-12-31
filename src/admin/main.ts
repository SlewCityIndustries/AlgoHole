import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { dataDir, env, envInt, onShutdown } from "../shared/config.ts";
import { openDb } from "../shared/db.ts";
import { createAdminApp } from "./app.ts";
import { AdminPassword, DEFAULT_PASSWORD } from "./password.ts";

const db = openDb();

/** The password to start with. It no longer counts once it has been changed on the admin page. */
function initialPassword(): string {
  const given = env("ADMIN_TOKEN");
  if (given && given.length < 12) throw new Error("ADMIN_TOKEN must have at least 12 characters");
  if (given) return given;
  // Earlier versions made up a password. Installations that have one keep it.
  const file = join(dataDir(), "admin-token");
  return existsSync(file) ? readFileSync(file, "utf8").trim() : DEFAULT_PASSWORD;
}

const password = new AdminPassword(db, initialPassword());
if (password.changed) console.log("Admin password: the one set on the admin page");
else if (env("ADMIN_TOKEN")) console.log("Admin password: ADMIN_TOKEN from .env");
else console.log(`Admin password: ${initialPassword()}${password.isDefault ? "   <- everybody knows this one, change it under Settings" : ""}`);

const app = createAdminApp({ db, password, caFile: join(dataDir(), "ca.crt") });
const server = serve({ fetch: app.fetch, port: envInt("ADMIN_PORT", 8403, 0, 65535), hostname: env("ADMIN_BIND", "0.0.0.0") },
  ({ port }) => console.log(`Admin page on port ${port}`));
onShutdown(() => server.close());
