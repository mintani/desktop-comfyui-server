/**
 * Choices about how the page looks, kept in cookies. The desktop app serves the
 * page from a new port at every launch, and `localStorage` is separate for each
 * port; cookies are not. The script in `index.html` reads them as well, before
 * the first paint.
 */

/** Browsers keep a cookie for 400 days at most. Written again at every load. */
const MAX_AGE_S = 400 * 24 * 60 * 60;

type Choice = "theme" | "lang";

export function remember(name: Choice, value: string): void {
  document.cookie = `ui_${name}=${value}; Path=/; SameSite=Strict; Max-Age=${MAX_AGE_S}`;
}

export function recall(name: Choice): string | null {
  const found = new RegExp(`(?:^|; )ui_${name}=([^;]*)`).exec(document.cookie);
  if (found) return found[1] ?? null;
  try {
    // Where versions before 0.7.1 kept it.
    return localStorage.getItem(name);
  } catch {
    return null;
  }
}
