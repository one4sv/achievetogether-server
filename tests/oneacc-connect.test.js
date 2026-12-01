import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { createOneAccConnectHandler } from "../routes/auth/oneacc-connect.js";
const origin="https://achievetogether.vercel.app",account=randomUUID(),session=randomUUID(),grant="a".repeat(43);
function response(){return {set(){},status(n){this.statusCode=n;return this},json(body){this.body=body;return this}}}
test("existing account connection is feature gated and uses only authenticated identity",async()=>{
    let calls=[],used=false;
    const supabase={rpc:async(name,args)=>{calls.push({name,args});if(name==="oneacc_take_at_link_quota")return {data:true};if(used)return {data:false};used=true;return {data:true}},
        from(){return {select(){return this},eq(){return this},async maybeSingle(){return {data:{pass:"hash",auth_version:3,deletion_requested_at:null}}}}}};
    const handler=createOneAccConnectHandler(supabase,{isEnabled:()=>true,verify:async(p)=>p==="old password"});
    const call=async(body={},overrides={})=>{const r=response();await handler({get:()=>origin,is:()=>true,user:{id:account,v:3},sessionId:session,body:{consent:true,grant,password:"old password",...body},...overrides},r);return r};
    assert.equal((await call({}, {sessionId:null})).statusCode,401);
    assert.equal((await call({consent:false})).statusCode,400);
    assert.equal((await call({password:"wrong"})).statusCode,403);
    assert.ok(!calls.some(x=>x.name==="oneacc_connect_existing_at"));
    const r=await call({atUserId:randomUUID()});assert.equal(r.body.success,true);
    const args=calls.at(-1).args;assert.deepEqual(args,{p_at_user:account,p_at_session:session,p_at_version:3,p_grant:createHash("sha256").update("oneacc:existing-at:v1:"+grant).digest("hex")});
    assert.equal((await call()).statusCode,409);
    const disabled=createOneAccConnectHandler(supabase,{isEnabled:()=>false});
    const d=response();await disabled({},d);assert.equal(d.statusCode,503);
});
