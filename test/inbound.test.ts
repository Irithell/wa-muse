import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { proto } from 'baileys';
import type { MuseMessage } from '../src/manager.js';
import { museMediaToMessage, type MuseMediaDescriptor } from '../src/wire.js';
import { botJid, setup } from './helpers.js';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

const SENT_AT = 1_800_000_000;

const rich = (text: string, responseId = 'r1'): proto.IMessage => ({
  richResponseMessage: {
    unifiedResponse: {
      data: Buffer.from(
        JSON.stringify({ response_id: responseId, sections: [{ view_model: { primitive: { text } } }] }),
      ),
    },
  },
});

function collect(muse: Awaited<ReturnType<typeof setup>>['muse']) {
  const upserts: Array<{ type: string; message: MuseMessage }> = [];
  const updates: MuseMessage[] = [];
  const reasons: string[] = [];
  muse.ev.on('messages.upsert', ({ messages, type }) => {
    upserts.push(...messages.map((message) => ({ type, message })));
  });
  muse.ev.on('messages.update', (messages) => updates.push(...messages));
  muse.on('debug', (event: { reason: string }) => reasons.push(event.reason));
  return { upserts, updates, reasons };
}

describe('P3.4 faithful inbound', () => {
  it('exposes the decrypted proto, the server timestamp and the key', async () => {
    const { muse, receive } = await setup();
    const { upserts } = collect(muse);
    const direct: Array<{ key: unknown; message: proto.IMessage; timestamp: number }> = [];
    muse.on('message', (msg) => direct.push(msg));
    await receive(rich('oi'), { stanzaId: 'A1', timestamp: SENT_AT });
    const { message, type } = upserts[0]!;
    assert.equal(type, 'notify');
    assert.equal(message.timestamp, SENT_AT);
    assert.ok(message.message.richResponseMessage?.unifiedResponse?.data?.length);
    assert.deepEqual(direct[0]!.key, { id: 'A1', remoteJid: botJid, fromMe: false });
    assert.equal(direct[0]!.timestamp, SENT_AT);
    assert.ok(direct[0]!.message.richResponseMessage);
    muse.destroy();
  });

  it('keeps one key.id for every chunk of a streamed message', async () => {
    const { muse, receive } = await setup();
    const { upserts, updates } = collect(muse);
    await receive(rich('a'), { stanzaId: 'S1', editMode: 'first' });
    await receive(rich('ab'), { stanzaId: 'S2', editMode: 'inner', editTargetId: 'S1' });
    await receive(rich('abc'), { stanzaId: 'S3', editMode: 'last', editTargetId: 'S1' });
    assert.deepEqual([...updates, upserts[0]!.message].map((m) => m.key.id), ['S1', 'S1', 'S1']);
    muse.destroy();
  });

  it('unwraps edits, so message holds the displayed content', async () => {
    const { muse, receive } = await setup();
    const { upserts } = collect(muse);
    const edit = (editedMessage: proto.IMessage): proto.IMessage => ({
      protocolMessage: { type: 14, key: { id: 'S1' }, editedMessage },
    });
    await receive(edit(rich('rica')), { stanzaId: 'S2', editMode: 'last', editTargetId: 'S1' });
    await receive(edit({ conversation: 'pura' }), { stanzaId: 'S4', editMode: 'last', editTargetId: 'S3' });
    assert.ok(upserts[0]!.message.message.richResponseMessage);
    assert.deepEqual([upserts[1]?.message.text, upserts[1]?.message.message.conversation], ['pura', 'pura']);
    muse.destroy();
  });

  it('delivers queued messages as append', async () => {
    const { muse, receive } = await setup();
    const { upserts } = collect(muse);
    await receive(rich('velha'), { stanzaId: 'Q1', timestamp: SENT_AT - 3600, offline: true });
    assert.deepEqual([upserts[0]!.type, upserts[0]!.message.timestamp], ['append', SENT_AT - 3600]);
    muse.destroy();
  });

  it('delivers plain text and media messages instead of dropping them', async () => {
    const { muse, receive } = await setup();
    const { upserts, reasons } = collect(muse);
    await receive({ conversation: 'texto puro' }, { stanzaId: 'P1' });
    await receive({ extendedTextMessage: { text: 'estendido' } }, { stanzaId: 'P2' });
    await receive(
      {
        imageMessage: {
          caption: 'foto',
          mimetype: 'image/png',
          directPath: '/v/a',
          mediaKey: new Uint8Array(32).fill(1),
          fileSha256: new Uint8Array(32).fill(2),
          fileLength: 10,
          width: 4,
          height: 5,
        },
      },
      { stanzaId: 'P3' },
    );
    assert.deepEqual(upserts.map((u) => u.message.text), ['texto puro', 'estendido', 'foto']);
    const media = upserts[2]!.message.media[0]!;
    assert.deepEqual(
      [media.mediaType, media.mimeType, media.directPath, media.fileLength, media.width],
      ['image', 'image/png', '/v/a', 10, 4],
    );
    await receive({ protocolMessage: {} }, { stanzaId: 'P4' });
    assert.deepEqual(reasons, ['no_payload']);
    muse.destroy();
  });

  it('emits reactions with the key of the message we sent', async () => {
    const { muse, receive } = await setup();
    const reactions: unknown[] = [];
    muse.ev.on('messages.reaction', (events) => reactions.push(...events));
    // As captured live: from the point of view of Muse, the reacted message is not "fromMe".
    await receive(
      { reactionMessage: { key: { remoteJid: '1@lid', fromMe: false, id: 'PROMPT' }, text: '📍' } },
      { stanzaId: 'R1' },
    );
    assert.deepEqual(reactions, [
      {
        key: { id: 'PROMPT', remoteJid: botJid, fromMe: true },
        reaction: { key: { id: 'R1', remoteJid: botJid, fromMe: false }, text: '📍' },
      },
    ]);
    muse.destroy();
  });

  it('ask() ignores replies older than its own send, even when they arrive before the ack', async () => {
    const { muse, receive, nextSend } = await setup({}, SENT_AT);
    const asking = muse.ask('nova', { timeoutMs: 1_000 });
    await nextSend();
    await receive(rich('velha antes'), { stanzaId: 'O1', timestamp: SENT_AT - 60, offline: true });
    await new Promise((resolve) => setTimeout(resolve, 40));
    await receive(rich('velha depois'), { stanzaId: 'O2', timestamp: SENT_AT - 50, offline: true });
    await receive(rich('nova resposta'), { stanzaId: 'N1', timestamp: SENT_AT + 1 });
    assert.equal((await asking).text, 'nova resposta');
    muse.destroy();
  });

  it('ask() accepts a reply that was queued while reconnecting', async () => {
    const { muse, receive, nextSend } = await setup({}, SENT_AT);
    const asking = muse.ask('nova', { timeoutMs: 1_000 });
    await nextSend();
    await receive(rich('chegou offline'), { stanzaId: 'N1', timestamp: SENT_AT, offline: true });
    assert.equal((await asking).text, 'chegou offline');
    muse.destroy();
  });

  it('askStream() skips old chunks and old finals', async () => {
    const { muse, receive, nextSend } = await setup({}, SENT_AT);
    const texts: string[] = [];
    const reading = (async () => {
      for await (const msg of muse.askStream('nova', { timeoutMs: 1_000 })) texts.push(msg.text);
    })();
    await nextSend();
    await receive(rich('velha'), { stanzaId: 'O1', editMode: 'first', timestamp: SENT_AT - 60, offline: true });
    await receive(rich('velha final'), { stanzaId: 'O2', timestamp: SENT_AT - 59, offline: true });
    await receive(rich('no'), { stanzaId: 'N1', editMode: 'first', timestamp: SENT_AT });
    await receive(rich('nova'), { stanzaId: 'N2', editMode: 'last', editTargetId: 'N1', timestamp: SENT_AT + 1 });
    await reading;
    assert.deepEqual(texts, ['no', 'nova']);
    muse.destroy();
  });

  it('museMediaToMessage() gives downloadMediaMessage() what it needs', () => {
    const base = {
      id: 'x', kind: 'generated', origin: 'file_metadata', directPath: '/v/a',
      mediaKey: new Uint8Array(32).fill(1), mimeType: 'image/png', fileLength: 9,
    } as const;
    const image = museMediaToMessage({ ...base, mediaType: 'image' } as MuseMediaDescriptor);
    assert.deepEqual(
      [image.imageMessage?.directPath, image.imageMessage?.mimetype, image.imageMessage?.mediaKey?.length],
      ['/v/a', 'image/png', 32],
    );
    assert.equal(museMediaToMessage({ ...base, mediaType: 'ptt' } as MuseMediaDescriptor).audioMessage?.ptt, true);
    assert.throws(() => museMediaToMessage({ ...base, mediaType: 'history' } as unknown as MuseMediaDescriptor), /history/);
  });
});

