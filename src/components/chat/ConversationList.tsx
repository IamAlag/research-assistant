'use client';

/**
 * ConversationList — saved chats in the sidebar, with "New chat" and delete.
 */

import { MessageSquare, Plus, Trash2 } from 'lucide-react';
import type { ConversationSummary } from '@/types/chat';

interface ConversationListProps {
  conversations: ConversationSummary[];
  activeId: string | null;
  disabled: boolean;
  onSelect: (id: string) => void;
  onNew: () => void;
  onDelete: (id: string) => void;
}

function relativeTime(iso: string): string {
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

export default function ConversationList({
  conversations,
  activeId,
  disabled,
  onSelect,
  onNew,
  onDelete,
}: ConversationListProps) {
  return (
    <section className="p-3 border-b border-[var(--border-color)]" aria-label="Conversations">
      <div className="flex items-center gap-2 mb-2">
        <MessageSquare size={14} className="text-[var(--color-primary-400)]" />
        <h2 className="text-sm font-semibold text-[var(--text-primary)]">Chats</h2>
        <button
          onClick={onNew}
          disabled={disabled}
          className="ml-auto flex items-center gap-1 text-[11px] px-2 py-1 rounded-md
                     bg-[var(--color-primary-500)]/15 text-[var(--color-primary-300)]
                     hover:bg-[var(--color-primary-500)]/25 disabled:opacity-50 transition-colors"
          id="new-chat"
        >
          <Plus size={12} /> New chat
        </button>
      </div>

      {conversations.length === 0 ? (
        <p className="text-[11px] text-[var(--text-tertiary)] px-1 py-1">Your conversations will appear here.</p>
      ) : (
        <ul className="max-h-48 overflow-y-auto space-y-0.5">
          {conversations.map((c) => (
            <li key={c.id} className="group flex items-center">
              <button
                onClick={() => onSelect(c.id)}
                disabled={disabled}
                aria-current={c.id === activeId ? 'true' : undefined}
                className={`flex-1 min-w-0 text-left px-2 py-1.5 rounded-md transition-colors disabled:opacity-60
                  ${c.id === activeId
                    ? 'bg-[var(--color-primary-500)]/15 text-[var(--text-primary)]'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--color-glass-light)]'}`}
              >
                <span className="block text-xs truncate">{c.title}</span>
                <span className="block text-[10px] text-[var(--text-tertiary)]">{relativeTime(c.updatedAt)}</span>
              </button>
              <button
                onClick={() => onDelete(c.id)}
                disabled={disabled}
                className="opacity-0 group-hover:opacity-100 focus:opacity-100 p-1 rounded-md text-[var(--text-tertiary)]
                           hover:text-[var(--color-error-400)] hover:bg-[var(--color-error-500)]/20 transition-all"
                aria-label={`Delete conversation ${c.title}`}
              >
                <Trash2 size={12} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
