// node --test admin-worker/worker.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import worker, { buildRows, allowedEmails } from "./worker.js";

const CLIENT = "test-client.apps.googleusercontent.com";
const env = { GOOGLE_CLIENT_ID: CLIENT, ADMIN_EMAILS: "Owner@gmail.com, shop@gmail.com", STRIPE_READ_KEY: "rk_test_x" };
const alg = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
const google = await crypto.subtle.generateKey(alg, true, ["sign", "verify"]);
const attacker = await crypto.subtle.generateKey(alg, true, ["sign", "verify"]);
const jwk = { ...(await crypto.subtle.exportKey("jwk", google.publicKey)), kid: "k1" };

const enc = (o) => Buffer.from(typeof o === "string" ? o : JSON.stringify(o)).toString("base64url");
const now = () => Math.floor(Date.now() / 1000);
async function token(claims = {}, { key = google.privateKey, head = {} } = {}) {
  const body = `${enc({ alg: "RS256", kid: "k1", ...head })}.${enc({ iss: "https://accounts.google.com", aud: CLIENT, email: "owner@gmail.com", email_verified: true, iat: now(), exp: now() + 3600, ...claims })}`;
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(body));
  return `${body}.${Buffer.from(sig).toString("base64url")}`;
}

const md = (ref) => ({ site: "kicksondeck.store", order_ref: ref, items: "secret item list" });
const session = (o) => ({ id: "cs_1", created: 100, amount_total: 14900, currency: "usd", status: "complete", payment_status: "paid", payment_intent: "pi_1", metadata: md("kod-1"), customer_details: { email: "buyer@example.com", address: { line1: "1 Main" } }, ...o });
const charge = (o) => ({ id: "ch_1", created: 101, amount: 14900, amount_refunded: 0, currency: "usd", status: "succeeded", captured: true, payment_intent: "pi_1", metadata: md("kod-1"), billing_details: { email: "buyer@example.com" }, ...o });

let calls = [];
let stripe = {};
globalThis.fetch = async (url, init = {}) => {
  calls.push({ url: String(url), method: init.method || "GET" });
  if (String(url).includes("googleapis")) return Response.json({ keys: [jwk] });
  const u = new URL(url);
  const pages = stripe[u.pathname] || [[]];
  if (pages.status) return Response.json({ error: { message: "leaky detail" } }, { status: pages.status });
  const i = u.searchParams.get("starting_after") ? pages.findIndex((p) => p.at(-1)?.id === u.searchParams.get("starting_after")) + 1 : 0;
  return Response.json({ data: pages[i], has_more: i < pages.length - 1 });
};
const S = "/v1/checkout/sessions", C = "/v1/charges";
const call = async (tok, { path = "/transactions", e = env, method = "GET", origin = "https://kicksondeck.store" } = {}) => {
  const headers = { Origin: origin };
  if (tok) headers.Authorization = "Bearer " + tok;
  const res = await worker.fetch(new Request("https://admin.test" + path, { method, headers }), e);
  return { status: res.status, headers: res.headers, text: await res.text() };
};

test("both listed accounts get in, whatever the letter case", async () => {
  stripe = { [S]: [[session()]], [C]: [[charge()]] };
  for (const email of ["owner@gmail.com", "OWNER@gmail.com", "shop@gmail.com"]) assert.equal((await call(await token({ email }))).status, 200);
});

test("everyone else is refused and Stripe is never contacted", async () => {
  const bad = {
    "no token": [null, 401],
    "other account": [await token({ email: "someone@gmail.com" }), 403],
    "lookalike account": [await token({ email: "owner@gmail.com.evil.com", hd: "evil.com" }), 403],
    "unverified email": [await token({ email_verified: false }), 403],
    "string email_verified": [await token({ email_verified: "false" }), 403],
    "token for another app": [await token({ aud: "other" }), 401],
    "wrong issuer": [await token({ iss: "https://evil.com" }), 401],
    "expired": [await token({ exp: now() - 1 }), 401],
    "no expiry": [await token({ exp: undefined }), 401],
    "forged signature": [await token({}, { key: attacker.privateKey }), 401],
    "unknown key id": [await token({}, { head: { kid: "zzz" } }), 401],
    "alg none": [`${enc({ alg: "none", kid: "k1" })}.${enc({ email: "owner@gmail.com" })}.x`, 401],
    "garbage": ["a.b.c", 401],
  };
  for (const [name, [tok, status]] of Object.entries(bad)) {
    calls = [];
    assert.equal((await call(tok)).status, status, name);
    assert.ok(!calls.some((c) => c.url.includes("stripe")), name);
  }
  const good = await token();
  const [h, , s] = good.split(".");
  assert.equal((await call(`${h}.${enc({ iss: "https://accounts.google.com", aud: CLIENT, email: "shop@gmail.com", email_verified: true, exp: now() + 999 })}.${s}`)).status, 401, "edited claims");
});

