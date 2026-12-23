/**
 * Split a command the user typed. Spaces separate arguments, but a quoted run
 * of them does not — on Windows the interpreter usually lives under a path with
 * a space in it, so this is not an edge case there.
 */
export function splitCommand(text: string): string[] {
  return [...text.matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2] ?? "");
}
