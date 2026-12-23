import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkModelsAreRead,
  getReadyModels,
  getUnreadModels,
  modelTasks,
  syncModels,
} from "./models";
import { loadSettings, saveSettings } from "./settings";

const requests: string[] = [];
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(req) {
    const { pathname } = new URL(req.url);
    requests.push(pathname);
    return pathname === "/gone"
      ? new Response(null, { status: 403 })
      : new Response("from the net");
  },
});

const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
const lora = (filename: string, content: string, path = `/${filename}`) => ({
  dest: "loras",
  filename,
  url: `http://127.0.0.1:${server.port}${path}?signature=hidden`,
  sha256: sha256(content),
  sizeBytes: content.length,
});

let read = "";
let other = "";
let before: Awaited<ReturnType<typeof loadSettings>>;

/** A portable bundle whose models an older version put in the wrong folder. */
beforeAll(async () => {
  before = await loadSettings();
  const comfyDir = await mkdtemp(join(tmpdir(), "portable-"));
  read = join(comfyDir, "ComfyUI", "models", "loras");
  other = join(comfyDir, "models", "loras");
  await mkdir(read, { recursive: true });
  await mkdir(other, { recursive: true });
  await writeFile(join(comfyDir, "ComfyUI", "main.py"), "");
  await saveSettings({ comfyDir });
});
afterAll(async () => {
  await saveSettings(before);
  await server.stop(true);
});

test("a file in the other folder is reused, not downloaded or removed", async () => {
  await writeFile(join(other, "style"), "already here");
  await syncModels("servers", [lora("style", "already here")]);

  expect(await readFile(join(read, "style"), "utf8")).toBe("already here");
  expect(await readFile(join(other, "style"), "utf8")).toBe("already here");
  expect(requests).toEqual([]);
  expect(getReadyModels()).toContain("loras/style");
  expect(modelTasks()).toEqual([]);
});

test("one with the right size but other content is downloaded instead", async () => {
  await writeFile(join(other, "fake"), "FROM THE NET");
  await syncModels("servers", [lora("fake", "from the net")]);

  expect(await readFile(join(read, "fake"), "utf8")).toBe("from the net");
  expect(await readFile(join(other, "fake"), "utf8")).toBe("FROM THE NET");
  expect(requests).toEqual(["/fake"]);
});

test("the user's own file of the same name is kept", async () => {
  await writeFile(join(read, "mine"), "made by hand");
  await syncModels("servers", [lora("mine", "from the net")]);

  expect(await readFile(join(read, "mine"), "utf8")).toBe("from the net");
  const kept = (await readdir(read)).find((name) => name.startsWith("mine.replaced-"));
  expect(await readFile(join(read, kept!), "utf8")).toBe("made by hand");
});

test("a failure is listed with its reason and without the link", async () => {
  await syncModels("servers", [lora("lost", "from the net", "/gone")]);
  expect(modelTasks()).toEqual([
    {
      key: "loras/lost",
      state: "failed",
      bytes: 12,
      received: 0,
      reason: "download failed: HTTP 403",
    },
  ]);
  expect(await stat(join(read, "lost")).catch(() => null)).toBeNull();
});

test("a file ComfyUI does not list is not reported as ready", async () => {
  await writeFile(join(read, "seen.safetensors"), "abc");
  await syncModels("servers", [lora("seen.safetensors", "abc")]);
  let listed: string[] | null = [];
  const comfy = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => (listed ? Response.json(listed) : new Response(null, { status: 404 })),
  });
  const url = `http://127.0.0.1:${comfy.port}`;

  await checkModelsAreRead(url);
  expect(getReadyModels()).not.toContain("loras/seen.safetensors");
  expect(getUnreadModels()).toEqual(["loras/seen.safetensors"]);
  // Not judged: ComfyUI's lists hold no file of this kind.
  expect(getReadyModels()).toContain("loras/style");

  listed = ["seen.safetensors"];
  await checkModelsAreRead(url);
  expect(getReadyModels()).toContain("loras/seen.safetensors");

  // No such list, or no ComfyUI: as if nobody had asked.
  listed = null;
  await checkModelsAreRead(url);
  await comfy.stop(true);
  await checkModelsAreRead(url);
  expect(getReadyModels()).toContain("loras/seen.safetensors");
});
