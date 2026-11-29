import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exchangeTelegramCode } from '../utils/oneaccTelegramExchange.js';
import { generateKeyPairSync, sign } from 'node:crypto';

test('server code exchange uses fixed Telegram endpoints, basic auth, PKCE and verifies signed claims', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const now = Date.now(), iat = Math.floor(now/1000);
    const nonce = 'test-nonce';
    const header = { alg:'RS256', kid:'one' };
    const payload = { iss:'https://oauth.telegram.org', aud:'9296196168', sub:'test-sub',
        nonce, iat, exp:iat+120, phone_number:'79990000000', phone_number_verified:true };
    const body = [header,payload].map(v => Buffer.from(JSON.stringify(v)).toString('base64url')).join('.');
    const token = body + '.' + sign('RSA-SHA256', Buffer.from(body), privateKey).toString('base64url');
    const calls = [];
    const result = await exchangeTelegramCode({ code:'example-code', verifier:'A'.repeat(43), nonce, secret:'fake-test-secret', now,
        fetchImpl: async (url, init) => {
            calls.push(url);
            if (url.endsWith('/token')) {
                assert.equal(init.headers.Authorization, 'Basic '+Buffer.from('9296196168:fake-test-secret').toString('base64'));
                assert.equal(init.body.get('code_verifier'),'A'.repeat(43));
                assert.equal(init.body.get('redirect_uri'),'https://oneacc.vercel.app/api/auth/telegram/callback');
                assert.equal(init.redirect,'error');
                return {ok:true,json:async()=>({id_token:token})};
            }
            return {ok:true,json:async()=>({keys:[{...publicKey.export({format:'jwk'}),kid:'one'}]})};
        }
    });
    assert.deepEqual(calls,['https://oauth.telegram.org/token','https://oauth.telegram.org/.well-known/jwks.json']);
    assert.deepEqual(result,{subject:'test-sub',phone:'+79990000000'});
});
test('failed token exchange never retrieves keys or exposes provider error', async () => {
    let calls=0;
    await assert.rejects(exchangeTelegramCode({code:'code',verifier:'A'.repeat(43),nonce:'nonce',secret:'fake',
        fetchImpl:async()=>{calls++;return {ok:false};}}), /exchange failed/);
    assert.equal(calls,1);
});
