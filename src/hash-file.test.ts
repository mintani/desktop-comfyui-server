import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashFile } from "./hash-file";

const MB = 1024 * 1024;
let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "hash-"));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

const sha256 = (data: Uint8Array) => new Bun.CryptoHasher("sha256").update(data).digest("hex");

test("the hash is the one of the whole file, whatever its size", async () => {
  const path = join(dir, "some");
  for (const size of [0, 1, MB - 1, MB, MB + 1, 3 * MB + 7]) {
    const content = Buffer.alloc(size, "some content ");
    await writeFile(path, content);
    expect(await hashFile(path)).toBe(sha256(content));
  }
});

test("a file that is not there is an error", () => {
  expect(hashFile(join(dir, "gone"))).rejects.toThrow("ENOENT");
});

test("checking a large file again and again takes no more memory", async () => {
  const path = join(dir, "large");
  await writeFile(path, "");
  // Zeros the file system makes up, which is as fast as a file can be read.
  await truncate(path, 1024 * MB);

  await hashFile(path);
  const before = process.memoryUsage.rss();
  let most = before;
  const watch = setInterval(() => (most = Math.max(most, process.memoryUsage.rss())), 5);
  try {
    for (let round = 0; round < 3; round += 1) await hashFile(path);
  } finally {
    clearInterval(watch);
  }
  expect((most - before) / MB).toBeLessThan(100);
}, 60_000);
