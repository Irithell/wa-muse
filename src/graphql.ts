import crypto from 'node:crypto';
import { S_WHATSAPP_NET } from 'baileys';
import type { MuseBinaryNode, MuseHost } from './host.js';
import type { CanonicalTokenRecord, MuseKeyStore } from './store.js';

export interface MuseGraphqlDocIds {
  WWWTradeNonceForAccessTokens: string;
  HatchLinkedStatusGetQuery: string;
  WassAccountListProfilesQuery: string;
}

export const MUSE_GRAPHQL_DOC_IDS: Readonly<MuseGraphqlDocIds> = {
  WWWTradeNonceForAccessTokens: '24184092467936760',
  HatchLinkedStatusGetQuery: '28917918717862164',
  WassAccountListProfilesQuery: '39354589990852193',
};

export interface WwwGraphqlOptions {
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  endpoint?: string;
  docIds?: Partial<MuseGraphqlDocIds>;
}

export interface WwwGraphqlResponse {
  httpStatus: number;
  ok: boolean;
  data?: Record<string, unknown>;
  errors?: unknown[];
}

export interface HatchLinkedStatus {
  hasChannel: boolean;
  status?: string;
  isPaired: boolean;
  channelFbid?: string;
  wasaPaired?: string;
  abraLinked?: string;
  vmType?: string;
  vmState?: string;
  raw: Record<string, unknown>;
}

interface EncryptedCanonicalEnvelope {
  key: string;
  data: string;
  tag: string;
  nonce: string;
}

const DEFAULT_WWW_GRAPHQL_URL = 'https://graph.whatsapp.com/graphql';
const DEFAULT_CANONICAL_STORE_ID = 'default';
const utf8Decoder = new TextDecoder('utf-8');

function findChildNode(node: MuseBinaryNode, tag: string): MuseBinaryNode | undefined {
  if (!Array.isArray(node.content)) {
    return undefined;
  }
  return node.content.find((child) => child.tag === tag);
}

function findEncryptedEnvelope(value: unknown): EncryptedCanonicalEnvelope | null {
  if (value === null || typeof value !== 'object') {
    return null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findEncryptedEnvelope(item);
      if (found) {
        return found;
      }
    }
    return null;
  }

  const rec = value as Record<string, unknown>;
  if (
    typeof rec.key === 'string' &&
    typeof rec.data === 'string' &&
    typeof rec.tag === 'string' &&
    typeof rec.nonce === 'string'
  ) {
    return {
      key: rec.key,
      data: rec.data,
      tag: rec.tag,
      nonce: rec.nonce,
    };
  }

  for (const child of Object.values(rec)) {
    const found = findEncryptedEnvelope(child);
    if (found) {
      return found;
    }
  }
  return null;
}

function extractCanonicalRecord(parsed: Record<string, unknown>): CanonicalTokenRecord | null {
  let payload: Record<string, unknown> = parsed;
  if (typeof parsed.data === 'string') {
    try {
      const inner = JSON.parse(parsed.data) as unknown;
      if (inner !== null && typeof inner === 'object' && !Array.isArray(inner)) {
        payload = inner as Record<string, unknown>;
      }
    } catch {
      payload = parsed;
    }
  }

  const token = payload.access_token;
  if (typeof token !== 'string' || token.length === 0) {
    return null;
  }

  return {
    accessToken: token,
    fbid: typeof payload.fbid === 'string' || typeof payload.fbid === 'number'
      ? String(payload.fbid)
      : undefined,
    obtainedAtMs: Date.now(),
  };
}

function decryptCanonicalEnvelope(
  envelope: EncryptedCanonicalEnvelope,
  privateKey: crypto.KeyObject,
): CanonicalTokenRecord {
  const encryptedAesKey = Buffer.from(envelope.key, 'base64');
  const ciphertext = Buffer.from(envelope.data, 'base64');
  const authTag = Buffer.from(envelope.tag, 'base64');
  const iv = Buffer.from(envelope.nonce, 'base64');

  const aesKey = crypto.privateDecrypt(
    {
      key: privateKey,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha1',
    },
    encryptedAesKey,
  );

  const algorithm = aesKey.length === 16 ? 'aes-128-gcm' : 'aes-256-gcm';
  const decipher = crypto.createDecipheriv(algorithm, aesKey, iv);
  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  const parsed = JSON.parse(decrypted.toString('utf8')) as Record<string, unknown>;
  const record = extractCanonicalRecord(parsed);
  if (!record) {
    throw new Error('Decrypted canonical token envelope missing access_token');
  }
  return record;
}

/**
 * Obtains the Companion Canonical User Access Token via `WWWTradeNonceForAccessTokens`
 * (`<iq xmlns="w:mex">`), caching it in `store` because the `server_cache` nonce is single-use.
 */
