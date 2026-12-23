/**
 * Unpacking source archives from GitHub, and telling whether files are still
 * the ones that were unpacked.
 *
 * GitHub builds these archives on request and does not promise the same bytes
 * twice, so a hash of the download proves nothing. The digest here covers the
 * files inside instead: every path with the hash of its content.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** Path inside the repository, with `/`, to content. */
export type SourceFiles = Map<string, Uint8Array>;

/** Path to the SHA-256 of its content. */
export type FileHashes = Record<string, string>;

const BLOCK = 512;

function isSafePath(path: string): boolean {
  return (
    path.length > 0 &&
    !/[\\:\0]/.test(path) &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

/** The records of a pax header: `<length> <key>=<value>\n`, repeated. */
function paxPath(body: Uint8Array): string | undefined {
  const decoder = new TextDecoder();
  let path: string | undefined;
  for (let at = 0; at < body.length; ) {
    const space = body.indexOf(0x20, at);
    const length = Number(decoder.decode(body.subarray(at, space)));
    if (space < 0 || !Number.isInteger(length) || length <= 0) {
      throw new Error("the archive is damaged");
    }
    const record = decoder.decode(body.subarray(space + 1, at + length - 1));
    if (record.startsWith("path=")) path = record.slice("path=".length);
    at += length;
  }
  return path;
}

/**
 * Read a GitHub `tar.gz` into memory, without the folder it wraps everything
 * in. Links are refused: Windows cannot create them without extra rights, and
 * they are the usual way out of the folder an archive is unpacked into.
 */
export function readTarball(gzipped: Uint8Array): SourceFiles {
  const tar = Bun.gunzipSync(gzipped as Uint8Array<ArrayBuffer>);
  const decoder = new TextDecoder();
  const text = (from: number, length: number) => {
    const field = tar.subarray(from, from + length);
    const end = field.indexOf(0);
    return decoder.decode(end < 0 ? field : field.subarray(0, end));
  };

  const files: SourceFiles = new Map();
  let longPath: string | undefined;

  for (let at = 0; at + BLOCK <= tar.length; ) {
    if (tar[at] === 0) break;

    const size = Number.parseInt(text(at + 124, 12).trim() || "0", 8);
    const type = text(at + 156, 1);
    const start = at + BLOCK;
    if (!Number.isInteger(size) || size < 0 || start + size > tar.length) {
      throw new Error("the archive is damaged");
    }
    const body = tar.subarray(start, start + size);
    const prefix = text(at + 345, 155);
    const shortPath = prefix ? `${prefix}/${text(at, 100)}` : text(at, 100);
    at = start + Math.ceil(size / BLOCK) * BLOCK;

    if (type === "g") continue;
    if (type === "x") {
      longPath = paxPath(body);
      continue;
    }

    const full = longPath ?? shortPath;
    longPath = undefined;
    if (type === "5") continue;

    const path = full.slice(full.indexOf("/") + 1);
    if (type !== "0" && type !== "") throw new Error(`the archive has a link: ${path}`);
    if (!isSafePath(path)) throw new Error(`the archive has an unsafe path: ${full}`);
    files.set(path, body);
  }

  if (files.size === 0) throw new Error("the archive is empty");
  return files;
}

function sha256(data: Uint8Array | string): string {
  return new Bun.CryptoHasher("sha256").update(data).digest("hex");
}

export function hashFiles(files: SourceFiles): FileHashes {
  return Object.fromEntries([...files].map(([path, content]) => [path, sha256(content)]));
}

/** One digest for a whole tree. */
export function treeDigest(hashes: FileHashes): string {
  const lines = Object.entries(hashes)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([path, hash]) => `${hash}  ${path}\n`);
  return sha256(lines.join(""));
}

export async function writeFiles(files: SourceFiles, dir: string): Promise<void> {
  const folders = new Set([...files.keys()].map((path) => dirname(join(dir, path))));
  for (const folder of folders) await mkdir(folder, { recursive: true });
  for (const [path, content] of files) await writeFile(join(dir, path), content);
}

/** The first file that is missing or different, or `null` when all are intact. */
export async function firstChanged(hashes: FileHashes, dir: string): Promise<string | null> {
  for (const [path, expected] of Object.entries(hashes)) {
    const content = await Bun.file(join(dir, path))
      .bytes()
      .catch(() => null);
    if (content === null || sha256(content) !== expected) return path;
  }
  return null;
}
