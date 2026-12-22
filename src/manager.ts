import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { Readable } from 'node:stream';
import { encodeWAMessage, proto, type WASocket } from 'baileys';
import { createBaileysMuseHost, type SyncActionDataDecoderLike } from './baileys-host.js';
import {
  decryptMsmsgPayload,
  encryptWasaMessage,
  selectActiveRootSecret,
} from './crypto.js';
import {
  fetchAiControls,
  fetchAiSubscriptionState,
  fetchContactsMuseStatus,
  fetchGenAiPresets,
  fetchHatchLinkedStatus,
  fetchMetaAiCommands,
  fetchMetaAiVoiceOptions,
  fetchWamoSubscriptionInfo,
  fetchWassBotProfile,
  fetchWassProfiles,
  type AiControlsState,
  type AiSubscriptionState,
  type ContactMuseStatus,
  type ContactMuseStatusInput,
  type HatchLinkedStatus,
  type MetaAiCommand,
  type MetaAiVoiceOption,
  type MuseGraphqlDocIds,
  type WamoSubscriptionInfo,
  type WassBotProfile,
  type WassProductType,
  type WwwGraphqlOptions,
} from './graphql.js';
import type {
  IncomingMsmsgStanza,
  MuseBinaryNode,
  MuseHost,
  StanzaAckEvent,
} from './host.js';
import {
  downloadMuseMedia,
  downloadMuseMediaStream,
  downloadMuseMediaToFile,
  type DownloadMuseMediaFileResult,
  type DownloadMuseMediaOptions,
  type DownloadMuseMediaStreamOptions,
} from './media.js';
import {
  buildOutboundMessage,
  getOutboundStanzaKind,
  type MuseMessageContent,
} from './outbound.js';
import {
  createMemoryMuseKeyStore,
  type MuseKeyStore,
  type WasaRootSecretEntry,
  type WasaRootSecretRecord,
} from './store.js';
import {
  encodeHatchMetadataRequest,
  parseControlEventMessage,
  parsePlainMessage,
  parseRichResponseMessage,
  sanitizeLogPayload,
  type MuseActivityUpdatedEvent,
  type MuseAgentStatusEvent,
  type MuseBootstrapEvent,
  type MuseBrowserTaskEvent,
  type MuseGenericControlEvent,
  type MuseHitlApprovalEvent,
  type MuseHitlDecision,
  type MuseIdeasSnapshotEvent,
  type MuseIdentityEvent,
  type MuseMediaDescriptor,
  type MuseNotificationEvent,
  type MuseRichResponse,
} from './wire.js';

export type MuseDropReason =
  | 'no_root_secret'
  | 'no_self_jid'
  | 'decrypt_failed'
  | 'no_payload'
  | 'unknown_control_event'
  | 'parse_failed'
  | 'syncd_outside_resync_window'
  | 'inactive_root_secret_fallback';

export interface MuseDebugEvent {
  reason: MuseDropReason;
  stanzaId?: string;
  from?: string;
  detail?: unknown;
}

export type MuseEditMode = 'first' | 'inner' | 'last' | 'full';

export interface MuseMessageKey {
  id: string;
  remoteJid: string;
  fromMe: boolean;
}

export interface MuseMessage {
  /** `key.id` is the same for every chunk of a streamed message. */
  key: MuseMessageKey;
  /** The decrypted content. Streaming edits are already unwrapped. */
  message: proto.IMessage;
  /** Server time, in seconds. */
  timestamp: number;
  text: string;
  sections: string[];
  media: MuseMediaDescriptor[];
  sessionId?: string;
  status: 'streaming' | 'final';
}

export type { MuseMediaInput, MuseMessageContent } from './outbound.js';

export interface MuseReaction {
  key: MuseMessageKey;
  reaction: { key: MuseMessageKey; text: string };
}

export interface MuseEvEvents {
  /** `append` marks messages queued while this device was offline, as in Baileys. */
  'messages.upsert': [payload: { messages: MuseMessage[]; type: 'notify' | 'append' }];
  'messages.update': [updates: MuseMessage[]];
  /** `key` is the reacted message; `reaction.key` is the reaction itself. An empty `text` removes it. */
  'messages.reaction': [reactions: MuseReaction[]];
  'agent.status': [event: MuseAgentStatusEvent];
  'agent.identity': [event: MuseIdentityEvent];
  'connection.update': [update: { connected: boolean }];
}

export interface MuseEventEmitter {
  on<K extends keyof MuseEvEvents>(event: K, listener: (...args: MuseEvEvents[K]) => void): this;
  once<K extends keyof MuseEvEvents>(event: K, listener: (...args: MuseEvEvents[K]) => void): this;
  off<K extends keyof MuseEvEvents>(event: K, listener: (...args: MuseEvEvents[K]) => void): this;
  listenerCount(event: keyof MuseEvEvents): number;
}

class TypedMuseEv extends EventEmitter implements MuseEventEmitter {
  override on<K extends keyof MuseEvEvents>(
    event: K,
    listener: (...args: MuseEvEvents[K]) => void,
  ): this {
    return super.on(event, listener as (...args: unknown[]) => void);
  }

  override once<K extends keyof MuseEvEvents>(
    event: K,
    listener: (...args: MuseEvEvents[K]) => void,
  ): this {
    return super.once(event, listener as (...args: unknown[]) => void);
  }

  override off<K extends keyof MuseEvEvents>(
    event: K,
    listener: (...args: MuseEvEvents[K]) => void,
  ): this {
    return super.off(event, listener as (...args: unknown[]) => void);
  }

  emitTyped<K extends keyof MuseEvEvents>(event: K, ...args: MuseEvEvents[K]): boolean {
    return super.emit(event, ...args);
  }
}

export interface MuseIncomingMessage extends MuseRichResponse {
  stanzaId: string;
  botJid: string;
  /** `key.id` is the same for every chunk of a streamed message; `stanzaId` is not. */
  key: MuseMessageKey;
  /** The decrypted content. Streaming edits are already unwrapped. */
  message: proto.IMessage;
  /** Server time, in seconds. */
  timestamp: number;
  /** True when the message was queued while this device was offline. */
  offline: boolean;
  editMode: MuseEditMode;
  editTargetId: string;
  isFinal: boolean;
}

export interface MuseSentMessage {
  stanzaId: string;
  botJid: string;
  ack: Record<string, string>;
  /** Key of the sent message: pass it as `albumParentKey`, or the whole result as `quoted`. */
  key: MuseMessageKey;
  message: proto.IMessage;
}

export interface MuseSendTextOptions {
  botJid?: string;
  timezone?: string;
  ackTimeoutMs?: number;
  mediaUploadTimeoutMs?: number;
  maxMediaBytes?: number;
  capabilities?: proto.BotCapabilityMetadata.BotCapabilityType[];
  syncOwnDevice?: boolean;
  /** Message of this chat to reply to: a `sendMessage()` result or a message received from Muse. */
  quoted?: Pick<MuseSentMessage, 'key' | 'message'>;
}

export type MuseRelayOptions = Omit<
  MuseSendTextOptions,
  'quoted' | 'maxMediaBytes' | 'mediaUploadTimeoutMs'
>;

export interface MuseAskOptions extends MuseSendTextOptions {
  timeoutMs?: number;
}

export interface MuseRootSecretOptions {
  botJid?: string;
  resyncIfMissing?: boolean;
  timeoutMs?: number;
}

