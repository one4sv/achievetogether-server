import test from "node:test";
import assert from "node:assert/strict";
import {createMigrationExportHandler} from "../routes/auth/migration-export.js";
const owner="11111111-2222-3333-4444-555555555555";
const path="12/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jpg";
function fixture(payload={profile:{id:owner},activity_asset_paths:[path]}){
    const calls=[];
    const db={from(table){assert.equal(table,"at_migration_exports");return {select(){return this},eq(key,value){calls.push([key,value]);return this},gt(){return this},async maybeSingle(){return {data:{payload},error:null}}}},
        storage:{from(bucket){assert.equal(bucket,"activity-images");return {async download(p){calls.push(["asset",p]);return {data:new Blob(["test"]),error:null}}}}}};
    const run=async(req)=>{const res={headers:{},code:200,set(k,v){if(typeof k==="string")this.headers[k]=v;else Object.assign(this.headers,k);return this},status(n){this.code=n;return this},json(b){this.body=b;return this},type(t){this.mime=t;return this},send(b){this.body=b;return this}};await createMigrationExportHandler(db)(req,res);return res};
    return {calls,run};
}
test("export requires current server-backed session and uses only authenticated owner",async()=>{
 const f=fixture();assert.equal((await f.run({user:{id:owner}})).code,401);assert.equal(f.calls.length,0);
 const r=await f.run({user:{id:owner},sessionId:"s",query:{owner_id:"other"}});
 assert.equal(r.code,200);assert.match(r.headers["Content-Disposition"],/attachment/);
 assert.deepEqual(f.calls[0],["owner_id",owner]);assert.equal(JSON.parse(r.body).activity_assets[0].base64,"dGVzdA==");
});
test("foreign archive and invalid paths are never read from storage",async()=>{
 const f=fixture({profile:{id:"other"},activity_asset_paths:[path]});assert.equal((await f.run({user:{id:owner},sessionId:"s"})).code,404);assert.equal(f.calls.length,1);
 const g=fixture({profile:{id:owner},activity_asset_paths:["../private.jpg"]});const r=await g.run({user:{id:owner},sessionId:"s"});assert.equal(JSON.parse(r.body).missing_activity_assets.length,1);assert.equal(g.calls.length,1);
});
