// 𝟎% CᎾᎠᎬ BᏒᎬᎪᏦᎬᏒ - Pairing Web App
// Public one-deployment pairing portal. Saves Baileys credentials directly to ./session.
import express from 'express';
import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import pino from 'pino';
import makeWASocket, {
    useMultiFileAuthState,
    makeCacheableSignalKeyStore,
    DisconnectReason,
    Browsers,
    fetchLatestBaileysVersion
} from '@whiskeysockets/baileys';

const PORT = Number(process.env.PORT) || 3000;
const SESSION_TTL = 10 * 60 * 1000; // 10 minutes
const SESSION_DIR = path.join(process.cwd(), 'session');
let botProcess = null;
let deploymentStarting = false;
let activePairingSocket = null;
let activePairingSaveCreds = null;
const logger = pino({ level: process.env.LOG_LEVEL || 'warn' });

const sessions = new Map(); // token -> { status, code, dir, sock, error, timer }

const app = express();
app.use(express.json({ limit: '10kb' }));
app.use(express.static(new URL('./public', import.meta.url).pathname));

function normalizePhoneNumber(input) {
    let value = String(input || '').trim();
    if (value.startsWith('+')) value = value.slice(1);
    if (value.startsWith('00')) value = value.slice(2);
    const number = value.replace(/[^0-9]/g, '');
    if (!/^[1-9][0-9]{7,14}$/.test(number)) {
        throw new Error('Enter a valid international number with country code, for example 254712345678.');
    }
    return number;
}

const maskPhone = (number) => number.length > 4
    ? `${number.slice(0, 3)}***${number.slice(-2)}`
    : '****';

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function waitForPairingTrigger(sock, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            sock.ev.off('connection.update', onUpdate);
            reject(new Error('pairing-ready-timeout'));
        }, timeoutMs);
        const onUpdate = update => {
            if (update.qr) {
                clearTimeout(timer);
                sock.ev.off('connection.update', onUpdate);
                resolve();
            } else if (update.connection === 'close') {
                clearTimeout(timer);
                sock.ev.off('connection.update', onUpdate);
                reject(update.lastDisconnect?.error || new Error('Connection closed before pairing was ready'));
            }
        };
        sock.ev.on('connection.update', onUpdate);
    });
}

function pairingErrorMessage(error, entry) {
    const status = error?.output?.statusCode ?? error?.statusCode;
    const message = String(error?.message || '').toLowerCase();
    if (status === 408 || message.includes('timeout')) {
        return 'WhatsApp did not respond in time. Wait a moment and try again.';
    }
    if (status === 429 || message.includes('rate') || message.includes('overlimit')) {
        return 'WhatsApp is temporarily rate-limiting pairing requests. Wait a few minutes and try again.';
    }
    if (status === DisconnectReason.connectionClosed || message.includes('closed') || entry.connectionState === 'close') {
        return 'The WhatsApp connection closed before a pairing code was created. Try again.';
    }
    if (status === 400 || message.includes('bad-request') || message.includes('invalid')) {
        return 'WhatsApp rejected the pairing request. Confirm the number includes the country code and is registered on WhatsApp.';
    }
    return 'WhatsApp could not create a pairing code right now. Try again shortly.';
}

async function cleanup(token) {
    const s = sessions.get(token);
    if (!s) return;
    sessions.delete(token);
    try { s.sock?.end(undefined); } catch {}
    if (activePairingSocket === s.sock) {
        activePairingSocket = null;
        activePairingSaveCreds = null;
    }
    // Baileys may still be flushing creds.update after the socket closes.
    // Wait before removing the directory so the async write cannot race rmSync.
    await sleep(1000);
    try { fs.rmSync(s.dir, { recursive: true, force: true }); } catch {}
}

