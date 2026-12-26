import { createChatGPT } from
    '../vendor/siwc/packages/local/dist/index.js';

import { createEncryption } from './encryption.mjs';

export const chatgpt = createChatGPT({
    appName: 'Orin Personal Agent',
    appId: 'orin-personal-agent',
    redirectPort: 18765,
    storageDir: '/app/data/auth',
    credentialEncryption: createEncryption(),

    openBrowser(url) {
        console.log('\nOpen this URL on your laptop:\n');
        console.log(url);
        console.log('\nWaiting for authorization...\n');
    },
});
