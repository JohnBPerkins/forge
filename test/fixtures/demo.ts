/**
 * A local demo of the app on sample data, for looking at the main window
 * without a validator: `bun test/fixtures/demo.ts [port]`. The data and the
 * server are in sample-forge.ts, which the browser tests start too.
 */
import { startSampleForge } from "./sample-forge";

const forge = await startSampleForge(Number(process.argv[2] ?? 7499));
console.log(`demo on ${forge.url} (home ${forge.home})`);
