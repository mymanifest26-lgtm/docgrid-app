import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import multer from 'multer';
import { PDFDocument } from 'pdf-lib';
import { GoogleGenAI, Type } from '@google/genai';
import Stripe from 'stripe';
import { initializeApp as initializeAdminApp, getApps } from 'firebase-admin/app';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';
import { getFirestore as getAdminFirestore, FieldValue } from 'firebase-admin/firestore';
import { extractPdfLocally } from './lib/localPdfExtractor.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const firebaseConfigPath = path.join(__dirname, 'firebase-applet-config.json');
const firebaseConfig = JSON.parse(fs.readFileSync(firebaseConfigPath, 'utf8'));

const adminApp =
  getApps().length > 0
    ? getApps()[0]
    : initializeAdminApp({ projectId: firebaseConfig.projectId });

const adminAuth = getAdminAuth(adminApp);
const adminDb = getAdminFirestore(adminApp, firebaseConfig.firestoreDatabaseId);

const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || '';
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';
const STRIPE_PRICE_STARTER = process.env.STRIPE_PRICE_STARTER || '';
const STRIPE_PRICE_PRO = process.env.STRIPE_PRICE_PRO || '';
const STRIPE_PRICE_BUSINESS = process.env.STRIPE_PRICE_BUSINESS || '';

const stripe = STRIPE_SECRET_KEY ? new Stripe(STRIPE_SECRET_KEY) : null;
const genai = GEMINI_API_KEY ? new GoogleGenAI({ apiKey: GEMINI_API_KEY }) : null;

const FREE_SIGNUP_CREDITS = 25;
const FREE_GUEST_MAX_FILES = 2;
const FREE_GUEST_MAX_PAGES = 10;
const ADSENSE_CLIENT_ID = process.env.ADSENSE_CLIENT_ID || '';
const ADMIN_EMAIL = 'mymanifest26@gmail.com';
const PAYMENT_LINKS = {
  starter: process.env.PAYMENT_LINK_STARTER || '',
  pro: process.env.PAYMENT_LINK_PRO || '',
  business: process.env.PAYMENT_LINK_BUSINESS || ''
};
const guestRateMap = new Map();

function checkGuestRateLimit(ip) {
  const now = Date.now();
  const windowMs = 60 * 60 * 1000;
  const maxReqs = 25;
  const entry = guestRateMap.get(ip) || [];
  const recent = entry.filter((ts) => now - ts < windowMs);
  if (recent.length >= maxReqs) {
    guestRateMap.set(ip, recent);
    return false;
  }
  recent.push(now);
  guestRateMap.set(ip, recent);
  if (guestRateMap.size > 5000) {
    guestRateMap.clear();
  }
  return true;
}

const PRESET_CONFIG = {
  invoices: {
    label: 'Invoices',
    columns: ['File_Name', 'Vendor', 'Invoice_Number', 'Invoice_Date', 'Due_Date', 'Currency', 'Subtotal', 'Tax', 'Total', 'Status_Flag'],
    promptFocus:
      'Extract accounting invoice header fields (Vendor, Invoice_Number, Invoice_Date YYYY-MM-DD, Due_Date YYYY-MM-DD, Currency 3-letter ISO, Subtotal numeric, Tax numeric, Total numeric) and every line item (Description, Quantity, Unit_Price, Line_Total).'
  },
  receipts: {
    label: 'Receipts',
    columns: ['File_Name', 'Merchant', 'Date', 'Category', 'Payment_Method', 'Currency', 'Tax', 'Total', 'Status_Flag'],
    promptFocus:
      'Extract expense receipt fields (Merchant, Date YYYY-MM-DD, Category such as Meals/Travel/Supplies/Software/Utilities, Payment_Method, Currency 3-letter ISO, Tax numeric, Total numeric) and all purchased line items.'
  },
  bank_statements: {
    label: 'Bank Statements',
    columns: ['File_Name', 'Bank_Name', 'Account_Last4', 'Statement_Period', 'Currency', 'Opening_Balance', 'Closing_Balance', 'Transaction_Count', 'Status_Flag'],
    promptFocus:
      'Extract bank statement summary (Bank_Name, Account_Last4, Statement_Period, Currency, Opening_Balance, Closing_Balance, Transaction_Count) and every individual transaction into lineItems with Description (date + payee), Quantity=1, Unit_Price=signed amount (negative for debit, positive for credit), Line_Total=running balance or signed amount.'
  },
  packing_slips: {
    label: 'Packing Slips',
    columns: ['File_Name', 'Order_Number', 'Ship_Date', 'Sender', 'Receiver', 'Tracking_Number', 'Total_Qty', 'Total_Weight', 'Status_Flag'],
    promptFocus:
      'Extract shipping / logistics packing slip header fields (Order_Number, Ship_Date YYYY-MM-DD, Sender, Receiver, Tracking_Number, Total_Qty numeric, Total_Weight) and all item SKU lines into lineItems (Description including SKU, Quantity, Unit_Price=0 if absent, Line_Total=Quantity).'
  },
  custom: {
    label: 'Custom Schema',
    columns: ['File_Name', 'Vendor', 'Document_Number', 'Date', 'Total', 'Status_Flag'],
    promptFocus: 'Extract the exact custom columns requested by the user and any tabular line items present.'
  }
};

const CANONICAL_ORIGIN = (process.env.CANONICAL_ORIGIN || 'https://docgrid-app.cloud.run').replace(/\/+$/, '');
const seoRoutesPath = path.join(__dirname, 'seo-routes.json');
const SEO_ROUTES_LIST = JSON.parse(fs.readFileSync(seoRoutesPath, 'utf8'));
const SEO_ROUTES_MAP = Object.fromEntries(SEO_ROUTES_LIST.map((r) => [r.path, r]));

const app = express();

