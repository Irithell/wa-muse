import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import type { MuseHost } from '../src/host.js';
import { downloadMuseMedia } from '../src/media.js';
import type { MuseMediaDescriptor } from '../src/wire.js';

function createMediaStubHost(payload: Uint8Array): MuseHost {
  return {
    ownLid: () => undefined,
    ownPn: () => undefined,
    isConnected: () => true,
    generateStanzaId: () => 'STZ',
    getSignedDeviceIdentity: () => undefined,
    ensureBotSession: async () => {},
    hasSignalSession: async () => true,
    encryptSignal: async () => ({ type: 'msg', ciphertext: new Uint8Array() }),
    sendNode: async () => {},
    query: async () => ({ tag: 'iq', attrs: {} }),
    watchAck: () => ({ promise: Promise.resolve({}), cancel: () => {} }),
    resyncAppState: async () => {},
    downloadMms: async () => payload,
    onMsmsg: () => () => {},
    onSyncDRootSecret: () => () => {},
    onReceipt: () => () => {},
    onConnectionChange: () => () => {},
  };
}

describe('media', () => {
  it('downloads MMS media and verifies matching SHA-256 hash', async () => {
    const content = new Uint8Array(Buffer.from('decrypted image bytes', 'utf8'));
    const sha256 = new Uint8Array(crypto.createHash('sha256').update(content).digest());
    const descriptor: MuseMediaDescriptor = {
      id: Buffer.from(sha256).toString('hex'),
      kind: 'generated',
      origin: 'file_metadata',
      directPath: '/o1/v/t24/f2/m231/test',
      mediaKey: new Uint8Array(32).fill(1),
      mimeType: 'image/jpeg',
      mediaType: 'image',
      fileSha256: sha256,
    };

    const result = await downloadMuseMedia(createMediaStubHost(content), descriptor);
    assert.deepEqual(result, content);
  });

  it('rejects decrypted media when SHA-256 does not match unless verifyHash is false', async () => {
    const content = new Uint8Array(Buffer.from('corrupted bytes', 'utf8'));
    const descriptor: MuseMediaDescriptor = {
      id: 'ff'.repeat(32),
      kind: 'generated',
      origin: 'file_metadata',
      directPath: '/o1/v/t24/f2/m231/test',
      mediaKey: new Uint8Array(32).fill(1),
      mimeType: 'image/jpeg',
      mediaType: 'image',
      fileSha256: new Uint8Array(32).fill(0xff),
    };

    await assert.rejects(
      downloadMuseMedia(createMediaStubHost(content), descriptor),
      /SHA-256 mismatch/,
    );

    const unchecked = await downloadMuseMedia(createMediaStubHost(content), descriptor, {
      verifyHash: false,
    });
    assert.deepEqual(unchecked, content);
  });
});
