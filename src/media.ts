import crypto from 'node:crypto';
import fs from 'node:fs';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { MuseHost } from './host.js';
import type { MuseMediaDescriptor } from './wire.js';

export interface DownloadMuseMediaStreamOptions {
  /** Rejects before or during download if the payload exceeds this byte limit. */
  maxBytes?: number;
  /** Optional AbortSignal to cancel the download stream. */
  signal?: AbortSignal;
}

export interface DownloadMuseMediaOptions extends DownloadMuseMediaStreamOptions {
  /** Verifies decrypted bytes against `descriptor.fileSha256` when present. Defaults to `true`. */
  verifyHash?: boolean;
}

export interface DownloadMuseMediaFileResult {
  bytesWritten: number;
  sha256: string;
}

function toAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  return new DOMException('Media download aborted', 'AbortError');
}

function assertDownloadPreconditions(
  descriptor: MuseMediaDescriptor,
  options: DownloadMuseMediaStreamOptions,
): void {
  if (options.signal?.aborted) {
    throw toAbortError(options.signal);
  }
  if (
    options.maxBytes !== undefined &&
    descriptor.fileLength !== undefined &&
    descriptor.fileLength > options.maxBytes
  ) {
    throw new Error(
      `MMS media fileLength (${descriptor.fileLength}) exceeds maxBytes limit (${options.maxBytes})`,
    );
  }
}

function verifySha256(actualDigest: Buffer, expected: Uint8Array): void {
  const expectedBuf = Buffer.from(expected);
  if (actualDigest.length !== expectedBuf.length || !crypto.timingSafeEqual(actualDigest, expectedBuf)) {
    throw new Error('Decrypted MMS media SHA-256 mismatch');
  }
}

/** Streams decrypted MMS media with optional byte-limit enforcement and AbortSignal cancellation. */
export async function downloadMuseMediaStream(
  host: MuseHost,
  descriptor: MuseMediaDescriptor,
  options: DownloadMuseMediaStreamOptions = {},
): Promise<Readable> {
  assertDownloadPreconditions(descriptor, options);

  const source = await host.downloadMmsStream({
    directPath: descriptor.directPath,
    mediaKey: descriptor.mediaKey,
    mediaType: descriptor.mediaType,
    url: descriptor.url,
  });

  if (options.signal?.aborted) {
    const abortErr = toAbortError(options.signal);
    source.destroy(abortErr);
    throw abortErr;
  }

  let receivedBytes = 0;
  const maxBytes = options.maxBytes;

  const limiter = new Transform({
    transform(chunk: Buffer | Uint8Array | string, _encoding, callback) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      receivedBytes += buf.length;
      if (maxBytes !== undefined && receivedBytes > maxBytes) {
        const limitErr = new Error(`Downloaded MMS media exceeded maxBytes limit (${maxBytes})`);
        source.destroy(limitErr);
        callback(limitErr);
        return;
      }
      callback(null, buf);
    },
  });

  const onAbort = (): void => {
    const abortErr = toAbortError(options.signal as AbortSignal);
    source.destroy(abortErr);
    limiter.destroy(abortErr);
  };

  if (options.signal) {
    options.signal.addEventListener('abort', onAbort, { once: true });
  }

  const cleanup = (): void => {
    options.signal?.removeEventListener('abort', onAbort);
  };

  source.on('error', (err) => {
    cleanup();
    if (!limiter.destroyed) {
      limiter.destroy(err);
    }
  });

  limiter.on('close', () => {
    cleanup();
    if (!source.destroyed) {
      source.destroy();
    }
  });

  source.pipe(limiter);
  return limiter;
}

/** Downloads and decrypts MMS media into memory with incremental SHA-256 verification and size limits. */
export async function downloadMuseMedia(
  host: MuseHost,
  descriptor: MuseMediaDescriptor,
  options: DownloadMuseMediaOptions = {},
): Promise<Uint8Array> {
  const stream = await downloadMuseMediaStream(host, descriptor, {
    maxBytes: options.maxBytes,
    signal: options.signal,
  });

  const shouldVerify = (options.verifyHash ?? true) && Boolean(descriptor.fileSha256?.length);
  const hash = shouldVerify ? crypto.createHash('sha256') : null;
  const chunks: Buffer[] = [];

  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    hash?.update(buf);
    chunks.push(buf);
  }

  if (hash && descriptor.fileSha256) {
    verifySha256(hash.digest(), descriptor.fileSha256);
  }

  return new Uint8Array(Buffer.concat(chunks));
}

/** Streams decrypted MMS media to disk, computing SHA-256 incrementally and deleting partial files on failure. */
export async function downloadMuseMediaToFile(
  host: MuseHost,
  descriptor: MuseMediaDescriptor,
  filePath: string,
  options: DownloadMuseMediaOptions = {},
): Promise<DownloadMuseMediaFileResult> {
  assertDownloadPreconditions(descriptor, options);

  const stream = await downloadMuseMediaStream(host, descriptor, {
    maxBytes: options.maxBytes,
    signal: options.signal,
  });

  const hash = crypto.createHash('sha256');
  let bytesWritten = 0;

  const meter = new Transform({
    transform(chunk: Buffer | Uint8Array | string, _encoding, callback) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hash.update(buf);
      bytesWritten += buf.length;
      callback(null, buf);
    },
  });

  const writer = fs.createWriteStream(filePath);

  try {
    await pipeline(stream, meter, writer);

    const digest = hash.digest();
    const shouldVerify = (options.verifyHash ?? true) && Boolean(descriptor.fileSha256?.length);
    if (shouldVerify && descriptor.fileSha256) {
      verifySha256(digest, descriptor.fileSha256);
    }

    return {
      bytesWritten,
      sha256: digest.toString('hex'),
    };
  } catch (err) {
    await fs.promises.unlink(filePath).catch(() => {});
    throw err;
  }
}
