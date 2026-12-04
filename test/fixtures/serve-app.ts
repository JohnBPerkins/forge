/** Compiled by test/server/app.test.ts: serves the admin API and app the way `forge up` does. */
import { openState } from "../../src/core/db";
import { startAdminServer } from "../../src/server/admin";

const server = startAdminServer({ db: openState(process.argv[2]!), owners: [] }, 0);
console.log(server.url);
