// Everything shown here may contain text chosen by trackers, so it is only ever inserted as text, never as HTML.
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c !== null && c !== undefined));
  return node;
};
const row = (...cells) => el("tr", {}, ...cells.map((c) => el("td", {}, c instanceof Node ? c : String(c ?? ""))));
const time = (ts) => (ts ? new Date(ts).toLocaleString() : "");
const button = (label, onclick) => el("button", { type: "button", textContent: label, onclick: () => run(onclick) });

let pay = null;
let oldest = null;

function say(text, bad = false) {
  $("message").textContent = text;
  $("message").className = bad ? "bad" : "";
  $("message").hidden = !text;
}

async function api(method, path, body) {
  const res = await fetch(`/api/${path}`, { method, headers: body && { "content-type": "application/json" }, body: body && JSON.stringify(body) });
  const data = await res.json().catch(() => ({ error: `The server answered ${res.status}` }));
  if (res.status === 401 && path !== "login") { showLogin(); throw new Error("Sign in first"); }
  if (!res.ok) throw new Error(data.error);
  return data;
}

async function run(fn) {
  try { say(""); await fn(); } catch (err) { say(err.message, true); }
}

function onSubmit(id, fn) {
  $(id).addEventListener("submit", (e) => {
    e.preventDefault();
    run(() => fn(Object.fromEntries(new FormData(e.target)), e.target));
  });
}

function showLogin() {
  $("login").hidden = false;
  $("tabs").hidden = $("logout").hidden = $("default-password").hidden = true;
  for (const s of document.querySelectorAll("section")) s.hidden = true;
}

const TABS = { activity: showActivity, blocking: showBlocking, passes: showPasses, sales: showSales, settings: showSettings };
async function show(name) {
  $("login").hidden = true;
  $("tabs").hidden = $("logout").hidden = false;
  for (const s of document.querySelectorAll("section")) s.hidden = s.id !== name;
  for (const b of $("tabs").children) b.toggleAttribute("aria-current", b.dataset.tab === name);
  history.replaceState(null, "", `#${name}`);
  await Promise.all([TABS[name](), remindPassword()]);
}

async function remindPassword() {
  $("default-password").hidden = !(await api("GET", "password")).isDefault;
}
$("go-password").onclick = () => run(async () => {
  await show("settings");
  $("password-form").scrollIntoView();
  $("password-form").elements.current.focus();
});
onSubmit("password-form", async ({ current, next, again }, form) => {
  if (next !== again) throw new Error("The two new passwords are not the same");
  await api("POST", "password", { current, next });
  form.reset();
  await remindPassword();
  say("Password changed");
});

// ---- Activity ----
const KINDS = { dns: "Lookup", tls: "HTTPS attempt", http: "Full request" };
let filter = {};

function eventRow(e) {
  let details = "";
  if (e.kind === "dns") details = e.qtype;
  if (e.kind === "http") {
    const lines = [
      ...e.query.map(([k, v]) => `?${k} = ${v}`), ...e.cookies.map(([k, v]) => `cookie ${k} = ${v}`),
      ...e.headers.map(([k, v]) => `${k}: ${v}`), ...(e.body ? ["", e.body] : []),
    ];
    details = el("details", {}, el("summary", { textContent: `${e.method} ${e.path}` }), el("pre", { textContent: lines.join("\n") }));
  }
  return row(time(e.ts), KINDS[e.kind], e.client, e.domain, details,
    button("Allow", async () => { await api("POST", "rules", { domain: e.domain, action: "allow" }); say(`${e.domain} is now allowed for every device`); }));
}

async function loadEvents(before) {
  const params = new URLSearchParams(Object.entries(filter).filter(([, v]) => v));
  if (before) params.set("before", before);
  const events = await api("GET", `events?${params}`);
  if (!before) $("events").replaceChildren();
  $("events").append(...events.map(eventRow));
  if (events.length) oldest = events.at(-1).id;
  $("older").hidden = events.length < 100;
  if (!before && !events.length) $("events").append(row("Nothing here yet"));
}

