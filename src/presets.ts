import seoRoutesData from '../seo-routes.json';
import type { PresetDefinition, PresetKey } from './types';

export interface SeoRouteEntry {
  path: string;
  preset: PresetKey;
  category: 'core' | 'accounting' | 'expenses' | 'logistics';
  navLabel: string;
  title: string;
  description: string;
  headline: string;
  subheadline: string;
  customColumns?: string[];
  faqs: { q: string; a: string }[];
}

export const SEO_ROUTES: SeoRouteEntry[] = seoRoutesData as SeoRouteEntry[];

export const PRESETS: Record<PresetKey, PresetDefinition> = {
  invoices: {
    key: 'invoices',
    label: 'Invoices',
    shortLabel: 'Invoices',
    route: '/pdf-invoice-to-excel',
    headline: 'Turn stacks of PDF invoices into one clean Excel workbook.',
    subheadline:
      'Upload up to 25 vendor invoices at once. Extract headers and line items into two linked tabs, verify tax math automatically, and export ready for bookkeeping.',
    columns: [
      'File_Name',
      'Vendor',
      'Invoice_Number',
      'Invoice_Date',
      'Due_Date',
      'Currency',
      'Subtotal',
      'Tax',
      'Total',
      'Status_Flag'
    ],
    sampleLabel: 'Load 3 Sample Invoices',
    faqs: SEO_ROUTES.find((r) => r.path === '/pdf-invoice-to-excel')?.faqs || []
  },
  receipts: {
    key: 'receipts',
    label: 'Receipts',
    shortLabel: 'Receipts',
    route: '/receipt-photo-to-excel',
    headline: 'Convert messy receipt photos into an organized expense sheet.',
    subheadline:
      'Drop crumpled phone photos or scanned PDF receipts in a single batch. Extract merchant, date, expense category, payment method, tax, and itemized lines.',
    columns: [
      'File_Name',
      'Merchant',
      'Date',
      'Category',
      'Payment_Method',
      'Currency',
      'Tax',
      'Total',
      'Status_Flag'
    ],
    sampleLabel: 'Load 3 Sample Receipts',
    faqs: SEO_ROUTES.find((r) => r.path === '/receipt-photo-to-excel')?.faqs || []
  },
  bank_statements: {
    key: 'bank_statements',
    label: 'Bank Statements',
    shortLabel: 'Bank Statements',
    route: '/bank-statement-pdf-to-csv',
    headline: 'Convert PDF bank statements into clean CSV & Excel ledgers.',
    subheadline:
      'Extract opening/closing balances on Sheet 1 and every individual debit and credit transaction on Sheet 2 without manual copy-paste.',
    columns: [
      'File_Name',
      'Bank_Name',
      'Account_Last4',
      'Statement_Period',
      'Currency',
      'Opening_Balance',
      'Closing_Balance',
      'Transaction_Count',
      'Status_Flag'
    ],
    sampleLabel: 'Load Sample Bank Statement',
    faqs: SEO_ROUTES.find((r) => r.path === '/bank-statement-pdf-to-csv')?.faqs || []
  },
  packing_slips: {
    key: 'packing_slips',
    label: 'Packing Slips',
    shortLabel: 'Packing Slips',
    route: '/packing-slip-to-excel',
    headline: 'Extract packing slips and shipping manifests into Excel.',
    subheadline:
      'Batch-read order numbers, tracking IDs, receivers, weights, and item SKU quantities from fulfillment PDFs into one clean operations table.',
    columns: [
      'File_Name',
      'Order_Number',
      'Ship_Date',
      'Sender',
      'Receiver',
      'Tracking_Number',
      'Total_Qty',
      'Total_Weight',
      'Status_Flag'
    ],
    sampleLabel: 'Load 2 Sample Packing Slips',
    faqs: SEO_ROUTES.find((r) => r.path === '/packing-slip-to-excel')?.faqs || []
  },
  custom: {
    key: 'custom',
    label: 'Custom Schema',
    shortLabel: 'Custom',
    route: '/',
    headline: 'Define your exact columns. Extract any batch of PDFs or photos.',
    subheadline:
      'Specify the fields your spreadsheet needs—purchase orders, utility bills, freight bills, or contracts—save reusable templates, and export cleanly to Excel.',
    columns: ['File_Name', 'Vendor', 'Document_Number', 'Date', 'Total', 'Status_Flag'],
    sampleLabel: 'Load Sample Batch',
    faqs: [
      {
        q: 'Can I save custom column layouts for recurring monthly batches?',
        a: 'Yes. Give your custom column list a name and save it to your account to reuse in one click every month.'
      }
    ]
  }
};

export const PRESET_LIST: PresetDefinition[] = [
  PRESETS.invoices,
  PRESETS.receipts,
  PRESETS.bank_statements,
  PRESETS.packing_slips,
  PRESETS.custom
];

export function getSeoRoute(pathname: string): SeoRouteEntry {
  const clean = pathname.replace(/\/+$/, '') || '/';
  return SEO_ROUTES.find((r) => r.path === clean) || SEO_ROUTES[0];
}

export function presetFromPath(pathname: string): PresetKey {
  return getSeoRoute(pathname).preset;
}
