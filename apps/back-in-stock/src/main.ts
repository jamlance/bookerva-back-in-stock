import "./index.css";
import {
  initBv, bvApi, makeToast, type BvToastFn,
  mountShell, statRow, dataTable, card, openModal, flash,
  fmtMoney, relTime, pill, emptyState, h, iconEl,
} from "./bv-init";

interface Variant { id: string; title: string; stock: number | null; unlimited: boolean; watch_id: number | null; }
interface Product { id: string; title: string; stock: number | null; unlimited: boolean; image: string | null; price: number; currency: string; buy_url: string | null; watch_id: number | null; variants: Variant[]; }
interface Watch { id: number; product_id: string; product_title: string; variant_id: string | null; variant_title: string | null; threshold: number; auto_notify: boolean; last_stock: number | null; image: string | null; price: number | null; currency: string | null; buy_url: string | null; waiting: number; notified: number; public_url: string; }
interface WaitRow { id: number; email: string | null; phone: string | null; notified_at: string | null; created_at: string; }
interface LogRow { id: number; product_title: string; count: number; auto: boolean; sent_by_name: string | null; created_at: string; }
interface Demand { id: number; product_title: string; variant_title: string | null; waiting: number; }
interface Settings { channels: string[]; accent: string; auto_watch_on_sellout: boolean; }

const root = document.getElementById("root")!;
let toast: BvToastFn;
let merchantName = "Merchant";
let sesOk = false, smsOk = false;
let shell: ReturnType<typeof mountShell>;
let prodSearch = "";

(async () => {
  let session;
  if (import.meta.env.DEV && !new URLSearchParams(location.search).has("inkress_session")) {
    const m = await import("./dev-mock"); m.installMockFetch(); session = m.mockSession();
  } else {
    try { session = await initBv(); }
    catch (err: any) { root.innerHTML = ""; root.append(fatal(err?.message)); return; }
  }
  toast = makeToast(session.inkress);
  merchantName = session.merchant.name || session.merchant.username || "Merchant";

  shell = mountShell({
    brandIcon: "package", brandLogo: "/logo.svg", title: "Back in Stock",
    subtitle: `${merchantName} · capture demand while you're sold out`, poweredBy: "Marketplace",
    tabs: [
      { id: "watches", label: "Watching", icon: "package", render: renderWatches },
      { id: "products", label: "Products", icon: "list", render: renderProducts },
      { id: "sent", label: "Alerts", icon: "inbox", render: renderSent },
      { id: "settings", label: "Settings", icon: "settings", render: renderSettings },
    ],
  });
})();

const sidOf = () => sessionStorage.getItem("bv_app_session_id") || localStorage.getItem("bv_app_session_id") || "";

