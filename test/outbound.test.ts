import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import { proto, unpadRandomMax16 } from 'baileys';
import { decryptWasaMessage } from '../src/crypto.js';
import type { MuseBinaryNode, MuseHost } from '../src/host.js';
import { createMuseManager, type MuseMessageContent, type MuseSendTextOptions } from '../src/manager.js';
import { createMemoryMuseKeyStore } from '../src/store.js';

const botJid = '1000000000000001@bot';
const selfLid = '10000000000001@lid';
const rootSecret = new Uint8Array(32).fill(7);

async function setup(uploadResult: { directPath?: string } = {}) {
  const sentNodes: MuseBinaryNode[] = [];
  const plaintexts: Array<{ jid: string; message: proto.Message }> = [];
  const uploads: Array<{ encFilePath: string; encSha256: string }> = [];
  let seq = 0;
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
    watchAck: (id: string) => ({ promise: Promise.resolve({ id }), cancel: () => {} }),
    resyncAppState: async () => {},
    downloadMms: async () => new Uint8Array(),
    downloadMmsStream: async () => Readable.from([]),
    uploadEncryptedMms: async (encFilePath: string) => {
      uploads.push({ encFilePath, encSha256: sha256(fs.readFileSync(encFilePath)) });
      return { mediaUrl: 'https://mmg.whatsapp.net/o1/v/t24/file', directPath: '/o1/v/t24/file', ...uploadResult };
    },
    onMsmsg: () => () => {},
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
      own: plaintexts.filter((p) => p.jid === selfLid).at(-1)!.message.deviceSentMessage!.message!,
      type: node.attrs.type,
      mediatypes: participants.map((to) => (to.content as MuseBinaryNode[])[0]!.attrs.mediatype),
    };
  };
  return { muse, sentNodes, uploads, lastSent };
}

const bytes = new Uint8Array([1, 2, 3, 4, 5]);

describe('outbound characterization (behaviour that must survive the builder swap)', () => {
  const cases: Array<{
    name: string;
    content: MuseMessageContent;
    field: keyof proto.IMessage;
    mediatype: string;
    expected: Record<string, unknown>;
  }> = [
    { name: 'image', content: { image: bytes, caption: 'c', width: 10, height: 20 }, field: 'imageMessage', mediatype: 'image', expected: { mimetype: 'image/jpeg', caption: 'c', width: 10, height: 20 } },
    { name: 'image mimetype', content: { image: bytes, mimetype: 'image/png' }, field: 'imageMessage', mediatype: 'image', expected: { mimetype: 'image/png' } },
    { name: 'document', content: { document: bytes, mimetype: 'text/csv', fileName: 'a.csv', caption: 'd' }, field: 'documentMessage', mediatype: 'document', expected: { mimetype: 'text/csv', fileName: 'a.csv', title: 'a.csv', caption: 'd' } },
    { name: 'audio', content: { audio: bytes, seconds: 3 }, field: 'audioMessage', mediatype: 'audio', expected: { mimetype: 'audio/mpeg', ptt: false, seconds: 3 } },
    { name: 'ptt', content: { audio: bytes, ptt: true, seconds: 4 }, field: 'audioMessage', mediatype: 'ptt', expected: { mimetype: 'audio/ogg; codecs=opus', ptt: true, seconds: 4 } },
    { name: 'video', content: { video: bytes, caption: 'v', seconds: 5, gifPlayback: true }, field: 'videoMessage', mediatype: 'video', expected: { mimetype: 'video/mp4', caption: 'v', seconds: 5, gifPlayback: true } },
    { name: 'sticker', content: { sticker: bytes, isAnimated: false, width: 512, height: 512 }, field: 'stickerMessage', mediatype: 'sticker', expected: { mimetype: 'image/webp', isAnimated: false, width: 512, height: 512 } },
    { name: 'ptv', content: { ptv: bytes, seconds: 6 }, field: 'ptvMessage', mediatype: 'ptv', expected: { mimetype: 'video/mp4', seconds: 6 } },
  ];

  for (const c of cases) {
    it(`sends ${c.name}`, async () => {
      const { muse, uploads, lastSent } = await setup();
      await muse.sendMessage(c.content);
      const sent = lastSent();
      assert.equal(uploads.length, 1);
      assert.equal(sent.type, 'media');
      assert.deepEqual(sent.mediatypes, [c.mediatype, c.mediatype]);
      for (const message of [sent.inner, sent.own]) {
        const media = message[c.field] as Record<string, unknown> | null | undefined;
        assert.ok(media, `missing ${c.field}`);
        for (const [key, value] of Object.entries(c.expected)) {
          assert.equal(media[key], value, key);
        }
        assert.equal(Number(media.fileLength), bytes.length);
        assert.equal(media.directPath, '/o1/v/t24/file');
        for (const key of ['mediaKey', 'fileSha256', 'fileEncSha256']) {
          assert.equal((media[key] as Uint8Array).length, 32, key);
        }
      }
      assert.equal(sent.inner.messageContextInfo?.messageSecret?.length, 32);
      assert.ok(sent.inner.messageContextInfo?.botMetadata?.capabilityMetadata?.capabilities?.length);
      muse.destroy();
    });
  }

  it('sends text as a text stanza without mediatype or upload', async () => {
    const { muse, uploads, lastSent } = await setup();
    await muse.sendText('olá https://example.com');
    const { inner, own, type, mediatypes } = lastSent();
    for (const message of [inner, own]) {
      assert.equal(message.conversation || message.extendedTextMessage?.text, 'olá https://example.com');
    }
    assert.equal(type, 'text');
    assert.deepEqual(mediatypes, [undefined, undefined]);
    assert.equal(uploads.length, 0);
    muse.destroy();
  });

  it('rejects empty, oversized and blocked media before uploading', async () => {
    const { muse, uploads, sentNodes } = await setup();
    await assert.rejects(muse.sendMessage({ image: new Uint8Array() }), /must not be empty/);
    await assert.rejects(muse.sendMessage({ image: bytes }, { maxMediaBytes: 4 }), /exceeds maxBytes limit/);
    await assert.rejects(
      muse.sendMessage({ document: bytes, mimetype: 'application/x-sh', fileName: 'x.sh' }),
      /is blocked/,
    );
    assert.equal(uploads.length, 0);
    assert.equal(sentNodes.length, 0);
    muse.destroy();
  });
});