async function showActivity() {
  const s = await api("GET", "status");
  const share = s.today.queries ? Math.round((100 * s.today.blocked) / s.today.queries) : 0;
  const numbers = {
    "Lookups today": s.today.queries.toLocaleString(), "Blocked today": `${s.today.blocked.toLocaleString()} (${share}%)`,
    "Names on blocklists": (s.dns?.names ?? 0).toLocaleString(), "Records held": s.records.toLocaleString(),
  };
  $("numbers").replaceChildren(...Object.entries(numbers).map(([k, v]) => el("div", {}, el("dt", { textContent: k }), el("dd", { textContent: v }))));
  const warnings = [];
  if (!s.dns?.running) warnings.push("The DNS service is not running, so nothing is being blocked.");
  else if (!s.dns.names) warnings.push("No blocklist is loaded yet.");
  if (s.dns?.upstreamError) warnings.push(`Trouble with a DNS server: ${s.dns.upstreamError}`);
  if (s.payments?.error) warnings.push(`Payments are not available: ${s.payments.error}`);
  if (s.payments?.warning) warnings.push(s.payments.warning);
  $("warnings").replaceChildren(...warnings.map((w) => el("li", { textContent: w })));
  await loadEvents();
}
onSubmit("filter", async (values) => { filter = values; await loadEvents(); });
$("older").onclick = () => run(() => loadEvents(oldest));
$("wipe").onclick = () => run(async () => {
  if (!confirm("Delete every held record? This cannot be undone.")) return;
  const { deleted } = await api("DELETE", "events");
  await showActivity();
  say(`Deleted ${deleted} records`);
});

// ---- Blocking ----
async function showBlocking() {
  const [rules, lists, hosts] = await Promise.all([api("GET", "rules"), api("GET", "lists"), api("GET", "hosts")]);
  $("hosts").replaceChildren(...hosts.map((h) => row(h.name, h.ip,
    button("Remove", async () => { await api("DELETE", `hosts/${encodeURIComponent(h.name)}/${encodeURIComponent(h.ip)}`); await showBlocking(); }))));
  $("rules").replaceChildren(...rules.map((r) => row(r.domain, r.action === "block" ? "Blocked" : "Allowed",
    button("Remove", async () => { await api("DELETE", `rules/${encodeURIComponent(r.domain)}`); await showBlocking(); }))));
  $("lists").replaceChildren(...lists.map((l) => {
    const on = el("input", { type: "checkbox", checked: Boolean(l.enabled), ariaLabel: `Use ${l.url}` });
    on.onchange = () => run(() => api("PUT", `lists/${l.id}`, { enabled: on.checked }));
    const sale = el("input", { type: "checkbox", checked: Boolean(l.for_sale), ariaLabel: `Names on ${l.url} can be unblocked for payment` });
    sale.onchange = () => run(() => api("PUT", `lists/${l.id}`, { forSale: sale.checked }));
    return row(on, sale, l.url, l.domains?.toLocaleString(), l.error ? `Failed: ${l.error}` : time(l.updated_at) || "Waiting",
      button("Remove", async () => { await api("DELETE", `lists/${l.id}`); await showBlocking(); }));
  }));
}
onSubmit("add-rule", async (v, form) => { await api("POST", "rules", v); form.reset(); await showBlocking(); });
onSubmit("add-host", async (v, form) => { await api("POST", "hosts", v); form.reset(); await showBlocking(); });
onSubmit("add-list", async (v, form) => { await api("POST", "lists", v); form.reset(); await showBlocking(); say("Added. It is being downloaded now."); });
$("refresh").onclick = () => run(async () => { await api("POST", "lists/refresh"); say("Refreshing. This takes a minute or so."); });

// ---- Passes and sales ----
async function loadPay() { pay = (await api("GET", "status")).payments; }
const coinOf = (network, asset) => pay?.coins?.find((c) => c.network === network && (!asset || c.asset.toLowerCase() === asset.toLowerCase()));
function txLink(tx, network) {
  if (!tx) return "";
  const explorer = coinOf(network ?? (tx.startsWith("0x") ? pay?.coins?.find((c) => c.network.startsWith("eip155:"))?.network : pay?.coins?.[0]?.network))?.explorer;
  if (!explorer) return tx;
  return el("a", { href: explorer + encodeURIComponent(tx), target: "_blank", rel: "noreferrer", textContent: `${tx.slice(0, 10)}…` });
}
async function showPasses() {
  await loadPay();
  const STATUS = { active: "Active", pending: "Waiting for payment", unsettled: "Payment not confirmed", revoked: "Stopped" };
  $("grants").replaceChildren(...(await api("GET", "grants")).map((g) => {
    const over = g.status === "active" && g.expires_at && g.expires_at < Date.now();
    const act = (label, method, path) => button(label, async () => { await api(method, path); await showPasses(); });
    return row(g.domain ? `All, for ${g.domain}` : g.client, over ? "Ended" : STATUS[g.status], g.status === "active" ? time(g.expires_at) || "No end" : "", g.source === "paid" ? "Paid" : "You", txLink(g.tx),
      g.status === "active" && !over ? act("Stop", "DELETE", `grants/${g.id}`) : g.status === "unsettled" ? act("Activate", "POST", `grants/${g.id}/activate`) : "");
  }));
}
onSubmit("add-pass", async (v) => { await api("POST", "grants", { client: v.client.trim(), hours: Number(v.hours) }); await showPasses(); });

