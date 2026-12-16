# DocGrid

Batch convert PDF invoices, receipt photos, bank statements, packing slips, and custom business documents into clean, verified 2-tab Excel (`.xlsx`) workbooks and CSVs — with **zero original file retention**.

## Features

- **Batch Processing (up to 25 files):** Drag and drop mixed PDF, JPG, PNG, and WEBP documents.
- **4 Built-in Presets + Custom Schema Templates:** Invoices, Receipts, Bank Statements, Packing Slips, plus reusable user-saved custom column templates.
- **Automated Math Audit & Inline Editing:** Flags arithmetic mismatches (`Subtotal + Tax != Total`) and missing required fields so you can edit cells directly before exporting.
- **2-Tab Excel Export (`.xlsx`) & CSV:** Automatically generates linked `Summary` (1 row per document) and `Line_Items` sheets via SheetJS.
- **Zero File Retention:** Uploaded documents are processed strictly in memory and discarded immediately after extraction.
- **Account Credits & Billing Ready:** Google Sign-In with 3 free welcome credits, atomic credit ledger in Firestore, and Stripe Checkout + webhook support (`$9` Starter Pack / `$19/mo` Pro / `$39/mo` Business).
- **SEO-Ready Architecture:** 14 dedicated document-converter landing routes, per-route canonical/OpenGraph/JSON-LD injection, plus dynamic `/sitemap.xml` and `/robots.txt`.

## Local Development

```bash
bun install
bun run build
npm start
```

The server listens on `PORT` (default `8080`).

## Environment Variables (Production)

- `GEMINI_API_KEY`: Enables live multimodal PDF/image extraction via Gemini Flash.
- `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_STARTER`, `STRIPE_PRICE_PRO`, `STRIPE_PRICE_BUSINESS`: Enables live Stripe Checkout and automated credit top-ups.
- `CANONICAL_ORIGIN`: Optional canonical base URL for `sitemap.xml` and `<link rel="canonical">` (defaults to `https://docgrid-app.cloud.run`).
