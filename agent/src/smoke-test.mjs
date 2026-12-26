import { chatgpt } from './auth.mjs';

const model = process.argv[2] ?? 'gpt-6.2-sol';
const start = performance.now();

const result = await chatgpt.streamResponse({
    model,
    input: 'Explain the significance of 42 in one sentence.',
    onDelta: delta => process.stdout.write(delta),
});

console.log(
    `\n\nelapsed: ${((performance.now() - start) / 1000).toFixed(2)}s`
);
