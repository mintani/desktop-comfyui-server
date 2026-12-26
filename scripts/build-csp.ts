/**
 * Write the hash of the inline script in `src/ui/index.html` into the page's
 * Content-Security-Policy. The browser refuses the script when they differ.
 *
 *   bun run csp
 */

import { join } from "node:path";

const PAGE = join(import.meta.dir, "..", "src", "ui", "index.html");

/** What the inline scripts of a page contain, as a browser reads them. */
export function inlineScripts(html: string): string[] {
  const markup = html.replaceAll("\r\n", "\n").replace(/<!--[\s\S]*?-->/g, "");
  return [...markup.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1] ?? "");
}

export function scriptHash(script: string): string {
  return `'sha256-${new Bun.CryptoHasher("sha256").update(script).digest("base64")}'`;
}

if (import.meta.main) {
  const html = await Bun.file(PAGE).text();
  const hashes = inlineScripts(html).map(scriptHash).join(" ");
  const next = html.replace(/(script-src 'self')[^;]*/, `$1 ${hashes}`);
  if (next !== html) await Bun.write(PAGE, next);
}
