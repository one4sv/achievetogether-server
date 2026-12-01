import {randomBytes,createHash,timingSafeEqual} from "node:crypto";
import jwt from "jsonwebtoken";
import {authenticateUser} from "../../middleware/token.js";
import {authCookie} from "../../utils/authSession.js";
const origin="https://achievetogether.vercel.app";
const cookieName="__Host-at-sso";
const flowCookie={httpOnly:true,secure:true,sameSite:"lax",path:"/"};
const tokenPattern=/^[A-Za-z0-9_-]{43}$/;
const uuid=value=>typeof value==="string"&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const hash=value=>createHash("sha256").update(value).digest("hex");
const equal=(a,b)=>typeof a==="string"&&typeof b==="string"&&tokenPattern.test(a)&&tokenPattern.test(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
const enabled=()=>process.env.ONEACC_ENABLE_AT_SSO==="true";
export function issueManagedCookie(res, data, now=Date.now()){
    const age=Math.floor((Date.parse(data?.expiresAt)-now)/1000);
    if(!uuid(data?.userId)||!uuid(data?.sessionId)||!Number.isInteger(data.version)||data.version<1||!Number.isFinite(age)||age<1||age>90*86400+30)throw Error("Invalid SSO session");
    if(data.temporary===true&&age>12*3600+30)throw Error("Invalid temporary session");
    const token=jwt.sign({id:data.userId,sid:data.sessionId,v:data.version},process.env.JWT_SECRET,{expiresIn:age});
    res.cookie("token",token,{...authCookie,...(data.temporary===true?{}:{maxAge:age*1000})});
}
export async function notifyAtLogin(receipt,request=fetch){
    if(typeof receipt!=="string"||!/^[a-f0-9]{64}$/.test(receipt))return false;
    try{
        const r=await request("https://oneacc-api.vercel.app/api/at-login-notify",{method:"POST",redirect:"error",signal:AbortSignal.timeout(10000),headers:{"Content-Type":"application/json"},body:JSON.stringify({receipt})});
        return r.ok;
    }catch{return false;}
}
export function createAtSsoHandlers(supabase,{isEnabled=enabled,random=()=>randomBytes(32).toString("base64url"),issue=issueManagedCookie,notify=notifyAtLogin}={}){
    const fail=(res,status,error)=>res.status(status).json({success:false,error});
    const guard=(req,res)=>{
        res.set("Cache-Control","no-store");res.set("Referrer-Policy","no-referrer");
        if(!isEnabled()){fail(res,503,"SSO_UNAVAILABLE");return false}
        if(req.get("origin")!==origin||!req.is("application/json")){fail(res,403,"FORBIDDEN");return false}
        return true;
    };
    return {
        start(req,res){
            if(!guard(req,res))return;
            if(req.user?.id)return fail(res,409,"ALREADY_SIGNED_IN");
            const state=random(),verifier=random();
            res.cookie(cookieName,state+"."+verifier,{...flowCookie,maxAge:30*60000});
            return res.json({success:true,state,challenge:hash(verifier)});
        },
        async redeem(req,res){
            if(!guard(req,res))return;
            if(req.user?.id)return fail(res,409,"ALREADY_SIGNED_IN");
            const {state,code}=req.body||{};
            const raw=req.cookies?.[cookieName],parts=typeof raw==="string"?raw.split("."):[];
            if(parts.length!==2||!equal(state,parts[0])||!tokenPattern.test(parts[1])||typeof code!=="string"||!tokenPattern.test(code))return fail(res,400,"SSO_FLOW_EXPIRED");
            // Remove the browser proof on success only; one-time consumption is enforced by PostgreSQL.
            try{
                const result=await supabase.rpc("oneacc_redeem_at_sso",{p_code:hash("oneacc:at-sso:v1:"+code),p_challenge:hash(parts[1]),p_ua:(req.get("user-agent")||"").slice(0,500),p_ip:req.ip||null});
                if(result.error)throw Error("SSO");
                if(!result.data)return fail(res,409,"SSO_CODE_REJECTED");
                issue(res,result.data);
                res.clearCookie(cookieName,flowCookie);
                // The receipt is returned only to this server, never to the browser.
                if(typeof result.data.notice==="string"){
                    void Promise.resolve().then(()=>notify(result.data.notice)).catch(()=>{});
                }
                return res.json({success:true});
            }catch{return fail(res,503,"SSO_UNAVAILABLE")}
        },
        async renew(req,res){
            if(!guard(req,res))return;
            if(!req.user?.oneaccManaged||!uuid(req.user.id)||!uuid(req.sessionId))return fail(res,401,"SESSION_REQUIRED");
            try{
                const result=await supabase.rpc("oneacc_renew_at_sso",{p_user:req.user.id,p_session:req.sessionId});
                if(result.error)throw Error("SSO");
                if(!result.data)return fail(res,401,"SESSION_REQUIRED");
                issue(res,result.data);return res.json({success:true});
            }catch{return fail(res,503,"SSO_UNAVAILABLE")}
        }
    };
}
export default function oneAccSsoRoutes(app,supabase){
    const handlers=createAtSsoHandlers(supabase);
    app.get("/auth/oneacc/sso",(req,res)=>{res.set("Cache-Control","no-store");res.json({enabled:enabled()})});
    app.post("/auth/oneacc/start",authenticateUser(supabase),handlers.start);
    app.post("/auth/oneacc/redeem",authenticateUser(supabase),handlers.redeem);
    app.post("/auth/oneacc/renew",authenticateUser(supabase),handlers.renew);
}
