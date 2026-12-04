/** Compiled by test/server/app.test.ts: serves the admin API and app the way `forge up` does. */
import { openState } from "../../src/core/db";
import { startAdminServer } from "../../src/server/admin";

const home = process.argv[2]!;
const server = startAdminServer({ db: openState(home), home, owners: [], sandboxes: 1 }, 0);
console.log(server.url);