let lastPairError = null;
async function startPair(number) {
    lastPairError = null;
    const token = randomUUID();
    if (deploymentStarting || botProcess) throw new Error('This deployment is already connecting or running.');
    fs.mkdirSync(SESSION_DIR, { recursive: true });
    const dir = SESSION_DIR;
    let sock = activePairingSocket;
    let saveCreds = activePairingSaveCreds;
    if (!sock || ['closed', 'closing', 'destroyed'].includes(sock.getStatus?.())) {
        const { state, saveCreds: persistCreds } = await useMultiFileAuthState(dir);
        const { version } = await fetchLatestBaileysVersion();
        saveCreds = persistCreds;
        sock = makeWASocket({
            version,
            logger,
            browser: ['Ubuntu', 'Chrome', '20.0.04'],
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'fatal' }).child({ level: 'fatal' }))
            },
            markOnlineOnConnect: true,
            generateHighQualityLinkPreview: true,
            syncFullHistory: false,
            defaultQueryTimeoutMs: 60000,
            connectTimeoutMs: 60000,
            keepAliveIntervalMs: 10000
        });
        activePairingSocket = sock;
        activePairingSaveCreds = saveCreds;
    }

    const entry = { status: 'waiting', code: null, dir, sock, error: null, connectionState: 'starting' };
    sessions.set(token, entry);
    entry.timer = setTimeout(() => {
        void cleanup(token).catch(error => console.error('[PAIRING] Cleanup failed:', error?.message || error));
    }, SESSION_TTL);

    sock.ev.on('creds.update', async creds => {
        try {
            await saveCreds(creds);
        } catch (error) {
            console.error('[PAIRING] Could not persist credentials:', error?.message || error);
        }
    });

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect } = update;
        if (connection) entry.connectionState = connection;
        if (connection === 'open') {
            try {
                await saveCreds();
                entry.status = 'ready';
                deploymentStarting = true;
                clearTimeout(entry.timer);
                // Release the web port, then start the normal bot using the saved ./session files.
                setTimeout(async () => {
                    try { sock.end(undefined); } catch {}
                    try {
                        botProcess = spawn(process.execPath, ['index.js'], {
                            cwd: process.cwd(),
                            env: { ...process.env, OWNER_NUMBER: number },
                            stdio: 'inherit'
                        });
                        botProcess.on('error', error => {
                            console.error('[BOT] Could not start bot:', error.message);
                            botProcess = null;
                            deploymentStarting = false;
                        });
                        botProcess.on('exit', code => {
                            console.error(`[BOT] Process exited with code ${code}`);
                            botProcess = null;
                            deploymentStarting = false;
                        });
                        console.log('[BOT] Bot process launched; pairing website remains available.');
                    } catch (error) {
                        console.error('[BOT] Could not start bot:', error.message);
                        deploymentStarting = false;
                    }
                }, 10000);
            } catch (e) {
                entry.status = 'error';
                entry.error = 'Could not read credentials';
            }
        } else if (connection === 'close') {
            const code = lastDisconnect?.error?.output?.statusCode;
            console.error('[PAIRING] WhatsApp connection closed', JSON.stringify({
                phone: maskPhone(number),
                statusCode: code,
                reason: lastDisconnect?.error?.message || 'unknown'
            }));
            if (entry.status !== 'ready') {
                if (code === DisconnectReason.loggedOut || code === DisconnectReason.badSession) {
                    entry.status = 'error';
                    entry.error = 'Pairing failed. Try again with a new code.';
                }
            }
        }
    });

    try {
        // Baileys emits `qr` once the WebSocket handshake is ready for the
        // pairing flow. Calling requestPairingCode() on `connecting` is too
        // early and can make WhatsApp return `bad-request`.
        await waitForPairingTrigger(sock);
        entry.status = 'requesting';
        console.log('[PAIRING] Requesting WhatsApp pairing code', JSON.stringify({
            phone: maskPhone(number),
            baileys: '7.2.3',
            socketStatus: sock.getStatus?.() || 'unknown'
        }));
        entry.code = await sock.requestPairingCode(number);
        entry.status = 'code';
    } catch (e) {
        const status = e?.output?.statusCode ?? e?.statusCode;
        console.error('[PAIRING] requestPairingCode failed', JSON.stringify({
            phone: maskPhone(number),
            statusCode: status,
            message: e?.message || String(e),
            socketStatus: sock.getStatus?.() || 'unknown',
            connectionState: entry.connectionState
        }));
        entry.status = 'error';
        entry.error = pairingErrorMessage(e, entry);
        lastPairError = entry.error;
        await cleanup(token);
        throw e;
    }
    return { token, code: entry.code };
}

app.post('/api/pair', async (req, res) => {
    let number;
    try {
        number = normalizePhoneNumber(req.body?.number);
    } catch (e) {
        return res.status(400).json({ error: e.message });
    }
    try {
        const out = await startPair(number);
        res.json(out);
    } catch (e) {
        res.status(400).json({ error: lastPairError || 'Could not create a pairing code. Try again.' });
    }
});

app.get('/api/session', (req, res) => {
    const s = sessions.get(String(req.query.token || ''));
    if (!s) return res.status(404).json({ status: 'expired' });
    if (s.status === 'error') return res.json({ status: 'error', error: s.error });
    res.json({ status: s.status });
});

app.get('/health', (_, res) => res.json({ ok: true }));

const appServer = app.listen(PORT, '0.0.0.0', () => console.log(`[PAIRING] 𝟎% CᎾᎠᎬ BᏒᎬᎪᏦᎬᏒ pairing website on port ${PORT}`));

process.on('unhandledRejection', error => console.error('[PAIRING] Unhandled rejection:', error?.message || error));
