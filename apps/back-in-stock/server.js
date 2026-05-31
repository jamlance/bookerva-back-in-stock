import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { mountAppCore, inkressApi } from "@inkress/apps-core";
import { openPg } from "@inkress/apps-core/pgdb";
import { openMerchantTokens } from "@inkress/apps-core/merchant-tokens";
import { sendEmail, sesConfigured } from "@inkress/apps-core/ses";
import { sendSms, snsConfigured, toE164 } from "@inkress/apps-core/sns";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? "0.0.0.0";
for (const k of ["OAUTH_CLIENT_ID", "OAUTH_CLIENT_SECRET", "INKRESS_API_BASE"]) {
  if (!process.env[k]) { console.error(`[back-in-stock] Missing env: ${k}`); process.exit(1); }
}

const db = await openPg("back_in_stock", `
  CREATE TABLE IF NOT EXISTS watches (
    id BIGSERIAL PRIMARY KEY, merchant_id BIGINT NOT NULL,
    product_id TEXT NOT NULL, product_title TEXT NOT NULL, threshold INTEGER NOT NULL DEFAULT 1,
    merchant_name TEXT, merchant_logo TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (merchant_id, product_id)
  );
  ALTER TABLE watches ADD COLUMN IF NOT EXISTS variant_id TEXT;
  ALTER TABLE watches ADD COLUMN IF NOT EXISTS variant_title TEXT;
  ALTER TABLE watches ADD COLUMN IF NOT EXISTS auto_notify BOOLEAN NOT NULL DEFAULT true;
  ALTER TABLE watches ADD COLUMN IF NOT EXISTS last_stock INTEGER;
  ALTER TABLE watches ADD COLUMN IF NOT EXISTS image TEXT;
  ALTER TABLE watches ADD COLUMN IF NOT EXISTS price NUMERIC;
  ALTER TABLE watches ADD COLUMN IF NOT EXISTS buy_url TEXT;
  ALTER TABLE watches ADD COLUMN IF NOT EXISTS currency TEXT;
  -- composite uniqueness incl. variant (drop the original table CONSTRAINT, not its index)
  ALTER TABLE watches DROP CONSTRAINT IF EXISTS watches_merchant_id_product_id_key;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_watch_uniq ON watches (merchant_id, product_id, COALESCE(variant_id,''));
  CREATE TABLE IF NOT EXISTS waitlist (
    id BIGSERIAL PRIMARY KEY, merchant_id BIGINT NOT NULL, watch_id BIGINT NOT NULL,
    email TEXT, notified_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  ALTER TABLE waitlist ADD COLUMN IF NOT EXISTS phone TEXT;
  ALTER TABLE waitlist ALTER COLUMN email DROP NOT NULL;
  ALTER TABLE waitlist DROP CONSTRAINT IF EXISTS waitlist_watch_id_email_key;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_wl_uniq ON waitlist (watch_id, COALESCE(email,''), COALESCE(phone,''));
  CREATE TABLE IF NOT EXISTS alerts (
    id BIGSERIAL PRIMARY KEY, merchant_id BIGINT NOT NULL, watch_id BIGINT, product_title TEXT,
    count INTEGER, auto BOOLEAN NOT NULL DEFAULT false, sent_by_name TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS settings (
    merchant_id BIGINT PRIMARY KEY, data JSONB NOT NULL DEFAULT '{}', updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
`);

const app = express();
const core = mountAppCore(app, {
  clientId: process.env.OAUTH_CLIENT_ID, clientSecret: process.env.OAUTH_CLIENT_SECRET,
  apiBaseUrl: process.env.INKRESS_API_BASE, frameAncestors: process.env.FRAME_ANCESTORS,
  staticDir: path.join(__dirname, "dist"),
  onBootstrap: (entry) => { tokens.save(entry.merchantId, entry.refreshToken).catch(() => {}); },
});
const tokens = await openMerchantTokens("back_in_stock", core.cfg);

