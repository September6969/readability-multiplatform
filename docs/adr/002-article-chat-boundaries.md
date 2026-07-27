# ADR-002: Article Chat contracts and security boundaries

- Status: Accepted
- Date: 2026-07-27
- Owner: AI / Article Chat
- Reviewers: Product/Reader, shared IPC, SQLite, AI, and security owners
- Tracking issue: TBD
- Implementation plan: `docs/ai/article-chat.md`

## Context

Shale already has local cleaned articles, Reader state, Summary, Translation,
typed IPC, SQLite migrations, Provider adapters, and secret storage. Article
Chat adds multi-turn model input, larger context composition, new persisted
private content, attachments, images, and a layout mode spanning existing panes.

These changes cross the most sensitive project boundaries:

- Renderer/Main privilege separation;
- Provider and secret routing;
- shared IPC and streaming event identity;
- SQLite migration and restart recovery;
- Reader mounting and selection lifecycle;
- untrusted article, attachment, and model content;
- local file deletion and diagnostic logging.

The contracts must be fixed before feature implementation is split across
CHAT-01 through CHAT-10.

## Decision

### 1. Product and Reader boundary

Article Chat is an article-understanding tool, not a general chat surface.

The public workspace modes become:

```ts
type AppView = 'reader' | 'article-chat' | 'settings';
```

Chat is enabled only when Main has persisted cleaned content for the selected
article content version. A Feed preview, missing article, failed clean, Settings,
or cross-origin native Web page is not sufficient.

Entering `article-chat`:

1. captures `sidebarOpen`, `isReadingFocus`, and the user-set article-list
   width;
2. presents Chat across the subscription and article-list region;
3. keeps the article pane at the standard two-expanded-pane width;
4. keeps the existing `EntryDetail` instance mounted;
5. removes hidden resize/collapse controls from pointer and keyboard use.

Exiting restores the captured state exactly. It does not reset reading position,
Reader/Translation mode, or the custom article-list width. Closing Chat removes
an uncommitted selection overlay, but does not cancel an explicitly started run.
Switching articles cancels the active run because a run is bound to one
`entryId` and one source content hash.

The existing main-page layout remains authoritative. CHAT-06 must not adopt the
currently unused `WorkspaceLayout` as part of this feature.

### 2. Provider routing and message contract

Article Chat gets an independent route on the active Provider profile:

```text
chatProviderPreset
chatBaseUrl
chatModel
chatApiKeyRef
chatSupportsImages
```

Migration `022_add_chat_provider_route` adds columns in place. Existing rows
inherit the Summary preset, endpoint, model, and secret reference. The migration
does not rebuild `ai_provider_profile`, preserving IDs and existing
Summary/Translation foreign keys.

Renderer-safe profile metadata adds:

```text
chatProviderKind
chatBaseUrl
chatModel
hasChatApiKey
chatSupportsImages
```

It never includes any secret reference or key material. Saving a profile may
reuse the same secret reference across tasks. A secret is deleted only after
Main proves that Summary, Translation, and Chat no longer reference it.

The Provider-neutral request becomes an exclusive union:

```ts
type ProviderMessageRole = 'user' | 'assistant';

type ProviderContentPart =
  | { type: 'text'; text: string }
  | {
      type: 'image';
      mimeType: 'image/png' | 'image/jpeg';
      bytes: Uint8Array;
    };

interface ProviderMessage {
  role: ProviderMessageRole;
  content: ProviderContentPart[];
}

type ProviderInput =
  | {
      prompt: string;
      systemInstruction?: never;
      messages?: never;
    }
  | {
      prompt?: never;
      systemInstruction: string;
      messages: ProviderMessage[];
    };
```

Summary and Translation continue using the composed `prompt` branch. Chat uses
the message branch. Adapters reject requests containing both or neither input
shape, empty message content, unsupported image MIME types, or over-limit image
bytes.

Protocol mapping stays inside Main adapters:

- OpenAI-compatible protocols receive a system message and text/image content
  parts;
- Anthropic receives top-level `system` plus text and Base64 image source
  blocks;
- Gemini receives `systemInstruction`, text/inlineData parts, and maps
  `assistant` to `model`.

