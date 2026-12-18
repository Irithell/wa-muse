import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import { DEF_TAG_PREFIX, proto, type BinaryNode, type WASocket } from 'baileys';
import { createBaileysMuseHost } from '../src/baileys-host.js';

function createMockSocket() {
  const wsEmitter = new EventEmitter();
  const evEmitter = new EventEmitter();
  const sentNodes: BinaryNode[] = [];
  const queriedNodes: BinaryNode[] = [];
  let sessionExists = false;

  const sock = {
    authState: {
      creds: {
        me: {
          id: '5511999999999:12@s.whatsapp.net',
          lid: '10000000000001:12@lid',
        },
      },
    },
    ws: Object.assign(wsEmitter, { isOpen: true }),
    ev: evEmitter,
    getStatus: () => 'open',
    signalRepository: {
      validateSession: async () => ({ exists: sessionExists }),
      encryptMessage: async ({ data }: { jid: string; data: Buffer }) => ({
        type: 'pkmsg' as const,
        ciphertext: new Uint8Array(data),
      }),
    },
    sendNode: async (node: BinaryNode) => {
      sentNodes.push(node);
    },
    query: async (node: BinaryNode) => {
      queriedNodes.push(node);
      return { tag: 'iq', attrs: { type: 'result' }, content: [] };
    },
    resyncAppState: async () => {},
    onUnexpectedError: () => {},
  } as unknown as WASocket;

  return {
    sock,
    wsEmitter,
    evEmitter,
    sentNodes,
    queriedNodes,
    setSessionExists: (value: boolean) => {
      sessionExists = value;
    },
  };
}

describe('baileys-host', () => {
  it('normalizes own LID and PN JIDs and reports connection state', () => {
    const { sock } = createMockSocket();
    const host = createBaileysMuseHost(sock);

    assert.equal(host.ownLid(), '10000000000001@lid');
    assert.equal(host.ownPn(), '5511999999999@s.whatsapp.net');
    assert.equal(host.isConnected(), true);
  });

  it('forwards @bot msmsg stanzas and stops after disposer is called', () => {
    const { sock, wsEmitter } = createMockSocket();
    const host = createBaileysMuseHost(sock);
    const received: string[] = [];

    const dispose = host.onMsmsg((stanza) => {
      received.push(`${stanza.from}:${stanza.stanzaId}:${stanza.editMode}:${stanza.targetSecretId}`);
    });

    wsEmitter.emit('CB:message', {
      tag: 'message',
      attrs: { id: 'M1', from: '1000000000000001:0@bot' },
      content: [
        { tag: 'bot', attrs: { edit: 'last', edit_target_id: 'M0' } },
        { tag: 'meta', attrs: { target_id: 'SECRET_1' } },
        { tag: 'enc', attrs: { v: '2', type: 'msmsg' }, content: new Uint8Array([1, 2, 3]) },
      ],
    });

    wsEmitter.emit('CB:message', {
      tag: 'message',
      attrs: { id: 'M2', from: '5511999999999@s.whatsapp.net' },
      content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([4]) }],
    });

    dispose();

    wsEmitter.emit('CB:message', {
      tag: 'message',
      attrs: { id: 'M3', from: '1000000000000001@bot' },
      content: [{ tag: 'enc', attrs: { v: '2', type: 'msmsg' }, content: new Uint8Array([5]) }],
    });

    assert.deepEqual(received, ['1000000000000001@bot:M1:last:SECRET_1']);
  });

  it('resolves watchAck on matching TAG ack and rejects on disconnect or timeout', async () => {
    const { sock, wsEmitter, evEmitter } = createMockSocket();
    const host = createBaileysMuseHost(sock);

    const okWatcher = host.watchAck('STZ1', 5_000);
    wsEmitter.emit(`${DEF_TAG_PREFIX}STZ1`, {
      tag: 'ack',
      attrs: { id: 'STZ1', class: 'message', phash: '2:abc' },
    });
    const attrs = await okWatcher.promise;
    assert.equal(attrs.phash, '2:abc');

    const disconnectWatcher = host.watchAck('STZ2', 5_000);
    evEmitter.emit('connection.update', { connection: 'close' });
    await assert.rejects(disconnectWatcher.promise, /Socket disconnected/);

    const timeoutWatcher = host.watchAck('STZ3', 20);
    await assert.rejects(timeoutWatcher.promise, (err: unknown) => {
      return err instanceof DOMException && err.name === 'TimeoutError';
    });
  });

  it('skips prekey fetch when bot Signal session already exists', async () => {
    const { sock, queriedNodes, setSessionExists } = createMockSocket();
    const host = createBaileysMuseHost(sock);

    setSessionExists(true);
    await host.ensureBotSession('1000000000000001@bot');
    assert.equal(queriedNodes.length, 0);
  });

  it('intercepts SyncActionData.decode for field 89 and restores original decoder on dispose', () => {
    const { sock } = createMockSocket();
    const host = createBaileysMuseHost(sock);
    const originalDecode = proto.SyncActionData.decode;

    const dispose = host.onSyncDRootSecret(() => {});
    assert.notEqual(proto.SyncActionData.decode, originalDecode);

    dispose();
    assert.equal(proto.SyncActionData.decode, originalDecode);
  });
});
