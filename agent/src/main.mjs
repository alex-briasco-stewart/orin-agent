import { accessSync, constants, writeFileSync } from 'node:fs';
import { TelegramError, telegramClient } from './telegram.mjs';
import { openStore } from './store.mjs';
import { makeProvider } from './provider.mjs';
import { conversationService } from './conversation.mjs';
import { runBot } from './bot.mjs';

const shutdown = new AbortController();
process.once('SIGTERM', () => shutdown.abort());
process.once('SIGINT', () => shutdown.abort());
process.umask(0o077);

let store;
try {
    const token = process.env.TELEGRAM_BOT_TOKEN ?? '';
    const ownerId = process.env.TELEGRAM_ALLOWED_USER_ID ?? '';
    const owner = Number(ownerId);
    if (!/^\d+:[A-Za-z0-9_-]+$/.test(token) || !/^[1-9]\d*$/.test(ownerId) || !Number.isSafeInteger(owner)) {
        throw new Error('telegram-config');
    }
    try {
        accessSync('/run/secrets/agent-key', constants.R_OK);
    } catch {
        throw new Error('key-unavailable');
    }
    const { chatgpt } = await import('./auth.mjs');
    const heartbeat = '/tmp/orin-agent-poll';
    writeFileSync(heartbeat, '0');
    store = openStore('/app/data/conversation.sqlite', owner);
    const provider = makeProvider(chatgpt);
    const connection = await provider.status();
    if (connection === 'sign-in') console.error('ChatGPT sign-in required. See the manual login procedure.');
    if (connection === 'sharing') console.error('ChatGPT subscription sharing is disabled.');
    console.log('Telegram polling started.');
    await runBot({
        store, service: conversationService(store, provider), transport: telegramClient(token, owner),
        owner, shutdown: shutdown.signal, onPoll: () => writeFileSync(heartbeat, String(Date.now())),
        log: message => console.error(message),
    });
} catch (error) {
    if (error.message === 'telegram-config') console.error('Telegram environment is missing or malformed.');
    else if (error.message === 'key-unavailable') console.error('The agent key mount is unavailable. Check the key service.');
    else if (error instanceof TelegramError && error.code === 409) console.error('Telegram polling conflict. Check for another poller or a webhook.');
    else if (error instanceof TelegramError && error.code === 401) console.error('Telegram rejected the bot credentials.');
    else console.error('Agent failed. Check database ownership, storage, and service configuration.');
    process.exitCode = 1;
} finally {
    store?.close();
}
