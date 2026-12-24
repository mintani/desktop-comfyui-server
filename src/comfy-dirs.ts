/** The folders ComfyUI reads and writes, for whichever ComfyUI is in use. */

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { PATHS } from "./env/store";
import type { Settings } from "./settings";

/** The portable bundle keeps ComfyUI one level down, and that is the folder it reads. */
function isPortable(comfyDir: string): boolean {
  return existsSync(join(comfyDir, "ComfyUI", "main.py"));
}

function insideComfy(comfyDir: string, folder: string): string | null {
  if (!comfyDir) return null;
  const portable = join(comfyDir, "ComfyUI", folder);
  if (existsSync(portable)) return portable;
  const plain = join(comfyDir, folder);
  return existsSync(plain) ? plain : null;
}

/** Where models are kept, or an empty string when there is no such place yet. */
export function modelsDirFor(settings: Settings): string {
  const override = process.env.COMFY_MODELS_DIR;
  if (override) return resolve(override);

  if (settings.environment.mode === "managed") {
    return (
      settings.environment.modelsDir ||
      insideComfy(settings.comfyDir, "models") ||
      join(PATHS.shared, "models")
    );
  }
  if (!settings.comfyDir) return "";
  return isPortable(settings.comfyDir)
    ? join(settings.comfyDir, "ComfyUI", "models")
    : join(settings.comfyDir, "models");
}

/** Models folders that are already on this machine, for offering and comparing. */
export function knownModelsDirs(settings: Settings): string[] {
  const places = [
    settings.environment.modelsDir,
    ...(settings.comfyDir
      ? [join(settings.comfyDir, "ComfyUI", "models"), join(settings.comfyDir, "models")]
      : []),
    join(PATHS.shared, "models"),
  ];
  return [...new Set(places.filter((place) => place && existsSync(place)))];
}

function userDirFor(settings: Settings, folder: "input" | "output"): string | null {
  if (settings.environment.mode === "managed") {
    const shared = join(PATHS.shared, folder);
    return existsSync(shared) ? shared : null;
  }
  return insideComfy(settings.comfyDir, folder);
}

/** Where ComfyUI writes its outputs, or `null` when there is no such folder. */
export function outputDirFor(settings: Settings): string | null {
  return userDirFor(settings, "output");
}

/** Where ComfyUI keeps the files it was sent, or `null` when there is no such folder. */
export function inputDirFor(settings: Settings): string | null {
  return userDirFor(settings, "input");
}
