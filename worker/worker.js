// Ponte Cloudflare per Vinted Radar.
// Versione 1.3.0
// Rotte fisse:
//   GET /health                      stato del ponte e della sessione Vinted
//   GET /search?q=...&exclude=a,b    ricerca nel catalogo, risultati già filtrati
// Nessun proxy generico: parametri validati, dominio da una lista chiusa.

export const ALLOWED_ORIGIN = "https://lucsglwrk.github.io";
export const DOMAINS = ["it", "fr", "es", "de", "at", "be", "nl", "pt", "pl", "co.uk", "com"];
export const ORDERS = ["newest_first", "relevance", "price_low_to_high", "price_high_to_low"];
const PER_PAGE = 96;
const MAX_PAGES = 3;
const MAX_WORDS = 20;
const SESSION_TTL_MS = 25 * 60 * 1000;
const RESULT_TTL_MS = 60 * 1000;
const UA = "Mozilla/5.0 (compatible; VintedRadar/1.0; uso personale)";

const sessions = new Map(); // dominio -> { cookie, anonId, expires }
const LOCALES = { it: "it-IT", fr: "fr-FR", es: "es-ES", de: "de-DE", at: "de-AT", be: "fr-BE", nl: "nl-NL", pt: "pt-PT", pl: "pl-PL", "co.uk": "en-GB", com: "en-US" };
const results = new Map();  // url -> { body, expires }
const descCache = new Map(); // dominio:id -> { text, expires }
const DESC_TTL_MS = 6 * 60 * 60 * 1000;
const LOW_PRICE_RATIO = 0.2;
// Il piano gratuito permette 50 sottorichieste per chiamata: sessione + pagine + descrizioni.
const DESC_PER_CALL = 20;
const DESC_CONCURRENCY = 3;

