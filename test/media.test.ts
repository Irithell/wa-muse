import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import type { MuseHost } from '../src/host.js';
import {
  downloadMuseMedia,
  downloadMuseMediaStream,
  downloadMuseMediaToFile,
} from '../src/media.js';
import type { MuseMediaDescriptor } from '../src/wire.js';

function createMediaStubHost(
  streamFactory: () => Readable,
  onDownloadCall?: () => void,
): MuseHost {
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
    downloadMms: async () => {
      onDownloadCall?.();
      const chunks: Buffer[] = [];
      for await (const chunk of streamFactory()) {
        chunks.push(Buffer.from(chunk));
      }
      return new Uint8Array(Buffer.concat(chunks));
    },
    downloadMmsStream: async () => {
      onDownloadCall?.();
      return streamFactory();
    },
    onMsmsg: () => () => {},
    onSyncDRootSecret: () => () => {},
    onReceipt: () => () => {},
    onConnectionChange: () => () => {},
  };
}

function makeDescriptor(overrides: Partial<MuseMediaDescriptor> = {}): MuseMediaDescriptor {
  return {
    id: '01'.repeat(32),
    kind: 'generated',
    origin: 'file_metadata',
    directPath: '/o1/v/t24/f2/m231/test',
    mediaKey: new Uint8Array(32).fill(1),
    mimeType: 'image/jpeg',
    mediaType: 'image',
    ...overrides,
  };
}

describe('media', () => {
  it('downloads MMS media and verifies matching SHA-256 hash', async () => {
    const content = new Uint8Array(Buffer.from('decrypted image bytes', 'utf8'));
    const sha256 = new Uint8Array(crypto.createHash('sha256').update(content).digest());
    const descriptor = makeDescriptor({
      id: Buffer.from(sha256).toString('hex'),
      fileSha256: sha256,
    });

    const host = createMediaStubHost(() => Readable.from([Buffer.from(content)]));
    const result = await downloadMuseMedia(host, descriptor);
    assert.deepEqual(result, content);
  });

  it('rejects decrypted media when SHA-256 does not match unless verifyHash is false', async () => {
    const content = new Uint8Array(Buffer.from('corrupted bytes', 'utf8'));
    const descriptor = makeDescriptor({
      id: 'ff'.repeat(32),
      fileSha256: new Uint8Array(32).fill(0xff),
    });

    const host = createMediaStubHost(() => Readable.from([Buffer.from(content)]));
    await assert.rejects(downloadMuseMedia(host, descriptor), /SHA-256 mismatch/);

    const unchecked = await downloadMuseMedia(host, descriptor, { verifyHash: false });
    assert.deepEqual(unchecked, content);
  });

  it('rejects before downloading when descriptor.fileLength exceeds maxBytes', async () => {
    let called = false;
    const host = createMediaStubHost(
      () => Readable.from([Buffer.from('short')]),
      () => {
        called = true;
      },
    );
    const descriptor = makeDescriptor({ fileLength: 10_000 });

    await assert.rejects(
      downloadMuseMedia(host, descriptor, { maxBytes: 1_000 }),
      /fileLength \(10000\) exceeds maxBytes limit \(1000\)/,
    );
    assert.equal(called, false);
  });

  it('aborts mid-stream when actual received bytes exceed maxBytes even if fileLength lies', async () => {
    const host = createMediaStubHost(() =>
      Readable.from([Buffer.alloc(60, 0x61), Buffer.alloc(60, 0x62)]),
    );
    const descriptor = makeDescriptor({ fileLength: 50 });

    await assert.rejects(
      downloadMuseMedia(host, descriptor, { maxBytes: 100, verifyHash: false }),
      /exceeded maxBytes limit \(100\)/,
    );
  });

  it('aborts streaming download when AbortSignal triggers', async () => {
    const controller = new AbortController();
    const host = createMediaStubHost(
      () =>
        new Readable({
          read() {
            setTimeout(() => {
              this.push(Buffer.from('chunk-1'));
            }, 30);
          },
        }),
    );
    const descriptor = makeDescriptor();

    const stream = await downloadMuseMediaStream(host, descriptor, { signal: controller.signal });
    setTimeout(() => controller.abort(new Error('user cancelled')), 5);

    await assert.rejects(async () => {
      for await (const chunk of stream) {
        assert.ok(chunk);
      }
    }, /user cancelled/);
  });

  it('writes verified media to disk and deletes partial file on hash mismatch or size failure', async () => {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wa-muse-media-'));
    try {
      const content = Buffer.from('hello-stream-to-file', 'utf8');
      const sha256 = new Uint8Array(crypto.createHash('sha256').update(content).digest());
      const okPath = path.join(tmpDir, 'ok.bin');
      const okHost = createMediaStubHost(() =>
        Readable.from([content.subarray(0, 6), content.subarray(6)]),
      );

      const res = await downloadMuseMediaToFile(
        okHost,
        makeDescriptor({ fileSha256: sha256 }),
        okPath,
        { maxBytes: 1024 },
      );
      assert.equal(res.bytesWritten, content.length);
      assert.equal(res.sha256, Buffer.from(sha256).toString('hex'));
      assert.deepEqual(await fs.promises.readFile(okPath), content);

      const badHashPath = path.join(tmpDir, 'bad-hash.bin');
      await assert.rejects(
        downloadMuseMediaToFile(
          okHost,
          makeDescriptor({ fileSha256: new Uint8Array(32).fill(0xee) }),
          badHashPath,
        ),
        /SHA-256 mismatch/,
      );
      assert.equal(fs.existsSync(badHashPath), false);

      const overLimitPath = path.join(tmpDir, 'over-limit.bin');
      await assert.rejects(
        downloadMuseMediaToFile(okHost, makeDescriptor(), overLimitPath, {
          maxBytes: 8,
          verifyHash: false,
        }),
        /exceeded maxBytes limit/,
      );
      assert.equal(fs.existsSync(overLimitPath), false);
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