// Raw body needed for Stripe webhook verification before JSON middleware
app.post('/api/billing/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  if (!stripe || !STRIPE_WEBHOOK_SECRET) {
    return res.status(503).json({ error: 'Stripe webhook is not configured yet.' });
  }
  const sig = req.headers['stripe-signature'];
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, sig, STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  try {
    if (event.type === 'checkout.session.completed') {
      const session = event.data.object;
      const uid = session.metadata?.uid;
      const planKey = session.metadata?.planKey;
      const creditsToAdd = Number(session.metadata?.credits || 0);
      if (uid && creditsToAdd > 0) {
        await grantCreditsAtomic({
          uid,
          creditsToAdd,
          plan: planKey || 'starter',
          type: planKey === 'starter' ? 'pack_purchase' : 'pro_subscription',
          description: `Stripe ${planKey || 'credit'} checkout (+${creditsToAdd} credits)`,
          stripeCustomerId: typeof session.customer === 'string' ? session.customer : undefined
        });
      }
    }
    res.json({ received: true });
  } catch (err) {
    console.error('Webhook handling failed:', err);
    res.status(500).json({ error: 'Failed to process webhook.' });
  }
});

app.use(express.json({ limit: '2mb' }));

// Memory-only storage enforces Zero File Retention — original uploads never touch disk or cloud storage
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    files: 25,
    fileSize: 15 * 1024 * 1024
  },
  fileFilter: (_req, file, cb) => {
    const allowed = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];
    if (allowed.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error(`Unsupported file type: ${file.mimetype}. Upload PDF, JPG, PNG, or WEBP.`));
    }
  }
});

async function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Authentication required. Please sign in with Google.' });
  }
  const idToken = header.slice('Bearer '.length).trim();
  try {
    const decoded = await adminAuth.verifyIdToken(idToken);
    req.user = {
      uid: decoded.uid,
      email: decoded.email || '',
      emailVerified: Boolean(decoded.email_verified),
      name: decoded.name || decoded.email || 'User'
    };
    next();
  } catch (err) {
    console.error('Token verification failed:', err.message);
    return res.status(401).json({ error: 'Invalid or expired sign-in session. Please sign in again.' });
  }
}

function requireAdmin(req, res, next) {
  if (!req.user || req.user.email !== ADMIN_EMAIL || !req.user.emailVerified) {
    return res.status(403).json({ error: 'Admin access required.' });
  }
  next();
}

async function ensureUserProfile(user) {
  const profileRef = adminDb.collection('userProfiles').doc(user.uid);
  const now = new Date().toISOString();

  return adminDb.runTransaction(async (tx) => {
    const snap = await tx.get(profileRef);
    if (snap.exists) {
      return snap.data();
    }
    const profile = {
      uid: user.uid,
      email: user.email,
      displayName: user.name,
      credits: FREE_SIGNUP_CREDITS,
      plan: 'free',
      createdAt: now,
      updatedAt: now
    };
    tx.set(profileRef, profile);
    const ledgerRef = adminDb.collection('creditTransactions').doc();
    tx.set(ledgerRef, {
      ownerId: user.uid,
      delta: FREE_SIGNUP_CREDITS,
      type: 'signup_bonus',
      description: `Welcome bonus — ${FREE_SIGNUP_CREDITS} free document credits`,
      createdAt: now
    });
    return profile;
  });
}

async function grantCreditsAtomic({ uid, creditsToAdd, plan, type, description, stripeCustomerId }) {
  const profileRef = adminDb.collection('userProfiles').doc(uid);
  const now = new Date().toISOString();
  await adminDb.runTransaction(async (tx) => {
    const snap = await tx.get(profileRef);
    const current = snap.exists ? snap.data() : null;
    const nextCredits = (current?.credits || 0) + creditsToAdd;
    const updatePayload = {
      credits: nextCredits,
      plan: plan || current?.plan || 'starter',
      updatedAt: now
    };
    if (stripeCustomerId) {
      updatePayload.stripeCustomerId = stripeCustomerId;
    }
    tx.set(profileRef, updatePayload, { merge: true });
    const ledgerRef = adminDb.collection('creditTransactions').doc();
    tx.set(ledgerRef, {
      ownerId: uid,
      delta: creditsToAdd,
      type,
      description,
      createdAt: now
    });
  });
}

async function countFilePages(file) {
  if (file.mimetype !== 'application/pdf') return 1;
  try {
    const pdfDoc = await PDFDocument.load(file.buffer, { ignoreEncryption: true });
    return Math.max(1, pdfDoc.getPageCount());
  } catch {
    return 1;
  }
}

function toNumber(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string') {
    const cleaned = val.replace(/[^0-9.-]/g, '');
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function validateSummaryRow(row, preset) {
  const issues = [];
  if (preset === 'invoices') {
    const sub = toNumber(row.Subtotal);
    const tax = toNumber(row.Tax);
    const total = toNumber(row.Total);
    if (sub > 0 && total > 0 && Math.abs(sub + tax - total) > 0.05) {
      issues.push(`Math mismatch: Subtotal (${sub.toFixed(2)}) + Tax (${tax.toFixed(2)}) != Total (${total.toFixed(2)})`);
    }
    if (!row.Vendor) issues.push('Missing Vendor');
    if (!row.Invoice_Number) issues.push('Missing Invoice #');
  } else if (preset === 'receipts') {
    if (!row.Merchant) issues.push('Missing Merchant');
    if (toNumber(row.Total) <= 0) issues.push('Check Total');
  } else if (preset === 'packing_slips') {
    if (!row.Order_Number) issues.push('Missing Order #');
    if (toNumber(row.Total_Qty) <= 0) issues.push('Check Total Qty');
  }
  return issues;
}

async function extractSingleFileWithGemini(file, presetKey, columns) {
  const preset = PRESET_CONFIG[presetKey] || PRESET_CONFIG.invoices;
  const prompt = [
    `You are a high-precision financial and logistics document data extractor.`,
    preset.promptFocus,
    `Return ONLY valid JSON matching the schema.`,
    `For summaryFields, return an array of { key, value } covering these exact keys: ${columns.filter((c) => c !== 'File_Name' && c !== 'Status_Flag').join(', ')}.`,
    `Use empty string "" if a field is genuinely absent. Format numeric amounts cleanly (e.g. "1240.50") without currency symbols; put the 3-letter ISO currency code in Currency.`,
    `For lineItems, extract every table row or item listed in the document. If there are no line items, return an empty array.`
  ].join('\n');

  const response = await genai.models.generateContent({
    model: 'gemini-2.5-flash',
    contents: [
      {
        role: 'user',
        parts: [
          { text: prompt },
          {
            inlineData: {
              mimeType: file.mimetype,
              data: file.buffer.toString('base64')
            }
          }
        ]
      }
    ],
    config: {
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          summaryFields: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                key: { type: Type.STRING },
                value: { type: Type.STRING }
              },
              required: ['key', 'value']
            }
          },
          lineItems: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                Description: { type: Type.STRING },
                Quantity: { type: Type.STRING },
                Unit_Price: { type: Type.STRING },
                Line_Total: { type: Type.STRING }
              },
              required: ['Description', 'Quantity', 'Unit_Price', 'Line_Total']
            }
          }
        },
        required: ['summaryFields', 'lineItems']
      }
    }
  });

  const parsed = JSON.parse(response.text || '{}');
  const row = { File_Name: file.originalname };
  for (const col of columns) {
    if (col !== 'File_Name' && col !== 'Status_Flag') {
      row[col] = '';
    }
  }
  for (const field of parsed.summaryFields || []) {
    if (field && typeof field.key === 'string') {
      row[field.key] = field.value ?? '';
    }
  }

  const issues = validateSummaryRow(row, presetKey);
  row.Status_Flag = issues.length > 0 ? issues.join('; ') : 'Verified';

  const docRef =
    row.Invoice_Number || row.Order_Number || row.Document_Number || row.Merchant || row.Bank_Name || file.originalname;

  const lineItems = (parsed.lineItems || []).map((item, idx) => ({
    File_Name: file.originalname,
    Document_Ref: docRef,
    Line_No: idx + 1,
    Description: item.Description || '',
    Quantity: item.Quantity || '1',
    Unit_Price: item.Unit_Price || '0.00',
    Line_Total: item.Line_Total || '0.00'
  }));

  return { row, lineItems, warningCount: issues.length > 0 ? 1 : 0 };
}

