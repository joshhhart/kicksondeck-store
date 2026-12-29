/* Kicks on Deck — admin Worker (READ-ONLY).

   GET /config        -> { clientId }                (public: Google client id)
   GET /transactions  -> payments, attempts, refunds (Google sign-in required)

   What this Worker deliberately does not do:
   - It never writes to Stripe. Every Stripe call is a GET, and it refuses to
     run with a full-access secret key (sk_...): only a restricted rk_ key works.
   - It never returns order contents or shipping addresses.
   - It returns a customer email only where money was actually taken, so a
     buyer can be contacted about a refund. Abandoned attempts carry no contact.

   Secrets (wrangler secret put NAME):
     GOOGLE_CLIENT_ID   OAuth web client id
     ADMIN_EMAILS       comma-separated Google accounts allowed in
     STRIPE_READ_KEY    restricted key: Checkout Sessions + Charges, read only
*/

const SITE = "kicksondeck.store";
const ALLOWED_ORIGINS = new Set(["https://kicksondeck.store", "https://www.kicksondeck.store"]);
const STRIPE_API = "https://api.stripe.com/v1";
const GOOGLE_JWKS = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_ISSUERS = new Set(["accounts.google.com", "https://accounts.google.com"]);
const MAX_PAGES = 10; // 100 records per page, per list
const RANGES = new Set([30, 90, 365]);

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function respond(body, status, origin) {
  const headers = {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization",
    Vary: "Origin",
  };
  if (ALLOWED_ORIGINS.has(origin)) headers["Access-Control-Allow-Origin"] = origin;
  return new Response(body == null ? null : JSON.stringify(body), { status, headers });
}

/* ---------- Google sign-in ---------- */
let jwks = null;
let jwksAt = 0;

