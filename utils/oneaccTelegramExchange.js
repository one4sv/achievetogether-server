import { validateTelegramIdToken } from './oneaccTelegram.js';

const origin = 'https://oauth.telegram.org';
const clientId = '9296196168';
const callback = 'https://oneacc.vercel.app/api/auth/telegram/callback';

export async function exchangeTelegramCode({ code, verifier, nonce, secret, fetchImpl = globalThis.fetch, now = Date.now() }) {
    if (typeof code !== 'string' || !code || code.length > 4096 ||
        typeof verifier !== 'string' || !/^[A-Za-z0-9_-]{43,128}$/.test(verifier) ||
        typeof secret !== 'string' || !secret) throw new Error('Invalid Telegram exchange');
    const response = await fetchImpl(origin + '/token', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Authorization: 'Basic ' + Buffer.from(clientId + ':' + secret).toString('base64')
        },
        body: new URLSearchParams({
            grant_type: 'authorization_code', code, redirect_uri: callback,
            client_id: clientId, code_verifier: verifier
        })
    });
    if (!response.ok) throw new Error('Telegram token exchange failed');
    const { id_token } = await response.json();
    const jwks = await fetchImpl(origin + '/.well-known/jwks.json', {
        redirect: 'error', signal: AbortSignal.timeout(10000)
    });
    if (!jwks.ok) throw new Error('Telegram key fetch failed');
    const { keys } = await jwks.json();
    return validateTelegramIdToken(id_token, keys, { nonce, now });
}