export interface MuseRpcOptions {
  botJid?: string;
  timeoutMs?: number;
  ackTimeoutMs?: number;
  acceptsGzip?: boolean;
}

export interface MuseRpcResult {
  method: string;
  status: string;
  body?: Record<string, unknown>;
  errorCode?: string;
  errorMessage?: string;
  requestId: string;
  /** Server time the request was sent at, in seconds. */
  sentAt?: number;
}

export interface MuseDecideApprovalParams {
  approvalId: string;
  decision: MuseHitlDecision;
  alwaysScope?: string;
  credentialId?: string;
}

export interface MuseSelectPaymentParams {
  approvalId: string;
  paymentId: string;
}

export interface MuseManagerOptions {
  store?: MuseKeyStore;
  botJid?: string;
  timezone?: string;
  docIds?: Partial<MuseGraphqlDocIds>;
  fetch?: typeof globalThis.fetch;
  /** Optional `SyncActionData` decoder reference when the socket uses a separate protobuf module instance. */
  syncActionData?: SyncActionDataDecoderLike;
}

export interface MuseManagerEvents {
  ready: [record: WasaRootSecretRecord];
  identity: [event: MuseIdentityEvent];
  status: [event: MuseAgentStatusEvent];
  bootstrap: [event: MuseBootstrapEvent];
  hitl: [event: MuseHitlApprovalEvent];
  notification: [event: MuseNotificationEvent];
  activity: [event: MuseActivityUpdatedEvent];
  browserTask: [event: MuseBrowserTaskEvent];
  ideas: [event: MuseIdeasSnapshotEvent];
  event: [event: MuseGenericControlEvent];
  stream: [message: MuseIncomingMessage];
  message: [message: MuseIncomingMessage];
  receipt: [receipt: StanzaAckEvent];
  debug: [info: MuseDebugEvent];
  error: [error: Error];
}

const DEFAULT_ROOT_SECRET_KEY = 'default';
const DEFAULT_CAPABILITIES: proto.BotCapabilityMetadata.BotCapabilityType[] = [
  proto.BotCapabilityMetadata.BotCapabilityType.PROGRESS_INDICATOR,
  proto.BotCapabilityMetadata.BotCapabilityType.RICH_RESPONSE_UNIFIED_RESPONSE,
  proto.BotCapabilityMetadata.BotCapabilityType.HATCH_NOTIFICATION_METADATA_EVENT_ENABLED,
  proto.BotCapabilityMetadata.BotCapabilityType.HATCH_CONNECTOR_ACTION_CARD_ENABLED,
  proto.BotCapabilityMetadata.BotCapabilityType.HATCH_SECURE_CREDENTIAL_CARD_ENABLED,
  proto.BotCapabilityMetadata.BotCapabilityType.HATCH_BROWSER_TASK_CARD_ENABLED,
  proto.BotCapabilityMetadata.BotCapabilityType.HATCH_ARTIFACT_CARD_ENABLED,
  proto.BotCapabilityMetadata.BotCapabilityType.AI_MUSE_JARVIS_SCHEMA_ENABLED,
  proto.BotCapabilityMetadata.BotCapabilityType.AI_MUSE_JARVIS_EXTENDED_CARDS_ENABLED,
];

function normalizeEditMode(raw: string): MuseEditMode {
  if (raw === 'first' || raw === 'inner' || raw === 'last' || raw === 'full') {
    return raw;
  }
  return 'full';
}

function toMuseMessage(incoming: MuseIncomingMessage): MuseMessage {
  return {
    key: incoming.key,
    message: incoming.message,
    timestamp: incoming.timestamp,
    text: incoming.text,
    sections: incoming.sections,
    media: incoming.media,
    sessionId: incoming.sessionId,
    status: incoming.isFinal ? 'final' : 'streaming',
  };
}

/** When a stanza was sent and which turn it belongs to, as far as the host and Muse tell. */
interface Arrival {
  /** Server time, in seconds. */
  timestamp?: number;
  offline?: boolean;
  turnId?: string;
}

type ReplyListener = (msg: MuseIncomingMessage, arrival: Arrival) => void;

/** First server time each turn was seen at, oldest first. */
type TurnStarts = Map<string, number | undefined>;

const MAX_TRACKED_TURNS = 500;

/** Server time of an ack, in seconds. */
function serverTime(ack: Record<string, string>): number | undefined {
  return Number(ack.t) || undefined;
}

/** Status events carry the bare turn id; replies prefix it with `assistant-msg-`. */
function toTurnId(messageId: string | undefined): string | undefined {
  return messageId?.replace(/^assistant-msg-/, '') || undefined;
}

/**
 * Holds arrivals until the server says when our request was sent, then passes on only the ones that are not older.
 * An arrival is older if its turn was already known when the gate was created, or started before the request.
 * It does not tie the request to one turn, because Muse may answer a single prompt in several.
 */
function createReplyGate<T>(
  turnStarts: TurnStarts,
  deliver: (item: T) => void,
): {
  onReply: (item: T, arrival: Arrival) => void;
  /** `sentAt` is the server time of the request, in seconds. */
  open: (sentAt: number | undefined) => void;
} {
  const earlierTurns = new Set(turnStarts.keys());
  let held: Array<[T, Arrival]> | null = [];
  let requestTime: number | undefined;
  const isStale = ({ timestamp, offline, turnId }: Arrival): boolean => {
    if (turnId && earlierTurns.has(turnId)) {
      return true;
    }
    const startedAt = (turnId && turnStarts.get(turnId)) || timestamp;
    return startedAt === undefined || requestTime === undefined
      ? Boolean(offline)
      : startedAt < requestTime;
  };
  const onReply = (item: T, arrival: Arrival): void => {
    if (held) {
      held.push([item, arrival]);
    } else if (!isStale(arrival)) {
      deliver(item);
    }
  };
  return {
    onReply,
    open: (sentAt) => {
      requestTime = sentAt;
      const pending = held ?? [];
      held = null;
      for (const args of pending) {
        onReply(...args);
      }
    },
  };
}

function isMuseHost(value: WASocket | MuseHost): value is MuseHost {
  return (
    typeof (value as MuseHost).onMsmsg === 'function' &&
    typeof (value as MuseHost).ensureBotSession === 'function'
  );
}

/** Settles like `promise`, but rejects with the abort reason as soon as `signal` aborts. */
function rejectOnAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

type OutboundMessageBuilder = (
  target: { botJid: string; selfJid: string },
  signal: AbortSignal,
) => Promise<proto.IMessage>;

function toAskContent(prompt: string | MuseMessageContent): MuseMessageContent {
  const content = typeof prompt === 'string' ? { text: prompt } : prompt;
  if ('album' in content || ('albumParentKey' in content && content.albumParentKey)) {
    throw new Error('ask() cannot send an album: Muse answers it in more than one turn. Use sendMessage()');
  }
  return content;
}

