import { useState, useEffect, useMemo, useRef } from 'react'
import { supabase } from '../../supabaseClient'
import {
  parseISODate,
  nextMainRefSeq,
  nextMainRefSeqBatch,
  nextSubRefSeq,
  decideSubRefSeries,
  isSubRefManual,
  formatMainRef,
  formatSubRef,
  buildMainRef,
  uuid,
} from '../../lib/refUtils'
import { MonthMultiSelect } from '../MonthMultiSelect/MonthMultiSelect'
import { canonicalizeClientName } from '../../lib/clientNameUtils'
import {
  PAYMENT_ON_BEHALF_PAIRS,
  PAYMENT_ON_BEHALF_FROM_SUBCATS,
  maybeCreatePaymentOnBehalfLeg as maybeCreatePaymentOnBehalfLegShared,
} from '../../lib/paymentOnBehalf'
import { useLock } from '../../lib/LockContext'
import {
  PAYMENT_TRIGGER_CATEGORY_NAMES,
  parseInvoiceNumbers,
  findInvoicesByNumbers,
  markInvoicesPaid,
  buildInvoiceMatchError,
} from '../../lib/invoicePaymentMatcher'
import './BankParser.css'

// ---------------------------------------------------------------------
// Helpers for the additional_sub_refs TEXT column (multi-payee payroll)
// ---------------------------------------------------------------------
// Stored format: comma-separated "<series><month>/<seq>" tokens.
//   e.g. "S3/5,S3/6"   or   "S12/1,S1/1"
// In the form we keep them as [{ month: '3', seq: '5' }, ...] objects.
// Series is implicit (currently always 'S' — see V17 migration notes).

// Parse the TEXT column → array of { month, seq } strings for the form.
// Robust to whitespace and malformed tokens — anything that doesn't
// match SNN/NN is silently dropped rather than blowing up the modal.
function parseAdditionalSubRefs(raw) {
  if (!raw || typeof raw !== 'string') return []
  return raw.split(',')
    .map(t => t.trim())
    .filter(Boolean)
    .map(t => {
      // Token shape: optional series letter + month + '/' + seq
      const m = t.match(/^([A-Z])(\d{1,2})\/(\d+)$/)
      if (!m) return null
      return { month: m[2], seq: m[3] }
    })
    .filter(Boolean)
}

// Serialize the form's [{ month, seq }, ...] back to the TEXT column.
// Returns null for an empty list so the DB column stays NULL rather than
// being an empty string (cleaner for filters and reports).
function serializeAdditionalSubRefs(arr, series = 'S') {
  if (!Array.isArray(arr) || arr.length === 0) return null
  const tokens = arr
    .map(({ month, seq }) => `${series}${parseInt(month, 10)}/${parseInt(seq, 10)}`)
    .filter(t => /^[A-Z]\d{1,2}\/\d+$/.test(t))
  return tokens.length === 0 ? null : tokens.join(',')
}


/**
 * FinalizeTransaction modal — categorizes a pending bank transaction and creates
 * the corresponding expenses row (Path 1 workflow).
 *
 * On submit it:
 *   1. Computes main_ref (next seq for company + payment-date year/month)
 *   2. Decides sub_ref series (R if reimbursable, else category-derived T/S)
 *   3. Auto-assigns sub_ref_seq for T and R; user provides month + seq for S
 *   4. INSERT into expenses
 *   5. UPDATE bank_transactions.status='matched', matched_expense_id = new id
 */
// Categories whose "subcategory" is really the client project name.
// For these the dropdown is driven by the company's own client list
// (clients table, per company) instead of the global subcategory table,
// and there is NO "Other" option: every payment must carry a real
// project name so it matches the project everywhere else in the app.
const PROJECT_CATEGORIES = ['Client Payment', 'Client Reimbursement']
const ADD_PROJECT_VALUE = '__add_new_project__'

// A usable project name — not blank and not the legacy "Other" placeholder.
function isRealProject(name) {
  const n = (name || '').trim()
  return !!n && n.toLowerCase() !== 'other'
}

// Dropdown of the company's projects + "+ Add new project…".
// onAdd(rawName) must resolve to the canonical saved name (or null on failure).
function ProjectPicker({ value, onChange, activeNames, inactiveNames, onAdd, placeholder, style }) {
  const [adding, setAdding] = useState(false)
  const [draft, setDraft]   = useState('')
  const [busy, setBusy]     = useState(false)
  const current = isRealProject(value) ? value.trim() : ''
  const known = [...activeNames, ...inactiveNames]
  const isLegacy = current && !known.some(n => n.toLowerCase() === current.toLowerCase())

  const confirmAdd = async () => {
    const name = draft.trim()
    if (!name || busy) return
    setBusy(true)
    try {
      const saved = await onAdd(name)
      if (saved) {
        onChange(saved)
        setAdding(false)
        setDraft('')
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <select
        value={current}
        onChange={(e) => {
          if (e.target.value === ADD_PROJECT_VALUE) { setAdding(true); return }
          setAdding(false)
          onChange(e.target.value)
        }}
        className="form-input"
        style={style}
      >
        <option value="">{placeholder || '— Select project —'}</option>
        {activeNames.map(n => <option key={n} value={n}>{n}</option>)}
        {inactiveNames.length > 0 && (
          <optgroup label="Inactive projects">
            {inactiveNames.map(n => <option key={n} value={n}>{n}</option>)}
          </optgroup>
        )}
        {isLegacy && <option value={current}>{current} (not in project list)</option>}
        <option value={ADD_PROJECT_VALUE}>+ Add new project…</option>
      </select>
      {adding && (
        <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
          <input
            type="text"
            placeholder="New project name (e.g. Thermal Park Residence)"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); confirmAdd() } }}
            className="form-input"
            style={{ flex: 1 }}
            autoFocus
          />
          <button type="button" className="button" onClick={confirmAdd} disabled={busy || !draft.trim()}>
            {busy ? 'Adding…' : 'Add'}
          </button>
          <button type="button" className="button" onClick={() => { setAdding(false); setDraft('') }} disabled={busy}>
            Cancel
          </button>
        </div>
      )}
    </>
  )
}

