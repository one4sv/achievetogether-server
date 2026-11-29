import { randomBytes, randomUUID, randomInt, createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const hashToken = value => createHash('sha256').update(value).digest('hex');
export const newBrowserToken = () => randomBytes(32).toString('base64url');
export const isBrowserToken = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
export const isChallengeId = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
export function normalizePhone(value) {
    if (typeof value !== 'string' || value.length > 40 || !/^\+?[0-9 ()-]+$/.test(value)) return null;
    const phone = '+' + value.replace(/[^0-9]/g,'');
    return /^\+[1-9][0-9]{7,14}$/.test(phone) ? phone : null;
}
export function codeHash(secret,id,code) {
    if (typeof secret !== 'string' || Buffer.byteLength(secret)<32 ||
        !isChallengeId(id) || typeof code !== 'string' || !/^\d{6}$/.test(code)) throw new Error('Invalid OTP input');
    return createHmac('sha256',secret).update('oneacc:phone:v1:'+id+':'+code).digest('hex');
}
export function newPhoneChallenge(phone,browserToken) {
    const normalized = normalizePhone(phone);
    if (!normalized || !isBrowserToken(browserToken)) throw new Error('Invalid phone verification request');
    const id=randomUUID(), start=newBrowserToken();
    return { id, start, phone:normalized, startHash:hashToken(start), browserHash:hashToken(browserToken),
        url:'https://t.me/oneAcc_bot?start='+start };
}
export function generateCode() { return String(randomInt(0,1000000)).padStart(6,'0'); }
export function validWebhookSecret(expected,received) {
    if (typeof expected !== 'string' || expected.length<32 || typeof received !== 'string' || received.length>256) return false;
    const a=Buffer.from(expected),b=Buffer.from(received);
    return a.length===b.length && timingSafeEqual(a,b);
}
export function parsePrivateUpdate(update) {
    const m=update?.message;
    if (!m || m.chat?.type!=='private' || m.from?.is_bot!==false ||
        !Number.isSafeInteger(m.from?.id) || m.from.id<=0 || m.chat.id!==m.from.id ||
        m.forward_origin || m.is_automatic_forward || m.via_bot || m.sender_chat) return null;
    const start=typeof m.text==='string' && m.text.match(/^\/start ([A-Za-z0-9_-]{43})$/);
    if (start) return {kind:'start',userId:m.from.id,start:start[1]};
    const phone=normalizePhone(m.contact?.phone_number);
    if (phone && m.contact.user_id===m.from.id) return {kind:'contact',userId:m.from.id,phone};
    return null;
}
