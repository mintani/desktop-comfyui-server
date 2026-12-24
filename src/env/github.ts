/**
 * Finding a commit on GitHub and downloading it, without git: a Windows desktop
 * usually has none.
 */

import { readTarball } from "./archive";
import type { SourceFiles } from "./archive";

const MAX_ARCHIVE_BYTES = 500 * 1024 ** 2;

/** Ref name to commit. An annotated tag resolves to the commit it points at. */
export function parseRefs(advertisement: string): Map<string, string> {
  const refs = new Map<string, string>();
  for (const match of advertisement.matchAll(/([0-9a-f]{40}) (HEAD|refs\/[^\s\0]+)/g)) {
    const [, commit, name] = match;
    if (name!.endsWith("^{}")) refs.set(name!.slice(0, -3), commit!);
    else if (!refs.has(name!)) refs.set(name!, commit!);
  }
  return refs;
}

export function findRef(refs: Map<string, string>, name: string): string | null {
  return refs.get(`refs/tags/${name}`) ?? refs.get(`refs/heads/${name}`) ?? null;
}

/**
 * The release its maintainers call the latest, or `null` for a repository that
 * publishes none. Not the highest tag: ComfyUI tags versions it never releases.
 */
async function latestRelease(repo: string): Promise<string | null> {
  const res = await fetch(`https://github.com/${repo}/releases/latest`, {
    method: "HEAD",
    redirect: "manual",
    signal: AbortSignal.timeout(60_000),
  });
  const tag = /\/releases\/tag\/([^/]+)$/.exec(res.headers.get("location") ?? "")?.[1];
  return tag ? decodeURIComponent(tag) : null;
}

/** Turn a tag, a branch or `latest` into the commit it means right now. */
export async function resolveRef(
  repo: string,
  wanted: string,
): Promise<{ ref: string; commit: string }> {
  if (/^[0-9a-f]{40}$/.test(wanted)) return { ref: wanted, commit: wanted };

  // What `git ls-remote` asks for. Unlike the REST API it has no hourly limit.
  const res = await fetch(`https://github.com/${repo}.git/info/refs?service=git-upload-pack`, {
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`cannot read ${repo} on GitHub: HTTP ${res.status}`);
  const refs = parseRefs(await res.text());

  const name = wanted === "latest" ? ((await latestRelease(repo)) ?? "HEAD") : wanted;
  const commit = name === "HEAD" ? refs.get("HEAD") : findRef(refs, name);
  if (!commit) throw new Error(`${repo} has no tag or branch called "${name}"`);
  return { ref: name, commit };
}

export async function downloadSource(repo: string, commit: string): Promise<SourceFiles> {
  const res = await fetch(`https://codeload.github.com/${repo}/tar.gz/${commit}`, {
    signal: AbortSignal.timeout(10 * 60_000),
  });
  if (!res.ok || !res.body) {
    throw new Error(`cannot download ${repo}@${commit.slice(0, 12)}: HTTP ${res.status}`);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.byteLength;
    if (size > MAX_ARCHIVE_BYTES) throw new Error(`${repo} is larger than an archive should be`);
    chunks.push(chunk);
  }
  return readTarball(Buffer.concat(chunks));
}
