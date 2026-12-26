import { readOrinStatus } from './orin-status.mjs';

const help = [
    'Send a text message to ask ChatGPT.',
    '/new — start a fresh conversation',
    '/model <slug> — choose a model',
    '/models — list available models',
    '/status — show connection and queue status',
    '/orin-status — show Orin machine and service health',
    '/stop — cancel the active generation',
    '/help — show this help',
].join('\n');

const usageLink = 'https://chatgpt.com/settings/usage';

const connectionMessages = {
    'sign-in': 'ChatGPT needs sign-in. Run the manual login procedure on the Orin, then retry.',
    sharing: 'Enable subscription sharing in ChatGPT, then retry.',
};

function providerMessage(error) {
    if (Object.hasOwn(connectionMessages, error.message)) return connectionMessages[error.message];
    if (error.message === 'model') return 'The current model is unavailable. Use /models and /model <slug>.';
    if (error.message === 'usage-limit') return `A ChatGPT sharing limit was reached. Check your plan and app limits: ${usageLink}`;
    return 'ChatGPT could not complete the request. Please try again.';
}

export function conversationService(store, provider, orinStatus = readOrinStatus) {
    return {
        async command(job, signal) {
            const session = store.session();
            switch (job.kind) {
                case 'help': return help;
                case 'busy': return 'The queue filled up. Some messages were skipped. Please resend them.';
                case 'stop': return 'No generation was active when /stop arrived.';
                case 'new':
                    store.newSession(session.model);
                    return 'Started a new conversation.';
                case 'orin-status': return orinStatus();
                case 'status': {
                    const status = await provider.status();
                    const connection = connectionMessages[status] ?? 'ChatGPT is connected.';
                    return [
                        connection,
                        `Model: ${session.model}`,
                        `Queued: ${store.queueLength()}`,
                        `Requests interrupted by restart in the past two days: ${store.interruptedCount()}`,
                    ].join('\n');
                }
                case 'model':
                case 'models': {
                    if (job.kind === 'model' && !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/.test(job.body)) {
                        return 'Usage: /model <slug>. Use /models to see the choices.';
                    }
                    let models;
                    try {
                        models = [...new Set(await provider.listModels(signal))].sort();
                    } catch (error) {
                        signal.throwIfAborted();
                        return providerMessage(error);
                    }
                    signal.throwIfAborted();
                    if (job.kind === 'models') return models.join('\n') || 'No models are currently available.';
                    if (!models.includes(job.body)) return 'That model is unavailable. Use /models to see the choices.';
                    store.setModel(session.id, job.body);
                    return `Model set to ${job.body}.`;
                }
                default: throw new Error('Unknown job type');
            }
        },
        async generate(job, signal, onDelta) {
            const session = store.session();
            const input = store.context(session.id, job.body);
            try {
                const result = await provider.generate({ model: session.model, input, signal, onDelta });
                signal.throwIfAborted();
                if (result.text?.trim()) return { state: 'done', text: result.text, session };
                return { state: 'failed', text: 'ChatGPT returned an empty reply.' };
            } catch (error) {
                if (signal.aborted) {
                    return signal.reason?.name === 'TimeoutError'
                        ? { state: 'failed', text: 'Generation timed out. Please try again.' }
                        : { state: 'cancelled', text: 'Generation stopped.' };
                }
                return { state: 'failed', text: providerMessage(error) };
            }
        },
    };
}
