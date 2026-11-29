import {test} from 'node:test';
import assert from 'node:assert/strict';
import {normalizePhone,newBrowserToken,newPhoneChallenge,codeHash,generateCode,parsePrivateUpdate,validWebhookSecret} from '../utils/oneaccPhoneCodes.js';
import {sendBotMessage,handlePhoneBotUpdate,verifyPhoneCode} from '../utils/oneaccPhoneVerification.js';
const secret='test-secret-'.repeat(4),browser=newBrowserToken();
const challenge=newPhoneChallenge('+7 (999) 000-00-00',browser);
const own={chat:{type:'private',id:42},from:{id:42,is_bot:false}};
test('normalize and bind unique challenge to browser',()=>{
    assert.equal(normalizePhone('+7 (999) 000-00-00'),'+79990000000');
    assert.equal(normalizePhone('00000000000'),null);
    assert.equal(normalizePhone('7abc9990000000'),null);
    assert.notEqual(challenge.start,newPhoneChallenge(challenge.phone,browser).start);
    assert.match(challenge.url,/^https:\/\/t\.me\/oneAcc_bot\?start=[A-Za-z0-9_-]{43}$/);
    assert.notEqual(challenge.startHash,challenge.start);
});
test('code hash is purpose and challenge bound',()=>{
    assert.match(generateCode(),/^\d{6}$/);
    assert.notEqual(codeHash(secret,challenge.id,'123456'),codeHash(secret,challenge.id,'123457'));
    assert.notEqual(codeHash(secret,challenge.id,'123456'),codeHash(secret,newPhoneChallenge(challenge.phone,browser).id,'123456'));
    assert.throws(()=>codeHash('short',challenge.id,'123456'));
});
test('accept own private contact, refuse forwarded or mismatched contacts',()=>{
    const contact={user_id:42,phone_number:'79990000000'};
    assert.deepEqual(parsePrivateUpdate({message:{...own,contact}}),{kind:'contact',userId:42,phone:'+79990000000'});
    assert.equal(parsePrivateUpdate({message:{...own,contact:{...contact,user_id:43}}}),null);
    assert.equal(parsePrivateUpdate({message:{...own,contact,forward_origin:{type:'user'}}}),null);
    assert.equal(parsePrivateUpdate({message:{...own,chat:{type:'group',id:42},contact}}),null);
    assert.equal(parsePrivateUpdate({message:{...own,contact:{phone_number:'79990000000'}}}),null);
});
test('webhook rejects bad secret before storage and delivery',async()=>{
    assert.equal(validWebhookSecret(secret,'wrong'),false);
    const result=await handlePhoneBotUpdate(null,{update:{message:own},receivedSecret:'wrong',webhookSecret:secret});
    assert.deepEqual(result,{status:403});
});
test('bot delivery is free-mode and does not follow redirects',async()=>{
    await sendBotMessage('123:fake',42,{text:'test'},async(url,init)=>{
        assert.equal(url,'https://api.telegram.org/bot123:fake/sendMessage');
        assert.equal(init.redirect,'error');
        assert.equal(JSON.parse(init.body).allow_paid_broadcast,false);
        return {ok:true,json:async()=>({ok:true})};
    });
});
test('verification submits only hashes and challenge id',async()=>{
    const db={rpc:async(name,args)=>{
        assert.equal(name,'oneacc_verify_phone_code');
        assert.equal(args.p_id,challenge.id);
        assert.notEqual(args.p_browser,browser);
        assert.notEqual(args.p_hash,'123456');
        return {data:true};
    }};
    assert.equal(await verifyPhoneCode(db,{id:challenge.id,browserToken:browser,code:'123456',secret}),true);
});