const sha256 = (data: Uint8Array): string => crypto.createHash('sha256').update(data).digest('hex');
const muted = (content: unknown): MuseMessageContent => content as MuseMessageContent;

describe('P3.3 unified builder', () => {
  it('sends media from { url } and { stream } with the hashes and length of the source', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-muse-'));
    try {
      const file = path.join(dir, 'source.bin');
      const source = crypto.randomBytes(200_000);
      fs.writeFileSync(file, source);
      for (const content of [
        { image: { url: file }, caption: 'c' },
        { video: { stream: fs.createReadStream(file) }, caption: 'c' },
      ] as MuseMessageContent[]) {
        const { muse, uploads, lastSent } = await setup();
        await muse.sendMessage(content);
        const { inner } = lastSent();
        const media = (inner.imageMessage ?? inner.videoMessage)!;
        assert.equal(Number(media.fileLength), source.length);
        assert.equal(Buffer.from(media.fileSha256!).toString('hex'), sha256(source));
        assert.equal(Buffer.from(media.fileEncSha256!).toString('hex'), uploads[0]!.encSha256);
        assert.equal(fs.existsSync(uploads[0]!.encFilePath as string), false, 'temporary file left behind');
        muse.destroy();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces size, emptiness and MIME limits on { url } and { stream } before uploading', async () => {
    const { muse, uploads, sentNodes } = await setup();
    let produced = 0;
    const endless = Readable.from(
      (async function* () {
        for (;;) {
          produced += 1;
          yield Buffer.alloc(1024);
        }
      })(),
    );
    await assert.rejects(
      muse.sendMessage({ video: { stream: endless } }, { maxMediaBytes: 10_240 }),
      /exceeds maxBytes limit/,
    );
    assert.ok(produced < 100, `read ${produced} chunks past the limit`);
    assert.equal(endless.destroyed, true);
    await assert.rejects(muse.sendMessage({ image: { stream: Readable.from([]) } }), /must not be empty/);
    await assert.rejects(
      muse.sendMessage({ document: { url: '/nonexistent' }, mimetype: 'application/x-sh', fileName: 'x' }),
      /is blocked/,
    );
    await assert.rejects(muse.sendMessage({ image: { url: '/nonexistent/file.jpg' } }), /ENOENT/);
    assert.equal(uploads.length, 0);
    assert.equal(sentNodes.length, 0);
    muse.destroy();
  });

  it('downloads media from an HTTP { url } and stops at the size limit', async () => {
    const source = crypto.randomBytes(100_000);
    const server = http.createServer((_req, res) => res.end(source)).listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/a.jpg`;
    const { muse, uploads, lastSent } = await setup();
    try {
      await muse.sendMessage({ image: { url } });
      assert.equal(Buffer.from(lastSent().inner.imageMessage!.fileSha256!).toString('hex'), sha256(source));
      await assert.rejects(muse.sendMessage({ image: { url } }, { maxMediaBytes: 1_000 }), /exceeds maxBytes limit/);
      assert.equal(uploads.length, 1);
    } finally {
      muse.destroy();
      server.close();
      server.closeAllConnections();
    }
  });

  it('destroy() rejects a send whose source stream is stalled and closes the source', async () => {
    const { muse, uploads, sentNodes } = await setup();
    const stalled = new Readable({ read() {} });
    const outcome = muse.sendMessage({ image: { stream: stalled } }).then(
      () => 'resolved',
      (err: Error) => err.message,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    muse.destroy();
    assert.match(await outcome, /destroyed/);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(stalled.destroyed, true);
    assert.equal(uploads.length, 0);
    assert.equal(sentNodes.length, 0);
  });

  it('rejects an upload result without a valid directPath', async () => {
    const { muse, sentNodes } = await setup({ directPath: 'no-slash' });
    await assert.rejects(muse.sendMessage({ image: bytes }), /Invalid MMS upload directPath/);
    assert.equal(sentNodes.length, 0);
    muse.destroy();
  });

  it('sends location, one contact and several contacts', async () => {
    const { muse, lastSent } = await setup();
    await muse.sendMessage({ location: { degreesLatitude: -22.9, degreesLongitude: -43.2, name: 'Mirante' } });
    let sent = lastSent();
    assert.equal(sent.inner.locationMessage?.name, 'Mirante');
    assert.deepEqual([sent.type, sent.mediatypes[0]], ['text', undefined]);

    const contact = (name: string) => ({ displayName: name, vcard: `BEGIN:VCARD\nFN:${name}\nEND:VCARD` });
    await muse.sendMessage({ contacts: { contacts: [contact('A')] } });
    sent = lastSent();
    assert.equal(sent.inner.contactMessage?.displayName, 'A');
    assert.deepEqual([sent.type, sent.mediatypes[0]], ['media', 'vcard']);

    await muse.sendMessage({ contacts: { displayName: '2', contacts: [contact('A'), contact('B')] } });
    sent = lastSent();
    assert.equal(sent.inner.contactsArrayMessage?.contacts?.length, 2);
    assert.deepEqual([sent.type, sent.mediatypes[0]], ['media', 'contact_array']);
    muse.destroy();
  });

  it('sends mentions and contextInfo', async () => {
    const { muse, lastSent } = await setup();
    await muse.sendMessage({ text: '@bot oi', mentions: [botJid], contextInfo: { isForwarded: true, forwardingScore: 1 } });
    const context = lastSent().inner.extendedTextMessage?.contextInfo;
    assert.deepEqual(context?.mentionedJid, [botJid]);
    assert.equal(context?.isForwarded, true);
    muse.destroy();
  });

  it('links album children to the parent and keeps the WASA messageContextInfo', async () => {
    const { muse, lastSent } = await setup();
    const parent = await muse.sendMessage({ album: { expectedImageCount: 1 } });
    assert.deepEqual([lastSent().type, lastSent().mediatypes[0]], ['media', 'collection']);
    assert.deepEqual(parent.key, { id: parent.stanzaId, remoteJid: botJid, fromMe: true });

    await muse.sendMessage({ image: bytes, albumParentKey: parent.key });
    const { inner, own } = lastSent();
    for (const message of [inner, own]) {
      assert.equal(message.messageContextInfo?.messageAssociation?.parentMessageKey?.id, parent.stanzaId);
    }
    assert.equal(inner.messageContextInfo?.messageSecret?.length, 32);
    assert.ok(inner.messageContextInfo?.botMetadata?.capabilityMetadata?.capabilities?.length);
    muse.destroy();
  });

  it('quotes a message we sent and refuses to quote one we did not send', async () => {
    const { muse, lastSent } = await setup();
    const first = await muse.sendText('código QV72');
    await muse.sendMessage({ text: 'qual código?' }, { quoted: first });
    const { inner, own } = lastSent();
    for (const message of [inner, own]) {
      const context = message.extendedTextMessage?.contextInfo;
      assert.equal(context?.stanzaId, first.stanzaId);
      assert.equal(context?.participant, selfLid);
      assert.equal(context?.quotedMessage?.extendedTextMessage?.text, 'código QV72');
    }
    await assert.rejects(
      muse.sendMessage({ text: 'x' }, { quoted: { ...first, key: { ...first.key, fromMe: false } } }),
      /quoted/,
    );
    muse.destroy();
  });

  it('refuses contents Muse ignores and options it does not support, before sending', async () => {
    const { muse, sentNodes } = await setup();
    const key = { id: 'X', remoteJid: botJid, fromMe: true };
    for (const [name, content] of Object.entries({
      react: { react: { text: '👍', key } },
      edit: { text: 'x', edit: key },
      delete: { delete: key },
      poll: { poll: { name: 'p', values: ['a'] } },
      event: { event: { name: 'e' } },
      viewOnce: { image: bytes, viewOnce: true },
    })) {
      await assert.rejects(muse.sendMessage(muted(content)), new RegExp(`"${name}"`), name);
    }
    await assert.rejects(muse.sendMessage(muted({})), /exactly one/);
    await assert.rejects(muse.sendMessage(muted({ text: 'x', image: bytes })), /exactly one/);
    assert.equal(sentNodes.length, 0);
    muse.destroy();
  });

  it('ask() and askStream() refuse albums, which produce more than one reply', async () => {
    const { muse, sentNodes } = await setup();
    const parentKey = { id: 'X', remoteJid: botJid, fromMe: true };
    await assert.rejects(muse.ask({ album: { expectedImageCount: 2 } }), /album/);
    await assert.rejects(muse.ask({ image: bytes, albumParentKey: parentKey }), /album/);
    await assert.rejects(async () => {
      for await (const _ of muse.askStream({ album: { expectedImageCount: 2 } }));
    }, /album/);
    assert.equal(sentNodes.length, 0);
    muse.destroy();
  });

  it('relayMessage() sends any proto unfiltered, derives the stanza type and rejects an empty one', async () => {
    const { muse, sentNodes, lastSent } = await setup();
    const messageSecret = new Uint8Array(32).fill(9);
    await muse.relayMessage({
      pollCreationMessageV3: { name: 'p', options: [{ optionName: 'a' }] },
      messageContextInfo: { messageSecret },
    });
    assert.equal(lastSent().inner.pollCreationMessageV3?.name, 'p');
    assert.deepEqual(new Uint8Array(lastSent().inner.messageContextInfo!.messageSecret!), messageSecret);
    await muse.relayMessage({ viewOnceMessage: { message: { imageMessage: { caption: 'v' } } } });
    assert.deepEqual([lastSent().type, lastSent().mediatypes[0]], ['media', 'image']);
    await assert.rejects(muse.relayMessage({}), /empty/);
    assert.equal(sentNodes.length, 2);
    muse.destroy();
  });

  it('accepts the Baileys { video, ptv: true } form and keeps its metadata', async () => {
    const { muse, lastSent } = await setup();
    await muse.sendMessage({ video: bytes, ptv: true, seconds: 6, mimetype: 'video/webm' });
    const { inner, mediatypes } = lastSent();
    assert.equal(inner.videoMessage, null);
    assert.deepEqual([inner.ptvMessage?.seconds, inner.ptvMessage?.mimetype], [6, 'video/webm']);
    assert.equal(mediatypes[0], 'ptv');
    muse.destroy();
  });

  it('never fetches links found in the text', async (t) => {
    const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response(''));
    const { muse } = await setup();
    await muse.sendText('https://example.com');
    assert.equal(fetchMock.mock.callCount(), 0);
    muse.destroy();
  });
});
