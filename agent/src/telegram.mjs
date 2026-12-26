import { setTimeout as sleep } from 'node:timers/promises';

export class TelegramError extends Error {
    constructor(code, retryAfter) {
        super('Telegram request failed');
        this.code = code;
        this.retryAfter = retryAfter;
    }
}

export function telegramClient(token, chatId, { fetcher = fetch, delay = sleep, now = Date.now } = {}) {
    let nextWrite = 0;
    let writeCooldown = 0;

    async function request(method, payload, signal, timeout) {
        signal.throwIfAborted();
        try {
            const response = await fetcher(`https://api.telegram.org/bot${token}/${method}`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(payload),
                redirect: 'error',
                signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
            });
            const body = await response.json().catch(() => null);
            if (response.ok && body?.ok) return body.result;
            const code = response.ok ? (body?.error_code ?? 0) : response.status;
            if (method === 'editMessageText' && code === 400 &&
                body?.description?.startsWith('Bad Request: message is not modified')) return;
            throw new TelegramError(code, body?.parameters?.retry_after ?? response.headers.get('retry-after'));
        } catch (error) {
            signal.throwIfAborted();
            if (error instanceof TelegramError) throw error;
            throw new TelegramError(0);
        }
    }

    async function write(method, payload, signal) {
        for (let attempt = 0; ; attempt++) {
            const wait = Math.max(nextWrite, writeCooldown) - now();
            // Keep delivery bounded while honoring a longer server cooldown on subsequent writes.
            if (wait > 15_000) throw new TelegramError(429);
            if (wait > 0) await delay(wait, undefined, { signal });
            nextWrite = now() + 1100;
            try {
                return await request(method, { chat_id: chatId, ...payload }, signal, 8000);
            } catch (error) {
                if (error.code === 429) {
                    writeCooldown = now() + retryDelay(error, attempt);
                    if (attempt < 2) continue;
                }
                // Retrying ambiguous sends can produce duplicate Telegram messages.
                throw error;
            }
        }
    }

    return {
        async poll(offset, signal) {
            const updates = await request('getUpdates', { offset, timeout: 25, limit: 50, allowed_updates: ['message'] }, signal, 35_000);
            if (!Array.isArray(updates)) throw new TelegramError(0);
            return updates;
        },
        async send(text, signal) {
            const result = await write('sendMessage', { text, link_preview_options: { is_disabled: true } }, signal);
            if (!Number.isSafeInteger(result?.message_id)) throw new TelegramError(0);
            return result.message_id;
        },
        edit(messageId, text, signal) {
            return write('editMessageText', { message_id: messageId, text, link_preview_options: { is_disabled: true } }, signal);
        },
    };
}

export function retryDelay(error, attempt) {
    const backoff = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));
    const seconds = Number(error.retryAfter);
    return error.code === 429 && Number.isFinite(seconds) && seconds > 0
        ? Math.max(backoff, seconds * 1000) : backoff;
}

export function isTransient(error) {
    return error instanceof TelegramError &&
        (error.code === 0 || error.code === 429 || error.code >= 500);
}

export function authorizedJob(update, owner) {
    const message = update.message;
    if (message?.chat?.type !== 'private' || message.chat.id !== owner ||
        message.from?.id !== owner || message.from.is_bot || typeof message.text !== 'string') return;
    const text = message.text.trim();
    if (!text || text.length > 8192) return;
    if (!text.startsWith('/')) return { kind: 'prompt', body: text };
    if (text === '/orin-status' || text === '/orin_status') return { kind: 'orin-status', body: null };

    const command = /^\/([a-z]+)(?:\s+([\s\S]*))?$/.exec(text);
    const kind = command?.[1];
    const body = command?.[2] ?? '';
    if (kind === 'model') return { kind, body };
    if (['new', 'models', 'status', 'stop', 'help'].includes(kind) && !body) return { kind, body: null };
    return { kind: 'help', body: null };
}