test("missing setup fails closed", async () => {
  const t = await token();
  for (const e of [{ ...env, ADMIN_EMAILS: "" }, { ...env, ADMIN_EMAILS: undefined }, { ...env, GOOGLE_CLIENT_ID: "" }, { ...env, STRIPE_READ_KEY: "sk_live_full" }, { ...env, STRIPE_READ_KEY: undefined }]) {
    calls = [];
    assert.equal((await call(t, { e })).status, 500);
    assert.ok(!calls.some((c) => c.url.includes("stripe")));
  }
  assert.equal(allowedEmails(" , ").size, 0);
});

test("only GET works, and only GETs reach Stripe", async () => {
  const t = await token();
  for (const method of ["POST", "PUT", "DELETE", "PATCH"]) assert.equal((await call(t, { method })).status, 405);
  calls = [];
  await call(t);
  assert.ok(calls.length && calls.every((c) => c.method === "GET"));
});

test("other websites get no CORS access; responses are not cached", async () => {
  const t = await token();
  assert.equal((await call(t, { origin: "https://evil.com" })).headers.get("Access-Control-Allow-Origin"), null);
  const ok = await call(t);
  assert.equal(ok.headers.get("Access-Control-Allow-Origin"), "https://kicksondeck.store");
  assert.equal(ok.headers.get("Cache-Control"), "no-store");
});

test("statuses", () => {
  const one = (s, c = []) => buildRows([session(s)], c)[0];
  assert.equal(one({}, [charge()]).status, "paid");
  assert.equal(one({}, [charge({ refunded: true, amount_refunded: 14900 })]).status, "refunded");
  const part = one({}, [charge({ amount_refunded: 5000 })]);
  assert.deepEqual([part.status, part.collected, part.refunded], ["partial_refund", 14900, 5000]);
  assert.equal(one({}, [charge({ disputed: true })]).status, "disputed");
  assert.equal(one({ status: "expired", payment_status: "unpaid", payment_intent: null }).status, "abandoned");
  assert.equal(one({ status: "open", payment_status: "unpaid", payment_intent: null }).status, "open");
  assert.equal(one({ payment_status: "unpaid" }, [charge({ status: "pending" })]).status, "processing");
  const declined = one({ status: "expired", payment_status: "unpaid", payment_intent: null }, [charge({ id: "a", status: "failed", failure_message: "Your card was declined." })]);
  assert.deepEqual([declined.status, declined.collected, declined.reason, declined.failedAttempts], ["failed", 0, "Your card was declined.", 1]);
  const retried = one({}, [charge({ id: "a", status: "failed" }), charge({ id: "b" })]);
  assert.deepEqual([retried.status, retried.failedAttempts, retried.collected], ["paid", 1, 14900]);
});

test("late payments are kept, other stores are left out, nothing is counted twice", () => {
  assert.equal(buildRows([], [charge()]).length, 1);
  assert.equal(buildRows([session()], [charge()]).length, 1);
  assert.equal(buildRows([session({ metadata: {} })], [charge({ metadata: {} })]).length, 0);
});

test("no items, addresses, or contact details for unpaid attempts", async () => {
  stripe = { [S]: [[session(), session({ id: "cs_2", status: "expired", payment_status: "unpaid", payment_intent: null, metadata: md("kod-2"), customer_details: { email: "left@example.com" } })]], [C]: [[charge()]] };
  const { text } = await call(await token());
  assert.ok(text.includes("buyer@example.com"));
  for (const s of ["left@example.com", "secret item list", "1 Main"]) assert.ok(!text.includes(s), s);
});

test("reads every page and hides Stripe error details", async () => {
  stripe = { [S]: [[session()], [session({ id: "cs_9", payment_intent: "pi_9", metadata: md("kod-9") })]], [C]: [[charge()]] };
  const both = JSON.parse((await call(await token())).text);
  assert.deepEqual([both.rows.length, both.truncated], [2, false]);
  stripe = { [S]: { status: 403 }, [C]: [[]] };
  const err = await call(await token());
  assert.equal(err.status, 502);
  assert.ok(!err.text.includes("leaky"));
});
