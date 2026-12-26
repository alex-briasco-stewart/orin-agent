import { chatgpt } from './auth.mjs';

let session = await chatgpt.getSession();

if (session.status !== 'connected' || !session.sharing) {
    session = await chatgpt.signIn();
}

console.log(session);

if (!session.sharing) {
    throw new Error('Token sharing is not enabled');
}

console.log(await chatgpt.listModels());
