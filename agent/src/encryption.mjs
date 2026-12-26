import {
    randomBytes,
    createCipheriv,
    createDecipheriv,
} from 'node:crypto';

import { readFileSync } from 'node:fs';

export function createEncryption(
    keyPath = '/run/secrets/agent-key'
) {
    function readKey() {
        const key = readFileSync(keyPath);

        if (key.length !== 32) {
            throw new Error('Invalid encryption key');
        }

        return key;
    }

    return {
        id: 'tpm-aes-256-gcm-v1',

        isAvailable() {
            try {
                const key = readKey();
                key.fill(0);
                return true;
            } catch {
                return false;
            }
        },

        encrypt(plaintext) {
            const key = readKey();

            try {
                const iv = randomBytes(12);
                const cipher = createCipheriv(
                    'aes-256-gcm', key, iv
                );

                const ciphertext = Buffer.concat([
                    cipher.update(plaintext, 'utf8'),
                    cipher.final(),
                ]);

                return Buffer.concat([
                    iv,
                    cipher.getAuthTag(),
                    ciphertext,
                ]);
            } finally {
                key.fill(0);
            }
        },

        decrypt(data) {
            const key = readKey();

            try {
                const buf = Buffer.from(data);

                if (buf.length < 28) {
                    throw new Error('Invalid ciphertext');
                }

                const decipher = createDecipheriv(
                    'aes-256-gcm',
                    key,
                    buf.subarray(0, 12)
                );

                decipher.setAuthTag(
                    buf.subarray(12, 28)
                );

                return Buffer.concat([
                    decipher.update(buf.subarray(28)),
                    decipher.final(),
                ]).toString('utf8');
            } finally {
                key.fill(0);
            }
        },
    };
}
