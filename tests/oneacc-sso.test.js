import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {createAtSsoHandlers} from "../routes/auth/oneacc-sso.js";
const hash=x=>createHash("sha256").update(x).digest("hex"),state="a".repeat(43),verifier="b".repeat(43),code="c".repeat(43);
const request=(body,cookie,origin="https://achievetogether.vercel.app")=>({body,cookies:{"__Host-at-sso":cookie},get:k=>k==="origin"?origin:"fixture",is:()=>true});
function response(){return {set(){},cookie(k,v,options){this.flow={k,v,options}},clearCookie(){this.cleared=true},status(n){this.code=n;return this},json(b){this.body=b;return this}}}
test("SSO start and redeem bind code to browser cookie, state and verifier",async()=>{
 let used=false,calls=0,issued=0,sequence=[state,verifier];
 const h=createAtSsoHandlers({rpc:async(name,args)=>{calls++;assert.equal(name,"oneacc_redeem_at_sso");assert.equal(args.p_challenge,hash(verifier));assert.equal(args.p_code,hash("oneacc:at-sso:v1:"+code));if(used)return {data:null};used=true;return {data:{fixture:true}}}},{isEnabled:()=>true,random:()=>sequence.shift(),issue:()=>issued++});
 const start=response();h.start(request({}),start);assert.equal(start.body.challenge,hash(verifier));assert.equal(start.flow.v,state+"."+verifier);assert.equal(start.flow.options.httpOnly,true);
 const wrong=response();await h.redeem(request({state,code},"d".repeat(43)+"."+verifier),wrong);assert.equal(wrong.code,400);assert.equal(calls,0);
 const forbidden=response();await h.redeem(request({state,code},start.flow.v,"https://wrong.invalid"),forbidden);assert.equal(forbidden.code,403);assert.equal(calls,0);
 const ok=response();await h.redeem(request({state,code},start.flow.v),ok);assert.equal(ok.body.success,true);assert.equal(issued,1);assert.equal(ok.cleared,true);
 const replay=response();await h.redeem(request({state,code},start.flow.v),replay);assert.equal(replay.code,409);assert.equal(issued,1);
});

test("AT login alert uses only a one-use receipt at a fixed server endpoint",async()=>{
 const {notifyAtLogin}=await import("../routes/auth/oneacc-sso.js");
 let calls=0;
 const request=async(url,options)=>{calls++;assert.equal(url,"https://oneacc-api.vercel.app/api/at-login-notify");assert.deepEqual(JSON.parse(options.body),{receipt:"a".repeat(64)});assert.equal(options.redirect,"error");return {ok:true}};
 assert.equal(await notifyAtLogin("bad",request),false);
 assert.equal(await notifyAtLogin("a".repeat(64),request),true);
 assert.equal(calls,1);
});
