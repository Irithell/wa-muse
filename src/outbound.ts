import { Buffer } from 'node:buffer';
import type { Readable } from 'node:stream';
import {
  type AlbumMessageOptions,
  type AnyMessageContent,
  generateWAMessageContent,
  generateWAMessageFromContent,
  getContentType,
  normalizeMessageContent,
  proto,
} from 'baileys';
import type { MuseHost } from './host.js';
import type { MuseMessageKey, MuseSendTextOptions } from './manager.js';
import {
  limitOutboundStream,
  validateMmsUploadResult,
  validateOutboundMedia,
  validateOutboundMimetype,
} from './media.js';

/** Media bytes in memory, a local path / HTTP(S) URL, or a readable stream. */
export type MuseMediaInput = Uint8Array | { url: URL | string } | { stream: Readable };

/** Baileys message contents Muse was observed to understand; see `relayMessage()` for anything else. */
export type MuseMessageContent = (
  | { text: string }
  | {
      image: MuseMediaInput;
      mimetype?: string;
      caption?: string;
      width?: number;
      height?: number;
      /** Key of the `{ album }` message this item belongs to. */
      albumParentKey?: MuseMessageKey;
    }
  | {
      document: MuseMediaInput;
      mimetype: string;
      fileName: string;
      caption?: string;
    }
  | {
      audio: MuseMediaInput;
      mimetype?: string;
      ptt?: boolean;
      seconds?: number;
    }
  | {
      video: MuseMediaInput;
      mimetype?: string;
      caption?: string;
      seconds?: number;
      gifPlayback?: boolean;
      /** Sends the video as a round video note, same as `{ ptv: media }`. */
      ptv?: boolean;
      /** Key of the `{ album }` message this item belongs to. */
      albumParentKey?: MuseMessageKey;
    }
  | {
      sticker: MuseMediaInput;
      mimetype?: string;
      isAnimated?: boolean;
      width?: number;
      height?: number;
    }
  | {
      ptv: MuseMediaInput;
      mimetype?: string;
      seconds?: number;
    }
  | { location: proto.Message.ILocationMessage }
  | { contacts: { displayName?: string; contacts: proto.Message.IContactMessage[] } }
  | { album: AlbumMessageOptions }
) & {
  /** JIDs mentioned in the text or caption. */
  mentions?: string[];
  contextInfo?: proto.IContextInfo;
};

const DEFAULT_MIMETYPES: Record<string, string> = {
  image: 'image/jpeg',
  document: '',
  audio: 'audio/mpeg',
  video: 'video/mp4',
  sticker: 'image/webp',
  ptv: 'video/mp4',
};
const CONTENT_KINDS = ['text', ...Object.keys(DEFAULT_MIMETYPES), 'location', 'contacts', 'album'];
const SUPPORTED_KEYS = new Set([
  ...CONTENT_KINDS,
  'mimetype',
  'caption',
  'width',
  'height',
  'seconds',
  'gifPlayback',
  'ptt',
  'isAnimated',
  'fileName',
  'albumParentKey',
  'mentions',
  'contextInfo',
]);
const IGNORED_BY_MUSE = new Set(['react', 'edit', 'delete', 'poll', 'event']);

function toBaileysMedia(
  media: MuseMediaInput,
  mimetype: string,
  maxBytes: number | undefined,
  signal: AbortSignal,
): Buffer | { stream: Readable } {
  if (media instanceof Uint8Array) {
    validateOutboundMedia(media, mimetype, maxBytes);
    return Buffer.from(media.buffer, media.byteOffset, media.byteLength);
  }
  validateOutboundMimetype(mimetype);
  return { stream: limitOutboundStream(media, maxBytes, signal) };
}

