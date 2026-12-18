import fs from 'node:fs';
import path from 'node:path';
import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from 'baileys';
import { createMuseManager } from '../src/index.js';

const authDir = path.resolve(process.env.MUSE_AUTH_DIR ?? './.auth');
const promptText = process.argv.slice(2).join(' ').trim() || 'oi, responda em 1 frase curta';

async function start(): Promise<void> {
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
  });

  const muse = createMuseManager(sock);

  muse.on('ready', (record) => {
    console.log(`[ready] botJid=${record.botJid} entries=${record.entries.length}`);
  });

  muse.on('receipt', (receipt) => {
    console.log(`[receipt] from=${receipt.from} id=${receipt.stanzaId} type=${receipt.attrs.type ?? 'delivery'}`);
  });

  muse.on('status', (evt) => {
    console.log(`[status] [${evt.sessionId}] ${evt.activityCode}: ${evt.activityText}`);
  });

  muse.on('stream', (chunk) => {
    console.log(`[stream] (${chunk.editMode}) ${chunk.text}`);
  });

  muse.on('error', (err) => {
    console.error('[muse error]', err.message);
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async ({ connection, lastDisconnect }) => {
    if (connection === 'close') {
      const statusCode = (
        lastDisconnect?.error as { output?: { statusCode?: number } } | undefined
      )?.output?.statusCode;
      muse.destroy();
      if (statusCode === DisconnectReason.restartRequired) {
        await start();
      }
      return;
    }

    if (connection === 'open') {
      console.log('[connected] Asking Muse:', promptText);
      try {
        const reply = await muse.ask(promptText, { timeoutMs: 60_000 });
        console.log('\n[reply]', reply.text);

        if (reply.media.length > 0) {
          const outDir = path.join(authDir, 'downloaded-media');
          fs.mkdirSync(outDir, { recursive: true });
          for (let i = 0; i < reply.media.length; i += 1) {
            const media = reply.media[i];
            if (!media) {
              continue;
            }
            const bytes = await muse.downloadMedia(media);
            const filename = media.filename ?? `muse-media-${Date.now()}-${i}.bin`;
            const target = path.join(outDir, filename);
            fs.writeFileSync(target, bytes);
            console.log(`[media] Saved ${bytes.length} bytes (${media.mimeType}) -> ${target}`);
          }
        }
      } finally {
        muse.destroy();
        sock.end(undefined);
      }
    }
  });
}

await start();