export function FinalizeTransaction({ transaction, companyId, companyName, existingExpense, suggestion = null, onClose, onSave }) {
  // Period-lock awareness — used in handleSave to refuse finalizing into
  // a closed period. We use the raw hook (not isCurrentLocked) because
  // the modal can be opened on a bank tx whose date is in a DIFFERENT
  // period than the top bar (e.g. an off-month carryover).
  const lockHook = useLock()
  const isEditMode = !!existingExpense
  const [categories, setCategories]   = useState([])
  const [subcategories, setSubcats]   = useState([])
  const [loading, setLoading]         = useState(false)
  // Synchronous re-entry guard for handleSave / handleSplitSave. React
  // state updates have a brief delay before the button visually disables,
  // so a fast double-click could fire two saves before disabled={loading}
  // takes effect — that's how the triple-save duplicates happened (one bank
  // tx, 3 expense rows, 3 different ref numbers). useRef updates
  // synchronously and is checked at the top of each save handler to
  // reject re-entry before any DB work starts.
  const isSavingRef = useRef(false)
  const [loadError, setLoadError]     = useState(null)
  const [saveError, setSaveError]     = useState(null)

  // V19 clients table — per-company project list (active + inactive).
  // Inactive projects stay pickable because a late payment can still
  // arrive after a contract ends.
  const loadDbClients = async () => {
    if (!companyId) return
    const { data, error } = await supabase
      .from('clients')
      .select('trade_name, active')
      .eq('company_id', companyId)
      .order('trade_name')
    if (error) {
      console.warn('Could not load clients:', error)
      return
    }
    setDbClients((data || [])
      .filter(r => r.trade_name?.trim())
      .map(r => ({ trade_name: r.trade_name.trim(), active: r.active !== false })))
  }

  // "+ Add new project…" — reuse an existing project of THIS company if
  // the name matches (case-insensitive), otherwise create the client
  // record for this company. Returns the canonical name, or null.
  const addProject = async (rawName) => {
    const name = (rawName || '').trim()
    if (!isRealProject(name)) {
      setSaveError('Please type a real project name ("Other" is not allowed).')
      return null
    }
    try {
      const { data: existing, error: findErr } = await supabase
        .from('clients')
        .select('trade_name')
        .eq('company_id', companyId)
        .ilike('trade_name', name)
      if (findErr) throw findErr
      if (existing && existing.length > 0) {
        await loadDbClients()
        return existing[0].trade_name
      }
      const { data: created, error: insErr } = await supabase
        .from('clients')
        .insert([{
          company_id: companyId,
          legal_name: name,
          trade_name: name,
          active:     true,
          notes:      `Added from the bank statement parser on ${new Date().toISOString().slice(0, 10)}. Fill in legal name, fees and email details in Client Invoicing.`,
        }])
        .select('trade_name')
        .single()
      if (insErr) {
        if (insErr.code === '23505') {
          const { data: re } = await supabase
            .from('clients').select('trade_name')
            .eq('company_id', companyId).ilike('trade_name', name)
            .maybeSingle()
          await loadDbClients()
          return re?.trade_name || name
        }
        throw insErr
      }
      await loadDbClients()
      setSaveError(null)
      return created.trade_name
    } catch (err) {
      console.error('Add project failed:', err)
      setSaveError('Could not add the project: ' + (err.message || err))
      return null
    }
  }

  // Direction is derived from the bank transaction type
  const direction = transaction.transaction_type === 'credit' ? 'in' : 'out'

  // Project (client) list for the CURRENT company — pulled from the
  // clients table (V19), which is per company, so Rabona and Espargos
  // each see only their own projects. Drives every project picker in
  // this modal (Client Payment / Client Reimbursement subcategory,
  // incoming split, reimbursable expense). There is no "Other": a new
  // project is added through "+ Add new project…", which creates the
  // client record for this company.
  const [dbClients, setDbClients] = useState([])   // [{ trade_name, active }]
  const activeProjects = useMemo(
    () => dbClients.filter(c => c.active).map(c => c.trade_name),
    [dbClients]
  )
  const inactiveProjects = useMemo(
    () => dbClients.filter(c => !c.active).map(c => c.trade_name),
    [dbClients]
  )
  // Incoming fee + expenses split suggested by invoice pairing
  // (lib/invoiceMatchSuggest.js): shared client of the split.
  const suggestedSplit = !isEditMode && suggestion?.split ? suggestion.split : null
  const initialClient = isEditMode
    ? (isRealProject(existingExpense.client_name) ? existingExpense.client_name : '')
    : (suggestedSplit?.client_name || '')
  const initialCustomClient = ''

  const [form, setForm] = useState({
    // New rows start from the category auto-suggest (lib/categorySuggest.js)
    // when there is one; the user checks it and saves, or changes it.
    category_id:       isEditMode ? (existingExpense.category_id || '') : (suggestion?.category_id || ''),
    subcategory_id:    isEditMode ? (existingExpense.subcategory_id || '') : (suggestion?.subcategory_id || ''),
    subcategory_name:  isEditMode ? (existingExpense.subcategory_name || '') : (suggestion?.subcategory_name || ''),
    vendor:            isEditMode ? (existingExpense.vendor || '') : (transaction.description || ''),
    description:       isEditMode ? (existingExpense.description || '') : '',
    is_reimbursable:   isEditMode ? !!existingExpense.is_reimbursable : false,
    client_name:       initialClient,
    custom_client_name: initialCustomClient,
    shareholder_code:  isEditMode ? (existingExpense.shareholder_code || '') : '',
    manual_sub_ref_month: isEditMode && existingExpense.sub_ref_series === 'S' ? String(existingExpense.sub_ref_month || '') : '',
    manual_sub_ref_seq:   isEditMode && existingExpense.sub_ref_series === 'S' ? String(existingExpense.sub_ref_seq || '') : '',
    // Additional payroll sub-refs for multi-payee transfers (series S only).
    // Stored as an array of { month, seq } pairs in the form. On save these
    // are serialized to the comma-separated tokens in expenses.additional_sub_refs
    // (e.g. "S3/5,S3/6" or "S12/1,S1/1"). The PRIMARY sub-ref still lives in
    // manual_sub_ref_month/seq; this holds the extras.
    additional_sub_refs: isEditMode && existingExpense.sub_ref_series === 'S' && existingExpense.additional_sub_refs
      ? parseAdditionalSubRefs(existingExpense.additional_sub_refs)
      : [],
    // Invoice number(s) for incoming Client Payment / Reimbursement. Free-text,
    // supports multiple values (comma-separated) when one transfer settles
    // multiple invoices of the same category.
    invoice_number:    isEditMode ? (existingExpense.invoice_number || '')
                         : (!suggestedSplit && suggestion?.invoice_number) || '',
    // Optional override of the bank settlement date for travel-period
    // matching. Card swiped Mar 11, bank posts Mar 13 → set invoice_date
    // = 2026-03-11 so the expense matches the Mar 10-12 Athens trip.
    // Blank = use the bank transaction date.
    invoice_date:      isEditMode ? (existingExpense.invoice_date || '') : '',
    // Optional list of future trip months this payment is for. Stored as
    // a comma-separated string of "YYYY-MM" tokens — display-only badge
    // in the Travel Log, never a routing key. Only relevant when the
    // category is Travel Expenses.
    expected_travel_month: isEditMode ? (existingExpense.expected_travel_month || '') : '',
  })

  // -------------------------------------------------------------
  // Split mode
  //   OUTGOING: 4 portion slots (Company / YK / BK / Client) — full reimbursable split
  //   INCOMING: 2 portion slots (Client Payment / Client Reimbursement) — separate
  //             revenue from reimbursement (they roll up differently in reporting).
  //             A single client per transfer; each portion records its own invoice #(s).
  // -------------------------------------------------------------
  // When opening Re-categorize on an existing SPLIT PORTION, default to split
  // mode so the user can immediately edit the whole group. Otherwise default
  // to single mode (toggle off).
  const isExistingSplit = isEditMode && !!existingExpense?.is_split && !!existingExpense?.split_group_id
  const [isSplit, setIsSplit] = useState(isExistingSplit || !!suggestedSplit)
  // All siblings of the existing split group (loaded once, used to pre-fill
  // every portion slot so the user can edit the whole group as one unit).
  const [groupSiblings, setGroupSiblings] = useState([])
  const OUTGOING_PORTION_TYPES = [
    { key: 'company', label: 'Company portion',                accent: '#185FA5' },
    { key: 'yk',      label: 'YK shareholder portion',         accent: '#3C3489' },
    { key: 'bk',      label: 'BK shareholder portion',         accent: '#3C3489' },
    { key: 'client',  label: 'Client portion (reimbursable)',  accent: '#993556' },
  ]
  const INCOMING_PORTION_TYPES = [
    // categoryName tells the save logic which category id to look up at save time.
    { key: 'payment',       label: 'Client Payment portion',       accent: '#15803d', categoryName: 'Client Payment' },
    { key: 'reimbursement', label: 'Client Reimbursement portion', accent: '#1d4ed8', categoryName: 'Client Reimbursement' },
  ]
  // INCOMING "refund" split — a supplier refund where the ORIGINAL payment
  // was split between the company and a shareholder (e.g. a flight paid by
  // the company, part company travel / part shareholder personal). The
  // company's share of the credit is booked as a Supplier Refund; the
  // shareholder's share stays in the company and is booked as Shareholder
  // Funding (YK / BK) — i.e. an investment from that shareholder. Uses the
  // existing categories, so no schema change.
  const REFUND_PORTION_TYPES = [
    { key: 'company_refund', label: 'Company refund portion',        accent: '#15803d', categoryName: 'Supplier Refunds' },
    { key: 'yk_funding',     label: 'YK shareholder investment',     accent: '#3C3489', categoryName: 'Shareholder Funding', shareholderCode: 'YK' },
    { key: 'bk_funding',     label: 'BK shareholder investment',     accent: '#3C3489', categoryName: 'Shareholder Funding', shareholderCode: 'BK' },
  ]
  // Which incoming split the user is building: 'client' (Client Payment +
  // Client Reimbursement) or 'refund' (Supplier Refund + Shareholder Funding).
  // For an existing split group this is derived from the siblings' categories.
  const [incomingSplitKind, setIncomingSplitKind] = useState('client')
  const PORTION_TYPES = direction === 'in'
    ? (incomingSplitKind === 'refund' ? REFUND_PORTION_TYPES : INCOMING_PORTION_TYPES)
    : OUTGOING_PORTION_TYPES
  const isRefundSplit = direction === 'in' && incomingSplitKind === 'refund'

  // Slot state covers every portion key of every split kind, so switching
  // the incoming kind never hits a missing slot.
  const initialPortions = [...OUTGOING_PORTION_TYPES, ...INCOMING_PORTION_TYPES, ...REFUND_PORTION_TYPES].reduce((acc, t) => ({
    ...acc,
    [t.key]: {
      amount: '',
      category_id: '',         // outgoing portions: user-picked; incoming: auto-resolved from t.categoryName
      subcategory_id: '',
      subcategory_name: '',
      client_name: '',
      custom_client_name: '',
      invoice_number: '',      // for incoming portions only
      // Optional shareholder tag for the Company portion when it's a Travel
      // Expense. Lets a company-paid trip show up in the right person's
      // Travel Log section. Ignored for YK/BK/Client slots (their shareholder
      // is already implicit from the slot itself).
      shareholder_code: '',
    }
  }), {})
  if (suggestedSplit) {
    initialPortions.payment = { ...initialPortions.payment,
      amount: String(suggestedSplit.payment.amount), invoice_number: suggestedSplit.payment.invoice_number }
    initialPortions.reimbursement = { ...initialPortions.reimbursement,
      amount: String(suggestedSplit.reimbursement.amount), invoice_number: suggestedSplit.reimbursement.invoice_number }
  }
  const [portions, setPortions] = useState(initialPortions)
  const [allSubcats, setAllSubcats] = useState([])
  // One-shot guard so the edit-mode split pre-fill runs only the first time
  // the user enables the split toggle in this modal session — not every render.
  const [splitPrefilled, setSplitPrefilled] = useState(false)

  // On mount: if this is a split portion, load ALL siblings of the group so
  // the user can edit the whole group as one unit. Runs once.
  useEffect(() => {
    if (!isExistingSplit) return
    let cancelled = false
    ;(async () => {
      const { data, error } = await supabase
        .from('expenses')
        .select('*, expense_categories(name)')
        .eq('split_group_id', existingExpense.split_group_id)
        .order('split_portion_index', { ascending: true })
      if (!error && !cancelled && data) {
        setGroupSiblings(data)
      }
    })()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Pre-fill portion slots based on context:
  //   A) Editing an existing split group → fill EVERY slot from its sibling
  //      data so the user sees the current split exactly as it is.
  //   B) Editing a single (non-split) outgoing expense + ticking split toggle
  //      → seed only the Company slot with the original amount/category so
  //      the user can split it off into YK / BK / Client portions.
  // Both branches are guarded by splitPrefilled so they only run once per
  // modal session.
  useEffect(() => {
    if (!isEditMode) return
    if (splitPrefilled) return

    // Branch A — existing group, prefill all slots
    if (isExistingSplit && groupSiblings.length > 0) {
      // Slot mapping based on each sibling's metadata.
      // OUTGOING: route by shareholder_code (YK/BK) or is_reimbursable (client)
      //           or fall back to 'company'.
      // INCOMING: route by the sibling's category name → payment vs reimbursement.
      const newPortions = { ...initialPortions }
      const categoryById = new Map() // built lazily below from categories state
      const siblingIsRefundKind = direction === 'in' && groupSiblings.some(s =>
        ['Supplier Refunds', 'Shareholder Funding'].includes(s.expense_categories?.name)
      )
      if (direction === 'in') setIncomingSplitKind(siblingIsRefundKind ? 'refund' : 'client')

      for (const s of groupSiblings) {
        let slotKey
        if (siblingIsRefundKind) {
          // Refund split: route by category + shareholder tag.
          slotKey = s.expense_categories?.name === 'Shareholder Funding'
            ? (s.shareholder_code === 'BK' ? 'bk_funding' : 'yk_funding')
            : 'company_refund'
        } else if (direction === 'in') {
          // For incoming, we need the category name. We don't always have it
          // on the row directly, so we use subcategory_name as a hint or fall
          // back to the order: index 0 → payment, index 1 → reimbursement.
          // Safer: use split_portion_index (1-based) — payment=1, reimbursement=2.
          slotKey = (s.split_portion_index || 0) === 2 ? 'reimbursement' : 'payment'
        } else {
          // OUTGOING slot routing:
          //   1. Travel Expenses (sub_ref_series 'T') always goes to the
          //      Company slot — the shareholder_code (if any) becomes the
          //      optional "who traveled" tag on the Company portion form.
          //   2. Otherwise route by shareholder_code (Personal Expenses of
          //      Shareholders → YK or BK slot).
          //   3. Otherwise reimbursable → Client slot.
          //   4. Default → Company slot.
          slotKey =
            s.sub_ref_series === 'T' ? 'company' :
            s.shareholder_code === 'YK' ? 'yk' :
            s.shareholder_code === 'BK' ? 'bk' :
            s.is_reimbursable ? 'client' :
            'company'
        }

        newPortions[slotKey] = {
          amount:             String(Math.abs(Number(s.amount || 0)).toFixed(2)),
          category_id:        s.category_id || '',
          subcategory_id:     s.subcategory_id || '',
          subcategory_name:   s.subcategory_name || '',
          client_name:        isRealProject(s.client_name) ? s.client_name : '',
          custom_client_name: '',
          invoice_number:     s.invoice_number || '',
          // Preserve the shareholder_code on the Company portion so a Travel
          // Expense for a specific shareholder keeps its travel-log routing
          // on re-edit. Other slots already imply their shareholder.
          shareholder_code:   slotKey === 'company' ? (s.shareholder_code || '') : '',
        }
      }
      setPortions(newPortions)
      setSplitPrefilled(true)
      return
    }

    // Branch B — single existing expense, user just enabled split
    if (!isExistingSplit && isSplit && direction === 'out') {
      setPortions(prev => ({
        ...prev,
        company: {
          ...prev.company,
          amount:           String(Math.abs(Number(existingExpense.amount || 0)).toFixed(2)),
          category_id:      existingExpense.category_id || '',
          subcategory_id:   existingExpense.subcategory_id || '',
          subcategory_name: existingExpense.subcategory_name || '',
        },
      }))
      setSplitPrefilled(true)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSplit, groupSiblings])

  // Autocomplete: distinct (vendor, description) pairs from past expenses for this company
  const [vendorDescriptionPairs, setVendorDescriptionPairs] = useState([])

  // Duplicate detection (same logic as Add Expense — checks ±7 days, ±€0.50,
  // bank txs + expenses + split groups, with vendor similarity tagging)
  const [duplicates, setDuplicates] = useState([])
  const [duplicatesChecked, setDuplicatesChecked] = useState(false)
  const [duplicatesAcknowledged, setDuplicatesAcknowledged] = useState(false)

  const bankAmount = Math.abs(Number(transaction.amount || 0))
  const portionTotal = useMemo(() =>
    PORTION_TYPES.reduce((sum, t) => sum + (parseFloat(portions[t.key].amount) || 0), 0),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [portions, incomingSplitKind, direction]
  )
  const portionMatchesTotal = Math.abs(portionTotal - bankAmount) < 0.005

  const updatePortion = (key, patch) => {
    setPortions(prev => ({ ...prev, [key]: { ...prev[key], ...patch } }))
  }

  // Category auto-suggest state. Blue while the field still holds the
  // suggested value; normal colour as soon as the user changes it.
  const activeSuggestion = !isEditMode && suggestion ? suggestion : null
  const categoryIsSuggested = !!activeSuggestion && !isSplit &&
    form.category_id === activeSuggestion.category_id
  const subcategoryIsSuggested = categoryIsSuggested &&
    (form.subcategory_id || '') === (activeSuggestion.subcategory_id || '') &&
    (form.subcategory_name || '') === (activeSuggestion.subcategory_name || '')
  const SUGGESTED_STYLE = {
    color: '#1d4ed8', fontWeight: 600,
    borderColor: '#60a5fa', background: '#eff6ff',
  }

  // Open (unpaid) invoices this payer could be paying — pick list for
  // incoming payments (lib/invoiceMatchSuggest.js candidatesFor). Clicking
  // an invoice adds / removes its number; fee + expenses together switch the
  // window to the Client Payment / Client Reimbursement split.
  const invoiceCandidates = !isEditMode && direction === 'in' ? (suggestion?.invoiceCandidates || []) : []
  const dmy = (iso) => (iso ? iso.split('-').reverse().join('/') : '')
  const creditNoteText = (inv) => (inv.credit_notes || [])
    .map(c => `credit note ${c.number || ''} €${Number(c.amount).toFixed(2)}${c.issued ? ` (${dmy(c.issued)})` : ''}`)
    .join(', ')
  const OVERPAY_WARNING = (list) =>
    `⚠ ${list.map(i => `${i.number} (${i.client_name})`).join(', ')} ${list.length > 1 ? 'were' : 'was'} cancelled by ` +
    `${list.map(creditNoteText).join('; ')}. If this money is for ${list.length > 1 ? 'them' : 'it'}, it is an ` +
    `overpayment on the client's account: check the statement of account.`
  const selectedInvoiceNumbers = isSplit
    ? [...parseInvoiceNumbers(portions.payment?.invoice_number || ''), ...parseInvoiceNumbers(portions.reimbursement?.invoice_number || '')]
    : parseInvoiceNumbers(form.invoice_number || '')
  const selectedCandidates = invoiceCandidates.filter(c => selectedInvoiceNumbers.includes(c.number))
  const selectedCandidatesTotal = Math.round(selectedCandidates.reduce((t, c) => t + c.amount, 0) * 100) / 100
  const toggleInvoiceCandidate = (inv) => {
    const numbers = selectedInvoiceNumbers.includes(inv.number)
      ? selectedInvoiceNumbers.filter(n => n !== inv.number)
      : [...selectedInvoiceNumbers, inv.number]
    const chosen = invoiceCandidates.filter(c => numbers.includes(c.number))
    const pay = chosen.filter(c => c.kind === 'payment')
    const reim = chosen.filter(c => c.kind === 'reimbursement')
    const nums = (list) => list.map(c => c.number).join(', ')
    const sum = (list) => String(Math.round(list.reduce((t, c) => t + c.amount, 0) * 100) / 100)
    const client = chosen[0]?.client_name || ''
    if (pay.length && reim.length) {
      setIsSplit(true)
      setIncomingSplitKind('client')
      setForm(f => ({ ...f, client_name: client || f.client_name, custom_client_name: '' }))
      updatePortion('payment', { amount: sum(pay), invoice_number: nums(pay) })
      updatePortion('reimbursement', { amount: sum(reim), invoice_number: nums(reim) })
      return
    }
    setIsSplit(false)
    const catName = reim.length ? 'Client Reimbursement' : 'Client Payment'
    const cat = chosen.length ? categories.find(c => c.name === catName) : null
    setForm(f => ({
      ...f,
      category_id: cat ? cat.id : f.category_id,
      subcategory_name: client || f.subcategory_name,
      subcategory_id: client ? '' : f.subcategory_id,
      invoice_number: numbers.join(', '),
    }))
  }

  // Selected category lookup
  const selectedCategory = useMemo(
    () => categories.find(c => c.id === form.category_id) || null,
    [categories, form.category_id]
  )

  // Client Payment / Client Reimbursement → project picker (per company).
  const isProjectCategory = PROJECT_CATEGORIES.includes(selectedCategory?.name)

  // Picking a project for a project category. subcategory_name carries the
  // project (that is what Client Report and the rest of the app read).
  // subcategory_id points at the matching legacy subcategory row when one
  // exists with the same name, otherwise stays empty (null on save).
  const handleProjectChange = (name) => {
    const match = subcategories.find(
      sc => (sc.name || '').trim().toLowerCase() === (name || '').trim().toLowerCase()
    )
    setForm(f => ({ ...f, subcategory_name: name, subcategory_id: match ? match.id : '' }))
  }

  // What sub-ref series will this be?
  const subRefSeries = useMemo(
    () => decideSubRefSeries(selectedCategory, form.is_reimbursable),
    [selectedCategory, form.is_reimbursable]
  )

  const subRefIsManual = useMemo(
    () => isSubRefManual(selectedCategory, form.is_reimbursable),
    [selectedCategory, form.is_reimbursable]
  )

  // Initial load: categories filtered by direction + client list for reimbursable
  useEffect(() => {
    const loadCats = async () => {
      try {
        const { data, error } = await supabase
          .from('expense_categories')
          .select('*')
          .eq('is_active', true)
          .eq('direction', direction)
          .order('sort_order')
        if (error) throw error
        setCategories(data || [])
      } catch (e) {
        console.error(e)
        setLoadError('Failed to load categories. Did you run the V2 migration?')
      }
    }
    const loadAllSubcats = async () => {
      // Load ALL subcategories so each portion can have its own subcategory picker
      const { data } = await supabase
        .from('expense_subcategories')
        .select('id, category_id, name, sort_order, is_dynamic')
        .order('sort_order')
      setAllSubcats(data || [])
    }
    loadCats()
    loadAllSubcats()
    loadDbClients()
  }, [direction, companyId])

  // Load subcategories when category changes.
  //
  // Important: this effect must NOT wipe the saved subcategory when the
  // modal opens in edit mode and the form's category_id is initialised
  // from the existing expense. Previously this effect cleared
  // subcategory_id / subcategory_name unconditionally on every run,
  // which meant every Edit-click reset the user's saved subcategory and
  // they had to re-pick it.
  //
  // New behaviour:
  //   1. Fetch the subcategory list for the current category.
  //   2. After the list loads, check whether form.subcategory_id is
  //      still valid for this category — if yes, keep it. If no
  //      (the user actually picked a different category), clear it.
  //   3. Don't clear before the fetch returns, otherwise the dropdown
  //      flickers empty for a moment in edit mode.
  useEffect(() => {
    if (!form.category_id) {
      setSubcats([])
      setForm(f => ({ ...f, subcategory_id: '', subcategory_name: '' }))
      return
    }
    ;(async () => {
      const { data, error } = await supabase
        .from('expense_subcategories')
        .select('*')
        .eq('category_id', form.category_id)
        .order('sort_order')
      if (error) return
      const list = data || []
      setSubcats(list)
      // Preserve the saved subcategory if it still belongs to the
      // currently selected category. Otherwise the user has picked a
      // different category and the old subcategory no longer applies.
      setForm(f => {
        if (!f.subcategory_id) return f
        const stillValid = list.some(s => s.id === f.subcategory_id)
        if (stillValid) return f
        return { ...f, subcategory_id: '', subcategory_name: '' }
      })
    })()
  }, [form.category_id])

  // Load past (vendor, description) pairs for autocomplete
  useEffect(() => {
    if (!companyId) return
    ;(async () => {
      const { data, error } = await supabase
        .from('expenses')
        .select('vendor, description')
        .eq('company_id', companyId)
        .not('vendor', 'is', null)
        .order('updated_at', { ascending: false })
        .limit(500)
      if (!error) setVendorDescriptionPairs(data || [])
    })()
  }, [companyId])

  // Reset duplicate state when key fields change
  useEffect(() => {
    setDuplicatesChecked(false)
    setDuplicatesAcknowledged(false)
    setDuplicates([])
  }, [form.vendor, transaction.transaction_date, transaction.amount])

  // Derived autocomplete lists
  const vendorSuggestions = useMemo(() => {
    const counts = new Map()
    for (const row of vendorDescriptionPairs) {
      const v = (row.vendor || '').trim()
      if (!v) continue
      counts.set(v, (counts.get(v) || 0) + 1)
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([v]) => v)
  }, [vendorDescriptionPairs])

  const descriptionSuggestions = useMemo(() => {
    const currentVendor = (form.vendor || '').trim().toLowerCase()
    const counts = new Map()
    const scoped = currentVendor
      ? vendorDescriptionPairs.filter(r => (r.vendor || '').trim().toLowerCase() === currentVendor)
      : vendorDescriptionPairs
    for (const row of scoped) {
      const d = (row.description || '').trim()
      if (!d) continue
      counts.set(d, (counts.get(d) || 0) + 1)
    }
    let list = [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([d]) => d)
    if (currentVendor && list.length === 0) {
      const allCounts = new Map()
      for (const row of vendorDescriptionPairs) {
        const d = (row.description || '').trim()
        if (!d) continue
        allCounts.set(d, (allCounts.get(d) || 0) + 1)
      }
      list = [...allCounts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([d]) => d)
    }
    return list
  }, [vendorDescriptionPairs, form.vendor])

  // -------------------------------------------------------------
  // Duplicate detection — same approach as Add Expense.
  // For Bank Parser context, we use the transaction's date and amount
  // (not user-edited form values) since the bank tx is the source of truth.
  // -------------------------------------------------------------
  const checkDuplicates = async () => {
    if (!companyId || !transaction.amount || !transaction.transaction_date || !form.vendor?.trim()) return []
    const amt = Math.abs(parseFloat(transaction.amount))
    const amtLow = amt - 0.5
    const amtHigh = amt + 0.5

    const DAY_WINDOW = 7
    const txDate = transaction.transaction_date
    const date = new Date(txDate)
    const dayBefore = new Date(date); dayBefore.setDate(date.getDate() - DAY_WINDOW)
    const dayAfter  = new Date(date); dayAfter.setDate(date.getDate()  + DAY_WINDOW)
    const isoLow  = dayBefore.toISOString().slice(0, 10)
    const isoHigh = dayAfter.toISOString().slice(0, 10)

    const vendorLower = form.vendor.trim().toLowerCase()

    // Bank txs — sign-safe, filtered in JS by abs amount
    const { data: bankMatchesRaw } = await supabase
      .from('bank_transactions')
      .select('id, transaction_date, description, amount, status, matched_expense_id, accounts(name)')
      .eq('company_id', companyId)
      .gte('transaction_date', isoLow)
      .lte('transaction_date', isoHigh)
    const bankMatches = (bankMatchesRaw || []).filter(b => {
      if (b.id === transaction.id) return false // exclude the current tx
      const a = Math.abs(Number(b.amount || 0))
      return a >= amtLow && a <= amtHigh
    })

    // Expenses — full detail
    const { data: expenseMatches } = await supabase
      .from('expenses')
      .select(`
        id, date, vendor, description, amount, reference_number,
        sub_ref_series, sub_ref_month, sub_ref_seq,
        is_reimbursable, client_name, shareholder_code, status,
        subcategory_name, split_group_id, split_portion_index,
        account_id, bank_transaction_id, accounts(name),
        expense_categories(name)
      `)
      .eq('company_id', companyId)
      .gte('date', isoLow)
      .lte('date', isoHigh)
      .gte('amount', amtLow)
      .lte('amount', amtHigh)

    // Split group totals (catch case where user is entering the sum of a split)
    const { data: splitPortions } = await supabase
      .from('expenses')
      .select(`
        id, date, vendor, amount, reference_number,
        split_group_id, split_portion_index,
        account_id, bank_transaction_id, accounts(name),
        expense_categories(name), subcategory_name,
        is_reimbursable, client_name, shareholder_code
      `)
      .eq('company_id', companyId)
      .not('split_group_id', 'is', null)
      .gte('date', isoLow)
      .lte('date', isoHigh)

    const splitGroupTotals = new Map()
    for (const p of (splitPortions || [])) {
      if (!splitGroupTotals.has(p.split_group_id)) {
        splitGroupTotals.set(p.split_group_id, { total: 0, portions: [] })
      }
      const g = splitGroupTotals.get(p.split_group_id)
      g.total += Number(p.amount || 0)
      g.portions.push(p)
    }
    const matchingSplitGroups = []
    for (const [groupId, g] of splitGroupTotals.entries()) {
      if (g.total >= amtLow && g.total <= amtHigh) {
        g.portions.sort((a, b) => (a.split_portion_index ?? 0) - (b.split_portion_index ?? 0))
        matchingSplitGroups.push({ groupId, ...g })
      }
    }

    const vendorIsSimilar = (otherStr) => {
      const other = (otherStr || '').toLowerCase().trim()
      if (!other || !vendorLower) return false
      if (other.includes(vendorLower) || vendorLower.includes(other)) return true
      const otherFirst = other.split(/\s+/)[0]
      const ourFirst = vendorLower.split(/\s+/)[0]
      if (otherFirst && otherFirst.length >= 3 && vendorLower.includes(otherFirst)) return true
      if (ourFirst && ourFirst.length >= 3 && other.includes(ourFirst)) return true
      return false
    }
    const dateIsExact = (otherIso) => otherIso === txDate
    const amountIsExact = (otherAmt) => Math.abs(Math.abs(Number(otherAmt)) - amt) < 0.01
    const classifyStrength = (otherDate, otherAmt, otherVendor) => {
      const ed = dateIsExact(otherDate)
      const ea = amountIsExact(otherAmt)
      const vok = vendorIsSimilar(otherVendor)
      if (ed && ea && vok) return 'strong'
      if (ed && ea) return 'medium'
      return 'weak'
    }
    const accountLabel = (n) => {
      if (!n) return 'Cash'
      if (n.includes('Mastercard')) return 'RMC'
      if (n.includes('Current')) return 'RCC'
      return n
    }

    const linkedBankTxIds = new Set(
      (expenseMatches || []).filter(e => e.bank_transaction_id).map(e => e.bank_transaction_id)
    )

    const results = []
    for (const b of bankMatches) {
      if (linkedBankTxIds.has(b.id)) continue
      const absAmt = Math.abs(Number(b.amount || 0))
      results.push({
        type: 'bank', id: b.id, date: b.transaction_date, amount: absAmt,
        vendor: b.description, status: b.status,
        accountLabel: accountLabel(b.accounts?.name),
        strength: classifyStrength(b.transaction_date, absAmt, b.description),
        unfinalized: b.status === 'unmatched',
      })
    }
    for (const e of (expenseMatches || [])) {
      // Skip the row we're editing
      if (isEditMode && existingExpense && e.id === existingExpense.id) continue
      results.push({
        type: 'expense', id: e.id, date: e.date, amount: e.amount,
        vendor: e.vendor, description: e.description,
        referenceNumber: e.reference_number,
        subRef: e.sub_ref_series ? `${e.sub_ref_series}${e.sub_ref_month}/${e.sub_ref_seq}` : null,
        category: e.expense_categories?.name, subcategory: e.subcategory_name,
        isReimbursable: !!e.is_reimbursable, clientName: e.client_name,
        shareholderCode: e.shareholder_code, status: e.status,
        accountLabel: accountLabel(e.accounts?.name),
        isSplit: !!e.split_group_id, splitPortion: e.split_portion_index,
        source: e.account_id ? 'Bank Parser' : 'Manual (Cash)',
        strength: classifyStrength(e.date, e.amount, e.vendor),
      })
    }

    const shownExpenseIds = new Set(results.filter(r => r.type === 'expense').map(r => r.id))
    for (const g of matchingSplitGroups) {
      g.portions.forEach(p => shownExpenseIds.delete(p.id))
      const firstPortion = g.portions[0]
      const linkedBankTxId = g.portions.find(p => p.bank_transaction_id)?.bank_transaction_id
      results.push({
        type: 'split-group', id: g.groupId,
        date: firstPortion?.date, amount: g.total, vendor: firstPortion?.vendor,
        accountLabel: accountLabel(firstPortion?.accounts?.name),
        source: linkedBankTxId ? 'Bank Parser (split)' : 'Manual split',
        referenceNumber: g.portions.map(p => p.reference_number).filter(Boolean).join(', '),
        portionsBreakdown: g.portions.map(p => ({
          ref: p.reference_number, amount: Number(p.amount || 0),
          category: p.expense_categories?.name, subcategory: p.subcategory_name,
          shareholder: p.shareholder_code, reimbursable: p.is_reimbursable, client: p.client_name,
        })),
        portionCount: g.portions.length,
        strength: classifyStrength(firstPortion?.date, g.total, firstPortion?.vendor),
      })
    }
    const finalResults = results.filter(r => r.type !== 'expense' || shownExpenseIds.has(r.id))
    const strengthRank = { strong: 0, medium: 1, weak: 2 }
    finalResults.sort((a, b) => {
      if (a.unfinalized && !b.unfinalized) return -1
      if (b.unfinalized && !a.unfinalized) return 1
      return strengthRank[a.strength] - strengthRank[b.strength]
    })
    return finalResults
  }

  // Subcategory selection — store both id and name.
  // For "dynamic" subcategories (is_dynamic = TRUE — currently only
  // "Supplier Refunds → [Dynamic - learned from data]"), the user picks
  // the placeholder row from the dropdown and then types the real
  // value (e.g. the supplier name) in a free-text input that appears
  // below. We seed subcategory_name with empty string so the input
  // starts blank; the user fills it in. On save we store the typed
  // value in subcategory_name while subcategory_id keeps pointing at
  // the placeholder row.
  const handleSubcategoryChange = (subId) => {
    const sub = subcategories.find(s => s.id === subId)
    setForm(f => ({
      ...f,
      subcategory_id: subId,
      subcategory_name: sub
        ? (sub.is_dynamic ? '' : sub.name)
        : '',
    }))
  }

  // Helper — is the currently-selected subcategory dynamic (free-text)?
  // Memo-free derived value; cheap given subcategories is small.
  const selectedSubcategory = subcategories.find(s => s.id === form.subcategory_id)
  const subcategoryIsDynamic = !!selectedSubcategory?.is_dynamic

  // ------------------------------------------------------------------
  // Auto-create the "Payment Made on Behalf of …" inter-company leg
  // ------------------------------------------------------------------
  // When the user tags a row with category "Transfers to Connected
  // Accounts" + a "Payment Made on Behalf of <Other Company>"
  // subcategory, we create a mirror row on the OTHER company's books
  // with category "Intercompany Funding" + the matching "From <This
  // Company> — Payment on Behalf" subcategory, and bidirectionally
  // link the two rows via expenses.linked_expense_id.
  //
  // The mirror row is notional — no real cash arrives at the other
  // company's bank — but it captures the accounting fact that the
  // other company was funded by this company for the amount of this
  // payment. Reporting can then surface the receivable / payable
  // balance between the two companies.
  //
  // Symmetric — covers both directions via PAYMENT_ON_BEHALF_PAIRS.
  // Logic now lives in src/lib/paymentOnBehalf.js so Add Expense (cash
  // path) can share it. Thin local wrapper preserves the call site.
  const maybeCreatePaymentOnBehalfLeg = (sourceExpenseId, expenseRow, alreadyLinkedId) =>
    maybeCreatePaymentOnBehalfLegShared({
      supabase, companyName, sourceExpenseId, expenseRow, alreadyLinkedId,
    })

  // -------------------------------------------------------------------
  // Client-name canonicalization uses the shared helper from
  // lib/clientNameUtils.js — single source of truth across Add Expense,
  // Bank Parser, and Edit Manual. Removed the inline duplicate that
  // used to live here so future tweaks land in exactly one place.
  // -------------------------------------------------------------------

  const handleSave = async () => {
    // Re-entry guard — drop the second click silently. Without this a
    // double-click during the async save (which includes window.confirm
    // for canonicalize + multiple DB round-trips) creates duplicate
    // expense rows because each click allocates a fresh main_ref_seq.
    if (isSavingRef.current) return
    setSaveError(null)

    // Period-lock guard. If the bank transaction's date falls in a
    // closed period for this company, refuse to finalize.
    const txDate = transaction.transaction_date
    if (txDate && companyId) {
      const [yStr, mStr] = txDate.split('-')
      const y = parseInt(yStr), m = parseInt(mStr)
      if (lockHook.isLocked(companyId, y, m)) {
        setSaveError(`🔒 Period ${String(m).padStart(2,'0')}/${y} is locked for ${companyName}. Unlock via the Monthly Checklist tab to finalize transactions in this period.`)
        return
      }
    }

    // SPLIT MODE BRANCH
    if (isSplit) {
      return handleSplitSave()
    }

    // Validation
    if (!form.category_id) { setSaveError('Category is required'); return }
    if (!form.vendor?.trim()) { setSaveError('Vendor is required'); return }

    // Client Payment / Client Reimbursement must carry a real project name.
    if (isProjectCategory) {
      if (!isRealProject(form.subcategory_name)) {
        setSaveError('Please choose the project (or add a new one with "+ Add new project…")'); return
      }
    } else if (subcategories.length > 0 && !form.subcategory_id) {
      // Subcategory required unless the category has none
      setSaveError('Subcategory is required'); return
    }

    // Dynamic subcategory (e.g. Supplier Refunds → [Dynamic - learned from data]):
    // the user must type the actual value (supplier name etc.) into the
    // free-text input below the dropdown. The placeholder name itself
    // is not a valid value.
    if (subcategoryIsDynamic) {
      const typed = form.subcategory_name?.trim() || ''
      if (!typed) {
        setSaveError('Please type the supplier (or other) name for this subcategory'); return
      }
    }

    // Shareholder code required if the category needs it
    if (selectedCategory?.needs_shareholder_tag && !form.shareholder_code) {
      setSaveError('Please choose a shareholder (YK or BK)'); return
    }

    // Client/project required when reimbursable
    if (form.is_reimbursable) {
      const clientName = form.client_name
      if (!isRealProject(clientName)) {
        setSaveError('Please select a client/project for the reimbursable expense'); return
      }
    }

    // Manual sub-ref required for S series (Cost of Labor)
    if (subRefIsManual) {
      const m = parseInt(form.manual_sub_ref_month)
      const s = parseInt(form.manual_sub_ref_seq)
      if (!(m >= 1 && m <= 12)) { setSaveError('Sub-reference month must be 1–12'); return }
      if (!(s >= 1))            { setSaveError('Sub-reference sequence must be ≥ 1'); return }

      // Validate every additional sub-ref the user added (multi-payee transfers).
      // Each must be a valid month + seq, and the whole set (primary + additional)
      // must contain no duplicates within this single form.
      const allSubRefs = [{ month: m, seq: s }]
      for (let i = 0; i < form.additional_sub_refs.length; i++) {
        const r = form.additional_sub_refs[i]
        const rm = parseInt(r.month), rs = parseInt(r.seq)
        if (!(rm >= 1 && rm <= 12)) {
          setSaveError(`Additional sub-ref #${i + 1}: month must be 1–12`); return
        }
        if (!(rs >= 1)) {
          setSaveError(`Additional sub-ref #${i + 1}: sequence must be ≥ 1`); return
        }
        // Same-form duplicate guard (e.g. user typed S3/5 twice).
        if (allSubRefs.some(prev => prev.month === rm && prev.seq === rs)) {
          setSaveError(`Sub-ref S${rm}/${rs} appears more than once in this entry`); return
        }
        allSubRefs.push({ month: rm, seq: rs })
      }

      // DB uniqueness: every additional sub-ref must be free across the company.
      // (The PRIMARY sub-ref is enforced by the uniq_expenses_sub_ref index;
      // additionals live in a TEXT column so we check them in app code.)
      if (form.additional_sub_refs.length > 0) {
        const additionalChecks = form.additional_sub_refs.map(r => ({
          month: parseInt(r.month), seq: parseInt(r.seq),
        }))
        for (const r of additionalChecks) {
          // Hit 1: another expense's PRIMARY sub-ref claims this slot.
          const { data: primaryHit } = await supabase
            .from('expenses')
            .select('id, reference_number')
            .eq('company_id', companyId)
            .eq('sub_ref_series', 'S')
            .eq('sub_ref_month', r.month)
            .eq('sub_ref_seq', r.seq)
            .neq('id', existingExpense?.id || '00000000-0000-0000-0000-000000000000')
            .maybeSingle()
          if (primaryHit) {
            setSaveError(`Sub-ref S${r.month}/${r.seq} is already used by expense ${primaryHit.reference_number}`)
            return
          }
          // Hit 2: another expense's ADDITIONAL sub-refs already contain this token.
          // Wrap with commas so we match whole tokens, not partial (e.g. S3/5 vs S3/50).
          const token = `S${r.month}/${r.seq}`
          const { data: additionalHits } = await supabase
            .from('expenses')
            .select('id, reference_number, additional_sub_refs')
            .eq('company_id', companyId)
            .not('additional_sub_refs', 'is', null)
            .neq('id', existingExpense?.id || '00000000-0000-0000-0000-000000000000')
          const collision = (additionalHits || []).find(row => {
            const tokens = (row.additional_sub_refs || '').split(',').map(t => t.trim())
            return tokens.includes(token)
          })
          if (collision) {
            setSaveError(`Sub-ref ${token} is already used by expense ${collision.reference_number}`)
            return
          }
        }
      }
    }

    // ---- Duplicate check (warn-but-allow) ----
    if (!duplicatesChecked) {
      const dups = await checkDuplicates()
      setDuplicates(dups)
      setDuplicatesChecked(true)
      if (dups.length > 0) return
    } else if (duplicates.length > 0 && !duplicatesAcknowledged) {
      return
    }

    // ---- Invoice-number pre-validation (incoming Client Payment / Reimbursement) ----
    // If this is an incoming Client Payment / Client Reimbursement with one
    // or more invoice numbers typed in, verify EACH number exists in the
    // Invoicing tab BEFORE we save the expense. Locked-in behavior:
    // block save with a clear error when any number is missing. Done up
    // front so we never end up with a saved expense whose invoice link
    // points to nothing. See src/lib/invoicePaymentMatcher.js for rules.
    let invoiceMatchResult = null // captured here, applied after save
    const triggersInvoiceMatch =
      direction === 'in' &&
      PAYMENT_TRIGGER_CATEGORY_NAMES.includes(selectedCategory?.name) &&
      !!form.invoice_number?.trim()
    if (triggersInvoiceMatch) {
      const invoiceNumbers = parseInvoiceNumbers(form.invoice_number)
      if (invoiceNumbers.length > 0) {
        try {
          invoiceMatchResult = await findInvoicesByNumbers({
            supabase, companyId, invoiceNumbers,
          })
        } catch (e) {
          setSaveError(`Could not check invoice numbers: ${e.message || e}`); return
        }
        const errMsg = buildInvoiceMatchError(invoiceMatchResult)
        if (errMsg) { setSaveError(errMsg); return }
      }
    }

    try {
      isSavingRef.current = true
      setLoading(true)

      const dateParts = parseISODate(transaction.transaction_date)
      if (!dateParts) throw new Error('Transaction has no valid date')

      // ----- Main reference -----
      // In edit mode: keep existing main_ref. In create mode: assign next seq.
      let mainSeq, referenceNumber
      if (isEditMode) {
        mainSeq = existingExpense.main_ref_seq
        referenceNumber = existingExpense.reference_number
      } else {
        mainSeq = await nextMainRefSeq(companyId, dateParts.year, dateParts.month)
        // Company-aware reference: "26/1/4" for Rabona, "E26/1/4" for Espargos.
        referenceNumber = buildMainRef(dateParts.year, dateParts.month, mainSeq, companyName)
      }

      // ----- Sub reference -----
      // In edit mode: if the series didn't change, reuse existing sub_ref to avoid duplicate-key collisions.
      let subSeries = null, subMonth = null, subSeq = null
      if (subRefSeries) {
        subSeries = subRefSeries
        if (subRefIsManual) {
          subMonth = parseInt(form.manual_sub_ref_month)
          subSeq   = parseInt(form.manual_sub_ref_seq)
        } else if (isEditMode && existingExpense.sub_ref_series === subRefSeries && existingExpense.sub_ref_month === dateParts.month) {
          // Keep existing sub-ref for the same series & month
          subMonth = existingExpense.sub_ref_month
          subSeq   = existingExpense.sub_ref_seq
        } else {
          subMonth = dateParts.month
          subSeq   = await nextSubRefSeq(companyId, subSeries, subMonth)
        }
      }

      // Resolve client name. When the user picked "Other" + typed a
      // custom name, run it through the canonicalizer: existing client →
      // canonical spelling; no match → confirm-to-create flow → either
      // canonical new name or the raw typed text.
      let resolvedClient = null
      if (form.is_reimbursable) {
        if (form.client_name === 'Other') {
          resolvedClient = await canonicalizeClientName(supabase, {
            companyId,
            companyName,
            rawName: form.custom_client_name?.trim(),
          })
        } else {
          resolvedClient = form.client_name
        }
      }

      // ----- Build expense row -----
      const expenseRow = {
        company_id:         companyId,
        category_id:        form.category_id,
        account_id:         transaction.account_id,
        date:               transaction.transaction_date,
        amount:             Math.abs(Number(transaction.amount || 0)),
        currency:           'EUR',
        description:        form.description?.trim() || null,
        vendor:             form.vendor.trim(),
        reference_number:   referenceNumber,
        expense_type:       direction === 'out' ? 'regular' : 'income',
        direction:          direction,
        main_ref_year:      dateParts.year,
        main_ref_month:     dateParts.month,
        main_ref_seq:       mainSeq,
        sub_ref_series:     subSeries,
        sub_ref_month:      subMonth,
        sub_ref_seq:        subSeq,
        // Comma-separated extra sub-refs for multi-payee payroll transfers.
        // Null when there's only one payee (the primary sub-ref above).
        additional_sub_refs: subRefIsManual
          ? serializeAdditionalSubRefs(form.additional_sub_refs, 'S')
          : null,
        subcategory_id:     form.subcategory_id || null,
        subcategory_name:   form.subcategory_name || null,
        is_reimbursable:    form.is_reimbursable,
        requires_reimbursement: form.is_reimbursable,
        client_name:        resolvedClient,
        shareholder_code:   form.shareholder_code || null,
        bank_transaction_id: transaction.id,
        status:             'pending',
        // Invoice number(s) for incoming Client Payment / Client Reimbursement.
        // Free-text, may contain comma-separated values for multi-invoice transfers.
        invoice_number:     form.invoice_number?.trim() || null,
        // Optional date / future-trip note. Stored as-is (comma-separated
        // YYYY-MM tokens for the trip-month note, or null when blank).
        invoice_date:       form.invoice_date || null,
        expected_travel_month: form.expected_travel_month || null,
      }

      let savedExpenseId = isEditMode ? existingExpense.id : null
      if (isEditMode) {
        // UPDATE existing expense
        const { error: updErr } = await supabase
          .from('expenses')
          .update({ ...expenseRow, updated_at: new Date().toISOString() })
          .eq('id', existingExpense.id)
        if (updErr) throw updErr

        // Auto-create the Espargos "Intercompany Funding" leg if the user
        // just toggled this row INTO "Payment Made on Behalf of Espargos"
        // and there's no existing counterpart link to preserve.
        await maybeCreatePaymentOnBehalfLeg(
          existingExpense.id,
          expenseRow,
          existingExpense.linked_expense_id,
        )
      } else {
        // INSERT new expense + link bank transaction
        const { data: inserted, error: insertErr } = await supabase
          .from('expenses')
          .insert([expenseRow])
          .select('id')
          .single()
        if (insertErr) throw insertErr
        savedExpenseId = inserted.id

        const { error: updateErr } = await supabase
          .from('bank_transactions')
          .update({
            status: 'matched',
            matched_expense_id: inserted.id,
            updated_at: new Date().toISOString(),
          })
          .eq('id', transaction.id)
        if (updateErr) throw updateErr

        // Auto-create the Espargos "Intercompany Funding" leg if applicable.
        await maybeCreatePaymentOnBehalfLeg(inserted.id, expenseRow, null)
      }

      // ---- Auto-mark matching invoices as paid ----
      // Pre-validation already confirmed every typed invoice number exists
      // (and isn't a Pro Forma / Credit Note). Now stamp date_paid on each
      // matching invoice — but only when blank, so manual entries aren't
      // overwritten. Status auto-promotes planned/issued/emailed → 'paid'.
      if (invoiceMatchResult?.found?.length) {
        try {
          await markInvoicesPaid({
            supabase,
            invoices:    invoiceMatchResult.found,
            paymentDate: transaction.transaction_date,
          })
        } catch (e) {
          // Expense already saved at this point — surface a non-fatal
          // warning so the user knows to update the invoice manually.
          console.error('Invoice payment update failed:', e)
          setSaveError(`Expense saved, but: ${e.message || e}`)
          // Still close on next render — user has been warned.
        }
      }

      // Report which expense was saved, so the caller can offer to link a
      // transfer to its other leg straight away.
      onSave && onSave({ expenseId: savedExpenseId, created: !isEditMode })
      onClose && onClose()
    } catch (err) {
      console.error('Finalize error:', err)
      setSaveError(err.message || 'Failed to finalize transaction')
    } finally {
      setLoading(false)
      isSavingRef.current = false
    }
  }

  // Split save: validates + inserts N expense rows with consecutive refs, linked via split_group_id
  const handleSplitSave = async () => {
    // Re-entry guard (see comment on handleSave above).
    if (isSavingRef.current) return
    // Period-lock guard — same logic as handleSave.
    const txDate2 = transaction.transaction_date
    if (txDate2 && companyId) {
      const [yStr, mStr] = txDate2.split('-')
      const y = parseInt(yStr), m = parseInt(mStr)
      if (lockHook.isLocked(companyId, y, m)) {
        setSaveError(`🔒 Period ${String(m).padStart(2,'0')}/${y} is locked for ${companyName}. Unlock to save split portions.`)
        return
      }
    }
    if (!form.vendor?.trim()) { setSaveError('Vendor is required (shared across all portions)'); return }
    if (!portionMatchesTotal) {
      setSaveError(`Portion total (€${portionTotal.toFixed(2)}) must match bank transaction (€${bankAmount.toFixed(2)})`); return
    }
    const active = PORTION_TYPES.filter(t => (parseFloat(portions[t.key].amount) || 0) > 0)
    if (active.length < 2) {
      setSaveError('Split needs at least 2 portions. Use single mode for a single-portion expense.'); return
    }
    // Per-portion validation differs by direction:
    //   OUTGOING: each portion has its own category + (per-portion) client picker
    //   INCOMING: categories are auto-resolved by portion type, client is shared at modal level
    if (isRefundSplit) {
      // Refund split: the company portion needs the refund details text
      // (same rule as single-mode Supplier Refunds' dynamic subcategory).
      const cr = portions.company_refund
      if ((parseFloat(cr.amount) || 0) > 0 && !cr.subcategory_name?.trim()) {
        setSaveError('Company refund portion: please type the refund details (e.g. supplier / booking)'); return
      }
    } else if (direction === 'in') {
      if (!isRealProject(form.client_name)) { setSaveError('Client / project is required for incoming split'); return }
      // Invoice numbers are OPTIONAL per portion (free-text paper trail) —
      // but when they ARE present, every one must exist in the Invoicing
      // tab. We validate up-front so we never end up with a saved split
      // pointing at non-existent invoices. The actual mark-paid is done
      // after the expense rows are inserted (see below).
    } else {
      for (const t of active) {
        const p = portions[t.key]
        if (!p.category_id)  { setSaveError(`${t.label}: category is required`); return }
        const portionSubs = allSubcats.filter(s => s.category_id === p.category_id)
        if (portionSubs.length > 0 && !p.subcategory_id) {
          setSaveError(`${t.label}: subcategory is required`); return
        }
        if (t.key === 'client') {
          if (!isRealProject(p.client_name)) { setSaveError('Client portion: please select a client/project'); return }
        }
      }
    }

    // ---- Invoice-number pre-validation (incoming split only) ----
    // Same rule as single-save: each typed invoice number across all
    // incoming portions must exist as a payable invoice in the
    // Invoicing tab BEFORE we commit any rows. Block save with a clear
    // error otherwise so we never end up with a saved split pointing
    // at non-existent invoices.
    let splitInvoiceMatchResult = null
    if (direction === 'in' && !isRefundSplit) {
      const activeNow = PORTION_TYPES.filter(t => (parseFloat(portions[t.key].amount) || 0) > 0)
      const allInvoiceNumbers = []
      const seen = new Set()
      for (const t of activeNow) {
        const tokens = parseInvoiceNumbers(portions[t.key].invoice_number)
        for (const tok of tokens) {
          if (!seen.has(tok)) { seen.add(tok); allInvoiceNumbers.push(tok) }
        }
      }
      if (allInvoiceNumbers.length > 0) {
        try {
          splitInvoiceMatchResult = await findInvoicesByNumbers({
            supabase, companyId, invoiceNumbers: allInvoiceNumbers,
          })
        } catch (e) {
          setSaveError(`Could not check invoice numbers: ${e.message || e}`); return
        }
        const errMsg = buildInvoiceMatchError(splitInvoiceMatchResult)
        if (errMsg) { setSaveError(errMsg); return }
      }
    }

    try {
      isSavingRef.current = true
      setLoading(true)
      const dateParts = parseISODate(transaction.transaction_date)
      if (!dateParts) throw new Error('Transaction has no valid date')

      // Allocate consecutive main_ref_seq numbers
      const seqs = await nextMainRefSeqBatch(companyId, dateParts.year, dateParts.month, active.length)
      const splitGroupId = uuid()

      // SUB-REF PRESERVATION (edit-mode split only):
      // When the user re-edits an existing split group, we DELETE the old
      // expense rows and INSERT new ones. Without intervention each new row
      // gets a fresh sub_ref_seq, leaving GAPS in the T3/x or R3/x numbering
      // for every previously-issued sub-ref. To preserve those numbers we
      // build a (slot → old sub_ref) map from the doomed siblings, then reuse
      // each old sub_ref on the new portion that lands in the same slot AND
      // keeps the same series (e.g. Travel → Travel).
      const oldSubRefsBySlot = new Map()
      if (isEditMode && isExistingSplit) {
        for (const s of groupSiblings) {
          // Mirror the slot-routing used in the prefill effect above so old
          // and new use the same buckets.
          let slot
          if (direction === 'in') {
            slot = (s.split_portion_index || 0) === 2 ? 'reimbursement' : 'payment'
          } else {
            slot =
              s.sub_ref_series === 'T' ? 'company' :
              s.shareholder_code === 'YK' ? 'yk' :
              s.shareholder_code === 'BK' ? 'bk' :
              s.is_reimbursable ? 'client' :
              'company'
          }
          if (s.sub_ref_series && s.sub_ref_seq) {
            oldSubRefsBySlot.set(slot, {
              series: s.sub_ref_series,
              month:  s.sub_ref_month,
              seq:    s.sub_ref_seq,
            })
          }
        }
      }

      // For INCOMING split: shared client + resolve category ids by name once upfront.
      // Canonicalize the shared client name through the shared helper so the
      // same name flows into every portion AND lands in the canonical-clients
      // table — matches Add Expense's behavior for reimbursable manual entries.
      let sharedClientFinal = null
      if (direction === 'in' && !isRefundSplit) {
        if (form.client_name === 'Other') {
          sharedClientFinal = await canonicalizeClientName(supabase, {
            companyId,
            companyName,
            rawName: form.custom_client_name?.trim(),
          })
        } else {
          sharedClientFinal = form.client_name
        }
      }
      const categoryByName = direction === 'in'
        ? Object.fromEntries(categories.map(c => [c.name, c]))
        : null

      // Build rows
      const rows = []
      for (let i = 0; i < active.length; i++) {
        const t = active[i]
        const p = portions[t.key]

        if (isRefundSplit) {
          // === INCOMING refund portion (Supplier Refund / Shareholder Funding) ===
          const cat = categoryByName[t.categoryName]
          if (!cat) {
            throw new Error(`Category "${t.categoryName}" not found in the system. Ensure incoming categories are seeded.`)
          }
          const catSubs = allSubcats.filter(sc => sc.category_id === cat.id)
          let subId = null, subName = null, shCode = null
          if (t.shareholderCode) {
            // Shareholder Funding → subcategory YK / BK + shareholder tag,
            // exactly as single-mode Shareholder Funding is stored.
            const sub = catSubs.find(sc => sc.name === t.shareholderCode)
            if (!sub) throw new Error(`Subcategory "${t.shareholderCode}" not found under Shareholder Funding.`)
            subId = sub.id
            subName = sub.name
            shCode = t.shareholderCode
          } else {
            // Supplier Refunds → dynamic placeholder subcategory + typed details.
            const sub = catSubs.find(sc => sc.is_dynamic) || catSubs[0]
            subId = sub ? sub.id : null
            subName = p.subcategory_name?.trim() || null
          }
          rows.push({
            company_id:         companyId,
            category_id:        cat.id,
            account_id:         transaction.account_id,
            date:               transaction.transaction_date,
            amount:             parseFloat(p.amount),
            currency:           'EUR',
            description:        form.description?.trim() || null,
            vendor:             form.vendor.trim(),
            reference_number:   buildMainRef(dateParts.year, dateParts.month, seqs[i], companyName),
            expense_type:       'income',
            direction:          'in',
            main_ref_year:      dateParts.year,
            main_ref_month:     dateParts.month,
            main_ref_seq:       seqs[i],
            sub_ref_series:     null,
            sub_ref_month:      null,
            sub_ref_seq:        null,
            subcategory_id:     subId,
            subcategory_name:   subName,
            is_reimbursable:    false,
            requires_reimbursement: false,
            client_name:        null,
            shareholder_code:   shCode,
            bank_transaction_id: transaction.id,
            is_split:           true,
            split_group_id:     splitGroupId,
            split_portion_index: i + 1,
            status:             'pending',
            invoice_number:     null,
            // Same optional date override single mode stores (e.g. the
            // supplier's credit-note date).
            invoice_date:       form.invoice_date || null,
          })
        } else if (direction === 'in') {
          // === INCOMING portion (Client Payment / Client Reimbursement) ===
          const cat = categoryByName[t.categoryName]
          if (!cat) {
            throw new Error(`Category "${t.categoryName}" not found in the system. Ensure incoming categories are seeded.`)
          }
          rows.push({
            company_id:         companyId,
            category_id:        cat.id,
            account_id:         transaction.account_id,
            date:               transaction.transaction_date,
            amount:             parseFloat(p.amount),
            currency:           'EUR',
            description:        form.description?.trim() || null,
            vendor:             form.vendor.trim(),
            reference_number:   buildMainRef(dateParts.year, dateParts.month, seqs[i], companyName),
            expense_type:       'income',
            direction:          'in',
            main_ref_year:      dateParts.year,
            main_ref_month:     dateParts.month,
            main_ref_seq:       seqs[i],
            // No sub-references for incoming portions (per spec).
            sub_ref_series:     null,
            sub_ref_month:      null,
            sub_ref_seq:        null,
            subcategory_id:     null,
            // Project name also in subcategory_name — same field single-mode
            // incoming payments use, and what Client Report reads.
            subcategory_name:   sharedClientFinal,
            is_reimbursable:    false,
            requires_reimbursement: false,
            client_name:        sharedClientFinal,
            shareholder_code:   null,
            bank_transaction_id: transaction.id,
            is_split:           true,
            split_group_id:     splitGroupId,
            split_portion_index: i + 1,
            status:             'pending',
            // Invoice number(s) for THIS portion — comma-separated free-text.
            invoice_number:     p.invoice_number?.trim() || null,
          })
        } else {
          // === OUTGOING portion (Company / YK / BK / Client) — existing logic ===
          const cat = categories.find(c => c.id === p.category_id)
          const isReimbursable = t.key === 'client'
          // Canonicalize the client portion's name through the shared helper
          // (existing client → canonical spelling; new name → confirm-to-create
          // flow). For non-client slots clientFinal stays null.
          let clientFinal = null
          if (t.key === 'client') {
            if (p.client_name === 'Other') {
              clientFinal = await canonicalizeClientName(supabase, {
                companyId,
                companyName,
                rawName: p.custom_client_name?.trim(),
              })
            } else {
              clientFinal = p.client_name
            }
          }
          // Shareholder code per slot:
          //   • YK slot → 'YK' (fixed)
          //   • BK slot → 'BK' (fixed)
          //   • Company slot → user-picked optional tag (lets a company-paid
          //     trip route to the right person's Travel Log section). Most
          //     useful for Travel Expenses; harmless if blank for other
          //     company-paid categories.
          //   • Client slot → null (reimbursable client portion is its own tag)
          const shareholderCode =
            t.key === 'yk' ? 'YK' :
            t.key === 'bk' ? 'BK' :
            t.key === 'company' ? (p.shareholder_code || null) :
            null

          // Sub-ref logic (auto only in split mode for v1 — no manual S entry per portion).
          // For edit-mode split saves, reuse the previous sub-ref number when
          // the same slot still produces the same series, so T3/5..T3/10 etc.
          // don't get burned to gaps every time the user adjusts the split.
          let subSeries = decideSubRefSeries(cat, isReimbursable)
          let subMonth = null, subSeq = null
          if (subSeries) {
            const oldRef = oldSubRefsBySlot.get(t.key)
            if (oldRef && oldRef.series === subSeries && oldRef.month === dateParts.month) {
              subMonth = oldRef.month
              subSeq   = oldRef.seq
            } else {
              subMonth = dateParts.month
              subSeq   = await nextSubRefSeq(companyId, subSeries, subMonth)
            }
          }

          rows.push({
            company_id:         companyId,
            category_id:        p.category_id,
            account_id:         transaction.account_id,
            date:               transaction.transaction_date,
            amount:             parseFloat(p.amount),
            currency:           'EUR',
            description:        form.description?.trim() || null,
            vendor:             form.vendor.trim(),
            reference_number:   buildMainRef(dateParts.year, dateParts.month, seqs[i], companyName),
            expense_type:       'regular',
            direction:          'out',
            main_ref_year:      dateParts.year,
            main_ref_month:     dateParts.month,
            main_ref_seq:       seqs[i],
            sub_ref_series:     subSeries,
            sub_ref_month:      subMonth,
            sub_ref_seq:        subSeq,
            subcategory_id:     p.subcategory_id || null,
            subcategory_name:   p.subcategory_name || null,
            is_reimbursable:    isReimbursable,
            requires_reimbursement: isReimbursable,
            client_name:        clientFinal,
            shareholder_code:   shareholderCode,
            bank_transaction_id: transaction.id,
            is_split:           true,
            split_group_id:     splitGroupId,
            split_portion_index: i + 1,
            status:             'pending',
            // Travel-related metadata applies at the split-group level —
            // every portion of a split flight inherits the same invoice
            // date and future-trip note.
            invoice_date:       form.invoice_date || null,
            expected_travel_month: form.expected_travel_month || null,
          })
        }
      }

      // EDIT-MODE PREP: identify the set of expense IDs that this save replaces.
      //   • Editing a single expense → just [existingExpense.id]
      //   • Editing an existing split group → all sibling IDs
      //
      // Order matters — we must DELETE the doomed rows BEFORE inserting the
      // new ones, because sub-ref preservation reuses the same
      // (series, month, seq) tuple. If we inserted first, the unique
      // constraint `uniq_expenses_sub_ref` fires.
      //
      //   1. NULL bank_tx.matched_expense_id → frees the FK that points at
      //      a doomed row.
      //   2. NULL linked_expense_id on any counterpart that points at a
      //      doomed row → frees the other FK.
      //   3. DELETE doomed expenses → sub-ref slots are now free.
      //   4. INSERT new portions → no conflict with the reused sub-refs.
      //   5. UPDATE bank_tx.matched_expense_id to first new portion.
      const doomedIds = isEditMode
        ? (isExistingSplit
            ? groupSiblings.map(s => s.id).filter(Boolean)
            : [existingExpense.id])
        : []

      if (doomedIds.length > 0) {
        // Step 1 — un-match the bank transaction so the FK doesn't block delete.
        const { error: unmatchErr } = await supabase
          .from('bank_transactions')
          .update({ matched_expense_id: null, updated_at: new Date().toISOString() })
          .eq('id', transaction.id)
        if (unmatchErr) throw unmatchErr

        // Step 2 — clear any counterpart links pointing AT the doomed rows.
        const { error: unlinkErr } = await supabase
          .from('expenses')
          .update({ linked_expense_id: null, updated_at: new Date().toISOString() })
          .in('linked_expense_id', doomedIds)
        if (unlinkErr) throw unlinkErr

        // Step 3 — delete the doomed expenses, freeing their sub-ref slots.
        const { error: delErr } = await supabase
          .from('expenses')
          .delete()
          .in('id', doomedIds)
        if (delErr) throw delErr
      }

      // Step 4 — insert the new portion rows. With the doomed rows already
      // gone, reused sub-refs (T3/5, T3/6, etc.) don't conflict.
      const { data: inserted, error: insertErr } = await supabase
        .from('expenses')
        .insert(rows)
        .select('id')
      if (insertErr) throw insertErr

      // Step 5 — re-anchor the bank transaction to the first new portion.
      const { error: updateErr } = await supabase
        .from('bank_transactions')
        .update({
          status: 'matched',
          matched_expense_id: inserted?.[0]?.id,
          updated_at: new Date().toISOString(),
        })
        .eq('id', transaction.id)
      if (updateErr) throw updateErr

      // ---- Auto-mark matching invoices as paid (incoming split) ----
      // Pre-validation already confirmed every typed number exists.
      // Stamp date_paid on each match, but only when blank.
      if (splitInvoiceMatchResult?.found?.length) {
        try {
          await markInvoicesPaid({
            supabase,
            invoices:    splitInvoiceMatchResult.found,
            paymentDate: transaction.transaction_date,
          })
        } catch (e) {
          // Expenses already saved — surface as non-fatal so user
          // can resolve manually in the Invoicing tab.
          console.error('Invoice payment update failed (split):', e)
          setSaveError(`Split saved, but: ${e.message || e}`)
        }
      }

      onSave && onSave()
      onClose && onClose()
    } catch (err) {
      console.error('Split save error:', err)
      setSaveError(err.message || 'Failed to save split expense')
    } finally {
      setLoading(false)
      isSavingRef.current = false
    }
  }

  return (
    <div className="modal-overlay">
      <div className="modal-content edit-transaction-modal">
        <div className="modal-header">
          <h3>{isEditMode ? 'Re-categorize Transaction' : 'Finalize Transaction'}</h3>
          <button className="modal-close" onClick={onClose}>✕</button>
        </div>

        <div className="modal-body">
          {loadError && <div className="message error">{loadError}</div>}
          {saveError && <div className="message error">{saveError}</div>}

          {/* Duplicate detection banner — appears after first save attempt if matches found */}
          {duplicatesChecked && duplicates.length > 0 && !duplicatesAcknowledged && (
            <DuplicateBanner
              duplicates={duplicates}
              currentEntry={{
                vendor: form.vendor,
                amount: Math.abs(Number(transaction.amount || 0)),
                date: transaction.transaction_date,
                category: categories.find(c => c.id === form.category_id)?.name,
                subcategory: form.subcategory_name,
                accountLabel: transaction.accounts?.name?.includes('Mastercard') ? 'RMC'
                              : transaction.accounts?.name?.includes('Current') ? 'RCC'
                              : (transaction.accounts?.name || 'Bank'),
                source: isEditMode ? 'Bank Parser (re-categorize)' : 'Bank Parser (Finalize)',
                isReimbursable: form.is_reimbursable,
                clientName: form.is_reimbursable ? (form.client_name === 'Other' ? form.custom_client_name : form.client_name) : null,
                shareholderCode: form.shareholder_code,
              }}
              onAcknowledge={() => setDuplicatesAcknowledged(true)}
              onCancel={() => { setDuplicatesChecked(false); setDuplicates([]) }}
            />
          )}

          {/* Read-only summary of the bank transaction */}
          <div className="form-group">
            <label>Bank Transaction</label>
            <div style={{
              background: '#f9fafb', border: '1px solid #e5e7eb',
              borderRadius: 4, padding: 8, fontSize: 13, color: '#374151'
            }}>
              <strong>{transaction.description}</strong>
              <br />
              <span>
                {direction === 'in' ? '➕ Incoming' : '➖ Outgoing'} ·
                € {Math.abs(Number(transaction.amount || 0)).toFixed(2)} ·
                {(() => {
                  const [y, m, d] = transaction.transaction_date.split('-')
                  return ` ${d}/${m}/${y}`
                })()}
              </span>
            </div>
          </div>

          {/* Optional Invoice Date — override of the bank settlement date for
              travel-period matching. Set when the actual transaction date
              differs from when the bank posts (e.g. card swiped Mar 11 in
              Athens, bank settles Mar 13 → invoice_date = 2026-03-11 so the
              expense matches the Mar 10-12 Athens trip).
              Blank = use the bank settlement date (current behavior). */}
          <div className="form-group">
            <label>
              Invoice Date <span style={{ fontWeight: 400, color: '#6b7280', fontSize: 12 }}>(optional — override bank date for travel-period matching)</span>
            </label>
            <input
              type="date"
              value={form.invoice_date}
              onChange={(e) => setForm({ ...form, invoice_date: e.target.value })}
              className="form-input"
            />
          </div>

          {/* Split mode toggle — available in BOTH create mode and edit mode.
              Outgoing splits: 4 portion types (Company / YK / BK / Client).
              Incoming splits: 2 portion types (Client Payment / Client Reimbursement),
                               same client across both portions, separate invoice numbers.
              In edit mode, enabling split CONVERTS this single expense into multiple
              portions: the original row is replaced. The Company portion auto-fills
              with the existing data so the user only needs to adjust amounts. */}
          {/* For a single (non-split) expense we show the toggle so the user
              can opt-in to splitting. For an existing split group we hide the
              toggle and show an info note instead — the split UI below is
              always visible and pre-filled with the current group. */}
          {!isExistingSplit && (
            <div className="form-group" style={{
              background: '#eef2ff', border: '1px solid #c7d2fe',
              borderRadius: 4, padding: 10
            }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, margin: 0 }}>
                <input
                  type="checkbox"
                  checked={isSplit}
                  onChange={(e) => setIsSplit(e.target.checked)}
                />
                <span style={{ fontWeight: 500 }}>
                  {direction === 'in'
                    ? 'Split this payment'
                    : 'Split this expense across portions'}
                </span>
              </label>
              {isSplit && (
                <small style={{ color: '#4338ca', fontSize: 12, marginTop: 4, display: 'block' }}>
                  {isEditMode
                    ? 'Saving will REPLACE the existing single expense with these portions. The bank transaction stays linked. The Company portion is pre-filled — adjust the amounts.'
                    : 'Each filled portion creates its own expense row with a consecutive main reference number, linked together.'}
                </small>
              )}
            </div>
          )}
          {isExistingSplit && (
            <div className="form-group" style={{
              background: '#eef2ff', border: '1px solid #c7d2fe',
              borderRadius: 4, padding: 10, fontSize: 13, color: '#3730a3'
            }}>
              ✏️ Editing split group of <strong>{groupSiblings.length || '…'} portions</strong>.
              Adjust amounts or categories below — saving REPLACES the entire group
              and re-anchors the bank transaction to the new portions.
            </div>
          )}

          {/* INCOMING SPLIT — which kind of split (new splits only; an
              existing group keeps the kind it was saved with). */}
          {isSplit && direction === 'in' && !isExistingSplit && (
            <div className="form-group">
              <label>Split type *</label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 400, margin: '4px 0' }}>
                <input
                  type="radio"
                  name="incomingSplitKind"
                  checked={incomingSplitKind === 'client'}
                  onChange={() => setIncomingSplitKind('client')}
                />
                Client Payment + Reimbursement (same client)
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 400, margin: '4px 0' }}>
                <input
                  type="radio"
                  name="incomingSplitKind"
                  checked={incomingSplitKind === 'refund'}
                  onChange={() => {
                    setIncomingSplitKind('refund')
                    // Carry over refund details already typed in single mode.
                    if (!portions.company_refund.subcategory_name && form.subcategory_name && subcategoryIsDynamic) {
                      updatePortion('company_refund', { subcategory_name: form.subcategory_name })
                    }
                  }}
                />
                Supplier refund — company refund + shareholder investment
              </label>
              {incomingSplitKind === 'refund' && (
                <small style={{ color: '#4338ca', fontSize: 12, display: 'block', marginTop: 4 }}>
                  Company portion → Supplier Refunds. Shareholder portion(s) → Shareholder Funding (YK / BK),
                  shown in the Shareholder Report as a transfer from that shareholder.
                </small>
              )}
            </div>
          )}

          {/* INCOMING SPLIT — shared client picker (one client per transfer) */}
          {isSplit && direction === 'in' && !isRefundSplit && (
            <div className="form-group">
              <label>Client / project * <span style={{ fontWeight: 400, color: '#6b7280', fontSize: 12 }}>(shared across both portions)</span></label>
              <ProjectPicker
                value={form.client_name}
                onChange={(n) => setForm(f => ({ ...f, client_name: n, custom_client_name: '' }))}
                activeNames={activeProjects}
                inactiveNames={inactiveProjects}
                onAdd={addProject}
                placeholder="— Select client / project —"
                style={suggestedSplit && form.client_name === suggestedSplit.client_name ? SUGGESTED_STYLE : undefined}
              />
            </div>
          )}

          {/* SPLIT MODE — portion cards */}
          {isSplit && (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              {PORTION_TYPES.map(t => {
                const p = portions[t.key]
                const portionCats = t.key === 'yk' || t.key === 'bk'
                  ? categories.filter(c => c.needs_shareholder_tag)
                  : categories
                const portionSubs = allSubcats.filter(s => s.category_id === p.category_id)
                const isActive = (parseFloat(p.amount) || 0) > 0
                // For incoming portions, the category is auto-resolved (Client Payment / Reimbursement)
                // and the UI doesn't need a category dropdown — just amount + invoice number.
                const isIncomingPortion = direction === 'in'
                return (
                  <div key={t.key} style={{
                    border: `0.5px solid ${isActive ? '#9ca3af' : '#e5e7eb'}`,
                    borderLeft: `3px solid ${isActive ? t.accent : '#e5e7eb'}`,
                    borderRadius: 4,
                    padding: 10,
                    opacity: isActive ? 1 : 0.7,
                  }}>
                    <div style={{ fontSize: 12, fontWeight: 500, color: t.accent, marginBottom: 6 }}>
                      {t.label}
                    </div>
                    <label style={{ fontSize: 11, color: '#6b7280' }}>Amount (€)</label>
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      placeholder="0.00"
                      value={p.amount}
                      onChange={(e) => updatePortion(t.key, { amount: e.target.value })}
                      className="form-input"
                      style={{ marginBottom: 6,
                        ...(suggestedSplit?.[t.key] && p.amount === String(suggestedSplit[t.key].amount) ? SUGGESTED_STYLE : {}) }}
                    />

                    {/* INCOMING refund split: details text for the company
                        refund; shareholder portions are fully implied. */}
                    {isIncomingPortion && isRefundSplit && t.key === 'company_refund' && (
                      <>
                        <label style={{ fontSize: 11, color: '#6b7280' }}>Refund details *</label>
                        <input
                          type="text"
                          placeholder="e.g. Flight ATH-MLO-ATH (8Y55CU) partial refund"
                          value={p.subcategory_name}
                          onChange={(e) => updatePortion(t.key, { subcategory_name: e.target.value })}
                          className="form-input"
                        />
                      </>
                    )}
                    {isIncomingPortion && isRefundSplit && t.shareholderCode && (
                      <small style={{ fontSize: 11, color: '#6b7280' }}>
                        Booked as Shareholder Funding · {t.shareholderCode}
                      </small>
                    )}

                    {/* INCOMING: just an invoice # field, no category dropdown */}
                    {isIncomingPortion && !isRefundSplit && (
                      <>
                        <label style={{ fontSize: 11, color: '#6b7280' }}>
                          Invoice #(s) <span style={{ color: '#9ca3af', fontWeight: 400 }}>(comma-separated for multiple)</span>
                        </label>
                        <input
                          type="text"
                          placeholder="INV-001 or INV-001, INV-002"
                          value={p.invoice_number}
                          onChange={(e) => updatePortion(t.key, { invoice_number: e.target.value })}
                          className="form-input"
                          style={suggestedSplit?.[t.key] && p.invoice_number === suggestedSplit[t.key].invoice_number ? SUGGESTED_STYLE : undefined}
                        />
                      </>
                    )}

                    {/* OUTGOING: full category + subcategory + per-portion client picker */}
                    {!isIncomingPortion && (
                      <>
                        <label style={{ fontSize: 11, color: '#6b7280' }}>Category *</label>
                        <select
                          value={p.category_id}
                          onChange={(e) => updatePortion(t.key, {
                            category_id: e.target.value,
                            subcategory_id: '', subcategory_name: '',
                          })}
                          className="form-input"
                          style={{ marginBottom: 6 }}
                        >
                          <option value="">— Select —</option>
                          {portionCats.map(c => (
                            <option key={c.id} value={c.id}>{c.name}</option>
                          ))}
                        </select>
                        {portionSubs.length > 0 && (
                          <>
                            <label style={{ fontSize: 11, color: '#6b7280' }}>Subcategory *</label>
                            <select
                              value={p.subcategory_id}
                              onChange={(e) => {
                                const sub = portionSubs.find(s => s.id === e.target.value)
                                updatePortion(t.key, {
                                  subcategory_id: e.target.value,
                                  subcategory_name: sub ? sub.name : '',
                                })
                              }}
                              className="form-input"
                              style={{ marginBottom: 6 }}
                            >
                              <option value="">— Select —</option>
                              {portionSubs.map(s => (
                                <option key={s.id} value={s.id}>{s.name}</option>
                              ))}
                            </select>
                          </>
                        )}
                        {/* Per-portion Traveler picker removed — traveler
                            assignment lives in the Travel Log's inline
                            → YK / → BK / Clear buttons (single source of
                            truth across the app). */}
                        {t.key === 'client' && isActive && (
                          <>
                            <label style={{ fontSize: 11, color: '#6b7280' }}>Client / project *</label>
                            <ProjectPicker
                              value={p.client_name}
                              onChange={(n) => updatePortion('client', { client_name: n, custom_client_name: '' })}
                              activeNames={activeProjects}
                              inactiveNames={inactiveProjects}
                              onAdd={addProject}
                              placeholder="— Select client / project —"
                              style={{ marginBottom: 4 }}
                            />
                          </>
                        )}
                      </>
                    )}
                  </div>
                )
              })}

              {/* Validation bar */}
              <div style={{
                gridColumn: '1 / -1',
                padding: '8px 12px',
                background: portionMatchesTotal ? '#d1fae5' : '#fef3c7',
                color: portionMatchesTotal ? '#065f46' : '#92400e',
                border: `1px solid ${portionMatchesTotal ? '#6ee7b7' : '#fcd34d'}`,
                borderRadius: 4,
                fontSize: 12,
                display: 'flex',
                justifyContent: 'space-between',
              }}>
                <span>Portions total: <strong>€{portionTotal.toFixed(2)}</strong></span>
                <span>{portionMatchesTotal
                  ? `matches bank transaction (€${bankAmount.toFixed(2)})`
                  : `does not match bank transaction (€${bankAmount.toFixed(2)})`}
                </span>
              </div>
            </div>
          )}

          {/* SINGLE MODE — only show if not in split mode */}
          {invoiceCandidates.length > 0 && (
            <div style={{
              margin: '0 0 10px', padding: '8px 12px', borderRadius: 4,
              background: '#f8fafc', border: '1px solid #cbd5e1', fontSize: 12, color: '#334155',
            }}>
              <strong>Open invoices {suggestion?.payerKnown ? 'for this payer' : '(payer not recognised, all clients)'}</strong>
              <span style={{ color: '#64748b' }}> · not yet paid · click to add or remove</span>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
                {invoiceCandidates.map(inv => {
                  const on = selectedInvoiceNumbers.includes(inv.number)
                  const exact = Math.abs(inv.amount - bankAmount) < 0.005
                  const cn = creditNoteText(inv)
                  return (
                    <button
                      type="button"
                      key={`${inv.client_id}|${inv.number}`}
                      onClick={() => toggleInvoiceCandidate(inv)}
                      title={(inv.issued ? `Issued ${dmy(inv.issued)}` : '') + (cn ? `\n${inv.cancelled ? 'CANCELLED by ' : ''}${cn}` : '')}
                      style={{
                        border: `1px solid ${inv.cancelled ? '#dc2626' : on ? '#1d4ed8' : exact ? '#16a34a' : '#cbd5e1'}`,
                        background: on ? (inv.cancelled ? '#fee2e2' : '#dbeafe') : inv.cancelled ? '#fef2f2' : 'white',
                        color: inv.cancelled ? '#991b1b' : on ? '#1d4ed8' : '#334155',
                        borderRadius: 4, padding: '3px 8px', fontSize: 12, cursor: 'pointer',
                        fontWeight: on ? 600 : 400,
                      }}
                    >
                      {on ? '✓ ' : ''}{inv.number} · {inv.client_name} · {inv.kind === 'payment' ? 'fee' : 'expenses'} · €{inv.amount.toFixed(2)}
                      {inv.cancelled && ` · ⚠ CANCELLED by ${cn}`}
                      {!inv.cancelled && cn && ` (after ${cn})`}
                    </button>
                  )
                })}
              </div>
              <div style={{ marginTop: 6, color: Math.abs(selectedCandidatesTotal - bankAmount) < 0.005 ? '#15803d' : '#92400e' }}>
                Selected: €{selectedCandidatesTotal.toFixed(2)} of €{bankAmount.toFixed(2)} received
                {selectedCandidates.length > 0 && Math.abs(selectedCandidatesTotal - bankAmount) < 0.005 ? ' ✓ matches' : ''}
                {new Set(selectedCandidates.map(c => c.client_id)).size > 1 &&
                  ' · ⚠ invoices from different projects: one transfer records one project'}
              </div>
              {selectedCandidates.some(c => c.cancelled) && (
                <div style={{ marginTop: 6, color: '#991b1b', fontWeight: 600 }}>
                  {OVERPAY_WARNING(selectedCandidates.filter(c => c.cancelled))}
                </div>
              )}
            </div>
          )}
          {activeSuggestion?.invoiceMatch && (
            <div style={{
              margin: '0 0 10px', padding: '8px 12px', borderRadius: 4,
              background: '#eff6ff', border: '1px solid #93c5fd',
              color: '#1d4ed8', fontSize: 12,
            }}>
              <strong>Suggested invoice{activeSuggestion.invoiceMatch.invoices.length > 1 ? 's' : ''}</strong> (shown
              in blue), matched on {activeSuggestion.invoiceMatch.how}:
              <ul style={{ margin: '4px 0 0 18px', padding: 0 }}>
                {activeSuggestion.invoiceMatch.invoices.map(i => (
                  <li key={i.number}>
                    {i.number} · {i.client_name} · {i.kind === 'payment' ? 'fee' : 'expenses'} · €{i.amount.toFixed(2)}
                    {i.issued ? ` · issued ${i.issued.split('-').reverse().join('/')}` : ''}
                    {i.cancelled && <strong style={{ color: '#991b1b' }}> · CANCELLED by {creditNoteText(i)}</strong>}
                  </li>
                ))}
              </ul>
              {activeSuggestion.invoiceMatch.invoices.some(i => i.cancelled) && (
                <div style={{ marginTop: 6, color: '#991b1b', fontWeight: 600 }}>
                  {OVERPAY_WARNING(activeSuggestion.invoiceMatch.invoices.filter(i => i.cancelled))}
                </div>
              )}
              {activeSuggestion.invoiceMatch.alternatives.length > 0 && (
                <div style={{ marginTop: 6, color: '#92400e' }}>
                  ⚠ The same amount also fits: {activeSuggestion.invoiceMatch.alternatives
                    .map(a => a.map(i => `${i.number} (${i.client_name})`).join(' + ')).join('; ')}.
                  Check the remittance and change the project / invoice # if needed.
                </div>
              )}
              <div style={{ marginTop: 6 }}>Check it, change it if it is wrong, then save. The invoice is marked paid only when you save.</div>
            </div>
          )}
          {!isSplit && activeSuggestion && !activeSuggestion.invoiceMatch && (categoryIsSuggested || subcategoryIsSuggested) && (
            <div style={{
              margin: '0 0 10px', padding: '8px 12px', borderRadius: 4,
              background: '#eff6ff', border: '1px solid #93c5fd',
              color: '#1d4ed8', fontSize: 12,
            }}>
              <strong>Suggested category</strong> (shown in blue), {activeSuggestion.date
                ? <>taken from the last payment to this payee on {activeSuggestion.date.split('-').reverse().join('/')}
                    {activeSuggestion.reference_number ? ` (${activeSuggestion.reference_number})` : ''}.</>
                : <>by the {activeSuggestion.matchedOn}.</>}
              {' '}Check it, change it if it is wrong, then save.
            </div>
          )}
          {!isSplit && (
          <div className="form-group">
            <label>Category *</label>
            <select
              value={form.category_id}
              onChange={(e) => setForm({ ...form, category_id: e.target.value })}
              className="form-input"
              style={categoryIsSuggested ? SUGGESTED_STYLE : undefined}
            >
              <option value="">— Select category —</option>
              {categories.map(c => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </select>
          </div>
          )}

          {/* Project picker for Client Payment / Client Reimbursement —
              this company's projects only, no "Other". */}
          {!isSplit && isProjectCategory && (
            <div className="form-group">
              <label>Project *</label>
              <ProjectPicker
                value={form.subcategory_name}
                onChange={handleProjectChange}
                activeNames={activeProjects}
                inactiveNames={inactiveProjects}
                onAdd={addProject}
                placeholder="— Select project —"
                style={subcategoryIsSuggested && form.subcategory_name ? SUGGESTED_STYLE : undefined}
              />
            </div>
          )}

          {/* Subcategory (when category has any) */}
          {!isSplit && !isProjectCategory && subcategories.length > 0 && (
            <div className="form-group">
              <label>Subcategory *</label>
              <select
                value={form.subcategory_id}
                onChange={(e) => handleSubcategoryChange(e.target.value)}
                className="form-input"
                style={subcategoryIsSuggested && form.subcategory_id ? SUGGESTED_STYLE : undefined}
              >
                <option value="">— Select subcategory —</option>
                {subcategories.map(s => (
                  <option key={s.id} value={s.id}>{s.name}</option>
                ))}
              </select>
              {/* Dynamic subcategory (e.g. "Supplier Refunds → [Dynamic - learned
                  from data]") — show a free-text input so the user can type the
                  actual value (supplier name, etc.). The typed value is stored
                  in subcategory_name; subcategory_id keeps pointing at the
                  placeholder row so re-edit still selects the right option. */}
              {subcategoryIsDynamic && (
                <div style={{ marginTop: 8 }}>
                  <input
                    type="text"
                    placeholder="Type the supplier (or other) name…"
                    // If the saved value is just the placeholder text (e.g.
                    // the row was saved before this fix and never given a
                    // real supplier name), render the input empty so the
                    // user can type cleanly.
                    value={form.subcategory_name === selectedSubcategory?.name ? '' : form.subcategory_name}
                    onChange={(e) => setForm(f => ({ ...f, subcategory_name: e.target.value }))}
                    className="form-input"
                    autoFocus
                  />
                  <small style={{ color: '#6b7280', fontSize: 12, marginTop: 4, display: 'block' }}>
                    Free-text — typically the supplier name (e.g. "EAC Cyprus").
                    The list of past values is remembered for future autocomplete.
                  </small>
                </div>
              )}
              {/* Heads-up: auto-create the matching Intercompany Funding leg
                  when the user picks a "Payment Made on Behalf of …" subcategory
                  AND the current company is the funding side AND there's no
                  pre-existing link to preserve. */}
              {(() => {
                const pair = PAYMENT_ON_BEHALF_PAIRS.find(
                  p => p.fromCompany === companyName && p.fromSubcategory === form.subcategory_name
                )
                if (!pair) return null
                if (existingExpense?.linked_expense_id) return null
                return (
                  <div style={{
                    marginTop: 8, padding: '8px 10px',
                    background: '#eff6ff', border: '1px solid #bfdbfe',
                    borderRadius: 4, fontSize: 12, color: '#1e40af',
                  }}>
                    💡 On save, a matching <strong>Intercompany Funding</strong> entry
                    will be auto-created on <strong>{pair.toCompany}</strong>'s
                    Current Account and linked to this row.
                  </div>
                )
              })()}
            </div>
          )}

          {/* Invoice number(s) — shown ONLY for incoming Client Payment or Client
              Reimbursement in single mode. Free-text, supports comma-separated
              values when one transfer settles multiple invoices of same category. */}
          {!isSplit && direction === 'in' && (() => {
            const selectedCat = categories.find(c => c.id === form.category_id)
            const needsInvoice = selectedCat && (
              selectedCat.name === 'Client Payment' || selectedCat.name === 'Client Reimbursement'
            )
            if (!needsInvoice) return null
            return (
              <div className="form-group">
                <label>
                  Invoice #(s) <span style={{ fontWeight: 400, color: '#6b7280', fontSize: 12 }}>(comma-separated for multiple)</span>
                </label>
                <input
                  type="text"
                  placeholder="INV-001 or INV-001, INV-002"
                  value={form.invoice_number}
                  onChange={(e) => setForm({ ...form, invoice_number: e.target.value })}
                  className="form-input"
                  style={activeSuggestion?.invoice_number && !suggestedSplit &&
                    form.invoice_number === activeSuggestion.invoice_number ? SUGGESTED_STYLE : undefined}
                />
              </div>
            )
          })()}

          {/* Shareholder tag — visible for:
              • categories with needs_shareholder_tag = TRUE (required, e.g.
                Personal Expenses of Shareholders)
              • Travel Expenses (sub_ref_series = 'T') — OPTIONAL, lets the
                user route the trip to the right person's Travel Log section.
              Leaving it blank means "company travel, not shareholder-specific".  */}
          {/* Shareholder picker — REQUIRED only for Personal Expenses of
              Shareholders. Travel Expenses do NOT show a picker here:
              traveler assignment lives in the Travel Log's inline
              → YK / → BK / Clear buttons (single source of truth). */}
          {!isSplit && selectedCategory?.needs_shareholder_tag && (
            <div className="form-group">
              <label>Shareholder *</label>
              <select
                value={form.shareholder_code}
                onChange={(e) => setForm({ ...form, shareholder_code: e.target.value })}
                className="form-input"
              >
                <option value="">— Select shareholder —</option>
                <option value="YK">YK</option>
                <option value="BK">BK</option>
              </select>
            </div>
          )}

          {/* Expected Travel Month — decouples payment month from trip month.
              Flight paid in January for May trip → set 2026-05 here → the
              expense surfaces in May's Travel Log instead of January's.
              Blank = use payment month.
              Visible when:
                • Single mode: only when category is Travel Expenses
                • Split mode: when ANY portion's category is Travel Expenses
                  (gets stamped on every portion of the split). */}
          {(() => {
            const singleIsTravel = !isSplit && selectedCategory?.sub_ref_series === 'T'
            const splitHasTravel = isSplit && Object.values(portions).some(p => {
              if (!p.category_id) return false
              const cat = categories.find(c => c.id === p.category_id)
              return cat?.sub_ref_series === 'T'
            })
            if (!singleIsTravel && !splitHasTravel) return null
            return (
              <div className="form-group">
                <label>
                  Expected Travel Month(s) <span style={{ fontWeight: 400, color: '#6b7280', fontSize: 12 }}>(optional — pick one or more future months this payment is for; shows as badges on the Travel Log row)</span>
                </label>
                <MonthMultiSelect
                  value={form.expected_travel_month}
                  onChange={(v) => setForm({ ...form, expected_travel_month: v })}
                />
              </div>
            )
          })()}

          {/* Vendor */}
          <div className="form-group">
            <label>Vendor *</label>
            <input
              type="text"
              value={form.vendor}
              onChange={(e) => setForm({ ...form, vendor: e.target.value })}
              className="form-input"
              placeholder="Vendor / counterparty name (type to see past vendors)"
              list="finalize-vendor-suggestions"
              autoComplete="off"
            />
            <datalist id="finalize-vendor-suggestions">
              {vendorSuggestions.map(v => <option key={v} value={v} />)}
            </datalist>
            {vendorSuggestions.length > 0 && (
              <small style={{ color: '#6b7280', fontSize: 11 }}>
                {vendorSuggestions.length} known vendor{vendorSuggestions.length === 1 ? '' : 's'} for this company.
              </small>
            )}
          </div>

          {/* Description */}
          <div className="form-group">
            <label>Description (optional)</label>
            <input
              type="text"
              value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
              className="form-input"
              placeholder={
                form.vendor && descriptionSuggestions.length > 0
                  ? `Suggestions from past ${form.vendor.trim()} entries — type or pick`
                  : 'Notes or extra detail (type to see past descriptions)'
              }
              list="finalize-description-suggestions"
              autoComplete="off"
            />
            <datalist id="finalize-description-suggestions">
              {descriptionSuggestions.map(d => <option key={d} value={d} />)}
            </datalist>
            {descriptionSuggestions.length > 0 && (
              <small style={{ color: '#6b7280', fontSize: 11 }}>
                {(() => {
                  const currentVendor = (form.vendor || '').trim().toLowerCase()
                  const scoped = currentVendor && vendorDescriptionPairs.some(r => (r.vendor || '').trim().toLowerCase() === currentVendor)
                  return scoped
                    ? `${descriptionSuggestions.length} past description${descriptionSuggestions.length === 1 ? '' : 's'} used with "${form.vendor.trim()}".`
                    : `${descriptionSuggestions.length} known description${descriptionSuggestions.length === 1 ? '' : 's'} from all expenses.`
                })()}
              </small>
            )}
          </div>

          {/* Reimbursable flag — outgoing only */}
          {!isSplit && direction === 'out' && (
            <div className="form-group">
              <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <input
                  type="checkbox"
                  checked={form.is_reimbursable}
                  onChange={(e) => setForm({
                    ...form,
                    is_reimbursable: e.target.checked,
                    // Clear client fields when unchecking
                    client_name: e.target.checked ? form.client_name : '',
                    custom_client_name: e.target.checked ? form.custom_client_name : '',
                  })}
                />
                Mark as Reimbursable (assigns R sub-reference, overrides category default)
              </label>
            </div>
          )}

          {/* Client/Project picker — only when reimbursable is checked */}
          {!isSplit && form.is_reimbursable && (
            <div className="form-group" style={{
              background: '#fef3c7', border: '1px solid #fcd34d',
              borderRadius: 4, padding: 12
            }}>
              <label>Client / Project *</label>
              <ProjectPicker
                value={form.client_name}
                onChange={(n) => setForm(f => ({ ...f, client_name: n, custom_client_name: '' }))}
                activeNames={activeProjects}
                inactiveNames={inactiveProjects}
                onAdd={addProject}
                placeholder="— Select client / project —"
              />
              <small style={{ color: '#92400e', fontSize: 12, marginTop: 4, display: 'block' }}>
                This expense will be recoverable from the selected client.
                When they pay back, you'll match it under <strong>Client Reimbursement (incoming)</strong>.
              </small>
            </div>
          )}

          {/* Sub-reference preview / manual entry */}
          {!isSplit && subRefSeries && !subRefIsManual && (
            <div className="form-group">
              <label>Sub-reference (auto)</label>
              <div style={{
                fontFamily: 'monospace', padding: 8,
                background: '#f0f9ff', border: '1px solid #bae6fd',
                borderRadius: 4, color: '#075985'
              }}>
                {subRefSeries}{parseISODate(transaction.transaction_date).month}/?
                <span style={{ marginLeft: 8, color: '#0369a1', fontSize: 12 }}>
                  (sequence assigned on save)
                </span>
              </div>
            </div>
          )}

          {!isSplit && subRefIsManual && (
            <div className="form-group">
              <label>Sub-reference (manual entry for Salaries/Contributions) *</label>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <span style={{ fontFamily: 'monospace', fontSize: 16 }}>S</span>
                <input
                  type="number"
                  min={1} max={12}
                  placeholder="month"
                  value={form.manual_sub_ref_month}
                  onChange={(e) => setForm({ ...form, manual_sub_ref_month: e.target.value })}
                  className="form-input"
                  style={{ width: 80 }}
                />
                <span style={{ fontFamily: 'monospace', fontSize: 16 }}>/</span>
                <input
                  type="number"
                  min={1}
                  placeholder="seq"
                  value={form.manual_sub_ref_seq}
                  onChange={(e) => setForm({ ...form, manual_sub_ref_seq: e.target.value })}
                  className="form-input"
                  style={{ width: 100 }}
                />
              </div>
              <small style={{ color: '#6b7280', fontSize: 12 }}>
                The sub-ref month can be any month (not bound to dashboard selection) —
                reflects the accounting/work period, not necessarily the payment month.
              </small>

              {/* Additional sub-refs — one bank transfer covering multiple payees.
                  Each row is its own (month, seq) pair; the series is always S.
                  Stored on save as a comma-separated token list in
                  expenses.additional_sub_refs (e.g. "S3/5,S3/6" or "S12/1,S1/1"). */}
              {form.additional_sub_refs.length > 0 && (
                <div style={{
                  marginTop: 12, padding: 10,
                  background: '#fafafa', border: '1px solid #e5e7eb', borderRadius: 4,
                }}>
                  <div style={{ fontSize: 12, color: '#374151', fontWeight: 600, marginBottom: 6 }}>
                    Additional payees in the same transfer:
                  </div>
                  {form.additional_sub_refs.map((r, idx) => (
                    <div key={idx} style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6 }}>
                      <span style={{ fontFamily: 'monospace', fontSize: 16 }}>S</span>
                      <input
                        type="number"
                        min={1} max={12}
                        placeholder="month"
                        value={r.month}
                        onChange={(e) => {
                          const next = [...form.additional_sub_refs]
                          next[idx] = { ...next[idx], month: e.target.value }
                          setForm({ ...form, additional_sub_refs: next })
                        }}
                        className="form-input"
                        style={{ width: 80 }}
                      />
                      <span style={{ fontFamily: 'monospace', fontSize: 16 }}>/</span>
                      <input
                        type="number"
                        min={1}
                        placeholder="seq"
                        value={r.seq}
                        onChange={(e) => {
                          const next = [...form.additional_sub_refs]
                          next[idx] = { ...next[idx], seq: e.target.value }
                          setForm({ ...form, additional_sub_refs: next })
                        }}
                        className="form-input"
                        style={{ width: 100 }}
                      />
                      <button
                        type="button"
                        onClick={() => {
                          const next = form.additional_sub_refs.filter((_, i) => i !== idx)
                          setForm({ ...form, additional_sub_refs: next })
                        }}
                        style={{
                          padding: '4px 10px', background: '#fee2e2', color: '#991b1b',
                          border: '1px solid #fca5a5', borderRadius: 4, cursor: 'pointer',
                          fontSize: 12,
                        }}
                      >
                        Remove
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <button
                type="button"
                onClick={() => setForm({
                  ...form,
                  additional_sub_refs: [
                    ...form.additional_sub_refs,
                    { month: '', seq: '' },
                  ],
                })}
                style={{
                  marginTop: 8, padding: '6px 12px',
                  background: '#eff6ff', color: '#1e40af',
                  border: '1px solid #bfdbfe', borderRadius: 4,
                  cursor: 'pointer', fontSize: 13,
                }}
              >
                + Add another payroll sub-reference
              </button>
              <small style={{ display: 'block', marginTop: 4, color: '#6b7280', fontSize: 12 }}>
                Use this when one transfer paid more than one payee (e.g. payroll for
                two employees, or year-end transfer covering Dec and Jan).
              </small>
            </div>
          )}
        </div>

        <div className="modal-footer">
          <button onClick={onClose} className="btn-secondary" disabled={loading}>
            Cancel
          </button>
          {(() => {
            const hasUnack = duplicatesChecked && duplicates.length > 0 && !duplicatesAcknowledged
            const hasAck   = duplicatesChecked && duplicates.length > 0 && duplicatesAcknowledged
            const dangerStyle = (hasUnack || hasAck)
              ? { background: '#dc2626', borderColor: '#dc2626' }
              : undefined
            let label
            if (loading) {
              label = '💾 Saving...'
            } else if (hasUnack) {
              label = '⚠ Duplicate detected — review above'
            } else if (hasAck) {
              label = 'Save anyway →'
            } else if (isEditMode) {
              label = '💾 Save Changes'
            } else if (isSplit) {
              label = `✓ Finalize & Create ${PORTION_TYPES.filter(t => (parseFloat(portions[t.key].amount) || 0) > 0).length} Expenses`
            } else {
              label = '✓ Finalize & Create Expense'
            }
            return (
              <button
                onClick={handleSave}
                className="button"
                style={dangerStyle}
                disabled={loading || !!loadError}
                title={hasUnack ? 'Scroll up — possible duplicate found. Click "Save anyway →" in the banner to override.' : undefined}
              >
                {label}
              </button>
            )
          })()}
        </div>
      </div>
    </div>
  )
}

// =============================================================
// DuplicateBanner — same structure as Add Expense's banner:
// rich side-by-side comparison cards with strength tags
// =============================================================
function DuplicateBanner({ duplicates, currentEntry, onAcknowledge, onCancel }) {
  const fmt = (n) => `€${Number(n || 0).toFixed(2)}`
  const fmtDate = (iso) => {
    if (!iso) return '—'
    const [y, m, d] = iso.split('-')
    return `${d}/${m}/${y}`
  }
  return (
    <div style={{
      background: '#fef3c7', border: '1px solid #fcd34d',
      borderRadius: 4, padding: 12, marginBottom: 12,
    }}>
      <div style={{ fontWeight: 600, color: '#92400e', marginBottom: 4 }}>
        ⚠ Possible duplicate{duplicates.length > 1 ? 's' : ''} detected
      </div>
      <div style={{ fontSize: 12, color: '#78350f', marginBottom: 10 }}>
        Found {duplicates.length} potential {duplicates.length > 1 ? 'matches' : 'match'} within ±7 days / ±€0.50.
        Strength tags:{' '}
        <span style={{ color: '#991b1b', fontWeight: 600 }}>strong</span> = same date + amount + similar vendor,{' '}
        <span style={{ color: '#9a3412', fontWeight: 600 }}>medium</span> = same date + amount,{' '}
        <span style={{ color: '#854d0e', fontWeight: 600 }}>weak</span> = close but not exact.
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
        {/* "You're entering" card */}
        <div style={{
          background: 'white', border: '1px dashed #d97706',
          borderRadius: 4, padding: 10,
        }}>
          <div style={{ fontSize: 11, fontWeight: 600, color: '#d97706', marginBottom: 4, textTransform: 'uppercase', letterSpacing: 0.5 }}>
            You're saving · {currentEntry.source}
          </div>
          <div style={{
            display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: 8,
            marginBottom: 8, paddingBottom: 8, borderBottom: '1px dashed #e5e7eb',
          }}>
            <span style={{ fontSize: 16, fontWeight: 700, color: '#1f2937' }}>{fmt(currentEntry.amount)}</span>
            <span style={{ fontSize: 12, color: '#6b7280' }}>· {fmtDate(currentEntry.date)}</span>
          </div>
          <DetailRow label="Vendor"     value={currentEntry.vendor} />
          <DetailRow label="Account"    value={currentEntry.accountLabel} />
          {(currentEntry.category || currentEntry.subcategory) && (
            <DetailRow label="Category" value={[currentEntry.category, currentEntry.subcategory].filter(Boolean).join(' → ')} />
          )}
          {currentEntry.isReimbursable && (
            <DetailRow label="Reimb" value={currentEntry.clientName ? `Yes · ${currentEntry.clientName}` : 'Yes'} />
          )}
          {currentEntry.shareholderCode && <DetailRow label="Shareholder" value={currentEntry.shareholderCode} />}
        </div>

        {/* Matches list */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 360, overflowY: 'auto' }}>
          {duplicates.map((d, i) => {
            const ss = {
              strong: { bg: '#fecaca', fg: '#991b1b', label: 'Strong match' },
              medium: { bg: '#fed7aa', fg: '#9a3412', label: 'Medium · different vendor' },
              weak:   { bg: '#fef3c7', fg: '#854d0e', label: 'Weak · close but not exact' },
            }[d.strength] || { bg: '#fef3c7', fg: '#854d0e', label: 'Match' }
            const refStr = d.referenceNumber ? `${d.referenceNumber}${d.subRef ? ` · ${d.subRef}` : ''}` : null
            return (
              <div key={i} style={{
                background: 'white',
                border: `1px solid ${d.strength === 'strong' ? '#fca5a5' : d.strength === 'medium' ? '#fdba74' : '#fcd34d'}`,
                borderLeft: `4px solid ${ss.fg}`,
                borderRadius: 4, padding: 10,
              }}>
                <div style={{
                  display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                  marginBottom: 4, gap: 8,
                }}>
                  <div style={{
                    fontSize: 11, fontWeight: 600, textTransform: 'uppercase', letterSpacing: 0.5,
                    color: d.type === 'bank' ? '#1e40af'
                         : d.type === 'split-group' ? '#7c2d12'
                         : (d.accountLabel === 'Cash' ? '#0c4a6e' : '#7c2d12'),
                  }}>
                    {d.type === 'bank'
                      ? `🏦 Bank tx · ${d.accountLabel}${d.unfinalized ? ' · still pending' : ''}`
                      : d.type === 'split-group'
                        ? `🔀 Split group · ${d.portionCount} portions · ${d.source}`
                        : `📋 Expense · ${d.source}${d.isSplit ? ` · Split ${d.splitPortion}` : ''}`}
                  </div>
                  <span style={{
                    background: ss.bg, color: ss.fg,
                    fontSize: 10, fontWeight: 700, padding: '2px 8px', borderRadius: 999,
                    whiteSpace: 'nowrap', textTransform: 'uppercase', letterSpacing: 0.3,
                  }}>
                    {ss.label}
                  </span>
                </div>
                <div style={{
                  display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: 8,
                  marginBottom: 8, paddingBottom: 8, borderBottom: '1px dashed #e5e7eb',
                }}>
                  {refStr && (
                    <span style={{ fontFamily: 'monospace', fontSize: 14, fontWeight: 700, color: '#1f2937' }}>{refStr}</span>
                  )}
                  <span style={{ fontSize: 16, fontWeight: 700, color: '#1f2937' }}>{fmt(d.amount)}</span>
                  <span style={{ fontSize: 12, color: '#6b7280' }}>· {fmtDate(d.date)}</span>
                </div>
                <DetailRow label="Vendor"  value={d.vendor} />
                <DetailRow label="Account" value={d.accountLabel} />
                {d.source && <DetailRow label="Source" value={d.source} />}
                {(d.category || d.subcategory) && (
                  <DetailRow label="Category" value={[d.category, d.subcategory].filter(Boolean).join(' → ')} />
                )}
                {d.isReimbursable && <DetailRow label="Reimb" value={d.clientName ? `Yes · ${d.clientName}` : 'Yes'} />}
                {d.shareholderCode && <DetailRow label="Shareholder" value={d.shareholderCode} />}
                {d.status && <DetailRow label="Status" value={d.status} />}

                {d.type === 'split-group' && d.portionsBreakdown && (
                  <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1px dashed #e5e7eb' }}>
                    <div style={{ fontSize: 11, color: '#6b7280', fontWeight: 600, marginBottom: 4 }}>
                      Portion breakdown ({d.portionCount} parts totaling {fmt(d.amount)}):
                    </div>
                    {d.portionsBreakdown.map((p, idx) => (
                      <div key={idx} style={{
                        fontSize: 11, color: '#374151', marginBottom: 2,
                        display: 'flex', justifyContent: 'space-between', gap: 4,
                      }}>
                        <span style={{ fontFamily: 'monospace' }}>
                          {p.ref || `Portion ${idx + 1}`}
                          {p.shareholder && <span style={{ color: '#3730a3', marginLeft: 4 }}>· {p.shareholder}</span>}
                          {p.reimbursable && <span style={{ color: '#7c2d12', marginLeft: 4 }}>· Reimb</span>}
                        </span>
                        <span>
                          {[p.category, p.subcategory].filter(Boolean).join(' → ')}{' '}
                          <strong>{fmt(p.amount)}</strong>
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </div>

      <div style={{ marginTop: 12, display: 'flex', gap: 8 }}>
        <button
          onClick={onAcknowledge}
          className="button"
          style={{ background: '#dc2626', borderColor: '#dc2626' }}
        >
          Save anyway →
        </button>
        <button onClick={onCancel} className="btn-secondary">
          Cancel — let me review
        </button>
      </div>
    </div>
  )
}

function DetailRow({ label, value }) {
  return (
    <div style={{ display: 'flex', fontSize: 12, lineHeight: 1.5 }}>
      <div style={{ width: 90, color: '#6b7280', flexShrink: 0 }}>{label}</div>
      <div style={{ color: '#1f2937', fontWeight: 500, wordBreak: 'break-word' }}>
        {value || '—'}
      </div>
    </div>
  )
}
