// Ponte Cloudflare per Vinted Radar.
// Versione 1.1.0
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

export function normalizeText(s) {
  return String(s ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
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
  return { q, domain, order, pages, min, max, exclude, include };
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
  return {
    id,
    title: String(it.title || ""),
    brand: String(it.brand_title || ""),
    size: String(it.size_title || ""),
    status: String(it.status || ""),
    price: price.amount,
    total: total.amount,
    currency: price.currency || it.currency || total.currency || "EUR",
    photo: String(photo.url || ""),
    url: /^https:\/\/www\.vinted\./.test(it.url || "") ? it.url : `https://www.vinted.${domain}/items/${id}`,
    seller: String((it.user && it.user.login) || ""),
    favourites: Number(it.favourite_count) || 0,
    uploaded: ts ? Number(ts) * 1000 : null,
  };
}

// Esclude un articolo se titolo, marca o taglia contengono una parola vietata;
// se ci sono parole obbligatorie, devono esserci tutte.
export function applyFilters(items, query) {
  const kept = [];
  let excluded = 0;
  for (const it of items) {
    const hay = normalizeText(`${it.title} ${it.brand} ${it.size}`);
    const bad = query.exclude.some((w) => hay.includes(w));
    const missing = query.include.some((w) => !hay.includes(w));
    const priceOut =
      (query.min !== null && it.price !== null && it.price < query.min) ||
      (query.max !== null && it.price !== null && it.price > query.max);
    if (bad || missing || priceOut) excluded++;
    else kept.push(it);
  }
  return { kept, excluded };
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
  const { kept, excluded } = applyFilters(items, query);
  return { items: kept, fetched: items.length, excluded, errors };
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
}
