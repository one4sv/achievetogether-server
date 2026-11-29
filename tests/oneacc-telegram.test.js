import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import { createTelegramAuthorization, validateTelegramIdToken } from '../utils/oneaccTelegram.js';

const now = 1795930000000;
const nonce = 'test-nonce';
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256', use: 'sig' };
const base = {
    iss: 'https://oauth.telegram.org', aud: '9296196168', sub: 'telegram-subject',
    nonce, iat: now / 1000, exp: now / 1000 + 120, phone_number: '79990000000', phone_number_verified: true
};
const encode = x => Buffer.from(JSON.stringify(x)).toString('base64url');
function token(overrides = {}, header = {}) {
    const body = encode({ alg: 'RS256', kid: 'test-key', ...header }) + '.' + encode({ ...base, ...overrides });
    return body + '.' + sign('RSA-SHA256', Buffer.from(body), privateKey).toString('base64url');
}
const validate = t => validateTelegramIdToken(t, [jwk], { nonce, now });
test('PKCE S256 and random state/nonce', () => {
    const a = createTelegramAuthorization(now);
    const b = createTelegramAuthorization(now);
    const u = new URL(a.url);
    assert.equal(u.origin, 'https://oauth.telegram.org');
    assert.equal(u.pathname, '/auth');
    assert.equal(u.searchParams.get('redirect_uri'), 'https://oneacc.vercel.app/api/auth/telegram/callback');
    assert.equal(u.searchParams.get('scope'), 'openid profile phone');
    assert.equal(u.searchParams.get('state'), a.state);
    assert.equal(u.searchParams.get('nonce'), a.nonce);
    assert.equal(u.searchParams.get('code_challenge'), createHash('sha256').update(a.verifier).digest('base64url'));
    assert.notEqual(a.state, b.state);
    assert.notEqual(a.nonce, b.nonce);
});
test('valid signed phone', () => assert.deepEqual(validate(token()), { subject: 'telegram-subject', phone: '+79990000000' }));
test('wrong issuer, audience, nonce, expiry, unverified or missing phone are rejected', () => {
    for (const patch of [
        { iss: 'https://example.com' }, { aud: 'wrong' }, { nonce: 'wrong' },
        { exp: now / 1000 }, { iat: now / 1000 - 601 },
        { phone_number_verified: false }, { phone_number: undefined }, { phone_number: 'invalid' }
    ]) assert.throws(() => validate(token(patch)));
});
test('unknown key, non-RS256 and tampered payload are rejected', () => {
    assert.throws(() => validate(token({}, { kid: 'unknown' })));
    assert.throws(() => validate(token({}, { alg: 'none' })));
    const [h, , s] = token().split('.');
    assert.throws(() => validate(h + '.' + encode({ ...base, sub: 'attacker' }) + '.' + s));
});
