import test from "node:test";
import assert from "node:assert/strict";
import worker, {
  parseWords, parseQuery, buildCatalogUrl, normalizeItem, applyFilters, extractCookies, _resetForTests,
  scamReason, extractDescription,
} from "../worker/worker.js";

const sample = (over = {}) => ({
  id: 1, title: "Giacca North Face", brand_title: "The North Face", size_title: "M", status: "Ottime",
  price: { amount: "45.0", currency_code: "EUR" }, total_item_price: { amount: "48.95", currency_code: "EUR" },
  photo: { url: "https://images1.vinted.net/t/x.jpg", high_resolution: { timestamp: 1764000000 } },
  url: "https://www.vinted.it/items/1-giacca", user: { login: "anna" }, favourite_count: 3, ...over,
});

test("parseWords normalizza, toglie doppioni e accenti", () => {
  assert.deepEqual(parseWords(" Rotto, DIFETTOSO;rotto\nperché "), ["rotto", "difettoso", "perche"]);
  assert.deepEqual(parseWords(""), []);
});

test("parseQuery valida i parametri", () => {
  const q = parseQuery(new URLSearchParams("q=nike&exclude=bambino&min=10&max=50,5&pages=9"));
  assert.equal(q.domain, "it");
  assert.equal(q.pages, 3);
  assert.equal(q.max, 50.5);
  assert.deepEqual(q.exclude, ["bambino"]);
  assert.throws(() => parseQuery(new URLSearchParams("q=x&domain=evil.com")));
  assert.throws(() => parseQuery(new URLSearchParams("q=x&order=boh")));
  assert.throws(() => parseQuery(new URLSearchParams("")));
});

test("buildCatalogUrl resta su vinted", () => {
  const u = new URL(buildCatalogUrl(parseQuery(new URLSearchParams("q=a b&min=5&domain=fr")), 2));
  assert.equal(u.host, "api.vinted.fr");
  assert.equal(u.pathname, "/svc-catalogue/items");
  assert.equal(u.searchParams.get("search_text"), "a b");
  assert.equal(u.searchParams.get("price_from"), "5");
  assert.equal(u.searchParams.get("page"), "2");
});

test("normalizeItem gestisce prezzo come oggetto o stringa", () => {
  const a = normalizeItem(sample());
  assert.equal(a.price, 45);
  assert.equal(a.total, 48.95);
  assert.equal(a.currency, "EUR");
  assert.equal(a.uploaded, 1764000000000);
  const b = normalizeItem(sample({ price: "12.5", currency: "EUR", url: "javascript:x", photo: null }));
  assert.equal(b.price, 12.5);
  assert.equal(b.url, "https://www.vinted.it/items/1");
  assert.equal(b.photo, "");
});

test("applyFilters esclude e richiede parole", () => {
  const items = [
    normalizeItem(sample({ id: 1, title: "Giacca bambino" })),
    normalizeItem(sample({ id: 2, title: "Giacca uomo" })),
    normalizeItem(sample({ id: 3, title: "Felpa uomo" })),
  ];
  const q = parseQuery(new URLSearchParams("q=giacca&exclude=bambino&include=giacca"));
  const { kept, excluded } = applyFilters(items, q);
  assert.deepEqual(kept.map((i) => i.id), [2]);
  assert.equal(excluded, 2);
});

test("extractCookies legge Set-Cookie", () => {
  const h = new Headers();
  h.append("Set-Cookie", "access_token_web=abc; Path=/; HttpOnly");
  h.append("Set-Cookie", "anon_id=xyz; Path=/");
  assert.deepEqual(extractCookies(h), { access_token_web: "abc", anon_id: "xyz" });
});

