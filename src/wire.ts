import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { MEDIA_HKDF_KEY_MAPPING, proto, type MediaType } from 'baileys';

export type MuseMediaKind = 'generated' | 'attachment' | 'avatar' | 'unknown';
export type MuseMediaOrigin = 'file_metadata' | 'identity' | 'scan';

export interface MuseMediaDescriptor {
  /** Deterministic identifier: hex(fileSha256) when present, otherwise SHA-256 hex of directPath. */
  id: string;
  kind: MuseMediaKind;
  origin: MuseMediaOrigin;
  directPath: string;
  /** 32-byte MMS media key decoded from `media_key_b64` / `media_key`. */
  mediaKey: Uint8Array;
  mimeType: string;
  mediaType: MediaType;
  fileSha256?: Uint8Array;
  fileEncSha256?: Uint8Array;
  fileLength?: number;
  mediaKeyTimestampMs?: number;
  width?: number;
  height?: number;
  filename?: string;
  url?: string;
}

export interface MuseAgentStatusEvent {
  kind: 'agent.status';
  agentId: string;
  sessionId: string;
  messageId?: string;
  activityCode: string;
  activityText: string;
  activityEmoji?: string;
  isThread: boolean;
  seq?: number;
  timestampMs?: number;
}

export interface MuseIdentityEvent {
  kind: 'identity.updated';
  media: MuseMediaDescriptor[];
  raw: Record<string, unknown>;
}

export interface MuseBootstrapEvent {
  kind: 'channel.bootstrap';
  status: string;
  accepted: string[];
  requestId?: string;
}

export interface MuseGenericControlEvent {
  kind: 'event';
  eventName: string;
  payload: Record<string, unknown>;
  seq?: number;
  timestampMs?: number;
}

export interface MuseUnknownControlEvent {
  kind: 'unknown';
  raw: Record<string, unknown>;
}

export type MuseControlEvent =
  | MuseAgentStatusEvent
  | MuseIdentityEvent
  | MuseBootstrapEvent
  | MuseGenericControlEvent
  | MuseUnknownControlEvent;

export interface MuseRichResponse {
  responseId: string;
  text: string;
  sections: string[];
  sessionId?: string;
  parentAgentId?: string;
  messageId?: string;
  isThread?: boolean;
  transcriptSurface?: string;
  media: MuseMediaDescriptor[];
  raw: Record<string, unknown>;
}

const SENSITIVE_KEY_PATTERN = /media_?key|secret|token|signature/i;
const utf8Decoder = new TextDecoder('utf-8');

function isBaileysMediaType(value: string): value is MediaType {
  return Object.prototype.hasOwnProperty.call(MEDIA_HKDF_KEY_MAPPING, value);
}

function resolveMediaType(mimeType: string, explicitType?: string): MediaType {
  if (explicitType && isBaileysMediaType(explicitType)) {
    return explicitType;
  }
  if (mimeType.startsWith('video/')) {
    return 'video';
  }
  if (mimeType.startsWith('audio/')) {
    return 'audio';
  }
  if (mimeType.startsWith('image/')) {
    return 'image';
  }
  return 'document';
}

function isWhatsAppMediaUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && parsed.hostname.endsWith('.whatsapp.net');
  } catch {
    return false;
  }
}

function decodeOptionalBase64(value: unknown): Uint8Array | undefined {
  if (typeof value !== 'string' || value.length === 0) {
    return undefined;
  }
  return new Uint8Array(Buffer.from(value, 'base64'));
}

function computeMediaId(directPath: string, fileSha256?: Uint8Array): string {
  if (fileSha256 && fileSha256.length > 0) {
    return Buffer.from(fileSha256).toString('hex');
  }
  return crypto.createHash('sha256').update(directPath, 'utf8').digest('hex');
}

function deduplicateMedia(items: MuseMediaDescriptor[]): MuseMediaDescriptor[] {
  const seen = new Set<string>();
  const unique: MuseMediaDescriptor[] = [];
  for (const item of items) {
    if (seen.has(item.id)) {
      continue;
    }
    seen.add(item.id);
    unique.push(item);
  }
  return unique;
}