export class MuseManager extends EventEmitter {
  private readonly host: MuseHost;
  private readonly store: MuseKeyStore;
  private readonly defaultBotJid?: string;
  private readonly defaultTimezone: string;
  private readonly defaultGraphqlOptions: WwwGraphqlOptions;
  private readonly disposers: Array<() => void> = [];
  private readonly pendingWaiters = new Set<(err: Error) => void>();
  private readonly rootWaiters = new Set<(err: Error) => void>();
  private readonly messageWaiters = new Set<ReplyListener>();
  private readonly streamWaiters = new Set<ReplyListener>();
  private readonly identityWaiters = new Set<
    (evt: MuseIdentityEvent, botJid: string, arrival: Arrival) => void
  >();
  private readonly turnStarts: TurnStarts = new Map();
  private readonly rpcWaiters = new Map<string, (res: MuseRpcResult) => void>();
  private readonly askQueues = new Map<string, Promise<void>>();
  private readonly typedEv = new TypedMuseEv();
  /** Last committed (or first loaded) record per bot; a store read never overwrites a committed record. */
  private readonly rootSecretsByBot = new Map<string, WasaRootSecretRecord>();
  /** Bot used when a caller names none: the bot of the most recent SyncD commit. */
  private currentBotJid: string | null = null;
  /** SyncD records are committed one at a time, in delivery order. */
  private rootCommitChain: Promise<void> = Promise.resolve();
  private readonly activeSends = new Set<AbortController>();
  private destroyed = false;

  /** Typed event emitter (`messages.upsert`, `messages.update`, `messages.reaction`, `agent.status`, `agent.identity`, `connection.update`). */
  public readonly ev: MuseEventEmitter;

  constructor(host: MuseHost, options: MuseManagerOptions = {}) {
    super();
    this.host = host;
    this.ev = this.typedEv;
    this.store = options.store ?? createMemoryMuseKeyStore();
    this.defaultBotJid = options.botJid;
    this.defaultTimezone =
      options.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC';
    this.defaultGraphqlOptions = {
      docIds: options.docIds,
      fetch: options.fetch,
    };

    this.disposers.push(
      this.host.onSyncDRootSecret(
        (record) => this.handleRootSecret(record),
        (ignored) => {
          this.emitDebug('syncd_outside_resync_window', { from: ignored.botJid }, () => ({
            botJid: ignored.botJid,
            entries: ignored.entries.length,
          }));
        },
      ),
      this.host.onMsmsg((stanza) => this.handleIncomingMsmsg(stanza)),
      this.host.onReceipt((receipt) => {
        this.emit('receipt', receipt);
      }),
      this.host.onConnectionChange((connected) => {
        this.typedEv.emitTyped('connection.update', { connected });
        if (!connected) {
          this.rejectPendingWaiters(new Error('Socket disconnected'));
        }
      }),
    );
  }

  override on<K extends keyof MuseManagerEvents>(
    event: K,
    listener: (...args: MuseManagerEvents[K]) => void,
  ): this {
    return super.on(event, listener as (...args: unknown[]) => void);
  }

  override once<K extends keyof MuseManagerEvents>(
    event: K,
    listener: (...args: MuseManagerEvents[K]) => void,
  ): this {
    return super.once(event, listener as (...args: unknown[]) => void);
  }

  override off<K extends keyof MuseManagerEvents>(
    event: K,
    listener: (...args: MuseManagerEvents[K]) => void,
  ): this {
    return super.off(event, listener as (...args: unknown[]) => void);
  }

  private assertNotDestroyed(): void {
    if (this.destroyed) {
      throw new Error('MuseManager has been destroyed');
    }
  }

  private rejectPendingWaiters(err: Error): void {
    for (const reject of this.pendingWaiters) {
      reject(err);
    }
    this.pendingWaiters.clear();
  }

  private getAccountNamespace(): string {
    return this.host.ownLid() ?? this.host.ownPn() ?? DEFAULT_ROOT_SECRET_KEY;
  }

  private handleRootSecret(record: WasaRootSecretRecord): Promise<void> {
    // Without the chain a slower store write for an older record would finish last and win (thread #2).
    const commit = this.rootCommitChain.then(() => this.commitRootSecret(record));
    this.rootCommitChain = commit.catch(() => {});
    return commit;
  }

  private async commitRootSecret(record: WasaRootSecretRecord): Promise<void> {
    if (this.destroyed || !selectActiveRootSecret(record)) {
      return;
    }
    const ns = this.getAccountNamespace();
    const updates: Record<string, WasaRootSecretRecord> =
      ns === DEFAULT_ROOT_SECRET_KEY
        ? {
            [DEFAULT_ROOT_SECRET_KEY]: record,
            [record.botJid]: record,
          }
        : {
            [ns]: record,
            [`${ns}:${record.botJid}`]: record,
          };

    try {
      await this.store.set({
        'wasa-root-secret': updates,
      });
    } catch (err) {
      const writeErr = err instanceof Error ? err : new Error(String(err));
      for (const fail of [...this.rootWaiters]) {
        fail(writeErr);
      }
      this.emit('error', writeErr);
      return;
    }
    this.rootSecretsByBot.set(record.botJid, record);
    this.currentBotJid = record.botJid;
    this.emit('ready', record);
  }

  /** Outbound keys follow the app (APK GZG.A00): the ACTIVE entry with the highest epoch, never an INACTIVE one. */
  private selectOutboundRootSecret(record: WasaRootSecretRecord): WasaRootSecretEntry {
    const active = selectActiveRootSecret(record, { strict: true });
    if (!active) {
      throw new Error(`WASA root_secret record for ${record.botJid} has no ACTIVE 32-byte entry`);
    }
    return active;
  }

  private cachedRootSecretFor(botJid?: string): WasaRootSecretRecord | null {
    const key = botJid ?? this.currentBotJid;
    const cached = key ? this.rootSecretsByBot.get(key) : undefined;
    return cached && selectActiveRootSecret(cached) ? cached : null;
  }

  private async resolveRootSecretRecord(botJid?: string): Promise<WasaRootSecretRecord | null> {
    const cached = this.cachedRootSecretFor(botJid);
    if (cached) {
      return cached;
    }

    const ns = this.getAccountNamespace();
    const keys: string[] = [];
    if (ns !== DEFAULT_ROOT_SECRET_KEY) {
      if (botJid) {
        keys.push(`${ns}:${botJid}`);
      }
      keys.push(ns);
    }
    if (botJid) {
      keys.push(botJid);
    }
    keys.push(DEFAULT_ROOT_SECRET_KEY);

    const stored = await this.store.get('wasa-root-secret', keys);
    let found: WasaRootSecretRecord | null = null;
    for (const key of keys) {
      const candidate = stored[key];
      if (
        candidate &&
        selectActiveRootSecret(candidate) &&
        (!botJid || candidate.botJid === botJid)
      ) {
        found = candidate;
        break;
      }
    }

    // A SyncD commit that landed while the store was being read is newer than what the read returned.
    const committed = this.cachedRootSecretFor(botJid);
    if (committed) {
      return committed;
    }
    if (found) {
      this.rootSecretsByBot.set(found.botJid, found);
      this.currentBotJid ??= found.botJid;
    }
    return found;
  }

  private emitDebug(
    reason: MuseDropReason,
    meta: { stanzaId?: string; from?: string },
    getDetail?: () => unknown,
  ): void {
    if (this.listenerCount('debug') === 0) {
      return;
    }
    const detail = getDetail ? sanitizeLogPayload(getDetail()) : undefined;
    this.emit('debug', {
      reason,
      stanzaId: meta.stanzaId,
      from: meta.from,
      detail,
    });
  }

  private trackTurn(messageId: string | undefined, timestamp: number | undefined): string | undefined {
    const turnId = toTurnId(messageId);
    if (turnId && !this.turnStarts.has(turnId)) {
      this.turnStarts.set(turnId, timestamp);
      if (this.turnStarts.size > MAX_TRACKED_TURNS) {
        this.turnStarts.delete(this.turnStarts.keys().next().value!);
      }
    }
    return turnId;
  }

