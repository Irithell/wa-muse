# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Outbound media support in `sendMessage()`, `ask()`, and `askStream()` for `image`, `document`, `audio` (including `ptt`), and `video` payloads via `MuseHost.uploadMms()`, wrapped in WASA `SecretEncryptedMessage` for `@bot` and plaintext `deviceSentMessage` for own primary device.
- Outbound media pre-upload validations (`validateOutboundMedia`, `validateMmsUploadResult`, `DEFAULT_MAX_OUTBOUND_MEDIA_BYTES`) rejecting empty payloads, oversized files, blocked executable MIME types, and invalid MMS upload metadata.
- Client-initiated `hatchMetadataSync` RPC support (`requestMetadata`, `bootstrap`, `fetchIdentity`, `decideApproval`, `selectPayment`) with `requestId` correlation, 60,000-byte payload limit, and `body_encoding: "gzip"` response decoding.
- Structured identity fields (`name`, `avatarStatic`, `avatarVideos.{idle,working,making_something}`) on `MuseIdentityEvent`, `online` on `MuseAgentStatusEvent`, and typed `hitl` (`MuseHitlApprovalEvent`) and `notification` (`MuseNotificationEvent`) events.
- WWW GraphQL metadata queries (`getAiSubscriptionState`, `listWassProfiles`, `getWassBotProfile`, `getContactsMuseStatus` and their standalone `fetch*` helpers) with configurable `MUSE_GRAPHQL_DOC_IDS`.

## [0.2.0] - 2026-12-18

### Added

- High-level messaging and event APIs: `muse.sendMessage({ text }, options?)`, typed `muse.ev` emitter (`messages.upsert`, `messages.update`, `agent.status`, `agent.identity`, `connection.update`), and `muse.askStream(text, options?)` async iterable.
- Media classification and deterministic deduplication on `MuseMediaDescriptor` (`id`, `kind: 'generated' | 'attachment' | 'avatar' | 'unknown'`, `origin: 'file_metadata' | 'identity' | 'scan'`).
- Streaming MMS downloads with `downloadMediaStream()`, `downloadMediaToFile()`, `maxBytes` pre-check and mid-stream enforcement, incremental SHA-256 verification, `AbortSignal`, and automatic cleanup of partial files on failure.
- `debug` event (`MuseDebugEvent` / `MuseDropReason`) replacing silent drops in `handleIncomingMsmsg` with lazy payload sanitization.
- `invalidateCanonicalToken()` and optional `tokenTtlMs` / `ttlMs` support for cached canonical tokens.
- `SelectRootSecretOptions` (`{ strict?: boolean }`) on `selectActiveRootSecret()`.
- Sanitized protocol fixtures under `test/fixtures/`, `examples/media-select.ts`, and GitHub Actions CI workflow (Node 20 & 22).

### Fixed

- Serialized concurrent `ask()` calls per `botJid`, isolated `sendText()`/`sendMessage()` failures to only the failing caller, and replaced per-call `this.on('message')` listeners with an internal waiter set to avoid `MaxListenersExceededWarning`.
- Prevented embedded card avatars and nested thumbnails from polluting `generated` media or inheriting parent `filename`/`mimeType`/`fileLength`.
- Deduplicated concurrent `fetchCanonicalAccessToken()` exchanges into a single MEX nonce trade and invalidated cached tokens on HTTP 401/auth errors without auto-retrying the single-use nonce.
- Namespaced `wasa-root-secret` and `canonical-token` store keys by own account JID (`ownLid ?? ownPn`) with transparent fallback to legacy `'default'` keys.
- Gated SyncD field-89 delivery in `createBaileysMuseHost()` to the host's active `resyncAppState()` window.
- Reset `app-state-sync-version` for all `ALL_WA_PATCH_NAMES` collections when `resyncAppState(true)` is forced, enabling `wasa_root_secret` capture on already-synced sessions with a fresh `MuseKeyStore`.

### Deprecated

- `encryptMsmsgPayload()` is now marked `@internal` and `@deprecated` (kept exported for backwards compatibility with test harnesses).

## [0.1.0] - 2026-12-18

### Added

- Initial release of `wa-muse`: WASA outbound encryption, `msmsg` inbound decryption, App State SyncD field-89 `wasa_root_secret` capture, Hatch control event parsing, `richResponseMessage` parsing, WWW GraphQL `HatchLinkedStatusGetQuery`, and MMS media decryption.