function buildSampleBatch(presetKey) {
  if (presetKey === 'receipts') {
    const summaryRows = [
      {
        File_Name: 'receipt_delta_air.jpg',
        Merchant: 'Delta Air Lines',
        Date: '2026-11-18',
        Category: 'Travel',
        Payment_Method: 'Visa ••4242',
        Currency: 'USD',
        Tax: '34.20',
        Total: '412.20',
        Status_Flag: 'Verified'
      },
      {
        File_Name: 'receipt_bluebottle.jpg',
        Merchant: 'Blue Bottle Coffee',
        Date: '2026-11-19',
        Category: 'Meals',
        Payment_Method: 'Apple Pay',
        Currency: 'USD',
        Tax: '1.65',
        Total: '21.40',
        Status_Flag: 'Verified'
      },
      {
        File_Name: 'receipt_staples_scan.pdf',
        Merchant: 'Staples Business Depot',
        Date: '2026-11-21',
        Category: 'Office Supplies',
        Payment_Method: 'Mastercard ••8819',
        Currency: 'USD',
        Tax: '8.40',
        Total: '118.40',
        Status_Flag: 'Verified'
      }
    ];
    const lineItemRows = [
      { File_Name: 'receipt_delta_air.jpg', Document_Ref: 'Delta Air Lines', Line_No: 1, Description: 'Main Cabin Roundtrip SFO-NYC', Quantity: '1', Unit_Price: '378.00', Line_Total: '378.00' },
      { File_Name: 'receipt_bluebottle.jpg', Document_Ref: 'Blue Bottle Coffee', Line_No: 1, Description: 'Gibraltar Espresso & Almond Croissant', Quantity: '2', Unit_Price: '9.88', Line_Total: '19.75' },
      { File_Name: 'receipt_staples_scan.pdf', Document_Ref: 'Staples Business Depot', Line_No: 1, Description: 'Thermal Shipping Labels (4x6, 500pk)', Quantity: '4', Unit_Price: '27.50', Line_Total: '110.00' }
    ];
    return {
      title: 'Sample Batch — 3 Expense Receipts',
      columns: PRESET_CONFIG.receipts.columns,
      summaryRows,
      lineItemRows,
      currency: 'USD',
      totalAmount: 552.0,
      warningCount: 0
    };
  }

  if (presetKey === 'bank_statements') {
    const summaryRows = [
      {
        File_Name: 'mercury_checking_nov2026.pdf',
        Bank_Name: 'Mercury Business Checking',
        Account_Last4: '7821',
        Statement_Period: '2026-11-01 to 2026-11-30',
        Currency: 'USD',
        Opening_Balance: '18420.50',
        Closing_Balance: '21685.00',
        Transaction_Count: '4',
        Status_Flag: 'Verified'
      }
    ];
    const lineItemRows = [
      { File_Name: 'mercury_checking_nov2026.pdf', Document_Ref: 'Mercury ••7821', Line_No: 1, Description: '2026-11-03 Stripe Payout #4491', Quantity: '1', Unit_Price: '4850.00', Line_Total: '23270.50' },
      { File_Name: 'mercury_checking_nov2026.pdf', Document_Ref: 'Mercury ••7821', Line_No: 2, Description: '2026-11-09 AWS Cloud Services', Quantity: '1', Unit_Price: '-412.50', Line_Total: '22858.00' },
      { File_Name: 'mercury_checking_nov2026.pdf', Document_Ref: 'Mercury ••7821', Line_No: 3, Description: '2026-11-15 Figma Organization Plan', Quantity: '1', Unit_Price: '-90.00', Line_Total: '22768.00' },
      { File_Name: 'mercury_checking_nov2026.pdf', Document_Ref: 'Mercury ••7821', Line_No: 4, Description: '2026-11-24 DHL Express Freight Billing', Quantity: '1', Unit_Price: '-1083.00', Line_Total: '21685.00' }
    ];
    return {
      title: 'Sample Batch — Business Bank Statement',
      columns: PRESET_CONFIG.bank_statements.columns,
      summaryRows,
      lineItemRows,
      currency: 'USD',
      totalAmount: 21685.0,
      warningCount: 0
    };
  }

  if (presetKey === 'packing_slips') {
    const summaryRows = [
      {
        File_Name: 'packingslip_ORD88412.pdf',
        Order_Number: 'ORD-88412',
        Ship_Date: '2026-12-01',
        Sender: 'Pacific Fulfillment Hub',
        Receiver: 'Northstar Retail LLC',
        Tracking_Number: '1Z999AA10123456784',
        Total_Qty: '48',
        Total_Weight: '18.4 kg',
        Status_Flag: 'Verified'
      },
      {
        File_Name: 'packingslip_ORD88419.pdf',
        Order_Number: 'ORD-88419',
        Ship_Date: '2026-12-02',
        Sender: 'Pacific Fulfillment Hub',
        Receiver: 'Summit Outdoors Co.',
        Tracking_Number: '1Z999AA10198765432',
        Total_Qty: '24',
        Total_Weight: '9.2 kg',
        Status_Flag: 'Verified'
      }
    ];
    const lineItemRows = [
      { File_Name: 'packingslip_ORD88412.pdf', Document_Ref: 'ORD-88412', Line_No: 1, Description: 'SKU-TB200 Insulated Tumbler Matte Black', Quantity: '30', Unit_Price: '0.00', Line_Total: '30' },
      { File_Name: 'packingslip_ORD88412.pdf', Document_Ref: 'ORD-88412', Line_No: 2, Description: 'SKU-TB201 Insulated Tumbler Sage', Quantity: '18', Unit_Price: '0.00', Line_Total: '18' },
      { File_Name: 'packingslip_ORD88419.pdf', Document_Ref: 'ORD-88419', Line_No: 1, Description: 'SKU-BP410 Trail Daypack 22L', Quantity: '24', Unit_Price: '0.00', Line_Total: '24' }
    ];
    return {
      title: 'Sample Batch — 2 Warehouse Packing Slips',
      columns: PRESET_CONFIG.packing_slips.columns,
      summaryRows,
      lineItemRows,
      currency: 'QTY',
      totalAmount: 72,
      warningCount: 0
    };
  }

  // Default: Invoices sample with 1 intentional math mismatch so user sees audit highlighting in action
  const summaryRows = [
    {
      File_Name: 'INV-2026-1042_Northwind.pdf',
      Vendor: 'Northwind Logistics Inc.',
      Invoice_Number: 'INV-2026-1042',
      Invoice_Date: '2026-11-12',
      Due_Date: '2026-12-12',
      Currency: 'USD',
      Subtotal: '1450.00',
      Tax: '116.00',
      Total: '1566.00',
      Status_Flag: 'Verified'
    },
    {
      File_Name: 'INV-2026-1089_ApexDesign.pdf',
      Vendor: 'Apex Studio LLC',
      Invoice_Number: 'INV-2026-1089',
      Invoice_Date: '2026-11-18',
      Due_Date: '2026-12-18',
      Currency: 'USD',
      Subtotal: '2200.00',
      Tax: '176.00',
      Total: '2396.00',
      Status_Flag: 'Math mismatch: Subtotal (2200.00) + Tax (176.00) != Total (2396.00)'
    },
    {
      File_Name: 'INV-2026-1104_CloudBox.pdf',
      Vendor: 'CloudBox Packaging Supplies',
      Invoice_Number: 'INV-2026-1104',
      Invoice_Date: '2026-11-25',
      Due_Date: '2026-12-25',
      Currency: 'USD',
      Subtotal: '680.00',
      Tax: '54.40',
      Total: '734.40',
      Status_Flag: 'Verified'
    }
  ];
  const lineItemRows = [
    { File_Name: 'INV-2026-1042_Northwind.pdf', Document_Ref: 'INV-2026-1042', Line_No: 1, Description: 'Pallet Storage & Pick/Pack (Nov)', Quantity: '1', Unit_Price: '980.00', Line_Total: '980.00' },
    { File_Name: 'INV-2026-1042_Northwind.pdf', Document_Ref: 'INV-2026-1042', Line_No: 2, Description: 'Outbound Freight Consolidation', Quantity: '1', Unit_Price: '470.00', Line_Total: '470.00' },
    { File_Name: 'INV-2026-1089_ApexDesign.pdf', Document_Ref: 'INV-2026-1089', Line_No: 1, Description: 'Product Packaging & Brand Guidelines', Quantity: '22', Unit_Price: '100.00', Line_Total: '2200.00' },
    { File_Name: 'INV-2026-1104_CloudBox.pdf', Document_Ref: 'INV-2026-1104', Line_No: 1, Description: 'Corrugated Mailer Boxes 12x9x4 (500ct)', Quantity: '4', Unit_Price: '170.00', Line_Total: '680.00' }
  ];
  return {
    title: 'Sample Batch — 3 Vendor Invoices',
    columns: PRESET_CONFIG.invoices.columns,
    summaryRows,
    lineItemRows,
    currency: 'USD',
    totalAmount: 4696.4,
    warningCount: 1
  };
}

