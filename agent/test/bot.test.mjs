import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once, EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { runBot } from '../src/bot.mjs';
import { conversationService } from '../src/conversation.mjs';
import { makeProvider } from '../src/provider.mjs';
import { readOrinStatus } from '../src/orin-status.mjs';
import { splitText, streamingReply } from '../src/reply.mjs';
import { openStore } from '../src/store.mjs';
import { telegramClient, TelegramError } from '../src/telegram.mjs';

const owner = 123;
const day = 86_400_000;

function database(t) {
    const dir = mkdtempSync(join(tmpdir(), 'orin-agent-test-'));
    const path = join(dir, 'conversation.sqlite');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return path;
}

function update(id, text, sender = owner, chatType = 'private', chatId = owner) {
    return { update_id: id, message: { text, chat: { type: chatType, id: chatId }, from: { id: sender } } };
}

function harness(t, generate, pollFailures = [], orinStatus) {
    const store = openStore(database(t), owner);
    const started = new EventEmitter();
    const events = new EventEmitter();
    const input = [];
    const sent = [];
    const offsets = [];
    const waits = [];
    const shutdown = new AbortController();
    const provider = {
        status: async () => 'ready',
        listModels: async () => ['gpt-test', 'gpt-6.2-sol'],
        async generate(options) {
            input.push(options);
            started.emit('request');
            return generate(options);
        },
    };
    const transport = {
        async poll(offset, signal) {
            offsets.push(offset);
            if (pollFailures.length) throw pollFailures.shift();
            const [batch] = await once(events, 'updates', { signal });
            return batch;
        },
        async send(text, signal) {
            signal.throwIfAborted();
            sent.push(text);
            events.emit('sent');
            return sent.length;
        },
        async edit(id, text, signal) {
            signal.throwIfAborted();
            sent[id - 1] = text;
            events.emit('sent');
        },
    };
    const bot = runBot({
        store, service: conversationService(store, provider, orinStatus), transport, owner, shutdown: shutdown.signal,
        delay: async (wait) => { waits.push(wait); },
        streamInterval: 1,
    });
    async function stop() {
        shutdown.abort();
        await bot;
    }
    t.after(async () => {
        await stop();
        store.close();
    });
    async function until(predicate) {
        for (let attempt = 0; attempt < 1000; attempt++) {
            if (predicate()) return;
            await sleep(1);
        }
        assert.fail('Timed out waiting for bot');
    }
    return { input, sent, offsets, waits, started, store, stop, until, push: (...batch) => events.emit('updates', batch) };
}

test('authorizes private numeric IDs, handles commands, model selection, context and replay', async t => {
    const bot = harness(t, async ({ input }) => ({ text: 'Answer to ' + input.at(-1).content }));
    bot.push(update(1, '/usage', 456), update(2, 'group', owner, 'group'),
        update(3, 'string sender', String(owner)), update(4, 'another chat', owner, 'private', 456),
        update(5, '/models'), update(6, '/model absent'), update(7, '/model gpt-test'),
        update(8, 'first'), update(9, 'second'), update(10, '/new'), update(11, 'fresh'));
    await bot.until(() => bot.sent.length === 7);
    bot.push(update(12, '/status'), update(13, '/help'), update(14, '/stop'), update(15, '/usage'));
    await bot.until(() => bot.sent.length === 11);
    assert.match(bot.sent[0], /gpt-test/);
    assert.match(bot.sent[1], /unavailable/);
    assert.match(bot.sent[2], /Model set/);
    assert.match(bot.sent[7], /ChatGPT is connected/);
    assert.match(bot.sent[8], /\/help/);
    assert.doesNotMatch(bot.sent[8], /\/usage/);
    assert.match(bot.sent[9], /No generation/);
    assert.equal(bot.sent[10], bot.sent[8]);
    assert.equal(bot.input.length, 3);
    assert.equal(bot.input[0].model, 'gpt-test');
    assert.deepEqual(bot.input[1].input.map(row => row.content), ['first', 'Answer to first', 'second']);
    assert.deepEqual(bot.input[2].input.map(row => row.content), ['fresh']);
    assert.equal(bot.input[2].model, 'gpt-test');
    assert.equal(bot.offsets.at(-1), 16);

    bot.push(update(8, 'replay'), update(16, 'next'));
    await bot.until(() => bot.sent.length === 12);
    assert.equal(bot.input.length, 4);
    assert.equal(bot.offsets.at(-1), 17);
});