const PUBLIC_BASE = (req) => process.env.PUBLIC_BASE_URL || `https://${req.get("host")}`;
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const DEFAULTS = { channels: ["email"], accent: "#3b5bdb", auto_watch_on_sellout: false };
async function getSettings(mid) { const r = await db.one(`SELECT data FROM settings WHERE merchant_id=$1`, [mid]); return { ...DEFAULTS, ...(r?.data || {}), channels: Array.isArray(r?.data?.channels) && r.data.channels.length ? r.data.channels : DEFAULTS.channels }; }

function normProduct(p, merchant) {
  const cur = p.currency || {}; const rawPrice = Number(p.price ?? 0);
  const price = cur.is_float === true ? rawPrice / 100 : rawPrice;
  const buy = p.url || p.permalink || p.public_url || (p.slug ? `https://inkress.com/products/${p.slug}` : null);
  const variants = (p.variants || p.product_variants || []).map((v) => ({
    id: String(v.id), title: v.title || v.name || [v.option1, v.option2].filter(Boolean).join(" / ") || `Variant ${v.id}`,
    stock: v.unlimited ? null : Number(v.quantity ?? v.stock ?? v.units_remaining ?? 0), unlimited: !!v.unlimited,
  }));
  return {
    id: String(p.id), title: p.title || p.name || `Product ${p.id}`,
    stock: p.unlimited ? null : Number(p.quantity ?? p.stock ?? p.units_remaining ?? p.inventory ?? 0), unlimited: !!p.unlimited,
    image: p.image || p.images?.[0]?.url || null, price, currency: cur.code || merchant?.currency_code || "JMD", buy_url: buy, variants,
  };
}
const watchStock = async (accessToken, w) => {
  try {
    const r = await inkressApi(core.cfg, accessToken, `products/${encodeURIComponent(w.product_id)}`);
    const p = r?.result || r; if (!p) return null;
    if (w.variant_id) { const v = (p.variants || p.product_variants || []).find((x) => String(x.id) === String(w.variant_id)); if (v) return v.unlimited ? Infinity : Number(v.quantity ?? v.stock ?? v.units_remaining ?? 0); return null; }
    return p.unlimited ? Infinity : Number(p.quantity ?? p.stock ?? p.units_remaining ?? p.inventory ?? 0);
  } catch { return null; }
};

// ---- Products + watches (auth) ---------------------------------------------
app.get("/api/products", core.requireSession, async (req, res) => {
  const q = String(req.query.q || "").trim();
  try {
    const r = await inkressApi(core.cfg, req.session.accessToken, `products?limit=100&order=id desc${q ? `&q=${encodeURIComponent(q)}` : ""}`);
    const watches = await db.q(`SELECT product_id, variant_id, id FROM watches WHERE merchant_id=$1`, [req.session.merchantId]);
    const wkey = (pid, vid) => `${pid}::${vid || ""}`;
    const wmap = new Map(watches.map((w) => [wkey(w.product_id, w.variant_id), w.id]));
    const products = (r?.result?.entries || []).map((p) => {
      const np = normProduct(p, req.session.data?.merchant);
      np.watch_id = wmap.get(wkey(np.id, "")) || null;
      np.variants = np.variants.map((v) => ({ ...v, watch_id: wmap.get(wkey(np.id, v.id)) || null }));
      return np;
    });
    res.json({ products });
  } catch (err) { res.status(502).json({ error: "products_failed", message: err?.message }); }
});

app.get("/api/watches", core.requireSession, async (req, res) => {
  const watches = await db.q(`SELECT * FROM watches WHERE merchant_id=$1 ORDER BY id DESC`, [req.session.merchantId]);
  const counts = await db.q(`SELECT watch_id, COUNT(*)::int AS waiting, COUNT(notified_at)::int AS notified FROM waitlist WHERE merchant_id=$1 GROUP BY watch_id`, [req.session.merchantId]);
  const cmap = new Map(counts.map((c) => [String(c.watch_id), c]));
  res.json({
    watches: watches.map((w) => ({ id: w.id, product_id: w.product_id, product_title: w.product_title, variant_id: w.variant_id, variant_title: w.variant_title,
      threshold: w.threshold, auto_notify: w.auto_notify, last_stock: w.last_stock, image: w.image, price: w.price != null ? Number(w.price) : null, currency: w.currency, buy_url: w.buy_url,
      waiting: cmap.get(String(w.id))?.waiting || 0, notified: cmap.get(String(w.id))?.notified || 0,
      public_url: `${PUBLIC_BASE(req)}/notify/${w.id}` })),
    ses_configured: sesConfigured(), sms_configured: snsConfigured(), connected: await tokens.hasToken(req.session.merchantId),
  });
});

