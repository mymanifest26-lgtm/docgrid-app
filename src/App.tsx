import React, { useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  onSnapshot,
  query,
  updateDoc,
  where,
  type Unsubscribe
} from 'firebase/firestore';
import {
  AlertTriangle,
  CheckCircle2,
  Coins,
  Download,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  History,
  Loader2,
  LogOut,
  Plus,
  Save,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  X
} from 'lucide-react';
import {
  auth,
  db,
  ensureLocalhostOrigin,
  getStandaloneBrowserUrl,
  handleFirestoreError,
  OperationType,
  signInWithGoogle,
  signOutUser
} from './firebase';
import { getSeoRoute, PRESET_LIST, PRESETS, SEO_ROUTES } from './presets';
import {
  exportBatchToExcel,
  exportQuickBooksCsv,
  exportRowsToCsv,
  exportXeroCsv
} from './exportExcel';
import { AdminBillingPanel } from './AdminBillingPanel';
import type {
  CreditTransaction,
  CustomSchema,
  ExtractionBatch,
  LineItemRow,
  PresetKey,
  SummaryRow,
  UserProfile
} from './types';

function parseNum(value: string | undefined): number {
  if (!value) return 0;
  const cleaned = String(value).replace(/[^0-9.-]/g, '');
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : 0;
}

function recomputeInvoiceFlag(row: SummaryRow, preset: PresetKey): string {
  const issues: string[] = [];
  if (preset === 'invoices') {
    const sub = parseNum(row.Subtotal);
    const tax = parseNum(row.Tax);
    const total = parseNum(row.Total);
    if (sub > 0 && total > 0 && Math.abs(sub + tax - total) > 0.05) {
      issues.push(
        `Math mismatch: Subtotal (${sub.toFixed(2)}) + Tax (${tax.toFixed(2)}) != Total (${total.toFixed(2)})`
      );
    }
    if (!row.Vendor?.trim()) issues.push('Missing Vendor');
    if (!row.Invoice_Number?.trim()) issues.push('Missing Invoice #');
  } else if (preset === 'receipts') {
    if (!row.Merchant?.trim()) issues.push('Missing Merchant');
    if (parseNum(row.Total) <= 0) issues.push('Check Total');
  } else if (preset === 'packing_slips') {
    if (!row.Order_Number?.trim()) issues.push('Missing Order #');
    if (parseNum(row.Total_Qty) <= 0) issues.push('Check Total Qty');
  }
  return issues.length > 0 ? issues.join('; ') : 'Verified';
}

const NUMERIC_COLUMNS = new Set([
  'Subtotal',
  'Tax',
  'Total',
  'Opening_Balance',
  'Closing_Balance',
  'Transaction_Count',
  'Total_Qty',
  'Quantity',
  'Unit_Price',
  'Line_Total'
]);