export function normalizeText(s) {
  return String(s ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[\u2018\u2019`]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

// "rotto, difettoso;replica" -> ["rotto","difettoso","replica"]
export function parseWords(raw) {
  if (!raw) return [];
  const words = String(raw)
    .split(/[,;\n]+/)
    .map(normalizeText)
    .filter((w) => w.length >= 2 && w.length <= 40);
  return [...new Set(words)].slice(0, MAX_WORDS);
}

function num(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(String(v).replace(",", "."));
  return Number.isFinite(n) && n >= 0 && n < 1e6 ? n : null;
}

export function parseQuery(params) {
  const q = (params.get("q") || "").trim();
  if (q.length > 80) throw new Error("La ricerca è troppo lunga (max 80 caratteri)");
  const domain = params.get("domain") || "it";
  if (!DOMAINS.includes(domain)) throw new Error("Dominio non supportato: " + domain);
  const order = params.get("order") || "newest_first";
  if (!ORDERS.includes(order)) throw new Error("Ordinamento non valido");
  const pages = Math.min(MAX_PAGES, Math.max(1, parseInt(params.get("pages") || "1", 10) || 1));
  const min = num(params.get("min"));
  const max = num(params.get("max"));
  const exclude = parseWords(params.get("exclude"));
  const include = parseWords(params.get("include"));
  if (!q && !include.length) throw new Error("Scrivi cosa cercare");
  const on = (k) => params.get(k) !== "0";
  return { q, domain, order, pages, min, max, exclude, include, scam: on("scam"), deep: on("deep"), lowprice: params.get("lowprice") === "1", debug: params.get("debug") === "1" };
}

export function buildCatalogUrl(query, page) {
  // Endpoint usato da vinted_scraper 5.2 (novembre 2026): host api., percorso svc-catalogue.
  const u = new URL(`https://api.vinted.${query.domain}/svc-catalogue/items`);
  u.searchParams.set("search_text", query.q);
  u.searchParams.set("order", query.order);
  u.searchParams.set("per_page", String(PER_PAGE));
  u.searchParams.set("page", String(page));
  if (query.min !== null) u.searchParams.set("price_from", String(query.min));
  if (query.max !== null) u.searchParams.set("price_to", String(query.max));
  return u.toString();
}

function money(p) {
  if (p === null || p === undefined) return { amount: null, currency: null };
  if (typeof p === "object") return { amount: num(p.amount), currency: p.currency_code || null };
  return { amount: num(p), currency: null };
}

export function normalizeItem(it, domain = "it") {
  const price = money(it.price);
  const total = money(it.total_item_price);
  const photo = it.photo || (Array.isArray(it.photos) ? it.photos[0] : null) || {};
  const ts = photo.high_resolution && photo.high_resolution.timestamp;
  const id = Number(it.id);
  const box = it.item_box || {};
  const label = String(box.accessibility_label || "");
  const brandFromBox = (label.match(/(?:Brand|Marca|Marque|Marke|Merk|Marka)\s*:\s*([^,]+)/i) || [])[1] || "";
  return {
    id,
    title: String(it.title || ""),
    brand: String(it.brand_title || brandFromBox).trim(),
    size: String(it.size_title || ""),
    status: String(it.status || box.second_line || ""),
    price: price.amount,
    total: total.amount,
    currency: price.currency || it.currency || total.currency || "EUR",
    photo: String(photo.url || ""),
    url: /^https:\/\/www\.vinted\./.test(it.url || "") ? it.url : `https://www.vinted.${domain}/items/${id}`,
    seller: String((it.user && it.user.login) || ""),
    favourites: Number(it.favourite_count) || 0,
    uploaded: ts ? Number(ts) * 1000 : null,
    description: typeof it.description === "string" ? it.description : "",
  };
}

// Frasi tipiche degli annunci truffa ("vendo solo la foto", "scatola vuota"...),
// in italiano e nelle lingue che compaiono su vinted.it. Il testo è già normalizzato
// (minuscolo, senza accenti).
export const SCAM_PATTERNS = [
  /\bsolo (?:la |una |le |l'|l )?(?:foto|immagin[ei])\b/,
  /\bvendo (?:solo )?(?:la |una |le |l'|l )?(?:foto|immagin[ei])\b/,
  /\b(?:foto|immagine) (?:del|dell|della|dello) (?:prodotto|articolo|oggetto|telefono|cellulare)\b/,
  /\bimmagine digitale\b/,
  /\bfoto stampat[ae]\b/,
  /\bsolo (?:la )?scatola\b/,
  /\bscatola vuota\b/,
  /\bnon (?:e|si tratta di) (?:il|l|un|una) (?:prodotto|oggetto|articolo|telefono|cellulare) (?:vero|reale|fisico)\b/,
  /\b(?:only|just) (?:a |the )?(?:photo|picture|image|box)\b/,
  /\b(?:photo|picture|image|box) only\b/,
  /\bempty box\b/,
  /\bprinted (?:photo|picture)\b/,
  /\bseulement (?:la |une )?(?:photo|boite)\b/,
  /\b(?:photo|boite) (?:uniquement|seulement)\b/,
  /\bboite vide\b/,
  /\bnur (?:das |ein |den )?(?:foto|bild|karton)\b/,
  /\bleerer? karton\b/,
  /\bsolo (?:la |una )?(?:imagen|caja)\b/,
  /\bcaja vacia\b/,
  /\balleen (?:de |een )?(?:foto|doos)\b/,
  /\blege doos\b/,
  /\bscreenshot\b/,
];

export function scamReason(text) {
  const t = normalizeText(text);
  for (const re of SCAM_PATTERNS) {
    const m = t.match(re);
    if (m) return m[0];
  }
  return null;
}

function median(nums) {
  const a = nums.filter((n) => n !== null && n > 0).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

// Filtra gli articoli e dice perché ognuno è stato scartato.
// Parole escluse e frasi truffa valgono su titolo, marca, taglia e, se letta, descrizione;
// le parole obbligatorie solo su titolo, marca e taglia.
export function applyFilters(items, query, descriptions = new Map()) {
  const kept = [];
  const dropped = [];
  const ref = query.lowprice && items.length >= 8 ? median(items.map((i) => i.price)) : null;
  for (const it of items) {
    const base = normalizeText(`${it.title} ${it.brand} ${it.size}`);
    const desc = descriptions.get(it.id);
    const all = desc ? `${base} ${normalizeText(desc)}` : base;
    let reason = null;
    const bad = query.exclude.find((w) => all.includes(w));
    if (bad) reason = `parola esclusa «${bad}»`;
    if (!reason && query.include.some((w) => !base.includes(w))) reason = "manca una parola obbligatoria";
    if (!reason && it.price !== null &&
        ((query.min !== null && it.price < query.min) || (query.max !== null && it.price > query.max))) {
      reason = "fuori dal prezzo";
    }
    if (!reason && query.scam) {
      const s = scamReason(all);
      if (s) reason = `possibile truffa: «${s}»`;
    }
    if (!reason && ref !== null && it.price !== null && it.price < ref * LOW_PRICE_RATIO) {
      reason = `prezzo sospetto (mediana ${ref.toFixed(0)})`;
    }
    if (reason) dropped.push({ id: it.id, title: it.title, price: it.price, currency: it.currency, url: it.url, reason });
    else kept.push(it);
  }
  return { kept, excluded: dropped.length, dropped };
}

// Legge la descrizione dalla pagina pubblica dell'articolo (meta og:description),
// come fa vinted_scraper: l'endpoint JSON dei dettagli è bloccato dall'anti-bot.
export function extractDescription(html) {
  const m = html.match(/<meta[^>]+(?:property|name)=["'](?:og:description|description)["'][^>]*>/i);
  if (!m) return null;
  const c = m[0].match(/content=["']([^"']*)["']/i);
  if (!c) return null;
  return c[1]
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

async function readHead(r, maxBytes = 200000) {
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let html = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    html += dec.decode(value, { stream: true });
    if (/og:description["'][^>]*>/i.test(html) || html.includes("</head>") || size > maxBytes) break;
  }
  reader.cancel().catch(() => {});
  return html;
}

async function fetchDescription(domain, id, url, sess) {
  const key = `${domain}:${id}`;
  const hit = descCache.get(key);
  if (hit && hit.expires > Date.now()) return hit.text;
  // L'URL con lo slug evita il redirect, che costerebbe una sottorichiesta in più.
  const target = /^https:\/\/www\.vinted\.[a-z.]+\/items\/\d+-/.test(url) ? url : `https://www.vinted.${domain}/items/${id}`;
  const r = await fetch(target, {
    headers: { "User-Agent": UA, Accept: "text/html", "Accept-Language": `${LOCALES[domain]},en;q=0.5`, Cookie: sess.cookie },
  });
  if (!r.ok) { r.body && r.body.cancel(); throw new Error(`HTTP ${r.status}`); }
  const text = extractDescription(await readHead(r)) || "";
  descCache.set(key, { text, expires: Date.now() + DESC_TTL_MS });
  if (descCache.size > 5000) descCache.delete(descCache.keys().next().value);
  return text;
}

export function extractCookies(headers) {
  const list = typeof headers.getSetCookie === "function"
    ? headers.getSetCookie()
    : (headers.get("set-cookie") || "").split(/,(?=\s*[A-Za-z0-9_\-]+=)/);
  const jar = {};
  for (const c of list) {
    const pair = c.split(";")[0];
    const i = pair.indexOf("=");
    if (i > 0) jar[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
  }
  return jar;
}

async function getSession(domain, force = false) {
  const s = sessions.get(domain);
  if (!force && s && s.expires > Date.now()) return s;
  const r = await fetch(`https://www.vinted.${domain}/`, {
    headers: { "User-Agent": UA, Accept: "text/html", "Accept-Language": `${LOCALES[domain]},en;q=0.5` },
    redirect: "follow",
  });
  const jar = extractCookies(r.headers);
  if (!jar.access_token_web) {
    throw new Error(`Vinted non ha dato una sessione (HTTP ${r.status})`);
  }
  const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ");
  const anonId = (r.headers.get("X-Anon-Id") || jar.anon_id || "").trim();
  const sess = { cookie, anonId, expires: Date.now() + SESSION_TTL_MS };
  sessions.set(domain, sess);
  return sess;
}

async function fetchPage(query, page) {
  const url = buildCatalogUrl(query, page);
  for (let attempt = 0; attempt < 2; attempt++) {
    const sess = await getSession(query.domain, attempt > 0);
    const site = `https://www.vinted.${query.domain}`;
    const locale = LOCALES[query.domain];
    const headers = {
      "User-Agent": UA, Accept: "application/json, text/plain, */*", "Accept-Language": `${locale},en;q=0.5`,
      Origin: site, Referer: site + "/", Locale: locale, Platform: "web", "X-Next-App": "marketplace-web",
      Cookie: sess.cookie,
    };
    if (sess.anonId) headers["X-Anon-Id"] = sess.anonId;
    const r = await fetch(url, { headers });
    if ((r.status === 401 || r.status === 403) && attempt === 0) continue; // sessione scaduta: riprova
    if (!r.ok) throw new Error(`Vinted ha risposto HTTP ${r.status} alla pagina ${page}`);
    const data = await r.json();
    return Array.isArray(data.items) ? data.items : [];
  }
  throw new Error("Sessione Vinted rifiutata");
}

export async function search(query) {
  const errors = [];
  const raw = [];
  for (let p = 1; p <= query.pages; p++) {
    try {
      const items = await fetchPage(query, p);
      raw.push(...items);
      if (items.length < PER_PAGE) break;
    } catch (e) {
      errors.push(String(e.message || e));
      break;
    }
  }
  const seen = new Set();
  const items = [];
  for (const it of raw) {
    if (!it || seen.has(it.id)) continue;
    seen.add(it.id);
    items.push(normalizeItem(it, query.domain));
  }
  // Prima passata senza descrizioni: si leggono le descrizioni solo di chi la supera.
  const descriptions = new Map();
  let checked = 0;
  let unchecked = 0;
  if (query.deep && (query.scam || query.exclude.length)) {
    const first = applyFilters(items, query).kept;
    const cached = (it) => { const h = descCache.get(`${query.domain}:${it.id}`); return h && h.expires > Date.now(); };
    let budget = DESC_PER_CALL;
    const todo = [];
    for (const it of first) {
      if (cached(it)) descriptions.set(it.id, descCache.get(`${query.domain}:${it.id}`).text);
      else if (budget > 0) { todo.push(it); budget--; }
      else unchecked++;
    }
    let failures = 0;
    let limited = false;
    const codes = {};
    if (todo.length) {
      const sess = await getSession(query.domain);
      // Poche richieste alla volta: oltre, Vinted risponde 429. Al primo 429 ci si ferma
      // e il resto si legge ai prossimi aggiornamenti (le descrizioni lette restano in memoria).
      for (let i = 0; i < todo.length && !limited; i += DESC_CONCURRENCY) {
        await Promise.all(todo.slice(i, i + DESC_CONCURRENCY).map(async (it) => {
          try { descriptions.set(it.id, await fetchDescription(query.domain, it.id, it.url, sess)); }
          catch (e) {
            failures++;
            const c = String(e.message || e);
            if (c === "HTTP 429") limited = true;
            codes[c] = (codes[c] || 0) + 1;
          }
        }));
      }
      unchecked += todo.filter((it) => !descriptions.has(it.id)).length;
    }
    checked = descriptions.size;
    if (limited) errors.push("Vinted ha chiesto di rallentare: le descrizioni mancanti si leggono ai prossimi aggiornamenti");
    else if (failures) errors.push(`${failures} descrizioni non lette (${Object.entries(codes).map(([c, n]) => `${c} ×${n}`).join(", ")})`);
  }
  for (const it of items) if (it.description && !descriptions.has(it.id)) descriptions.set(it.id, it.description);
  const { kept, excluded, dropped } = applyFilters(items, query, descriptions);
  if (query.debug) return { keys: raw[0] ? Object.keys(raw[0]) : [], sample: raw[0] || null, errors };
  const reasons = {};
  for (const d of dropped) { const k = d.reason.split(":")[0].split(" (")[0].replace(/ «.*/, ""); reasons[k] = (reasons[k] || 0) + 1; }
  return { items: kept, fetched: items.length, excluded, reasons, dropped: dropped.slice(0, 100), checked, unchecked, errors };
}

function cors(origin) {
  return {
    "Access-Control-Allow-Origin": origin === ALLOWED_ORIGIN || /^http:\/\/localhost(:\d+)?$/.test(origin || "") ? origin : ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Vary": "Origin",
  };
}

function json(body, status, origin) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...cors(origin) },
  });
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) });
    if (request.method !== "GET") return json({ error: "Metodo non permesso" }, 405, origin);

    if (url.pathname === "/health") {
      const domain = DOMAINS.includes(url.searchParams.get("domain")) ? url.searchParams.get("domain") : "it";
      try {
        await getSession(domain, true);
        return json({ ok: true, domain, session: "ok" }, 200, origin);
      } catch (e) {
        return json({ ok: false, domain, errors: [String(e.message || e)] }, 200, origin);
      }
    }

    if (url.pathname === "/search") {
      let query;
      try {
        query = parseQuery(url.searchParams);
      } catch (e) {
        return json({ error: String(e.message || e) }, 400, origin);
      }
      const key = JSON.stringify(query);
      const hit = results.get(key);
      if (hit && hit.expires > Date.now()) return json(hit.body, 200, origin);
      const body = { ...(await search(query)), at: Date.now() };
      if (!body.errors.length) results.set(key, { body, expires: Date.now() + RESULT_TTL_MS });
      if (results.size > 200) results.delete(results.keys().next().value);
      return json(body, 200, origin);
    }

    return json({ error: "Rotta sconosciuta. Usa /search o /health" }, 404, origin);
  },
};

export function _resetForTests() {
  sessions.clear();
  results.clear();
  descCache.clear();
}