function buildMediaDescriptor(
  rec: Record<string, unknown>,
  options: {
    kind: MuseMediaKind;
    origin: MuseMediaOrigin;
    fallbackMeta?: { filename?: string; fileLength?: number; mimeType?: string };
  },
): MuseMediaDescriptor | null {
  const directPath =
    typeof rec.direct_path === 'string'
      ? rec.direct_path
      : typeof rec.directPath === 'string'
        ? rec.directPath
        : null;
  const mediaKeyBase64 =
    typeof rec.media_key_b64 === 'string'
      ? rec.media_key_b64
      : typeof rec.media_key === 'string'
        ? rec.media_key
        : typeof rec.mediaKey === 'string'
          ? rec.mediaKey
          : null;

  if (!directPath || !mediaKeyBase64) {
    return null;
  }

  const mediaKey = new Uint8Array(Buffer.from(mediaKeyBase64, 'base64'));
  const ownMimeType =
    typeof rec.mime_type === 'string'
      ? rec.mime_type
      : typeof rec.mimeType === 'string'
        ? rec.mimeType
        : undefined;
  const mimeType = ownMimeType ?? options.fallbackMeta?.mimeType ?? 'application/octet-stream';
  const explicitType = typeof rec.media_type === 'string' ? rec.media_type : undefined;
  const rawUrl = typeof rec.url === 'string' ? rec.url : undefined;
  const validUrl = rawUrl && isWhatsAppMediaUrl(rawUrl) ? rawUrl : undefined;
  const fileSha256 = decodeOptionalBase64(rec.file_sha256_b64 ?? rec.file_sha256);
  const fileEncSha256 = decodeOptionalBase64(rec.file_enc_sha256_b64 ?? rec.file_enc_sha256);
  const fileLength =
    typeof rec.file_length === 'number'
      ? rec.file_length
      : typeof rec.size_bytes === 'number'
        ? rec.size_bytes
        : options.fallbackMeta?.fileLength;
  const filename =
    typeof rec.filename === 'string' ? rec.filename : options.fallbackMeta?.filename;

  return {
    id: computeMediaId(directPath, fileSha256),
    kind: options.kind,
    origin: options.origin,
    directPath,
    mediaKey,
    mimeType,
    mediaType: resolveMediaType(mimeType, explicitType),
    fileSha256,
    fileEncSha256,
    fileLength,
    mediaKeyTimestampMs:
      typeof rec.media_key_timestamp_ms === 'number' ? rec.media_key_timestamp_ms : undefined,
    width: typeof rec.width === 'number' ? rec.width : undefined,
    height: typeof rec.height === 'number' ? rec.height : undefined,
    filename,
    url: validUrl,
  };
}

function collectEmbeddedMedia(
  value: unknown,
  out: MuseMediaDescriptor[],
  options: { kind: MuseMediaKind; origin: MuseMediaOrigin },
): void {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        collectEmbeddedMedia(JSON.parse(trimmed), out, options);
      } catch {
        return;
      }
    }
    return;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      collectEmbeddedMedia(item, out, options);
    }
    return;
  }

  if (value === null || typeof value !== 'object') {
    return;
  }

  const rec = value as Record<string, unknown>;
  const descriptor = buildMediaDescriptor(rec, {
    kind: options.kind,
    origin: options.origin,
  });
  if (descriptor) {
    out.push(descriptor);
  }

  for (const child of Object.values(rec)) {
    collectEmbeddedMedia(child, out, options);
  }
}

function extractFileMetadataMedia(envelope: Record<string, unknown> | null): MuseMediaDescriptor[] {
  if (!envelope) {
    return [];
  }
  const fileMetadata = envelope.file_metadata;
  if (fileMetadata === null || typeof fileMetadata !== 'object' || Array.isArray(fileMetadata)) {
    return [];
  }

  const results: MuseMediaDescriptor[] = [];
  for (const entry of Object.values(fileMetadata as Record<string, unknown>)) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      continue;
    }
    const entryRec = entry as Record<string, unknown>;
    const fallbackMeta = {
      filename: typeof entryRec.filename === 'string' ? entryRec.filename : undefined,
      fileLength:
        typeof entryRec.file_length === 'number'
          ? entryRec.file_length
          : typeof entryRec.size_bytes === 'number'
            ? entryRec.size_bytes
            : undefined,
      mimeType:
        typeof entryRec.mime_type === 'string'
          ? entryRec.mime_type
          : typeof entryRec.mimeType === 'string'
            ? entryRec.mimeType
            : undefined,
    };

    const encrypted = entryRec.encrypted_media;
    const target =
      encrypted !== null && typeof encrypted === 'object' && !Array.isArray(encrypted)
        ? (encrypted as Record<string, unknown>)
        : entryRec;

    const descriptor = buildMediaDescriptor(target, {
      kind: 'generated',
      origin: 'file_metadata',
      fallbackMeta,
    });
    if (descriptor) {
      results.push(descriptor);
    }
  }

  return deduplicateMedia(results);
}

