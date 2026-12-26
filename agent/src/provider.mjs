// Keep the SDK's account data and diagnostics inside the adapter.
export function makeProvider(sdk) {
    async function status() {
        const session = await sdk.getSession();
        if (session.status !== 'connected') return 'sign-in';
        return session.sharing ? 'ready' : 'sharing';
    }

    async function call(action) {
        try {
            return await action();
        } catch (error) {
            if (error.code === 'sharing_not_enabled') throw new Error('sharing');
            if (error.code === 'subscription_sharing_usage_limit_exceeded') throw new Error('usage-limit');
            if (error.code === 'sign_in_required' || await status() === 'sign-in') throw new Error('sign-in');
            if (error.code === 'model_not_found') throw new Error('model');
            throw new Error('provider');
        }
    }

    return {
        status,
        listModels: (signal) => call(async () => (await sdk.listModels({ signal })).map(model => model.slug)),
        generate: (options) => call(() => sdk.streamResponse(options)),
    };
}