export async function fetchCanonicalAccessToken(
  host: MuseHost,
  store: MuseKeyStore,
  docId: string = MUSE_GRAPHQL_DOC_IDS.WWWTradeNonceForAccessTokens,
): Promise<CanonicalTokenRecord> {
  const existing = await store.get('canonical-token', [DEFAULT_CANONICAL_STORE_ID]);
  const cached = existing[DEFAULT_CANONICAL_STORE_ID];
  if (cached && cached.accessToken.length > 0) {
    return cached;
  }

  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  const spkiBase64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const pem = `-----BEGIN PUBLIC KEY-----\n${spkiBase64}\n-----END PUBLIC KEY-----\n`;
  const clientPubKey = Buffer.from(pem, 'utf8').toString('base64');

  const iqResult = await host.query({
    tag: 'iq',
    attrs: {
      id: host.generateStanzaId(),
      type: 'get',
      to: S_WHATSAPP_NET,
      xmlns: 'w:mex',
    },
    content: [
      {
        tag: 'query',
        attrs: { query_id: docId },
        content: Buffer.from(
          JSON.stringify({
            variables: {
              input: {
                client_pub_key: clientPubKey,
                request_id: crypto.randomUUID(),
              },
            },
          }),
          'utf8',
        ),
      },
    ],
  });

  const resultNode = findChildNode(iqResult, 'result');
  if (!resultNode || !resultNode.content) {
    throw new Error('MEX WWWTradeNonceForAccessTokens returned no <result> node');
  }

  const rawText =
    resultNode.content instanceof Uint8Array
      ? utf8Decoder.decode(resultNode.content)
      : String(resultNode.content);
  const parsed = JSON.parse(rawText) as { data?: unknown; errors?: unknown[] };
  if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
    throw new Error(`MEX WWWTradeNonceForAccessTokens error: ${JSON.stringify(parsed.errors[0])}`);
  }

  const envelope = findEncryptedEnvelope(parsed.data);
  if (!envelope) {
    throw new Error('MEX WWWTradeNonceForAccessTokens response missing encrypted envelope');
  }

  const record = decryptCanonicalEnvelope(envelope, privateKey);
  await store.set({
    'canonical-token': {
      [DEFAULT_CANONICAL_STORE_ID]: record,
    },
  });
  return record;
}

export async function executeWwwGraphql(
  accessToken: string,
  docId: string,
  variables: Record<string, unknown> = {},
  options: WwwGraphqlOptions = {},
): Promise<WwwGraphqlResponse> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const endpoint = options.endpoint ?? DEFAULT_WWW_GRAPHQL_URL;
  const timeoutMs = options.timeoutMs ?? 15_000;

  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      access_token: accessToken,
      doc_id: docId,
      lang: 'en_US',
      variables,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  const text = await response.text();
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error(`WWW GraphQL non-JSON response (HTTP ${response.status})`);
  }

  const errors = Array.isArray(parsed.errors)
    ? parsed.errors
    : parsed.error
      ? [parsed.error]
      : undefined;
  const data =
    parsed.data !== null && typeof parsed.data === 'object' && !Array.isArray(parsed.data)
      ? (parsed.data as Record<string, unknown>)
      : undefined;

  return {
    httpStatus: response.status,
    ok: response.ok && (!errors || errors.length === 0) && data !== undefined,
    data,
    errors,
  };
}

export async function fetchHatchLinkedStatus(
  host: MuseHost,
  store: MuseKeyStore,
  options: WwwGraphqlOptions = {},
): Promise<HatchLinkedStatus> {
  const token = await fetchCanonicalAccessToken(
    host,
    store,
    options.docIds?.WWWTradeNonceForAccessTokens,
  );
  const linkedDocId =
    options.docIds?.HatchLinkedStatusGetQuery ?? MUSE_GRAPHQL_DOC_IDS.HatchLinkedStatusGetQuery;
  const res = await executeWwwGraphql(token.accessToken, linkedDocId, {}, options);

  if (!res.ok || !res.data) {
    throw new Error(
      `HatchLinkedStatusGetQuery failed (HTTP ${res.httpStatus}): ${JSON.stringify(res.errors ?? [])}`,
    );
  }

  const root = Object.values(res.data).find(
    (value): value is Record<string, unknown> =>
      value !== null && typeof value === 'object' && !Array.isArray(value),
  );
  const raw = root ?? res.data;
  const vmInfo =
    raw.vm_info !== null && typeof raw.vm_info === 'object' && !Array.isArray(raw.vm_info)
      ? (raw.vm_info as Record<string, unknown>)
      : null;

  return {
    hasChannel: Boolean(raw.has_channel),
    status: typeof raw.status === 'string' ? raw.status : undefined,
    isPaired: Boolean(raw.is_paired),
    channelFbid: typeof raw.channel_fbid === 'string' ? raw.channel_fbid : undefined,
    wasaPaired: typeof raw.wasa_paired === 'string' ? raw.wasa_paired : undefined,
    abraLinked: typeof raw.abra_linked === 'string' ? raw.abra_linked : undefined,
    vmType: typeof vmInfo?.vm_type === 'string' ? vmInfo.vm_type : undefined,
    vmState: typeof vmInfo?.vm_state === 'string' ? vmInfo.vm_state : undefined,
    raw,
  };
}
