import { afterAll, beforeAll, expect, test } from "bun:test";
import { link, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkModelsAreRead,
  dropModels,
  fetchManifest,
  getReadyModels,
  getUnreadModels,
  modelTasks,
  syncModels,
} from "./models";
import { loadSettings, saveSettings } from "./settings";

const requests: string[] = [];

/** One piece at a time; `null` is silence that never ends. */
function slowly(pieces: (string | null)[]): Response {
  return new Response(
    new ReadableStream({
      async start(controller) {
        for (const piece of pieces) {
          if (piece === null) return;
          controller.enqueue(new TextEncoder().encode(piece));
          await Bun.sleep(100);
        }
        controller.close();
      },
    }),
  );
}
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(req) {
    const { pathname } = new URL(req.url);
    requests.push(pathname);
    if (pathname === "/gone") return new Response(null, { status: 403 });
    if (pathname === "/v2") return new Response("a newer one!");
    if (pathname === "/stalls") return slowly(["from the ", null]);
    // Longer than the stall limit as a whole, never silent for that long.
    if (pathname === "/slow") return slowly([..."from the net"]);
    return new Response("from the net");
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

/** Everything in the folder that starts with `name`, by content. */
async function contents(name: string): Promise<string[]> {
  const names = (await readdir(read)).filter((entry) => entry.startsWith(name));
  return Promise.all(names.sort().map((entry) => readFile(join(read, entry), "utf8")));
}

test("a file this app downloaded is replaced only once the new one is there", async () => {
  await syncModels("servers", [lora("ours", "from the net")]);
  const next = lora("ours", "second version", "/gone");
  await syncModels("servers", [next]);
  expect(await contents("ours")).toEqual(["from the net"]);
  expect(getReadyModels()).not.toContain("loras/ours");

  // Back to what is there: nothing has to be fetched again.
  const sofar = requests.length;
  await syncModels("servers", [lora("ours", "from the net")]);
  expect(requests.length).toBe(sofar);
  expect(getReadyModels()).toContain("loras/ours");
});

test("a new version of a downloaded file leaves no copies", async () => {
  await writeFile(join(other, "update"), "version two!");
  await syncModels("servers", [lora("update", "from the net")]);
  await rm(join(other, "update"));
  await writeFile(join(other, "update"), "a second one");
  await syncModels("servers", [lora("update", "a second one")]);
  expect(await contents("update")).toEqual(["a second one"]);
});

test("a failed download leaves the user's file where it was", async () => {
  await writeFile(join(read, "kept"), "made by hand");
  await syncModels("servers", [lora("kept", "from the net", "/gone")]);
  expect(await readdir(read).then((names) => names.filter((n) => n.startsWith("kept")))).toEqual([
    "kept",
  ]);
  expect(await contents("kept")).toEqual(["made by hand"]);
});

test("a user's file that once matched, or was changed since, is never deleted", async () => {
  // Put there by hand, and found to be what the server wants.
  await writeFile(join(read, "matched"), "version one");
  await syncModels("servers", [lora("matched", "version one")]);
  await syncModels("servers", [lora("matched", "from the net")]);
  expect(await contents("matched")).toEqual(["from the net", "version one"]);

  // Downloaded by this app, then replaced by the user.
  await syncModels("servers", [lora("retrained", "from the net")]);
  await writeFile(join(read, "retrained"), "only copy of my work");
  await syncModels("servers", [lora("retrained", "a newer one!", "/v2")]);
  expect(await contents("retrained")).toEqual(["a newer one!", "only copy of my work"]);
});

test("a file listed by an older version of the app is not deleted", async () => {
  await writeFile(join(read, "older"), "version one");
  const { mtimeMs } = await stat(join(read, "older"));
  const ledger = join(read, "..", ".preset-models.json");
  const entries = JSON.parse(await readFile(ledger, "utf8")) as Record<string, unknown>;
  entries["loras/older"] = { sha256: sha256("version one"), mtimeMs };
  await writeFile(ledger, JSON.stringify(entries));

  await syncModels("servers", [lora("older", "from the net")]);
  expect(await contents("older")).toEqual(["from the net", "version one"]);
});

test("a leftover partial file is not written into", async () => {
  const original = join(other, "original");
  await writeFile(original, "the user's original, longer");
  await link(original, join(read, "leftover.part"));
  await syncModels("servers", [lora("leftover", "from the net")]);
  expect(await contents("leftover")).toEqual(["from the net"]);
  expect(await readFile(original, "utf8")).toBe("the user's original, longer");
});

test("a download is cut when nothing arrives, not for taking long", async () => {
  await syncModels("servers", [lora("slow", "from the net", "/slow")]);
  expect(await contents("slow")).toEqual(["from the net"]);

  await syncModels("servers", [lora("stalls", "from the net", "/stalls")]);
  expect(modelTasks()[0]?.reason).toContain("nothing arrived for");
  expect(await contents("stalls")).toEqual([]);
}, 10_000);

test("requests made during a sync become one more, not one each", async () => {
  requests.length = 0;
  const wanted = [lora("queued", "from the net", "/gone")];
  await Promise.all(Array.from({ length: 10 }, () => syncModels("servers", wanted)));
  expect(requests.length).toBeLessThanOrEqual(2);
});

test("model names Windows cannot hold are left out of a manifest", async () => {
  const names = ["nul", "CON.safetensors", "a:b", "what?", "dot.", "fine (fp8) 日本語.safetensors"];
  const jobs = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () =>
      Response.json({
        presets: [{ id: "p", name: "P", models: names.map((name) => lora(name, "x")) }],
      }),
  });
  const manifest = await fetchManifest({
    name: "s",
    url: `http://127.0.0.1:${jobs.port}`,
    hostId: "h",
    secret: "x",
  });
  await jobs.stop(true);
  expect(manifest?.presets[0]?.models.map((model) => model.filename)).toEqual([names.at(-1)!]);
});

