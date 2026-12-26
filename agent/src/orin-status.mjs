import { open } from 'node:fs/promises';
import { constants } from 'node:fs';

const maxBytes = 3500;
const maxAge = 3 * 60_000;
const unavailable = 'Orin status is unavailable. Check the host status collector and its mount.';

export async function readOrinStatus(path = '/run/orin-agent-status/report.txt', now = Date.now) {
    let file;
    try {
        file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const stat = await file.stat();
        if (!stat.isFile() || !stat.size || stat.size > maxBytes) return unavailable;
        const age = now() - stat.mtimeMs;
        if (age > maxAge || age < -60_000) {
            return 'Orin status is stale. Check orin-agent-status.timer on the host.';
        }
        const buffer = Buffer.alloc(stat.size);
        const { bytesRead } = await file.read(buffer);
        if (bytesRead !== stat.size) return unavailable;
        const report = buffer.toString('utf8').trim();
        return report || unavailable;
    } catch {
        return unavailable;
    } finally {
        await file?.close().catch(() => {});
    }
}
