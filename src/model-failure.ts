/** Why a model is not in place, in a form that can leave this machine. */

/** A server words these for its users, so a name here must keep its meaning. */
export type ModelFailureCode =
  /** The file at the source is not as large as the manifest says. */
  | "size"
  /** It ended early, or was not written in full. */
  | "incomplete"
  | "hash"
  /** The source refused. */
  | "http"
  | "connection"
  | "stalled"
  | "disk-full"
  /** A file here could not be read, written or replaced. */
  | "file"
  | "other";

export type ModelFailure = {
  /** "dest/filename", as in `readyModels`. */
  model: string;
  code: ModelFailureCode;
  message: string;
  /** When, in milliseconds. */
  at: number;
};

/** The message is sent to job servers: no path, no address. */
export class ModelError extends Error {
  constructor(
    readonly code: ModelFailureCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

const MESSAGE_LIMIT = 200;

/**
 * What to tell a server about an error. The words of the system are left out,
 * because they name folders and with them often a person; its code is enough.
 */
export function describeFailure(err: unknown): Pick<ModelFailure, "code" | "message"> {
  if (err instanceof ModelError) {
    return { code: err.code, message: err.message.slice(0, MESSAGE_LIMIT) };
  }
  const code = err instanceof Error && "code" in err ? err.code : undefined;
  if (typeof code !== "string" || !/^E[A-Z0-9]{2,20}$/.test(code)) {
    return { code: "other", message: "" };
  }
  return { code: code === "ENOSPC" ? "disk-full" : "file", message: code };
}
