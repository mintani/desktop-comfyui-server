/**
 * What this process prints, kept in `logs/` under the data folder too: the
 * desktop app has no window for it, and a cause is usually looked for later.
 *
 * One file a day, in UTC. Whoever looks for a cause may send it to someone, so
 * nothing that opens a door is written: see {@link hideFromLog}.
 */

import { appendFileSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { format } from "node:util";
import { publicReason } from "./redact";

/** A day has two files of this size at most, the one before it was full and the current. */
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_DAYS = 14;
const MAX_LINE_CHARS = 8000;
const MEMORY_INTERVAL_MS = 10 * 60_000;

const NAME = /^app-(\d{4}-\d{2}-\d{2})(\.1)?\.log$/;

const secrets = new Set<string>();

/**
 * Keep a value out of the log wherever it turns up: a host's secret, a link
 * code, the token of the page. Shorter ones would blank out ordinary words.
 */
export function hideFromLog(value: string | undefined): void {
  if (value && value.length >= 6) secrets.add(value);
}

/** Text fit for the log. */
export function forLog(text: string): string {
  let clean = text;
  // The longest first, or one that begins like another leaves its end behind.
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    clean = clean.replaceAll(secret, "***").replaceAll(encodeURIComponent(secret), "***");
  }
  return publicReason(clean)
    .replace(/\bBearer\s+[^\s"',]+/gi, "Bearer ***")
    .replace(
      /\b([\w-]*(?:token|secret|signature|password|api[_-]?key|link[_-]?code))(["']?\s*[=:]\s*["']?)[^\s"',&}]+/gi,
      "$1$2***",
    );
}

type LogFile = { dir: string; day: string; bytes: number };

function prune(dir: string, today: string): void {
  const oldest = new Date(Date.parse(today) - (MAX_DAYS - 1) * 86_400_000);
  const first = oldest.toISOString().slice(0, 10);
  for (const name of readdirSync(dir)) {
    const day = NAME.exec(name)?.[1];
    if (day && day < first) rmSync(join(dir, name), { force: true });
  }
}

function append(log: LogFile, level: string, text: string): void {
  const now = new Date().toISOString();
  const day = now.slice(0, 10);
  const path = join(log.dir, `app-${day}.log`);
  if (day !== log.day) {
    mkdirSync(log.dir, { recursive: true });
    prune(log.dir, day);
    log.day = day;
    log.bytes = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
  }

  const line = `${now} ${level} ${forLog(text).slice(0, MAX_LINE_CHARS)}\n`;
  const bytes = Buffer.byteLength(line);
  if (log.bytes + bytes > MAX_FILE_BYTES) {
    renameSync(path, join(log.dir, `app-${day}.1.log`));
    log.bytes = 0;
  }
  // At once, so that the last lines before a crash are there. They are few.
  appendFileSync(path, line, { mode: 0o600 });
  log.bytes += bytes;
}

/** Write a copy of the console to files in `dir`, until the returned function is called. */
export function startLogFile(dir: string): () => void {
  const log: LogFile = { dir, day: "", bytes: 0 };
  const levels = ["log", "warn", "error"] as const;
  const originals = levels.map((level) => console[level]);
  for (const [index, level] of levels.entries()) {
    console[level] = (...args: unknown[]) => {
      originals[index]!(...args);
      try {
        append(log, level, format(...args));
      } catch {
        // A full disk must not stop the work the line is about.
      }
    };
  }

  const memory = () => {
    const megabytes = Math.round(process.memoryUsage.rss() / 1024 ** 2);
    console.log(`[memory] ${megabytes} MB in use by this app, without ComfyUI`);
  };
  const timer = setInterval(memory, MEMORY_INTERVAL_MS);
  timer.unref();

  return () => {
    clearInterval(timer);
    for (const [index, level] of levels.entries()) console[level] = originals[index]!;
  };
}
