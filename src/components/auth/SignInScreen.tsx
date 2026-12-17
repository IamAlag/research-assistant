/**
 * SignInScreen — shown to signed-out visitors.
 */

import { Brain, Lock, FileSearch, Quote } from 'lucide-react';
import { signInWithGitHub } from '@/app/actions';

function GitHubMark() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
    </svg>
  );
}

const FEATURES = [
  { icon: FileSearch, text: 'Ask questions across all your papers at once' },
  { icon: Quote, text: 'Every answer cites the document, page and passage' },
  { icon: Lock, text: 'Your documents and chats are private to your account' },
];

export default function SignInScreen({ configured }: { configured: boolean }) {
  return (
    <main className="min-h-screen flex items-center justify-center p-6">
      <div className="w-full max-w-md rounded-2xl border border-[var(--border-color)] bg-[var(--bg-secondary)] p-8 shadow-xl">
        <div className="flex items-center gap-3 mb-6">
          <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-[var(--color-primary-500)] to-[var(--color-primary-700)] flex items-center justify-center">
            <Brain size={22} className="text-white" />
          </div>
          <div>
            <h1 className="text-lg font-bold text-[var(--text-primary)]">Research Assistant</h1>
            <p className="text-xs text-[var(--text-tertiary)]">Cited answers from your own documents</p>
          </div>
        </div>

        <ul className="space-y-3 mb-8">
          {FEATURES.map(({ icon: Icon, text }) => (
            <li key={text} className="flex items-center gap-3 text-sm text-[var(--text-secondary)]">
              <Icon size={16} className="text-[var(--color-primary-400)] shrink-0" />
              {text}
            </li>
          ))}
        </ul>

        {configured ? (
          <form action={signInWithGitHub}>
            <button
              type="submit"
              className="w-full flex items-center justify-center gap-2 rounded-lg px-4 py-2.5 text-sm font-semibold
                         bg-[var(--text-primary)] text-[var(--bg-primary)] hover:opacity-90 transition-opacity"
              id="sign-in-github"
            >
              <GitHubMark />
              Sign in with GitHub
            </button>
          </form>
        ) : (
          <p className="text-sm text-[var(--color-error-400)]" role="alert">
            Sign-in is not configured on this server. Set AUTH_SECRET, AUTH_GITHUB_ID and
            AUTH_GITHUB_SECRET (see the README).
          </p>
        )}
      </div>
    </main>
  );
}
