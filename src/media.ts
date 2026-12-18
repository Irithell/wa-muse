import crypto from 'node:crypto';
import type { MuseHost } from './host.js';
import type { MuseMediaDescriptor } from './wire.js';

export interface DownloadMuseMediaOptions {
  /** Verifies decrypted bytes against `descriptor.fileSha256` when present. Defaults to `true`. */
  verifyHash?: boolean;
}

export async function downloadMuseMedia(
  host: MuseHost,
  descriptor: MuseMediaDescriptor,
  options: DownloadMuseMediaOptions = {},
): Promise<Uint8Array> {
  const bytes = await host.downloadMms({
    directPath: descriptor.directPath,
    mediaKey: descriptor.mediaKey,
    mediaType: descriptor.mediaType,
    url: descriptor.url,
  });

  const shouldVerify = options.verifyHash ?? true;
  if (shouldVerify && descriptor.fileSha256 && descriptor.fileSha256.length > 0) {
    const actualHash = crypto.createHash('sha256').update(bytes).digest();
    const expectedHash = Buffer.from(descriptor.fileSha256);
    if (
      actualHash.length !== expectedHash.length ||
      !crypto.timingSafeEqual(actualHash, expectedHash)
    ) {
      throw new Error('Decrypted MMS media SHA-256 mismatch');
    }
  }

  return bytes;
}
