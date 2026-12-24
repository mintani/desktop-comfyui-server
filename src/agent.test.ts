import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pauseUntil } from "./accepting";
import { reloadAgent } from "./agent";
import { saveSettings } from "./settings";
import type { UpstreamServer } from "./upstream";

// Beats come every 50 ms here (test/setup.ts) and the regular sync every 10
// minutes, so any manifest after the first was asked for because of a version.

const settle = () => Bun.sleep(400);

/** What the server says its manifest is, in a heartbeat and in the manifest. */
let announced: string | undefined;
let inManifest: () => string | undefined;
let respond: () => Promise<Response> | Response;
let beats = 0;
/** What the last heartbeat said. */
let lastBeat: { accepting?: boolean; disks?: unknown; modelFailures?: unknown } = {};
let manifests = 0;
let server: ReturnType<typeof Bun.serve>;

async function until(look: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!look()) {
    if (Date.now() > deadline) throw new Error("waited too long");
    await Bun.sleep(5);
  }
}

beforeEach(() => {
  announced = "v1";
  inManifest = () => announced;
  respond = () => Response.json({ version: inManifest(), presets: [] });
  beats = 0;
  manifests = 0;
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname.endsWith("/heartbeat")) {
        lastBeat = (await req.json()) as typeof lastBeat;
        beats += 1;
        return Response.json({ pendingJobs: 0, manifestVersion: announced });
      }
      if (pathname.endsWith("/manifest")) {
        manifests += 1;
        return respond();
      }
      return new Response(null, { status: 204 });
    },
  });
});

afterEach(async () => {
  await saveSettings({ pauseUntil: null, comfyDir: "" });
  await reloadAgent([]);
  await server.stop(true);
});

function start(): Promise<void> {
  const upstream: UpstreamServer = {
    name: "test",
    url: `http://127.0.0.1:${server.port}`,
    hostId: crypto.randomUUID(),
    secret: "secret",
  };
  return reloadAgent([upstream]);
}

test("a manifest is fetched once for each version", async () => {
  await start();
  await settle();
  expect(beats).toBeGreaterThan(3);
  expect(manifests).toBe(1);

  announced = "v2";
  await settle();
  expect(manifests).toBe(2);
});

test("a server that gives no version is asked at the start only", async () => {
  announced = undefined;
  await start();
  await settle();
  expect(beats).toBeGreaterThan(3);
  expect(manifests).toBe(1);
});

test("a version only the heartbeat gives is followed too", async () => {
  inManifest = () => undefined;
  await start();
  await settle();
  const before = manifests;
  announced = "v2";
  await settle();
  expect(manifests).toBe(before + 1);
});

test("a failed fetch is tried again after a later heartbeat, until it works", async () => {
  await start();
  await settle();

  const works = respond;
  respond = () => new Response(null, { status: 500 });
  announced = "v2";
  await until(() => manifests >= 4);
  respond = works;
  const failed = manifests;
  await settle();
  expect(manifests).toBe(failed + 1);
});

test("a version that changes during a fetch is fetched after it, one at a time", async () => {
  await start();
  await settle();

  const works = respond;
  let finish = () => {};
  respond = () =>
    new Promise((resolve) => {
      finish = () => resolve(Response.json({ version: "v2", presets: [] }));
    });
  announced = "v2";
  await until(() => manifests === 2);
  announced = "v3";
  await settle();
  expect(manifests).toBe(2);

  respond = works;
  finish();
  await settle();
  expect(manifests).toBe(3);
});

test("a heartbeat says when jobs are held back, and when they are taken again", async () => {
  await start();
  await until(() => lastBeat.accepting === true);

  await saveSettings({ pauseUntil: pauseUntil(10) });
  await until(() => lastBeat.accepting === false);

  await saveSettings({ pauseUntil: null });
  await until(() => lastBeat.accepting === true);
});

test("a heartbeat says how much room is left, and not where", async () => {
  await start();
  await until(() => Array.isArray(lastBeat.disks));
  expect(lastBeat.disks).toEqual([]);

  await saveSettings({ comfyDir: await mkdtemp(join(tmpdir(), "comfy-")) });
  await until(() => Array.isArray(lastBeat.disks) && lastBeat.disks.length > 0);
  expect(lastBeat.disks).toEqual([
    { uses: ["models", "outputs"], total: expect.any(Number), free: expect.any(Number) },
  ]);
});

test("a heartbeat says why a model of this server is missing", async () => {
  await saveSettings({ comfyDir: await mkdtemp(join(tmpdir(), "comfy-")) });
  const model = {
    filename: "page.safetensors",
    dest: "loras",
    url: `http://127.0.0.1:${server.port}/page`,
    sha256: "a".repeat(64),
    sizeBytes: 10,
  };
  respond = () =>
    Response.json({ version: "v1", presets: [{ id: "p", name: "P", models: [model] }] });
  await start();
  // The server answers every other path with an empty 204.
  await until(() => Array.isArray(lastBeat.modelFailures) && lastBeat.modelFailures.length > 0);
  expect(lastBeat.modelFailures).toEqual([
    {
      model: "loras/page.safetensors",
      code: expect.any(String),
      message: expect.any(String),
      at: expect.any(Number),
    },
  ]);
});
