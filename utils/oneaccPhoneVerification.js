import { codeHash, newPhoneChallenge, generateCode, hashToken, isBrowserToken, isChallengeId,
    parsePrivateUpdate, validWebhookSecret } from './oneaccPhoneCodes.js';

async function rpc(db,name,args) {
    const {data,error}=await db.rpc(name,args);
    if(error) throw new Error('oneAcc verification storage unavailable');
    return data;
}
// Browser binding MUST come from a server-set HttpOnly cookie. Apply IP/browser throttling before calling.
export async function beginPhoneVerification(db,{phone,browserToken}) {
    const c=newPhoneChallenge(phone,browserToken);
    const ok=await rpc(db,'oneacc_begin_phone_challenge',{p_id:c.id,p_phone:c.phone,p_start:c.startHash,p_browser:c.browserHash});
    if(!ok) return {success:false,retryLater:true};
    return {success:true,id:c.id,url:c.url};
}
export async function verifyPhoneCode(db,{id,browserToken,code,secret}) {
    if(!isChallengeId(id)||!isBrowserToken(browserToken)||typeof code!=='string'||!/^\d{6}$/.test(code)) return false;
    return await rpc(db,'oneacc_verify_phone_code',{p_id:id,p_browser:hashToken(browserToken),p_hash:codeHash(secret,id,code)})===true;
}
// Do not log URLs, provider response bodies, tokens or codes.
export async function sendBotMessage(token,chatId,message,fetchImpl=globalThis.fetch) {
    if(typeof token!=='string'||!/^\d+:[A-Za-z0-9_-]+$/.test(token)||!Number.isSafeInteger(chatId)||chatId<=0)
        throw new Error('Telegram delivery unavailable');
    try {
        const res=await fetchImpl('https://api.telegram.org/bot'+token+'/sendMessage',{
            method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),
            headers:{'Content-Type':'application/json'},
            body:JSON.stringify({chat_id:chatId,...message,protect_content:true,allow_paid_broadcast:false})
        });
        if(!res.ok || (await res.json()).ok!==true) throw new Error();
    } catch { throw new Error('Telegram delivery unavailable'); }
}
export async function handlePhoneBotUpdate(db,{update,receivedSecret,webhookSecret,otpSecret,send}) {
    if(!validWebhookSecret(webhookSecret,receivedSecret)) return {status:403};
    const e=parsePrivateUpdate(update);
    if(!e) return {status:200};
    if(e.kind==='start'){
        const ok=await rpc(db,'oneacc_claim_phone_challenge',{p_start:hashToken(e.start),p_tg:e.userId});
        await send(e.userId,ok ? {text:'oneAcc: подтвердите свой номер телефона для начатой регистрации.',
            reply_markup:{keyboard:[[{text:'Подтвердить номер',request_contact:true}]],resize_keyboard:true,one_time_keyboard:true}}
            : {text:'Ссылка недействительна или истекла. Откройте новую ссылку из приложения.'});
        return {status:200};
    }
    const {data,error}=await db.from('oneacc_phone_challenges').select('id')
        .eq('telegram_user_id',e.userId).eq('phone_e164',e.phone)
        .is('verified_at',null).is('canceled_at',null).gt('expires_at',new Date().toISOString())
        .order('created_at',{ascending:false}).limit(1).maybeSingle();
    if(error) throw new Error('oneAcc verification storage unavailable');
    if(!data) {
        await send(e.userId,{text:'Номер не совпадает с активной заявкой. Проверьте номер в приложении.'});
        return {status:200};
    }
    const code=generateCode();
    const issued=await rpc(db,'oneacc_issue_phone_code',{p_id:data.id,p_tg:e.userId,p_phone:e.phone,p_hash:codeHash(otpSecret,data.id,code)});
    if(!issued) {
        await send(e.userId,{text:'Код уже отправлен или исчерпан лимит. Повторите позже либо начните новую заявку.'});
        return {status:200};
    }
    await send(e.userId,{text:'Код подтверждения oneAcc: '+code+'\nДействует до 5 минут. Никому не сообщайте этот код.',
        reply_markup:{remove_keyboard:true}});
    return {status:200};
}