test('serves Orin status only to the owner in private and bypasses inference', async t => {
    const report = 'Orin status\nServices\nDocker: active';
    let reads = 0;
    const bot = harness(t, async () => assert.fail('Unexpected inference'), [], async () => {
        reads++;
        return report;
    });
    bot.push(update(1, '/orin-status', 456), update(2, '/orin-status', owner, 'group'),
        update(3, '/orin-status'), update(4, '/orin_status'), update(5, '/orin-status extra'));
    await bot.until(() => bot.sent.length === 3);
    assert.deepEqual(bot.sent.slice(0, 2), [report, report]);
    assert.match(bot.sent[2], /\/orin-status/);
    assert.equal(reads, 2);
    assert.deepEqual(bot.store.context(bot.store.session().id, 'next'), [{ role: 'user', content: 'next' }]);
});

test('reads a fresh Orin status report and rejects unavailable or stale snapshots', async t => {
    const path = database(t);
    assert.match(await readOrinStatus(path), /unavailable/);
    writeFileSync(path, 'Orin status\nRAM: 3 GiB used\n');
    assert.equal(await readOrinStatus(path), 'Orin status\nRAM: 3 GiB used');
    symlinkSync(path, `${path}.link`);
    assert.match(await readOrinStatus(`${path}.link`), /unavailable/);
    utimesSync(path, 0, 0);
    assert.match(await readOrinStatus(path), /stale/);
    writeFileSync(path, 'x'.repeat(3501));
    assert.match(await readOrinStatus(path), /unavailable/);
});

test('streams, stops only the active generation and processes the queued prompt', async t => {
    const bot = harness(t, async ({ input, signal, onDelta }) => {
        if (input.at(-1).content !== 'slow') return { text: 'Final reply' };
        onDelta('');
        onDelta('Partial');
        await sleep(10_000, undefined, { signal });
    });
    bot.push(update(1, 'slow'));
    await bot.until(() => bot.sent[0] === 'Partial');
    bot.push(update(2, 'ignored', 456), update(3, 'queued'), update(4, '/stop', 456));
    await bot.until(() => bot.offsets.at(-1) === 5);
    assert.equal(bot.input[0].signal.aborted, false);
    bot.push(update(5, '/stop'));
    await bot.until(() => bot.sent.length === 2);
    assert.deepEqual(bot.sent, ['Generation stopped.', 'Final reply']);
    assert.equal(bot.input[0].signal.aborted, true);
    assert.deepEqual(bot.input[1].input, [{ role: 'user', content: 'queued' }]);
    assert.deepEqual(bot.store.context(bot.store.session().id, 'later').map(row => row.content),
        ['queued', 'Final reply', 'later']);
});

test('shutdown aborts generation and leaves queued work durable', async t => {
    const bot = harness(t, async ({ signal }) => {
        await sleep(10_000, undefined, { signal });
    });
    const started = once(bot.started, 'request');
    bot.push(update(1, 'active'), update(2, 'waiting'));
    await started;
    await bot.stop();
    assert.equal(bot.input[0].signal.aborted, true);
    assert.equal(bot.store.queueLength(), 1);
    assert.equal(bot.store.interruptedCount(), 1);
    assert.deepEqual(bot.sent, []);
    assert.deepEqual(bot.store.context(bot.store.session().id, 'later'), [{ role: 'user', content: 'later' }]);
});

test('recovers pending jobs and history while deduplicating interrupted work across reopen', t => {
    const path = database(t);
    let time = 10 * day;
    let store = openStore(path, owner, () => time);
    const session = store.session();
    store.setModel(session.id, 'gpt-test');
    store.ingest(100, 'prompt', 'First');
    store.complete(store.take(), store.session(), 'Answer');
    store.ingest(101, 'prompt', 'Interrupt me');
    store.take();
    store.ingest(102, 'prompt', 'Pending');
    assert.equal(store.offset(), 103);
    store.close();
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.throws(() => openStore(path, owner + 1), /different owner/);
    store = openStore(path, owner, () => time);
    t.after(() => store.close());
    assert.equal(store.offset(), 103);
    assert.equal(store.session().model, 'gpt-test');
    assert.equal(store.interruptedCount(), 1);
    store.ingest(101, 'prompt', 'Replay');
    assert.equal(store.offset(), 103);
    assert.equal(store.take().id, 102);
    assert.equal(store.take(), undefined);
    store.finish(102, 'cancelled');
    assert.deepEqual(store.context(session.id, 'Next').map(row => row.content), ['First', 'Answer', 'Next']);
    time += 365 * day;
    store.prune();
    assert.deepEqual(store.context(session.id, 'Next').map(row => row.content), ['First', 'Answer', 'Next']);
    time += 1;
    assert.deepEqual(store.context(session.id, 'Next').map(row => row.content), ['Next']);
    store.prune();
    assert.equal(store.offset(), undefined);
    assert.equal(store.interruptedCount(), 0);
    assert.deepEqual(store.context(session.id, 'Next').map(row => row.content), ['Next']);
    store.ingest(1, 'prompt', 'Reseeded');
    assert.equal(store.offset(), 2);
});