// Public config health endpoint (never exposes secrets)
app.get('/api/status', (_req, res) => {
  res.json({
    ok: true,
    aiReady: Boolean(genai),
    digitalPdfReady: true,
    engine: genai ? 'vision' : 'digital_pdf',
    stripeReady: Boolean(
      (stripe && (STRIPE_PRICE_STARTER || STRIPE_PRICE_PRO)) ||
        PAYMENT_LINKS.starter ||
        PAYMENT_LINKS.pro ||
        PAYMENT_LINKS.business
    ),
    paymentLinks: {
      starter: Boolean(PAYMENT_LINKS.starter),
      pro: Boolean(PAYMENT_LINKS.pro),
      business: Boolean(PAYMENT_LINKS.business)
    },
    freeCredits: FREE_SIGNUP_CREDITS,
    guestMaxFiles: FREE_GUEST_MAX_FILES,
    guestMaxPages: FREE_GUEST_MAX_PAGES,
    adsenseClientId: ADSENSE_CLIENT_ID
  });
});

// Zero-login instant sample preview (stateless — zero Firestore writes)
app.post('/api/extract/sample-preview', (req, res) => {
  const presetKey = PRESET_CONFIG[req.body?.preset] ? req.body.preset : 'invoices';
  const sample = buildSampleBatch(presetKey);
  const now = new Date().toISOString();
  res.json({
    id: `preview-${Date.now()}`,
    isGuest: true,
    ownerId: '',
    title: sample.title,
    preset: presetKey,
    mode: 'sample',
    fileCount: sample.summaryRows.length,
    pageCount: sample.summaryRows.length,
    warningCount: sample.warningCount,
    totalAmount: sample.totalAmount,
    currency: sample.currency,
    columns: sample.columns,
    summaryRowsJson: JSON.stringify(sample.summaryRows),
    lineItemRowsJson: JSON.stringify(sample.lineItemRows),
    summaryRows: sample.summaryRows,
    lineItemRows: sample.lineItemRows,
    createdAt: now,
    updatedAt: now
  });
});