function amount(units, coin) {
  if (!coin) return `${units} units`;
  const s = units.padStart(coin.decimals + 1, "0");
  const cut = s.length - coin.decimals;
  return `${s.slice(0, cut)}.${s.slice(cut).replace(/0+$/, "") || "0"} ${coin.currency}`;
}
async function showSales() {
  await loadPay();
  const lines = (pay?.coins ?? []).map((c) => `${c.name}: ${c.currency} goes to ${c.payTo}${c.isDefault ? ". This is SlewCity, the default. Set your own address to get paid." : ""}`);
  if (pay?.developerFee) lines.push(`On top of each Algorand sale, the buyer also sends ${amount(pay.developerFee.amount, { decimals: 6, currency: "USDC" })} to AlgoHole's developer, ${pay.developerFee.payTo}.`);
  $("wallet").replaceChildren(...(lines.length ? lines : ["Payments are not set up yet."]).map((l) => el("li", { textContent: l })));
  $("sold").replaceChildren(...(await api("GET", "sales")).map((s) =>
    row(time(s.ts), { data: "Data", unblock: "Unblocked domain" }[s.kind] ?? "Ad pass", amount(s.amount, coinOf(s.network, s.asset)), s.payer ? `${s.payer.slice(0, 10)}…` : "", txLink(s.tx, s.network), s.detail)));
}

// ---- Settings ----
async function showSettings() {
  const [settings, status] = await Promise.all([api("GET", "settings"), api("GET", "status")]);
  for (const [name, value] of Object.entries(settings)) {
    const input = $("settings-form").elements[name];
    if (input.type === "checkbox") input.checked = value;
    else input.value = Array.isArray(value) ? value.join(", ") : value;
  }
  $("ca").hidden = !status.collector?.intercept;
  await showWallets();
}
async function showWallets() {
  const wallets = await api("GET", "wallets");
  for (const [name, { value, source }] of Object.entries(wallets)) $("wallets-form").elements[name].value = source === "default" ? "" : value;
  return `${wallets.payTo.value} ${wallets.evmPayTo.value}`;
}
onSubmit("wallets-form", async (values, form) => {
  await api("PUT", "wallets", values);
  form.elements.password.value = "";
  const wanted = await showWallets();
  say("Saved. Checking the new addresses...");
  // The payment service picks them up within seconds and reports back.
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await loadPay();
    if (pay?.wallets !== wanted) continue;
    if (pay.error) throw new Error(`Saved, but payments are off: ${pay.error}`);
    if (!pay.ready) continue;
    if (pay.warning) throw new Error(`Saved, but: ${pay.warning}`);
    return say(`Saved. ${pay.coins.map((c) => `Sales on ${c.name} now go to ${c.payTo}`).join(". ")}.`);
  }
  throw new Error("Saved, but the payment service has not answered yet. Look at the Sales page in a minute.");
});
onSubmit("settings-form", async (values, form) => {
  for (const box of form.querySelectorAll("[type=checkbox]")) values[box.name] = box.checked;
  await api("PUT", "settings", values);
  await showSettings();
  say("Saved. Changes apply within a second or two.");
});

// ---- Start ----
onSubmit("login", async (v, form) => { await api("POST", "login", v); form.reset(); await show("activity"); });
$("logout").onclick = () => run(async () => { await api("POST", "logout"); showLogin(); });
for (const b of $("tabs").children) b.onclick = () => run(() => show(b.dataset.tab));
run(() => show(Object.hasOwn(TABS, location.hash.slice(1)) ? location.hash.slice(1) : "activity"))
  .then(() => { if (!$("login").hidden) say(""); });
