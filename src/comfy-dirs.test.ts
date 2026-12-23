import { expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { knownModelsDirs, modelsDirFor } from "./comfy-dirs";
import { EMPTY_SETTINGS } from "./settings";

test("in the portable bundle, models go where ComfyUI reads them", async () => {
  const comfyDir = await mkdtemp(join(tmpdir(), "portable-"));
  const inside = join(comfyDir, "ComfyUI", "models");
  const plain = join(comfyDir, "models");
  await mkdir(inside, { recursive: true });
  await mkdir(plain);
  const own = { ...EMPTY_SETTINGS, comfyDir };

  // A plain install that happens to have a ComfyUI folder in it.
  expect(modelsDirFor(own)).toBe(plain);

  await writeFile(join(comfyDir, "ComfyUI", "main.py"), "");
  expect(modelsDirFor(own)).toBe(inside);
  expect(knownModelsDirs(own)).toEqual(expect.arrayContaining([inside, plain]));

  const managed = { ...own.environment, mode: "managed" as const };
  expect(modelsDirFor({ ...own, environment: managed })).toBe(inside);
  // A folder chosen on the page comes before any of them.
  expect(modelsDirFor({ ...own, environment: { ...managed, modelsDir: plain } })).toBe(plain);

  process.env.COMFY_MODELS_DIR = plain;
  try {
    expect(modelsDirFor(own)).toBe(plain);
  } finally {
    delete process.env.COMFY_MODELS_DIR;
  }
});
