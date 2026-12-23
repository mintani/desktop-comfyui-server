/** The folders ComfyUI reads and writes, for whichever ComfyUI is in use. */

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { PATHS } from "./env/store";
import type { Settings } from "./settings";

/** The portable bundle keeps ComfyUI one level down. */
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
  return settings.comfyDir ? join(settings.comfyDir, "models") : "";
}

/** Where ComfyUI writes its outputs, or `null` when there is no such folder. */
export function outputDirFor(settings: Settings): string | null {
  if (settings.environment.mode === "managed") {
    const shared = join(PATHS.shared, "output");
    return existsSync(shared) ? shared : null;
  }
  return insideComfy(settings.comfyDir, "output");
}
