import bcrypt from "bcrypt";
import { createHash } from "node:crypto";
import { authenticateUser } from "../../middleware/token.js";

const uuid = value => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const enabled = () => process.env.ONEACC_ENABLE_AT_CONNECT === "true";
const trustedOrigin = () => "https://achievetogether.vercel.app";
const hashGrant = value => createHash("sha256").update("oneacc:existing-at:v1:" + value).digest("hex");

export function createOneAccConnectHandler(supabase, {
    isEnabled = enabled, origin = trustedOrigin, verify = bcrypt.compare
} = {}) {
    return async (req, res) => {
        res.set("Cache-Control", "no-store");
        res.set("Referrer-Policy", "no-referrer");
        const reject = (status, error) => res.status(status).json({ success: false, error });
        if (!isEnabled()) return reject(503, "CONNECT_UNAVAILABLE");
        if (req.get("origin") !== origin() || !req.is("application/json")) return reject(403, "FORBIDDEN");
        const accountId = req.user?.id, sessionId = req.sessionId, version = req.user?.v;
        if (!uuid(accountId) || !uuid(sessionId) || !Number.isInteger(version) || version < 1) {
            return reject(401, "SESSION_REQUIRED");
        }
        const body = req.body;
        if (!body || body.consent !== true || typeof body.grant !== "string" ||
            !/^[A-Za-z0-9_-]{43}$/.test(body.grant) || typeof body.password !== "string" ||
            !body.password || body.password.length > 256) return reject(400, "INVALID_APPROVAL");
        try {
            const quota = await supabase.rpc("oneacc_take_at_link_quota", { p_account: accountId, p_mode: "approve" });
            if (quota.error) throw new Error("quota");
            if (quota.data !== true) return reject(429, "RATE_LIMITED");
            const { data: user, error } = await supabase.from("users")
                .select("pass,auth_version,deletion_requested_at").eq("id", accountId).maybeSingle();
            if (error) throw new Error("lookup");
            if (!user || user.deletion_requested_at || user.auth_version !== version) return reject(401, "SESSION_REQUIRED");
            if (typeof user.pass !== "string" || !await verify(body.password, user.pass)) return reject(403, "INVALID_PASSWORD");
            const result = await supabase.rpc("oneacc_connect_existing_at", {
                p_at_user: accountId, p_at_session: sessionId, p_at_version: version,
                p_grant: hashGrant(body.grant)
            });
            if (result.error) throw new Error("connect");
            if (result.data !== true) return reject(409, "CONNECT_REJECTED");
            return res.json({ success: true });
        } catch {
            return reject(503, "CONNECT_UNAVAILABLE");
        }
    };
}

export default function oneAccConnectRoutes(app, supabase) {
    const auth = authenticateUser(supabase);
    app.get("/auth/oneacc/connect", auth, async (req, res) => {
        res.set("Cache-Control", "no-store");
        if (!enabled() || !uuid(req.user?.id) || !uuid(req.sessionId)) return res.json({ enabled: false });
        try {
            const result = await supabase.from("oneacc_accounts").select("id")
                .eq("at_user_id", req.user.id).eq("account_kind", "standard").maybeSingle();
            if (result.error) throw new Error("status");
            return res.json({ enabled: true, linked: Boolean(result.data) });
        } catch { return res.status(503).json({ enabled: false }); }
    });
    app.post("/auth/oneacc/connect", auth, createOneAccConnectHandler(supabase));
}