// Zero-login free guest extraction for 1–2 digital PDFs (up to 10 pages, strictly in memory, zero Firestore writes)
app.post('/api/extract/free', (req, res, next) => {
  const ip = req.headers['x-forwarded-for']?.toString().split(',')[0].trim() || req.ip || 'unknown';
  if (!checkGuestRateLimit(ip)) {
    return res.status(429).json({
      error: 'Hourly guest limit reached. Sign in with Google for 25 free credits and unlimited saved batches.'
    });
  }
  upload.array('files', FREE_GUEST_MAX_FILES)(req, res, (err) => {
    if (err) {
      return res.status(400).json({
        error: `Free guest mode supports up to ${FREE_GUEST_MAX_FILES} PDFs at a time. Sign in with Google (25 free credits) for batches up to 25 files.`
      });
    }
    next();
  });
}, async (req, res) => {
  const files = req.files || [];
  if (files.length === 0) {
    return res.status(400).json({ error: 'Please upload 1–2 digital PDF files.' });
  }
  if (files.some((f) => f.mimetype !== 'application/pdf')) {
    return res.status(422).json({
      error: 'Free guest extraction supports text-based digital PDF files (invoices, receipts, bank statements, packing slips).'
    });
  }

  const presetKey = PRESET_CONFIG[req.body?.preset] ? req.body.preset : 'invoices';
  let customCols = [];
  if (presetKey === 'custom' && req.body?.customColumns) {
    try {
      const parsed = JSON.parse(req.body.customColumns);
      if (Array.isArray(parsed)) {
        customCols = parsed.map((c) => String(c).trim()).filter(Boolean).slice(0, 15);
      }
    } catch {
      // ignore invalid JSON
    }
  }
  const columns =
    presetKey === 'custom' && customCols.length > 0
      ? ['File_Name', ...customCols.filter((c) => c !== 'File_Name' && c !== 'Status_Flag'), 'Status_Flag']
      : PRESET_CONFIG[presetKey].columns;

  const pageCounts = await Promise.all(files.map((f) => countFilePages(f)));
  const totalPages = pageCounts.reduce((acc, n) => acc + n, 0);
  if (totalPages > FREE_GUEST_MAX_PAGES) {
    return res.status(400).json({
      code: 'GUEST_LIMIT_EXCEEDED',
      error: `Free guest mode supports up to ${FREE_GUEST_MAX_PAGES} pages per run (${totalPages} pages detected). Sign in with Google to get 25 free credits!`
    });
  }

  try {
    const summaryRows = [];
    const lineItemRows = [];
    let warningCount = 0;
    let readableCount = 0;

    for (const file of files) {
      const result = await extractPdfLocally(file, presetKey, columns, validateSummaryRow);
      if (result.readable !== false) readableCount += 1;
      summaryRows.push(result.row);
      lineItemRows.push(...result.lineItems);
      warningCount += result.warningCount;
      file.buffer = Buffer.alloc(0);
    }

    if (readableCount === 0) {
      return res.status(422).json({
        code: 'SCANNED_PDF_NO_TEXT',
        error:
          'This PDF appears to be an image-only scan without selectable text. Try a digital PDF downloaded from your accounting app, supplier, or bank.'
      });
    }

    const totalAmount = summaryRows.reduce((sum, r) => sum + toNumber(r.Total || r.Closing_Balance || r.Total_Qty), 0);
    const currency = String(summaryRows.find((r) => r.Currency)?.Currency || 'USD').trim().slice(0, 12) || 'USD';
    const now = new Date().toISOString();
    const rawTitle =
      files.length === 1
        ? files[0].originalname
        : `${PRESET_CONFIG[presetKey].label} (${files.length} files)`;

    res.json({
      id: `guest-${Date.now()}`,
      isGuest: true,
      ownerId: '',
      title: String(rawTitle || 'Extracted PDF').trim().slice(0, 160),
      preset: presetKey,
      mode: 'ai',
      fileCount: files.length,
      pageCount: totalPages,
      warningCount,
      totalAmount: Number(totalAmount.toFixed(2)),
      currency,
      columns,
      summaryRowsJson: JSON.stringify(summaryRows),
      lineItemRowsJson: JSON.stringify(lineItemRows),
      summaryRows,
      lineItemRows,
      createdAt: now,
      updatedAt: now
    });
  } catch (err) {
    console.error('Guest PDF extract error:', err);
    res.status(500).json({ error: 'Unable to parse PDF right now. Please try another digital PDF.' });
  }
});

// Bootstrap user profile & grant 25 free credits once on first sign-in
app.post('/api/account/bootstrap', requireAuth, async (req, res) => {
  try {
    const profile = await ensureUserProfile(req.user);
    res.json({ profile });
  } catch (err) {
    console.error('Bootstrap error:', err);
    res.status(500).json({ error: 'Failed to initialize account profile.' });
  }
});

// Free 0-credit sample extraction so visitors can test real Firestore persistence, inline edits, and 2-tab Excel export immediately
app.post('/api/extract/sample', requireAuth, async (req, res) => {
  try {
    await ensureUserProfile(req.user);
    const presetKey = PRESET_CONFIG[req.body?.preset] ? req.body.preset : 'invoices';
    const sample = buildSampleBatch(presetKey);
    const now = new Date().toISOString();

    const docRef = adminDb.collection('extractions').doc();
    const record = {
      ownerId: req.user.uid,
      title: sample.title,
      preset: presetKey,
      mode: 'sample',
      fileCount: sample.summaryRows.length,
      pageCount: sample.summaryRows.length,
      warningCount: sample.warningCount,
      totalAmount: sample.totalAmount,
      currency: sample.currency,
      columns: sample.columns,
      summaryRowsJson: JSON.stringify(sample.summaryRows),
      lineItemRowsJson: JSON.stringify(sample.lineItemRows),
      createdAt: now,
      updatedAt: now
    };
    await docRef.set(record);

    res.json({
      id: docRef.id,
      ...record,
      summaryRows: sample.summaryRows,
      lineItemRows: sample.lineItemRows
    });
  } catch (err) {
    console.error('Sample extract error:', err);
    res.status(500).json({ error: 'Could not create sample extraction batch.' });
  }
});

