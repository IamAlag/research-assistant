'use client';

/**
 * ResearchApp — the signed-in application.
 *
 * 3-column layout:
 * - Left: saved chats + documents (upload, select which to ask about, delete)
 * - Center: chat
 * - Right: the agent's live reasoning steps and retrieved passages
 */

import { useState, useCallback, useRef, useEffect } from 'react';
import { Brain as ThinkingIcon } from 'lucide-react';
import { motion } from 'framer-motion';
import Header from '@/components/shared/Header';
import DocumentSidebar from '@/components/documents/DocumentSidebar';
import ChatContainer from '@/components/chat/ChatContainer';
import ThinkingPanel from '@/components/thinking/ThinkingPanel';
import type { DocumentMetadata } from '@/types/document';
import type {
  ChatMessage,
  ThinkingStep,
  Citation,
  StreamEvent,
  ConversationRef,
  ConversationSummary,
} from '@/types/chat';
import type { ScoredChunk } from '@/types/retrieval';
import { generateMessageId } from '@/lib/utils/id-generator';

interface ResearchAppProps {
  user: { id: string; name: string; login: string; image?: string };
  authEnabled: boolean;
}

/** A 401 means the session expired: reload to show the sign-in screen. */
function handleUnauthorized(response: Response): boolean {
  if (response.status === 401) {
    window.location.reload();
    return true;
  }
  return false;
}

function citationsToSearchResults(citations: Citation[]): ScoredChunk[] {
  return citations.map((c) => ({
    chunk: {
      chunkId: c.chunkId,
      documentId: c.documentId,
      documentName: c.documentName,
      content: c.quotation,
      pageNumber: c.pageNumber,
      sectionHeading: c.sectionHeading,
      chunkIndex: 0,
      tokenCount: 0,
      startOffset: 0,
      endOffset: 0,
    },
    similarityScore: c.relevanceScore,
    finalScore: c.relevanceScore,
  }));
}

