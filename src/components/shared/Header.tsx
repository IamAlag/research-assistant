'use client';

/**
 * Header — App top bar with branding, controls, and status indicators.
 */

import { Brain, LogOut, Sparkles } from 'lucide-react';
import { motion } from 'framer-motion';
import ThemeToggle from './ThemeToggle';
import { signOutAction } from '@/app/actions';

interface HeaderProps {
  documentCount: number;
  onToggleSidebar: () => void;
  sidebarOpen: boolean;
  user: { name: string; login: string; image?: string };
  authEnabled: boolean;
}

export default function Header({ documentCount, onToggleSidebar, sidebarOpen, user, authEnabled }: HeaderProps) {
  return (
    <header className="h-14 flex items-center justify-between px-4 border-b border-[var(--border-color)]
                        bg-[var(--bg-secondary)] z-50 relative">
      {/* Left — Logo and brand */}
      <div className="flex items-center gap-3">
        <motion.button
          onClick={onToggleSidebar}
          className="flex items-center gap-2 group"
          whileHover={{ scale: 1.02 }}
          whileTap={{ scale: 0.98 }}
          id="sidebar-toggle"
          aria-expanded={sidebarOpen}
          aria-controls="document-sidebar"
          aria-label={sidebarOpen ? 'Hide documents sidebar' : 'Show documents sidebar'}
        >
          <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-[var(--color-primary-500)] 
                          to-[var(--color-primary-700)] flex items-center justify-center
                          shadow-lg shadow-[var(--color-primary-500)]/20">
            <Brain size={18} className="text-white" />
          </div>
          <div className="flex flex-col items-start">
            <span className="text-sm font-bold text-[var(--text-primary)] tracking-tight">
              Research Assistant
            </span>
            <span className="text-[10px] text-[var(--text-tertiary)] leading-none">
              AI-Powered Document Analysis
            </span>
          </div>
        </motion.button>
      </div>

      {/* Center — Status */}
      <div className="hidden md:flex items-center gap-2 text-xs text-[var(--text-tertiary)]">
        <Sparkles size={12} className="text-[var(--color-primary-400)]" />
        <span>
          {documentCount > 0 
            ? `${documentCount} document${documentCount !== 1 ? 's' : ''} loaded`
            : 'Upload documents to begin'}
        </span>
      </div>

      {/* Right — Controls */}
      <div className="flex items-center gap-3">
        <ThemeToggle />
        <div className="flex items-center gap-2" title={`Signed in as ${user.login}`}>
          {user.image ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={user.image} alt="" width={24} height={24} className="w-6 h-6 rounded-full" />
          ) : (
            <span className="w-6 h-6 rounded-full bg-[var(--color-primary-500)]/20 text-[var(--color-primary-300)]
                             text-[11px] font-semibold flex items-center justify-center">
              {user.name.slice(0, 1).toUpperCase()}
            </span>
          )}
          <span className="hidden sm:inline text-xs text-[var(--text-secondary)]">{user.login}</span>
        </div>
        {authEnabled && (
          <form action={signOutAction}>
            <button
              type="submit"
              className="p-1.5 rounded-md text-[var(--text-tertiary)] hover:text-[var(--text-primary)]
                         hover:bg-[var(--color-glass-light)] transition-colors"
              aria-label="Sign out"
              title="Sign out"
            >
              <LogOut size={14} />
            </button>
          </form>
        )}
      </div>
    </header>
  );
}
