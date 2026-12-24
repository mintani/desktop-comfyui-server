import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diskSpace, measureDrives } from "./disk-space";
import { EMPTY_SETTINGS } from "./settings";

const spies: { mockRestore(): void }[] = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

type Drive = { dev: number; blocks: number; bavail: number };

/** Drives by the start of a path, with blocks of 1000 bytes. */
function mount(drives: Record<string, Drive>): void {
  const at = (path: unknown) => {
    const found = Object.entries(drives).find(([start]) => String(path).includes(start));
    if (!found) throw new Error("no such drive");
    return found[1];
  };
  spies.push(
    spyOn(fs, "stat").mockImplementation((async (path: unknown) => at(path)) as never),
    spyOn(fs, "statfs").mockImplementation((async (path: unknown) => ({
      ...at(path),
      bsize: 1000,
    })) as never),
  );
}

test("folders on one drive are one entry", async () => {
  mount({ disk: { dev: 1, blocks: 50, bavail: 20 } });
  expect(await measureDrives({ models: "/disk/models", outputs: "/disk/output" })).toEqual([
    { uses: ["models", "outputs"], total: 50_000, free: 20_000 },
  ]);
});

test("folders on two drives are two entries, with no path in them", async () => {
  mount({ big: { dev: 1, blocks: 50, bavail: 20 }, small: { dev: 2, blocks: 9, bavail: 3 } });
  expect(await measureDrives({ models: "/big/models", outputs: "/small/output" })).toEqual([
    { uses: ["models"], total: 50_000, free: 20_000 },
    { uses: ["outputs"], total: 9000, free: 3000 },
  ]);
});

test("a drive that is not there, or not chosen, is left out", async () => {
  mount({ small: { dev: 2, blocks: 9, bavail: 3 } });
  const outputs = [{ uses: ["outputs"], total: 9000, free: 3000 }] as never;
  expect(await measureDrives({ models: "/gone/models", outputs: "/small/output" })).toEqual(
    outputs,
  );
  expect(await measureDrives({ models: "", outputs: "/small/output" })).toEqual(outputs);
});

test("a folder that is still to be made is on the drive of its parent", async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), "disk-"));
  const [entry, ...others] = await measureDrives({
    models: join(dir, "not", "yet", "models"),
    outputs: dir,
  });
  expect(others).toEqual([]);
  expect(entry?.uses).toEqual(["models", "outputs"]);
  expect(entry?.total).toBeGreaterThan(0);
  expect(entry?.free).toBeLessThanOrEqual(entry?.total ?? 0);
});

test("nothing is known without a ComfyUI folder", async () => {
  expect(await diskSpace({ ...EMPTY_SETTINGS, comfyDir: "" })).toEqual([]);
});
