import { randomBytes, createHash, createPublicKey, verify } from 'node:crypto';

const issuer = 'https://oauth.telegram.org';
const callback = 'https://oneacc.vercel.app/api/auth/telegram/callback';
const clientId = '9296196168';
const ttl = 600;

function randomToken() {
    return randomBytes(32).toString('base64url');
}

export function createTelegramAuthorization(now = Date.now()) {
    const state = randomToken();
    const nonce = randomToken();
    const verifier = randomToken();
    const url = new URL(issuer + '/auth');
    url.search = new URLSearchParams({
        client_id: clientId, redirect_uri: callback, response_type: 'code',
        scope: 'openid profile phone', state, nonce,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256'
    }).toString();
    return { url: url.toString(), state, nonce, verifier, expiresAt: now + ttl * 1000 };
}

export function validateTelegramIdToken(token, keys, { nonce, now = Date.now() } = {}) {
    if (typeof token !== 'string' || token.length > 20000 || typeof nonce !== 'string' || !nonce) {
        throw new Error('Invalid token or missing expected nonce');
    }
    const parts = token.split('.');
    if (parts.length !== 3 || parts.some(p => !/^[A-Za-z0-9_-]+$/.test(p))) throw new Error('Invalid JWT');
    const [h, p, s] = parts;
    const header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
    if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) throw new Error('Unsupported signing key');
    if (!Array.isArray(keys)) throw new Error('Invalid key set');
    const matching = keys.filter(k => k.kid === header.kid && k.kty === 'RSA' &&
        (!k.alg || k.alg === 'RS256') && (!k.use || k.use === 'sig'));
    if (matching.length !== 1) throw new Error('Unknown signing key');
    const key = createPublicKey({ key: matching[0], format: 'jwk' });
    if (!verify('RSA-SHA256', Buffer.from(h + '.' + p), key, Buffer.from(s, 'base64url'))) throw new Error('Invalid signature');
    const claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
    const seconds = Math.floor(now / 1000);
    if (claims.iss !== issuer || claims.aud !== clientId || (claims.azp !== undefined && claims.azp !== clientId) ||
        typeof claims.sub !== 'string' || !claims.sub || claims.nonce !== nonce ||
        !Number.isSafeInteger(claims.exp) || claims.exp <= seconds ||
        !Number.isSafeInteger(claims.iat) || claims.iat > seconds + 30 ||
        claims.iat < seconds - ttl ||
        (claims.nbf !== undefined && (!Number.isSafeInteger(claims.nbf) || claims.nbf > seconds))) {
        throw new Error('Invalid Telegram claims');
    }
    const raw = claims.phone_number;
    const phone = typeof raw === 'string' && /^\+?[1-9][0-9]{7,14}$/.test(raw)
        ? '+' + raw.replace(/^\+/, '') : null;
    if (!phone || claims.phone_number_verified !== true) throw new Error('Verified phone required');
    return { subject: claims.sub, phone };
}
