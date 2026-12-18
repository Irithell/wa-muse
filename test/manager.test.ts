import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import { proto, unpadRandomMax16 } from 'baileys';
import { decryptWasaMessage, encryptMsmsgPayload } from '../src/crypto.js';
import type {
  IncomingMsmsgStanza,
  MuseBinaryNode,
  MuseHost,
  StanzaAckEvent,
} from '../src/host.js';
import { createMuseManager } from '../src/manager.js';
import { createMemoryMuseKeyStore, type WasaRootSecretRecord } from '../src/store.js';

function createFakeHost() {
  let msmsgHandler: ((stanza: IncomingMsmsgStanza) => void | Promise<void>) | null = null;
  let syncDHandler: ((record: WasaRootSecretRecord) => void | Promise<void>) | null = null;
  let receiptHandler: ((receipt: StanzaAckEvent) => void) | null = null;
  let connHandler: ((connected: boolean) => void) | null = null;
  let stanzaSeq = 0;

  const sentNodes: MuseBinaryNode[] = [];
  const encryptedCalls: Array<{ jid: string; plaintext: Uint8Array }> = [];
  let resyncCalls = 0;

  const host: MuseHost = {
    ownLid: () => '10000000000001@lid',
    ownPn: () => '5511999999999@s.whatsapp.net',
    isConnected: () => true,
    generateStanzaId: () => `STZ_${++stanzaSeq}`,
    getSignedDeviceIdentity: () => new Uint8Array([9, 8, 7]),
    ensureBotSession: async () => {},
    hasSignalSession: async (jid) => jid === '10000000000001@lid',
    encryptSignal: async (jid, paddedProtoBytes) => {
      encryptedCalls.push({ jid, plaintext: paddedProtoBytes });
      return {
        type: jid.endsWith('@bot') ? 'pkmsg' : 'msg',
        ciphertext: paddedProtoBytes,
      };
    },
    sendNode: async (node) => {
      sentNodes.push(node);
    },
    query: async () => ({ tag: 'iq', attrs: { type: 'result' } }),
    watchAck: (stanzaId) => ({
      promise: Promise.resolve({ id: stanzaId, class: 'message' }),
      cancel: () => {},
    }),
    resyncAppState: async () => {
      resyncCalls += 1;
    },
    downloadMms: async () => new Uint8Array([1, 2, 3]),
    onMsmsg: (handler) => {
      msmsgHandler = handler;
      return () => {
        msmsgHandler = null;
      };
    },
    onSyncDRootSecret: (handler) => {
      syncDHandler = handler;
      return () => {
        syncDHandler = null;
      };
    },
    onReceipt: (handler) => {
      receiptHandler = handler;
      return () => {
        receiptHandler = null;
      };
    },
    onConnectionChange: (handler) => {
      connHandler = handler;
      return () => {
        connHandler = null;
      };
    },
  };

  return {
    host,
    sentNodes,
    encryptedCalls,
    getResyncCalls: () => resyncCalls,
    emitSyncD: (record: WasaRootSecretRecord) => syncDHandler?.(record),
    emitMsmsg: (stanza: IncomingMsmsgStanza) => msmsgHandler?.(stanza),
    emitReceipt: (receipt: StanzaAckEvent) => receiptHandler?.(receipt),
    emitConnection: (connected: boolean) => connHandler?.(connected),
    hasListeners: () => Boolean(msmsgHandler || syncDHandler || receiptHandler || connHandler),
  };
}

