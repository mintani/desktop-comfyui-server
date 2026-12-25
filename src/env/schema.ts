/**
 * The three documents behind a managed ComfyUI: the definition a person writes,
 * the lock made from it, and the report a machine sends back.
 *
 * This is the only place their shapes are written down. The TypeScript types,
 * the checks on anything read from disk or from a server, and the JSON Schemas
 * in `schemas/` all come from here. `docs/managed-environment.md` says what each
 * field is for.
 */

import { z } from "zod";

export const SCHEMA_VERSION = 1;

/** Names Windows gives to devices; a folder cannot be called any of them. */
const RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[\d¹²³])( *\.|$)/i;

/** A file or folder name that Windows can hold too, in any script. */
export function isPortableName(value: string): boolean {
  // oxlint-disable-next-line no-control-regex
  return value !== "" && !/[/\\:*?"<>|\0-\x1f]|[. ]$/.test(value) && !RESERVED.test(value);
}

/** One path segment that means the same thing on every file system. */
export function isSafeSegment(value: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9_. -]{0,199}$/.test(value) && isPortableName(value);
}

const segment = z.string().refine(isSafeSegment, "must be a plain file or folder name");
const sha256 = z.string().regex(/^[0-9a-f]{64}$/, "must be a lowercase SHA-256");
const commit = z.string().regex(/^[0-9a-f]{40}$/, "must be a full commit hash");

const repo = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/, "must be a GitHub owner/name")
  .refine((value) => isSafeSegment(value.split("/")[1]!), "must be a GitHub owner/name");

/** A tag, a branch, a commit or `latest`. */
const ref = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_./-]{0,199}$/, "must be a tag, a branch or a commit")
  .refine((value) => !value.includes(".."), "must be a tag, a branch or a commit");

/** `<os>-<arch>-<accelerator>`; the accelerator is the name of a PyTorch build. */
const target = z
  .string()
  .regex(
    /^(linux|windows)-(x64|arm64)-(cpu|cu\d{3}|rocm\d+\.\d+(\.\d+)?)$/,
    'must look like "linux-x64-cu130"',
  );

/** A ComfyUI or CUDA version, compared number by number. */
const version = z.string().regex(/^\d{1,3}(\.\d{1,3}){1,2}$/, 'must look like "0.38.0"');

/**
 * ComfyUI options a lock may set: those about speed, memory and precision. An
 * option that opens a port, reads a path or installs something is not here, and
 * neither is one added to ComfyUI later until someone has looked at it.
 */
const COMFY_OPTIONS = new Set(
  `async-offload bf16-text-enc bf16-unet bf16-vae cache-classic cache-lru cache-none cache-ram
  cpu-vae cuda-malloc deterministic disable-async-offload disable-comfy-compiler
  disable-cuda-graphs disable-cuda-malloc disable-dynamic-vram disable-fast-disk disable-mmap
  disable-nvml-pressure disable-partner-nodes disable-pinned-memory disable-smart-memory
  disable-triton-backend disable-xformers dont-upcast-attention enable-dynamic-vram
  enable-triton-backend fast fast-disk force-channels-last force-fp16 force-fp32
  force-non-blocking force-upcast-attention fp16-intermediates fp16-text-enc fp16-unet fp16-vae
  fp32-text-enc fp32-unet fp32-vae fp64-unet fp8_e4m3fn-text-enc fp8_e4m3fn-unet
  fp8_e5m2-text-enc fp8_e5m2-unet fp8_e8m0fnu-unet gpu-only high-ram highvram lowvram
  mmap-torch-files novram offline reserve-vram supports-fp8-compute use-ck-attention
  use-flash-attention use-pytorch-cross-attention use-quad-cross-attention use-sage-attention
  use-split-cross-attention vram-headroom`.split(/\s+/),
);

const comfyArg = z.string().refine((value) => {
  const name = /^--([a-z0-9_-]+)(=[A-Za-z0-9_.]+)?$/.exec(value)?.[1];
  return name !== undefined && COMFY_OPTIONS.has(name);
}, 'must be a ComfyUI option about speed or memory, like "--reserve-vram=2"');

/** A requirement by name and version. No URLs, paths, options or `git+`. */
const requirement = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._-]*(\[[A-Za-z0-9._,\s-]+\])?\s*([<>=!~][<>=!~A-Za-z0-9.*+,\s-]*)?(;.*)?$/,
    'must be a package name with an optional version, like "torch==2.14.1"',
  )
  .refine((value) => !value.includes("\n"), "must be one line");

function isDownloadUrl(value: string): boolean {
  const url = URL.parse(value);
  return url !== null && url.protocol === "https:" && !url.username && !url.password;
}

/** The hosts PyPI and PyTorch serve wheels from. */
const WHEEL_HOSTS = ["files.pythonhosted.org", "download.pytorch.org", "download-r2.pytorch.org"];

const wheelUrl = z.string().refine(
  (value) => {
    const url = URL.parse(value);
    return (
      isDownloadUrl(value) &&
      !/\s/.test(value) &&
      url !== null &&
      WHEEL_HOSTS.includes(url.host) &&
      url.pathname.endsWith(".whl") &&
      !url.search &&
      !url.hash
    );
  },
  `must be a wheel on ${WHEEL_HOSTS.join(", ")}`,
);

const nodeClass = z.string().min(1).max(200);
const MAX_MODEL_BYTES = 200 * 1024 ** 3;

