/** Putting a lock on disk, and checking later that it is still what is there. */

import { existsSync } from "node:fs";
import { cp, lstat, mkdir, readFile, readdir, symlink, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { firstChanged, hashFiles, treeDigest, writeFiles } from "./archive";
import { downloadSource } from "./github";
import { lockId, parseLock } from "./schema";
import { PATHS, envPath, readEnvState, removeEnv } from "./store";
import { uv } from "./uv";
import type { FileHashes, SourceFiles } from "./archive";
import type { Lock, LockedPackage } from "./schema";
import type { EnvState, InstalledEnv } from "./store";

/** Folder under the environment to the hashes of what was unpacked there. */
type Manifest = Record<string, FileHashes>;

export function pythonPath(env: Pick<InstalledEnv, "dir">): string {
  return process.platform === "win32"
    ? envPath(env, ".venv", "Scripts", "python.exe")
    : envPath(env, ".venv", "bin", "python");
}

/** Each package as one exact file, which leaves uv nothing to choose. */
export function toRequirements(packages: LockedPackage[]): string {
  return packages
    .map(({ name, url, sha256 }) => `${name} @ ${url} --hash=sha256:${sha256}\n`)
    .join("");
}

async function fetchVerified(source: {
  repo: string;
  commit: string;
  sha256: string;
}): Promise<SourceFiles> {
  const files = await downloadSource(source.repo, source.commit);
  if (treeDigest(hashFiles(files)) !== source.sha256) {
    throw new Error(`${source.repo}@${source.commit.slice(0, 12)} is not what the lock describes`);
  }
  return files;
}

/** Install a lock into a folder of its own. Nothing in use is touched. */
export async function buildEnv(
  lock: Lock,
  target: string,
  onStep: (step: "python" | "packages" | "sources") => void,
): Promise<InstalledEnv> {
  const id = lockId(lock);
  const env = { dir: `${id.slice(0, 12)}-${Date.now().toString(36)}`, lockId: id, target };
  await mkdir(envPath(env), { recursive: true });

  try {
    onStep("python");
    await uv("venv", "--python", lock.python, envPath(env, ".venv"));

    onStep("packages");
    const requirements = envPath(env, "requirements.txt");
    await writeFile(requirements, toRequirements(lock.targets[target]!.packages));
    await uv(
      "pip",
      "sync",
      "--python",
      pythonPath(env),
      "--require-hashes",
      "--only-binary",
      ":all:",
      requirements,
    );

    onStep("sources");
    const manifest: Manifest = {};
    const comfy = await fetchVerified(lock.comfyui);
    const models: SourceFiles = new Map();
    for (const [path, content] of comfy) {
      // The models folder is a link to the shared one.
      if (!path.startsWith("models/")) continue;
      models.set(path.slice("models/".length), content);
      comfy.delete(path);
    }
    await writeFiles(comfy, envPath(env, "ComfyUI"));
    await writeFiles(models, envPath(env, "models-template"));
    manifest["ComfyUI"] = hashFiles(comfy);

    for (const node of lock.customNodes) {
      const files = await fetchVerified(node);
      const folder = `ComfyUI/custom_nodes/${node.name}`;
      await writeFiles(files, envPath(env, folder));
      manifest[folder] = hashFiles(files);
    }

    await writeFile(envPath(env, "files.json"), JSON.stringify(manifest));
    await writeFile(envPath(env, "lock.json"), `${JSON.stringify(lock, null, 2)}\n`);
    return env;
  } catch (err) {
    await removeEnv(env);
    throw err;
  }
}

export async function installedLock(env: InstalledEnv): Promise<Lock> {
  return parseLock(JSON.parse(await readFile(envPath(env, "lock.json"), "utf8")));
}

async function isReadable(env: InstalledEnv | null): Promise<boolean> {
  return env !== null && (await installedLock(env).catch(() => null)) !== null;
}

/**
 * What is installed, without what is not there any more: a folder deleted by
 * hand, or one this version of the app cannot read, counts as not installed.
 */
export async function readUsableState(): Promise<EnvState> {
  const { current, previous, rejected } = await readEnvState();
  const back = (await isReadable(previous)) ? previous : null;
  return (await isReadable(current))
    ? { current, previous: back, rejected }
    : { current: back, previous: null, rejected };
}

/** Make sure the models folder is there; one that is the app's own is created. */
async function ensureModelsDir(modelsDir: string): Promise<void> {
  const own = resolve(modelsDir) === join(PATHS.shared, "models");
  // An own one, or one set for a container, where the volume starts out empty.
  if (own || process.env.COMFY_MODELS_DIR) await mkdir(modelsDir, { recursive: true });
  else if (!existsSync(modelsDir)) throw new Error(`no such models folder: ${modelsDir}`);
}

/** Link to a folder, and make sure it can be read that way. */
async function linkFolder(folder: string, path: string): Promise<void> {
  try {
    // A junction needs no administrator rights on Windows. Ignored elsewhere.
    await symlink(resolve(folder), path, "junction");
    await readdir(path);
  } catch (err) {
    await unlink(path).catch(() => undefined);
    // A junction cannot point at another machine.
    throw new Error(
      `${folder} cannot be read through a link, choose a folder on a drive of this machine` +
        ` (${(err as NodeJS.ErrnoException).code ?? err})`,
      { cause: err },
    );
  }
}

/** Find out that the models folder will not do before anything is installed. */
export async function checkModelsDir(modelsDir: string): Promise<void> {
  await ensureModelsDir(modelsDir);
  const probe = join(PATHS.root, "link-check");
  await unlink(probe).catch(() => undefined);
  await linkFolder(modelsDir, probe);
  await unlink(probe);
}

/**
 * Point the environment's `models` at the shared folder. A link rather than a
 * ComfyUI option, because custom nodes work out paths under `models` themselves.
 */
export async function linkModels(env: InstalledEnv, modelsDir: string): Promise<void> {
  await ensureModelsDir(modelsDir);
  if (resolve(modelsDir) === join(PATHS.shared, "models")) {
    await cp(envPath(env, "models-template"), modelsDir, { recursive: true, force: false });
  }

  const link = envPath(env, "ComfyUI", "models");
  const existing = await lstat(link).catch(() => null);
  if (existing) {
    if (!existing.isSymbolicLink()) throw new Error(`${link} should be a link but is a folder`);
    await unlink(link);
  }
  await linkFolder(modelsDir, link);
}

const normalName = (name: string) => name.toLowerCase().replace(/[-_.]+/g, "-");

export function packageDrift(
  locked: Pick<LockedPackage, "name" | "version">[],
  installed: { name: string; version: string }[],
): string | null {
  const found = new Map(installed.map(({ name, version }) => [normalName(name), version]));
  for (const { name, version } of locked) {
    const actual = found.get(normalName(name));
    if (actual === undefined) return `package ${name} is missing`;
    if (actual !== version) return `package ${name} is ${actual}, not ${version}`;
    found.delete(normalName(name));
  }
  const [extra] = found.keys();
  return extra === undefined ? null : `package ${extra} is not in the lock`;
}

/** What differs from the lock, in a sentence, or `null` when nothing does. */
export async function findDrift(env: InstalledEnv): Promise<string | null> {
  if (!existsSync(pythonPath(env))) return "Python is missing";

  const lock = await installedLock(env);
  const manifest = JSON.parse(await readFile(envPath(env, "files.json"), "utf8")) as Manifest;
  for (const [folder, hashes] of Object.entries(manifest)) {
    const changed = await firstChanged(hashes, envPath(env, folder));
    if (changed) return `${folder}/${changed} was changed or deleted`;
  }

  const nodesDir = envPath(env, "ComfyUI", "custom_nodes");
  const expected = new Set([
    "__pycache__",
    ...lock.customNodes.map((node) => node.name),
    ...Object.keys(manifest["ComfyUI"] ?? {}).flatMap((path) =>
      path.startsWith("custom_nodes/") ? [path.split("/")[1]!] : [],
    ),
  ]);
  const extra = (await readdir(nodesDir)).find((name) => !expected.has(name));
  if (extra) return `custom node ${extra} is not in the lock`;

  const listed = await uv("pip", "list", "--python", pythonPath(env), "--format", "json");
  return packageDrift(
    lock.targets[env.target]?.packages ?? [],
    JSON.parse(listed) as { name: string; version: string }[],
  );
}
