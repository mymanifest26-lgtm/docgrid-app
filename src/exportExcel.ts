import * as XLSX from 'xlsx';
import type { LineItemRow, SummaryRow } from './types';

function computeColWidths(rows: Record<string, unknown>[], headers: string[]): XLSX.ColInfo[] {
  return headers.map((header) => {
    let maxLen = header.length;
    for (const row of rows) {
      const val = row[header];
      const len = val == null ? 0 : String(val).length;
      if (len > maxLen) maxLen = len;
    }
    return { wch: Math.min(Math.max(maxLen + 3, 12), 44) };
  });
}

function sanitizeFilename(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'docgrid-export'
  );
}

export function exportBatchToExcel(
  title: string,
  columns: string[],
  summaryRows: SummaryRow[],
  lineItemRows: LineItemRow[],
  includeLineItems: boolean
): void {
  const wb = XLSX.utils.book_new();

  const normalizedSummary = summaryRows.map((row) => {
    const out: Record<string, string> = {};
    for (const col of columns) {
      out[col] = row[col] ?? '';
    }
    return out;
  });

  const summarySheet = XLSX.utils.json_to_sheet(normalizedSummary, { header: columns });
  summarySheet['!cols'] = computeColWidths(normalizedSummary, columns);
  XLSX.utils.book_append_sheet(wb, summarySheet, 'Summary');

  if (includeLineItems && lineItemRows.length > 0) {
    const lineHeaders = [
      'File_Name',
      'Document_Ref',
      'Line_No',
      'Description',
      'Quantity',
      'Unit_Price',
      'Line_Total'
    ];
    const normalizedLines = lineItemRows.map((item) => ({
      File_Name: item.File_Name ?? '',
      Document_Ref: item.Document_Ref ?? '',
      Line_No: item.Line_No ?? '',
      Description: item.Description ?? '',
      Quantity: item.Quantity ?? '',
      Unit_Price: item.Unit_Price ?? '',
      Line_Total: item.Line_Total ?? ''
    }));
    const lineSheet = XLSX.utils.json_to_sheet(normalizedLines, { header: lineHeaders });
    lineSheet['!cols'] = computeColWidths(normalizedLines, lineHeaders);
    XLSX.utils.book_append_sheet(wb, lineSheet, 'Line_Items');
  }

  XLSX.writeFile(wb, `${sanitizeFilename(title)}.xlsx`);
}

export function exportRowsToCsv(
  rows: Record<string, unknown>[],
  headers: string[],
  filenameBase: string
): void {
  const escapeCsv = (value: unknown): string => {
    const str = value == null ? '' : String(value);
    if (/[",\n\r]/.test(str)) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  };

  const lines = [
    headers.map(escapeCsv).join(','),
    ...rows.map((row) => headers.map((h) => escapeCsv(row[h])).join(','))
  ];
  const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${sanitizeFilename(filenameBase)}.csv`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

/**
 * Exports extracted invoices/receipts into QuickBooks Online Bill/Expense import CSV format.
 */
export function exportQuickBooksCsv(
  title: string,
  summaryRows: SummaryRow[],
  lineItemRows: LineItemRow[]
): void {
  const headers = [
    'BillNo',
    'Supplier',
    'BillDate',
    'DueDate',
    'Currency',
    'LineDescription',
    'LineAmount',
    'LineTaxAmount',
    'TotalAmount'
  ];

  const rows: Record<string, string>[] = [];
  for (const doc of summaryRows) {
    const docRef = doc.Invoice_Number || doc.Order_Number || doc.Document_Number || doc.File_Name || '';
    const supplier = doc.Vendor || doc.Merchant || doc.Provider || doc.Bank_Name || '';
    const billDate = doc.Invoice_Date || doc.Date || doc.Ship_Date || '';
    const dueDate = doc.Due_Date || billDate;
    const currency = doc.Currency || 'USD';
    const matchingLines = lineItemRows.filter((li) => li.File_Name === doc.File_Name);

    if (matchingLines.length > 0) {
      matchingLines.forEach((li, idx) => {
        rows.push({
          BillNo: docRef,
          Supplier: supplier,
          BillDate: billDate,
          DueDate: dueDate,
          Currency: currency,
          LineDescription: li.Description || doc.Category || 'Imported Line',
          LineAmount: li.Line_Total || li.Unit_Price || '0.00',
          LineTaxAmount: idx === 0 ? doc.Tax || '0.00' : '0.00',
          TotalAmount: idx === 0 ? doc.Total || '' : ''
        });
      });
    } else {
      rows.push({
        BillNo: docRef,
        Supplier: supplier,
        BillDate: billDate,
        DueDate: dueDate,
        Currency: currency,
        LineDescription: doc.Category || doc.File_Name || 'Document Total',
        LineAmount: doc.Subtotal || doc.Total || '0.00',
        LineTaxAmount: doc.Tax || '0.00',
        TotalAmount: doc.Total || ''
      });
    }
  }

  exportRowsToCsv(rows, headers, `${title}-quickbooks`);
}

/**
 * Exports extracted invoices/receipts into Xero Bills import CSV format.
 */
export function exportXeroCsv(
  title: string,
  summaryRows: SummaryRow[],
  lineItemRows: LineItemRow[]
): void {
  const headers = [
    '*ContactName',
    '*InvoiceNumber',
    '*InvoiceDate',
    '*DueDate',
    'Currency',
    '*Description',
    '*Quantity',
    '*UnitAmount',
    '*AccountCode',
    '*TaxType',
    'TaxAmount'
  ];

  const rows: Record<string, string>[] = [];
  for (const doc of summaryRows) {
    const contact = doc.Vendor || doc.Merchant || doc.Provider || doc.Bank_Name || 'Unknown Supplier';
    const invNo = doc.Invoice_Number || doc.Document_Number || doc.File_Name || '';
    const invDate = doc.Invoice_Date || doc.Date || doc.Ship_Date || '';
    const dueDate = doc.Due_Date || invDate;
    const currency = doc.Currency || 'USD';
    const matchingLines = lineItemRows.filter((li) => li.File_Name === doc.File_Name);

    if (matchingLines.length > 0) {
      matchingLines.forEach((li, idx) => {
        rows.push({
          '*ContactName': contact,
          '*InvoiceNumber': invNo,
          '*InvoiceDate': invDate,
          '*DueDate': dueDate,
          Currency: currency,
          '*Description': li.Description || 'Imported Line',
          '*Quantity': li.Quantity || '1',
          '*UnitAmount': li.Unit_Price || li.Line_Total || '0.00',
          '*AccountCode': '400',
          '*TaxType': Number(doc.Tax || 0) > 0 ? 'Tax on Purchases' : 'Tax Exempt',
          TaxAmount: idx === 0 ? doc.Tax || '0.00' : '0.00'
        });
      });
    } else {
      rows.push({
        '*ContactName': contact,
        '*InvoiceNumber': invNo,
        '*InvoiceDate': invDate,
        '*DueDate': dueDate,
        Currency: currency,
        '*Description': doc.Category || doc.File_Name || 'Imported Document',
        '*Quantity': '1',
        '*UnitAmount': doc.Subtotal || doc.Total || '0.00',
        '*AccountCode': '400',
        '*TaxType': Number(doc.Tax || 0) > 0 ? 'Tax on Purchases' : 'Tax Exempt',
        TaxAmount: doc.Tax || '0.00'
      });
    }
  }

  exportRowsToCsv(rows, headers, `${title}-xero`);
}