/** Recursively extracts embedded MMS media descriptors (`direct_path` + `media_key_b64`) including inside stringified JSON envelopes. */
export function extractEmbeddedMedia(
  value: unknown,
  options: { kind?: MuseMediaKind; origin?: MuseMediaOrigin } = {},
): MuseMediaDescriptor[] {
  const results: MuseMediaDescriptor[] = [];
  collectEmbeddedMedia(value, results, {
    kind: options.kind ?? 'unknown',
    origin: options.origin ?? 'scan',
  });
  return deduplicateMedia(results);
}

/** Redacts secret fields (`media_key*`, `secret`, `token`, `signature`) recursively for safe logging. */
export function sanitizeLogPayload(value: unknown): unknown {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        return sanitizeLogPayload(JSON.parse(trimmed));
      } catch {
        return value;
      }
    }
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeLogPayload(item));
  }

  if (value !== null && typeof value === 'object') {
    const sanitized: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key) && typeof entry === 'string') {
        sanitized[key] = `<redacted:${entry.length}chars>`;
      } else {
        sanitized[key] = sanitizeLogPayload(entry);
      }
    }
    return sanitized;
  }

  return value;
}

function extractSectionTexts(raw: Record<string, unknown>): string[] {
  const sections = raw.sections;
  if (!Array.isArray(sections)) {
    return [];
  }

  const texts: string[] = [];
  for (const section of sections) {
    if (section === null || typeof section !== 'object') {
      continue;
    }
    const viewModel = (section as Record<string, unknown>).view_model;
    if (viewModel === null || typeof viewModel !== 'object') {
      continue;
    }
    const primitive = (viewModel as Record<string, unknown>).primitive;
    if (primitive === null || typeof primitive !== 'object') {
      continue;
    }
    const text = (primitive as Record<string, unknown>).text;
    if (typeof text === 'string' && text.length > 0) {
      texts.push(text);
    }
  }
  return texts;
}