async function upsertWatch(req, b) {
  const m = req.session.data?.merchant || {};
  return db.one(`INSERT INTO watches (merchant_id, product_id, product_title, variant_id, variant_title, threshold, auto_notify, image, price, currency, buy_url, merchant_name, merchant_logo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     ON CONFLICT (merchant_id, product_id, COALESCE(variant_id,'')) DO UPDATE SET threshold=$6, auto_notify=$7, product_title=$3, image=$8, price=$9, buy_url=$11 RETURNING *`,
    [req.session.merchantId, String(b.product_id), String(b.product_title || "Product"), b.variant_id ? String(b.variant_id) : null, b.variant_title || null,
      Math.max(1, Number(b.threshold) || 1), b.auto_notify !== false, b.image || null, b.price != null ? round2(b.price) : null, b.currency || m.currency_code || "JMD", b.buy_url || null, m.name || null, m.logo || m.logo_url || null]);
}
app.post("/api/watches", core.requireSession, async (req, res) => {
  if (!req.body?.product_id) return res.status(400).json({ error: "no_product" });
  const row = await upsertWatch(req, req.body);
  res.status(201).json({ watch: { id: row.id } });
});
app.post("/api/watches/bulk", core.requireSession, async (req, res) => {
  const items = Array.isArray(req.body?.products) ? req.body.products.slice(0, 100) : [];
  let created = 0;
  for (const p of items) { try { await upsertWatch(req, p); created++; } catch { /* */ } }
  res.json({ created });
});
app.patch("/api/watches/:id", core.requireSession, async (req, res) => {
  const b = req.body || {};
  const w = await db.one(`SELECT * FROM watches WHERE id=$1 AND merchant_id=$2`, [req.params.id, req.session.merchantId]);
  if (!w) return res.status(404).json({ error: "not_found" });
  const u = await db.one(`UPDATE watches SET threshold=$1, auto_notify=$2 WHERE id=$3 RETURNING *`,
    [b.threshold != null ? Math.max(1, Number(b.threshold)) : w.threshold, b.auto_notify != null ? !!b.auto_notify : w.auto_notify, w.id]);
  res.json({ watch: { id: u.id, threshold: u.threshold, auto_notify: u.auto_notify } });
});
app.delete("/api/watches/:id", core.requireSession, async (req, res) => {
  await db.run(`DELETE FROM waitlist WHERE watch_id=$1 AND merchant_id=$2`, [req.params.id, req.session.merchantId]);
  await db.run(`DELETE FROM watches WHERE id=$1 AND merchant_id=$2`, [req.params.id, req.session.merchantId]);
  res.json({ ok: true });
});

app.get("/api/watches/:id/waitlist", core.requireSession, async (req, res) => {
  const rows = await db.q(`SELECT id, email, phone, notified_at, created_at FROM waitlist WHERE watch_id=$1 AND merchant_id=$2 ORDER BY created_at DESC`, [req.params.id, req.session.merchantId]);
  res.json({ waitlist: rows });
});

// Demand insights — most-wanted out-of-stock items by waitlist size
app.get("/api/demand", core.requireSession, async (req, res) => {
  const rows = await db.q(`SELECT w.id, w.product_title, w.variant_title, COUNT(wl.id) FILTER (WHERE wl.notified_at IS NULL)::int AS waiting
    FROM watches w LEFT JOIN waitlist wl ON wl.watch_id=w.id WHERE w.merchant_id=$1 GROUP BY w.id ORDER BY waiting DESC`, [req.session.merchantId]);
  res.json({ demand: rows.filter((r) => r.waiting > 0) });
});