export default function ResearchApp({ user, authEnabled }: ResearchAppProps) {
  // Layout state
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [thinkingOpen, setThinkingOpen] = useState(false);

  // Documents
  const [documents, setDocuments] = useState<DocumentMetadata[]>([]);
  const [isUploading, setIsUploading] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  // Conversations
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);

  // Chat
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [suggestedQuestions, setSuggestedQuestions] = useState<string[]>([]);

  // Thinking panel
  const [thinkingSteps, setThinkingSteps] = useState<ThinkingStep[]>([]);
  const [searchResults, setSearchResults] = useState<ScoredChunk[]>([]);

  const lastUserMessageRef = useRef<string>('');

  const refreshDocuments = useCallback(async () => {
    try {
      const response = await fetch('/api/documents');
      if (handleUnauthorized(response)) return;
      if (response.ok) {
        const data = (await response.json()) as { documents?: DocumentMetadata[] };
        const docs = data.documents || [];
        setDocuments(docs);
        // Drop selections for documents that no longer exist.
        setSelectedIds((prev) => new Set(Array.from(prev).filter((id) => docs.some((d) => d.id === id))));
      }
    } catch (error) {
      console.error('Failed to fetch documents:', error);
    }
  }, []);

  const refreshConversations = useCallback(async () => {
    try {
      const response = await fetch('/api/conversations');
      if (handleUnauthorized(response)) return;
      if (response.ok) {
        const data = (await response.json()) as { conversations?: ConversationSummary[] };
        setConversations(data.conversations || []);
      }
    } catch (error) {
      console.error('Failed to fetch conversations:', error);
    }
  }, []);

  useEffect(() => {
    queueMicrotask(() => {
      void refreshDocuments();
      void refreshConversations();
    });
  }, [refreshDocuments, refreshConversations]);

  const handleDeleteDocument = useCallback(async (id: string) => {
    try {
      const response = await fetch(`/api/documents?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (handleUnauthorized(response)) return;
      if (response.ok) {
        setDocuments((prev) => prev.filter((d) => d.id !== id));
        setSelectedIds((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      }
    } catch (error) {
      console.error('Failed to delete document:', error);
    }
  }, []);

  const toggleSelected = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const resetChatView = useCallback(() => {
    setMessages([]);
    setSuggestedQuestions([]);
    setThinkingSteps([]);
    setSearchResults([]);
  }, []);

  const handleNewConversation = useCallback(() => {
    if (isLoading) return;
    setActiveConversationId(null);
    resetChatView();
  }, [isLoading, resetChatView]);

  const handleSelectConversation = useCallback(async (id: string) => {
    if (isLoading || id === activeConversationId) return;
    try {
      const response = await fetch(`/api/conversations/${encodeURIComponent(id)}`);
      if (handleUnauthorized(response)) return;
      if (!response.ok) {
        await refreshConversations();
        return;
      }
      const data = (await response.json()) as { messages: ChatMessage[] };
      resetChatView();
      setActiveConversationId(id);
      setMessages(data.messages.map((m) => ({ ...m, isStreaming: false })));

      const lastAssistant = [...data.messages].reverse().find((m) => m.role === 'assistant');
      if (lastAssistant) {
        setThinkingSteps(lastAssistant.thinkingSteps ?? []);
        setSearchResults(citationsToSearchResults(lastAssistant.citations ?? []));
        setSuggestedQuestions(lastAssistant.suggestedQuestions ?? []);
      }
      const lastUser = [...data.messages].reverse().find((m) => m.role === 'user');
      lastUserMessageRef.current = lastUser?.content ?? '';
    } catch (error) {
      console.error('Failed to load conversation:', error);
    }
  }, [isLoading, activeConversationId, refreshConversations, resetChatView]);

  const handleDeleteConversation = useCallback(async (id: string) => {
    if (isLoading) return;
    try {
      const response = await fetch(`/api/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (handleUnauthorized(response)) return;
      setConversations((prev) => prev.filter((c) => c.id !== id));
      if (id === activeConversationId) {
        setActiveConversationId(null);
        resetChatView();
      }
    } catch (error) {
      console.error('Failed to delete conversation:', error);
    }
  }, [isLoading, activeConversationId, resetChatView]);

  /**
   * Send a message and process the streaming response.
   */
  const handleSendMessage = useCallback(async (content: string) => {
    if (isLoading) return;

    lastUserMessageRef.current = content;
    setIsLoading(true);
    setThinkingSteps([]);
    setSearchResults([]);
    setSuggestedQuestions([]);

    const userMessage: ChatMessage = {
      id: generateMessageId(),
      role: 'user',
      content,
      timestamp: new Date().toISOString(),
    };
    const assistantId = generateMessageId();
    const assistantMessage: ChatMessage = {
      id: assistantId,
      role: 'assistant',
      content: '',
      timestamp: new Date().toISOString(),
      isStreaming: true,
      citations: [],
      thinkingSteps: [],
    };
    setMessages((prev) => [...prev, userMessage, assistantMessage]);
    setThinkingOpen(true);

    const updateAssistant = (patch: (msg: ChatMessage) => Partial<ChatMessage>) =>
      setMessages((prev) => prev.map((msg) => (msg.id === assistantId ? { ...msg, ...patch(msg) } : msg)));

    try {
      const response = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: content,
          conversationId: activeConversationId ?? undefined,
          documentIds: selectedIds.size > 0 ? Array.from(selectedIds) : undefined,
        }),
      });

      if (handleUnauthorized(response)) return;
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error || `Chat request failed: ${response.status} ${response.statusText}`);
      }

      const reader = response.body?.getReader();
      if (!reader) throw new Error('No response body');

      const decoder = new TextDecoder();
      let buffer = '';
      const collectedSteps: ThinkingStep[] = [];

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const events = buffer.split('\n\n');
        buffer = events.pop() || '';

        for (const raw of events) {
          if (!raw.startsWith('data: ')) continue;

          let event: StreamEvent;
          try {
            event = JSON.parse(raw.slice(6)) as StreamEvent;
          } catch {
            continue; // Skip malformed events
          }

          switch (event.type) {
            case 'conversation': {
              const ref = event.data as ConversationRef;
              setActiveConversationId(ref.id);
              break;
            }

            case 'thinking': {
              const step = event.data as ThinkingStep;
              setThinkingSteps((prev) => {
                const i = prev.findIndex((s) => s.id === step.id);
                if (i < 0) return [...prev, step];
                const updated = [...prev];
                updated[i] = step;
                return updated;
              });
              // Steps are sent twice (active, then complete): keep only the latest version.
              const i = collectedSteps.findIndex((s) => s.id === step.id);
              if (i >= 0) collectedSteps[i] = step;
              else collectedSteps.push(step);
              break;
            }

            case 'content': {
              const chunk = event.data as string;
              updateAssistant((msg) => ({ content: msg.content + chunk }));
              break;
            }

            case 'citations': {
              const citations = event.data as Citation[];
              updateAssistant(() => ({ citations }));
              setSearchResults(citationsToSearchResults(citations));
              break;
            }

            case 'suggestions': {
              const suggestions = event.data as string[];
              setSuggestedQuestions(suggestions);
              updateAssistant(() => ({ suggestedQuestions: suggestions }));
              break;
            }

            case 'error': {
              const { message } = event.data as { message: string };
              updateAssistant(() => ({ content: `⚠️ Error: ${message}`, isStreaming: false }));
              break;
            }

            case 'done': {
              updateAssistant(() => ({ isStreaming: false, thinkingSteps: [...collectedSteps] }));
              break;
            }
          }
        }
      }
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : 'An error occurred';
      updateAssistant(() => ({ content: `⚠️ ${errorMsg}`, isStreaming: false }));
    } finally {
      // If the stream ended without a 'done' event, don't leave the message stuck streaming.
      setMessages((prev) =>
        prev.map((msg) => (msg.id === assistantId && msg.isStreaming ? { ...msg, isStreaming: false } : msg))
      );
      setIsLoading(false);
      void refreshConversations();
    }
  }, [isLoading, activeConversationId, selectedIds, refreshConversations]);

  /**
   * Regenerate the last answer: asks the same question again in this conversation.
   */
  const handleRegenerate = useCallback(() => {
    if (lastUserMessageRef.current && !isLoading) {
      // Remove the last answer and its question; handleSendMessage adds the question again.
      setMessages((prev) => {
        const lastAssistantIdx = prev.map((m) => m.role).lastIndexOf('assistant');
        if (lastAssistantIdx < 0) return prev;
        const cut = lastAssistantIdx > 0 && prev[lastAssistantIdx - 1].role === 'user'
          ? lastAssistantIdx - 1
          : lastAssistantIdx;
        return prev.slice(0, cut);
      });
      void handleSendMessage(lastUserMessageRef.current);
    }
  }, [isLoading, handleSendMessage]);

  return (
    <div className="h-screen flex flex-col overflow-hidden">
      <Header
        documentCount={documents.length}
        onToggleSidebar={() => setSidebarOpen(!sidebarOpen)}
        sidebarOpen={sidebarOpen}
        user={user}
        authEnabled={authEnabled}
      />

      <div className="flex-1 flex overflow-hidden">
        <DocumentSidebar
          documents={documents}
          isOpen={sidebarOpen}
          isUploading={isUploading}
          setIsUploading={setIsUploading}
          onUploadComplete={refreshDocuments}
          onDeleteDocument={handleDeleteDocument}
          selectedIds={selectedIds}
          onToggleSelected={toggleSelected}
          onClearSelection={() => setSelectedIds(new Set())}
          conversations={conversations}
          activeConversationId={activeConversationId}
          isBusy={isLoading}
          onSelectConversation={handleSelectConversation}
          onNewConversation={handleNewConversation}
          onDeleteConversation={handleDeleteConversation}
        />

        <ChatContainer
          messages={messages}
          isLoading={isLoading}
          hasDocuments={documents.length > 0}
          onSend={handleSendMessage}
          onRegenerate={handleRegenerate}
          suggestedQuestions={suggestedQuestions}
        />

        {!thinkingOpen && (
          <motion.button
            onClick={() => setThinkingOpen(true)}
            className="absolute right-4 top-16 z-40 p-2 rounded-lg glass
                       text-[var(--text-secondary)] hover:text-[var(--text-primary)]
                       transition-colors"
            whileTap={{ scale: 0.9 }}
            initial={{ opacity: 0, x: 20 }}
            animate={{ opacity: 1, x: 0 }}
            id="open-thinking-panel"
            aria-label="Show reasoning panel"
          >
            <ThinkingIcon size={16} />
          </motion.button>
        )}

        <ThinkingPanel
          steps={thinkingSteps}
          searchResults={searchResults}
          isOpen={thinkingOpen}
          onClose={() => setThinkingOpen(false)}
        />
      </div>
    </div>
  );
}