// Real batch document extraction (Gemini Vision when configured, or zero-cost Digital PDF engine) with atomic credit deduction & zero file retention
app.post('/api/extract', requireAuth, (req, res, next) => {
  upload.array('files', 25)(req, res, (err) => {
    if (err) {
      return res.status(400).json({ error: err.message });
    }
    next();
  });
}, async (req, res) => {
  const files = req.files || [];
  if (files.length === 0) {
    return res.status(400).json({ error: 'Please upload at least one PDF or image file.' });
  }

  if (!genai) {
    const imageFiles = files.filter((f) => f.mimetype.startsWith('image/'));
    if (imageFiles.length > 0) {
      return res.status(422).json({
        code: 'VISION_NOT_ENABLED',
        error:
          'Photo/image OCR is not enabled yet. Please upload text-based PDF documents (invoices, receipts, bank statements, packing slips) to extract immediately.'
      });
    }
  }

  const presetKey = PRESET_CONFIG[req.body?.preset] ? req.body.preset : 'invoices';
  let customCols = [];
  if (presetKey === 'custom' && req.body?.customColumns) {
    try {
      const parsed = JSON.parse(req.body.customColumns);
      if (Array.isArray(parsed)) {
        customCols = parsed.map((c) => String(c).trim()).filter(Boolean).slice(0, 15);
      }
    } catch {
      // ignore invalid JSON and fall back to defaults
    }
  }

  const columns =
    presetKey === 'custom' && customCols.length > 0
      ? ['File_Name', ...customCols.filter((c) => c !== 'File_Name' && c !== 'Status_Flag'), 'Status_Flag']
      : PRESET_CONFIG[presetKey].columns;

  await ensureUserProfile(req.user);

  const pageCounts = await Promise.all(files.map((f) => countFilePages(f)));
  const totalPages = pageCounts.reduce((acc, n) => acc + n, 0);
  if (totalPages > 500) {
    return res.status(400).json({ error: 'Batch exceeds the 500-page maximum per upload. Please split into smaller batches.' });
  }

  // Atomically verify & reserve credits
  const profileRef = adminDb.collection('userProfiles').doc(req.user.uid);
  const now = new Date().toISOString();
  try {
    await adminDb.runTransaction(async (tx) => {
      const snap = await tx.get(profileRef);
      const credits = snap.exists ? Number(snap.data().credits || 0) : 0;
      if (credits < totalPages) {
        const err = new Error(`Insufficient credits. This batch needs ${totalPages} credits, but you have ${credits}.`);
        err.statusCode = 402;
        throw err;
      }
      tx.update(profileRef, {
        credits: FieldValue.increment(-totalPages),
        updatedAt: now
      });
      tx.set(adminDb.collection('creditTransactions').doc(), {
        ownerId: req.user.uid,
        delta: -totalPages,
        type: 'extraction',
        description: `Extracted ${files.length} file(s) (${totalPages} page${totalPages > 1 ? 's' : ''}) — ${PRESET_CONFIG[presetKey].label}`,
        createdAt: now
      });
    });
  } catch (err) {
    if (err.statusCode === 402) {
      return res.status(402).json({ code: 'INSUFFICIENT_CREDITS', error: err.message, needed: totalPages });
    }
    console.error('Credit transaction failed:', err);
    return res.status(500).json({ error: 'Unable to reserve credits for extraction.' });
  }

  try {
    const summaryRows = [];
    const lineItemRows = [];
    let warningCount = 0;
    let readableCount = 0;

    for (const file of files) {
      const result = genai
        ? await extractSingleFileWithGemini(file, presetKey, columns)
        : await extractPdfLocally(file, presetKey, columns, validateSummaryRow);
      if (result.readable !== false) readableCount += 1;
      summaryRows.push(result.row);
      lineItemRows.push(...result.lineItems);
      warningCount += result.warningCount;
      // Clear file buffer immediately after processing each document
      file.buffer = Buffer.alloc(0);
    }

    if (!genai && readableCount === 0) {
      await grantCreditsAtomic({
        uid: req.user.uid,
        creditsToAdd: totalPages,
        type: 'refund',
        description: `Automatic credit refund — scanned image PDF without text layer (${totalPages} credits)`
      });
      return res.status(422).json({
        code: 'SCANNED_PDF_NO_TEXT',
        error:
          'These PDFs appear to be image-only scans without selectable text. Your credits have been refunded. Please upload digital text-based PDFs (e.g. invoices or statements downloaded from your accounting tool or bank).'
      });
    }

    const totalAmount = summaryRows.reduce((sum, r) => sum + toNumber(r.Total || r.Closing_Balance || r.Total_Qty), 0);
    const currency = String(summaryRows.find((r) => r.Currency)?.Currency || 'USD').trim().slice(0, 12) || 'USD';

    const docRef = adminDb.collection('extractions').doc();
    const rawTitle =
      files.length === 1
        ? files[0].originalname
        : `${PRESET_CONFIG[presetKey].label} Batch (${files.length} files)`;
    const title = String(rawTitle || 'Extraction Batch').trim().slice(0, 160);

    const record = {
      ownerId: req.user.uid,
      title,
      preset: presetKey,
      mode: 'ai',
      fileCount: files.length,
      pageCount: totalPages,
      warningCount,
      totalAmount: Number(totalAmount.toFixed(2)),
      currency,
      columns,
      summaryRowsJson: JSON.stringify(summaryRows),
      lineItemRowsJson: JSON.stringify(lineItemRows),
      createdAt: now,
      updatedAt: now
    };
    await docRef.set(record);

    res.json({
      id: docRef.id,
      ...record,
      summaryRows,
      lineItemRows
    });
  } catch (err) {
    console.error('Gemini extraction failed, refunding credits:', err);
    // Automatic credit refund if AI call fails
    try {
      await grantCreditsAtomic({
        uid: req.user.uid,
        creditsToAdd: totalPages,
        type: 'refund',
        description: `Automatic credit refund for failed extraction (${totalPages} credits)`
      });
    } catch (refundErr) {
      console.error('Credit refund error:', refundErr);
    }
    res.status(500).json({
      error: 'Extraction failed while reading documents. Your credits have been automatically refunded.'
    });
  }
});