  private async handleIncomingMsmsg(stanza: IncomingMsmsgStanza): Promise<void> {
    try {
      const meta = { stanzaId: stanza.stanzaId, from: stanza.from };
      const record = await this.resolveRootSecretRecord(stanza.from);
      if (!record) {
        this.emitDebug('no_root_secret', meta);
        return;
      }
      const matchedById = stanza.targetSecretId
        ? record.entries.find(
            (entry) => entry.id === stanza.targetSecretId && entry.secret.length === 32,
          )
        : undefined;
      const active = matchedById ?? selectActiveRootSecret(record);
      if (!active) {
        this.emitDebug('no_root_secret', meta, () => ({ entries: record.entries.length }));
        return;
      }
      if (!matchedById && active.status !== 1) {
        this.emitDebug('inactive_root_secret_fallback', meta, () => ({
          entryId: active.id,
          status: active.status,
        }));
      }

      const selfJids = [this.host.ownLid(), this.host.ownPn()].filter(
        (jid): jid is string => Boolean(jid),
      );
      if (selfJids.length === 0) {
        this.emitDebug('no_self_jid', meta);
        return;
      }

      const decrypted = decryptMsmsgPayload({
        rootSecret: active.secret,
        stanzaId: stanza.stanzaId,
        editTargetId: stanza.editTargetId || undefined,
        botJid: record.botJid,
        selfJids,
        encBytes: stanza.encBytes,
      });
      if (!decrypted) {
        this.emitDebug('decrypt_failed', meta, () => ({
          editMode: stanza.editMode,
          editTargetId: stanza.editTargetId,
          encLength: stanza.encBytes.length,
        }));
        return;
      }

      let decoded: proto.Message;
      try {
        decoded = proto.Message.decode(decrypted.plaintext);
      } catch (err) {
        this.emitDebug('parse_failed', meta, () => ({
          error: err instanceof Error ? err.message : String(err),
          plaintextLength: decrypted.plaintext.length,
        }));
        return;
      }

      const controlEvent = parseControlEventMessage(decoded);
      if (controlEvent) {
        if (controlEvent.kind === 'agent.status') {
          this.trackTurn(controlEvent.messageId, stanza.timestamp);
          this.typedEv.emitTyped('agent.status', controlEvent);
          this.emit('status', controlEvent);
        } else if (controlEvent.kind === 'identity.updated') {
          for (const waiter of [...this.identityWaiters]) {
            waiter(controlEvent, stanza.from, stanza);
          }
          this.typedEv.emitTyped('agent.identity', controlEvent);
          this.emit('identity', controlEvent);
        } else if (controlEvent.kind === 'channel.bootstrap') {
          if (controlEvent.requestId) {
            const waiter = this.rpcWaiters.get(controlEvent.requestId);
            if (waiter) {
              waiter({
                method: 'channel.bootstrap',
                status: controlEvent.status,
                body: controlEvent.body ?? { accepted: controlEvent.accepted },
                errorCode: controlEvent.errorCode,
                errorMessage: controlEvent.errorMessage,
                requestId: controlEvent.requestId,
              });
            }
          }
          this.emit('bootstrap', controlEvent);
        } else if (controlEvent.kind === 'rpc.response') {
          if (controlEvent.requestId) {
            const waiter = this.rpcWaiters.get(controlEvent.requestId);
            if (waiter) {
              waiter({
                method: controlEvent.method,
                status: controlEvent.status,
                body: controlEvent.body,
                errorCode: controlEvent.errorCode,
                errorMessage: controlEvent.errorMessage,
                requestId: controlEvent.requestId,
              });
            }
          }
        } else if (controlEvent.kind === 'hitl.approval_record') {
          this.emit('hitl', controlEvent);
          this.emit('event', {
            kind: 'event',
            eventName: 'hitl.approval_record',
            payload: controlEvent.raw,
            seq: controlEvent.seq,
            timestampMs: controlEvent.timestampMs,
          });
        } else if (controlEvent.kind === 'notification') {
          this.emit('notification', controlEvent);
          this.emit('event', {
            kind: 'event',
            eventName: 'notification',
            payload: controlEvent.raw,
            seq: controlEvent.seq,
            timestampMs: controlEvent.timestampMs,
          });
        } else if (controlEvent.kind === 'activity.updated') {
          this.emit('activity', controlEvent);
          this.emit('event', {
            kind: 'event',
            eventName: 'activity.updated',
            payload: controlEvent.payload,
            seq: controlEvent.seq,
            timestampMs: controlEvent.timestampMs,
          });
        } else if (controlEvent.kind === 'browser_task.presentation') {
          this.emit('browserTask', controlEvent);
          this.emit('event', {
            kind: 'event',
            eventName: 'browser_task.presentation',
            payload: controlEvent.payload,
            seq: controlEvent.seq,
            timestampMs: controlEvent.timestampMs,
          });
        } else if (controlEvent.kind === 'ideas.snapshot') {
          this.emit('ideas', controlEvent);
          this.emit('event', {
            kind: 'event',
            eventName: 'ideas.snapshot',
            payload: controlEvent.payload,
            seq: controlEvent.seq,
            timestampMs: controlEvent.timestampMs,
          });
        } else if (controlEvent.kind === 'event') {
          this.emit('event', controlEvent);
        } else {
          this.emitDebug('unknown_control_event', meta, () => controlEvent.raw);
        }
        return;
      }

      const content = decoded.protocolMessage?.editedMessage ?? decoded;
      const reaction = content.reactionMessage;
      if (reaction?.key?.id) {
        this.typedEv.emitTyped('messages.reaction', [
          {
            // Muse writes the key from its own side, so a message of ours is not "fromMe" there.
            key: { id: reaction.key.id, remoteJid: stanza.from, fromMe: !reaction.key.fromMe },
            reaction: {
              key: { id: stanza.stanzaId, remoteJid: stanza.from, fromMe: false },
              text: reaction.text ?? '',
            },
          },
        ]);
        return;
      }

      const parsed = parseRichResponseMessage(content) ?? parsePlainMessage(content);
      if (!parsed) {
        this.emitDebug('no_payload', meta, () => ({
          keys: Object.keys(proto.Message.toObject(decoded)),
        }));
        return;
      }

      const editMode = normalizeEditMode(stanza.editMode);
      const isFinal = editMode === 'last' || editMode === 'full';
      const incoming: MuseIncomingMessage = {
        ...parsed,
        stanzaId: stanza.stanzaId,
        botJid: stanza.from,
        key: { id: stanza.editTargetId || stanza.stanzaId, remoteJid: stanza.from, fromMe: false },
        message: content,
        timestamp: stanza.timestamp ?? Math.floor(Date.now() / 1000),
        offline: stanza.offline ?? false,
        editMode,
        editTargetId: stanza.editTargetId,
        isFinal,
      };
      const museMessage = toMuseMessage(incoming);
      const arrival: Arrival = {
        timestamp: stanza.timestamp,
        offline: stanza.offline,
        turnId: this.trackTurn(incoming.messageId, stanza.timestamp),
      };

      if (isFinal) {
        for (const waiter of [...this.messageWaiters]) {
          waiter(incoming, arrival);
        }
        this.typedEv.emitTyped('messages.upsert', {
          messages: [museMessage],
          type: incoming.offline ? 'append' : 'notify',
        });
        this.emit('message', incoming);
      } else {
        for (const waiter of [...this.streamWaiters]) {
          waiter(incoming, arrival);
        }
        this.typedEv.emitTyped('messages.update', [museMessage]);
        this.emit('stream', incoming);
      }
    } catch (err) {
      this.emit('error', err instanceof Error ? err : new Error(String(err)));
    }
  }

