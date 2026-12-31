// Container health check: does the DNS server answer?
import { Resolver } from "node:dns/promises";
import { envInt } from "../shared/config.ts";
import { HEALTH_NAME } from "./server.ts";

const resolver = new Resolver({ timeout: 2000, tries: 1 });
resolver.setServers([`127.0.0.1:${envInt("DNS_PORT", 53)}`]);
resolver.resolve4(HEALTH_NAME).then(() => process.exit(0), () => process.exit(1));