// Checkout routing: uses public Stripe Payment Links (RM 0 Starter Tier) OR full Stripe Checkout API when configured
app.post('/api/billing/checkout', requireAuth, async (req, res) => {
  const planKey = req.body?.planKey;
  const planMap = {
    starter: { priceId: STRIPE_PRICE_STARTER, paymentLink: PAYMENT_LINKS.starter, mode: 'payment', credits: 30 },
    pro: { priceId: STRIPE_PRICE_PRO, paymentLink: PAYMENT_LINKS.pro, mode: 'subscription', credits: 100 },
    business: { priceId: STRIPE_PRICE_BUSINESS, paymentLink: PAYMENT_LINKS.business, mode: 'subscription', credits: 350 }
  };
  const chosen = planMap[planKey];
  if (!chosen) {
    return res.status(400).json({ error: 'Unknown plan selected.' });
  }

  // Path 1: Direct Stripe Payment Link (zero server secrets required)
  if (chosen.paymentLink) {
    try {
      const target = new URL(chosen.paymentLink);
      target.searchParams.set('client_reference_id', req.user.uid);
      if (req.user.email) {
        target.searchParams.set('prefilled_email', req.user.email);
      }
      return res.json({ url: target.toString(), mode: 'payment_link' });
    } catch {
      return res.status(500).json({ error: 'Configured Payment Link URL is invalid.' });
    }
  }

  // Path 2: Full Stripe API Checkout Session (when Secret Manager keys are mounted)
  if (!stripe || !chosen.priceId) {
    return res.status(503).json({
      code: 'STRIPE_NOT_CONFIGURED',
      error:
        'Stripe Payment Links are not attached yet. Need credits now? Email mymanifest26@gmail.com with your account email.'
    });
  }

  try {
    const origin = `${req.protocol}://${req.get('host')}`;
    const session = await stripe.checkout.sessions.create({
      mode: chosen.mode,
      line_items: [{ price: chosen.priceId, quantity: 1 }],
      customer_email: req.user.email || undefined,
      success_url: `${origin}/?billing=success`,
      cancel_url: `${origin}/?billing=cancelled`,
      metadata: {
        uid: req.user.uid,
        planKey,
        credits: String(chosen.credits)
      }
    });
    res.json({ url: session.url, mode: 'checkout_session' });
  } catch (err) {
    console.error('Stripe checkout error:', err);
    res.status(500).json({ error: 'Unable to create checkout session.' });
  }
});

// Admin-only billing fulfillment endpoints (restricted strictly to verified ADMIN_EMAIL)
app.get('/api/admin/users', requireAuth, requireAdmin, async (req, res) => {
  try {
    const search = String(req.query?.q || '').trim().toLowerCase();
    const snap = await adminDb.collection('userProfiles').limit(100).get();
    let users = snap.docs.map((d) => d.data());
    if (search) {
      users = users.filter(
        (u) =>
          String(u.email || '').toLowerCase().includes(search) ||
          String(u.uid || '').toLowerCase().includes(search) ||
          String(u.displayName || '').toLowerCase().includes(search)
      );
    }
    users.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    res.json({ users: users.slice(0, 50) });
  } catch (err) {
    console.error('Admin user list error:', err);
    res.status(500).json({ error: 'Failed to load user profiles.' });
  }
});

app.post('/api/admin/grant', requireAuth, requireAdmin, async (req, res) => {
  try {
    const targetUid = String(req.body?.targetUid || '').trim();
    const planKey = String(req.body?.planKey || 'starter').trim();
    const creditsToAdd = Number(req.body?.creditsToAdd || 0);
    const note = String(req.body?.note || '').trim().slice(0, 140);

    if (!targetUid) {
      return res.status(400).json({ error: 'targetUid is required.' });
    }
    if (!Number.isInteger(creditsToAdd) || creditsToAdd < 1 || creditsToAdd > 10000) {
      return res.status(400).json({ error: 'creditsToAdd must be an integer between 1 and 10000.' });
    }
    const allowedPlans = new Set(['free', 'starter', 'pro', 'business']);
    const safePlan = allowedPlans.has(planKey) ? planKey : 'starter';

    const profileSnap = await adminDb.collection('userProfiles').doc(targetUid).get();
    if (!profileSnap.exists) {
      return res.status(404).json({ error: 'Target user profile not found.' });
    }

    const txType = safePlan === 'pro' || safePlan === 'business' ? 'pro_subscription' : 'pack_purchase';
    const description =
      note || `Stripe ${safePlan} payment fulfilled (+${creditsToAdd} credits)`;

    await grantCreditsAtomic({
      uid: targetUid,
      creditsToAdd,
      plan: safePlan,
      type: txType,
      description
    });

    const updated = (await adminDb.collection('userProfiles').doc(targetUid).get()).data();
    res.json({ ok: true, profile: updated });
  } catch (err) {
    console.error('Admin grant error:', err);
    res.status(500).json({ error: 'Failed to grant credits.' });
  }
});

