import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelTasks, syncModels } from "./models";
import { loadSettings, saveSettings } from "./settings";

// A piece is 1 MB here (test/setup.ts).
const MB = 1024 * 1024;

const sha256 = (data: Uint8Array) => new Bun.CryptoHasher("sha256").update(data).digest("hex");
/** Different at every position a piece could be put in by mistake. */
const content = Buffer.from(Uint32Array.from({ length: (3 * MB + 400) / 4 }, (_, i) => i).buffer);

let comfyDir: string;
let before: Awaited<ReturnType<typeof loadSettings>>;
let server: ReturnType<typeof Bun.serve> | null = null;

beforeAll(async () => {
  before = await loadSettings();
  comfyDir = await mkdtemp(join(tmpdir(), "download-"));
  await saveSettings({ comfyDir });
});
afterEach(() => server?.stop(true));
afterAll(async () => {
  await saveSettings(before);
  await rm(comfyDir, { recursive: true, force: true });
});

function serve(fetch: (req: Request) => Response | Promise<Response>): void {
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch });
}

const place = (filename: string) => join(comfyDir, "models", "loras", filename);
const download = (filename: string, sha: string, sizeBytes: number) =>
  syncModels("servers", [
    {
      dest: "loras",
      filename,
      url: `http://127.0.0.1:${server!.port}/start`,
      sha256: sha,
      sizeBytes,
    },
  ]);

function rangeOf(req: Request): [number, number] {
  const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.get("range") ?? "")!;
  return [Number(from), Number(to)];
}

function piece(body: Uint8Array<ArrayBuffer>, from: number, to: number, total: number): Response {
  const headers = { "Content-Range": `bytes ${from}-${to}/${total}` };
  return new Response(body, { status: 206, headers });
}

test("a model comes in pieces, and a link that expires on the way is asked for again", async () => {
  const asked: string[] = [];
  let links = 0;
  serve((req) => {
    const { pathname } = new URL(req.url);
    const [from, to] = rangeOf(req);
    asked.push(`${pathname} ${from}`);
    if (pathname === "/start") return Response.redirect(`/link${(links += 1)}`, 302);
    if (pathname === "/link1" && from >= 2 * MB) return new Response(null, { status: 403 });
    return piece(content.subarray(from, to + 1), from, to, content.length);
  });

  await download("pieces.bin", sha256(content), content.length);
  expect(modelTasks()).toEqual([]);
  expect((await readFile(place("pieces.bin"))).equals(content)).toBe(true);
  expect(asked).toEqual([
    "/start 0",
    "/link1 0",
    `/link1 ${MB}`,
    `/link1 ${2 * MB}`,
    `/start ${2 * MB}`,
    `/link2 ${2 * MB}`,
    `/link2 ${3 * MB}`,
  ]);
});

test("a server without pieces sends the whole model at once", async () => {
  serve(() => new Response(content));
  await download("whole.bin", sha256(content), content.length);
  expect((await readFile(place("whole.bin"))).equals(content)).toBe(true);
});

test("a file of another size is given up on at once, and not received any further", async () => {
  let closed = false;
  serve((req) => {
    req.signal.addEventListener("abort", () => (closed = true));
    const endless = new ReadableStream({
      async pull(controller) {
        await Bun.sleep(5);
        controller.enqueue(new Uint8Array(1000));
      },
    });
    const headers = { "Content-Range": `bytes 0-${MB - 1}/${9 * MB}` };
    return new Response(endless, { status: 206, headers });
  });

  await download("other-size.bin", sha256(content), content.length);
  expect(modelTasks()[0]?.reason).toContain("size mismatch");
  for (let tries = 0; !closed && tries < 200; tries += 1) await Bun.sleep(10);
  expect(closed).toBe(true);
});

test("a large model is not held in memory while it is written", async () => {
  const size = 400 * MB;
  const zeros = new Uint8Array(MB);
  const hasher = new Bun.CryptoHasher("sha256");
  for (let at = 0; at < size; at += MB) hasher.update(zeros);
  serve((req) => {
    const [from, to] = rangeOf(req);
    return piece(zeros.subarray(0, to - from + 1), from, to, size);
  });

  const start = process.memoryUsage.rss();
  let most = start;
  const watch = setInterval(() => (most = Math.max(most, process.memoryUsage.rss())), 5);
  try {
    await download("large.bin", hasher.digest("hex"), size);
  } finally {
    clearInterval(watch);
  }
  expect((await stat(place("large.bin"))).size).toBe(size);
  expect((most - start) / MB).toBeLessThan(150);
}, 60_000);