  async getRootSecret(options: MuseRootSecretOptions = {}): Promise<WasaRootSecretRecord> {
    this.assertNotDestroyed();
    const targetBotJid = options.botJid ?? this.defaultBotJid;
    const existing = await this.resolveRootSecretRecord(targetBotJid);
    if (existing) {
      return existing;
    }

    if (options.resyncIfMissing === false) {
      throw new Error('No WASA root_secret available in store');
    }

    const timeoutMs = options.timeoutMs ?? 15_000;
    let cancelWait!: (err: Error) => void;
    const waitPromise = new Promise<WasaRootSecretRecord>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        this.pendingWaiters.delete(fail);
        this.rootWaiters.delete(fail);
        this.off('ready', onReady);
      };

      const fail = (err: Error): void => {
        cleanup();
        reject(err);
      };
      cancelWait = fail;

      const onReady = (record: WasaRootSecretRecord): void => {
        if (targetBotJid && record.botJid !== targetBotJid) {
          return;
        }
        cleanup();
        resolve(record);
      };

      this.pendingWaiters.add(fail);
      this.rootWaiters.add(fail);
      this.on('ready', onReady);
      timer = setTimeout(() => {
        fail(
          new DOMException(
            `Timed out waiting for SyncD wasa_root_secret after ${timeoutMs}ms`,
            'TimeoutError',
          ),
        );
      }, timeoutMs);
    });

    void waitPromise.catch(() => {});

    const resyncPromise = Promise.resolve()
      .then(() => this.host.resyncAppState(true))
      .catch((err) => {
        const resyncErr = err instanceof Error ? err : new Error(String(err));
        cancelWait(resyncErr);
        throw resyncErr;
      });
    void resyncPromise.catch(() => {});

    return waitPromise;
  }

  private mergeGraphqlOptions(options: WwwGraphqlOptions = {}): WwwGraphqlOptions {
    return {
      ...this.defaultGraphqlOptions,
      ...options,
      docIds: {
        ...this.defaultGraphqlOptions.docIds,
        ...options.docIds,
      },
    };
  }

  async getLinkedStatus(options: WwwGraphqlOptions = {}): Promise<HatchLinkedStatus> {
    this.assertNotDestroyed();
    return fetchHatchLinkedStatus(this.host, this.store, this.mergeGraphqlOptions(options));
  }

  async getAiSubscriptionState(options: WwwGraphqlOptions = {}): Promise<AiSubscriptionState> {
    this.assertNotDestroyed();
    return fetchAiSubscriptionState(this.host, this.store, this.mergeGraphqlOptions(options));
  }

  async listWassProfiles(
    product?: WassProductType,
    options: WwwGraphqlOptions = {},
  ): Promise<WassBotProfile[]> {
    this.assertNotDestroyed();
    return fetchWassProfiles(this.host, this.store, product, this.mergeGraphqlOptions(options));
  }

  async getWassBotProfile(
    botFbid: string,
    groupJid?: string,
    options: WwwGraphqlOptions = {},
  ): Promise<WassBotProfile | null> {
    this.assertNotDestroyed();
    return fetchWassBotProfile(
      this.host,
      this.store,
      botFbid,
      groupJid,
      this.mergeGraphqlOptions(options),
    );
  }

  async getContactsMuseStatus(
    contacts: ContactMuseStatusInput[],
    options: WwwGraphqlOptions = {},
  ): Promise<ContactMuseStatus[]> {
    this.assertNotDestroyed();
    return fetchContactsMuseStatus(
      this.host,
      this.store,
      contacts,
      this.mergeGraphqlOptions(options),
    );
  }

  async getVoiceOptions(options: WwwGraphqlOptions = {}): Promise<MetaAiVoiceOption[]> {
    this.assertNotDestroyed();
    return fetchMetaAiVoiceOptions(this.host, this.store, this.mergeGraphqlOptions(options));
  }

  async getAiCommands(options: WwwGraphqlOptions = {}): Promise<MetaAiCommand[]> {
    this.assertNotDestroyed();
    return fetchMetaAiCommands(this.host, this.store, this.mergeGraphqlOptions(options));
  }

  async getAiControls(options: WwwGraphqlOptions = {}): Promise<AiControlsState> {
    this.assertNotDestroyed();
    return fetchAiControls(this.host, this.store, this.mergeGraphqlOptions(options));
  }

  async getWamoSubscriptionInfo(options: WwwGraphqlOptions = {}): Promise<WamoSubscriptionInfo> {
    this.assertNotDestroyed();
    return fetchWamoSubscriptionInfo(this.host, this.store, this.mergeGraphqlOptions(options));
  }

  async getGenAiPresets(options: WwwGraphqlOptions = {}): Promise<Record<string, unknown>> {
    this.assertNotDestroyed();
    return fetchGenAiPresets(this.host, this.store, this.mergeGraphqlOptions(options));
  }

  async sendMessage(
    content: MuseMessageContent,
    options: MuseSendTextOptions = {},
  ): Promise<MuseSentMessage> {
    return this.sendCancellable(options, (target, signal) =>
      buildOutboundMessage(this.host, content, options, target, signal),
    );
  }

  /**
   * Escape hatch: sends a protobuf as is, with no check that Muse supports it. An `ack` only means the server
   * accepted the stanza, not that Muse understood the message.
   */
  async relayMessage(
    message: proto.IMessage,
    options: MuseRelayOptions = {},
  ): Promise<MuseSentMessage> {
    return this.sendCancellable(options, async () => message);
  }

  private async sendCancellable(
    options: MuseRelayOptions,
    build: OutboundMessageBuilder,
  ): Promise<MuseSentMessage> {
    this.assertNotDestroyed();
    // destroy() aborts this controller: the send rejects at once even if the host ignores the signal (thread #13).
    const controller = new AbortController();
    this.activeSends.add(controller);
    try {
      return await rejectOnAbort(this.sendMessageWithSignal(build, options, controller.signal), controller.signal);
    } finally {
      this.activeSends.delete(controller);
    }
  }

  private async sendMessageWithSignal(
    build: OutboundMessageBuilder,
    options: MuseRelayOptions,
    signal: AbortSignal,
  ): Promise<MuseSentMessage> {
    const record = await this.getRootSecret({ botJid: options.botJid ?? this.defaultBotJid });
    const active = this.selectOutboundRootSecret(record);

    const botJid = options.botJid ?? record.botJid;
    const selfLid = this.host.ownLid();
    const selfPn = this.host.ownPn();
    const senderJid = selfLid ?? selfPn;
    if (!senderJid) {
      throw new Error('Missing own LID or PN JID on host');
    }

    await this.host.ensureBotSession(botJid);
    const message = await build({ botJid, selfJid: senderJid }, signal);
    const { stanzaType, encMediaType } = getOutboundStanzaKind(message);

    const stanzaId = this.host.generateStanzaId();
    const innerProto = proto.Message.encode({
      ...message,
      messageContextInfo: {
        messageSecret: crypto.randomBytes(32),
        ...message.messageContextInfo,
        botMetadata: {
          ...message.messageContextInfo?.botMetadata,
          timezone: options.timezone ?? this.defaultTimezone,
          capabilityMetadata: {
            capabilities: options.capabilities ?? DEFAULT_CAPABILITIES,
          },
        },
      },
    }).finish();

    const { encIv, encPayload } = encryptWasaMessage({
      rootSecret: active.secret,
      stanzaId,
      senderLidJid: senderJid,
      botJid,
      plaintext: innerProto,
    });

    const botOuterPadded = encodeWAMessage({
      secretEncryptedMessage: {
        targetMessageKey: {
          remoteJid: botJid,
          fromMe: true,
          id: active.id,
        },
        encPayload,
        encIv,
      },
    });

    const botEnc = await this.host.encryptSignal(botJid, botOuterPadded);
    const botEncAttrs: Record<string, string> = { v: '2', type: botEnc.type };
    if (encMediaType) {
      botEncAttrs.mediatype = encMediaType;
    }
    const participants: MuseBinaryNode[] = [
      {
        tag: 'to',
        attrs: { jid: botJid },
        content: [{ tag: 'enc', attrs: botEncAttrs, content: botEnc.ciphertext }],
      },
    ];

    let includeDeviceIdentity = botEnc.type === 'pkmsg';

    if (options.syncOwnDevice !== false) {
      let ownPrimaryJid: string | null = null;
      for (const candidate of [selfLid, selfPn].filter((jid): jid is string => Boolean(jid))) {
        if (await this.host.hasSignalSession(candidate)) {
          ownPrimaryJid = candidate;
          break;
        }
      }

      if (ownPrimaryJid) {
        const dsmPadded = encodeWAMessage({
          deviceSentMessage: {
            destinationJid: botJid,
            message,
          },
        });
        const ownEnc = await this.host.encryptSignal(ownPrimaryJid, dsmPadded);
        if (ownEnc.type === 'pkmsg') {
          includeDeviceIdentity = true;
        }
        const ownEncAttrs: Record<string, string> = { v: '2', type: ownEnc.type };
        if (encMediaType) {
          ownEncAttrs.mediatype = encMediaType;
        }
        participants.push({
          tag: 'to',
          attrs: { jid: ownPrimaryJid },
          content: [{ tag: 'enc', attrs: ownEncAttrs, content: ownEnc.ciphertext }],
        });
      }
    }

    const stanzaContent: MuseBinaryNode[] = [
      {
        tag: 'participants',
        attrs: {},
        content: participants,
      },
    ];

    if (includeDeviceIdentity) {
      const identity = this.host.getSignedDeviceIdentity();
      if (!identity) {
        throw new Error('Missing signed device identity for pkmsg stanza');
      }
      stanzaContent.push({
        tag: 'device-identity',
        attrs: {},
        content: identity,
      });
    }

    this.assertNotDestroyed();
    signal.throwIfAborted();
    const ackWatcher = this.host.watchAck(stanzaId, options.ackTimeoutMs ?? 15_000);
    try {
      await this.host.sendNode({
        tag: 'message',
        attrs: {
          id: stanzaId,
          to: botJid,
          type: stanzaType,
        },
        content: stanzaContent,
      });
      const ack = await ackWatcher.promise;
      if (ack.error) {
        throw new Error(`Muse stanza ${stanzaId} rejected by server (error=${ack.error})`);
      }
      return {
        stanzaId,
        botJid,
        ack,
        key: { id: stanzaId, remoteJid: botJid, fromMe: true },
        message,
      };
    } catch (err) {
      ackWatcher.cancel();
      throw err;
    }
  }

  /** Alias for `sendMessage({ text }, options)`. */
  async sendText(text: string, options: MuseSendTextOptions = {}): Promise<MuseSentMessage> {
    return this.sendMessage({ text }, options);
  }

  private async runSingleAsk(
    content: MuseMessageContent,
    options: MuseAskOptions,
  ): Promise<MuseIncomingMessage> {
    this.assertNotDestroyed();
    const timeoutMs = options.timeoutMs ?? 60_000;
    const expectedBotJid = options.botJid ?? this.defaultBotJid;

    let cancel!: (err: Error) => void;
    let gate!: ReturnType<typeof createReplyGate<MuseIncomingMessage>>;
    const replyPromise = new Promise<MuseIncomingMessage>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        this.pendingWaiters.delete(fail);
        this.messageWaiters.delete(gate.onReply);
      };

      const fail = (err: Error): void => {
        cleanup();
        reject(err);
      };
      cancel = fail;

      gate = createReplyGate(this.turnStarts, (msg) => {
        if (expectedBotJid && msg.botJid !== expectedBotJid) {
          return;
        }
        if (msg.eventName === 'delta.presentation') {
          return;
        }
        cleanup();
        resolve(msg);
      });

      this.pendingWaiters.add(fail);
      this.messageWaiters.add(gate.onReply);
      timer = setTimeout(() => {
        fail(
          new DOMException(
            `Timed out waiting for Muse reply after ${timeoutMs}ms`,
            'TimeoutError',
          ),
        );
      }, timeoutMs);
    });

    void replyPromise.catch(() => {});

    try {
      gate.open(serverTime((await this.sendMessage(content, options)).ack));
    } catch (err) {
      cancel(err instanceof Error ? err : new Error(String(err)));
      throw err;
    }

    return replyPromise;
  }

  async ask(
    prompt: string | MuseMessageContent,
    options: MuseAskOptions = {},
  ): Promise<MuseIncomingMessage> {
    this.assertNotDestroyed();
    const content = toAskContent(prompt);
    const resolvedBotJid =
      options.botJid ?? this.defaultBotJid ?? (await this.resolveRootSecretRecord())?.botJid;
    const effectiveOptions: MuseAskOptions = resolvedBotJid
      ? { ...options, botJid: resolvedBotJid }
      : options;
    const queueKey = resolvedBotJid ?? DEFAULT_ROOT_SECRET_KEY;
    const previous = this.askQueues.get(queueKey) ?? Promise.resolve();

    let releaseQueue!: () => void;
    const currentTurn = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    const nextQueue = previous.then(() => currentTurn);
    this.askQueues.set(queueKey, nextQueue);

    const waitForTurn = new Promise<void>((resolve, reject) => {
      const fail = (err: Error): void => {
        this.pendingWaiters.delete(fail);
        reject(err);
      };
      this.pendingWaiters.add(fail);
      void previous.then(() => {
        this.pendingWaiters.delete(fail);
        resolve();
      });
    });

    try {
      await waitForTurn;
      return await this.runSingleAsk(content, effectiveOptions);
    } finally {
      releaseQueue();
      if (this.askQueues.get(queueKey) === nextQueue) {
        this.askQueues.delete(queueKey);
      }
    }
  }

  /**
   * Sends a prompt and yields each cumulative streaming update (`status: 'streaming'`)
   * followed by the final reply (`status: 'final'`). Serialized per `botJid`.
   */
  async *askStream(
    prompt: string | MuseMessageContent,
    options: MuseAskOptions = {},
  ): AsyncIterable<MuseMessage> {
    this.assertNotDestroyed();
    const content = toAskContent(prompt);
    const resolvedBotJid =
      options.botJid ?? this.defaultBotJid ?? (await this.resolveRootSecretRecord())?.botJid;
    const effectiveOptions: MuseAskOptions = resolvedBotJid
      ? { ...options, botJid: resolvedBotJid }
      : options;
    const queueKey = resolvedBotJid ?? DEFAULT_ROOT_SECRET_KEY;
    const previous = this.askQueues.get(queueKey) ?? Promise.resolve();

    let releaseQueue!: () => void;
    const currentTurn = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    const nextQueue = previous.then(() => currentTurn);
    this.askQueues.set(queueKey, nextQueue);

    let turnReleased = false;
    const releaseTurnOnce = (): void => {
      if (turnReleased) {
        return;
      }
      turnReleased = true;
      releaseQueue();
      if (this.askQueues.get(queueKey) === nextQueue) {
        this.askQueues.delete(queueKey);
      }
    };

    const waitForTurn = new Promise<void>((resolve, reject) => {
      const fail = (err: Error): void => {
        this.pendingWaiters.delete(fail);
        reject(err);
      };
      this.pendingWaiters.add(fail);
      void previous.then(() => {
        this.pendingWaiters.delete(fail);
        resolve();
      });
    });

    try {
      await waitForTurn;
      this.assertNotDestroyed();

      const timeoutMs = effectiveOptions.timeoutMs ?? 60_000;
      const expectedBotJid = effectiveOptions.botJid ?? this.defaultBotJid;

      const buffered: MuseMessage[] = [];
      let done = false;
      let sendSettled = false;
      let streamError: Error | null = null;
      let notify: (() => void) | null = null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let lastText = '';
      const seenMedia = new Map<string, MuseMediaDescriptor>();

      const wake = (): void => {
        if (notify) {
          const fn = notify;
          notify = null;
          fn();
        }
      };

      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        this.pendingWaiters.delete(fail);
        this.messageWaiters.delete(gate.onReply);
        this.streamWaiters.delete(gate.onReply);
      };

      const fail = (err: Error): void => {
        if (done || streamError) {
          return;
        }
        streamError = err;
        cleanup();
        if (sendSettled) {
          releaseTurnOnce();
        }
        wake();
      };

      const gate = createReplyGate<MuseIncomingMessage>(this.turnStarts, (incoming) => {
        if (expectedBotJid && incoming.botJid !== expectedBotJid) {
          return;
        }
        const isTerminal = incoming.isFinal && incoming.eventName !== 'delta.presentation';
        if (incoming.text.length > 0) {
          lastText = incoming.text;
        }
        for (const item of incoming.media) {
          if (!seenMedia.has(item.id)) {
            seenMedia.set(item.id, item);
          }
        }
        const msg = toMuseMessage(incoming);
        msg.text = lastText;
        msg.media = [...seenMedia.values()];
        if (!isTerminal) {
          msg.status = 'streaming';
        }
        buffered.push(msg);

        if (isTerminal) {
          done = true;
          cleanup();
          if (sendSettled) {
            releaseTurnOnce();
          }
        }
        wake();
      });

      this.pendingWaiters.add(fail);
      this.messageWaiters.add(gate.onReply);
      this.streamWaiters.add(gate.onReply);
      timer = setTimeout(() => {
        fail(
          new DOMException(
            `Timed out waiting for Muse reply after ${timeoutMs}ms`,
            'TimeoutError',
          ),
        );
      }, timeoutMs);

      try {
        const { ack } = await this.sendMessage(content, effectiveOptions);
        sendSettled = true;
        gate.open(serverTime(ack));
        if (done || streamError) {
          releaseTurnOnce();
        }
      } catch (err) {
        sendSettled = true;
        fail(err instanceof Error ? err : new Error(String(err)));
        throw err;
      }

      try {
        while (true) {
          while (buffered.length > 0) {
            const next = buffered.shift();
            if (next) {
              yield next;
            }
          }
          if (streamError) {
            throw streamError;
          }
          if (done) {
            break;
          }
          await new Promise<void>((resolve) => {
            notify = resolve;
          });
        }
      } finally {
        cleanup();
      }
    } finally {
      releaseTurnOnce();
    }
  }

  /**
   * Sends a WASA-encrypted `hatchMetadataSync` RPC (`ProtocolMessage` type 35) to `@bot`
   * and awaits the correlated `type: "res"` response matched by `requestId`.
   */
  async requestMetadata(
    method: string,
    params?: Record<string, unknown>,
    options: MuseRpcOptions = {},
  ): Promise<MuseRpcResult> {
    this.assertNotDestroyed();
    const requestBytes = encodeHatchMetadataRequest(method, params, options.acceptsGzip ?? true);

    const record = await this.getRootSecret({ botJid: options.botJid ?? this.defaultBotJid });
    const active = this.selectOutboundRootSecret(record);

    const botJid = options.botJid ?? record.botJid;
    const senderJid = this.host.ownLid() ?? this.host.ownPn();
    if (!senderJid) {
      throw new Error('Missing own LID or PN JID on host');
    }

    await this.host.ensureBotSession(botJid);

    const requestId = crypto.randomUUID();
    const stanzaId = this.host.generateStanzaId();
    const timeoutMs = options.timeoutMs ?? 30_000;

    let cancelRpc!: (err: Error) => void;
    const responsePromise = new Promise<MuseRpcResult>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        this.pendingWaiters.delete(fail);
        this.rpcWaiters.delete(requestId);
      };

      const fail = (err: Error): void => {
        cleanup();
        reject(err);
      };
      cancelRpc = fail;

      this.pendingWaiters.add(fail);
      this.rpcWaiters.set(requestId, (res) => {
        cleanup();
        if (res.status === 'error') {
          reject(
            new Error(
              `Hatch RPC "${method}" failed (${res.errorCode ?? 'error'}): ${res.errorMessage ?? 'unknown error'}`,
            ),
          );
          return;
        }
        resolve(res);
      });

      timer = setTimeout(() => {
        fail(
          new DOMException(
            `Timed out waiting for Hatch RPC "${method}" (${requestId}) after ${timeoutMs}ms`,
            'TimeoutError',
          ),
        );
      }, timeoutMs);
    });

    void responsePromise.catch(() => {});

    const innerProto = proto.Message.encode({
      protocolMessage: {
        type: proto.Message.ProtocolMessage.Type.AI_METADATA_OPERATION,
        aiMetadataOperation: {
          hatchMetadataSync: {
            data: requestBytes,
            timestampMs: Date.now(),
            requestId,
          },
        },
      },
      messageContextInfo: {
        messageSecret: crypto.randomBytes(32),
        botMetadata: {
          timezone: this.defaultTimezone,
          capabilityMetadata: {
            capabilities: DEFAULT_CAPABILITIES,
          },
        },
      },
    }).finish();

    const { encIv, encPayload } = encryptWasaMessage({
      rootSecret: active.secret,
      stanzaId,
      senderLidJid: senderJid,
      botJid,
      plaintext: innerProto,
    });

    const botOuterPadded = encodeWAMessage({
      secretEncryptedMessage: {
        targetMessageKey: {
          remoteJid: botJid,
          fromMe: true,
          id: active.id,
        },
        encPayload,
        encIv,
      },
    });

    const botEnc = await this.host.encryptSignal(botJid, botOuterPadded);
    const stanzaContent: MuseBinaryNode[] = [
      {
        tag: 'participants',
        attrs: {},
        content: [
          {
            tag: 'to',
            attrs: { jid: botJid },
            content: [
              { tag: 'enc', attrs: { v: '2', type: botEnc.type }, content: botEnc.ciphertext },
            ],
          },
        ],
      },
    ];

    if (botEnc.type === 'pkmsg') {
      const identity = this.host.getSignedDeviceIdentity();
      if (!identity) {
        cancelRpc(new Error('Missing signed device identity for pkmsg stanza'));
        throw new Error('Missing signed device identity for pkmsg stanza');
      }
      stanzaContent.push({
        tag: 'device-identity',
        attrs: {},
        content: identity,
      });
    }

    if (this.destroyed) {
      const destroyedErr = new Error('MuseManager has been destroyed');
      cancelRpc(destroyedErr);
      throw destroyedErr;
    }

    const ackWatcher = this.host.watchAck(stanzaId, options.ackTimeoutMs ?? 15_000);
    let sentAt: number | undefined;
    try {
      await this.host.sendNode({
        tag: 'message',
        attrs: {
          id: stanzaId,
          to: botJid,
          type: 'text',
        },
        content: stanzaContent,
      });
      const ack = await ackWatcher.promise;
      if (ack.error) {
        throw new Error(`Muse RPC stanza ${stanzaId} rejected by server (error=${ack.error})`);
      }
      sentAt = serverTime(ack);
    } catch (err) {
      ackWatcher.cancel();
      cancelRpc(err instanceof Error ? err : new Error(String(err)));
      throw err;
    }

    return { ...(await responsePromise), sentAt };
  }

  /** Requests the agent to stream bootstrap sections (`agent.status`, `identity.updated`, `hitl.snapshot`). */
  async bootstrap(
    sections: string[] = ['agent.status', 'identity.updated', 'hitl.snapshot'],
    options: MuseRpcOptions = {},
  ): Promise<MuseBootstrapEvent> {
    const res = await this.requestMetadata('channel.bootstrap', { sections }, options);
    const accepted = Array.isArray(res.body?.accepted)
      ? res.body.accepted.filter((item): item is string => typeof item === 'string')
      : [];
    return {
      kind: 'channel.bootstrap',
      status: res.status,
      accepted,
      body: res.body,
      requestId: res.requestId,
    };
  }

  /** Triggers `channel.bootstrap(["identity.updated"])` and resolves with the agent's name and avatar descriptors. */
  async fetchIdentity(options: MuseRpcOptions = {}): Promise<MuseIdentityEvent> {
    this.assertNotDestroyed();
    const timeoutMs = options.timeoutMs ?? 30_000;
    // Resolve the bot once and pass it explicitly, as the app does (HatchBootstrapRequest): resolving it again in
    // requestMetadata could pick a different bot if a SyncD commit lands in between (thread #3).
    const expectedBotJid = (
      await this.getRootSecret({ botJid: options.botJid ?? this.defaultBotJid })
    ).botJid;

    let cancelIdentity!: (err: Error) => void;
    let gate!: ReturnType<typeof createReplyGate<MuseIdentityEvent>>;
    const identityPromise = new Promise<MuseIdentityEvent>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        this.pendingWaiters.delete(fail);
        this.identityWaiters.delete(onIdentity);
      };

      const fail = (err: Error): void => {
        cleanup();
        reject(err);
      };
      cancelIdentity = fail;

      gate = createReplyGate(this.turnStarts, (evt) => {
        cleanup();
        resolve(evt);
      });
      const onIdentity = (evt: MuseIdentityEvent, fromBotJid: string, arrival: Arrival): void => {
        if (fromBotJid === expectedBotJid) {
          gate.onReply(evt, { timestamp: arrival.timestamp, offline: arrival.offline });
        }
      };

      this.pendingWaiters.add(fail);
      this.identityWaiters.add(onIdentity);
      timer = setTimeout(() => {
        fail(
          new DOMException(
            `Timed out waiting for identity.updated after ${timeoutMs}ms`,
            'TimeoutError',
          ),
        );
      }, timeoutMs);
    });

    void identityPromise.catch(() => {});

    try {
      const { sentAt } = await this.requestMetadata(
        'channel.bootstrap',
        { sections: ['identity.updated'] },
        { ...options, botJid: expectedBotJid },
      );
      gate.open(sentAt);
    } catch (err) {
      cancelIdentity(err instanceof Error ? err : new Error(String(err)));
      throw err;
    }

    return identityPromise;
  }

  /** Sends a HITL approval decision (`hitl.approval.decide`) to the agent. */
  async decideApproval(
    params: MuseDecideApprovalParams,
    options: MuseRpcOptions = {},
  ): Promise<MuseRpcResult> {
    const body: Record<string, unknown> = {
      approval_id: params.approvalId,
      decision: params.decision,
    };
    if (params.alwaysScope && params.alwaysScope.length > 0) {
      body.always_scope = params.alwaysScope;
    }
    if (params.credentialId && params.credentialId.trim().length > 0) {
      body.credential_id = params.credentialId;
    }
    return this.requestMetadata('hitl.approval.decide', body, options);
  }

  /** Selects a payment method for a checkout HITL approval (`hitl.payment.select`). */
  async selectPayment(
    params: MuseSelectPaymentParams,
    options: MuseRpcOptions = {},
  ): Promise<MuseRpcResult> {
    return this.requestMetadata(
      'hitl.payment.select',
      {
        approval_id: params.approvalId,
        payment_id: params.paymentId,
      },
      { timeoutMs: 10_000, ...options },
    );
  }

  /** Executes an idea card via `ideas.execute` over `hatchMetadataSync`. */
  async executeIdea(
    params: Record<string, unknown>,
    options: MuseRpcOptions = {},
  ): Promise<MuseRpcResult> {
    return this.requestMetadata('ideas.execute', params, options);
  }

  async downloadMedia(
    descriptor: MuseMediaDescriptor,
    options?: DownloadMuseMediaOptions,
  ): Promise<Uint8Array> {
    this.assertNotDestroyed();
    return downloadMuseMedia(this.host, descriptor, options);
  }

  async downloadMediaStream(
    descriptor: MuseMediaDescriptor,
    options?: DownloadMuseMediaStreamOptions,
  ): Promise<Readable> {
    this.assertNotDestroyed();
    return downloadMuseMediaStream(this.host, descriptor, options);
  }

  async downloadMediaToFile(
    descriptor: MuseMediaDescriptor,
    filePath: string,
    options?: DownloadMuseMediaOptions,
  ): Promise<DownloadMuseMediaFileResult> {
    this.assertNotDestroyed();
    return downloadMuseMediaToFile(this.host, descriptor, filePath, options);
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    const destroyedErr = new Error('MuseManager destroyed');
    for (const controller of this.activeSends) {
      controller.abort(destroyedErr);
    }
    this.activeSends.clear();
    this.rejectPendingWaiters(destroyedErr);
    this.rootWaiters.clear();
    this.identityWaiters.clear();
    for (const dispose of this.disposers) {
      dispose();
    }
    this.disposers.length = 0;
    this.removeAllListeners();
    this.typedEv.removeAllListeners();
  }
}

export function createMuseManager(
  sockOrHost: WASocket | MuseHost,
  options?: MuseManagerOptions,
): MuseManager {
  const host = isMuseHost(sockOrHost)
    ? sockOrHost
    : createBaileysMuseHost(sockOrHost, { syncActionData: options?.syncActionData });
  return new MuseManager(host, options);
}
