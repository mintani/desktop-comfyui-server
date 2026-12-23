import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Read once, when the first module is imported. Keeps tests out of the checkout.
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "comfy-test-"));
