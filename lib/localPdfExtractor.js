import { getDocumentProxy } from 'unpdf';

const MONTH_MAP = {
  jan: '01', january: '01',
  feb: '02', february: '02',
  mar: '03', march: '03',
  apr: '04', april: '04',
  may: '05',
  jun: '06', june: '06',
  jul: '07', july: '07',
  aug: '08', august: '08',
  sep: '09', sept: '09', september: '09',
  oct: '10', october: '10',
  nov: '11', november: '11',
  dec: '12', december: '12'
};

/**
 * Extract line-structured text from a digital PDF buffer by grouping text items
 * that share the same visual Y coordinate on each page.
 */
export async function extractStructuredLinesFromPdf(buffer) {
  const uint8 = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const pdf = await getDocumentProxy(uint8);
  const pageCount = pdf.numPages;
  const allLines = [];

  for (let p = 1; p <= pageCount; p += 1) {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();
    const rows = new Map();

    for (const item of content.items) {
      if (!item || typeof item.str !== 'string') continue;
      const text = item.str.trim();
      if (!text) continue;
      const x = item.transform?.[4] ?? 0;
      const y = Math.round((item.transform?.[5] ?? 0) / 3) * 3;
      if (!rows.has(y)) rows.set(y, []);
      rows.get(y).push({ x, text });
    }

    // PDF coordinates grow bottom-to-top, so sort descending by Y, then ascending by X
    const sortedYs = Array.from(rows.keys()).sort((a, b) => b - a);
    for (const y of sortedYs) {
      const cells = rows.get(y).sort((a, b) => a.x - b.x);
      let line = '';
      let prevX = null;
      for (const cell of cells) {
        if (prevX !== null && cell.x - prevX > 18) {
          line += '   ';
        } else if (line) {
          line += ' ';
        }
        line += cell.text;
        prevX = cell.x + cell.text.length * 4.5;
      }
      const cleaned = line.trim();
      if (cleaned) allLines.push(cleaned);
    }
  }

  return {
    pageCount,
    lines: allLines,
    fullText: allLines.join('\n')
  };
}

function normalizeDate(raw) {
  if (!raw) return '';
  const s = raw.trim();

  // YYYY-MM-DD or YYYY/MM/DD
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (m) {
    return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  }

  // Month DD, YYYY (e.g. Nov 18, 2026)
  m = s.match(/^([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})$/);
  if (m && MONTH_MAP[m[1].toLowerCase()]) {
    return `${m[3]}-${MONTH_MAP[m[1].toLowerCase()]}-${m[2].padStart(2, '0')}`;
  }

  // DD Month YYYY (e.g. 18 Nov 2026)
  m = s.match(/^(\d{1,2})\s+([A-Za-z]{3,9}),?\s+(\d{4})$/);
  if (m && MONTH_MAP[m[2].toLowerCase()]) {
    return `${m[3]}-${MONTH_MAP[m[2].toLowerCase()]}-${m[1].padStart(2, '0')}`;
  }

  // DD/MM/YYYY or MM/DD/YYYY
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
  if (m) {
    const year = m[3].length === 2 ? `20${m[3]}` : m[3];
    const a = Number(m[1]);
    const b = Number(m[2]);
    // If first part > 12, it is definitely DD/MM/YYYY
    const month = a > 12 ? b : a;
    const day = a > 12 ? a : b;
    return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }

  return s;
}

const DATE_PATTERN =
  '(?:\\d{4}[-/.]\\d{1,2}[-/.]\\d{1,2}|\\d{1,2}[-/.]\\d{1,2}[-/.]\\d{2,4}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\\s+\\d{1,2},?\\s+\\d{4}|\\d{1,2}\\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*,?\\s+\\d{4})';

