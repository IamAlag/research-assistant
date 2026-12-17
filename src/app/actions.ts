'use server';

import { signIn, signOut, isAuthConfigured } from '@/auth';

export async function signInWithGitHub() {
  await signIn('github', { redirectTo: '/' });
}

export async function signOutAction() {
  if (isAuthConfigured) await signOut({ redirectTo: '/' });
}
