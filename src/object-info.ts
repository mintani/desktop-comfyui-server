/** What the running ComfyUI can do: `/object_info`, fetched once a minute at most. */

import { COMFY_URL } from "./config";

type InputSpec = unknown[];

export type ObjectInfo = Record<
  string,
  {
    input?: {
      required?: Record<string, InputSpec>;
      optional?: Record<string, InputSpec>;
    };
  }
>;

/**
 * `/object_info` is megabytes and changes only when models or nodes are
 * installed, so one minute of reuse spares ComfyUI without going stale enough
 * to mislead anyone.
 */
const OBJECT_INFO_TTL_MS = 60_000;

let cached: { at: number; info: ObjectInfo } | null = null;

export async function objectInfo(): Promise<ObjectInfo> {
  if (cached && Date.now() - cached.at < OBJECT_INFO_TTL_MS) return cached.info;

  let res: Response;
  try {
    res = await fetch(`${COMFY_URL}/object_info`, { signal: AbortSignal.timeout(30_000) });
  } catch {
    throw new Error("ComfyUI is not answering — start it before checking");
  }
  if (!res.ok) throw new Error(`ComfyUI /object_info failed: HTTP ${res.status}`);

  const info = (await res.json()) as ObjectInfo;
  cached = { at: Date.now(), info };
  return info;
}

/** Ask again next time: another ComfyUI may be answering now. */
export function forgetObjectInfo(): void {
  cached = null;
}

/** Which of `required` are not in `info`, each named once. */
export function missingFrom(info: object, required: string[]): string[] {
  return [...new Set(required)].filter((name) => !Object.hasOwn(info, name));
}

/** Which of `required` the running ComfyUI does not have. */
export async function missingNodes(required: string[]): Promise<string[]> {
  if (missingFrom(await objectInfo(), required).length === 0) return [];
  // Before saying no, make sure the answer is not a minute old.
  forgetObjectInfo();
  return missingFrom(await objectInfo(), required);
}
