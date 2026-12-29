/* Admin page for kicksondeck.store/admin. Read-only: it shows what the
   kod-admin Worker returns and links to Stripe for refunds. The Worker decides
   who gets in; nothing on this page is a security control. */
(() => {
  const API = "https://kod-admin.hartjosh15.workers.dev";
  const $ = (id) => document.getElementById(id);
  const LABEL = { paid: "Paid", partial_refund: "Partly refunded", refunded: "Refunded", disputed: "Disputed", processing: "Processing", failed: "Payment failed", abandoned: "Abandoned", open: "Checkout open" };
  const FILTERS = [
    { name: "All", has: () => true, hint: "" },
    { name: "Paid, not refunded", has: (r) => r.status === "paid" || r.status === "partial_refund", hint: "Stripe doesn't record whether an order shipped, so check that before you refund." },
    { name: "Refunded", has: (r) => r.refunded > 0, hint: "" },
    { name: "Disputed", has: (r) => r.status === "disputed", hint: "Answer disputes in Stripe before their deadline. Don't refund a payment that is already disputed." },
    { name: "Didn't pay", has: (r) => ["failed", "abandoned", "open"].includes(r.status), hint: "Declined cards, checkouts left unpaid, and checkouts still open." },
  ];

  let token = ""; // kept in memory only, never in browser storage
  let data = null;
  let filter = FILTERS[0];
  let request = 0;

  const el = (tag, text = "", cls = "") => {
    const n = document.createElement(tag);
    if (text) n.textContent = text;
    if (cls) n.className = cls;
    return n;
  };
  const money = (cents, currency = "usd") => (cents / 100).toLocaleString("en-US", { style: "currency", currency: currency.toUpperCase() });
  const day = (s) => new Date(s * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  const time = (s) => new Date(s * 1000).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });

  async function api(path) {
    let res;
    try { res = await fetch(API + path, { headers: token ? { Authorization: "Bearer " + token } : {}, cache: "no-store" }); }
    catch { throw new Error("Can't reach the admin service. Check your connection and try again."); }
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(body.error || "Something went wrong. Try again."), { status: res.status });
    return body;
  }

  function showSignin(message = "") {
    token = ""; data = null; request++;
    $("rows").replaceChildren(); $("totals").replaceChildren(); $("who").textContent = "";
    $("app").hidden = true; $("signin").hidden = false;
    $("signin-msg").textContent = message;
  }

  function notice(text, bad = false) {
    $("notice").textContent = text;
    $("notice").hidden = !text;
    $("notice").classList.toggle("bad", bad);
  }

  async function load() {
    const mine = ++request;
    $("refresh").disabled = true;
    try {
      const fresh = await api("/transactions?days=" + $("days").value);
      if (mine !== request) return;
      data = fresh;
      $("who").textContent = data.email;
      $("signin").hidden = true; $("app").hidden = false;
      notice([
        data.live ? "" : "Stripe test mode: these are not real payments.",
        data.truncated ? "There are more records than this page can load, so totals are incomplete. Choose a shorter period." : "",
      ].filter(Boolean).join(" "));
      render();
    } catch (e) {
      if (mine !== request) return;
      if (e.status === 401 || e.status === 403) {
        if (e.status === 403) window.google?.accounts.id.disableAutoSelect();
        showSignin(e.message);
      } else if (data) notice(e.message + " Showing the last results that loaded.", true);
      else showSignin(e.message);
    } finally {
      if (mine === request || !token) $("refresh").disabled = false;
    }
  }

  function render() {
    const usd = data.rows.filter((r) => r.currency === "usd");
    const sum = (k) => usd.reduce((n, r) => n + r[k], 0);
    $("totals").replaceChildren(...[
      ["Paid in", money(sum("collected"))],
      ["Refunded", money(sum("refunded"))],
      ["Payments", String(data.rows.filter((r) => r.collected > 0).length)],
      ["Didn't pay", String(data.rows.filter(FILTERS[4].has).length)],
    ].map(([k, v]) => { const d = el("div"); d.append(el("dt", k), el("dd", v)); return d; }));

    $("filters").replaceChildren(...FILTERS.map((f) => {
      const b = el("button", `${f.name} (${data.rows.filter(f.has).length})`);
      b.type = "button";
      b.setAttribute("aria-pressed", String(f === filter));
      b.onclick = () => { filter = f; render(); $("filters").children[FILTERS.indexOf(f)].focus(); };
      return b;
    }));
    $("hint").textContent = filter.hint;

    const rows = data.rows.filter(filter.has);
    $("rows").replaceChildren(...rows.map(line));
    $("table").hidden = !rows.length;
    $("empty").hidden = !!rows.length;
    $("empty").textContent = data.rows.length ? "No transactions match this filter." : "No transactions in this period.";
    $("csv").disabled = !rows.length;
  }

  function line(r) {
    const tr = el("tr");
    const date = el("td", day(r.created), "date"); date.append(el("small", time(r.created)));
    const order = el("td", "", "c-order"); order.append(el("span", r.ref || "No reference", "ref"));
    const status = el("td", "", "c-status"); status.append(el("span", LABEL[r.status] || r.status, "s-" + r.status));
    const tries = r.failedAttempts;
    if (r.reason) status.append(el("small", r.reason));
    if (tries > (r.status === "failed" ? 1 : 0)) status.append(el("small", `${tries} failed ${tries === 1 ? "try" : "tries"}`));
    const amount = el("td", money(r.amount, r.currency), "num");
    if (r.refunded) amount.append(el("small", money(r.refunded, r.currency) + " refunded"));
    const go = el("td", "", "go");
    if (/^pi_\w+$/.test(r.payment)) {
      const a = el("a", FILTERS[1].has(r) ? "Refund in Stripe" : "View in Stripe");
      a.href = `https://dashboard.stripe.com/${r.live ? "" : "test/"}payments/${r.payment}`;
      a.target = "_blank"; a.rel = "noopener noreferrer";
      go.append(a);
    }
    tr.append(date, order, status, el("td", r.email, "mail"), amount, go);
    return tr;
  }

  function downloadCsv() {
    // A leading = + - @ would run as a formula when opened in a spreadsheet.
    const cell = (v) => { const s = String(v ?? ""); return `"${(/^[=+\-@\t\r]/.test(s) ? "'" + s : s).replace(/"/g, '""')}"`; };
    const head = ["Date (UTC)", "Order", "Status", "Amount", "Paid in", "Refunded", "Currency", "Customer email", "Failed tries", "Decline reason", "Stripe payment"];
    const body = data.rows.filter(filter.has).map((r) => [new Date(r.created * 1000).toISOString(), r.ref, LABEL[r.status], (r.amount / 100).toFixed(2), (r.collected / 100).toFixed(2), (r.refunded / 100).toFixed(2), r.currency.toUpperCase(), r.email, r.failedAttempts, r.reason, r.payment]);
    const url = URL.createObjectURL(new Blob(["\ufeff" + [head, ...body].map((x) => x.map(cell).join(",")).join("\r\n")], { type: "text/csv" }));
    const a = el("a"); a.href = url; a.download = `kod-transactions-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  $("refresh").onclick = load;
  $("days").onchange = load;
  $("csv").onclick = downloadCsv;
  $("signout").onclick = () => { window.google?.accounts.id.disableAutoSelect(); showSignin("You're signed out."); };

  const loadGoogle = () => new Promise((ok, no) => {
    const s = document.createElement("script");
    s.src = "https://accounts.google.com/gsi/client"; s.onload = ok;
    s.onerror = () => no(new Error("Google sign-in didn't load. Turn off any blocker for this page and reload."));
    document.head.append(s);
  });

  (async () => {
    if (window.top !== window.self) return showSignin("Open this page directly, not inside another site.");
    try {
      const [{ clientId }] = await Promise.all([api("/config"), loadGoogle()]);
      google.accounts.id.initialize({ client_id: clientId, auto_select: true, callback: (r) => { token = r.credential; $("signin-msg").textContent = "Signing in…"; load(); } });
      google.accounts.id.renderButton($("google-button"), { theme: "filled_black", size: "large", text: "signin_with" });
      google.accounts.id.prompt();
    } catch (e) { showSignin(e.message); }
  })();
})();
