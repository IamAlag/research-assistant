/**
 * Authentication (Auth.js v5, GitHub sign-in).
 *
 * - Sessions are stateless JWTs in an encrypted cookie, so no user database is needed.
 * - Each user is identified by their numeric GitHub id (stable even if they rename),
 *   and every document, chunk and conversation is stored under that id.
 * - ALLOWED_GITHUB_USERS (comma-separated logins) optionally restricts who can sign in,
 *   which matters because every question spends the owner's Groq quota.
 * - Local development without GitHub credentials runs as a single "local" user.
 *   Production without credentials refuses requests instead of running unprotected.
 */

import NextAuth from 'next-auth';
import GitHub from 'next-auth/providers/github';
import { isLoginAllowed, parseAllowlist } from '@/lib/auth-allowlist';

export interface AppUser {
  id: string;
  name: string;
  login: string;
  image?: string;
}

export const isAuthConfigured = Boolean(process.env.AUTH_GITHUB_ID && process.env.AUTH_GITHUB_SECRET);

const LOCAL_USER: AppUser = { id: 'local', name: 'Local developer', login: 'local' };

const allowlist = parseAllowlist(process.env.ALLOWED_GITHUB_USERS);

export const { handlers, auth, signIn, signOut } = NextAuth({
  providers: isAuthConfigured ? [GitHub] : [],
  session: { strategy: 'jwt' },
  trustHost: true,
  callbacks: {
    signIn({ profile }) {
      return isLoginAllowed(profile?.login as string | undefined, allowlist);
    },
    jwt({ token, profile }) {
      // `profile` is only present on the sign-in request; afterwards the token carries it.
      if (profile) {
        token.uid = `gh_${profile.id}`;
        token.login = profile.login as string;
      }
      return token;
    },
    session({ session, token }) {
      if (session.user) {
        (session.user as typeof session.user & { id: string; login: string }).id = token.uid as string;
        (session.user as typeof session.user & { login: string }).login = token.login as string;
      }
      return session;
    },
  },
});

/** The signed-in user, the local dev user, or null. */
export async function getCurrentUser(): Promise<AppUser | null> {
  if (!isAuthConfigured) {
    return process.env.NODE_ENV === 'production' ? null : LOCAL_USER;
  }

  const session = await auth();
  const user = session?.user as (AppUser & { email?: string }) | undefined;
  if (!user?.id) return null;
  return { id: user.id, name: user.name ?? user.login, login: user.login, image: user.image ?? undefined };
}
