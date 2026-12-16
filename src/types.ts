export type PresetKey = 'invoices' | 'receipts' | 'bank_statements' | 'packing_slips' | 'custom';

export interface UserProfile {
  uid: string;
  email: string;
  displayName?: string;
  credits: number;
  plan: 'free' | 'starter' | 'pro' | 'business';
  createdAt: string;
  updatedAt: string;
}

export type SummaryRow = Record<string, string>;

export interface LineItemRow {
  File_Name: string;
  Document_Ref: string;
  Line_No: number | string;
  Description: string;
  Quantity: string;
  Unit_Price: string;
  Line_Total: string;
}

export interface ExtractionBatch {
  id: string;
  isGuest?: boolean;
  ownerId: string;
  title: string;
  preset: PresetKey;
  mode: 'ai' | 'sample';
  fileCount: number;
  pageCount: number;
  warningCount: number;
  totalAmount: number;
  currency: string;
  columns: string[];
  summaryRowsJson: string;
  lineItemRowsJson: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreditTransaction {
  id: string;
  ownerId: string;
  delta: number;
  type: 'signup_bonus' | 'extraction' | 'refund' | 'pack_purchase' | 'pro_subscription';
  description: string;
  createdAt: string;
}

export interface CustomSchema {
  id: string;
  ownerId: string;
  name: string;
  columns: string[];
  createdAt: string;
  updatedAt: string;
}

export interface PresetDefinition {
  key: PresetKey;
  label: string;
  shortLabel: string;
  route: string;
  headline: string;
  subheadline: string;
  columns: string[];
  sampleLabel: string;
  faqs: { q: string; a: string }[];
}
