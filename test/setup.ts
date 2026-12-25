import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Read once, when the first module is imported. Keeps tests out of the checkout.
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "comfy-test-"));

const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
process.env.COMFY_URL = `http://127.0.0.1:${probe.port}`;
await probe.stop(true);

process.env.MODEL_STALL_MS = "600";
process.env.DOWNLOAD_PIECE_BYTES = String(1024 * 1024);
process.env.HEARTBEAT_INTERVAL_MS = "50";
process.env.POLL_INTERVAL_MS = "50";
process.env.UPLOAD_RETRY_MS = "10";
process.env.UI_PORT = "0";
