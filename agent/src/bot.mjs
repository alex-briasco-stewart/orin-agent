import { setTimeout as sleep } from 'node:timers/promises';
import { authorizedJob, isTransient, retryDelay, TelegramError } from './telegram.mjs';
import { sendText, streamingReply } from './reply.mjs';

export async function runBot({
    store, service, transport, owner, shutdown, onPoll = () => {}, log = () => {},
    delay = sleep, now = Date.now, streamInterval,
}) {
    const failed = new AbortController();
    const signal = AbortSignal.any([shutdown, failed.signal]);
    let generation;
    let worker;
    let fatal;
    let nextPrune = now() + 3_600_000;

    async function handle(job) {
        if (job.kind !== 'prompt') {
            const text = await service.command(job, AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
            await sendText(transport, text, signal);
            store.finish(job.id, 'done');
            return;
        }

        generation = new AbortController();
        const requestSignal = AbortSignal.any([signal, generation.signal, AbortSignal.timeout(180_000)]);
        const reply = streamingReply(transport, requestSignal, {
            interval: streamInterval,
            onError: () => log('Telegram preview delivery failed.'),
        });
        const result = await service.generate(job, requestSignal, reply.delta).finally(() => { generation = undefined; });
        // Also close any pending preview timer when shutting down.
        await reply.finish(result.text, signal);
        signal.throwIfAborted();
        if (result.state === 'done') store.complete(job, result.session, result.text);
        else store.finish(job.id, result.state);
    }

    function startWorker() {
        if (worker || signal.aborted) return;
        // An empty drain must not leave a worker promise that masks a new job.
        const first = store.take();
        if (!first) return;
        worker = (async () => {
            let job = first;
            while (job && !signal.aborted) {
                try {
                    await handle(job);
                } catch (error) {
                    if (signal.aborted) {
                        store.finish(job.id, 'interrupted');
                        return;
                    }
                    if (!(error instanceof TelegramError)) throw error;
                    store.finish(job.id, 'failed');
                    log('Telegram reply delivery failed.');
                }
                if (!signal.aborted) job = store.take();
            }
        })().catch(error => {
            fatal = error;
            failed.abort();
        }).finally(() => {
            worker = undefined;
            try {
                startWorker();
            } catch (error) {
                fatal = error;
                failed.abort();
            }
        });
    }

    let attempts = 0;
    try {
        startWorker();
        while (!signal.aborted) {
            let updates;
            try {
                updates = await transport.poll(store.offset(), signal);
            } catch (error) {
                if (signal.aborted) break;
                if (!isTransient(error)) throw error;
                if (attempts === 0) log('Telegram polling interrupted. Retrying.');
                const wait = retryDelay(error, attempts++);
                // Split long cooldowns so timers stay within the platform range.
                for (let remaining = wait; remaining > 0; remaining -= 60_000) {
                    await delay(Math.min(remaining, 60_000), undefined, { signal });
                }
                continue;
            }
            attempts = 0;
            signal.throwIfAborted();
            onPoll();
            if (now() >= nextPrune) {
                store.prune();
                nextPrune = now() + 3_600_000;
            }
            const valid = updates.filter(update => Number.isSafeInteger(update?.update_id) && update.update_id >= 0);
            for (const update of valid.sort((first, second) => first.update_id - second.update_id)) {
                const job = authorizedJob(update, owner);
                const stop = store.ingest(update.update_id, job?.kind, job?.body, Boolean(generation && !generation.signal.aborted));
                if (stop) generation.abort();
                startWorker();
            }
        }
    } catch (error) {
        if (!signal.aborted) throw error;
    } finally {
        failed.abort();
        await worker;
    }
    if (fatal) throw fatal;
}
