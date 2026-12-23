import { homedir } from "node:os";

/** The host of an address and the file it ends in; what lies between can be a secret. */
export function shortAddress(address: string): string {
  const url = URL.parse(address);
  if (!url) return "(address)";
  const file = url.pathname.split("/").at(-1) ?? "";
  return /\.[a-z0-9]{1,12}$/i.test(file) ? `${url.host}/…/${file}` : url.host;
}

/**
 * A reason fit for logs, the page and every job server: signed links are as good
 * as a password while they last, and a home folder names its owner.
 */
export function publicReason(err: unknown, home = homedir()): string {
  const text = (err instanceof Error ? err.message : String(err)).replace(
    /https?:\/\/[^\s"'<>]+/gi,
    shortAddress,
  );
  // In a container home can be `/`, which is in every path and names nobody.
  if (home.length <= 3) return text;
  return text.replaceAll(home, "~").replaceAll(home.replaceAll("\\", "/"), "~");
}