export function App() {
  const initialRoute = getSeoRoute(window.location.pathname);
  const [currentPath, setCurrentPath] = useState<string>(initialRoute.path);
  const [preset, setPreset] = useState<PresetKey>(initialRoute.preset);
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [history, setHistory] = useState<ExtractionBatch[]>([]);
  const [ledger, setLedger] = useState<CreditTransaction[]>([]);
  const [customSchemas, setCustomSchemas] = useState<CustomSchema[]>([]);

  const [queuedFiles, setQueuedFiles] = useState<File[]>([]);
  const [dragging, setDragging] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [savingEdits, setSavingEdits] = useState(false);
  const [checkoutBusy, setCheckoutBusy] = useState<string | null>(null);

  const [customCols, setCustomCols] = useState<string[]>(
    initialRoute.customColumns || ['Vendor', 'Document_Number', 'Date', 'Total']
  );
  const [newColName, setNewColName] = useState('');
  const [schemaName, setSchemaName] = useState('');

  const [activeBatch, setActiveBatch] = useState<ExtractionBatch | null>(null);
  const [summaryRows, setSummaryRows] = useState<SummaryRow[]>([]);
  const [lineItemRows, setLineItemRows] = useState<LineItemRow[]>([]);
  const [dirty, setDirty] = useState(false);
  const [activeSheet, setActiveSheet] = useState<'summary' | 'lines'>('summary');
  const [includeLineItems, setIncludeLineItems] = useState(true);

  const [banner, setBanner] = useState<{
    type: 'info' | 'warning' | 'error' | 'success';
    text: string;
    showBrowserLink?: boolean;
  } | null>(null);

  const [aiReady, setAiReady] = useState<boolean | null>(null);
  const [showAdmin, setShowAdmin] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pricingRef = useRef<HTMLElement | null>(null);
  const historyRef = useRef<HTMLElement | null>(null);
  const isAdmin = user?.email === 'mymanifest26@gmail.com';

  const activeSeoRoute = useMemo(() => getSeoRoute(currentPath), [currentPath]);
  const activePresetDef = PRESETS[preset];

  useEffect(() => {
    ensureLocalhostOrigin();
    fetch('/api/status')
      .then((r) => r.json())
      .then((data) => setAiReady(Boolean(data.aiReady)))
      .catch(() => setAiReady(null));

    const params = new URLSearchParams(window.location.search);
    if (params.get('billing') === 'success') {
      setBanner({
        type: 'success',
        text: 'Payment received! Your credits are being added to your balance.'
      });
    } else if (params.get('billing') === 'cancelled') {
      setBanner({
        type: 'info',
        text: 'Checkout cancelled — no charge was made.'
      });
    }

    const onPopState = () => {
      const nextRoute = getSeoRoute(window.location.pathname);
      setCurrentPath(nextRoute.path);
      setPreset(nextRoute.preset);
      if (nextRoute.customColumns) {
        setCustomCols(nextRoute.customColumns);
      }
      document.title = nextRoute.title;
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  useEffect(() => {
    let unsubProfile: Unsubscribe | null = null;
    let unsubHistory: Unsubscribe | null = null;
    let unsubLedger: Unsubscribe | null = null;
    let unsubSchemas: Unsubscribe | null = null;

    const cleanupListeners = () => {
      unsubProfile?.();
      unsubHistory?.();
      unsubLedger?.();
      unsubSchemas?.();
      unsubProfile = null;
      unsubHistory = null;
      unsubLedger = null;
      unsubSchemas = null;
    };

    const unsubAuth = onAuthStateChanged(auth, async (nextUser) => {
      cleanupListeners();
      setUser(nextUser);
      setAuthReady(true);

      if (!nextUser) {
        setProfile(null);
        setHistory([]);
        setLedger([]);
        setCustomSchemas([]);
        return;
      }

      // Bootstrap user profile & 3 free welcome credits on server
      try {
        const token = await nextUser.getIdToken();
        await fetch('/api/account/bootstrap', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` }
        });
      } catch (err) {
        console.error('Account bootstrap error:', err);
      }

      unsubProfile = onSnapshot(
        doc(db, 'userProfiles', nextUser.uid),
        (snap) => {
          if (snap.exists()) {
            setProfile(snap.data() as UserProfile);
          }
        },
        (err) => {
          try {
            handleFirestoreError(err, OperationType.GET, `userProfiles/${nextUser.uid}`);
          } catch {
            // surfaced in console
          }
        }
      );

      unsubHistory = onSnapshot(
        query(collection(db, 'extractions'), where('ownerId', '==', nextUser.uid)),
        (snap) => {
          const items = snap.docs
            .map((d) => ({ id: d.id, ...(d.data() as Omit<ExtractionBatch, 'id'>) }))
            .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
          setHistory(items);
        },
        (err) => {
          try {
            handleFirestoreError(err, OperationType.LIST, 'extractions');
          } catch {
            // surfaced in console
          }
        }
      );

      unsubLedger = onSnapshot(
        query(collection(db, 'creditTransactions'), where('ownerId', '==', nextUser.uid)),
        (snap) => {
          const items = snap.docs
            .map((d) => ({ id: d.id, ...(d.data() as Omit<CreditTransaction, 'id'>) }))
            .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
          setLedger(items);
        },
        (err) => {
          try {
            handleFirestoreError(err, OperationType.LIST, 'creditTransactions');
          } catch {
            // surfaced in console
          }
        }
      );

      unsubSchemas = onSnapshot(
        query(collection(db, 'customSchemas'), where('ownerId', '==', nextUser.uid)),
        (snap) => {
          const items = snap.docs
            .map((d) => ({ id: d.id, ...(d.data() as Omit<CustomSchema, 'id'>) }))
            .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
          setCustomSchemas(items);
        },
        (err) => {
          try {
            handleFirestoreError(err, OperationType.LIST, 'customSchemas');
          } catch {
            // surfaced in console
          }
        }
      );
    });

    return () => {
      cleanupListeners();
      unsubAuth();
    };
  }, []);

  function navigatePath(nextPath: string) {
    const nextRoute = getSeoRoute(nextPath);
    setCurrentPath(nextRoute.path);
    setPreset(nextRoute.preset);
    if (nextRoute.customColumns) {
      setCustomCols(nextRoute.customColumns);
    }
    if (window.location.pathname !== nextRoute.path) {
      window.history.pushState({}, '', nextRoute.path);
    }
    document.title = nextRoute.title;
  }

  function navigatePreset(next: PresetKey) {
    if (next === 'custom') {
      setPreset('custom');
      return;
    }
    navigatePath(PRESETS[next].route);
  }

  async function requireSignedInUser(): Promise<User | null> {
    if (auth.currentUser) return auth.currentUser;
    const res = await signInWithGoogle();
    if (res.user) {
      setBanner(null);
      return res.user;
    }
    if (res.needsBrowserFallback) {
      setBanner({
        type: 'warning',
        text: res.errorMessage || 'Please open DocGrid in a standalone browser tab to sign in with Google.',
        showBrowserLink: true
      });
    } else if (res.errorMessage) {
      setBanner({ type: 'error', text: res.errorMessage });
    }
    return null;
  }

  function loadBatchIntoGrid(batch: ExtractionBatch) {
    try {
      const parsedSummary = JSON.parse(batch.summaryRowsJson || '[]') as SummaryRow[];
      const parsedLines = JSON.parse(batch.lineItemRowsJson || '[]') as LineItemRow[];
      setActiveBatch(batch);
      setSummaryRows(parsedSummary);
      setLineItemRows(parsedLines);
      setActiveSheet('summary');
      setDirty(false);
    } catch {
      setBanner({ type: 'error', text: 'Unable to parse saved extraction rows.' });
    }
  }

  function addFilesToQueue(incoming: FileList | File[]) {
    const allowed = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/webp']);
    const valid: File[] = [];
    const rejected: string[] = [];
    for (const file of Array.from(incoming)) {
      if (allowed.has(file.type)) {
        valid.push(file);
      } else {
        rejected.push(file.name);
      }
    }
    if (rejected.length > 0) {
      setBanner({
        type: 'warning',
        text: `Skipped unsupported file(s): ${rejected.join(', ')}. Upload PDF, JPG, PNG, or WEBP.`
      });
    }
    if (valid.length > 0) {
      setQueuedFiles((prev) => [...prev, ...valid].slice(0, 25));
    }
  }

  async function handleRunSample() {
    setBanner(null);
    setExtracting(true);
    try {
      const currentUser = auth.currentUser;
      if (!currentUser) {
        const res = await fetch('/api/extract/sample-preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ preset })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Could not load sample batch.');
        loadBatchIntoGrid(data as ExtractionBatch);
        setBanner({
          type: 'success',
          text: 'Instant sample loaded (no sign-in needed). Edit any cell inline or download Summary Excel/CSV free. Sign in with Google for 25 free credits, QuickBooks/Xero CSV & full Line_Items.'
        });
        return;
      }

      const token = await currentUser.getIdToken();
      const res = await fetch('/api/extract/sample', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({ preset })
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Could not load sample batch.');
      }
      loadBatchIntoGrid(data as ExtractionBatch);
      setBanner({
        type: 'success',
        text: 'Sample batch loaded & saved (0 credits used). Click any cell to edit inline, fix highlighted flags, or export to 2-tab Excel.'
      });
    } catch (err) {
      setBanner({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to load sample batch.'
      });
    } finally {
      setExtracting(false);
    }
  }

  async function handleExtractFiles() {
    if (queuedFiles.length === 0) return;
    setBanner(null);

    const currentUser = auth.currentUser;
    const allDigitalPdfs = queuedFiles.every((f) => f.type === 'application/pdf');
    const canRunGuestFree = !currentUser && queuedFiles.length <= 2 && allDigitalPdfs;

    let activeUser: User | null = currentUser;
    if (!canRunGuestFree) {
      activeUser = await requireSignedInUser();
      if (!activeUser) return;
    }

    setExtracting(true);
    try {
      const form = new FormData();
      form.append('preset', preset);
      if (preset === 'custom') {
        form.append('customColumns', JSON.stringify(customCols));
      }
      for (const file of queuedFiles) {
        form.append('files', file);
      }

      const endpoint = activeUser ? '/api/extract' : '/api/extract/free';
      const headers: Record<string, string> = {};
      if (activeUser) {
        const token = await activeUser.getIdToken();
        headers.Authorization = `Bearer ${token}`;
      }

      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: form
      });
      const data = await res.json();
      if (!res.ok) {
        if (res.status === 402) {
          setBanner({ type: 'warning', text: data.error });
          pricingRef.current?.scrollIntoView({ behavior: 'smooth' });
          return;
        }
        throw new Error(data.error || 'Extraction failed.');
      }
      setQueuedFiles([]);
      loadBatchIntoGrid(data as ExtractionBatch);
      if (activeUser) {
        setBanner({
          type: 'success',
          text: `Extracted ${data.fileCount} file(s) (${data.pageCount} credit${data.pageCount > 1 ? 's' : ''}). Original uploads were discarded immediately.`
        });
      } else {
        setBanner({
          type: 'success',
          text: `Extracted ${data.fileCount} PDF(s) free with zero sign-in! Edit cells inline and export Summary Excel/CSV free, or sign in with Google for 25 free credits, QuickBooks/Xero CSV & full 2-tab Line_Items.`
        });
      }
    } catch (err) {
      setBanner({
        type: 'error',
        text: err instanceof Error ? err.message : 'Unable to extract batch right now.'
      });
    } finally {
      setExtracting(false);
    }
  }

  function handleSummaryCellChange(rowIndex: number, col: string, value: string) {
    setSummaryRows((prev) => {
      const next = prev.map((row, idx) => {
        if (idx !== rowIndex) return row;
        const updated = { ...row, [col]: value };
        if (activeBatch) {
          updated.Status_Flag = recomputeInvoiceFlag(updated, activeBatch.preset);
        }
        return updated;
      });
      return next;
    });
    setDirty(true);
  }

  function handleLineCellChange(rowIndex: number, field: keyof LineItemRow, value: string) {
    setLineItemRows((prev) =>
      prev.map((row, idx) => (idx === rowIndex ? { ...row, [field]: value } : row))
    );
    setDirty(true);
  }

  async function handleSaveEdits() {
    if (!activeBatch) return;
    if (activeBatch.isGuest) {
      await requireSignedInUser();
      return;
    }
    const activeUser = await requireSignedInUser();
    if (!activeUser) return;

    setSavingEdits(true);
    try {
      const warningCount = summaryRows.filter(
        (r) => r.Status_Flag && r.Status_Flag !== 'Verified'
      ).length;
      const totalAmount = summaryRows.reduce(
        (sum, r) => sum + parseNum(r.Total || r.Closing_Balance || r.Total_Qty),
        0
      );
      const updatedAt = new Date().toISOString();
      const ref = doc(db, 'extractions', activeBatch.id);
      await updateDoc(ref, {
        summaryRowsJson: JSON.stringify(summaryRows),
        lineItemRowsJson: JSON.stringify(lineItemRows),
        warningCount,
        totalAmount: Number(totalAmount.toFixed(2)),
        updatedAt
      });
      setActiveBatch((prev) =>
        prev
          ? {
              ...prev,
              warningCount,
              totalAmount: Number(totalAmount.toFixed(2)),
              updatedAt
            }
          : null
      );
      setDirty(false);
      setBanner({ type: 'success', text: 'Edits saved to your extraction history.' });
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.UPDATE, `extractions/${activeBatch.id}`);
      } catch {
        setBanner({ type: 'error', text: 'Could not save edits. Please try again.' });
      }
    } finally {
      setSavingEdits(false);
    }
  }

  async function handleDeleteBatch(batchId: string) {
    try {
      await deleteDoc(doc(db, 'extractions', batchId));
      if (activeBatch?.id === batchId) {
        setActiveBatch(null);
        setSummaryRows([]);
        setLineItemRows([]);
      }
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.DELETE, `extractions/${batchId}`);
      } catch {
        setBanner({ type: 'error', text: 'Failed to delete extraction batch.' });
      }
    }
  }

  async function handleSaveCustomSchema() {
    const trimmedName = schemaName.trim();
    if (!trimmedName || customCols.length === 0) return;
    const activeUser = await requireSignedInUser();
    if (!activeUser) return;

    const now = new Date().toISOString();
    try {
      await addDoc(collection(db, 'customSchemas'), {
        ownerId: activeUser.uid,
        name: trimmedName.slice(0, 80),
        columns: customCols.slice(0, 15),
        createdAt: now,
        updatedAt: now
      });
      setSchemaName('');
      setBanner({ type: 'success', text: `Saved custom template "${trimmedName}".` });
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.CREATE, 'customSchemas');
      } catch {
        setBanner({ type: 'error', text: 'Unable to save custom template.' });
      }
    }
  }

  async function handleDeleteSchema(schemaId: string) {
    try {
      await deleteDoc(doc(db, 'customSchemas', schemaId));
    } catch (err) {
      try {
        handleFirestoreError(err, OperationType.DELETE, `customSchemas/${schemaId}`);
      } catch {
        setBanner({ type: 'error', text: 'Unable to delete custom template.' });
      }
    }
  }

  async function handleCheckout(planKey: 'starter' | 'pro' | 'business') {
    const activeUser = await requireSignedInUser();
    if (!activeUser) return;
    setCheckoutBusy(planKey);
    try {
      const token = await activeUser.getIdToken();
      const res = await fetch('/api/billing/checkout', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({ planKey })
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Checkout unavailable right now.');
      }
      if (data.url) {
        window.location.href = data.url;
      }
    } catch (err) {
      setBanner({
        type: 'warning',
        text: err instanceof Error ? err.message : 'Checkout unavailable.'
      });
    } finally {
      setCheckoutBusy(null);
    }
  }

  const liveMetrics = useMemo(() => {
    const warnings = summaryRows.filter((r) => r.Status_Flag && r.Status_Flag !== 'Verified').length;
    const total = summaryRows.reduce(
      (sum, r) => sum + parseNum(r.Total || r.Closing_Balance || r.Total_Qty),
      0
    );
    return { warnings, total };
  }, [summaryRows]);

  const activeColumns = activeBatch?.columns || activePresetDef.columns;

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-inner">
          <div className="brand" onClick={() => navigatePreset('invoices')}>
            <span className="brand-mark">
              <FileSpreadsheet size={18} />
            </span>
            <span>DocGrid</span>
          </div>

          <nav className="nav-links" aria-label="Document converters">
            {PRESET_LIST.slice(0, 4).map((p) => (
              <button
                key={p.key}
                type="button"
                className={`nav-link ${preset === p.key ? 'active' : ''}`}
                onClick={() => navigatePreset(p.key)}
              >
                {p.shortLabel}
              </button>
            ))}
            <button
              type="button"
              className="nav-link"
              onClick={() => pricingRef.current?.scrollIntoView({ behavior: 'smooth' })}
            >
              Pricing
            </button>
          </nav>

          <div className="topbar-actions">
            {user && (
              <>
                <button
                  type="button"
                  className="credit-pill"
                  onClick={() => historyRef.current?.scrollIntoView({ behavior: 'smooth' })}
                  title="Available document credits"
                >
                  <Coins size={14} />
                  <span>{profile ? profile.credits : '…'} credits</span>
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => historyRef.current?.scrollIntoView({ behavior: 'smooth' })}
                >
                  <History size={15} />
                  <span>History</span>
                </button>
                {isAdmin && (
                  <button
                    type="button"
                    className={`btn btn-sm ${showAdmin ? 'btn-dark' : 'btn-secondary'}`}
                    onClick={() => setShowAdmin((prev) => !prev)}
                  >
                    <ShieldCheck size={14} />
                    <span>Admin Billing</span>
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => signOutUser()}
                  title={`Signed in as ${user.email || ''}`}
                >
                  <LogOut size={14} />
                  <span>Sign Out</span>
                </button>
              </>
            )}

            {authReady && !user && (
              <button
                type="button"
                className="btn btn-dark btn-sm"
                onClick={() => requireSignedInUser()}
              >
                <span>Sign in with Google</span>
              </button>
            )}
          </div>
        </div>
      </header>

      <main className="main-content">
        <section className="hero">
          <h1>{activeSeoRoute.headline}</h1>
          <p>{activeSeoRoute.subheadline}</p>
          <div className="trust-row">
            <span className="trust-item">
              <Sparkles size={16} />
              Free for 1–2 PDFs (no sign-in) • 25 free batch credits on Google Sign-In
            </span>
            <span className="trust-item">
              <ShieldCheck size={16} />
              Zero file retention — original PDFs discarded immediately
            </span>
            <span className="trust-item">
              <FileSpreadsheet size={16} />
              2-tab Excel (.xlsx) + QuickBooks &amp; Xero CSV
            </span>
          </div>
        </section>

        {banner && (
          <div className={`alert-banner ${banner.type}`} role="alert">
            <div>
              <span>{banner.text}</span>
              {banner.showBrowserLink && (
                <div style={{ marginTop: 8 }}>
                  <a
                    href={getStandaloneBrowserUrl()}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn btn-dark btn-sm"
                  >
                    <ExternalLink size={14} />
                    Open in Browser to Sign In
                  </a>
                </div>
              )}
            </div>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setBanner(null)}
              aria-label="Dismiss notification"
            >
              <X size={15} />
            </button>
          </div>
        )}

        {isAdmin && showAdmin && (
          <AdminBillingPanel
            onStatusMessage={(type, text) => setBanner({ type, text })}
          />
        )}

        {aiReady === false && (
          <div className="alert-banner" role="status">
            <span>
              <strong>Digital PDF Extraction Active:</strong> Upload text-based PDF invoices, receipts,
              bank statements, or packing slips to extract straight to 2-tab Excel. (Photo OCR coming
              soon.)
            </span>
          </div>
        )}

        <section className="workspace-card" aria-label="Document batch uploader">
          <div className="preset-bar">
            <div className="preset-tabs" role="tablist">
              {PRESET_LIST.map((p) => (
                <button
                  key={p.key}
                  type="button"
                  role="tab"
                  aria-selected={preset === p.key}
                  className={`preset-tab ${preset === p.key ? 'active' : ''}`}
                  onClick={() => navigatePreset(p.key)}
                >
                  {p.label}
                </button>
              ))}
            </div>

            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={extracting}
              onClick={handleRunSample}
            >
              {extracting ? <Loader2 size={14} className="spin" /> : <FileText size={14} />}
              <span>{activePresetDef.sampleLabel} (0 credits)</span>
            </button>
          </div>

          <div className="workspace-body">
            {preset === 'custom' && (
              <div className="custom-schema-panel">
                <div className="schema-header">
                  <strong>Custom Output Columns</strong>
                  {customSchemas.length > 0 && (
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {customSchemas.map((s) => (
                        <span key={s.id} className="col-chip">
                          <button
                            type="button"
                            onClick={() => setCustomCols(s.columns)}
                            style={{ color: 'var(--accent-emerald)', fontWeight: 600 }}
                          >
                            {s.name}
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeleteSchema(s.id)}
                            aria-label={`Delete ${s.name}`}
                          >
                            <X size={12} />
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                <div className="schema-chips">
                  {customCols.map((col) => (
                    <span key={col} className="col-chip">
                      {col}
                      <button
                        type="button"
                        onClick={() => setCustomCols((prev) => prev.filter((c) => c !== col))}
                        aria-label={`Remove column ${col}`}
                      >
                        <X size={12} />
                      </button>
                    </span>
                  ))}
                </div>

                <div className="schema-controls">
                  <input
                    type="text"
                    className="text-input"
                    maxLength={60}
                    placeholder="Add column (e.g. PO_Number)"
                    value={newColName}
                    onChange={(e) => setNewColName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && newColName.trim()) {
                        const clean = newColName.trim().replace(/\s+/g, '_').slice(0, 60);
                        if (clean && !customCols.includes(clean)) {
                          setCustomCols((prev) => [...prev, clean].slice(0, 15));
                        }
                        setNewColName('');
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => {
                      const clean = newColName.trim().replace(/\s+/g, '_').slice(0, 60);
                      if (clean && !customCols.includes(clean)) {
                        setCustomCols((prev) => [...prev, clean].slice(0, 15));
                      }
                      setNewColName('');
                    }}
                  >
                    <Plus size={14} /> Add Column
                  </button>

                  <input
                    type="text"
                    className="text-input"
                    maxLength={80}
                    placeholder="Template name to save..."
                    value={schemaName}
                    onChange={(e) => setSchemaName(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn btn-dark btn-sm"
                    onClick={handleSaveCustomSchema}
                    disabled={!schemaName.trim() || customCols.length === 0}
                  >
                    <Save size={14} /> Save Template
                  </button>
                </div>
              </div>
            )}

            <div
              className={`dropzone ${dragging ? 'dragging' : ''}`}
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragging(false);
                if (e.dataTransfer.files?.length) {
                  addFilesToQueue(e.dataTransfer.files);
                }
              }}
              onClick={() => fileInputRef.current?.click()}
            >
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept=".pdf,image/jpeg,image/png,image/webp"
                style={{ display: 'none' }}
                onChange={(e) => {
                  if (e.target.files?.length) {
                    addFilesToQueue(e.target.files);
                  }
                  e.target.value = '';
                }}
              />
              <div className="dropzone-icon">
                <Upload size={22} />
              </div>
              <h2>Drop your PDF {activePresetDef.label.toLowerCase()} here</h2>
              <p>
                1–2 digital PDFs free (no sign-in) • Up to 25 files per batch with 25 free credits •
                Columns:{' '}
                <code>
                  {(preset === 'custom' ? customCols : activePresetDef.columns)
                    .filter((c) => c !== 'File_Name' && c !== 'Status_Flag')
                    .slice(0, 6)
                    .join(', ')}
                </code>
              </p>
              <div className="dropzone-actions" onClick={(e) => e.stopPropagation()}>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Upload size={16} />
                  Select PDF Files
                </button>
              </div>
            </div>

            {queuedFiles.length > 0 && (
              <div className="file-queue">
                <div className="file-queue-header">
                  <span>
                    {queuedFiles.length} file{queuedFiles.length > 1 ? 's' : ''} ready (estimated{' '}
                    {queuedFiles.length}+ credits based on PDF page count)
                  </span>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setQueuedFiles([])}
                  >
                    Clear queue
                  </button>
                </div>

                <div className="file-list">
                  {queuedFiles.map((file, idx) => (
                    <span key={`${file.name}-${idx}`} className="file-item">
                      <FileText size={14} />
                      <span>{file.name}</span>
                      <button
                        type="button"
                        onClick={() =>
                          setQueuedFiles((prev) => prev.filter((_, i) => i !== idx))
                        }
                        aria-label={`Remove ${file.name}`}
                      >
                        <X size={13} />
                      </button>
                    </span>
                  ))}
                </div>

                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={extracting}
                  onClick={handleExtractFiles}
                >
                  {extracting ? (
                    <>
                      <Loader2 size={16} className="spin" />
                      Extracting batch...
                    </>
                  ) : (
                    <>
                      <Sparkles size={16} />
                      Extract {queuedFiles.length} File{queuedFiles.length > 1 ? 's' : ''} to Excel
                    </>
                  )}
                </button>
              </div>
            )}
          </div>
        </section>

        {activeBatch && (
          <section className="audit-section" aria-label="Extracted audit grid">
            <div className="audit-header">
              <div className="audit-title-group">
                <h2>{activeBatch.title}</h2>
                <div className="audit-meta">
                  Preset: {PRESETS[activeBatch.preset]?.label || activeBatch.preset} •{' '}
                  {activeBatch.mode === 'sample' ? 'Sample Preview' : `${activeBatch.pageCount} credits used`}{' '}
                  • Click any cell to edit before exporting
                </div>
              </div>

              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {dirty && (
                  <button
                    type="button"
                    className="btn btn-dark btn-sm"
                    disabled={savingEdits}
                    onClick={handleSaveEdits}
                  >
                    {savingEdits ? <Loader2 size={14} className="spin" /> : <Save size={14} />}
                    Save Edits
                  </button>
                )}
              </div>
            </div>

            <div className="kpi-strip">
              <div className="kpi-cell">
                <div className="kpi-label">Documents</div>
                <div className="kpi-value">{summaryRows.length}</div>
              </div>
              <div className="kpi-cell">
                <div className="kpi-label">Line Items</div>
                <div className="kpi-value">{lineItemRows.length}</div>
              </div>
              <div className="kpi-cell">
                <div className="kpi-label">
                  {activeBatch.preset === 'packing_slips' ? 'Total Qty' : `Total (${activeBatch.currency || 'USD'})`}
                </div>
                <div className="kpi-value">
                  {activeBatch.preset === 'packing_slips'
                    ? liveMetrics.total
                    : liveMetrics.total.toLocaleString('en-US', {
                        minimumFractionDigits: 2,
                        maximumFractionDigits: 2
                      })}
                </div>
              </div>
              <div className="kpi-cell">
                <div className="kpi-label">Audit Flags</div>
                <div className={`kpi-value ${liveMetrics.warnings > 0 ? 'warn' : ''}`}>
                  {liveMetrics.warnings}
                </div>
              </div>
            </div>

            <div className="sheet-toolbar">
              <div className="sheet-tabs">
                <button
                  type="button"
                  className={`preset-tab ${activeSheet === 'summary' ? 'active' : ''}`}
                  onClick={() => setActiveSheet('summary')}
                >
                  Summary ({summaryRows.length})
                </button>
                <button
                  type="button"
                  className={`preset-tab ${activeSheet === 'lines' ? 'active' : ''}`}
                  onClick={() => setActiveSheet('lines')}
                >
                  Line_Items ({lineItemRows.length})
                </button>
              </div>

              <div className="export-controls">
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={includeLineItems}
                    onChange={(e) => setIncludeLineItems(e.target.checked)}
                  />
                  Include Line_Items tab {!user ? '(Sign in free)' : ''}
                </label>

                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={async () => {
                    if (activeSheet === 'summary') {
                      exportRowsToCsv(summaryRows, activeColumns, `${activeBatch.title}-summary`);
                    } else {
                      if (!auth.currentUser) {
                        const signed = await requireSignedInUser();
                        if (!signed) return;
                      }
                      exportRowsToCsv(
                        lineItemRows as unknown as Record<string, unknown>[],
                        [
                          'File_Name',
                          'Document_Ref',
                          'Line_No',
                          'Description',
                          'Quantity',
                          'Unit_Price',
                          'Line_Total'
                        ],
                        `${activeBatch.title}-line-items`
                      );
                    }
                  }}
                >
                  <Download size={14} />
                  Export CSV
                </button>

                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={async () => {
                    if (!auth.currentUser) {
                      const signed = await requireSignedInUser();
                      if (!signed) return;
                    }
                    exportQuickBooksCsv(activeBatch.title, summaryRows, lineItemRows);
                  }}
                >
                  <Download size={14} />
                  QuickBooks CSV
                </button>

                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={async () => {
                    if (!auth.currentUser) {
                      const signed = await requireSignedInUser();
                      if (!signed) return;
                    }
                    exportXeroCsv(activeBatch.title, summaryRows, lineItemRows);
                  }}
                >
                  <Download size={14} />
                  Xero CSV
                </button>

                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={async () => {
                    if (includeLineItems && !auth.currentUser) {
                      const signed = await requireSignedInUser();
                      if (!signed) return;
                    }
                    exportBatchToExcel(
                      activeBatch.title,
                      activeColumns,
                      summaryRows,
                      lineItemRows,
                      includeLineItems
                    );
                  }}
                >
                  <FileSpreadsheet size={14} />
                  {includeLineItems ? 'Download Excel (.xlsx)' : 'Summary Excel (.xlsx)'}
                </button>
              </div>
            </div>

            <div className="table-wrap">
              {activeSheet === 'summary' ? (
                <table className="audit-table">
                  <thead>
                    <tr>
                      {activeColumns.map((col) => (
                        <th key={col}>{col}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {summaryRows.map((row, rowIdx) => {
                      const hasWarn = row.Status_Flag && row.Status_Flag !== 'Verified';
                      return (
                        <tr key={rowIdx} className={hasWarn ? 'row-warning' : ''}>
                          {activeColumns.map((col) => {
                            if (col === 'Status_Flag') {
                              return (
                                <td key={col}>
                                  <span className={`status-badge ${hasWarn ? 'warn' : 'ok'}`}>
                                    {hasWarn ? (
                                      <AlertTriangle size={13} />
                                    ) : (
                                      <CheckCircle2 size={13} />
                                    )}
                                    {row[col] || 'Verified'}
                                  </span>
                                </td>
                              );
                            }
                            const isWide =
                              col === 'File_Name' ||
                              col === 'Vendor' ||
                              col === 'Merchant' ||
                              col === 'Bank_Name' ||
                              col === 'Sender' ||
                              col === 'Receiver' ||
                              col === 'Statement_Period' ||
                              col === 'Provider';
                            return (
                              <td key={col}>
                                <input
                                  type="text"
                                  className={`cell-input ${NUMERIC_COLUMNS.has(col) ? 'mono' : ''} ${isWide ? 'wide' : ''}`}
                                  value={row[col] ?? ''}
                                  onChange={(e) =>
                                    handleSummaryCellChange(rowIdx, col, e.target.value)
                                  }
                                  aria-label={`Row ${rowIdx + 1} ${col}`}
                                />
                              </td>
                            );
                          })}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              ) : (
                <table className="audit-table">
                  <thead>
                    <tr>
                      <th>File_Name</th>
                      <th>Document_Ref</th>
                      <th>Line_No</th>
                      <th>Description</th>
                      <th>Quantity</th>
                      <th>Unit_Price</th>
                      <th>Line_Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {lineItemRows.length === 0 ? (
                      <tr>
                        <td colSpan={7} style={{ padding: 20, color: 'var(--ink-muted)' }}>
                          No line items extracted for this batch.
                        </td>
                      </tr>
                    ) : (
                      lineItemRows.map((item, rowIdx) => (
                        <tr key={rowIdx}>
                          <td>{item.File_Name}</td>
                          <td style={{ fontFamily: 'var(--font-mono)', fontSize: '0.8rem' }}>
                            {item.Document_Ref}
                          </td>
                          <td style={{ fontFamily: 'var(--font-mono)' }}>{item.Line_No}</td>
                          <td>
                            <input
                              type="text"
                              className="cell-input desc"
                              value={item.Description}
                              onChange={(e) =>
                                handleLineCellChange(rowIdx, 'Description', e.target.value)
                              }
                            />
                          </td>
                          <td>
                            <input
                              type="text"
                              className="cell-input mono"
                              value={item.Quantity}
                              onChange={(e) =>
                                handleLineCellChange(rowIdx, 'Quantity', e.target.value)
                              }
                            />
                          </td>
                          <td>
                            <input
                              type="text"
                              className="cell-input mono"
                              value={item.Unit_Price}
                              onChange={(e) =>
                                handleLineCellChange(rowIdx, 'Unit_Price', e.target.value)
                              }
                            />
                          </td>
                          <td>
                            <input
                              type="text"
                              className="cell-input mono"
                              value={item.Line_Total}
                              onChange={(e) =>
                                handleLineCellChange(rowIdx, 'Line_Total', e.target.value)
                              }
                            />
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              )}
            </div>
          </section>
        )}

        {user && (
          <section ref={historyRef} className="section-block" aria-label="Extraction history and credits">
            <div className="section-header">
              <h2>Your Workspace History</h2>
              <p>Structured tables only — zero original PDFs stored. Delete any batch anytime.</p>
            </div>

            <div className="history-grid">
              <div className="panel-box">
                <h3>Recent Extraction Batches ({history.length})</h3>
                {history.length === 0 ? (
                  <p style={{ fontSize: '0.86rem', color: 'var(--ink-muted)' }}>
                    No batches yet. Upload PDFs/photos above or click "{activePresetDef.sampleLabel}".
                  </p>
                ) : (
                  history.slice(0, 12).map((item) => (
                    <div key={item.id} className="history-item">
                      <div
                        className="history-item-main"
                        onClick={() => loadBatchIntoGrid(item)}
                      >
                        <div className="history-item-title">{item.title}</div>
                        <div className="history-item-sub">
                          {PRESETS[item.preset]?.label || item.preset} • {item.fileCount} files •{' '}
                          {item.warningCount > 0
                            ? `${item.warningCount} flag(s)`
                            : 'All verified'}{' '}
                          • {new Date(item.createdAt).toLocaleDateString()}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => loadBatchIntoGrid(item)}
                      >
                        Open
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => handleDeleteBatch(item.id)}
                        aria-label={`Delete ${item.title}`}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  ))
                )}
              </div>

              <div className="panel-box">
                <h3>Credit Ledger</h3>
                {ledger.length === 0 ? (
                  <p style={{ fontSize: '0.86rem', color: 'var(--ink-muted)' }}>
                    Credits activity will appear here.
                  </p>
                ) : (
                  ledger.slice(0, 10).map((tx) => (
                    <div key={tx.id} className="ledger-item">
                      <div>
                        <div>{tx.description}</div>
                        <div style={{ fontSize: '0.74rem', color: 'var(--ink-muted)' }}>
                          {new Date(tx.createdAt).toLocaleDateString()}
                        </div>
                      </div>
                      <span className={tx.delta >= 0 ? 'delta-pos' : 'delta-neg'}>
                        {tx.delta >= 0 ? `+${tx.delta}` : tx.delta}
                      </span>
                    </div>
                  ))
                )}
              </div>
            </div>
          </section>
        )}

        {profile?.plan !== 'pro' && profile?.plan !== 'business' && (
          <aside className="sponsor-slot" aria-label="Sponsored placement">
            <div>
              <span className="sponsor-label">Sponsored</span>
              <div className="sponsor-copy">
                Basic 1–2 PDF conversions stay 100% free thanks to ethical sponsors &amp; ads. Need
                an ad-free workspace for monthly bookkeeping?
              </div>
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => pricingRef.current?.scrollIntoView({ behavior: 'smooth' })}
            >
              Go Ad-Free with Pro
            </button>
          </aside>
        )}

        <section ref={pricingRef} className="section-block" aria-label="Pricing">
          <div className="section-header">
            <h2>Free to Start. Pay Only for Volume.</h2>
            <p>
              Convert 1–2 PDFs free with zero sign-in, get 25 free batch credits on Google Sign-In,
              or upgrade for high-volume &amp; ad-free exports.
            </p>
          </div>

          <div className="pricing-grid">
            <div className="price-card">
              <div>
                <div className="price-name">Free</div>
                <div className="price-amount">
                  $0 <span>forever</span>
                </div>
                <p className="price-desc">Instant 1–2 PDF Summary exports + generous welcome credits.</p>
                <ul className="price-list">
                  <li>Unlimited free 1–2 PDF Summary Excel/CSV</li>
                  <li>25 free batch credits on Google Sign-In</li>
                  <li>QuickBooks &amp; Xero CSV + 2-tab Line Items</li>
                  <li>Zero file retention (ad-supported)</li>
                </ul>
              </div>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => requireSignedInUser()}
              >
                {user ? '25 Welcome Credits Unlocked' : 'Claim 25 Free Credits'}
              </button>
            </div>

            <div className="price-card">
              <div>
                <div className="price-name">Starter Pack</div>
                <div className="price-amount">
                  $9 <span>one-time</span>
                </div>
                <p className="price-desc">Ideal for tax prep, quarterly audits, or occasional batches.</p>
                <ul className="price-list">
                  <li>30 document credits (never expire)</li>
                  <li>Up to 25 files per batch</li>
                  <li>QuickBooks &amp; Xero accounting CSVs</li>
                  <li>No recurring subscription</li>
                </ul>
              </div>
              <button
                type="button"
                className="btn btn-dark"
                disabled={checkoutBusy !== null}
                onClick={() => handleCheckout('starter')}
              >
                {checkoutBusy === 'starter' ? 'Opening checkout...' : 'Buy 30 Credits'}
              </button>
            </div>

            <div className="price-card featured">
              <div>
                <div className="price-name">Pro Monthly</div>
                <div className="price-amount">
                  $19 <span>/ month</span>
                </div>
                <p className="price-desc">Built for freelancers, small businesses, and bookkeepers.</p>
                <ul className="price-list">
                  <li>100 document credits every month</li>
                  <li>100% ad-free workspace</li>
                  <li>Saved custom column templates &amp; history</li>
                  <li>2-tab Excel + QuickBooks &amp; Xero CSV</li>
                </ul>
              </div>
              <button
                type="button"
                className="btn btn-primary"
                disabled={checkoutBusy !== null}
                onClick={() => handleCheckout('pro')}
              >
                {checkoutBusy === 'pro' ? 'Opening checkout...' : 'Upgrade to Pro'}
              </button>
            </div>

            <div className="price-card">
              <div>
                <div className="price-name">Business</div>
                <div className="price-amount">
                  $39 <span>/ month</span>
                </div>
                <p className="price-desc">For accounting practices and operations teams handling volume.</p>
                <ul className="price-list">
                  <li>350 document credits every month</li>
                  <li>100% ad-free workspace</li>
                  <li>Unlimited saved custom templates</li>
                  <li>Zero file retention guarantee</li>
                </ul>
              </div>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={checkoutBusy !== null}
                onClick={() => handleCheckout('business')}
              >
                {checkoutBusy === 'business' ? 'Opening checkout...' : 'Choose Business'}
              </button>
            </div>
          </div>
        </section>

        <section className="section-block" aria-label="Frequently asked questions">
          <div className="section-header">
            <h2>{activeSeoRoute.navLabel === 'Home' ? 'Document Extraction FAQ' : `${activeSeoRoute.navLabel} FAQ`}</h2>
          </div>
          <div className="faq-list">
            {activeSeoRoute.faqs.map((faq, idx) => (
              <article key={idx} className="faq-card">
                <h3>{faq.q}</h3>
                <p>{faq.a}</p>
              </article>
            ))}
          </div>
        </section>
      </main>

      <footer className="footer">
        <div className="footer-inner">
          <div className="footer-directory">
            <div className="footer-col">
              <h3>Accounting &amp; Invoices</h3>
              <ul>
                {SEO_ROUTES.filter((r) => r.category === 'accounting').map((r) => (
                  <li key={r.path}>
                    <a
                      href={r.path}
                      className={currentPath === r.path ? 'active' : ''}
                      onClick={(e) => {
                        e.preventDefault();
                        navigatePath(r.path);
                        window.scrollTo({ top: 0, behavior: 'smooth' });
                      }}
                    >
                      {r.navLabel}
                    </a>
                  </li>
                ))}
              </ul>
            </div>

            <div className="footer-col">
              <h3>Receipts &amp; Banking</h3>
              <ul>
                {SEO_ROUTES.filter((r) => r.category === 'expenses').map((r) => (
                  <li key={r.path}>
                    <a
                      href={r.path}
                      className={currentPath === r.path ? 'active' : ''}
                      onClick={(e) => {
                        e.preventDefault();
                        navigatePath(r.path);
                        window.scrollTo({ top: 0, behavior: 'smooth' });
                      }}
                    >
                      {r.navLabel}
                    </a>
                  </li>
                ))}
              </ul>
            </div>

            <div className="footer-col">
              <h3>Logistics &amp; Trade</h3>
              <ul>
                {SEO_ROUTES.filter((r) => r.category === 'logistics').map((r) => (
                  <li key={r.path}>
                    <a
                      href={r.path}
                      className={currentPath === r.path ? 'active' : ''}
                      onClick={(e) => {
                        e.preventDefault();
                        navigatePath(r.path);
                        window.scrollTo({ top: 0, behavior: 'smooth' });
                      }}
                    >
                      {r.navLabel}
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          </div>

          <div className="footer-bottom">
            <span>© {new Date().getFullYear()} DocGrid. Zero file retention document extraction.</span>
            <div className="footer-legal-links">
              <a href="/privacy">Privacy Policy</a>
              <a href="/terms">Terms of Service</a>
              <a href="/sitemap.xml" target="_blank" rel="noopener noreferrer">
                XML Sitemap
              </a>
            </div>
          </div>
        </div>
      </footer>
    </div>
  );
}
export default App;
