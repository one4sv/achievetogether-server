import bcrypt from "bcrypt";
import { createHash, randomBytes } from "node:crypto";
import { authenticateUser } from "../../middleware/token.js";

const uuid = value => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const last4 = value => typeof value === "string" && /^\d{4}$/.test(value);
const digest = value => createHash("sha256").update("oneacc:at-link:v1:" + value).digest("hex");
const enabled = () => process.env.ONEACC_ENABLE_AT_LINKING === "true";
const trustedOrigin = () => "https://achievetogether.vercel.app";

export function createOneAccLinkHandler(supabase, mode, {
    isEnabled = enabled, origin = trustedOrigin, verify = bcrypt.compare
} = {}) {
    return async (req, res) => {
        res.set("Cache-Control", "no-store");
        res.set("Referrer-Policy", "no-referrer");
        const reject = (status, error) => res.status(status).json({ success: false, error });
        if (!isEnabled()) return reject(503, "LINK_UNAVAILABLE");
        if (req.get("origin") !== origin() || !req.is("application/json")) return reject(403, "FORBIDDEN");
        const accountId = req.user?.id;
        const sessionId = req.sessionId;
        const version = req.user?.v;
        if (!uuid(accountId) || !uuid(sessionId) || !Number.isInteger(version) || version < 1) {
            return reject(401, "SESSION_REQUIRED");
        }
        const body = req.body;
        if (!body || !uuid(body.challengeId)) return reject(400, "INVALID_CHALLENGE");
        if (mode === "approve" && (body.consent !== true || !last4(body.phoneLast4) ||
            typeof body.password !== "string" || !body.password || body.password.length > 256)) {
            return reject(400, "INVALID_APPROVAL");
        }
        try {
            // Persistent quota before any password lookup or verification.
            const quota = await supabase.rpc("oneacc_take_at_link_quota", { p_account: accountId, p_mode: mode });
            if (quota.error) throw new Error("quota");
            if (quota.data !== true) return reject(429, "RATE_LIMITED");
            const preview = await supabase.rpc("oneacc_at_link_preview", { p_challenge: body.challengeId });
            if (preview.error) throw new Error("preview");
            if (!last4(preview.data)) return reject(400, "INVALID_CHALLENGE");
            if (mode === "preview") return res.json({ success: true, phoneLast4: preview.data });
            if (preview.data !== body.phoneLast4) return reject(400, "INVALID_APPROVAL");
            const { data: user, error } = await supabase.from("users")
                .select("pass,auth_version,deletion_requested_at").eq("id", accountId).maybeSingle();
            if (error) throw new Error("lookup");
            if (!user || user.deletion_requested_at || user.auth_version !== version) return reject(401, "SESSION_REQUIRED");
            if (typeof user.pass !== "string" || !await verify(body.password, user.pass)) return reject(403, "INVALID_PASSWORD");
            const grant = randomBytes(32).toString("base64url");
            const result = await supabase.rpc("oneacc_issue_at_link", {
                p_account: accountId, p_session: sessionId, p_version: version,
                p_challenge: body.challengeId, p_token_hash: digest(grant)
            });
            if (result.error) throw new Error("issue");
            if (result.data !== true) return reject(409, "LINK_REJECTED");
            return res.json({ success: true, grant, expiresInSeconds: 300 });
        } catch {
            // No passwords, hashes, grant tokens or provider messages in logs or error responses.
            return reject(503, "LINK_UNAVAILABLE");
        }
    };
}

export default function oneAccLinkRoutes(app, supabase) {
    const auth = authenticateUser(supabase);
    for (const mode of ["preview", "approve"]) {
        app.post("/auth/oneacc/link/" + mode, auth, createOneAccLinkHandler(supabase, mode));
    }
}