// Clean legal pages required for AdSense & user transparency
function renderLegalPage({ title, heading, bodyHtml, pathSlug }) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtmlAttr(title)}</title>
  <link rel="canonical" href="${escapeHtmlAttr(CANONICAL_ORIGIN + pathSlug)}" />
  <style>
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #f7f5f0; color: #14171c; line-height: 1.65; }
    main { max-width: 760px; margin: 40px auto; background: #fff; border: 1px solid #e2ddd3; border-radius: 12px; padding: 36px 32px; }
    h1 { margin-top: 0; font-size: 1.9rem; }
    h2 { margin-top: 26px; font-size: 1.15rem; }
    a { color: #0e6b4e; }
  </style>
</head>
<body>
  <main>
    <p><a href="/">← Back to DocGrid</a></p>
    <h1>${heading}</h1>
    ${bodyHtml}
  </main>
</body>
</html>`;
}

app.get('/privacy', (_req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(
    renderLegalPage({
      title: 'Privacy Policy | DocGrid',
      heading: 'Privacy Policy',
      pathSlug: '/privacy',
      bodyHtml: `
        <p><strong>Effective Date:</strong> December 2026</p>
        <h2>1. Zero Original File Retention</h2>
        <p>DocGrid processes uploaded PDF invoices, receipts, bank statements, and packing slips strictly in temporary server memory. Original files are never written to disk or cloud storage and are discarded immediately after extraction finishes.</p>
        <h2>2. Account Data &amp; Extraction History</h2>
        <p>Guest extractions (1–2 digital PDFs) require no sign-in and store nothing on our servers. If you sign in with Google, we store your email address, credit balance, credit ledger, saved custom column templates, and extracted structured tables so you can revisit and edit them. You may delete any saved extraction batch or template at any time.</p>
        <h2>3. Advertising &amp; Cookies</h2>
        <p>To keep basic document conversion free, DocGrid may display third-party advertisements (such as Google AdSense) to non-Pro users. Third-party ad vendors may use cookies to serve relevant ads based on prior visits. You may opt out of personalized advertising through your Google Ads Settings, or upgrade to a paid Pro/Business plan for an ad-free experience.</p>
        <h2>4. Contact</h2>
        <p>Questions or data deletion requests: <a href="mailto:mymanifest26@gmail.com">mymanifest26@gmail.com</a>.</p>
      `
    })
  );
});

app.get('/terms', (_req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(
    renderLegalPage({
      title: 'Terms of Service | DocGrid',
      heading: 'Terms of Service',
      pathSlug: '/terms',
      bodyHtml: `
        <p><strong>Effective Date:</strong> December 2026</p>
        <h2>1. Service Description</h2>
        <p>DocGrid provides automated document-to-spreadsheet conversion for business documents such as invoices, receipts, bank statements, and packing slips. Users are responsible for reviewing extracted figures before filing taxes, paying vendors, or importing into accounting software.</p>
        <h2>2. Credits &amp; Refunds</h2>
        <p>New signed-in accounts receive 25 free welcome credits. Paid credit packs and subscriptions are processed securely via Stripe. Credits consumed on unreadable image-only PDFs without a selectable text layer are refunded automatically.</p>
        <h2>3. Acceptable Use</h2>
        <p>You agree not to abuse rate limits, upload unlawful content, or attempt to interfere with service availability.</p>
        <h2>4. Contact</h2>
        <p>Support inquiries: <a href="mailto:mymanifest26@gmail.com">mymanifest26@gmail.com</a>.</p>
      `
    })
  );
});

// SEO crawler endpoints: robots.txt & sitemap.xml
app.get('/robots.txt', (_req, res) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.send(`User-agent: *\nAllow: /\n\nSitemap: ${CANONICAL_ORIGIN}/sitemap.xml\n`);
});

app.get('/sitemap.xml', (_req, res) => {
  const lastmod = new Date().toISOString().slice(0, 10);
  const extraLegal = [{ path: '/privacy' }, { path: '/terms' }];
  const urls = [...SEO_ROUTES_LIST, ...extraLegal]
    .map((route) => {
      const priority = route.path === '/' ? '1.0' : route.path === '/privacy' || route.path === '/terms' ? '0.4' : '0.8';
      return `  <url>\n    <loc>${CANONICAL_ORIGIN}${route.path}</loc>\n    <lastmod>${lastmod}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>${priority}</priority>\n  </url>`;
    })
    .join('\n');
  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.send(
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`
  );
});

function escapeHtmlAttr(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Serve built Vite SPA with per-route SEO title, description, canonical, OpenGraph, and JSON-LD injection
const distDir = path.join(__dirname, 'dist');
app.use(express.static(distDir, { index: false }));

app.get('*', (req, res) => {
  const indexPath = path.join(distDir, 'index.html');
  if (!fs.existsSync(indexPath)) {
    return res.status(503).send('Application build not found. Run npm run build first.');
  }
  let html = fs.readFileSync(indexPath, 'utf8');
  const cleanPath = req.path.replace(/\/+$/, '') || '/';
  const route = SEO_ROUTES_MAP[cleanPath] || SEO_ROUTES_MAP['/'];
  const canonicalUrl = `${CANONICAL_ORIGIN}${route.path}`;

  const faqSchema =
    route.faqs && route.faqs.length > 0
      ? {
          '@context': 'https://schema.org',
          '@type': 'FAQPage',
          mainEntity: route.faqs.map((f) => ({
            '@type': 'Question',
            name: f.q,
            acceptedAnswer: { '@type': 'Answer', text: f.a }
          }))
        }
      : null;

  const appSchema = {
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: 'DocGrid',
    applicationCategory: 'BusinessApplication',
    operatingSystem: 'Web',
    url: canonicalUrl,
    description: route.description,
    offers: {
      '@type': 'Offer',
      price: '0',
      priceCurrency: 'USD'
    }
  };

  const adsenseTag = ADSENSE_CLIENT_ID
    ? `<script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${escapeHtmlAttr(ADSENSE_CLIENT_ID)}" crossorigin="anonymous"></script>`
    : '';

  const extraHeadTags = [
    `<link rel="canonical" href="${escapeHtmlAttr(canonicalUrl)}" />`,
    `<meta property="og:type" content="website" />`,
    `<meta property="og:title" content="${escapeHtmlAttr(route.title)}" />`,
    `<meta property="og:description" content="${escapeHtmlAttr(route.description)}" />`,
    `<meta property="og:url" content="${escapeHtmlAttr(canonicalUrl)}" />`,
    `<meta name="twitter:card" content="summary" />`,
    `<meta name="twitter:title" content="${escapeHtmlAttr(route.title)}" />`,
    `<meta name="twitter:description" content="${escapeHtmlAttr(route.description)}" />`,
    adsenseTag,
    `<script type="application/ld+json">${JSON.stringify(appSchema)}</script>`,
    faqSchema ? `<script type="application/ld+json">${JSON.stringify(faqSchema)}</script>` : ''
  ]
    .filter(Boolean)
    .join('\n    ');

  html = html
    .replace(/<title>.*?<\/title>/i, `<title>${escapeHtmlAttr(route.title)}</title>`)
    .replace(
      /<meta\s+name="description"\s+content="[^"]*"\s*\/>/i,
      `<meta name="description" content="${escapeHtmlAttr(route.description)}" />`
    )
    .replace(/<\/head>/i, `    ${extraHeadTags}\n  </head>`);

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
});

const port = Number(process.env.PORT) || 8080;
const host = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';

app.listen(port, host, () => {
  console.log(`DocGrid server listening at http://localhost:${port}`);
});