test("a deeper folder is taken when every part of it is a plain name", async () => {
  const good = ["loras", "Some/model/unet", "a/b/c/d/e/f/g/h"];
  const bad = ["../x", "a/../b", "a/./b", "/a", "a/", "a//b", "C:/a", "a\\b", "a/nul", "a/b.", ""];
  bad.push(
    "a/ ",
    "a/b ",
    "a/NUL.x/b",
    "a/com1",
    "a/COM¹",
    "a/CONIN$",
    "\\\\host\\share",
    "a/b:c",
    "a/\0",
  );
  bad.push("a/b/c/d/e/f/g/h/i", `${"a".repeat(150)}/${"b".repeat(60)}`);
  const models = [...good, ...bad].map((dest) => ({ ...lora("x", "x"), dest }));
  const jobs = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => Response.json({ presets: [{ id: "p", name: "p", models }] }),
  });
  const url = `http://127.0.0.1:${jobs.port}`;
  const manifest = await fetchManifest({ name: "s", url, hostId: "h", secret: "x" });
  await jobs.stop(true);
  expect(manifest?.presets[0]?.models.map((model) => model.dest)).toEqual(good);
});

test("files of one name in different folders are kept apart", async () => {
  const dests = ["Nested/one/unet", "Nested/one/vae", "Nested/two/vae"];
  const models = dests.map((dest) => ({ ...lora("model.safetensors", dest), dest }));
  const config = { ...lora("config.json", "from the net"), dest: dests[0]! };
  for (const { dest } of models) {
    await mkdir(join(other, "..", dest), { recursive: true });
    await writeFile(join(other, "..", dest, "model.safetensors"), dest);
  }
  await syncModels("servers", [...models, config]);

  const root = join(read, "..");
  for (const dest of dests) {
    expect(await readFile(join(root, dest, "model.safetensors"), "utf8")).toBe(dest);
  }
  expect(await readFile(join(root, dests[0]!, "config.json"), "utf8")).toBe("from the net");

  // As ComfyUI on Windows lists them.
  const listed = ["one\\unet\\model.safetensors", "one\\vae\\model.safetensors"];
  const comfy = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) =>
      new URL(req.url).pathname === "/models/Nested"
        ? Response.json(listed)
        : new Response(null, { status: 404 }),
  });
  await checkModelsAreRead(`http://127.0.0.1:${comfy.port}`);
  await comfy.stop(true);
  expect(getReadyModels().filter((key) => key.startsWith("Nested/"))).toEqual([
    "Nested/one/unet/config.json",
    "Nested/one/unet/model.safetensors",
    "Nested/one/vae/model.safetensors",
  ]);
  expect(getUnreadModels()).toContain("Nested/two/vae/model.safetensors");
});

