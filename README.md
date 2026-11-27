# Vinted Radar

Ricerche salvate su Vinted con parole da escludere e segnalazione degli articoli nuovi.

- `site/` – app statica pubblicata su GitHub Pages (ricerche e articoli visti restano nel browser).
- `worker/worker.js` – ponte Cloudflare: `GET /search?q=…&exclude=a,b&include=…&min=&max=&order=&domain=it&pages=1..3` e `GET /health`.
- `report.txt` – esito dell'ultima verifica reale del ponte contro Vinted.

Test: `node --test tests/worker.test.mjs`