/* ----------------------------------------------------------------- Watching */
async function renderWatches(host: HTMLElement) {
  host.append(h("div", { class: "bv-muted", style: { padding: "12px 2px" } }, "Loading…"));
  let data: { watches: Watch[]; ses_configured: boolean; sms_configured: boolean; connected: boolean };
  let demand: Demand[] = [];
  try { data = await bvApi("/api/watches"); sesOk = data.ses_configured; smsOk = data.sms_configured; demand = (await bvApi<{ demand: Demand[] }>("/api/demand")).demand; }
  catch (err: any) { host.innerHTML = ""; host.append(emptyState({ icon: "alert", title: "Couldn't load", text: err?.message })); return; }
  host.innerHTML = "";

  const totalWaiting = data.watches.reduce((s, w) => s + w.waiting, 0);
  host.append(statRow([
    { k: "Products watched", v: String(data.watches.length), icon: "package" },
    { k: "Customers waiting", v: String(totalWaiting), tone: "accent", icon: "users" },
    { k: "Notified", v: String(data.watches.reduce((s, w) => s + w.notified, 0)), tone: "ok", icon: "send" },
    { k: "Auto-notify on", v: String(data.watches.filter((w) => w.auto_notify).length), icon: "check" },
  ]));

  if (demand.length) host.append(card({ title: "Most wanted (restock guidance)", body: h("div", { class: "bs-demand" },
    ...demand.slice(0, 6).map((d) => h("div", { class: "bs-demand-row" },
      h("span", null, d.product_title + (d.variant_title ? ` — ${d.variant_title}` : "")),
      h("b", null, `${d.waiting} waiting`)))) }));

  if (!data.watches.length) { host.append(emptyState({ icon: "package", title: "Not watching anything yet", text: "Go to Products and watch an item that's out of stock — or turn on auto-watch in Settings.", action: h("button", { class: "primary", onClick: () => shell.select("products") }, "Browse products") })); return; }

  const grid = h("div", { class: "bs-grid" });
  for (const w of data.watches) {
    const label = w.product_title + (w.variant_title ? ` — ${w.variant_title}` : "");
    grid.append(h("div", { class: "bs-card" },
      h("div", { class: "bs-card-head" },
        h("div", { class: "bs-card-titlewrap" }, w.image ? h("span", { class: "bs-thumb", style: { backgroundImage: `url('${w.image}')` } }) : null, h("strong", null, label)),
        pill(`${w.waiting} waiting`, w.waiting ? "accent" : undefined)),
      h("div", { class: "bs-meta bv-muted" }, w.price != null ? fmtMoney(w.price, w.currency || "JMD") : "", w.last_stock != null ? ` · stock ${w.last_stock}` : "", ` · alert at ≤${w.threshold === 1 ? "back in stock" : w.threshold}`),
      h("label", { class: "bs-auto" }, h("input", { type: "checkbox", checked: w.auto_notify, onChange: (e: any) => toggleAuto(w, e.target.checked) }), " Auto-notify on restock"),
      h("div", { class: "bs-link" }, h("input", { class: "bs-link-input", readonly: true, value: w.public_url }), h("button", { class: "ghost sm", title: "Copy link", onClick: () => { navigator.clipboard?.writeText(w.public_url); flash("Public link copied", "success"); } }, iconEl("copy", 14))),
      h("div", { class: "bs-actions" },
        h("button", { class: "primary sm", disabled: (!sesOk && !smsOk) || !w.waiting, title: (!sesOk && !smsOk) ? "No channel configured" : !w.waiting ? "No one waiting" : "", onClick: () => notify(w) }, iconEl("send", 14), "It's back — notify"),
        h("button", { class: "ghost sm", onClick: () => viewWaitlist(w) }, "Waitlist"),
        h("button", { class: "ghost sm", onClick: () => editWatch(w) }, iconEl("edit", 14)),
        h("a", { class: "bs-open", href: w.public_url, target: "_blank", rel: "noopener" }, iconEl("external", 14)),
        h("button", { class: "ghost sm", onClick: async () => { await bvApi(`/api/watches/${w.id}`, { method: "DELETE" }); shell.select("watches"); } }, iconEl("trash", 14)))));
  }
  host.append(card({ title: "Watching", body: grid }));
  if (!sesOk && !smsOk) host.append(h("div", { class: "bs-warn" }, iconEl("alert", 15), "No delivery channel configured — collect demand now, configure email/SMS to notify."));
}

async function toggleAuto(w: Watch, on: boolean) {
  try { await bvApi(`/api/watches/${w.id}`, { method: "PATCH", body: JSON.stringify({ auto_notify: on }) }); flash(on ? "Auto-notify on" : "Auto-notify off", "success"); }
  catch (err: any) { toast(err?.message || "error", "error"); }
}
function editWatch(w: Watch) {
  const threshold = h("input", { type: "number", min: "1", value: String(w.threshold) }) as HTMLInputElement;
  const auto = h("input", { type: "checkbox", checked: w.auto_notify }) as HTMLInputElement;
  openModal({ title: `Edit watch · ${w.product_title}`, body: h("div", { class: "bs-form" },
    h("label", { class: "bs-field" }, h("span", { class: "bv-label" }, "Notify when stock reaches"), threshold),
    h("label", { class: "bs-check" }, auto, " Auto-notify the waitlist on restock")),
    actions: [{ label: "Save", primary: true, onClick: () => { void (async () => { try { await bvApi(`/api/watches/${w.id}`, { method: "PATCH", body: JSON.stringify({ threshold: Number(threshold.value) || 1, auto_notify: auto.checked }) }); flash("Saved", "success"); shell.select("watches"); } catch (e: any) { toast(e?.message || "error", "error"); } })(); } }] });
}
async function notify(w: Watch) {
  try { const r = await bvApi<{ sent: number }>(`/api/watches/${w.id}/notify`, { method: "POST" }); flash(`Notified ${r.sent} customer${r.sent === 1 ? "" : "s"}`, "success"); shell.select("watches"); }
  catch (err: any) { toast(err?.message || "Couldn't notify", "error"); }
}
async function viewWaitlist(w: Watch) {
  let rows: WaitRow[] = [];
  try { rows = (await bvApi<{ waitlist: WaitRow[] }>(`/api/watches/${w.id}/waitlist`)).waitlist; } catch { /* */ }
  openModal({ title: `Waitlist · ${w.product_title}`, body: rows.length
    ? h("table", { class: "bv-table" }, h("tbody", null, ...rows.map((r) => h("tr", null, h("td", null, r.email || r.phone || "—"), h("td", { class: "num" }, r.notified_at ? pill("notified", "ok") : pill("waiting", "accent"))))))
    : h("div", { class: "bv-muted" }, "No one waiting yet — share the public link."), actions: [{ label: "Close", onClick: () => {} }] });
}

