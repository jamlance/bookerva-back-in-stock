/** DEV-ONLY preview harness — tree-shaken from prod. */
import type { BvSession } from "./bv-init";

const PRODUCTS: any[] = [
  { id: "86", title: "Afro Fade Kit", stock: 0, unlimited: false, image: null, price: 4500, currency: "JMD", buy_url: "https://inkress.com/products/afro-fade-kit", watch_id: 1, variants: [] },
  { id: "85", title: "Beard Oil 50ml", stock: 3, unlimited: false, image: null, price: 1800, currency: "JMD", buy_url: null, watch_id: null, variants: [{ id: "851", title: "Cedar", stock: 0, unlimited: false, watch_id: null }, { id: "852", title: "Sandalwood", stock: 6, unlimited: false, watch_id: null }] },
  { id: "84", title: "Clipper Guards Set", stock: 0, unlimited: false, image: null, price: 3200, currency: "JMD", buy_url: null, watch_id: 2, variants: [] },
  { id: "83", title: "Styling Pomade", stock: 28, unlimited: false, image: null, price: 2200, currency: "JMD", buy_url: null, watch_id: null, variants: [] },
  { id: "82", title: "Gift Card", stock: null, unlimited: true, image: null, price: 0, currency: "JMD", buy_url: null, watch_id: null, variants: [] },
];
let WATCHES: any[] = [
  { id: 1, product_id: "86", product_title: "Afro Fade Kit", variant_id: null, variant_title: null, threshold: 1, auto_notify: true, last_stock: 0, image: null, price: 4500, currency: "JMD", buy_url: "https://inkress.com/products/afro-fade-kit", waiting: 7, notified: 0, public_url: location.origin + "/notify/1" },
  { id: 2, product_id: "84", product_title: "Clipper Guards Set", variant_id: null, variant_title: null, threshold: 1, auto_notify: false, last_stock: 0, image: null, price: 3200, currency: "JMD", buy_url: null, waiting: 2, notified: 5, public_url: location.origin + "/notify/2" },
];
let WID = 2;
const WAIT: Record<number, any[]> = { 1: [{ id: 1, email: "maria@example.com", phone: null, notified_at: null, created_at: new Date().toISOString() }, { id: 2, email: "devon@example.com", phone: null, notified_at: null, created_at: new Date().toISOString() }], 2: [] };
const LOG: any[] = [{ id: 1, product_title: "Clipper Guards Set", count: 5, auto: false, sent_by_name: "Front Desk", created_at: new Date(Date.now() - 9e7).toISOString() }];
let SETTINGS: any = { channels: ["email"], accent: "#3b5bdb", auto_watch_on_sellout: false };

export function installMockFetch() {
  window.fetch = async (input: any, init: any = {}) => {
    const url = typeof input === "string" ? input : input.url;
    const method = (init.method || "GET").toUpperCase();
    const u = new URL(url, location.origin);
    const body = init.body ? JSON.parse(init.body) : {};
    const json = (d: any, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { "Content-Type": "application/json" } });
    await new Promise((r) => setTimeout(r, 80));
    const wm = u.pathname.match(/\/api\/watches\/(\d+)(\/(waitlist|notify))?$/);

    if (u.pathname === "/api/products") return json({ products: PRODUCTS });
    if (u.pathname === "/api/watches" && method === "GET") return json({ watches: WATCHES, ses_configured: true, sms_configured: true, connected: true });
    if (u.pathname === "/api/watches/bulk" && method === "POST") { let created = 0; for (const p of body.products || []) { if (!WATCHES.some((w) => w.product_id === p.product_id)) { const w = { id: ++WID, product_id: p.product_id, product_title: p.product_title, variant_id: null, variant_title: null, threshold: 1, auto_notify: true, last_stock: 0, image: p.image, price: p.price, currency: p.currency, buy_url: p.buy_url, waiting: 0, notified: 0, public_url: location.origin + "/notify/" + WID }; WATCHES.unshift(w); WAIT[WID] = []; created++; } } return json({ created }); }
    if (u.pathname === "/api/watches" && method === "POST") { const p = PRODUCTS.find((x) => x.id === body.product_id); const w = { id: ++WID, product_id: body.product_id, product_title: body.product_title, variant_id: body.variant_id || null, variant_title: body.variant_title || null, threshold: 1, auto_notify: true, last_stock: p?.stock ?? 0, image: body.image, price: body.price, currency: body.currency, buy_url: body.buy_url, waiting: 0, notified: 0, public_url: location.origin + "/notify/" + WID }; WATCHES.unshift(w); if (p && !body.variant_id) p.watch_id = w.id; WAIT[WID] = []; return json({ watch: { id: w.id } }, 201); }
    if (wm && wm[3] === "waitlist") return json({ waitlist: WAIT[Number(wm[1])] || [] });
    if (wm && wm[3] === "notify") { const w = WATCHES.find((x) => x.id === Number(wm[1])); const n = w.waiting; w.notified += n; w.waiting = 0; LOG.unshift({ id: LOG.length + 1, product_title: w.product_title, count: n, auto: false, sent_by_name: "Front Desk", created_at: new Date().toISOString() }); return json({ sent: n }); }
    if (wm && method === "PATCH") { const w = WATCHES.find((x) => x.id === Number(wm[1])); Object.assign(w, body); return json({ watch: { id: w.id, threshold: w.threshold, auto_notify: w.auto_notify } }); }
    if (wm && method === "DELETE") { WATCHES = WATCHES.filter((x) => x.id !== Number(wm[1])); return json({ ok: true }); }
    if (u.pathname === "/api/demand") return json({ demand: WATCHES.filter((w) => w.waiting > 0).map((w) => ({ id: w.id, product_title: w.product_title, variant_title: w.variant_title, waiting: w.waiting })).sort((a, b) => b.waiting - a.waiting) });
    if (u.pathname === "/api/waitlist.csv") return new Response("product,variant,email,phone,status,joined\nAfro Fade Kit,,maria@example.com,,waiting,2026-05-31", { status: 200, headers: { "Content-Type": "text/csv" } });
    if (u.pathname === "/api/settings" && method === "GET") return json({ settings: SETTINGS, ses_configured: true, sms_configured: true });
    if (u.pathname === "/api/settings" && method === "POST") { SETTINGS = { ...SETTINGS, ...body }; return json({ settings: SETTINGS }); }
    if (u.pathname === "/api/log") return json({ log: LOG });
    return new Response("{}", { status: 404 });
  };
}

export function mockSession(): BvSession {
  return {
    inkress: { notify: ({ message }: any) => console.log("[toast]", message) } as any,
    merchant: { id: 183, username: "bookerva-jackjack", name: "Jack Jack Barbershop", currency_code: "JMD", email: "jack@example.com", logo: null },
    user: { id: 90, name: "Front Desk", email: "desk@jackjack.com" },
    scopes: ["products:read", "merchant_profile:read", "offline_access"],
  };
}
