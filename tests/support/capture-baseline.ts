// One-off runner used to (re)generate tests/fixtures/stream-transcript-baseline.txt.
// Not part of `npm test` (the test glob only picks up tests/*.test.ts) — run manually
// with `tsx --experimental-test-module-mocks tests/support/capture-baseline.ts` against
// the pre-change source tree whenever the primary scenario's script changes and the
// baseline needs to be recaptured.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { runScenario, serializeTranscript } from "./streamHarness.js";
import { buildPrimaryScenarioEvents } from "./primaryScenario.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const result = await runScenario(buildPrimaryScenarioEvents());
const out = path.join(__dirname, "..", "fixtures", "stream-transcript-baseline.txt");
writeFileSync(out, serializeTranscript(result));
console.log(`wrote ${out}`);
process.exit(0);
