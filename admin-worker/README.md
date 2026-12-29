# Admin page: transactions and refunds

`kicksondeck.store/admin` shows Stripe payments, attempts, refunds and disputes
to approved Google accounts. The page is static (`/admin`); this Worker checks
the sign-in and reads Stripe.

It is read-only on purpose. It never writes to Stripe, refuses a full `sk_` key,
and does not return order contents, shipping addresses, or contact details for
people who didn't pay. Refunds happen in Stripe, through the link on each row.

## Set up

1. **Google client ID.** In Google Cloud Console, open Google Auth Platform and
   create an OAuth client of type *Web application*. Under *Authorized JavaScript
   origins* add `https://kicksondeck.store` and `https://www.kicksondeck.store`.
   Leave redirect URIs empty. While the app is in testing, add each admin
   account as a test user. The client secret is not used.
2. **Stripe key.** In Stripe, open Developers → API keys and create a
   *restricted* key with **Read** on Checkout Sessions and on Charges, and
   nothing else. It starts with `rk_live_`.
3. **Deploy**, then set the three secrets. Until all three exist, the Worker
   refuses every request.

   ```bash
   cd admin-worker
   npx wrangler deploy
   npx wrangler secret put GOOGLE_CLIENT_ID
   npx wrangler secret put ADMIN_EMAILS      # comma-separated accounts
   npx wrangler secret put STRIPE_READ_KEY
   ```

4. If wrangler prints a URL other than `https://kod-admin.hartjosh15.workers.dev`,
   change it in both `admin/admin.js` and the CSP line of `admin/index.html`.

To add or remove someone, set `ADMIN_EMAILS` again with the full list. Don't
commit the addresses: this repo is public.

## Test

```bash
node --test admin-worker/worker.test.mjs
```
