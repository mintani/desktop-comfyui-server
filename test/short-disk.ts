/**
 * Run by `models.test.ts` where files cannot grow past a few KB, as on a full
 * disk: update a model to a version that does not fit, and print what is left.
 */

import { mkdir, readdir, stat } from "node:fs/promises";
import { join } from "node:path";

const root = process.argv[2]!;
process.env.DATA_DIR = join(root, "data");
const { getReadyModels, modelTasks, syncModels } = await import("../src/models");
const { saveSettings } = await import("../src/settings");

const comfyDir = join(root, "comfy");
await mkdir(join(comfyDir, "models"), { recursive: true });
await mkdir(process.env.DATA_DIR, { recursive: true });
await saveSettings({ comfyDir });

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: (req) => new Response("x".repeat(Number(new URL(req.url).pathname.slice(1)))),
});
const model = (size: number) => ({
  dest: "loras",
  filename: "a",
  url: `http://127.0.0.1:${server.port}/${size}`,
  sha256: new Bun.CryptoHasher("sha256").update("x".repeat(size)).digest("hex"),
  sizeBytes: size,
});

await syncModels("servers", [model(1000)]);
await syncModels("servers", [model(3_000_000)]);
const folder = join(comfyDir, "models", "loras");
const sizes = await Promise.all(
  (await readdir(folder)).map(async (name) => [name, (await stat(join(folder, name))).size]),
);
console.log(`RESULT ${JSON.stringify({ sizes, ready: getReadyModels(), tasks: modelTasks() })}`);
process.exit(0);
