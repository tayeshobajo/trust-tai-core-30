/** Local-only QA fixture; deliberately has no deployed entrypoint. */
import { createDiagnosticFixture } from "../../../../diagnostic-fixture";
export { DIAGNOSTIC_URL, BODY_READ_TIMEOUT_MS, STAGES } from "../../../../diagnostic-fixture";
export const diagnostic = createDiagnosticFixture(3);