app.get("/api/waitlist.csv", core.requireSession, async (req, res) => {
  const rows = await db.q(`SELECT w.product_title, w.variant_title, wl.email, wl.phone, wl.notified_at, wl.created_at
    FROM waitlist wl JOIN watches w ON w.id=wl.watch_id WHERE wl.merchant_id=$1 ORDER BY wl.created_at DESC`, [req.session.merchantId]);
  const esc = (s) => `"${String(s ?? "").replace(/"/g, '""')}"`;
  const lines = rows.map((r) => [r.product_title, r.variant_title || "", r.email || "", r.phone || "", r.notified_at ? "notified" : "waiting", r.created_at?.toISOString?.() || r.created_at].map(esc).join(","));
  res.setHeader("Content-Type", "text/csv"); res.setHeader("Content-Disposition", `attachment; filename="waitlist.csv"`);
  res.send(["product,variant,email,phone,status,joined", ...lines].join("\n"));
});

async function notifyWatch(mid, w, settings, byName, auto) {
  const waiting = await db.q(`SELECT * FROM waitlist WHERE watch_id=$1 AND notified_at IS NULL`, [w.id]);
  const shop = w.merchant_name || "the shop";
  const channels = settings.channels || ["email"];
  let sent = 0;
  for (const person of waiting) {
    let ok = false;
    try {
      if (channels.includes("email") && person.email && sesConfigured()) { await sendEmail({ to: person.email, subject: `${w.product_title} is back in stock — ${shop}`, html: backInStockEmail(shop, w, settings.accent) }); ok = true; }
      if (channels.includes("sms") && person.phone && snsConfigured()) { await sendSms({ to: toE164(person.phone), message: `${w.product_title} is back at ${shop}!${w.buy_url ? ` ${w.buy_url}` : ""}` }); ok = true; }
    } catch { /* */ }
    if (ok) { await db.run(`UPDATE waitlist SET notified_at=now() WHERE id=$1`, [person.id]); sent++; }
  }
  if (sent) await db.run(`INSERT INTO alerts (merchant_id, watch_id, product_title, count, auto, sent_by_name) VALUES ($1,$2,$3,$4,$5,$6)`, [mid, w.id, w.product_title, sent, !!auto, byName || null]);
  return sent;
}

app.post("/api/watches/:id/notify", core.requireSession, async (req, res) => {
  const w = await db.one(`SELECT * FROM watches WHERE id=$1 AND merchant_id=$2`, [req.params.id, req.session.merchantId]);
  if (!w) return res.status(404).json({ error: "not_found" });
  if (!sesConfigured() && !snsConfigured()) return res.status(400).json({ error: "no_channel", message: "No delivery channel configured." });
  const sent = await notifyWatch(req.session.merchantId, w, await getSettings(req.session.merchantId), req.actor?.name, false);
  res.json({ sent });
});

app.get("/api/settings", core.requireSession, async (req, res) => res.json({ settings: await getSettings(req.session.merchantId), ses_configured: sesConfigured(), sms_configured: snsConfigured() }));
app.post("/api/settings", core.requireSession, async (req, res) => {
  const b = req.body || {};
  const data = { channels: Array.isArray(b.channels) ? b.channels.filter((c) => ["email", "sms"].includes(c)) : DEFAULTS.channels, accent: /^#[0-9a-fA-F]{6}$/.test(b.accent) ? b.accent : DEFAULTS.accent, auto_watch_on_sellout: !!b.auto_watch_on_sellout };
  await db.run(`INSERT INTO settings (merchant_id, data, updated_at) VALUES ($1,$2,now()) ON CONFLICT (merchant_id) DO UPDATE SET data=$2, updated_at=now()`, [req.session.merchantId, JSON.stringify(data)]);
  res.json({ settings: { ...DEFAULTS, ...data } });
});

app.get("/api/log", core.requireSession, async (req, res) => res.json({ log: await db.q(`SELECT * FROM alerts WHERE merchant_id=$1 ORDER BY created_at DESC LIMIT 80`, [req.session.merchantId]) }));

// ---- PUBLIC no-auth "notify me" page ---------------------------------------
app.get("/notify/:watchId", async (req, res) => {
  const w = await db.one(`SELECT * FROM watches WHERE id=$1`, [req.params.watchId]).catch(() => null);
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  if (!w) return res.status(404).send(publicShell("Not found", `<p>This product isn't being tracked.</p>`));
  res.send(notifyPage(w, await getSettings(w.merchant_id)));
});
app.post("/api/public/notify/:watchId", express.json(), async (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  const phone = String(req.body?.phone || "").trim();
  if (!email && !phone) return res.status(400).json({ error: "bad_input" });
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: "bad_email" });
  const w = await db.one(`SELECT * FROM watches WHERE id=$1`, [req.params.watchId]).catch(() => null);
  if (!w) return res.status(404).json({ error: "not_found" });
  await db.run(`INSERT INTO waitlist (merchant_id, watch_id, email, phone) VALUES ($1,$2,$3,$4) ON CONFLICT (watch_id, COALESCE(email,''), COALESCE(phone,'')) DO NOTHING`, [w.merchant_id, w.id, email || null, phone || null]);
  res.json({ ok: true });
});

