import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createOneAccLinkHandler } from "../routes/auth/oneacc-link.js";
const account = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const session = "11111111-2222-3333-4444-555555555555";
const challenge = "12345678-1234-1234-1234-123456789abc";
const origin = "https://achievetogether.vercel.app";
function fixture({ quota = true, pass = true, issue = true } = {}) {
    const calls = [];
    const db = {
        async rpc(name, args) {
            calls.push([name, args]);
            return { data: name === "oneacc_take_at_link_quota" ? quota : name === "oneacc_at_link_preview" ? "1234" : issue, error: null };
        },
        from(table) {
            calls.push(["lookup", table]);
            return { select() { return this; }, eq(key, value) { assert.equal(value, account); return this; },
                async maybeSingle() { return { data: { pass: "synthetic-hash", auth_version: 4, deletion_requested_at: null }, error: null }; } };
        }
    };
    const req = { user: { id: account, v: 4 }, sessionId: session, get: () => origin, is: () => true,
        body: { challengeId: challenge, consent: true, phoneLast4: "1234", password: "synthetic", accountId: "ignored" } };
    async function run(mode, changes = {}, opts = {}) {
        const res = { code: 200, set() {}, status(n) { this.code = n; return this; }, json(b) { this.body = b; return this; } };
        await createOneAccLinkHandler(db, mode, { isEnabled: () => true, verify: async (p, h) => { calls.push(["verify"]); return pass; }, ...opts })({ ...req, ...changes }, res);
        return res;
    }
    return { run, calls, req };
}
test("link approval requires trusted origin and a real authenticated session", async () => {
    const f = fixture();
    assert.equal((await f.run("approve", {}, { isEnabled: () => false })).code, 503);
    assert.equal((await f.run("approve", { get: () => "https://evil.invalid" })).code, 403);
    assert.equal((await f.run("approve", { sessionId: null })).code, 401);
    assert.equal((await f.run("approve", { user: { id: account } })).code, 401);
    assert.equal(f.calls.length, 0);
});
test("quota rejection prevents password lookup; preview returns only the suffix", async () => {
    const f = fixture({ quota: false });
    assert.equal((await f.run("approve")).code, 429);
    assert.equal(f.calls.length, 1);
    const g = fixture();
    assert.deepEqual((await g.run("preview")).body, { success: true, phoneLast4: "1234" });
    assert.equal(g.calls.some(x => x[0] === "lookup"), false);
});
test("wrong password and unconfirmed phone do not issue a grant", async () => {
    const f = fixture({ pass: false });
    assert.equal((await f.run("approve")).code, 403);
    assert.equal(f.calls.some(x => x[0] === "oneacc_issue_at_link"), false);
    const g = fixture();
    assert.equal((await g.run("approve", { body: { ...g.req.body, phoneLast4: "9999" } })).code, 400);
    assert.equal(g.calls.some(x => x[0] === "lookup"), false);
});
test("approval binds the authenticated ID, session, version and phone challenge, storing only the hash", async () => {
    const f = fixture();
    const res = await f.run("approve");
    assert.equal(res.code, 200);
    assert.match(res.body.grant, /^[A-Za-z0-9_-]{43}$/);
    const issued = f.calls.at(-1);
    assert.deepEqual(issued, ["oneacc_issue_at_link", { p_account: account, p_session: session, p_version: 4,
        p_challenge: challenge, p_token_hash: createHash("sha256").update("oneacc:at-link:v1:" + res.body.grant).digest("hex") }]);
    assert.equal(JSON.stringify(f.calls).includes(res.body.grant), false);
    assert.equal((await fixture({ issue: false }).run("approve")).code, 409);
});
