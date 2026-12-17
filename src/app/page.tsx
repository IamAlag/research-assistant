/**
 * Home page (server component).
 *
 * Signed in: the research app, scoped to the user's private workspace.
 * Signed out: the sign-in screen. Production without auth configured: a setup notice.
 */

import ResearchApp from '@/components/ResearchApp';
import SignInScreen from '@/components/auth/SignInScreen';
import { getCurrentUser, isAuthConfigured } from '@/auth';

export const dynamic = 'force-dynamic';

export default async function HomePage() {
  const user = await getCurrentUser();

  if (!user) {
    return <SignInScreen configured={isAuthConfigured} />;
  }

  return <ResearchApp user={user} authEnabled={isAuthConfigured} />;
}
