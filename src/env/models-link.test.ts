import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linkModels } from "./build";
import { envPath, pruneEnvs, removeEnv } from "./store";

async function makeEnv(dir: string) {
  const env = { dir, lockId: "", target: "" };
  await mkdir(envPath(env, "ComfyUI"), { recursive: true });
  await writeFile(envPath(env, "ComfyUI", "main.py"), "");
  return env;
}

async function userModels() {
  const dir = await mkdtemp(join(tmpdir(), "models-"));
  await mkdir(join(dir, "loras"));
  const file = join(dir, "loras", "mine.safetensors");
  await writeFile(file, "mine");
  return { dir, file };
}

test("deleting an environment leaves the user's models alone", async () => {
  const env = await makeEnv("0123456789ab-linked");
  const models = await userModels();
  await linkModels(env, models.dir);
  expect(existsSync(envPath(env, "ComfyUI", "models", "loras", "mine.safetensors"))).toBe(true);

  await pruneEnvs({ current: null, previous: null, rejected: null });
  expect(existsSync(envPath(env))).toBe(false);
  expect(existsSync(models.file)).toBe(true);
});

test("the link follows a changed setting", async () => {
  const env = await makeEnv("moved");
  const [before, after] = [await userModels(), await userModels()];
  await linkModels(env, before.dir);
  await writeFile(join(after.dir, "new"), "");
  await linkModels(env, after.dir);
  expect(existsSync(envPath(env, "ComfyUI", "models", "new"))).toBe(true);
  expect(existsSync(before.file)).toBe(true);
});

test("a models folder that is not a link is never deleted", async () => {
  const env = await makeEnv("folder");
  await mkdir(envPath(env, "ComfyUI", "models"));
  await expect(removeEnv(env)).rejects.toThrow("not a link");
  expect(existsSync(envPath(env, "ComfyUI", "models"))).toBe(true);
});

test("a folder that is not there is said to be missing", async () => {
  const env = await makeEnv("typo");
  await expect(linkModels(env, join(tmpdir(), "no-such-folder"))).rejects.toThrow("no such");
});

test("only folders this app named are cleared away", async () => {
  const foreign = await makeEnv("my-conda-env");
  const leftover = await makeEnv("0123456789ab-m1abc2de");
  await pruneEnvs({ current: null, previous: null, rejected: null });
  expect(existsSync(envPath(foreign))).toBe(true);
  expect(existsSync(envPath(leftover))).toBe(false);
});

// A stand-in for a network folder, which a Windows junction cannot reach.
const canLock = process.platform !== "win32" && process.getuid?.() !== 0;
test.skipIf(!canLock)(
  "a link that cannot be read through is refused, with the reason",
  async () => {
    const env = await makeEnv("unreadable");
    const models = await userModels();
    await chmod(models.dir, 0o000);
    try {
      await expect(linkModels(env, models.dir)).rejects.toThrow("cannot be read through a link");
      expect(existsSync(envPath(env, "ComfyUI", "models"))).toBe(false);
    } finally {
      await chmod(models.dir, 0o700);
    }
  },
);