async function signingKey(kid) {
  const age = Date.now() - jwksAt;
  let jwk = jwks && age < 3600e3 ? jwks.find((k) => k.kid === kid) : null;
  // Refetch when stale, or when Google has rotated to a key we have not seen
  // (at most once a minute, so junk tokens cannot make us hammer Google).
  if (!jwk && (!jwks || age > 60e3)) {
    const res = await fetch(GOOGLE_JWKS);
    if (!res.ok) throw new HttpError(503, "Google sign-in is unavailable. Try again shortly.");
    jwks = (await res.json()).keys || [];
    jwksAt = Date.now();
    jwk = jwks.find((k) => k.kid === kid);
  }
  if (!jwk) return null;
  return crypto.subtle.importKey("jwk", { kty: jwk.kty, n: jwk.n, e: jwk.e }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
}

const b64url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const decodePart = (s) => JSON.parse(new TextDecoder().decode(b64url(s)));

export function allowedEmails(raw) {
  return new Set(String(raw || "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean));
}

async function requireAdmin(request, env) {
  const allowed = allowedEmails(env.ADMIN_EMAILS);
  if (!env.GOOGLE_CLIENT_ID || !allowed.size) throw new HttpError(500, "Admin sign-in is not configured.");
  const denied = new HttpError(401, "Sign in again.");

  const token = (request.headers.get("Authorization") || "").match(/^Bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/);
  if (!token) throw denied;
  const [, h, p, s] = token;

  let head, claims, sig;
  try { head = decodePart(h); claims = decodePart(p); sig = b64url(s); } catch { throw denied; }
  if (head?.alg !== "RS256" || typeof head.kid !== "string") throw denied;

  const key = await signingKey(head.kid);
  if (!key || !(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sig, new TextEncoder().encode(`${h}.${p}`)))) throw denied;

  const now = Date.now() / 1000;
  if (!GOOGLE_ISSUERS.has(claims.iss) || claims.aud !== env.GOOGLE_CLIENT_ID) throw denied;
  if (!(claims.exp > now) || claims.iat > now + 60) throw denied;

  const email = String(claims.email || "").toLowerCase();
  // Google vouches for an address only when it is a Gmail or Workspace account.
  const vouched = claims.email_verified === true && (email.endsWith("@gmail.com") || !!claims.hd);
  if (!vouched || !allowed.has(email)) throw new HttpError(403, "This Google account does not have access.");
  return email;
}

/* ---------- Stripe (GET only) ---------- */
async function stripeList(path, since, key) {
  const rows = [];
  let after = "";
  for (let page = 0; page < MAX_PAGES; page++) {
    const q = new URLSearchParams({ limit: "100", "created[gte]": String(since) });
    if (after) q.set("starting_after", after);
    const res = await fetch(`${STRIPE_API}${path}?${q}`, { headers: { Authorization: "Bearer " + key } });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      console.error("stripe", path, res.status, data.error?.code || data.error?.type || "");
      throw new HttpError(502, res.status === 401 || res.status === 403
        ? "Stripe refused the key. Check it can read Checkout Sessions and Charges."
        : "Stripe did not respond properly. Try again shortly.");
    }
    rows.push(...data.data);
    if (!data.has_more || !data.data.length) return { rows, truncated: false };
    after = data.data[data.data.length - 1].id;
  }
  return { rows, truncated: true };
}

const idOf = (v) => (v && typeof v === "object" ? v.id : v) || "";

function chargeStatus(c) {
  if (c.disputed) return "disputed";
  if (c.refunded) return "refunded";
  if (c.amount_refunded > 0) return "partial_refund";
  if (c.status === "succeeded") return c.captured === false ? "processing" : "paid";
  return c.status === "pending" ? "processing" : "failed";
}

/* One row per checkout. Charges are matched by payment id, then by the order
   reference the checkout Worker stamps on both the session and the payment. */
export function buildRows(sessions, charges) {
  const mine = (o) => o.metadata?.site === SITE;
  const byPayment = new Map();
  const byRef = new Map();
  const add = (map, k, c) => { if (k) map.set(k, [...(map.get(k) || []), c]); };
  for (const c of charges) {
    add(byPayment, idOf(c.payment_intent), c);
    if (mine(c)) add(byRef, c.metadata.order_ref, c);
  }

  const used = new Set();
  const row = (base, tries) => {
    const good = tries.find((c) => c.status === "succeeded") || tries.find((c) => c.status === "pending");
    const failed = tries.filter((c) => c.status === "failed").sort((a, b) => b.created - a.created);
    const status = good ? chargeStatus(good) : failed.length ? "failed" : base.status;
    const tookMoney = good?.status === "succeeded";
    return {
      ...base,
      status,
      email: tookMoney ? good.billing_details?.email || base.email || "" : "",
      collected: tookMoney && good.captured !== false ? good.amount : 0,
      refunded: good?.amount_refunded || 0,
      failedAttempts: failed.length,
      reason: status === "failed" ? failed[0].failure_message || "Payment declined" : "",
      payment: idOf((good || failed[0])?.payment_intent) || base.payment,
    };
  };

  const rows = sessions.filter(mine).map((s) => {
    const payment = idOf(s.payment_intent);
    const tries = [...new Set([...(byPayment.get(payment) || []), ...(byRef.get(s.metadata.order_ref) || [])])];
    tries.forEach((c) => used.add(c.id));
    const status = s.status === "complete" ? (s.payment_status === "unpaid" ? "processing" : "paid")
      : s.status === "expired" ? "abandoned" : "open";
    return row({
      id: s.id, ref: s.metadata.order_ref || "", created: s.created, amount: s.amount_total || 0,
      currency: s.currency || "usd", status, email: s.customer_details?.email || "", payment, live: !!s.livemode,
    }, tries);
  });

  // Payments whose checkout started before the date range still count.
  const loose = new Map();
  for (const c of charges) if (mine(c) && !used.has(c.id)) add(loose, idOf(c.payment_intent) || c.id, c);
  for (const tries of loose.values()) {
    const c = tries[0];
    rows.push(row({
      id: c.id, ref: c.metadata.order_ref || "", created: Math.min(...tries.map((t) => t.created)), amount: c.amount,
      currency: c.currency, status: "failed", email: "", payment: idOf(c.payment_intent), live: !!c.livemode,
    }, tries));
  }
  return rows.sort((a, b) => b.created - a.created);
}

async function transactions(url, env) {
  const key = env.STRIPE_READ_KEY || "";
  if (!key.startsWith("rk_")) throw new HttpError(500, "STRIPE_READ_KEY must be a restricted, read-only Stripe key (rk_...).");
  const asked = Number(url.searchParams.get("days"));
  const days = RANGES.has(asked) ? asked : 30;
  const since = Math.floor(Date.now() / 1000) - days * 86400;
  const [sessions, charges] = await Promise.all([
    stripeList("/checkout/sessions", since, key),
    stripeList("/charges", since, key),
  ]);
  return { days, live: key.startsWith("rk_live_"), truncated: sessions.truncated || charges.truncated, rows: buildRows(sessions.rows, charges.rows) };
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const url = new URL(request.url);
    try {
      if (request.method === "OPTIONS") return respond(null, ALLOWED_ORIGINS.has(origin) ? 204 : 403, origin);
      if (request.method !== "GET") throw new HttpError(405, "Read only.");
      if (url.pathname === "/config") {
        if (!env.GOOGLE_CLIENT_ID) throw new HttpError(500, "Admin sign-in is not configured.");
        return respond({ clientId: env.GOOGLE_CLIENT_ID }, 200, origin);
      }
      if (url.pathname === "/transactions") {
        const email = await requireAdmin(request, env);
        return respond({ email, ...(await transactions(url, env)) }, 200, origin);
      }
      throw new HttpError(404, "Not found.");
    } catch (e) {
      if (!(e instanceof HttpError)) console.error("admin", e?.message);
      return respond({ error: e instanceof HttpError ? e.message : "Something went wrong." }, e.status || 500, origin);
    }
  },
};
