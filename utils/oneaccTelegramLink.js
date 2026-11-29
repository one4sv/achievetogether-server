import { randomBytes, createHash } from 'node:crypto';
import bcrypt from 'bcrypt';
import { createTelegramAuthorization } from './oneaccTelegram.js';
import { exchangeTelegramCode } from './oneaccTelegramExchange.js';

const hash = value => createHash('sha256').update(value).digest('hex');
const random = () => randomBytes(32).toString('base64url');
const validToken = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);

// Must be called only after the existing AT middleware authenticated the session.
// The oneAcc-origin browser binding must be set by a trusted, one-time cross-domain handoff.
// This service does not itself expose an HTTP route or issue a login session.
export async function beginTelegramLink(db, { userId, sessionId, password, browserToken, now = Date.now() }) {
    if (!userId || !sessionId || !validToken(browserToken) ||
        typeof password !== 'string' || !password || password.length > 256) throw new Error('Reauthentication required');
    const { data: user, error } = await db.from('users')
        .select('id,pass,auth_version,deletion_requested_at').eq('id', userId).maybeSingle();
    if (error || !user || user.deletion_requested_at || !(await bcrypt.compare(password, user.pass))) {
        throw new Error('Reauthentication required');
    }
    const { data: session, error: sessionError } = await db.from('at_user_sessions')
        .select('id').eq('id', sessionId).eq('user_id', userId)
        .is('revoked_at', null).gt('expires_at', new Date(now).toISOString()).maybeSingle();
    if (sessionError || !session) throw new Error('Reauthentication required');
    const a = createTelegramAuthorization(now);
    const { error: insertError } = await db.from('oneacc_telegram_transactions').insert({
        state_hash: hash(a.state), browser_hash: hash(browserToken),
        nonce: a.nonce, verifier: a.verifier, at_user_id: userId,
        at_session_id: sessionId, auth_version: user.auth_version,
        created_at: new Date(now).toISOString(), expires_at: new Date(a.expiresAt).toISOString()
    });
    if (insertError) throw new Error('Cannot start Telegram link');
    return { url: a.url };
}

export function newBrowserBinding() { return random(); }

export async function completeTelegramLink(db, { state, browserToken, code, secret, now = Date.now(), exchange = exchangeTelegramCode }) {
    if (!validToken(state) || !validToken(browserToken) || !code || !secret) throw new Error('Invalid Telegram transaction');
    const stateHash = hash(state);
    const browserHash = hash(browserToken);
    // Conditional update is atomic: only one callback can claim the transaction.
    const { data: tx, error } = await db.from('oneacc_telegram_transactions')
        .update({ used_at: new Date(now).toISOString() })
        .eq('state_hash', stateHash).eq('browser_hash', browserHash)
        .is('used_at', null).gt('expires_at', new Date(now).toISOString())
        .select('nonce,verifier').maybeSingle();
    if (error || !tx) throw new Error('Invalid or expired Telegram transaction');
    const identity = await exchange({ code, verifier: tx.verifier, nonce: tx.nonce, secret, now });
    const { data, error: linkError } = await db.rpc('oneacc_finish_telegram_link', {
        p_state_hash: stateHash, p_browser_hash: browserHash,
        p_subject: identity.subject, p_phone: identity.phone
    });
    if (linkError || !data) throw new Error('Cannot link Telegram identity');
    return { accountId: data };
}
