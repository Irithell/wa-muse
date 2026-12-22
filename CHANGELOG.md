# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `sendMessage()` accepts `location`, `contacts` and `album` contents, plus `mentions`, `contextInfo` and `albumParentKey`.
- Outbound media can be `{ url }` or `{ stream }`, not only bytes. Size, emptiness and MIME checks also apply to them, while they are read.
- `quoted` option to reply to a message sent by this account or received from Muse.
- `key` and `message` on `MuseSentMessage`.
- `relayMessage()` to send any `proto.IMessage` without content checks.
- `message` (decrypted `proto.IMessage`) on received messages, plus `key`, `timestamp` and `offline` on `MuseIncomingMessage`.
- `messages.reaction` event on `muse.ev`.
- `museMediaToMessage()`, to use Baileys' `downloadMediaMessage()` with Muse media.
- Optional `timestamp` and `offline` on `IncomingMsmsgStanza`.
- `sentAt` (server time) on `MuseRpcResult`.

### Changed

- **Breaking for custom `MuseHost` implementations:** `uploadMms(request)` is replaced by `uploadEncryptedMms(encFilePath, options)`, which receives a file Baileys already encrypted and returns `{ mediaUrl, directPath }`. `MmsUploadRequest` is replaced by `MmsUploadOptions`. Users of `createMuseManager(sock)` are not affected.
- Outbound messages are built by Baileys' `generateWAMessageContent()`. Text is sent as `extendedTextMessage` instead of `conversation`, and missing media metadata (duration, thumbnail, dimensions) is filled in when Baileys can compute it.
- `sendMessage()` rejects unknown content fields, and `react`, `edit`, `delete`, `poll` and `event`, which Muse ignores. Unknown fields used to be dropped silently.
- `ask()` and `askStream()` reject albums, which Muse may answer in more than one turn.
- `messages.upsert` uses `type: 'append'` for messages queued while this device was offline.
- `key.id` is the same for every chunk of a streamed message. It used to be the id of each chunk, still available as `stanzaId` on `MuseIncomingMessage`.
- `timestamp` is the server time, not the time the message was processed.
- Plain text and media messages from Muse are delivered in `messages.upsert` instead of only `debug` (`no_payload`).

### Fixed

- `ask()` and `askStream()` no longer resolve with a reply that is older than the prompt, or with a late reply of an earlier prompt that Muse had already started on.
- `fetchIdentity()` no longer resolves with an `identity.updated` queued before the request.

## [0.3.2] - 2026-12-21

### Changed

- Outbound sends and Hatch RPCs use the `ACTIVE` root-secret entry with the highest `epoch`, as the WhatsApp client does. A record with only `INACTIVE` entries now rejects the send instead of falling back to an inactive key.
- A SyncD `wasa_root_secret` mutation with any malformed, id-less or non-32-byte entry is rejected as a whole (`parseWasaRootSecretFromSyncActionData` returns `null`). Valid sibling entries are no longer kept, matching the client's full-replacement semantics.
- `downloadMuseMediaToFile()` creates new files with mode `0600` (previously umask-derived, typically `0644`). Replacing an existing file keeps that file's mode.

### Added

- Optional `signal` on `MmsUploadRequest`. `MuseManager.destroy()` aborts it, and the Baileys host checks it before encrypting and before uploading.

### Fixed

- SyncD root secrets are committed one at a time in delivery order, and the cache is kept per bot, so a slower store write for an older record, or a stale store read, can no longer replace a newer record.
- `fetchIdentity()` sends `channel.bootstrap` to the same bot whose `identity.updated` it waits for.
- `destroy()` rejects a send that is still uploading media, and the stanza is never sent.
- `downloadMuseMediaStream()` no longer hangs when the signal aborts right after the source is acquired.
- `downloadMuseMediaToFile()` uses a short `.muse-<id>.tmp` temp name (destinations near `NAME_MAX` work), creates the temp file with `0600`, and does not publish the file if the signal aborts after the write finished.
- README: only `wasa-root-secret` reads fall back to legacy `'default'` keys; `canonical-token` does not.

## [0.3.1] - 2026-12-18

### Added

- Optional `syncActionData` decoder injection in `createBaileysMuseHost()` and `createMuseManager()` options for sockets backed by a separate protobuf module instance.
- `AbortSignal` propagation in `MmsDownloadRequest` and `downloadMmsStream()`.

### Fixed

