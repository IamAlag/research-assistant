# Multi-Document Research Assistant

A document research workspace built with **Next.js, React, TypeScript, LangChain.js, Groq-hosted Llama models, and optional Upstash Redis persistence**. Upload PDFs, text files, or Markdown documents, ask questions across them, and inspect source references.

> **Project status:** Personal engineering project / portfolio prototype. It demonstrates an AI application architecture; it is not presented as a production-audited or security-certified service.

![Research Assistant interface](https://github.com/user-attachments/assets/41747250-696f-43a8-913d-0fcf2423f16b)

## New here? Start with the learning guides

- **[Beginner guide: understand and run the project](docs/START_HERE.md)** — plain-English explanations, setup steps, code map, vocabulary, and a learning plan.
- **[Interview notes](docs/INTERVIEW_NOTES.md)** — concise explanations, likely questions, trade-offs, and practice checklist.
- **[Portfolio learning roadmap](docs/PORTFOLIO_LEARNING_ROADMAP.md)** — how the two projects fit together, Git/GitHub basics, and a 10-day study plan.
- [Architecture and engineering notes](docs/architecture.md) — design decisions and limitations.

## Why this project exists

A basic chatbot can answer from general model knowledge and make unsupported claims. A document research assistant should retrieve evidence from the user's own material and make it possible to inspect where an answer came from.

This project explores document ingestion, chunking, retrieval, evidence evaluation, query refinement, synthesis, and source citations.

## Features

- **GitHub sign-in with private workspaces.** Each user's documents and chats are stored under their own account; an optional allowlist limits who can sign in.
- Ingestion for PDF, TXT, and Markdown files, with real page numbers for PDF citations.
- **Semantic search** with a sentence-embedding model (all-MiniLM-L6-v2) that runs on the server, falling back to keyword-style hashing vectors if the model cannot load.
- Balanced retrieval across documents, iterative retrieval when evidence is weak, and a choice of which documents a question may use.
- Source-linked answers streamed with the agent's live reasoning steps.
- **Saved chat history** you can reopen, continue and delete.
- **Per-user rate limits** on questions and uploads to protect the LLM quota.
- Optional Upstash Redis persistence, consistent across serverless instances; in-memory otherwise.
- Unit and integration tests run in CI on every push.

## Architecture at a glance

```mermaid
flowchart TD
    A[PDF / TXT / Markdown] --> B[Upload API]
    B --> C[Parse and chunk]
    C --> D[Create local vectors]
    D --> E[(Chunk and document storage)]
    F[User question] --> G[Plan and retrieve]
    E --> G
    G --> H{Evidence sufficient?}
    H -- No --> I[Refine and retrieve again]
    I --> G
    H -- Yes --> J[Generate answer with LLM]
    J --> K[Answer with source references]
```

## Technology

| Area | Tools |
|---|---|
| Web application | Next.js App Router, React, TypeScript |
| Styling and interaction | Tailwind CSS, Framer Motion, Lucide |
| AI workflow | LangChain.js and custom orchestration |
| Chat model provider | Groq-hosted Llama models |
| Authentication | Auth.js (NextAuth v5) with GitHub OAuth, JWT sessions |
| Embeddings | all-MiniLM-L6-v2 via transformers.js (ONNX, on the server), hashing fallback |
| Document processing | PDF parsing, text splitting, Markdown rendering |
| Persistence and rate limiting | Optional Upstash Redis and @upstash/ratelimit; in-memory fallbacks |
| Testing and CI | Vitest; GitHub Actions runs lint, type-check, tests and build |

## Run locally

### Requirements

- Node.js 22 (the version used by CI)
- npm
- A Groq API key
- For sign-in: a GitHub OAuth app (optional locally)
- Optional: Upstash Redis for persistence

### Setup

```bash
git clone https://github.com/IamAlag/research-assistant.git
cd research-assistant
npm ci
```

Copy `.env.example` to `.env.local` and fill in at least `GROQ_API_KEY`:

```bash
cp .env.example .env.local
```

Without the GitHub sign-in variables, `npm run dev` runs as a single local user, which is the quickest way to try the app. A production deployment refuses to run without sign-in configured.

**Setting up GitHub sign-in**

1. Create an OAuth app at GitHub → Settings → Developer settings → OAuth Apps.
2. Homepage URL: your site (for example `http://localhost:3000`). Callback URL: `<your site>/api/auth/callback/github`.
3. Put its client ID and secret in `AUTH_GITHUB_ID` and `AUTH_GITHUB_SECRET`, and generate `AUTH_SECRET` with `npx auth secret`.
4. Optionally set `ALLOWED_GITHUB_USERS` to a comma-separated list of GitHub logins.

**Embedding model.** The first upload or question downloads the model (about 23 MB) from Hugging Face and caches it. Set `EMBEDDING_PROVIDER=hash` to skip it.

Never commit real API keys, tokens, or database credentials.

Start the development server:

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

Useful checks:

```bash
npm run lint
npx tsc --noEmit
npm test
npm run build
```

## Repository map

```text
src/auth.ts                  # GitHub sign-in (Auth.js) and current-user helper
src/app/api/upload/          # Upload and ingest documents
src/app/api/chat/            # Chat request and streamed response
src/app/api/documents/       # Document catalogue operations
src/app/api/conversations/   # Saved chat history
src/lib/api-guard.ts         # Auth and rate-limit checks shared by API routes
src/components/chat/         # Chat UI, messages, citations
src/components/documents/    # Upload UI and document list
src/lib/services/            # Orchestration, retrieval, model, storage, embeddings
src/lib/prompts/             # Instructions for workflow stages
src/lib/config.ts            # Environment variables and defaults
.github/workflows/ci.yml     # Automated validation
docs/START_HERE.md           # Beginner-friendly learning guide
docs/INTERVIEW_NOTES.md      # Interview preparation
docs/architecture.md         # Architecture and trade-offs
tests/                       # Vitest unit and integration tests
```

## Engineering trade-offs and limitations

- **Embeddings run on the server.** The first request on a cold serverless instance loads the model (a few seconds). If it cannot load, search falls back to hashing vectors, which only match shared words.
- **Retrieval is not proof of correctness.** Relevant passages can be missed, and a model can misinterpret retrieved evidence.
- **Citations must be verified.** Source references improve inspectability but do not guarantee every claim is supported.
- **In-memory mode is temporary.** Data may be lost between restarts or serverless instances.
- **Uploaded files are untrusted input.** Document text is escaped before it reaches the model, but prompt injection is not fully solved. Do not upload confidential material to an unreviewed deployment.
- **Vercel limits request bodies to about 4.5 MB**, so larger files need a direct-to-storage upload (see next improvements).
- **Evaluation is ongoing.** A useful benchmark should measure retrieval quality, citation support, answer correctness, latency, and provider cost on a documented question set.

## Next improvements

- Measure retrieval quality (hashing vs. MiniLM) on a labelled question set.
- Direct-to-storage uploads for files over 4.5 MB, plus Word documents and OCR for scanned PDFs.
- Clickable citations that open the PDF at the cited page.
- Detect and flag prompt-injection attempts inside uploaded documents.
- Track latency and model cost per request.

## About

Built by [Alagappan](https://github.com/IamAlag) as a hands-on project exploring grounded LLM applications and full-stack AI engineering. Feedback and issue reports are welcome.
