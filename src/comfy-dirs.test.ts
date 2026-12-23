import { expect, test } from "bun:test";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { knownModelsDirs, modelsDirFor } from "./comfy-dirs";
import { EMPTY_SETTINGS } from "./settings";

test("the portable bundle's own models folder is found", async () => {
  const comfyDir = await mkdtemp(join(tmpdir(), "portable-"));
  const inside = join(comfyDir, "ComfyUI", "models");
  await mkdir(inside, { recursive: true });
  const own = { ...EMPTY_SETTINGS, comfyDir };
  const managed = { ...own, environment: { ...own.environment, mode: "managed" as const } };

  expect(modelsDirFor(own)).toBe(inside);
  expect(modelsDirFor(managed)).toBe(inside);

  // Where earlier versions downloaded to: still used, and both are known.
  const plain = join(comfyDir, "models");
  await mkdir(plain);
  expect(modelsDirFor(own)).toBe(plain);
  expect(knownModelsDirs(own)).toEqual(expect.arrayContaining([inside, plain]));
});