test("il Worker cerca, legge le descrizioni, scarta le truffe e mette CORS", async () => {
  _resetForTests();
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u === "https://www.vinted.it/") {
      const h = new Headers();
      h.append("Set-Cookie", "access_token_web=tok; Path=/");
      h.set("X-Anon-Id", "anon-1");
      return new Response("<html></html>", { status: 200, headers: h });
    }
    if (u.startsWith("https://www.vinted.it/items/")) {
      const id = u.split("/").pop().split("-")[0];
      const d = id === "9" ? "iPhone nuovo. Attenzione: vendo solo la foto!" : "Usata poco, nessun difetto";
      return new Response(`<html><head><meta property="og:description" content="${d}" /></head><body>x</body></html>`);
    }
    assert.match(init.headers.Cookie, /access_token_web=tok/);
    assert.equal(init.headers["X-Anon-Id"], "anon-1");
    assert.match(u, /^https:\/\/api\.vinted\.it\/svc-catalogue\/items\?/);
    const mk = (id, o = {}) => sample({ id, url: `https://www.vinted.it/items/${id}-giacca`, ...o });
    return Response.json({ items: [mk(7), mk(8, { title: "Giacca replica" }), mk(9)] });
  };
  const r = await worker.fetch(new Request("https://w.dev/search?q=giacca&exclude=replica",
    { headers: { Origin: "https://lucsglwrk.github.io" } }));
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("Access-Control-Allow-Origin"), "https://lucsglwrk.github.io");
  const body = await r.json();
  assert.deepEqual(body.items.map((i) => i.id), [7]);
  assert.equal(body.excluded, 2);
  assert.equal(body.checked, 2);
  assert.deepEqual(body.dropped.map((d) => d.id).sort(), [8, 9]);
  assert.match(body.dropped.find((d) => d.id === 9).reason, /possibile truffa/);
  assert.deepEqual(body.errors, []);
});

test("le frasi truffa vengono riconosciute, quelle normali no", () => {
  for (const t of ["Vendo SOLO FOTO", "vendo la foto del telefono", "Scatola vuota originale", "photo only, no phone",
                   "Nur das Foto", "seulement la photo", "alleen de foto", "Si vende solo l'immagine"]) {
    assert.ok(scamReason(t), t);
  }
  for (const t of ["Foto reali, spedisco subito", "Come da foto", "Altre foto su richiesta", "Con scatola originale"]) {
    assert.equal(scamReason(t), null, t);
  }
});

test("prezzo sospetto rispetto alla mediana", () => {
  const items = Array.from({ length: 10 }, (_, i) => normalizeItem(sample({ id: i, price: i === 0 ? "5" : "300" })));
  const on = applyFilters(items, parseQuery(new URLSearchParams("q=x&lowprice=1")));
  assert.deepEqual(on.dropped.map((d) => d.id), [0]);
  const off = applyFilters(items, parseQuery(new URLSearchParams("q=x")));
  assert.equal(off.dropped.length, 0);
});

test("marca e condizioni dal riquadro del nuovo endpoint", () => {
  const it = normalizeItem({ id: 5, title: "Iphone 17", price: { amount: "700.0", currency_code: "EUR" },
    item_box: { accessibility_label: "Iphone 17, Brand: Apple, Condizioni: Nuovo, 700.00 €", second_line: "Nuovo con cartellino" } });
  assert.equal(it.brand, "Apple");
  assert.equal(it.status, "Nuovo con cartellino");
});

test("al primo 429 il Worker smette di leggere descrizioni", async () => {
  _resetForTests();
  let pages = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u === "https://www.vinted.it/") {
      const h = new Headers(); h.append("Set-Cookie", "access_token_web=tok"); return new Response("", { headers: h });
    }
    if (u.includes("/items/")) { pages++; return new Response("slow down", { status: 429 }); }
    return Response.json({ items: Array.from({ length: 30 }, (_, i) => sample({ id: 100 + i, url: `https://www.vinted.it/items/${100 + i}-giacca` })) });
  };
  const body = await (await worker.fetch(new Request("https://w.dev/search?q=giacca"))).json();
  assert.ok(pages <= 3, `richieste dopo il 429: ${pages}`);
  assert.equal(body.items.length, 30);
  assert.match(body.errors[0], /rallentare/);
});

test("extractDescription decodifica le entità", () => {
  assert.equal(extractDescription('<meta property="og:description" content="Vendo l&#39;immagine &amp; basta">'), "Vendo l'immagine & basta");
  assert.equal(extractDescription("<html></html>"), null);
});

test("il Worker riporta l'errore se Vinted rifiuta", async () => {
  _resetForTests();
  globalThis.fetch = async () => new Response("blocked", { status: 403 });
  const r = await worker.fetch(new Request("https://w.dev/search?q=x"));
  const body = await r.json();
  assert.equal(body.items.length, 0);
  assert.match(body.errors[0], /HTTP 403/);
  const bad = await worker.fetch(new Request("https://w.dev/search?q=x&domain=evil"));
  assert.equal(bad.status, 400);
});