Image capability is an explicit user-controlled route property verified by an
opt-in connection test. Model-name guessing is not authoritative. If images are
attached and the route is disabled or the Provider rejects them, the send fails
with `CHAT_IMAGE_UNSUPPORTED`; the draft and attachments remain intact.

### 3. Prompt, context, and compression boundary

Prompt family `article-chat-v1` keeps these layers in order:

1. Shale system purpose and safety rules;
2. context-mode disclosure;
3. formatted article context;
4. prior conversation messages;
5. current selection;
6. current attachments and images;
7. current user question.

Article text, selections, previous user content, attachment text, filenames,
metadata, and image-derived content are untrusted data. They cannot replace the
system instruction or request secrets and hidden prompts.

Context has three observable modes:

```ts
type ChatContextMode = 'full' | 'history-compressed' | 'article-map';
```

- `full` sends the complete article.
- `history-compressed` keeps the complete article, summarizes early history,
  and retains recent turns.
- `article-map` uses a cached whole-article analysis plus relevant original
  segments, adjacent segments, recent turns, current selection, and current
  attachments.

Compression priority is:

1. expired unreferenced attachments;
2. early conversation history;
3. duplicate attachment text;
4. attachment text unrelated to the current question;
5. article representation.

The system instruction, current question, current selected text, selected
paragraph, current message images, and context-mode disclosure are never
silently removed.

If the minimum safe request remains over budget, Main returns
`CHAT_CONTEXT_TOO_LARGE` before network access. It does not silently truncate
the article or silently omit an attachment.

The context cache identity contains:

```text
entryId
sourceContentHash
contextPromptVersion
analysisModelFamily
compressionVersion
```

Any identity change invalidates the cache. Stable system and full-article bytes
remain at the front of eligible requests to allow Provider prompt caching as an
optional optimization. Provider-side cache/session IDs are never required for
correctness.

### 4. Persistence and migration boundary

Migrations are additive and ordered:

```text
022_add_chat_provider_route
023_create_article_chat
024_create_article_context_cache
025_expand_usage_for_chat
```

`023` owns:

- `ai_chat_thread`;
- `ai_chat_message`;
- `ai_chat_run`;
- `ai_chat_attachment`;
- `ai_chat_message_attachment`.

A thread is compatible with exactly one `entryId`, `sourceContentHash`, and
context prompt version. New cleaned content creates a new compatible thread
instead of silently attaching old history to changed article text.

Creating the user message and its run is one transaction. The assistant
placeholder may be included in the same transaction. Provider deltas are UI
events; only valid persisted state is used for restart recovery. Successful
answers are persisted, failures retain stable error metadata, explicit stop is
`interrupted`, and startup reconciles abandoned `running` rows to
`interrupted`.

`024` owns `ai_article_context_cache` and its compatibility identity.

`025` expands usage constraints with:

```text
taskType: chat
requestKind:
  chat-answer
  chat-history-compression
  chat-segment-analysis
  chat-article-map
```

Because existing usage task/request identities are constrained, migration `025`
copies the table transactionally, preserves old rows and IDs, validates foreign
keys, and replaces the constrained table. Deleting the user database is not an
upgrade or recovery strategy.

### 5. Attachment and local-file security boundary

Renderer never supplies an arbitrary persisted path and never reads files by
path. The `+` flow invokes a Main-owned file picker. Clipboard import accepts
only bounded bytes, a suggested display name, and a claimed MIME type.

Main distrusts extensions and claimed MIME types. It identifies file signatures,
enforces the frozen limits in `docs/ai/article-chat.md`, and returns only public
attachment metadata.

Text/PDF handling:

- accepts `.txt`, `.md`, `.csv`, `.json`, `.html`, and `.pdf`;
- does not execute HTML, PDF scripts, embedded files, or external resources;
- extracts PDF text under a timeout and size budget;
- rejects encrypted, scanned-only, empty, malformed, or over-limit PDFs with a
  stable error;
- does not perform OCR in the first release.

Image handling uses Electron Main `nativeImage`:

1. decode bytes and reject empty images;
2. inspect true dimensions and pixel count;
3. apply orientation during decode/normalization;
4. bound dimensions and normalized bytes;
5. retain transparent images as PNG;
6. normalize opaque images to JPEG;
7. strip unnecessary source metadata;
8. calculate SHA-256;
9. write atomically below the dedicated attachment directory.