- Hardened MMS downloads in `media.ts`: atomic temp-file writes + rename in `downloadMuseMediaToFile()` (preserving existing destination files on error), safe stream disposal without unhandled `error` events on cancellation, premature source-close propagation, and strict validation of empty supplied `fileSha256`.
- Hardened `MuseManager` lifecycle and routing: inbound secret selection via `stanza.targetSecretId`, validation of 32-byte root secrets before caching/emitting `ready`, strict `botJid` matching on store fallback and `fetchIdentity()`, destination resolution before queueing `ask()`/`askStream()`, immediate queue release on terminal `askStream()` replies, post-async `destroyed` rechecks before sending stanzas, and immediate waiter observation during `resyncAppState()`.
- Hardened `graphql.ts`: HTTP `401`/`403` classification before JSON parsing, version-checked token invalidation, and removal of implicit `'default'` token fallback for named accounts.
- Hardened `wire.ts`, `syncd.ts`, `store.ts`, `crypto.ts`, and `baileys-host.ts`: `directPath` leading-slash and 32-byte `mediaKey`/`fileSha256`/`fileEncSha256` validation, `sanitizeLogPayload()` support for JSON array strings and `Uint8Array` values, null-prototype maps for `avatarVideos` and `createMemoryMuseKeyStore().get()`, signed `int64` `epoch` decoding, last-occurrence SyncD `index` semantics, preservation of unpadded protobuf payloads ending in `0x01`, error status on malformed `channel.bootstrap` bodies, and synchronous `try/catch` guards on host callbacks.
- Updated `examples/listen-events.ts`, `examples/media-select.ts`, and `README.md` with root secret initialization, collision-free media filenames, `finally` cleanup, and directory creation.

## [0.3.0] - 2026-12-18

### Added

- Outbound media support in `sendMessage()`, `ask()`, and `askStream()` for `image`, `document`, `audio` (including `ptt`), `video`, `sticker`, and `ptv` payloads via `MuseHost.uploadMms()`, wrapped in WASA `SecretEncryptedMessage` for `@bot` and plaintext `deviceSentMessage` for own primary device.
- Outbound media pre-upload validations (`validateOutboundMedia`, `validateMmsUploadResult`, `DEFAULT_MAX_OUTBOUND_MEDIA_BYTES`) rejecting empty payloads, oversized files, blocked executable MIME types, and invalid MMS upload metadata.
- Client-initiated `hatchMetadataSync` RPC support (`requestMetadata`, `bootstrap`, `fetchIdentity`, `decideApproval`, `selectPayment`, `executeIdea`) with `requestId` correlation, 60,000-byte payload limit, and `body_encoding: "gzip"` response decoding.
- Full `MuseIdentityEvent` avatar variant map (`avatarVideos: Record<string, MuseMediaDescriptor>` preserving all server variants such as `connecting`, `idle`, `making_something`, `milestone_level_up`, `waiting_for_subagents`, `working`), media metadata fields (`sidecarBase64`, `seconds`, `description`, `contentHash`, `thumbnailJpegBase64`), `inlineWidgets` and `resources` on `MuseRichResponse`, `online` on `MuseAgentStatusEvent`, and typed events for all 7 `hatchMetadataSync` control events (`hitl`, `notification`, `activity`, `browserTask`, `ideas`).
- WWW GraphQL metadata queries (`getAiSubscriptionState` including per-benefit `remainingCredits`, `listWassProfiles` including `tos`, `getWassBotProfile`, `getContactsMuseStatus`, `getVoiceOptions`, `getAiCommands`, `getAiControls`, `getWamoSubscriptionInfo`, `getGenAiPresets` and their standalone `fetch*` helpers) with configurable `MUSE_GRAPHQL_DOC_IDS`.
- Exposed `eventName` and `eventPayload` from `jarvis_envelope.stream_event_row` on `MuseRichResponse`.

### Fixed

- Mapped `ptt` to `audio` and `ptv` to `video` when uploading outbound MMS media via `waUploadToServer`, preventing upload host resolution failures for voice notes and video notes.
- Parsed JSON-stringified `metadata` objects inside `stream_event_row.resources` in `parseRichResponseMessage()`.
- Prevented `ask()` and `askStream()` from terminating early on intermediate `delta.presentation` cards (such as shopping results), waiting for the subsequent assistant reply while continuing to emit all messages on `message` / `messages.upsert`.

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