function parseJarvisEnvelope(raw: Record<string, unknown>): Record<string, unknown> | null {
  const passthrough = raw.passthrough_payload;
  if (passthrough === null || typeof passthrough !== 'object') {
    return null;
  }
  const envelope = (passthrough as Record<string, unknown>).jarvis_envelope;
  if (typeof envelope === 'string') {
    try {
      const parsed = JSON.parse(envelope) as unknown;
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  if (envelope !== null && typeof envelope === 'object' && !Array.isArray(envelope)) {
    return envelope as Record<string, unknown>;
  }
  return null;
}

function decodeUnifiedResponseJson(
  unified: proto.IAIRichResponseUnifiedResponse | null | undefined,
): Record<string, unknown> | null {
  if (!unified) {
    return null;
  }

  let jsonBytes: Uint8Array | null = null;
  if (unified.data && unified.data.length > 0) {
    jsonBytes = unified.data;
  } else if (unified.gzipData && unified.gzipData.length > 0) {
    try {
      jsonBytes = zlib.gunzipSync(unified.gzipData);
    } catch {
      return null;
    }
  }

  if (!jsonBytes) {
    return null;
  }

  try {
    const parsed = JSON.parse(utf8Decoder.decode(jsonBytes)) as unknown;
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

/** Parses `richResponseMessage.unifiedResponse` (direct or inside `protocolMessage.editedMessage`). */
export function parseRichResponseMessage(message: proto.IMessage): MuseRichResponse | null {
  const rich =
    message.richResponseMessage ?? message.protocolMessage?.editedMessage?.richResponseMessage;
  const raw = decodeUnifiedResponseJson(rich?.unifiedResponse);
  if (!raw || typeof raw.response_id !== 'string') {
    return null;
  }

  const sections = extractSectionTexts(raw);
  const envelope = parseJarvisEnvelope(raw);
  const streamRow =
    envelope && envelope.stream_event_row !== null && typeof envelope.stream_event_row === 'object'
      ? (envelope.stream_event_row as Record<string, unknown>)
      : null;

  const displayText =
    streamRow && typeof streamRow.display_text === 'string' && streamRow.display_text.length > 0
      ? streamRow.display_text
      : sections.join('\n\n');

  const fileMetadataMedia = extractFileMetadataMedia(envelope);
  const media =
    fileMetadataMedia.length > 0
      ? fileMetadataMedia
      : extractEmbeddedMedia(raw, { kind: 'unknown', origin: 'scan' });

  return {
    responseId: raw.response_id,
    text: displayText,
    sections,
    sessionId: typeof streamRow?.session_id === 'string' ? streamRow.session_id : undefined,
    parentAgentId:
      typeof streamRow?.parent_agent_id === 'string' ? streamRow.parent_agent_id : undefined,
    messageId: typeof streamRow?.message_id === 'string' ? streamRow.message_id : undefined,
    isThread: typeof streamRow?.is_thread === 'boolean' ? streamRow.is_thread : undefined,
    transcriptSurface:
      typeof streamRow?.transcript_surface === 'string' ? streamRow.transcript_surface : undefined,
    media,
    raw,
  };
}

/** Decodes a decrypted `msmsg` `proto.Message` buffer and extracts its `MuseRichResponse`, if present. */
export function parseRichResponsePayload(plaintext: Uint8Array): MuseRichResponse | null {
  try {
    const decoded = proto.Message.decode(plaintext);
    return parseRichResponseMessage(decoded);
  } catch {
    return null;
  }
}

/** Parses `protocolMessage.aiMetadataOperation.hatchMetadataSync` JSON control and telemetry events. */
export function parseControlEventMessage(message: proto.IMessage): MuseControlEvent | null {
  const sync = message.protocolMessage?.aiMetadataOperation?.hatchMetadataSync;
  if (!sync?.data || sync.data.length === 0) {
    return null;
  }

  let raw: Record<string, unknown>;
  try {
    const parsed = JSON.parse(utf8Decoder.decode(sync.data)) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    raw = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  const envelopePayload =
    raw.payload !== null && typeof raw.payload === 'object'
      ? (raw.payload as Record<string, unknown>)
      : null;

  if (raw.type === 'res' && envelopePayload?.method === 'channel.bootstrap') {
    const body =
      envelopePayload.body !== null && typeof envelopePayload.body === 'object'
        ? (envelopePayload.body as Record<string, unknown>)
        : null;
    const accepted = Array.isArray(body?.accepted)
      ? body.accepted.filter((item): item is string => typeof item === 'string')
      : [];
    return {
      kind: 'channel.bootstrap',
      status: typeof raw.status === 'string' ? raw.status : 'unknown',
      accepted,
      requestId: sync.requestId ?? undefined,
    };
  }

  if (raw.type === 'event' && envelopePayload) {
    const eventName = envelopePayload.event;
    const inner =
      envelopePayload.payload !== null && typeof envelopePayload.payload === 'object'
        ? (envelopePayload.payload as Record<string, unknown>)
        : null;

    if (eventName === 'agent.status' && inner) {
      return {
        kind: 'agent.status',
        agentId: typeof inner.agent_id === 'string' ? inner.agent_id : '',
        sessionId: typeof inner.session_id === 'string' ? inner.session_id : '',
        messageId: typeof inner.message_id === 'string' ? inner.message_id : undefined,
        activityCode: typeof inner.activity_code === 'string' ? inner.activity_code : '',
        activityText: typeof inner.activity_text === 'string' ? inner.activity_text : '',
        activityEmoji: typeof inner.activity_emoji === 'string' ? inner.activity_emoji : undefined,
        isThread: Boolean(inner.is_thread),
        seq: typeof envelopePayload.seq === 'number' ? envelopePayload.seq : undefined,
        timestampMs:
          typeof envelopePayload.ts_ms === 'number' ? envelopePayload.ts_ms : undefined,
      };
    }

    if (eventName === 'identity.updated' && inner) {
      return {
        kind: 'identity.updated',
        media: extractEmbeddedMedia(inner, { kind: 'avatar', origin: 'identity' }),
        raw: inner,
      };
    }

    if (typeof eventName === 'string' && inner) {
      return {
        kind: 'event',
        eventName,
        payload: inner,
        seq: typeof envelopePayload.seq === 'number' ? envelopePayload.seq : undefined,
        timestampMs:
          typeof envelopePayload.ts_ms === 'number' ? envelopePayload.ts_ms : undefined,
      };
    }
  }

  return {
    kind: 'unknown',
    raw,
  };
}

/** Decodes a decrypted `msmsg` `proto.Message` buffer and extracts its Hatch control event, if present. */
export function parseControlEventPayload(plaintext: Uint8Array): MuseControlEvent | null {
  try {
    const decoded = proto.Message.decode(plaintext);
    return parseControlEventMessage(decoded);
  } catch {
    return null;
  }
}
