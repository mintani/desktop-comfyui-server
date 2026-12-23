/** Turning a definition into a lock: every "latest" becomes one exact thing. */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashFiles, treeDigest } from "./archive";
import { downloadSource, resolveRef } from "./github";
import { SCHEMA_VERSION, definitionSchema, parseLock } from "./schema";
import { acceleratorOf } from "./target";
import { uv } from "./uv";
import { compareVersions, cudaOf, minDriverFor } from "./versions";
import type { SourceFiles } from "./archive";
import type { Definition, Lock, LockedPackage } from "./schema";

const COMFY_REPO = "Comfy-Org/ComfyUI";

const PLATFORMS: Record<string, string> = {
  "linux-x64": "x86_64-unknown-linux-gnu",
  "linux-arm64": "aarch64-unknown-linux-gnu",
  "windows-x64": "x86_64-pc-windows-msvc",
  "windows-arm64": "aarch64-pc-windows-msvc",
};

const platformOf = (target: string) => target.split("-").slice(0, 2).join("-");

/**
 * The packages a `requirements.txt` names. Anything but a plain name and
 * version — a git URL, another index, another file — cannot be locked to one
 * wheel, so it is refused with the way around it.
 */
export function readRequirements(text: string, from: string): string[] {
  return text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) => line.replace(/(^|\s)#.*$/, "").trim())
    .filter((line) => line !== "")
    .map((line) => {
      const checked = definitionSchema.shape.packages.safeParse([line]);
      if (checked.success) return line;
      throw new Error(
        `${from} asks for "${line}", which cannot be locked — list what it needs under "requirements" in the definition`,
      );
    });
}

type PylockPackage = {
  name: string;
  version?: string;
  wheels?: { url?: string; hashes?: { sha256?: string } }[];
};

/**
 * How well a wheel fits, for choosing among those that all run on the target:
 * compiled for the platform before pure Python, then built for this very Python
 * before the stable ABI, then for the newer glibc. The order pip and uv use.
 */
function fit(url: string): number {
  const [python = "", abi = "", platform = ""] = url.slice(0, -".whl".length).split("-").slice(-3);
  const glibc = [...platform.matchAll(/manylinux_2_(\d+)/g)].map((match) => Number(match[1]));
  return (platform === "any" ? 0 : 10_000) + (python === abi ? 1000 : 0) + Math.max(0, ...glibc);
}

/** One wheel per package, from the `pylock.toml` uv writes for one platform. */
export function readPylock(text: string): LockedPackage[] {
  // Bun 1.3 cannot read a date in TOML, and these are not needed.
  const undated = text.replace(/upload-time = [^,\s]+, /g, "");
  const { packages = [] } = Bun.TOML.parse(undated) as { packages?: PylockPackage[] };
  return packages.map(({ name, version, wheels = [] }) => {
    const [wheel] = wheels.toSorted((a, b) => fit(b.url ?? "") - fit(a.url ?? ""));
    if (!version || !wheel?.url || !wheel.hashes?.sha256) {
      throw new Error(`there is no wheel for ${name}`);
    }
    return { name, version, url: wheel.url, sha256: wheel.hashes.sha256 };
  });
}

/** The newest Python that uv has for every platform in the lock. */
async function resolvePython(wanted: string, targets: string[]): Promise<string> {
  const listed = JSON.parse(
    await uv(
      "python",
      "list",
      wanted,
      "--all-versions",
      "--all-platforms",
      "--only-downloads",
      "--output-format",
      "json",
    ),
  ) as { version: string; os: string; arch: string; variant: string; implementation: string }[];

  const arch: Record<string, string> = { x64: "x86_64", arm64: "aarch64" };
  const onEvery = targets.map((target) => {
    const [os, cpu] = target.split("-") as [string, string];
    return new Set(
      listed
        .filter(
          (build) =>
            build.implementation === "cpython" &&
            build.variant === "default" &&
            build.os === os &&
            build.arch === arch[cpu],
        )
        .map((build) => build.version),
    );
  });
  const common = [...onEvery[0]!]
    .filter((version) => /^\d+\.\d+\.\d+$/.test(version))
    .filter((version) => onEvery.every((versions) => versions.has(version)))
    .sort((a, b) => Number(b.split(".")[2]) - Number(a.split(".")[2]));
  if (!common[0]) throw new Error(`uv has no Python ${wanted} for ${targets.join(", ")}`);
  return common[0];
}

/**
 * Fill in what a model's definition leaves out. Hugging Face says the hash and
 * size of a file without sending it, and which commit a branch is at.
 */