function toBaileysContent(
  content: MuseMessageContent,
  maxBytes: number | undefined,
  signal: AbortSignal,
): { baileysContent: AnyMessageContent; isPtv: boolean } {
  // Baileys treats some keys as set even when they are undefined (e.g. `edit`), so drop empty ones.
  const fields: Record<string, unknown> = Object.fromEntries(
    Object.entries(content).filter(([, value]) => value !== undefined && value !== null),
  );
  for (const key of Object.keys(fields)) {
    if (IGNORED_BY_MUSE.has(key)) {
      throw new Error(`"${key}" is not sent: the server acks it but Muse ignores it. Use relayMessage() to send it anyway`);
    }
    if (!SUPPORTED_KEYS.has(key)) {
      throw new Error(`"${key}" is not a supported Muse message field. Use relayMessage() to send a custom message`);
    }
  }
  const kinds = CONTENT_KINDS.filter((kind) => kind in fields && !(kind === 'ptv' && 'video' in fields));
  const kind = kinds[0];
  if (kind === undefined || kinds.length > 1) {
    throw new Error(`Muse message content must have exactly one of: ${CONTENT_KINDS.join(', ')}`);
  }

  if (kind in DEFAULT_MIMETYPES) {
    const mimetype =
      (fields.mimetype as string | undefined) ??
      (kind === 'audio' && fields.ptt ? 'audio/ogg; codecs=opus' : DEFAULT_MIMETYPES[kind]!);
    const media = toBaileysMedia(fields[kind] as MuseMediaInput, mimetype, maxBytes, signal);
    fields.mimetype = mimetype;
    fields[kind === 'ptv' ? 'video' : kind] = media;
    if (kind === 'audio') {
      fields.ptt = Boolean(fields.ptt);
    }
    if (kind === 'document') {
      fields.title = fields.fileName;
    }
  }
  // Baileys drops seconds, mimetype and dimensions of `ptv` contents, so build a video and rename it afterwards.
  const { ptv, ...baileysContent } = fields;
  return { baileysContent: baileysContent as unknown as AnyMessageContent, isPtv: Boolean(ptv) };
}

/** Uploads the media (if any) and builds the message protobuf with Baileys' own content builder. */
export async function buildOutboundMessage(
  host: MuseHost,
  content: MuseMessageContent,
  options: MuseSendTextOptions,
  target: { botJid: string; selfJid: string },
  signal: AbortSignal,
): Promise<proto.IMessage> {
  const { quoted } = options;
  if (quoted && quoted.key.remoteJid !== target.botJid) {
    throw new Error('Only messages of the same Muse chat can be quoted');
  }
  const { baileysContent, isPtv } = toBaileysContent(content, options.maxMediaBytes, signal);
  const message = await generateWAMessageContent(baileysContent, {
    jid: target.botJid,
    mediaUploadTimeoutMs: options.mediaUploadTimeoutMs,
    upload: async (encFilePath, { fileEncSha256B64, mediaType, timeoutMs }) => {
      signal.throwIfAborted();
      return host.uploadEncryptedMms(encFilePath, { fileEncSha256B64, mediaType, timeoutMs, signal });
    },
  });
  if (isPtv) {
    message.ptvMessage = message.videoMessage;
    delete message.videoMessage;
  }

  const media =
    message.imageMessage ??
    message.videoMessage ??
    message.ptvMessage ??
    message.audioMessage ??
    message.documentMessage ??
    message.stickerMessage;
  if (media) {
    validateMmsUploadResult({
      mediaUrl: media.url ?? '',
      directPath: media.directPath ?? '',
      mediaKey: media.mediaKey ?? new Uint8Array(),
      fileSha256: media.fileSha256 ?? new Uint8Array(),
      fileEncSha256: media.fileEncSha256 ?? new Uint8Array(),
      fileLength: Number(media.fileLength ?? 0),
      mediaKeyTimestamp: Number(media.mediaKeyTimestamp ?? 0),
    });
  }

  if (quoted) {
    generateWAMessageFromContent(target.botJid, message, { quoted, userJid: target.selfJid });
  }
  return message;
}

/** Derives the stanza `type` and the `<enc mediatype>` from the final protobuf, as WhatsApp Web does. */
export function getOutboundStanzaKind(message: proto.IMessage): {
  stanzaType: 'text' | 'media';
  encMediaType?: string;
} {
  const inner = normalizeMessageContent(message);
  const kind = getContentType(inner ?? undefined);
  if (!inner || !kind) {
    throw new Error('Outbound message is empty');
  }
  // shortcut: reactions, polls and events relayed by hand go out as "text"; add their own stanza types if Muse
  // ever starts to handle them.
  const encMediaType = (
    {
      imageMessage: 'image',
      videoMessage: 'video',
      ptvMessage: 'ptv',
      audioMessage: inner.audioMessage?.ptt ? 'ptt' : 'audio',
      documentMessage: 'document',
      stickerMessage: 'sticker',
      albumMessage: 'collection',
      contactMessage: 'vcard',
      contactsArrayMessage: 'contact_array',
    } as Partial<Record<keyof proto.IMessage, string>>
  )[kind];
  return encMediaType ? { stanzaType: 'media', encMediaType } : { stanzaType: 'text' };
}
