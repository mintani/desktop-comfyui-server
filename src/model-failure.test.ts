import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeFailure } from "./model-failure";
import { modelFailures, modelProgress, syncModels } from "./models";
import { loadSettings, saveSettings } from "./settings";

const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
const answers: Record<string, () => Response> = {
  "/gone": () => new Response(null, { status: 403 }),
  "/page": () => new Response("a page about the model"),
  "/other": () => new Response("another"),
  "/good": () => new Response("content"),
};
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: (req) => answers[new URL(req.url).pathname]!(),
});
const model = (filename: string, path: string, content = "content", port = server.port) => ({
  dest: "loras",
  filename,
  url: `http://127.0.0.1:${port}${path}?signature=hidden`,
  sha256: sha256(content),
  sizeBytes: content.length,
});

let before: Awaited<ReturnType<typeof loadSettings>>;
let comfyDir: string;
beforeAll(async () => {
  before = await loadSettings();
  comfyDir = await mkdtemp(join(tmpdir(), "failures-"));
  await saveSettings({ comfyDir });
});
afterAll(async () => {
  await syncModels("servers", []);
  await saveSettings(before);
  await server.stop(true);
  await rm(comfyDir, { recursive: true, force: true });
});

test("each model that failed has its reason, without an address", async () => {
  const wanted = [
    model("gone", "/gone"),
    model("page", "/page"),
    model("other", "/other"),
    model("closed", "/good", "content", 1),
    model("good", "/good"),
  ];
  await syncModels("servers", wanted);

  const failures = modelFailures(wanted);
  expect(failures.map(({ model: key, code }) => [key, code])).toEqual([
    ["loras/gone", "http"],
    ["loras/page", "size"],
    ["loras/other", "hash"],
    ["loras/closed", "connection"],
  ]);
  expect(failures[0]).toEqual({
    model: "loras/gone",
    code: "http",
    message: "download failed: HTTP 403",
    at: expect.any(Number),
  });
  expect(JSON.stringify(failures)).not.toMatch(/127\.0\.0\.1|hidden|failures-/);

  // Another server has no business with it, nor one that wants another version.
  expect(modelFailures([])).toEqual([]);
  expect(modelFailures([model("gone", "/gone", "newer")])).toEqual([]);
});

test("a failure goes when the model is there, and when nobody asks for it", async () => {
  const wanted = [model("late", "/gone"), model("dropped", "/gone")];
  await syncModels("servers", wanted);
  expect(modelFailures(wanted)).toHaveLength(2);

  await syncModels("servers", [model("late", "/good")]);
  expect(modelFailures(wanted)).toEqual([]);
});

test("what is under way is told apart from what waits and what failed", async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  answers["/slow"] = () =>
    new Response(
      new ReadableStream({
        async start(controller) {
          controller.enqueue(new TextEncoder().encode("con"));
          await held;
          controller.enqueue(new TextEncoder().encode("tent"));
          controller.close();
        },
      }),
    );
  const wanted = [model("broken", "/gone"), model("slow", "/slow"), model("next", "/good")];
  const sync = syncModels("servers", wanted);
  while (!modelProgress(wanted).some(({ state }) => state === "downloading")) await Bun.sleep(5);

  // "broken" is first, so by now it has failed or is the one under way.
  while (modelFailures(wanted).length === 0) await Bun.sleep(5);
  await Bun.sleep(50);
  expect(modelProgress(wanted)).toEqual([
    { model: "loras/slow", state: "downloading" },
    { model: "loras/next", state: "waiting" },
  ]);
  expect(modelProgress([wanted[2]!])).toHaveLength(1);
  release();
  await sync;
  expect(modelProgress(wanted)).toEqual([]);
});

test("a file of this machine that is in the way is told by its code only", async () => {
  await mkdir(join(comfyDir, "models"), { recursive: true });
  await writeFile(join(comfyDir, "models", "blocked"), "a file where the folder should be");
  const wanted = [{ ...model("x", "/good"), dest: "blocked" }];
  await syncModels("servers", wanted);
  expect(modelFailures(wanted)).toMatchObject([{ code: "file" }]);
  expect(modelFailures(wanted)[0]?.message).toMatch(/^E[A-Z]+$/);
});

test("the words of the system stay here", async () => {
  const err = await stat(join(tmpdir(), "someone", "private")).catch((e: unknown) => e);
  expect(describeFailure(err)).toEqual({ code: "file", message: "ENOENT" });
  const full = Object.assign(new Error("no space on /home/me"), { code: "ENOSPC" });
  expect(describeFailure(full)).toEqual({ code: "disk-full", message: "ENOSPC" });
  expect(describeFailure(new Error("at /home/me"))).toEqual({ code: "other", message: "" });
});