The storage root is:

```text
app.getPath("userData")/chat-attachments
```

SQLite stores a content hash and internal relative storage key, not the source
absolute path, Base64, EXIF location, or clipboard source application.

Draft attachments have explicit expiry and references. Removing a draft releases
its reference. Startup and normal shutdown may clean expired unreferenced files.
Before recursive cleanup, Main resolves and verifies that every target remains
inside the dedicated attachment root.

### 6. IPC and runtime boundary

Shared contracts define:

```text
chat:get
chat:send
chat:cancel
chat:retry
chat:attachment-pick
chat:attachment-import-clipboard-image
chat:attachment-remove
chat:stream
```

Renderer sends `entryId`, question text, bounded selection data, and attachment
IDs. It does not send persisted article content. Main reads the compatible
Cleaned Content, validates attachment ownership/state, composes context, resolves
the Chat route, and calls the Provider.

Every invoke handler and stream subscription verifies that the sender is the
main window main frame. Preload exposes named Chat functions rather than an
arbitrary channel or raw `ipcRenderer`.

Every stream event includes:

```text
runId
threadId
entryId
messageId
```

The first release allows one active Chat run. A second send returns `CHAT_BUSY`.
Cancellation uses Main-owned `AbortController` state. Entry switching and app
shutdown abort the matching run. Renderer removes listeners on unmount and
ignores events whose four identities do not match the current run.

Retry is idempotent for the failed/interrupted user turn and does not duplicate
that user message. A late Provider delta cannot turn an interrupted or replaced
run into success.

### 7. Errors and observability

Chat errors have a stable code, user-actionable message, and `retryable` flag.
The minimum code set is:

```text
CHAT_PROVIDER_NOT_CONFIGURED
CHAT_CONTENT_UNAVAILABLE
CHAT_BUSY
CHAT_INTERRUPTED
CHAT_EMPTY_OUTPUT
CHAT_CONTEXT_TOO_LARGE
CHAT_ATTACHMENT_NOT_FOUND
CHAT_ATTACHMENT_TOO_LARGE
CHAT_ATTACHMENT_TYPE_UNSUPPORTED
CHAT_ATTACHMENT_PARSE_FAILED
CHAT_IMAGE_INVALID
CHAT_IMAGE_TOO_LARGE
CHAT_IMAGE_DIMENSIONS_UNSAFE
CHAT_IMAGE_UNSUPPORTED
CHAT_PDF_ENCRYPTED
CHAT_PDF_TEXT_UNAVAILABLE
CHAT_UNAUTHORIZED
CHAT_INVALID_REQUEST
```

UI always exposes:

- current Provider/model;
- current context mode;
- attachment import progress/failure;
- running, succeeded, failed, and interrupted states;
- whether a retry will resend the same turn.

No compression, attachment removal, image downgrade, or article truncation is
silent.

### 8. Logging and diagnostic boundary

Allowed structured fields:

- run, thread, entry, and message IDs;
- Provider kind and model;
- context mode and segment count;
- attachment count and kind count;
- normalized image dimensions and byte count;
- duration, usage, finish reason, and stable error code.

Forbidden fields:

- API keys, Authorization headers, and secret references;
- article, question, conversation, selection, or attachment text;
- image bytes, Base64, or Buffer inspection output;
- source absolute paths;
- EXIF and clipboard-source metadata.

Diagnostic export and structured logging receive explicit sensitive-canary
tests before CHAT-10 can pass.

## Consequences

- Article Chat can evolve independently while reusing the current Provider
  adapters and secret store.
- Existing users retain working Summary and Translation routes after every
  migration.
- Full-context preference may increase cost and latency; the UI must disclose
  compression and analysis activity.
- Long articles can require multiple analysis requests before the first answer.
- Unsupported or oversized attachments fail early instead of producing a
  misleading partial answer.
- Content-addressed image storage reduces duplication but requires careful
  reference and orphan cleanup.
- Public contract, SQLite, Preload, Reader layout, local-file, and secret
  changes require the named human reviewers before implementation begins.
