/**
 * Who may sign in. Kept free of Next.js / Auth.js imports so it is easy to test.
 */

/** Parse ALLOWED_GITHUB_USERS. An empty list means anyone with a GitHub account may sign in. */
export function parseAllowlist(raw: string | undefined): Set<string> {
  return new Set(
    (raw ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

export function isLoginAllowed(login: string | undefined, allowlist: Set<string>): boolean {
  if (allowlist.size === 0) return true;
  return Boolean(login) && allowlist.has(login!.toLowerCase());
}
