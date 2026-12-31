// For a forgotten password: goes back to ADMIN_TOKEN, or "AlgoHole" without one.
//   docker compose exec admin node src/admin/reset-password.ts && docker compose restart admin
import { rmSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "../shared/config.ts";
import { openDb } from "../shared/db.ts";
import { AdminPassword } from "./password.ts";

AdminPassword.reset(openDb());
rmSync(join(dataDir(), "admin-token"), { force: true });   // earlier versions kept a made-up password here
console.log('The admin password is ADMIN_TOKEN from .env again, or "AlgoHole" if that is empty. Restart the admin service now.');
