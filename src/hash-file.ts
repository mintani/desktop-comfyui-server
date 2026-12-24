import { open } from "node:fs/promises";

const PIECE_BYTES = 1024 * 1024;

/**
 * The SHA-256 of a file of any size, holding one piece of it at a time.
 *
 * Not `Bun.file().stream()`: on Windows Bun 1.3.13 never gives back what it
 * read that way, so checking 12 GB of models left the app holding 15 GB.
 */
export async function hashFile(path: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  const piece = Buffer.allocUnsafe(PIECE_BYTES);
  const file = await open(path);
  try {
    for (;;) {
      const { bytesRead } = await file.read(piece, 0, piece.length);
      if (bytesRead === 0) return hasher.digest("hex");
      hasher.update(piece.subarray(0, bytesRead));
    }
  } finally {
    await file.close();
  }
}
