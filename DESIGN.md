# wa-muse: design

## Goal

Expose WhatsApp's Muse / Hatch AI agent protocol as a clean, zero-native-dependency plugin on top of Baileys (`^7.2.0`). Baileys remains the sole owner of the WhatsApp WebSocket, Noise transport, Signal sessions, and App State SyncD; `wa-muse` attaches through a minimal `MuseHost` seam.

## Architecture

### Host seam (`src/host.ts` and `src/baileys-host.ts`)

All protocol logic (`crypto.ts`, `syncd.ts`, `wire.ts`, `graphql.ts`, `media.ts`, `manager.ts`) depends only on `MuseHost` and `MuseKeyStore`. `createBaileysMuseHost(sock)` adapts a live `WASocket` to `MuseHost`:

| Host method | Baileys implementation |
| --- | --- |
| `ownLid()` / `ownPn()` | `jidNormalizedUser(authState.creds.me.{lid,id})` |
| `getSignedDeviceIdentity()` | `encodeSignedDeviceIdentity(authState.creds.account, true)` |
| `ensureBotSession(botJid)` | `validateSession(botJid)` -> `<iq xmlns="encrypt" type="get"><key><user jid="...@bot"/></key></iq>` + `parseAndInjectE2ESessions` |
| `encryptSignal(jid, data)` | `signalRepository.encryptMessage` |
| `watchAck(stanzaId, timeoutMs)` | `ws.on('TAG:' + stanzaId)` + `connection.update` cleanup + `DOMException('TimeoutError')` |
| `resyncAppState(force)` | `sock.resyncAppState(ALL_WA_PATCH_NAMES, force)` |
| `downloadMms(request)` | `downloadContentFromMessage` |
| `onMsmsg` / `onReceipt` | `ws.on('CB:message')` / `ws.on('CB:receipt')` filtered to `@bot`, returning disposers |
| `onSyncDRootSecret` | ref-counted observer on `proto.SyncActionData.decode` extracting `SyncActionValue` field `89` |

### Asymmetric E2E messaging (WASA outbound vs. `msmsg` inbound)

- **Key synchronization:** The Primary device syncs the 32-byte `root_secret` to Companions via App State SyncD (`SyncActionValue` field `89` -> `WasaRootSecretAction`, indexed by `["wasa_root_secret", "<botJid>"]`).
- **Key derivation:** Two-step HKDF-SHA256 (`salt = 0x00*32`):
  1. `botMessageKey = HKDF-SHA256(rootSecret, "Bot Message", 32)`
  2. `messageKey = HKDF-SHA256(botMessageKey, stanzaId + senderLidJid + botJid, 32)`
  3. `AAD = UTF8(stanzaId) || 0x00 || UTF8(senderLidJid)`
- **Outbound (`Companion -> @bot`):** The inner `proto.Message` (`conversation` + `botMetadata.{timezone,capabilityMetadata}`) is encrypted with AES-256-GCM into `proto.Message.secretEncryptedMessage`, then Signal-encrypted for `<botJid>` (with `<device-identity>` attached on `pkmsg`). Simultaneously, a plaintext `deviceSentMessage` is Signal-encrypted for the user's own primary device so the official client renders the sent message cleanly without a compatibility tombstone.
- **Inbound (`@bot -> Companion`):** Arrives in `<enc v="2" type="msmsg">` carrying a `proto.MessageSecretMessage` (`version = 2`, 12-byte IV, AES-256-GCM ciphertext + 16-byte tag over padded `proto.Message`). Decrypted payloads are decoded with `proto.Message.decode`:
  - `protocolMessage.aiMetadataOperation.hatchMetadataSync.data` -> Hatch JSON control/telemetry events (`agent.status`, `identity.updated`, `channel.bootstrap`, `hitl.approval_record`, etc.).
  - `richResponseMessage.unifiedResponse.{data,gzipData}` (and `protocolMessage.editedMessage.richResponseMessage`) -> streaming text sections and `passthrough_payload.jarvis_envelope` (`stream_event_row` + `file_metadata[*].encrypted_media`).

### Media pipeline (`src/media.ts`)

Embedded media descriptors from `jarvis_envelope.file_metadata` and `identity.updated` carry standard WhatsApp MMS credentials (`direct_path`, `media_key_b64`, `file_sha256_b64`, `media_type`, `mime_type`). `downloadMuseMedia` delegates decryption to `host.downloadMms` using Baileys' `MediaType` mapping (`MEDIA_HKDF_KEY_MAPPING`) and verifies the decrypted bytes against `fileSha256` with `crypto.timingSafeEqual`.

### Known boundaries (deferred to Phase 2)

- Control/Data Plane VM tunnel (`HatchGenAbraAccessTokenMutation` -> `hatch-api.meta.ai/hatch/fetch_vms` -> `/v1/noise` for retroactive `/api/chats/list` and `/fs/*` workspace access).
- Client-initiated WASA RPCs (`channel.bootstrap` over `hatchMetadataSync`).
- Outbound media upload (`imageMessage`/`documentMessage` wrapped in `SecretEncryptedMessage`).
