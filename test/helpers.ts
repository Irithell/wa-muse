import crypto from 'node:crypto';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { proto, unpadRandomMax16 } from 'baileys';
import { decryptWasaMessage, encryptMsmsgPayload } from '../src/crypto.js';
import type { IncomingMsmsgStanza, MuseBinaryNode, MuseHost } from '../src/host.js';
import { createMuseManager } from '../src/manager.js';
import { createMemoryMuseKeyStore } from '../src/store.js';

export const sha256 = (data: Uint8Array): string => crypto.createHash('sha256').update(data).digest('hex');

export const botJid = '1000000000000001@bot';
export const selfLid = '10000000000001@lid';
const rootSecret = new Uint8Array(32).fill(7);

/** `ackTime` is the server time of our sends, in seconds; those acks take 20 ms to arrive. */
export async function setup(uploadResult: { directPath?: string } = {}, ackTime?: number) {
  const sentNodes: MuseBinaryNode[] = [];
  const plaintexts: Array<{ jid: string; message: proto.Message }> = [];
  const uploads: Array<{ encFilePath: string; encSha256: string }> = [];
  let seq = 0;
  let onMsmsg: (stanza: IncomingMsmsgStanza) => void | Promise<void> = () => {};
  const host = {
    ownLid: () => selfLid,
    ownPn: () => undefined,
    isConnected: () => true,
    generateStanzaId: () => `STZ_${++seq}`,
    getSignedDeviceIdentity: () => new Uint8Array([1]),
    ensureBotSession: async () => {},
    hasSignalSession: async () => true,
    encryptSignal: async (jid: string, padded: Uint8Array) => {
      plaintexts.push({ jid, message: proto.Message.decode(unpadRandomMax16(padded)) });
      return { type: 'msg', ciphertext: padded };
    },
    sendNode: async (node: MuseBinaryNode) => void sentNodes.push(node),
    query: async () => ({ tag: 'iq', attrs: {} }),
    watchAck: (id: string) => ({ promise: ackTime
        ? new Promise((resolve) => setTimeout(() => resolve({ id, t: String(ackTime) }), 20))
        : Promise.resolve({ id }), cancel: () => {} }),
    resyncAppState: async () => {},
    downloadMms: async () => new Uint8Array(),
    downloadMmsStream: async () => Readable.from([]),
    uploadEncryptedMms: async (encFilePath: string) => {
      uploads.push({ encFilePath, encSha256: sha256(fs.readFileSync(encFilePath)) });
      return { mediaUrl: 'https://mmg.whatsapp.net/o1/v/t24/file', directPath: '/o1/v/t24/file', ...uploadResult };
    },
    onMsmsg: (handler: typeof onMsmsg) => {
      onMsmsg = handler;
      return () => {};
    },
    onSyncDRootSecret: () => () => {},
    onReceipt: () => () => {},
    onConnectionChange: () => () => {},
  } as unknown as MuseHost;
  const store = createMemoryMuseKeyStore();
  await store.set({
    'wasa-root-secret': {
      default: { botJid, updatedAtMs: 1, entries: [{ id: 'ROOT', secret: rootSecret, epoch: '1', status: 1 }] },
    },
  });
  const muse = createMuseManager(host, { store });

  /** Decrypts the last stanza: what the bot receives, what our own phone receives, and the stanza attributes. */
  const lastSent = () => {
    const node = sentNodes.at(-1)!;
    const outer = plaintexts.filter((p) => p.jid === botJid).at(-1)!.message.secretEncryptedMessage!;
    const inner = proto.Message.decode(
      decryptWasaMessage({
        rootSecret,
        stanzaId: node.attrs.id!,
        senderLidJid: selfLid,
        botJid,
        encIv: outer.encIv!,
        encPayload: outer.encPayload!,
      }),
    );
    const participants = (node.content as MuseBinaryNode[])[0]!.content as MuseBinaryNode[];
    return {
      inner,
      own: plaintexts.filter((p) => p.jid === selfLid).at(-1)?.message.deviceSentMessage?.message as proto.IMessage,
      type: node.attrs.type,
      mediatypes: participants.map((to) => (to.content as MuseBinaryNode[])[0]!.attrs.mediatype),
    };
  };
  /** Delivers an encrypted bot stanza, as the server would. */
  const receive = async (
    message: proto.IMessage,
    stanza: Partial<IncomingMsmsgStanza> & { stanzaId: string },
  ): Promise<void> => {
    await onMsmsg({
      from: botJid,
      editMode: 'full',
      editTargetId: '',
      encBytes: encryptMsmsgPayload({
        rootSecret,
        stanzaId: stanza.stanzaId,
        senderLidJid: selfLid,
        botJid,
        plaintext: proto.Message.encode(message).finish(),
      }),
      ...stanza,
    });
  };
  const nextSend = async (count = 1): Promise<void> => {
    while (sentNodes.length < count) await new Promise((resolve) => setImmediate(resolve));
  };
  return { receive, nextSend, muse, sentNodes, uploads, lastSent };
}

