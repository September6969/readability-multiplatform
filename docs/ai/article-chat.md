# Article Chat implementation plan

- Tracking issue: TBD
- Branch: `cyj-aichat`
- Owner: AI / Article Chat
- Baseline date: 2026-07-27
- Contract ADR: `docs/adr/002-article-chat-boundaries.md`
- Source design: local `AI_CHAT_IMPLEMENTATION_PLAN.local.md` (not committed)

## Goal

Add article-centred AI question answering without turning Shale into a general
chat client or weakening its local-first Reader architecture.

The completed feature will:

- open an Article Chat panel from the current Reader article;
- preserve the mounted article, reading position, and Reader/Translation state;
- stream multi-turn answers with stop, failure, retry, and restart recovery;
- use an independently configured Provider route and API key;
- prefer complete article context and disclose every compression mode;
- accept bounded text, PDF, and image attachments;
- accept clipboard images without exposing arbitrary file access to Renderer;
- persist conversations, attachment metadata, successful answers, and context
  caches locally;
- keep credentials, article text, questions, attachment contents, and image
  bytes out of ordinary logs.

## Scope boundaries

In scope:

- one active conversation for each article content version;
- local Reader and bilingual Reader selection-to-chat;
- Provider-neutral multi-turn text and image messages;
- one active Chat run at a time;
- full-article, history-compressed, and article-map context modes;
- deterministic cache identity and invalidation;
- text, Markdown, CSV, JSON, HTML, and text-bearing PDF attachments;
- PNG, JPEG, and WebP images from a file picker or clipboard;
- typed IPC, sender validation, cancellation, and late-event isolation;
- Chat usage accounting;
- Windows 11 and native Wayland verification.

Out of scope:

- general web search or network fact checking;
- cross-article retrieval or multi-article conversations;
- Word, PowerPoint, Excel, archive, audio, or video parsing;
- OCR for scanned PDFs or images;
- image editing or generation;
- Provider-hosted file or conversation state as a correctness dependency;
- injection into cross-origin native Web pages;
- complex multi-thread conversation management;
- concurrent Chat generations.

Article Chat is an additive post-P0 initiative. It does not change the existing
Reader, Summary, Translation, or Advanced Translation acceptance baseline.

## Implementation baseline at CHAT-00

The initiative starts from these repository facts:

- SQLite migrations currently end at `021_add_translation_provider_route`;
- `ai_provider_profile` has independent Summary and Translation routes, while
  Article Chat has no route yet;
- `TextGenerationProviderRequest` currently accepts one composed `prompt`;
- the OpenAI-compatible, Anthropic, and Gemini adapters already own protocol
  mapping and streaming;
- Main and Preload validate domain IPC against the main window;
- `App.tsx` owns `sidebarOpen`, `isReadingFocus`, and the custom article-list
  width;
- the current main page does not use `WorkspaceLayout`;
- `EntryDetail` owns Reader, Summary, Translation, and content lifecycle state.

Implementation must extend these facts incrementally. It must not replace the
current layout system, rebuild the Provider profile table, expose secrets to
Renderer, or move article/context composition into Renderer.

## Frozen product and contract decisions

ADR-002 freezes the following inputs for implementation:

1. Article Chat is available only for a selected article with persisted cleaned
   content.
2. Entering Chat overlays the combined subscription and article-list area while
   keeping `EntryDetail` mounted in the article area.
3. Entry layout state and the user-set list width are restored exactly on exit.
4. Chat gets a third independent Provider route. Existing installations inherit
   the Summary route during migration.
5. Summary and Translation keep the legacy composed `prompt`; Chat uses
   `systemInstruction + messages`.
6. A request cannot contain both `prompt` and `messages`.
7. Full article context is preferred. Compression is observable and never
   silently truncates the article, current question, selection, or current
   images.
8. Renderer sends article IDs and attachment IDs, never full persisted article
   content or local attachment paths.
9. Main validates, normalizes, stores, and reads attachments.
10. Every stream event carries `runId`, `threadId`, `entryId`, and `messageId`.
11. The first release permits one active Chat run and reconciles stale
    `running` rows to `interrupted` on startup.
12. Sensitive content is excluded from normal logs and diagnostic exports.

## Attachment baseline

| Kind | Accepted input | First-release handling |
|---|---|---|
| Text | `.txt`, `.md`, `.csv`, `.json`, `.html` | Main decodes and extracts bounded text |
| PDF | `.pdf` | Main extracts text only; encrypted/scanned/empty PDFs fail explicitly |
| Image | `.png`, `.jpg`, `.jpeg`, `.webp` | Main decodes, bounds-checks, normalizes, hashes, and stores |
| Clipboard image | Renderer-provided bytes from a paste event | Same Main validation path as image files |

Frozen limits:

```text
attachments per message:              5
raw image bytes per attachment:        10 MiB
normalized image bytes per attachment: 5 MiB
decoded pixels per image:              20,000,000
longest normalized image edge:         4096 px
raw text/PDF file bytes:               10 MiB
```