test('bounds the backlog and records one overflow notice', t => {
    const store = openStore(database(t), owner);
    t.after(() => store.close());
    for (let id = 1; id <= 50; id++) store.ingest(id, 'prompt', 'prompt');
    assert.equal(store.queueLength(), 9);
    for (let id = 1; id <= 8; id++) {
        const job = store.take();
        assert.equal(job.id, id);
        store.finish(job.id, 'done');
    }
    assert.equal(store.take().kind, 'busy');
    assert.equal(store.take(), undefined);
    assert.equal(store.offset(), 51);
});

test('backs off for network, server and 429 errors while polling', async t => {
    const bot = harness(t, async () => ({ text: 'OK' }), [
        new TelegramError(0), new TelegramError(503), new TelegramError(429, 6),
    ]);
    await bot.until(() => bot.offsets.length === 4);
    assert.deepEqual(bot.waits, [1000, 2000, 6000]);
    bot.push(update(1, 'hello'));
    await bot.until(() => bot.sent[0] === 'OK');
});

test('throttles writes, honors Telegram cooldown and sanitizes ambiguous network errors', async () => {
    const fakeResponse = (body, status = 200) => new Response(JSON.stringify(body), { status });
    const steps = [
        fakeResponse({ parameters: { retry_after: 3 } }, 429),
        fakeResponse({ ok: true, result: { message_id: 2 } }),
        fakeResponse({ description: 'Bad Request: message is not modified' }, 400),
    ];
    const waits = [];
    let time = 100;
    const client = telegramClient('fake-token', owner, {
        fetcher: async () => {
            if (steps.length) return steps.shift();
            throw new Error('secret URL and submitted message');
        },
        delay: async (ms) => { waits.push(ms); time += ms; },
        now: () => time,
    });
    const signal = new AbortController().signal;
    assert.equal(await client.send('hello', signal), 2);
    await client.edit(2, 'hello', signal);
    await assert.rejects(client.send('next', signal), { message: 'Telegram request failed', code: 0 });
    assert.deepEqual(waits, [3000, 1100, 1100]);
});

test('splits Unicode safely and reconciles a failed preview edit against the full final reply', async () => {
    const text = 'a'.repeat(4095) + '🧭' + '尾'.repeat(5000);
    const chunks = splitText(text);
    assert.equal(chunks.join(''), text);
    assert.ok(chunks.every(chunk => chunk.length <= 4096 && !/[\uD800-\uDBFF]$/.test(chunk)));
    const writes = [];
    const sent = new EventEmitter();
    const transport = {
        async send(text) { writes.push(text); sent.emit('update'); return writes.length; },
        async edit() { throw new TelegramError(400); },
    };
    const signal = new AbortController().signal;
    const reply = streamingReply(transport, signal, { interval: 1 });
    const preview = once(sent, 'update');
    reply.delta('Preview');
    await preview;
    await reply.finish(text, signal);
    assert.deepEqual(writes, ['Preview', ...chunks]);
});

test('maps SDK reauth, sharing status and usage limits without exposing account metadata', async () => {
    const sdk = {
        getSession: async () => ({ status: 'reauth_required', identity: { email: 'private' } }),
        streamResponse: async () => { throw new Error('private SDK diagnostics'); },
    };
    const provider = makeProvider(sdk);
    assert.equal(await provider.status(), 'sign-in');
    await assert.rejects(provider.generate({}), { message: 'sign-in' });
    sdk.getSession = async () => ({ status: 'connected', sharing: false });
    assert.equal(await provider.status(), 'sharing');
    sdk.streamResponse = async () => {
        throw Object.assign(new Error('private SDK diagnostics'), { code: 'subscription_sharing_usage_limit_exceeded' });
    };
    await assert.rejects(provider.generate({}), { message: 'usage-limit' });
});
