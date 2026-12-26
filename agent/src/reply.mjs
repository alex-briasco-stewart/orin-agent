const limit = 4096;

function boundary(text, end) {
    const last = text.charCodeAt(end - 1);
    return end < text.length && last >= 0xd800 && last <= 0xdbff ? end - 1 : end;
}

export function splitText(text) {
    const chunks = [];
    for (let start = 0; start < text.length; ) {
        const end = boundary(text, start + limit);
        const chunk = text.slice(start, end);
        if (chunk.trim()) chunks.push(chunk);
        start = end;
    }
    return chunks;
}

export async function sendText(transport, text, signal) {
    for (const part of splitText(text)) await transport.send(part, signal);
}

export function streamingReply(transport, signal, { interval = 1500, onError = () => {} } = {}) {
    let preview = '';
    let lastSent;
    let messageId;
    let timer;
    let write;
    let closed = false;
    let previewFailed = false;

    async function update(text, writeSignal) {
        if (text === lastSent) return;
        if (messageId === undefined) messageId = await transport.send(text, writeSignal);
        else await transport.edit(messageId, text, writeSignal);
        lastSent = text;
    }

    function visiblePreview() {
        return preview.slice(0, boundary(preview, limit)).replace(/[\ud800-\udbff]$/, '');
    }

    function schedule() {
        const text = visiblePreview();
        if (closed || previewFailed || timer || write || !text.trim() || text === lastSent) return;
        timer = setTimeout(() => {
            timer = undefined;
            write = update(visiblePreview(), signal).catch(() => {
                previewFailed = true;
                if (!signal.aborted) onError();
            }).finally(() => {
                write = undefined;
                schedule();
            });
        }, interval);
    }

    return {
        delta(text) {
            if (closed || signal.aborted || typeof text !== 'string' || !text || preview.length >= limit + 1) return;
            preview = (preview + text).slice(0, limit + 1);
            schedule();
        },
        async finish(text, finalSignal) {
            closed = true;
            clearTimeout(timer);
            await write;
            const [first, ...rest] = splitText(text);
            try {
                await update(first, finalSignal);
            } catch (error) {
                if (finalSignal.aborted || messageId === undefined || error.code !== 400) throw error;
                onError();
                await transport.send(first, finalSignal);
            }
            for (const part of rest) await transport.send(part, finalSignal);
        },
    };
}