test("a model that ComfyUI lists by its folder only is not taken for unread", async () => {
  const model = { ...lora("model.safetensors", "from the net"), dest: "diffusers/some/unet" };
  await syncModels("servers", [model]);
  const comfy = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json([]) });
  await checkModelsAreRead(`http://127.0.0.1:${comfy.port}`);
  await comfy.stop(true);
  expect(getReadyModels()).toContain("diffusers/some/unet/model.safetensors");
});

test("a path as long as they come does not hold up the other models", async () => {
  const long = {
    ...lora("n".repeat(120), "from the net"),
    dest: `${"d".repeat(99)}/${"e".repeat(99)}`,
  };
  const plain = lora("after-long", "from the net");
  await syncModels("servers", [long, plain]);
  expect(getReadyModels()).toContain("loras/after-long");
  // Windows may refuse it, and then it has to say so.
  const failed = modelTasks().map(({ key, state }) => [key, state]);
  if (failed.length > 0) expect(failed).toEqual([[`${long.dest}/${long.filename}`, "failed"]]);
  else expect(getReadyModels()).toContain(`${long.dest}/${long.filename}`);
});

test.skipIf(process.platform === "win32")(
  "a download that does not fit on the disk replaces nothing",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "short-disk-"));
    // Past the limit a write fails like on a full disk, instead of ending the process.
    const child = Bun.spawn(
      [
        "bash",
        "-c",
        `trap '' XFSZ; ulimit -f 1000; exec "$0" "$@"`,
        process.execPath,
        join(import.meta.dir, "../test/short-disk.ts"),
        root,
      ],
      { stdout: "pipe", stderr: "ignore" },
    );
    const output = await new Response(child.stdout).text();
    const { sizes, ready, tasks } = JSON.parse(/^RESULT (.*)$/m.exec(output)![1]!);
    expect(sizes).toEqual([["a", 1000]]);
    expect(ready).toEqual([]);
    expect(tasks[0].state).toBe("failed");
  },
  20_000,
);

test("a model larger than the free space is not begun", async () => {
  requests.length = 0;
  await syncModels("servers", [{ ...lora("huge", "x"), sizeBytes: 2 ** 50 }]);
  expect(modelTasks()[0]?.reason).toContain("free");
  expect(requests).toEqual([]);
});

test("a model nobody wants any more is not downloaded on", async () => {
  await syncModels("servers", []);
  requests.length = 0;
  const sync = syncModels("environment", [
    lora("dropped", "from the net", "/slow"),
    lora("after", "from the net"),
  ]);
  while (requests.length === 0) await Bun.sleep(10);
  dropModels("environment");
  await sync;
  expect(requests).toEqual(["/slow"]);
  expect(modelTasks()).toEqual([]);
  expect(await contents("dropped")).toEqual([]);

  await syncModels("servers", []);
  expect(requests).toEqual(["/slow"]);
});

test("a finished download is cleared away when the old version is wanted again", async () => {
  await writeFile(join(read, "back"), "version one");
  await writeFile(join(read, "back.part-done"), "from the net");
  await syncModels("servers", [lora("back", "version one")]);
  expect(await contents("back")).toEqual(["version one"]);
});