describe('manager', () => {
  const botJid = '1000000000000001@bot';
  const selfLid = '10000000000001@lid';
  const rootSecret = new Uint8Array(crypto.randomBytes(32));
  const rootRecord: WasaRootSecretRecord = {
    botJid,
    updatedAtMs: Date.now(),
    entries: [{ id: 'ROOT_STANZA_1', secret: rootSecret, epoch: '1', status: 1 }],
  };

  it('persists SyncD root_secret, emits ready, and sends asymmetric fan-out without tombstone', async () => {
    const fake = createFakeHost();
    const store = createMemoryMuseKeyStore();
    const muse = createMuseManager(fake.host, { store });

    const readyEvents: WasaRootSecretRecord[] = [];
    muse.on('ready', (rec) => readyEvents.push(rec));

    await fake.emitSyncD(rootRecord);
    assert.equal(readyEvents.length, 1);

    const sent = await muse.sendText('hello muse');
    assert.equal(sent.stanzaId, 'STZ_1');
    assert.equal(sent.botJid, botJid);
    assert.equal(fake.sentNodes.length, 1);

    const stanza = fake.sentNodes[0];
    assert.equal(stanza?.tag, 'message');
    assert.equal(stanza?.attrs.to, botJid);

    const children = Array.isArray(stanza?.content) ? stanza.content : [];
    const deviceIdentityNode = children.find((c) => c.tag === 'device-identity');
    assert.ok(deviceIdentityNode);

    const botCall = fake.encryptedCalls.find((c) => c.jid === botJid);
    const selfCall = fake.encryptedCalls.find((c) => c.jid === selfLid);
    assert.ok(botCall);
    assert.ok(selfCall);

    const botOuter = proto.Message.decode(unpadRandomMax16(botCall.plaintext));
    assert.ok(botOuter.secretEncryptedMessage);
    assert.equal(botOuter.secretEncryptedMessage.targetMessageKey?.id, 'ROOT_STANZA_1');

    const innerBytes = decryptWasaMessage({
      rootSecret,
      stanzaId: sent.stanzaId,
      senderLidJid: selfLid,
      botJid,
      encIv: botOuter.secretEncryptedMessage.encIv!,
      encPayload: botOuter.secretEncryptedMessage.encPayload!,
    });
    const innerMsg = proto.Message.decode(innerBytes);
    assert.equal(innerMsg.conversation, 'hello muse');
    assert.ok(innerMsg.messageContextInfo?.botMetadata?.capabilityMetadata?.capabilities?.length);

    const selfOuter = proto.Message.decode(unpadRandomMax16(selfCall.plaintext));
    assert.equal(selfOuter.deviceSentMessage?.destinationJid, botJid);
    assert.equal(selfOuter.deviceSentMessage?.message?.conversation, 'hello muse');

    muse.destroy();
    assert.equal(fake.hasListeners(), false);
  });

  it('streams status and chunks and resolves ask() on final msmsg reply', async () => {
    const fake = createFakeHost();
    const store = createMemoryMuseKeyStore();
    await store.set({ 'wasa-root-secret': { default: rootRecord } });
    const muse = createMuseManager(fake.host, { store });

    const statuses: string[] = [];
    const streamChunks: string[] = [];
    muse.on('status', (evt) => statuses.push(evt.activityCode));
    muse.on('stream', (chunk) => streamChunks.push(chunk.text));

    const askPromise = muse.ask('ping', { timeoutMs: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 10));

    const statusProto = proto.Message.encode({
      protocolMessage: {
        type: proto.Message.ProtocolMessage.Type.AI_METADATA_OPERATION,
        aiMetadataOperation: {
          hatchMetadataSync: {
            data: Buffer.from(
              JSON.stringify({
                version: 1,
                type: 'event',
                payload: {
                  event: 'agent.status',
                  payload: {
                    activity_code: 'working',
                    activity_text: 'Thinking',
                    agent_id: 'agent-1',
                    session_id: 'sess-1',
                    is_thread: false,
                  },
                },
              }),
              'utf8',
            ),
          },
        },
      },
    }).finish();

    await fake.emitMsmsg({
      stanzaId: 'IN_STATUS',
      from: botJid,
      editMode: 'full',
      editTargetId: '',
      encBytes: encryptMsmsgPayload({
        rootSecret,
        stanzaId: 'IN_STATUS',
        senderLidJid: selfLid,
        botJid,
        plaintext: statusProto,
      }),
    });

    const chunkProto = proto.Message.encode({
      richResponseMessage: {
        unifiedResponse: {
          data: Buffer.from(
            JSON.stringify({
              response_id: 'resp-1',
              sections: [{ view_model: { primitive: { text: 'Po' } } }],
            }),
            'utf8',
          ),
        },
      },
    }).finish();

    await fake.emitMsmsg({
      stanzaId: 'IN_CHUNK_1',
      from: botJid,
      editMode: 'first',
      editTargetId: '',
      encBytes: encryptMsmsgPayload({
        rootSecret,
        stanzaId: 'IN_CHUNK_1',
        senderLidJid: selfLid,
        botJid,
        plaintext: chunkProto,
      }),
    });

    const finalProto = proto.Message.encode({
      protocolMessage: {
        type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
        editedMessage: {
          richResponseMessage: {
            unifiedResponse: {
              data: Buffer.from(
                JSON.stringify({
                  response_id: 'resp-1',
                  sections: [{ view_model: { primitive: { text: 'Pong!' } } }],
                }),
                'utf8',
              ),
            },
          },
        },
      },
    }).finish();

    await fake.emitMsmsg({
      stanzaId: 'IN_CHUNK_2',
      from: botJid,
      editMode: 'last',
      editTargetId: 'IN_CHUNK_1',
      encBytes: encryptMsmsgPayload({
        rootSecret,
        stanzaId: 'IN_CHUNK_2',
        senderLidJid: selfLid,
        botJid,
        plaintext: finalProto,
      }),
    });

    const reply = await askPromise;
    assert.equal(reply.text, 'Pong!');
    assert.equal(reply.isFinal, true);
    assert.deepEqual(statuses, ['working']);
    assert.deepEqual(streamChunks, ['Po']);

    muse.destroy();
  });

  it('rejects pending ask() on destroy()', async () => {
    const fake = createFakeHost();
    const store = createMemoryMuseKeyStore();
    await store.set({ 'wasa-root-secret': { default: rootRecord } });
    const muse = createMuseManager(fake.host, { store });

    const pending = muse.ask('hello', { timeoutMs: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    muse.destroy();

    await assert.rejects(pending, /MuseManager destroyed/);
  });
});