const model = z.object({
  /** A folder directly under `models/`. */
  dest: segment,
  filename: segment,
  url: z.string().refine(isDownloadUrl, "must be an https:// URL without credentials"),
  sha256,
  sizeBytes: z.number().int().positive().max(MAX_MODEL_BYTES),
  /** The first ComfyUI that can load it. */
  minComfyui: version.optional(),
  /** The PyTorch build it needs to run well. */
  minCuda: version.optional(),
});

export const definitionSchema = z.strictObject({
  $schema: z.string().optional(),
  schemaVersion: z.literal(SCHEMA_VERSION),
  name: z.string().min(1).max(100),
  comfyui: ref,
  python: z.string().regex(/^3\.\d{1,2}(\.\d{1,2})?$/, 'must look like "3.13"'),
  targets: z.array(target).min(1).max(20),
  comfyArgs: z.array(comfyArg).max(50).default([]),
  constraints: z.array(requirement).default([]),
  packages: z.array(requirement).default([]),
  customNodes: z
    .array(
      z.strictObject({
        repo,
        ref: ref.default("latest"),
        requirements: z.array(requirement).optional(),
      }),
    )
    .default([]),
  requiredNodes: z.array(nodeClass).default([]),
  models: z.array(model.partial({ sha256: true, sizeBytes: true }).strict()).default([]),
});

const source = z.object({ repo, ref, commit, sha256 });

const lockedPackage = z.object({
  name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
  version: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.!+_-]*$/),
  url: wheelUrl,
  sha256,
});

export const lockSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  name: z.string().min(1).max(100),
  createdAt: z.string().max(40),
  python: z.string().regex(/^3\.\d{1,2}\.\d{1,2}$/),
  comfyui: source.extend({ repo: z.literal("Comfy-Org/ComfyUI"), version }),
  comfyArgs: z.array(comfyArg).max(50),
  customNodes: z
    .array(source.extend({ name: segment }))
    .max(200)
    .refine(
      (nodes) => new Set(nodes.map((node) => node.name.toLowerCase())).size === nodes.length,
      "two custom nodes share a folder name",
    ),
  targets: z.record(
    target,
    z.object({
      /** The CUDA that PyTorch is built for, `null` for a build without it. */
      cuda: version.nullable(),
      /** The oldest NVIDIA driver that runs it, by its first number. */
      minDriver: z.number().int().positive().nullable(),
      packages: z.array(lockedPackage).min(1).max(1000),
    }),
  ),
  requiredNodes: z.array(nodeClass).max(2000),
  models: z.array(model).max(1000),
});

export const ENVIRONMENT_STATES = [
  "unmanaged",
  "waiting",
  "updating",
  "match",
  "drift",
  "failed",
] as const;

export const blockedPresetSchema = z.object({
  id: z.string(),
  reason: z.enum(["environment", "missing-nodes", "comfyui-version", "cuda-version"]),
  nodes: z.array(z.string()).optional(),
  /** The lowest version that would do. */
  needed: z.string().optional(),
});

export const reportSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  mode: z.enum(["own", "managed"]),
  state: z.enum(ENVIRONMENT_STATES),
  wanted: sha256.nullable(),
  current: sha256.nullable(),
  reason: z.string().max(500).optional(),
  target: z.string().optional(),
  comfyui: z.string().optional(),
  python: z.string().optional(),
  torch: z.string().optional(),
  /** The CUDA of the PyTorch in use. A driver may support a newer one. */
  cuda: z.string().optional(),
  /** The NVIDIA driver. */
  driver: z.string().optional(),
  /** This machine's main memory in bytes; `free` is what programs can still get. */
  memory: z.object({ total: z.number().int(), free: z.number().int() }).optional(),
  /** The options ComfyUI is started with: the lock's, then this machine's own. */
  comfyArgs: z.array(z.string()).optional(),
  customNodes: z.array(z.object({ name: z.string(), commit })),
  blockedPresets: z.array(blockedPresetSchema),
});

export type Definition = z.infer<typeof definitionSchema>;
export type Lock = z.infer<typeof lockSchema>;
export type LockedPackage = z.infer<typeof lockedPackage>;
export type LockedModel = z.infer<typeof model>;
export type EnvironmentReport = z.infer<typeof reportSchema>;
export type BlockedPreset = z.infer<typeof blockedPresetSchema>;

function parse<T>(schema: z.ZodType<T>, what: string, raw: unknown): T {
  const found = (raw as { schemaVersion?: unknown } | null)?.schemaVersion;
  if (typeof found === "number" && found > SCHEMA_VERSION) {
    throw new Error(`this ${what} is schemaVersion ${found}, update the app to use it`);
  }
  const result = schema.safeParse(raw);
  if (result.success) return result.data;

  const issue = result.error.issues[0]!;
  const path = issue.path.join(".");
  throw new Error(`the ${what} is not valid: ${path ? `${path}: ` : ""}${issue.message}`);
}

export const parseDefinition = (raw: unknown) => parse(definitionSchema, "definition", raw);
export const parseLock = (raw: unknown) => parse(lockSchema, "lock", raw);

/** JSON with every object's keys sorted, so equal content is equal text. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) =>
    entry !== null && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : 1)))
      : entry,
  );
}

/**
 * What makes two environments the same one. The label and the date do not, and
 * neither do models: a new LoRA must not rebuild ComfyUI on every machine.
 */
export function lockId(lock: Lock): string {
  const { name: _name, createdAt: _createdAt, models: _models, ...rest } = lock;
  return new Bun.CryptoHasher("sha256").update(canonical(rest)).digest("hex");
}