Extracted attachment text is additionally bounded by the request context budget.
No supported attachment may be silently ignored. Unsupported, unsafe, encrypted,
unreadable, or over-budget input produces a stable Chat error before a Provider
request is sent.

## Context modes

| Mode | Condition | Provider input | User-visible disclosure |
|---|---|---|---|
| `full` | Complete article and required conversation fit | Complete article, required history, selection, attachments, question | 使用完整文章上下文 |
| `history-compressed` | Complete article fits after older history is summarized | Complete article, structured history summary, recent turns, current inputs | 已压缩早期对话，文章全文保持完整 |
| `article-map` | Article itself exceeds the safe budget | Cached article map, relevant original passages and neighbours, recent turns, current inputs | 文章过长，正在使用全文分析缓存和相关原文 |

If the minimum safe request still exceeds the selected model budget, Chat fails
with `CHAT_CONTEXT_TOO_LARGE`. It does not silently truncate or silently remove
attachments.

## Milestones

### CHAT-00: Scope, contracts, and ADR

Status: Done

Deliverables:

- tracked scope and milestone plan;
- ADR-002 covering layout, Provider, context, persistence, IPC, attachment,
  privacy, and lifecycle boundaries;
- fixed attachment formats and limits;
- fixed context-mode observability;
- current implementation baseline and expected affected areas;
- no feature code or Schema changes.

Review gate:

- Product/Reader owner confirms entry availability, layout restoration, and
  selection behaviour;
- shared IPC owner confirms request/event and sender-validation boundaries;
- SQLite owner confirms migration ordering, identity, and recovery direction;
- AI owner confirms Provider, prompt, context, and usage boundaries;
- security reviewer confirms attachment, secret, path, and logging boundaries.

CHAT-01 must not start until this gate is accepted.

Completion record (2026-07-27):

- Product owner approved continuation after reviewing the CHAT-00 report;
- ADR-002 is accepted as the implementation boundary;
- no feature code, Schema, dependency, or Preload change was included in
  CHAT-00.

### CHAT-01: Independent Article Chat Provider route

Status: Review

Deliverables:

- migration `022_add_chat_provider_route`;
- independent Chat Provider preset, base URL, model, and secret reference;
- legacy profiles inherit the Summary route;
- Settings card, text connection test, and explicit image-capability test;
- unreferenced-secret cleanup that accounts for all three task routes.

Gate:

- Summary and Translation routing is unchanged;
- Renderer receives only redacted Chat profile metadata;
- save, restart, connection failure, and secure-storage modes are covered;
- no real key is required by automated tests.

Completion record (2026-07-27):

- migration `022_add_chat_provider_route` adds the Chat preset, endpoint, model,
  secret reference, and explicit image capability without rebuilding the
  Provider profile table;
- legacy profiles inherit the Summary route and default image input to off;
- public profile and save contracts now expose three independent routes while
  keeping legacy one-route and two-route requests compatible;
- secret reuse and cleanup now account for Summary, Translation, and Chat;
- Settings renders an independent AI 问答 card with Provider, URL, model, API
  key, image capability, per-task text probes, and a Chat image probe;
- the image probe uses an in-memory 1×1 PNG and maps it to native
  OpenAI-compatible, Anthropic, or Gemini request shapes without persistence;
- Main IPC now validates the current structured save request in addition to
  legacy requests and validates typed capability-test input;
- all 125 test files / 959 tests and TypeScript checks pass; lint reports
  0 errors and 115 pre-existing warnings;
- real Provider probes and human Settings layout review remain opt-in Review
  items.

### CHAT-02: Provider multi-turn and multimodal contract

Status: Pending

Deliverables:

- Provider-neutral messages and text/image content parts;
- exclusive `prompt` versus `messages` request validation;
- OpenAI-compatible, Anthropic, and Gemini mappings;
- deterministic `CHAT_IMAGE_UNSUPPORTED` mapping;
- text and image mock requests.

Gate:

- Summary and Translation regression tests pass unchanged;
- adapter request bodies, roles, images, streaming, usage, finish reasons, and
  cancellation are covered;
- image bytes never enter ordinary logs.

### CHAT-03: Chat Schema and Store

Status: Pending

Deliverables:

- migration `023_create_article_chat`;
- thread, message, run, attachment, and message-attachment tables;
- per-content-version thread identity;
- transactional user-message/run creation;
- interrupted-run startup reconciliation.

Gate:

- migrations preserve existing profiles and AI results;
- content hash changes create a new compatible conversation;
- CRUD, transactions, foreign keys, restart, and recovery are covered.

### CHAT-04: Context cache and compression

Status: Pending

Deliverables:

- migration `024_create_article_context_cache`;
- stable full-context formatting;
- structured early-history compression;
- deterministic segment analysis and article-map creation;
- cache identity, invalidation, budget accounting, and relevance selection.