// ---- Scheduler: poll watched products → auto-notify on restock; auto-watch on sell-out
async function runScheduler() {
  try {
    const merchants = await db.q(`SELECT DISTINCT merchant_id FROM watches`);
    for (const { merchant_id: mid } of merchants) {
      let accessToken; try { accessToken = await tokens.accessTokenFor(mid); } catch { continue; }
      const settings = await getSettings(mid);
      const watches = await db.q(`SELECT * FROM watches WHERE merchant_id=$1`, [mid]);
      for (const w of watches) {
        const stock = await watchStock(accessToken, w);
        if (stock == null) continue;
        const prev = w.last_stock;
        await db.run(`UPDATE watches SET last_stock=$1 WHERE id=$2`, [stock === Infinity ? 999999 : stock, w.id]);
        // restock crossing: was below threshold (or 0/unknown), now at/above threshold
        if (w.auto_notify && stock >= w.threshold && (prev == null || prev < w.threshold)) {
          const waiting = await db.one(`SELECT COUNT(*)::int AS n FROM waitlist WHERE watch_id=$1 AND notified_at IS NULL`, [w.id]);
          if (waiting?.n > 0) await notifyWatch(mid, w, settings, null, true).catch(() => {});
        }
      }
      // auto-watch on sell-out
      if (settings.auto_watch_on_sellout) {
        try {
          const r = await inkressApi(core.cfg, accessToken, `products?limit=100&order=id desc`);
          const watchedIds = new Set(watches.filter((w) => !w.variant_id).map((w) => String(w.product_id)));
          for (const raw of (r?.result?.entries || [])) {
            const p = normProduct(raw, { currency_code: settings.currency }); if (p.unlimited) continue;
            if (p.stock <= 0 && !watchedIds.has(p.id)) {
              const m = await db.one(`SELECT merchant_name, merchant_logo FROM watches WHERE merchant_id=$1 LIMIT 1`, [mid]).catch(() => ({}));
              await db.run(`INSERT INTO watches (merchant_id, product_id, product_title, threshold, auto_notify, image, price, currency, buy_url, merchant_name, merchant_logo)
                VALUES ($1,$2,$3,1,true,$4,$5,$6,$7,$8,$9) ON CONFLICT (merchant_id, product_id, COALESCE(variant_id,'')) DO NOTHING`,
                [mid, p.id, p.title, p.image, p.price, p.currency, p.buy_url, m?.merchant_name || null, m?.merchant_logo || null]).catch(() => {});
            }
          }
        } catch { /* */ }
      }
    }
  } catch (err) { console.error(`[back-in-stock] scheduler: ${err?.message}`); }
}
setInterval(runScheduler, 30 * 60 * 1000); setTimeout(runScheduler, 40000);

core.mountSpaFallback();
app.listen(PORT, HOST, () => console.log(`[back-in-stock] listening on ${HOST}:${PORT}`));