async function resolveModel(model: Definition["models"][number]): Promise<Lock["models"][number]> {
  const { dest, filename, sha256, sizeBytes } = model;
  if (sha256 && sizeBytes) return { ...model, sha256, sizeBytes };

  const url = new URL(model.url);
  const path = /^(\/[^/]+\/[^/]+\/resolve\/)([^/]+)(\/.+)$/.exec(url.pathname);
  if (url.hostname !== "huggingface.co" || !path) {
    throw new Error(`${dest}/${filename} needs sha256 and sizeBytes in the definition`);
  }
  const res = await fetch(url, {
    method: "HEAD",
    redirect: "manual",
    signal: AbortSignal.timeout(30_000),
  });
  const hash = res.headers.get("x-linked-etag")?.replaceAll('"', "");
  const size = Number(res.headers.get("x-linked-size"));
  const commit = res.headers.get("x-repo-commit");
  if (res.status >= 400 || !hash || !/^[0-9a-f]{64}$/.test(hash) || !size || !commit) {
    throw new Error(`Hugging Face did not describe ${dest}/${filename} (HTTP ${res.status})`);
  }
  return {
    ...model,
    url: `${url.origin}${path[1]}${commit}${path[3]}`,
    sha256: hash,
    sizeBytes: size,
  };
}

function readComfyVersion(files: SourceFiles): string {
  const text = new TextDecoder().decode(files.get("comfyui_version.py"));
  const found = /__version__ = "([\d.]+)"/.exec(text)?.[1];
  if (!found) throw new Error("this ComfyUI does not say which version it is");
  return found;
}

/** Refuse a lock whose own ComfyUI or PyTorch is too old for one of its models. */
export function checkModelNeeds(lock: Lock): void {
  for (const { filename, minComfyui, minCuda } of lock.models) {
    if (minComfyui && compareVersions(lock.comfyui.version, minComfyui) < 0) {
      throw new Error(
        `${filename} needs ComfyUI ${minComfyui}, the lock has ${lock.comfyui.version}`,
      );
    }
    for (const [target, { cuda }] of Object.entries(lock.targets)) {
      if (minCuda && cuda && compareVersions(cuda, minCuda) < 0) {
        throw new Error(`${filename} needs CUDA ${minCuda}, ${target} has ${cuda}`);
      }
    }
  }
}

function sourceDigest(files: SourceFiles): string {
  return treeDigest(hashFiles(files));
}

function requirementsIn(files: SourceFiles, from: string): string[] {
  const file = files.get("requirements.txt");
  return file ? readRequirements(new TextDecoder().decode(file), `${from}'s requirements.txt`) : [];
}

export async function createLock(definition: Definition): Promise<Lock> {
  const { targets } = definition;

  const [comfyui, customNodes, python, models] = await Promise.all([
    resolveRef(COMFY_REPO, definition.comfyui).then(async (found) => ({
      ...found,
      files: await downloadSource(COMFY_REPO, found.commit),
    })),
    Promise.all(
      definition.customNodes.map(async ({ repo, ref, requirements }) => {
        const found = await resolveRef(repo, ref);
        const files = await downloadSource(repo, found.commit);
        if (files.has(".gitmodules")) throw new Error(`${repo} uses submodules, not supported`);
        return {
          name: repo.split("/")[1]!,
          repo,
          ...found,
          files,
          requirements: requirements ?? requirementsIn(files, repo),
        };
      }),
    ),
    resolvePython(definition.python, targets),
    Promise.all(definition.models.map(resolveModel)),
  ]);

  const work = await mkdtemp(join(tmpdir(), "comfy-lock-"));
  try {
    const wanted = join(work, "requirements.in");
    const constraints = join(work, "constraints.txt");
    const names = [
      ...requirementsIn(comfyui.files, COMFY_REPO),
      ...customNodes.flatMap((node) => node.requirements),
      ...definition.packages,
    ];
    await writeFile(wanted, `${names.join("\n")}\n`);
    await writeFile(constraints, `${definition.constraints.join("\n")}\n`);

    const resolved = await Promise.all(
      targets.map(async (target) => {
        const output = join(work, `pylock.${target}.toml`);
        await uv(
          "pip",
          "compile",
          wanted,
          "--constraint",
          constraints,
          "--python-version",
          python,
          "--python-platform",
          PLATFORMS[platformOf(target)]!,
          "--torch-backend",
          acceleratorOf(target),
          "--only-binary",
          ":all:",
          "--format",
          "pylock.toml",
          "--output-file",
          output,
          "--quiet",
        ).catch((err: unknown) => {
          throw new Error(`${target}: ${err instanceof Error ? err.message : err}`, { cause: err });
        });
        const cuda = cudaOf(acceleratorOf(target));
        const packages = readPylock(await Bun.file(output).text());
        return [target, { cuda, minDriver: cuda && minDriverFor(cuda), packages }] as const;
      }),
    );

    // Parsed like any lock from outside, so nothing is written that a machine
    // would refuse to read.
    const lock = parseLock({
      schemaVersion: SCHEMA_VERSION,
      name: definition.name,
      createdAt: new Date().toISOString(),
      python,
      comfyui: {
        repo: COMFY_REPO,
        ref: comfyui.ref,
        commit: comfyui.commit,
        version: readComfyVersion(comfyui.files),
        sha256: sourceDigest(comfyui.files),
      },
      comfyArgs: definition.comfyArgs,
      customNodes: customNodes.map(({ name, repo, ref, commit, files }) => ({
        name,
        repo,
        ref,
        commit,
        sha256: sourceDigest(files),
      })),
      targets: Object.fromEntries(resolved),
      requiredNodes: definition.requiredNodes,
      models,
    });
    checkModelNeeds(lock);
    return lock;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
