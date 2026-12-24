/** How much room is left on the drives ComfyUI's models and results are kept on. */

import { stat, statfs } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { modelsDirFor, outputDirFor } from "./comfy-dirs";
import { PATHS } from "./env/store";
import type { Settings } from "./settings";

export type DiskUse = "models" | "outputs";

/**
 * One drive, by what is kept on it. Neither its name nor a path is in here: a
 * job server has no use for them, and they say things about this machine.
 */
export type DiskSpace = {
  uses: DiskUse[];
  /** Bytes. `free` is what this user may still write. */
  total: number;
  free: number;
};

type Drive = { dev: number; total: number; free: number };

/** A folder that is still to be made counts as the one it would be made in. */
async function driveOf(path: string): Promise<Drive | null> {
  for (let place = resolve(path); ; place = dirname(place)) {
    const found = await stat(place).catch(() => null);
    if (found) {
      const { blocks, bavail, bsize } = await statfs(place);
      return { dev: found.dev, total: blocks * bsize, free: bavail * bsize };
    }
    if (place === dirname(place)) return null;
  }
}

/** A network drive that is gone can keep a call waiting for minutes. */
const ANSWER_WITHIN_MS = 2000;

function readDrive(path: string): Promise<Drive | null> {
  return Promise.race([
    driveOf(path).catch(() => null),
    Bun.sleep(ANSWER_WITHIN_MS).then(() => null),
  ]);
}

/** One filesystem can be mounted twice, under two device numbers. */
function isSameDrive(a: Drive, b: Drive): boolean {
  return a.dev === b.dev || (a.total === b.total && a.free === b.free);
}

/** Folders on the same drive share one entry; one that cannot be read is left out. */
export async function measureDrives(places: Record<DiskUse, string>): Promise<DiskSpace[]> {
  const [models, outputs] = await Promise.all(
    [places.models, places.outputs].map((path) => (path ? readDrive(path) : null)),
  );
  const entry = (uses: DiskUse[], { total, free }: Drive): DiskSpace => ({ uses, total, free });
  if (models && outputs && isSameDrive(models, outputs)) {
    return [entry(["models", "outputs"], models)];
  }
  return [
    ...(models ? [entry(["models"], models)] : []),
    ...(outputs ? [entry(["outputs"], outputs)] : []),
  ];
}

export function diskSpace(settings: Settings): Promise<DiskSpace[]> {
  const base = settings.environment.mode === "managed" ? PATHS.shared : settings.comfyDir;
  return measureDrives({
    models: modelsDirFor(settings),
    outputs: outputDirFor(settings) ?? base,
  });
}
