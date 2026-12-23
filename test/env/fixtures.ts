import type { Lock } from "../../src/env/schema";

export function makeLock(change: Partial<Lock> = {}): Lock {
  return {
    schemaVersion: 1,
    name: "video",
    createdAt: "2026-01-01T00:00:00.000Z",
    python: "3.13.18",
    comfyui: {
      repo: "Comfy-Org/ComfyUI",
      ref: "v0.49.0",
      commit: "a".repeat(40),
      version: "0.49.0",
      sha256: "b".repeat(64),
    },
    comfyArgs: ["--disable-pinned-memory"],
    customNodes: [
      {
        name: "Some-Node",
        repo: "owner/Some-Node",
        ref: "main",
        commit: "c".repeat(40),
        sha256: "d".repeat(64),
      },
    ],
    targets: {
      "linux-x64-cu130": {
        cuda: "13.0",
        minDriver: 580,
        packages: [
          {
            name: "torch",
            version: "2.14.1+cu130",
            url: "https://download-r2.pytorch.org/whl/cu130/torch-2.14.1%2Bcu130-cp313-cp313-manylinux_2_28_x86_64.whl",
            sha256: "e".repeat(64),
          },
        ],
      },
    },
    requiredNodes: ["MiniMaxH3ImageToVideo"],
    models: [
      {
        dest: "loras",
        filename: "style.safetensors",
        url: "https://example.com/style.safetensors",
        sha256: "f".repeat(64),
        sizeBytes: 1,
      },
    ],
    ...change,
  };
}

type Entry = { path: string; type?: string; content?: string };

/** A `tar.gz` the way GitHub makes them, with whatever entries a test wants. */
export function tarball(entries: Entry[]): Uint8Array {
  const encoder = new TextEncoder();
  const blocks = entries.flatMap(({ path, type = "0", content = "" }) => {
    const body = encoder.encode(content);
    const header = new Uint8Array(512);
    const put = (at: number, text: string) => header.set(encoder.encode(text), at);
    put(0, path);
    put(124, body.length.toString(8).padStart(11, "0"));
    put(156, type);
    const padded = new Uint8Array(Math.ceil(body.length / 512) * 512);
    padded.set(body);
    return [header, padded];
  });
  return Bun.gzipSync(Buffer.concat([...blocks, new Uint8Array(1024)]));
}

/** One pax record: its length counts its own digits. */
export function paxRecord(key: string, value: string): string {
  const rest = ` ${key}=${value}\n`;
  let length = rest.length;
  while (String(length).length + rest.length !== length) {
    length = String(length).length + rest.length;
  }
  return `${length}${rest}`;
}