// ---- html helpers ----------------------------------------------------------
function esc(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function money(n, c) { try { return new Intl.NumberFormat("en-JM", { style: "currency", currency: c, minimumFractionDigits: 0 }).format(n); } catch { return `${c} ${n}`; } }
function backInStockEmail(shop, w, accent = "#3b5bdb") {
  const label = `${esc(w.product_title)}${w.variant_title ? ` — ${esc(w.variant_title)}` : ""}`;
  return `<div style="font-family:system-ui,sans-serif;max-width:460px;margin:0 auto;text-align:center;color:#1a1a1a;">
    ${w.image ? `<img src="${esc(w.image)}" alt="" style="width:140px;height:140px;object-fit:cover;border-radius:14px;margin:0 auto 12px;border:1px solid #eee">` : ""}
    <h2 style="margin:0 0 6px;">${label} is back! 🎉</h2>
    <p style="color:#555;">Good news — it's available again at <b>${esc(shop)}</b>${w.price != null ? ` for <b>${money(Number(w.price), w.currency || "JMD")}</b>` : ""}. Get it before it's gone.</p>
    ${w.buy_url ? `<a href="${esc(w.buy_url)}" style="display:inline-block;margin:8px 0 4px;padding:13px 28px;background:${esc(accent)};color:#fff;border-radius:10px;text-decoration:none;font-weight:700;">Buy it now</a>` : ""}
    <p style="color:#aaa;font-size:12px;margin-top:18px;">You asked to be notified · ${esc(shop)} via Marketplace</p></div>`;
}
function publicShell(title, inner, accent = "#3b5bdb") {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
  <style>body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;margin:0;background:#f6f7f9;color:#1f2430;display:grid;place-items:center;min-height:100vh;padding:20px}
  .card{background:#fff;border:1px solid #e9ebef;border-radius:18px;box-shadow:0 12px 40px rgba(20,25,40,.1);max-width:420px;width:100%;padding:28px;text-align:center}
  .logo{width:64px;height:64px;border-radius:18px;object-fit:cover;margin:0 auto 12px;display:block;border:1px solid #eee}
  .pimg{width:120px;height:120px;border-radius:14px;object-fit:cover;margin:0 auto 12px;display:block;border:1px solid #eee}
  h1{font-size:1.4rem;margin:0 0 4px}.sub{color:#6b7280;margin:0 0 18px}
  input{width:100%;box-sizing:border-box;padding:12px 14px;border:1px solid #d4d8df;border-radius:10px;font-size:15px;margin-bottom:10px}
  button{width:100%;padding:13px;border:0;border-radius:10px;background:${accent};color:#fff;font-size:15px;font-weight:600;cursor:pointer}
  .accent{height:3px;background:${accent};border-radius:99px;margin:-28px -28px 20px;border-radius:18px 18px 0 0}
  .ok{color:#2f9e44;font-weight:600}.foot{color:#aab;font-size:12px;margin-top:18px}</style></head>
  <body><div class="card"><div class="accent"></div>${inner}</div></body></html>`;
}
function notifyPage(w, s) {
  const accent = (s?.accent && /^#[0-9a-fA-F]{6}$/.test(s.accent)) ? s.accent : "#3b5bdb";
  const media = w.image ? `<img class="pimg" src="${esc(w.image)}" alt="">` : (w.merchant_logo ? `<img class="logo" src="${esc(w.merchant_logo)}" alt="">` : "");
  const label = `${esc(w.product_title)}${w.variant_title ? ` — ${esc(w.variant_title)}` : ""}`;
  const smsOn = (s?.channels || []).includes("sms");
  return publicShell(`${w.product_title} — notify me`, `${media}
    <h1>${label}</h1>
    <p class="sub">Out of stock at <b>${esc(w.merchant_name || "our shop")}</b>. Leave your details and we'll tell you the moment it's back.</p>
    <form id="f"><input id="e" type="email" placeholder="you@email.com" autocomplete="email">${smsOn ? `<input id="p" type="tel" placeholder="Phone for SMS (optional)">` : ""}<button type="submit">Notify me</button></form>
    <div id="done" style="display:none" class="ok">✓ You're on the list — we'll let you know when it's back.</div>
    <div class="foot">powered by Marketplace</div>
    <script>document.getElementById('f').addEventListener('submit',async(ev)=>{ev.preventDefault();const e=document.getElementById('e').value;const pe=document.getElementById('p');const p=pe?pe.value:'';if(!e&&!p){alert('Enter an email or phone.');return;}const r=await fetch('/api/public/notify/${w.id}',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:e,phone:p})});if(r.ok){document.getElementById('f').style.display='none';document.getElementById('done').style.display='block';}else{alert('Please check your details.');}});</script>`, accent);
}