Gate:

- complete articles are not silently truncated;
- each context mode is deterministic and observable;
- cache changes with content, prompt, compression, or analysis-model identity;
- over-budget input fails before the answer request.

### CHAT-05: ChatService, IPC, and usage

Status: Pending

Deliverables:

- send, cancel, retry, recovery, and stream runtime;
- migration `025_expand_usage_for_chat`;
- Chat request-kind accounting and privacy-safe structured logs;
- typed handlers and minimum Preload API.

Gate:

- success, partial failure, cancellation, retry, busy state, late events, entry
  switching, and shutdown are covered;
- every event carries all four resource identities;
- malformed and unauthorized IPC requests are rejected.

### CHAT-06: Chat layout and base UI

Status: Pending

Deliverables:

- accessible Reader toolbar entry;
- layout snapshot and exact restoration;
- Chat panel, message stream, empty/error states, and Composer;
- send/stop controls and keyboard/IME handling.

Gate:

- four entry layout combinations restore correctly;
- `EntryDetail` remains mounted and reading position is preserved;
- invisible controls are not keyboard reachable;
- listener and stream cleanup is covered.

### CHAT-07: File attachments

Status: Pending

Deliverables:

- Main-owned file picker and bounded extraction;
- text, HTML, and PDF parsing;
- attachment chips and draft removal;
- expiry and orphan cleanup.

Gate:

- fake extensions, unsupported files, encrypted/scanned PDFs, oversized content,
  partial failures, and safe cleanup are covered;
- Renderer never receives or supplies arbitrary persisted file paths.

### CHAT-08: Images and clipboard paste

Status: Pending

Deliverables:

- Main `nativeImage` validation and normalization;
- content-addressed local storage;
- file upload, clipboard paste, previews, and removal;
- multimodal Chat sends and capability failures.

Gate:

- PNG, JPEG, WebP, transparent images, mixed text/image paste, duplicate hashes,
  unsafe dimensions, and unsupported models are covered;
- failed image import does not erase text or successful sibling attachments.

### CHAT-09: Selection-to-chat

Status: Pending

Deliverables:

- bounded local Reader selection detection;
- “询问模型” menu alongside inline Translation;
- Chat prefill without automatic send;
- complete overlay lifecycle cleanup.

Gate:

- local Reader and bilingual Reader work;
- Chat, Settings, dialogs, cross-origin Web, and untrusted frames cannot trigger
  the menu;
- scroll, resize, entry switch, collapsed selection, Escape, and unmount close
  the overlay.

### CHAT-10: Integration and release hardening

Status: Pending

Deliverables:

- combined regression and privacy canaries;
- migration `001` through `025` and current `021` through `025`;
- Windows package/start and native Wayland smoke tests;
- opt-in real text/image Provider checks;
- verification record and known limitations.

Gate:

- automated suites pass;
- required human GUI/platform checks are recorded;
- public-contract, Schema, Preload, Reader, and security reviewers sign off;
- no credential or private content appears in logs, fixtures, or diagnostics.

## Dependency order

```text
CHAT-00
   ↓
CHAT-01 → CHAT-02
   ↓         ↓
CHAT-03 → CHAT-04
      ↘     ↙
       CHAT-05
          ↓
       CHAT-06
       ↙    ↘
 CHAT-07  CHAT-09
     ↓
 CHAT-08
     ↓
 CHAT-10
```

Provider messages must precede image sending; Chat Schema must precede persisted
attachments; ChatService must precede streaming UI; base Composer behaviour must
precede clipboard images.

## Verification matrix

| Area | Automated verification | Human verification |
|---|---|---|
| Provider route | migration, redaction, secret references, connection mocks | independent route clarity |
| Provider messages | adapter bodies, SSE, errors, usage, abort | opt-in real text/image Provider |
| Persistence | continuous migrations, foreign keys, transactions, restart | packaged upgrade smoke |
| Context | stable formatting, budgets, cache invalidation, no truncation | state/cost disclosure |
| Layout | state reducer and DOM lifecycle tests | widths, four layouts, scroll continuity |
| Attachments | signatures, limits, parsing, normalization, cleanup | file picker and clipboard workflows |
| IPC/runtime | sender checks, input validation, event identity, shutdown | entry switching and stop/retry UX |
| Privacy | structured-log and diagnostic canaries | diagnostic export inspection |
| Platforms | Windows packaging automation where available | Windows 11 and native Wayland |

## Expected affected areas

- `src/shared/contracts`
- `src/shared/errors`
- `src/main/ai/provider`
- `src/main/ai/services`
- `src/main/ai/stores`
- `src/main/migrations`
- `src/main/ipc`
- `src/preload`
- `src/renderer/features/chat`
- `src/renderer/features/feeds`
- `src/renderer/features/settings`
- `src/renderer/features/reader`
- `tests/fixtures`
- AI, IPC, diagnostics, and release documentation
