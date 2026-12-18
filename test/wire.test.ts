import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { describe, it } from 'node:test';
import { proto } from 'baileys';
import {
  extractEmbeddedMedia,
  parseControlEventPayload,
  parseRichResponsePayload,
  sanitizeLogPayload,
} from '../src/wire.js';

describe('wire', () => {
  const sampleMediaKey = new Uint8Array(32).fill(0x42);
  const sampleMediaKeyB64 = Buffer.from(sampleMediaKey).toString('base64');
  const sampleSha = new Uint8Array(32).fill(0x11);
  const sampleShaB64 = Buffer.from(sampleSha).toString('base64');

  it('decodes richResponseMessage.unifiedResponse.data regardless of JSON key order and extracts media metadata', () => {
    const jarvisEnvelope = JSON.stringify({
      envelope_version: 1,
      file_metadata: {
        'sandbox://workspace/imagine_media/cat.webp': {
          filename: 'cat.webp',
          mime_type: 'image/jpeg',
          size_bytes: 348521,
          url: 'jarvis-media://523f86c5',
          encrypted_media: {
            direct_path: '/o1/v/t24/f2/m231/sample',
            media_key_b64: sampleMediaKeyB64,
            file_sha256_b64: sampleShaB64,
            file_enc_sha256_b64: sampleShaB64,
            media_type: 'image',
            mime_type: 'image/jpeg',
            file_length: 348521,
            media_key_timestamp_ms: 1797545144000,
            width: 1024,
            height: 768,
          },
        },
      },
      stream_event_row: {
        display_text: 'Aqui está a imagem.',
        session_id: '00000000-0000-0000-0000-000000000001',
        parent_agent_id: '00000000-0000-0000-0000-000000000002',
        message_id: 'assistant-msg-1',
        is_thread: true,
        transcript_surface: 'main_chat',
      },
    });

    const richJson = JSON.stringify({
      sections: [
        {
          view_model: {
            __typename: 'GenAISingleLayoutViewModel',
            primitive: {
              __typename: 'GenAIMarkdownTextUXPrimitive',
              text: 'Aqui está a imagem.',
            },
          },
        },
      ],
      passthrough_payload: {
        __typename: 'XMSGGenAIJarvisPayload',
        jarvis_envelope: jarvisEnvelope,
      },
      response_id: '00000000-0000-0000-0000-000000000003',
    });

    const protoBytes = proto.Message.encode({
      protocolMessage: {
        type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
        editedMessage: {
          richResponseMessage: {
            unifiedResponse: {
              data: Buffer.from(richJson, 'utf8'),
            },
          },
        },
      },
    }).finish();

    const parsed = parseRichResponsePayload(protoBytes);

    assert.ok(parsed);
    assert.equal(parsed.responseId, '00000000-0000-0000-0000-000000000003');
    assert.equal(parsed.text, 'Aqui está a imagem.');
    assert.equal(parsed.sessionId, '00000000-0000-0000-0000-000000000001');
    assert.equal(parsed.parentAgentId, '00000000-0000-0000-0000-000000000002');
    assert.equal(parsed.isThread, true);
    assert.equal(parsed.media.length, 1);
    assert.equal(parsed.media[0]?.directPath, '/o1/v/t24/f2/m231/sample');
    assert.deepEqual(parsed.media[0]?.mediaKey, sampleMediaKey);
    assert.deepEqual(parsed.media[0]?.fileSha256, sampleSha);
    assert.deepEqual(parsed.media[0]?.fileEncSha256, sampleSha);
    assert.equal(parsed.media[0]?.mediaType, 'image');
    assert.equal(parsed.media[0]?.width, 1024);
    assert.equal(parsed.media[0]?.height, 768);
    assert.equal(parsed.media[0]?.filename, 'cat.webp');
    assert.equal(parsed.media[0]?.url, undefined);
  });

  it('decodes gzip-compressed unifiedResponse.gzipData', () => {
    const richJson = JSON.stringify({
      response_id: 'resp-gzip-1',
      sections: [
        {
          view_model: {
            primitive: { text: 'Compressed reply' },
          },
        },
      ],
    });

    const protoBytes = proto.Message.encode({
      richResponseMessage: {
        unifiedResponse: {
          gzipData: zlib.gzipSync(Buffer.from(richJson, 'utf8')),
        },
      },
    }).finish();

    const parsed = parseRichResponsePayload(protoBytes);
    assert.ok(parsed);
    assert.equal(parsed.responseId, 'resp-gzip-1');
    assert.equal(parsed.text, 'Compressed reply');
  });

  it('decodes Hatch control events from protocolMessage.aiMetadataOperation.hatchMetadataSync', () => {
    const wrapEvent = (obj: Record<string, unknown>, requestId?: string): Uint8Array =>
      proto.Message.encode({
        protocolMessage: {
          type: proto.Message.ProtocolMessage.Type.AI_METADATA_OPERATION,
          aiMetadataOperation: {
            hatchMetadataSync: {
              data: Buffer.from(JSON.stringify(obj), 'utf8'),
              requestId,
            },
          },
        },
      }).finish();

    const statusEvt = parseControlEventPayload(
      wrapEvent({
        type: 'event',
        version: 1,
        payload: {
          event: 'agent.status',
          payload: {
            activity_code: 'working',
            activity_text: 'Criando imagem',
            agent_id: 'agent-1',
            session_id: 'session-1',
            message_id: 'msg-1',
            is_thread: true,
          },
          seq: 1205,
          ts_ms: 1797548538756,
        },
      }),
    );
    assert.ok(statusEvt);
    assert.equal(statusEvt.kind, 'agent.status');
    assert.equal(statusEvt.activityCode, 'working');
    assert.equal(statusEvt.sessionId, 'session-1');

    const identityEvt = parseControlEventPayload(
      wrapEvent({
        version: 1,
        type: 'event',
        payload: {
          event: 'identity.updated',
          payload: {
            avatar: {
              secure_image: {
                direct_path: '/o1/v/t24/f2/m234/avatar',
                media_key_b64: sampleMediaKeyB64,
                mime_type: 'image/webp',
                media_type: 'sticker',
                url: 'https://mmg.whatsapp.net/o1/v/t24/f2/m234/avatar',
              },
            },
          },
        },
      }),
    );
    assert.ok(identityEvt);
    assert.equal(identityEvt.kind, 'identity.updated');
    assert.equal(identityEvt.media.length, 1);
    assert.equal(identityEvt.media[0]?.mediaType, 'sticker');
    assert.equal(identityEvt.media[0]?.url, 'https://mmg.whatsapp.net/o1/v/t24/f2/m234/avatar');

    const bootstrapEvt = parseControlEventPayload(
      wrapEvent(
        {
          version: 1,
          type: 'res',
          status: 'ok',
          payload: {
            method: 'channel.bootstrap',
            body: { accepted: ['agent.status', 'identity.updated', 'hitl.snapshot'] },
          },
        },
        'req-123',
      ),
    );
    assert.ok(bootstrapEvt);
    assert.equal(bootstrapEvt.kind, 'channel.bootstrap');
    assert.equal(bootstrapEvt.requestId, 'req-123');
    assert.deepEqual(bootstrapEvt.accepted, ['agent.status', 'identity.updated', 'hitl.snapshot']);

    const hitlEvt = parseControlEventPayload(
      wrapEvent({
        version: 1,
        type: 'event',
        payload: {
          event: 'hitl.approval_record',
          payload: { approval_id: 'apr-1' },
          seq: 42,
        },
      }),
    );
    assert.ok(hitlEvt);
    assert.equal(hitlEvt.kind, 'event');
    assert.equal(hitlEvt.eventName, 'hitl.approval_record');
    assert.equal(hitlEvt.seq, 42);
  });

  it('preserves all Baileys MediaType values and rejects non-whatsapp.net URLs', () => {
    const media = extractEmbeddedMedia({
      direct_path: '/o1/v/t24/ptt',
      media_key_b64: sampleMediaKeyB64,
      media_type: 'ptt',
      mime_type: 'audio/ogg',
      url: 'https://evil.example.com/file',
    });

    assert.equal(media.length, 1);
    assert.equal(media[0]?.mediaType, 'ptt');
    assert.equal(media[0]?.url, undefined);
  });

  it('sanitizes secret keys even inside stringified JSON payloads', () => {
    const sanitized = sanitizeLogPayload({
      access_token: 'secret-token',
      nested: JSON.stringify({ media_key_b64: sampleMediaKeyB64, safe: 'ok' }),
    }) as Record<string, unknown>;

    assert.match(String(sanitized.access_token), /^<redacted:/);
    const nested = sanitized.nested as Record<string, unknown>;
    assert.match(String(nested.media_key_b64), /^<redacted:/);
    assert.equal(nested.safe, 'ok');
  });
});