/** A rich reply carrying the turn id, as Muse sends it. */
const turnReply = (text: string, messageId: string, eventName = 'message.assistant'): proto.IMessage => ({
  richResponseMessage: {
    unifiedResponse: {
      data: Buffer.from(
        JSON.stringify({
          response_id: 'r',
          sections: [{ view_model: { primitive: { text } } }],
          passthrough_payload: {
            jarvis_envelope: { stream_event_row: { message_id: messageId, event_name: eventName } },
          },
        }),
      ),
    },
  },
});

const control = (obj: unknown, requestId?: string): proto.IMessage => ({
  protocolMessage: {
    type: 35,
    aiMetadataOperation: { hatchMetadataSync: { data: Buffer.from(JSON.stringify(obj)), requestId } },
  },
});

const working = (turn: string): proto.IMessage =>
  control({
    type: 'event',
    payload: { event: 'agent.status', payload: { message_id: turn, activity_code: 'working' } },
  });

describe('P3.5 turns and quotes', () => {
  it('the fixtures parse as Muse status and replies', async () => {
    const { muse, receive } = await setup();
    const ids: unknown[] = [];
    muse.on('status', (event: { messageId?: string }) => ids.push(event.messageId));
    muse.on('message', (msg: { messageId?: string }) => ids.push(msg.messageId));
    await receive(working(A), { stanzaId: 'W' });
    await receive(turnReply('x', `assistant-msg-${A}`), { stanzaId: 'R' });
    assert.deepEqual(ids, [A, `assistant-msg-${A}`]);
    muse.destroy();
  });

  it('a late reply of a timed-out ask() does not resolve the next one', async () => {
    const { muse, receive, nextSend } = await setup({}, SENT_AT);
    const first = muse.ask('A', { timeoutMs: 60 });
    await nextSend(1);
    await receive(working(A), { stanzaId: 'A0', timestamp: SENT_AT });
    await assert.rejects(first, { name: 'TimeoutError' });
    const second = muse.ask('B', { timeoutMs: 1_000 });
    await nextSend(2);
    await receive(turnReply('resposta A', `assistant-msg-${A}`), { stanzaId: 'A1', timestamp: SENT_AT + 1 });
    await receive(working(B), { stanzaId: 'B0', timestamp: SENT_AT + 1 });
    await receive(turnReply('resposta B', `assistant-msg-${B}`), { stanzaId: 'B1', timestamp: SENT_AT + 2 });
    assert.equal((await second).text, 'resposta B');
    muse.destroy();
  });

  it('a turn that started before the send is old even if its first sign arrives after it', async () => {
    const { muse, receive, nextSend } = await setup({}, SENT_AT);
    const asking = muse.ask('B', { timeoutMs: 1_000 });
    await nextSend(1);
    await receive(working(A), { stanzaId: 'A0', timestamp: SENT_AT - 5, offline: true });
    await receive(turnReply('resposta A', `assistant-msg-${A}`), { stanzaId: 'A1', timestamp: SENT_AT + 1 });
    await receive(turnReply('resposta B', `assistant-msg-${B}`), { stanzaId: 'B1', timestamp: SENT_AT + 2 });
    assert.equal((await asking).text, 'resposta B');
    muse.destroy();
  });

  it('askStream() skips late chunks of an earlier turn', async () => {
    const { muse, receive, nextSend } = await setup({}, SENT_AT);
    await receive(turnReply('a', `assistant-msg-${A}`), { stanzaId: 'A1', editMode: 'first', timestamp: SENT_AT - 1 });
    const texts: string[] = [];
    const reading = (async () => {
      for await (const msg of muse.askStream('B', { timeoutMs: 1_000 })) texts.push(msg.text);
    })();
    await nextSend(1);
    const late = { editTargetId: 'A1', timestamp: SENT_AT + 1 };
    await receive(turnReply('ab', `assistant-msg-${A}`), { ...late, stanzaId: 'A2', editMode: 'inner' });
    await receive(turnReply('abc', `assistant-msg-${A}`), { ...late, stanzaId: 'A3', editMode: 'last' });
    await receive(turnReply('nova', `assistant-msg-${B}`), { stanzaId: 'B1', timestamp: SENT_AT + 2 });
    await reading;
    assert.deepEqual(texts, ['nova']);
    muse.destroy();
  });

  it('one prompt can use two turn ids: a product card, then the text', async () => {
    const { muse, receive, nextSend } = await setup({}, SENT_AT);
    const asking = muse.ask('compras', { timeoutMs: 1_000 });
    await nextSend(1);
    await receive(working(B), { stanzaId: 'S', timestamp: SENT_AT });
    await receive(turnReply('cartão', A, 'delta.presentation'), { stanzaId: 'C', timestamp: SENT_AT + 1 });
    await receive(turnReply('texto', `assistant-msg-${B}`), { stanzaId: 'T', timestamp: SENT_AT + 2 });
    assert.equal((await asking).text, 'texto');
    muse.destroy();
  });

  it('quotes rich, plain text and media replies of Muse', async () => {
    const { muse, receive, lastSent } = await setup();
    const replies: MuseMessage[] = [];
    muse.ev.on('messages.upsert', ({ messages }) => replies.push(...messages));
    await receive(rich('rica'), { stanzaId: 'Q1' });
    await receive({ conversation: 'pura' }, { stanzaId: 'Q2' });
    await receive({ imageMessage: { caption: 'foto' } }, { stanzaId: 'Q3' });
    const kinds = ['richResponseMessage', 'conversation', 'imageMessage'] as const;
    for (const [i, kind] of kinds.entries()) {
      await muse.sendMessage({ text: 'e isso?' }, { quoted: replies[i]! });
      const context = lastSent().inner.extendedTextMessage?.contextInfo;
      assert.deepEqual([context?.stanzaId, context?.participant], [`Q${i + 1}`, botJid]);
      assert.ok(context?.quotedMessage?.[kind], kind);
    }
    muse.destroy();
  });

  it('fetchIdentity() ignores an identity queued before the request', async () => {
    const { muse, receive, nextSend, lastSent } = await setup({}, SENT_AT);
    const fetching = muse.fetchIdentity({ timeoutMs: 1_000 });
    const identity = (name: string): proto.IMessage =>
      control({ type: 'event', payload: { event: 'identity.updated', payload: { name } } });
    await nextSend(1);
    await receive(identity('Velha'), { stanzaId: 'I1', timestamp: SENT_AT - 60, offline: true });
    await receive(identity('Nova'), { stanzaId: 'I2', timestamp: SENT_AT });
    const { requestId } = lastSent().inner.protocolMessage!.aiMetadataOperation!.hatchMetadataSync!;
    await receive(
      control({ type: 'res', payload: { method: 'channel.bootstrap', status: 'ok', body: {} } }, requestId!),
      { stanzaId: 'I3', timestamp: SENT_AT },
    );
    assert.equal((await fetching).name, 'Nova');
    muse.destroy();
  });
});