/* ----------------------------------------------------------------- Products */
async function renderProducts(host: HTMLElement) {
  host.append(h("div", { class: "bv-muted", style: { padding: "12px 2px" } }, "Loading…"));
  let data: { products: Product[] };
  try { data = await bvApi(`/api/products${prodSearch ? `?q=${encodeURIComponent(prodSearch)}` : ""}`); }
  catch (err: any) { host.innerHTML = ""; host.append(emptyState({ icon: "alert", title: "Couldn't load products", text: err?.message })); return; }
  host.innerHTML = "";

  const search = h("input", { class: "bs-search", placeholder: "Search products…", value: prodSearch, onKeyDown: (e: any) => { if (e.key === "Enter") { prodSearch = e.target.value; shell.select("products"); } } }) as HTMLInputElement;
  const lowStock = data.products.filter((p) => !p.unlimited && !p.watch_id && (p.stock ?? 0) <= 5);
  const bulkBtn = h("button", { class: "ghost sm", disabled: !lowStock.length, onClick: () => bulkWatch(lowStock) }, iconEl("plus", 13), `Watch all low-stock (${lowStock.length})`);

  host.append(card({ title: "Products", action: h("div", { class: "bs-toolbar" }, search, bulkBtn), body: data.products.length ? h("div", { class: "bs-prodlist" },
    ...data.products.map((p) => productRow(p))) : emptyState({ icon: "list", title: "No products", text: "Add products in Inkress to watch their stock." }) }));
}
function productRow(p: Product) {
  const wrap = h("div", { class: "bs-prod" });
  const head = h("div", { class: "bs-prod-head" },
    h("div", { class: "bs-prod-info" }, p.image ? h("span", { class: "bs-thumb", style: { backgroundImage: `url('${p.image}')` } }) : h("span", { class: "bs-thumb is-empty" }),
      h("div", null, h("strong", null, p.title), h("div", { class: "bv-muted" }, p.price ? fmtMoney(p.price, p.currency) : ""))),
    stockPill(p.stock, p.unlimited),
    p.watch_id ? pill("watching", "accent") : h("button", { class: "primary sm", onClick: () => watch(p, null) }, iconEl("plus", 13), "Watch"));
  wrap.append(head);
  if (p.variants.length) {
    const vlist = h("div", { class: "bs-variants" });
    for (const v of p.variants) vlist.append(h("div", { class: "bs-variant" },
      h("span", null, v.title), stockPill(v.stock, v.unlimited),
      v.watch_id ? pill("watching", "accent") : h("button", { class: "ghost sm", onClick: () => watch(p, v) }, iconEl("plus", 12), "Watch")));
    wrap.append(vlist);
  }
  return wrap;
}
function stockPill(stock: number | null, unlimited: boolean) {
  if (unlimited) return h("span", { class: "bv-muted" }, "unlimited");
  const s = stock ?? 0;
  return s <= 0 ? pill("out of stock", "bad") : s <= 5 ? pill(`${s} left`, "warn") : h("span", null, String(s));
}
async function watch(p: Product, v: Variant | null) {
  try {
    await bvApi("/api/watches", { method: "POST", body: JSON.stringify({ product_id: p.id, product_title: p.title, variant_id: v?.id || null, variant_title: v?.title || null, threshold: 1, image: p.image, price: p.price, currency: p.currency, buy_url: p.buy_url }) });
    flash(`Watching ${p.title}${v ? ` — ${v.title}` : ""}`, "success"); shell.select("watches");
  } catch (err: any) { toast(err?.message || "error", "error"); }
}
async function bulkWatch(products: Product[]) {
  try { const r = await bvApi<{ created: number }>("/api/watches/bulk", { method: "POST", body: JSON.stringify({ products: products.map((p) => ({ product_id: p.id, product_title: p.title, threshold: 1, image: p.image, price: p.price, currency: p.currency, buy_url: p.buy_url })) }) }); flash(`Watching ${r.created} low-stock products`, "success"); shell.select("watches"); }
  catch (err: any) { toast(err?.message || "error", "error"); }
}