function parseAmount(raw) {
  if (!raw) return null;
  const cleaned = String(raw).replace(/[^0-9.,-]/g, '').trim();
  if (!cleaned) return null;
  // Handle European 1.234,56 vs standard 1,234.56
  const normalized =
    cleaned.includes(',') && cleaned.includes('.')
      ? cleaned.lastIndexOf(',') > cleaned.lastIndexOf('.')
        ? cleaned.replace(/\./g, '').replace(',', '.')
        : cleaned.replace(/,/g, '')
      : cleaned.includes(',') && /,\d{2}$/.test(cleaned)
        ? cleaned.replace(',', '.')
        : cleaned.replace(/,/g, '');
  const n = Number(normalized);
  return Number.isFinite(n) ? n : null;
}

function formatMoney(n) {
  if (n === null || n === undefined || !Number.isFinite(n)) return '';
  return n.toFixed(2);
}

function detectCurrency(text) {
  if (/\bMYR\b|\bRM\s?\d/i.test(text)) return 'MYR';
  if (/\bSGD\b|S\$\s?\d/i.test(text)) return 'SGD';
  if (/\bAUD\b|A\$\s?\d/i.test(text)) return 'AUD';
  if (/\bCAD\b|C\$\s?\d/i.test(text)) return 'CAD';
  if (/\bGBP\b|£\s?\d/i.test(text)) return 'GBP';
  if (/\bEUR\b|€\s?\d/i.test(text)) return 'EUR';
  if (/\bJPY\b|¥\s?\d/i.test(text)) return 'JPY';
  if (/\bUSD\b|\$\s?\d/i.test(text)) return 'USD';
  return 'USD';
}

function extractLabeledAmount(lines, labelRegex) {
  let matchVal = null;
  for (const line of lines) {
    if (!labelRegex.test(line)) continue;
    const nums = line.match(/-?(?:RM|MYR|USD|EUR|GBP|SGD|AUD|\$|€|£)?\s?\d{1,3}(?:,\d{3})*(?:\.\d{2})|-?\d+\.\d{2}/gi);
    if (nums && nums.length > 0) {
      const candidate = parseAmount(nums[nums.length - 1]);
      if (candidate !== null) matchVal = candidate;
    }
  }
  return matchVal;
}

