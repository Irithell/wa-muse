import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import {
  executeWwwGraphql,
  fetchCanonicalAccessToken,
  fetchHatchLinkedStatus,
} from '../src/graphql.js';
import type { MuseBinaryNode, MuseHost } from '../src/host.js';
import { createMemoryMuseKeyStore } from '../src/store.js';

function createStubHost(queryHandler: (node: MuseBinaryNode) => Promise<MuseBinaryNode>): MuseHost {
  return {
    ownLid: () => '10000000000001@lid',
    ownPn: () => '5511999999999@s.whatsapp.net',
    isConnected: () => true,
    generateStanzaId: () => 'STZ_GRAPHQL_1',
    getSignedDeviceIdentity: () => undefined,
    ensureBotSession: async () => {},
    hasSignalSession: async () => true,
    encryptSignal: async () => ({ type: 'msg', ciphertext: new Uint8Array() }),
    sendNode: async () => {},
    query: queryHandler,
    watchAck: () => ({ promise: Promise.resolve({}), cancel: () => {} }),
    resyncAppState: async () => {},
    downloadMms: async () => new Uint8Array(),
    downloadMmsStream: async () => Readable.from([]),
    onMsmsg: () => () => {},
    onSyncDRootSecret: () => () => {},
    onReceipt: () => () => {},
    onConnectionChange: () => () => {},
  };
}

describe('graphql', () => {
  it('exchanges RSA-OAEP+AES-GCM canonical token once and serves subsequent calls from store', async () => {
    const store = createMemoryMuseKeyStore();
    let queryCount = 0;

    const host = createStubHost(async (node) => {
      queryCount += 1;
      const queryChild = Array.isArray(node.content) ? node.content[0] : undefined;
      assert.ok(queryChild?.content instanceof Uint8Array);
      const body = JSON.parse(Buffer.from(queryChild.content).toString('utf8')) as {
        variables: { input: { client_pub_key: string } };
      };
      const pem = Buffer.from(body.variables.input.client_pub_key, 'base64').toString('utf8');

      const aesKey = crypto.randomBytes(32);
      const iv = crypto.randomBytes(12);
      const innerPayload = JSON.stringify({
        data: JSON.stringify({ access_token: 'EAAG_TEST_TOKEN', fbid: '100000000000001' }),
        signature: 'sig',
      });

      const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
      const encrypted = Buffer.concat([cipher.update(innerPayload, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      const encryptedAesKey = crypto.publicEncrypt(
        {
          key: pem,
          padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
          oaepHash: 'sha1',
        },
        aesKey,
      );

      const mexJson = JSON.stringify({
        data: {
          xwa2_www_trade_nonce: {
            key: encryptedAesKey.toString('base64'),
            data: encrypted.toString('base64'),
            tag: tag.toString('base64'),
            nonce: iv.toString('base64'),
          },
        },
      });

      return {
        tag: 'iq',
        attrs: { type: 'result' },
        content: [{ tag: 'result', attrs: {}, content: Buffer.from(mexJson, 'utf8') }],
      };
    });

    const first = await fetchCanonicalAccessToken(host, store);
    const second = await fetchCanonicalAccessToken(host, store);

    assert.equal(queryCount, 1);
    assert.equal(first.accessToken, 'EAAG_TEST_TOKEN');
    assert.equal(first.fbid, '100000000000001');
    assert.equal(second.accessToken, 'EAAG_TEST_TOKEN');
  });

  it('parses HatchLinkedStatusGetQuery response and propagates GraphQL errors', async () => {
    const store = createMemoryMuseKeyStore();
    await store.set({
      'canonical-token': {
        default: { accessToken: 'CACHED_TOKEN', fbid: '100000000000001', obtainedAtMs: 1 },
      },
    });
    const host = createStubHost(async () => {
      throw new Error('Should not query MEX when token is cached');
    });

    const mockFetch: typeof globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          data: {
            xwa2_hatch_linked_status_get: {
              has_channel: true,
              status: 'ACTIVE',
              is_paired: true,
              channel_fbid: '200000000000002',
              wasa_paired: 'COMPLETE',
              abra_linked: 'COMPLETE',
              vm_info: { vm_type: 'SVM', vm_state: 'ACTIVE' },
            },
          },
        }),
        { status: 200 },
      );

    const linked = await fetchHatchLinkedStatus(host, store, { fetch: mockFetch });
    assert.equal(linked.hasChannel, true);
    assert.equal(linked.isPaired, true);
    assert.equal(linked.channelFbid, '200000000000002');
    assert.equal(linked.vmType, 'SVM');
    assert.equal(linked.vmState, 'ACTIVE');

    const errorFetch: typeof globalThis.fetch = async () =>
      new Response(JSON.stringify({ data: null, errors: [{ code: 1675030 }] }), { status: 200 });

    const errRes = await executeWwwGraphql('CACHED_TOKEN', '123', {}, { fetch: errorFetch });
    assert.equal(errRes.ok, false);
    assert.equal(errRes.errors?.length, 1);
  });
});