/* --------------------------------------------------------------------- Alerts */
async function renderSent(host: HTMLElement) {
  let log: LogRow[];
  try { log = (await bvApi<{ log: LogRow[] }>("/api/log")).log; }
  catch (err: any) { host.append(emptyState({ icon: "alert", title: "Couldn't load", text: err?.message })); return; }
  const csv = h("a", { class: "ghost sm", href: "/api/waitlist.csv", onClick: (e: any) => { e.preventDefault(); downloadCsv(); } }, iconEl("download", 13), "Export waitlists");
  host.append(card({ title: "Alerts sent", action: csv, body: log.length ? dataTable<LogRow>({
    columns: [
      { head: "When", cell: (r) => h("span", { class: "bv-muted" }, relTime(r.created_at)) },
      { head: "Product", cell: (r) => h("strong", null, r.product_title) },
      { head: "Notified", num: true, cell: (r) => `${r.count}` },
      { head: "Trigger", cell: (r) => r.auto ? pill("auto", "accent") : pill("manual") },
      { head: "By", cell: (r) => h("span", { class: "bv-muted" }, r.auto ? "scheduler" : (r.sent_by_name || "—")) },
    ], rows: log,
  }) : emptyState({ icon: "inbox", title: "No alerts sent yet", text: "When a product is back, its waitlist is notified — automatically if auto-notify is on." }) }));
}
function downloadCsv() { fetch("/api/waitlist.csv", { headers: { "X-BV-Session": sidOf() } }).then((r) => r.blob()).then((b) => { const u = URL.createObjectURL(b); const a = document.createElement("a"); a.href = u; a.download = "waitlist.csv"; a.click(); setTimeout(() => URL.revokeObjectURL(u), 10000); }).catch(() => toast("Couldn't export", "error")); }

/* ------------------------------------------------------------------ Settings */
async function renderSettings(host: HTMLElement) {
  let s: Settings;
  try { const r = await bvApi<{ settings: Settings; ses_configured: boolean; sms_configured: boolean }>("/api/settings"); s = r.settings; sesOk = r.ses_configured; smsOk = r.sms_configured; }
  catch (err: any) { host.append(emptyState({ icon: "alert", title: "Couldn't load", text: err?.message })); return; }
  const chEmail = h("input", { type: "checkbox", checked: s.channels.includes("email"), disabled: !sesOk }) as HTMLInputElement;
  const chSms = h("input", { type: "checkbox", checked: s.channels.includes("sms"), disabled: !smsOk }) as HTMLInputElement;
  const accent = h("input", { type: "color", value: s.accent || "#3b5bdb" }) as HTMLInputElement;
  const autoWatch = h("input", { type: "checkbox", checked: s.auto_watch_on_sellout }) as HTMLInputElement;
  const save = h("button", { class: "primary", onClick: async () => {
    const channels = [chEmail.checked ? "email" : "", chSms.checked ? "sms" : ""].filter(Boolean);
    try { await bvApi("/api/settings", { method: "POST", body: JSON.stringify({ channels, accent: accent.value, auto_watch_on_sellout: autoWatch.checked }) }); flash("Settings saved", "success"); }
    catch (err: any) { toast(err?.message || "error", "error"); }
  } }, iconEl("check", 15), "Save settings");
  host.append(card({ title: "Alerts & automation", body: h("div", { class: "bs-form" },
    h("div", { class: "bv-label" }, "Delivery channels"),
    h("div", { class: "bs-channels" },
      h("label", { class: "bs-check" }, chEmail, " Email", !sesOk ? h("span", { class: "bv-muted" }, " (not configured)") : null),
      h("label", { class: "bs-check" }, chSms, " SMS", !smsOk ? h("span", { class: "bv-muted" }, " (not configured)") : null),
      h("span", { class: "bv-muted", style: { fontSize: "0.78rem", fontStyle: "italic" } }, "WhatsApp — coming via the central WhatsApp hub")),
    h("label", { class: "bs-field bs-field-color" }, h("span", { class: "bv-label" }, "Accent colour"), accent),
    h("label", { class: "bs-check" }, autoWatch, " Auto-watch products the moment they sell out (creates a watch + capture page automatically)"),
    h("p", { class: "bv-muted", style: { fontSize: "0.82rem", margin: "0" } }, "Stock is polled every ~30 min; when a watched item is back, its waitlist is auto-notified (if auto-notify is on)."),
    h("div", { style: { marginTop: "6px" } }, save)) }));
}

function fatal(msg?: string) { return h("div", { class: "bv-empty", style: { margin: "40px auto" } }, h("h3", null, "Back in Stock couldn't load"), h("p", null, msg || "Open this app from the Inkress dashboard.")); }