function extractLabeledValue(lines, labelRegex) {
  for (const line of lines) {
    const m = line.match(labelRegex);
    if (m && m[1]) {
      return m[1].trim().replace(/^[:#\-\s]+/, '').trim();
    }
  }
  return '';
}

function extractLabeledDate(lines, labelRegex) {
  const fullRegex = new RegExp(`${labelRegex.source}[^\\n0-9A-Za-z]*(${DATE_PATTERN})`, 'i');
  for (const line of lines) {
    const m = line.match(fullRegex);
    if (m && m[1]) return normalizeDate(m[1]);
  }
  return '';
}

function extractFirstDate(text) {
  const m = text.match(new RegExp(DATE_PATTERN, 'i'));
  return m ? normalizeDate(m[0]) : '';
}

function detectHeaderParty(lines, fileName) {
  const skipRegex =
    /^(tax\s+invoice|commercial\s+invoice|invoice|receipt|packing\s+slip|bill\s+of\s+lading|statement|bill\s+to|ship\s+to|sold\s+to|page\s+\d|date\b|invoice\s*(#|no))/i;
  for (const line of lines.slice(0, 8)) {
    const firstChunk = line.split(/\s{3,}/)[0].trim();
    if (
      firstChunk.length >= 3 &&
      firstChunk.length <= 70 &&
      !skipRegex.test(firstChunk) &&
      !/^\d+[\d\s\-/.]+$/.test(firstChunk)
    ) {
      return firstChunk;
    }
  }
  return fileName.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ');
}

function classifyExpenseCategory(text) {
  const lower = text.toLowerCase();
  if (/airline|flight|hotel|uber|grab|taxi|parking|toll|airasia|delta|marriott/.test(lower)) return 'Travel';
  if (/coffee|cafe|restaurant|bakery|bistro|kitchen|grill|food|dining|starbucks/.test(lower)) return 'Meals';
  if (/aws|google cloud|github|figma|stripe|vercel|openai|software|saas|subscription|hosting/.test(lower)) return 'Software';
  if (/dhl|fedex|ups|usps|j&t|ninjavan|poslaju|freight|shipping|courier|logistics/.test(lower)) return 'Shipping';
  if (/electric|water|internet|fiber|telecom|utility|tenaga|unifi|verizon|comcast/.test(lower)) return 'Utilities';
  if (/staples|office|paper|printer|toner|supplies|packaging|box|label/.test(lower)) return 'Office Supplies';
  return 'General';
}

function detectPaymentMethod(text) {
  const m = text.match(/\b(Visa|Mastercard|Amex|American Express|Apple Pay|Google Pay|Cash|FPX|DuitNow|Bank Transfer|ACH|Wire|Debit Card|Credit Card)\b(?:\s*[•*xX-]*\s*\d{4})?/i);
  return m ? m[0].trim() : '';
}

function extractGenericLineItems(lines, fileName, docRef) {
  const items = [];
  let inTable = false;
  const headerRe = /\b(description|item|product|service|particulars)\b.*\b(qty|quantity|amount|total|price|rate)\b/i;
  const stopRe = /^\s*(sub\s*-?\s*total|tax|vat|gst|sst|grand\s+total|total\s+due|amount\s+due|balance\s+due|total\b|notes\b|thank\s+you)/i;

  for (const line of lines) {
    if (headerRe.test(line)) {
      inTable = true;
      continue;
    }
    if (inTable && stopRe.test(line)) {
      inTable = false;
      continue;
    }

    // Match 4-col table row: Description  Qty  UnitPrice  LineTotal
    const fourCol = line.match(
      /^(.{3,95}?)\s{2,}(\d+(?:\.\d+)?)\s+(?:(?:RM|USD|EUR|GBP|SGD|\$|€|£)\s*)?(\d{1,3}(?:,\d{3})*\.\d{2})\s+(?:(?:RM|USD|EUR|GBP|SGD|\$|€|£)\s*)?(\d{1,3}(?:,\d{3})*\.\d{2})$/i
    );
    if (fourCol && !stopRe.test(fourCol[1])) {
      items.push({
        File_Name: fileName,
        Document_Ref: docRef,
        Line_No: items.length + 1,
        Description: fourCol[1].trim(),
        Quantity: fourCol[2],
        Unit_Price: formatMoney(parseAmount(fourCol[3])),
        Line_Total: formatMoney(parseAmount(fourCol[4]))
      });
      continue;
    }

    // Inside a detected table, also match 2-col row: Description  Amount
    if (inTable) {
      const twoCol = line.match(
        /^(.{3,95}?)\s{2,}(?:(?:RM|USD|EUR|GBP|SGD|\$|€|£)\s*)?(\d{1,3}(?:,\d{3})*\.\d{2})$/i
      );
      if (twoCol && !stopRe.test(twoCol[1])) {
        const amt = formatMoney(parseAmount(twoCol[2]));
        items.push({
          File_Name: fileName,
          Document_Ref: docRef,
          Line_No: items.length + 1,
          Description: twoCol[1].trim(),
          Quantity: '1',
          Unit_Price: amt,
          Line_Total: amt
        });
      }
    }
  }

  return items;
}

function extractBankTransactions(lines, fileName, docRef) {
  const items = [];
  const txRegex = new RegExp(
    `^(${DATE_PATTERN})\\s+(.{3,90}?)\\s+(-?(?:RM|USD|EUR|GBP|SGD|\\$|€|£)?\\s?\\d{1,3}(?:,\\d{3})*\\.\\d{2})(?:\\s+(-?(?:RM|USD|EUR|GBP|SGD|\\$|€|£)?\\s?\\d{1,3}(?:,\\d{3})*\\.\\d{2}))?$`,
    'i'
  );

  for (const line of lines) {
    const m = line.match(txRegex);
    if (!m) continue;
    const dateStr = normalizeDate(m[1]);
    const desc = m[2].trim();
    const amount = parseAmount(m[3]);
    const balance = m[4] ? parseAmount(m[4]) : amount;
    if (amount === null) continue;
    items.push({
      File_Name: fileName,
      Document_Ref: docRef,
      Line_No: items.length + 1,
      Description: `${dateStr} ${desc}`,
      Quantity: '1',
      Unit_Price: formatMoney(amount),
      Line_Total: formatMoney(balance)
    });
  }
  return items;
}

function extractPackingItems(lines, fileName, docRef) {
  const items = [];
  let inTable = false;
  const headerRe = /\b(sku|item|description|product)\b.*\b(qty|quantity|ordered|shipped|units)\b/i;
  const stopRe = /^\s*(total\s+(qty|quantity|weight|pieces)|notes\b|received\s+by)/i;

  for (const line of lines) {
    if (headerRe.test(line)) {
      inTable = true;
      continue;
    }
    if (inTable && stopRe.test(line)) {
      inTable = false;
      continue;
    }
    if (inTable) {
      const m = line.match(/^(.{3,95}?)\s{2,}(\d+)(?:\s+(?:pcs|units|ea|boxes|ct))?$/i);
      if (m) {
        items.push({
          File_Name: fileName,
          Document_Ref: docRef,
          Line_No: items.length + 1,
          Description: m[1].trim(),
          Quantity: m[2],
          Unit_Price: '0.00',
          Line_Total: m[2]
        });
      }
    }
  }
  return items;
}

function extractCustomField(colName, lines, fullText, fileName, currency) {
  const label = colName.replace(/_/g, ' ');
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const direct = extractLabeledValue(lines, new RegExp(`(?:^|\\s)${escaped}\\s*[:#-]\\s*(.{1,80})`, 'i'));
  if (direct) return direct.split(/\s{3,}/)[0].trim();

  const lower = colName.toLowerCase();
  if (lower.includes('currency')) return currency;
  if (lower.includes('date')) return extractFirstDate(fullText);
  if (lower.includes('tax') || lower.includes('vat') || lower.includes('gst')) {
    return formatMoney(extractLabeledAmount(lines, /\b(tax|vat|gst|sst)\b/i));
  }
  if (lower.includes('subtotal')) {
    return formatMoney(extractLabeledAmount(lines, /\bsub\s*-?\s*total\b/i));
  }
  if (lower.includes('total') || lower.includes('amount')) {
    return formatMoney(extractLabeledAmount(lines, /\b(grand\s+total|total\s+due|amount\s+due|total)\b/i));
  }
  if (lower.includes('vendor') || lower.includes('provider') || lower.includes('carrier') || lower.includes('shipper') || lower.includes('party')) {
    return detectHeaderParty(lines, fileName);
  }
  if (lower.includes('po') && lower.includes('num')) {
    return extractLabeledValue(lines, /\b(?:p\.?o\.?\s*(?:#|no\.?|number)|purchase\s+order\s*(?:#|no\.?)?)\s*[:#-]?\s*([A-Z0-9][A-Z0-9\-/]{2,32})/i);
  }
  if (lower.includes('invoice') || lower.includes('document')) {
    return extractLabeledValue(lines, /\b(?:invoice|inv|doc|bill|ref)\s*(?:#|no\.?|number|id)?\s*[:#-]?\s*([A-Z0-9][A-Z0-9\-/]{2,32})/i);
  }
  if (lower.includes('account')) {
    return extractLabeledValue(lines, /\b(?:account|acct)\s*(?:#|no\.?|number)?\s*[:#-]?\s*([A-Z0-9*-]{4,24})/i);
  }
  if (lower.includes('tracking') || lower.includes('shipment')) {
    return extractLabeledValue(lines, /\b(?:tracking|awb|waybill|shipment)\s*(?:#|no\.?|id)?\s*[:#-]?\s*([A-Z0-9-]{6,36})/i);
  }
  return '';
}

export async function extractPdfLocally(file, presetKey, columns, validateSummaryRow) {
  const { pageCount, lines, fullText } = await extractStructuredLinesFromPdf(file.buffer);
  const currency = detectCurrency(fullText);

  // Detect image-only scanned PDFs with no selectable text layer
  if (fullText.replace(/\s+/g, '').length < 15) {
    const emptyRow = { File_Name: file.originalname };
    for (const col of columns) {
      if (col !== 'File_Name' && col !== 'Status_Flag') emptyRow[col] = '';
    }
    emptyRow.Status_Flag = 'Scanned image PDF detected — no selectable text layer';
    return {
      pageCount,
      readable: false,
      row: emptyRow,
      lineItems: [],
      warningCount: 1
    };
  }

  const row = { File_Name: file.originalname };
  for (const col of columns) {
    if (col !== 'File_Name' && col !== 'Status_Flag') row[col] = '';
  }

  let lineItems = [];

  if (presetKey === 'invoices') {
    const vendor =
      extractLabeledValue(lines, /\b(?:from|vendor|supplier|billed\s+by)\s*[:\-]\s*(.{2,70})/i) ||
      detectHeaderParty(lines, file.originalname);
    const invNum = extractLabeledValue(
      lines,
      /\b(?:invoice\s*(?:#|no\.?|number)|inv\s*(?:#|no\.?))\s*[:#-]?\s*([A-Z0-9][A-Z0-9\-/]{2,32})/i
    );
    const invDate =
      extractLabeledDate(lines, /\b(?:invoice\s+date|issue\s+date|dated?)\b/i) ||
      extractFirstDate(fullText);
    const dueDate = extractLabeledDate(lines, /\b(?:due\s+date|payment\s+due|pay\s+by)\b/i);
    const subtotal = extractLabeledAmount(lines, /\bsub\s*-?\s*total\b/i);
    const tax = extractLabeledAmount(lines, /\b(?:sales\s+tax|tax|vat|gst|sst)\b/i);
    const total = extractLabeledAmount(lines, /\b(?:grand\s+total|total\s+due|amount\s+due|balance\s+due|total)\b/i);

    row.Vendor = vendor;
    row.Invoice_Number = invNum;
    row.Invoice_Date = invDate;
    row.Due_Date = dueDate;
    row.Currency = currency;
    row.Subtotal = formatMoney(subtotal);
    row.Tax = formatMoney(tax ?? (subtotal !== null && total !== null && total >= subtotal ? total - subtotal : null));
    row.Total = formatMoney(total ?? (subtotal !== null ? subtotal + (tax || 0) : null));

    lineItems = extractGenericLineItems(lines, file.originalname, invNum || vendor);
  } else if (presetKey === 'receipts') {
    const merchant =
      extractLabeledValue(lines, /\b(?:merchant|store|vendor|from)\s*[:\-]\s*(.{2,70})/i) ||
      detectHeaderParty(lines, file.originalname);
    const date = extractLabeledDate(lines, /\b(?:date|purchased|time)\b/i) || extractFirstDate(fullText);
    const tax = extractLabeledAmount(lines, /\b(?:sales\s+tax|tax|vat|gst|sst)\b/i);
    const total = extractLabeledAmount(lines, /\b(?:grand\s+total|amount\s+paid|total\s+paid|total)\b/i);

    row.Merchant = merchant;
    row.Date = date;
    row.Category = classifyExpenseCategory(fullText);
    row.Payment_Method = detectPaymentMethod(fullText);
    row.Currency = currency;
    row.Tax = formatMoney(tax);
    row.Total = formatMoney(total);

    lineItems = extractGenericLineItems(lines, file.originalname, merchant);
  } else if (presetKey === 'bank_statements') {
    const bankName = detectHeaderParty(lines, file.originalname);
    const acctMatch = fullText.match(/\b(?:account|acct)[^0-9\n]{0,20}(?:[*•xX-]*\s*)?(\d{4})\b/i);
    const period =
      extractLabeledValue(lines, /\b(?:statement\s+period|period|billing\s+cycle)\s*[:\-]\s*(.{5,50})/i) ||
      extractFirstDate(fullText);
    const opening = extractLabeledAmount(lines, /\b(?:opening|beginning|previous)\s+balance\b/i);
    const closing = extractLabeledAmount(lines, /\b(?:closing|ending|new|current)\s+balance\b/i);

    const docRef = acctMatch ? `${bankName} ••${acctMatch[1]}` : bankName;
    lineItems = extractBankTransactions(lines, file.originalname, docRef);

    row.Bank_Name = bankName;
    row.Account_Last4 = acctMatch ? acctMatch[1] : '';
    row.Statement_Period = period;
    row.Currency = currency;
    row.Opening_Balance = formatMoney(opening);
    row.Closing_Balance = formatMoney(closing);
    row.Transaction_Count = String(lineItems.length);
  } else if (presetKey === 'packing_slips') {
    const orderNum = extractLabeledValue(
      lines,
      /\b(?:order\s*(?:#|no\.?|number)|shipment\s*(?:#|no\.?)|bol\s*(?:#|no\.?))\s*[:#-]?\s*([A-Z0-9][A-Z0-9\-/]{2,32})/i
    );
    const shipDate =
      extractLabeledDate(lines, /\b(?:ship\s*date|date\s+shipped|dispatch\s+date|date)\b/i) ||
      extractFirstDate(fullText);
    const sender =
      extractLabeledValue(lines, /\b(?:from|shipper|sender)\s*[:\-]\s*(.{2,70})/i) ||
      detectHeaderParty(lines, file.originalname);
    const receiver = extractLabeledValue(lines, /\b(?:ship\s+to|consignee|receiver|deliver\s+to|recipient)\s*[:\-]\s*(.{2,70})/i);
    const tracking = extractLabeledValue(
      lines,
      /\b(?:tracking\s*(?:#|no\.?|number|id)|awb|waybill)\s*[:#-]?\s*([A-Z0-9-]{6,36})/i
    );
    const weight = extractLabeledValue(lines, /\b(?:total\s+weight|gross\s+weight|weight)\s*[:\-]?\s*(\d+(?:\.\d+)?\s*(?:kg|g|lbs?|oz))/i);

    lineItems = extractPackingItems(lines, file.originalname, orderNum || file.originalname);
    const summedQty = lineItems.reduce((acc, item) => acc + (Number(item.Quantity) || 0), 0);
    const labeledQty = extractLabeledValue(lines, /\b(?:total\s+qty|total\s+quantity|total\s+units|total\s+pieces)\s*[:\-]?\s*(\d+)/i);

    row.Order_Number = orderNum;
    row.Ship_Date = shipDate;
    row.Sender = sender;
    row.Receiver = receiver;
    row.Tracking_Number = tracking;
    row.Total_Qty = labeledQty || (summedQty > 0 ? String(summedQty) : '');
    row.Total_Weight = weight;
  } else {
    for (const col of columns) {
      if (col === 'File_Name' || col === 'Status_Flag') continue;
      row[col] = extractCustomField(col, lines, fullText, file.originalname, currency);
    }
    const docRef =
      row.Invoice_Number || row.PO_Number || row.Document_Number || row.Order_Number || file.originalname;
    lineItems = extractGenericLineItems(lines, file.originalname, docRef);
  }

  const issues = validateSummaryRow(row, presetKey);
  row.Status_Flag = issues.length > 0 ? issues.join('; ') : 'Verified';

  return {
    pageCount,
    readable: true,
    row,
    lineItems,
    warningCount: issues.length > 0 ? 1 : 0
  };
}
