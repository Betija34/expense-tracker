import { useState, useEffect, Fragment } from 'react'
import { supabase } from '../../supabaseClient'
import { nextMainRefSeq, buildMainRef } from '../../lib/refUtils'
import { EditTransaction } from './EditTransaction'
import { FinalizeTransaction } from './FinalizeTransaction'
import { useConfirm } from '../../lib/useConfirm'
import { useIsCurrentPeriodLocked } from '../../lib/useIsCurrentPeriodLocked'
import { buildCategorySuggester } from '../../lib/categorySuggest'
import { LinkTransferFlow } from '../LinkInterCompany/LinkTransferFlow'

// Transfer categories whose two legs are linked (inter-company and
// current account ↔ Mastercard). After finalizing one of these, the link
// window opens straight away.
const LINKED_TRANSFER_CATEGORIES = new Set([
  'Transfers to Connected Accounts',
  'Intercompany Funding',
  'Movement Between Accounts',
  'Movement Between Accounts (in)',
])
import './BankParser.css'

// Helper: build a [start, nextMonthStart) date range so we can filter
// bank_transactions by transaction_date to scope to the selected period.
function monthRange(month, year) {
  const start = `${year}-${String(month).padStart(2, '0')}-01`
  const nextMonth = month === 12 ? 1 : month + 1
  const nextYear = month === 12 ? year + 1 : year
  const nextStart = `${nextYear}-${String(nextMonth).padStart(2, '0')}-01`
  return { start, nextStart }
}

export function TransactionTable({ selectedCompany, selectedMonth, selectedYear, onStatusChange, refreshTrigger }) {
  const [transactions, setTransactions] = useState([])
  const [companyId, setCompanyId] = useState(null)
  const [loading, setLoading] = useState(false)
  const [selectedTransactions, setSelectedTransactions] = useState(new Set())
  const [filterStatus, setFilterStatus] = useState('all') // 'all', 'matched', 'unmatched'
  // 'date' (as imported) or 'category' (grouped). Remembered in this browser.
  const [groupBy, setGroupByState] = useState(() => {
    try { return localStorage.getItem('bankParserGroupBy') || 'date' } catch { return 'date' }
  })
  // Show one account only ('' = all accounts). Reset when company/month changes.
  const [accountFilter, setAccountFilter] = useState('')
  useEffect(() => { setAccountFilter('') }, [selectedCompany, selectedMonth, selectedYear])
  // One category to look at (with the "No suggestion yet" rows after it).
  const [focusCategory, setFocusCategory] = useState('')
  const setGroupBy = (v) => {
    setGroupByState(v)
    setFocusCategory('')
    try { localStorage.setItem('bankParserGroupBy', v) } catch { /* storage unavailable */ }
  }
  const [editingTransaction, setEditingTransaction] = useState(null)
  const [finalizingTransaction, setFinalizingTransaction] = useState(null)
  const [recategorizing, setRecategorizing] = useState(null) // { transaction, expense }
  const [expensesMap, setExpensesMap] = useState(new Map()) // bank_tx_id → [linked expenses]
  // Category auto-suggest: pending bank_tx_id → suggestion (see lib/categorySuggest.js).
  // Read-only pre-fill shown in blue; nothing is saved until the user saves Finalize.
  const [suggestionsMap, setSuggestionsMap] = useState(new Map())
  // Transfer just finalized → link window for its other leg.
  const [linkingTransfer, setLinkingTransfer] = useState(null)
  const offerTransferLink = async (res) => {
    if (!res?.expenseId) return
    const { data: exp } = await supabase
      .from('expenses')
      .select('id, reference_number, vendor, description, amount, date, direction, company_id, account_id, linked_expense_id, subcategory_name, accounts(name), expense_categories(name)')
      .eq('id', res.expenseId)
      .maybeSingle()
    // "Payment Made on Behalf of ..." gets its other leg created and linked
    // automatically (lib/paymentOnBehalf.js), with no bank line on the other
    // side, so there is nothing to link by hand.
    if (/on behalf/i.test(exp?.subcategory_name || '')) return
    if (exp && !exp.linked_expense_id && LINKED_TRANSFER_CATEGORIES.has(exp.expense_categories?.name)) {
      setLinkingTransfer(exp)
    }
  }
  const [uncategorizedIds, setUncategorizedIds] = useState({ out: null, in: null })
  const [bulkApproving, setBulkApproving] = useState(false)
  const [bulkDeleting, setBulkDeleting] = useState(false)
  // React-based confirm dialog — bypasses Firefox's window.confirm()
  // suppression. See useConfirm.js + ConfirmModal.jsx for details.
  const { confirm, confirmModal } = useConfirm()
  // Period lock — blocks deletes/approvals when current top-bar period is
  // closed. Currently scoped to selectedMonth/Year (the parser is itself
  // month-scoped), so all rows shown match the lock check.
  const isLocked = useIsCurrentPeriodLocked()
  const lockAlert = (label) => {
    alert(`🔒 Period locked for ${selectedCompany} · ${String(selectedMonth).padStart(2,'0')}/${selectedYear}.\n\nCannot ${label} while the month is closed. Unlock via the Monthly Checklist tab.`)
  }

  // Load the Uncategorized category ids once (for the Bulk Approve workflow)
  useEffect(() => {
    const loadUncategorized = async () => {
      const { data, error } = await supabase
        .from('expense_categories')
        .select('id, name, direction')
        .in('name', ['Uncategorized', 'Uncategorized (in)'])
      if (error) {
        console.error('Failed to load Uncategorized categories:', error)
        return
      }
      const map = { out: null, in: null }
      for (const r of (data || [])) {
        map[r.direction] = r.id
      }
      setUncategorizedIds(map)
    }
    loadUncategorized()
  }, [])

  useEffect(() => {
    if (selectedCompany && selectedMonth && selectedYear) {
      loadTransactions()
    }
  }, [selectedCompany, selectedMonth, selectedYear, refreshTrigger])

  const loadTransactions = async () => {
    try {
      setLoading(true)

      // Get company ID
      const { data: company } = await supabase
        .from('companies')
        .select('id')
        .eq('name', selectedCompany)
        .single()

      if (!company) {
        setTransactions([])
        setCompanyId(null)
        setLoading(false)
        return
      }
      setCompanyId(company.id)

      // Query transactions for this company SCOPED TO THE SELECTED MONTH/YEAR.
      // Without this filter, switching the top-bar Month would show transactions
      // from every month (e.g. January transactions visible under May).
      const { start, nextStart } = monthRange(selectedMonth, selectedYear)
      const { data, error } = await supabase
        .from('bank_transactions')
        .select('*, accounts(name)')
        .eq('company_id', company.id)
        .gte('transaction_date', start)
        .lt('transaction_date', nextStart)
        .order('transaction_date', { ascending: false })

      if (error) throw error
      setTransactions(data || [])

      // Category suggestions for the PENDING rows. A failure here must never
      // block the parser, so it is caught and simply shows no suggestions.
      try {
        const pending = (data || []).filter(t => t.status !== 'matched')
        if (pending.length > 0) {
          const suggest = await buildCategorySuggester(company.id)
          const sMap = new Map()
          for (const t of pending) {
            const s = suggest(t)
            if (s) sMap.set(t.id, s)
          }
          setSuggestionsMap(sMap)
        } else {
          setSuggestionsMap(new Map())
        }
      } catch (sugErr) {
        console.error('Category suggestions failed:', sugErr)
        setSuggestionsMap(new Map())
      }

      // Also load linked expense refs for finalized transactions
      const finalizedIds = (data || []).filter(t => t.status === 'matched').map(t => t.id)
      if (finalizedIds.length > 0) {
        const { data: expData } = await supabase
          .from('expenses')
          .select(`
            id, bank_transaction_id, reference_number,
            main_ref_seq, sub_ref_series, sub_ref_month, sub_ref_seq,
            split_group_id, category_id, subcategory_name,
            expense_categories(name)
          `)
          .in('bank_transaction_id', finalizedIds)
          .order('main_ref_seq')
        const map = new Map()
        for (const e of (expData || [])) {
          if (!map.has(e.bank_transaction_id)) map.set(e.bank_transaction_id, [])
          map.get(e.bank_transaction_id).push(e)
        }
        setExpensesMap(map)
      } else {
        setExpensesMap(new Map())
      }
    } catch (err) {
      console.error('Error loading transactions:', err)
    } finally {
      setLoading(false)
    }
  }

  // Builds a "26/1/4 (T1/2)" style label — sub-ref shown in parens when present
  const formatExpenseRef = (e) => {
    const main = e.reference_number || ''
    if (e.sub_ref_series && e.sub_ref_month && e.sub_ref_seq) {
      return `${main} (${e.sub_ref_series}${e.sub_ref_month}/${e.sub_ref_seq})`
    }
    return main
  }

  // True if an expense was bulk-approved with the "Uncategorized" placeholder.
  // Such rows need real categorization (click ↻ to set category).
  const isUncategorized = (e) =>
    e.expense_categories?.name === 'Uncategorized' ||
    e.expense_categories?.name === 'Uncategorized (in)'

  // Renders the status cell for a transaction — for finalized, shows linked expense refs (+ sub-refs if present)
  const renderStatusCell = (transaction) => {
    if (transaction.status !== 'matched') return '⏳ Pending'
    const exps = expensesMap.get(transaction.id) || []
    if (exps.length === 0) return '✅ Finalized'

    const needsCategory = exps.some(isUncategorized)
    const needsCategoryChip = needsCategory && (
      <span style={{
        background: '#fef3c7', color: '#92400e',
        border: '1px solid #fcd34d',
        padding: '1px 6px', borderRadius: 999,
        fontSize: 10, fontWeight: 600,
        marginLeft: 4, whiteSpace: 'nowrap',
      }} title="This expense has a placeholder category — click ↻ to set a real category">
        Needs category
      </span>
    )

    if (exps.length === 1) {
      return (
        <span>
          {needsCategory ? '🟡' : '✅'} Finalized ·{' '}
          <span style={{ fontFamily: 'monospace', fontSize: 11, color: '#374151' }}>
            {formatExpenseRef(exps[0])}
          </span>
          {needsCategoryChip}
        </span>
      )
    }
    const refs = exps.map(formatExpenseRef).join(', ')
    return (
      <span title={`Linked to: ${refs}`}>
        {needsCategory ? '🟡' : '✅'} Split into {exps.length} ·{' '}
        <span style={{ fontFamily: 'monospace', fontSize: 11, color: '#374151' }}>
          {refs}
        </span>
        {needsCategoryChip}
      </span>
    )
  }

  // Category column.
  //   Finalized → the saved category (normal black text).
  //   Pending with a suggestion → the suggested category in BLUE, tagged
  //     "suggested", until the user saves it through ✓ Finalize.
  //   Pending, new payee → empty dash; the user picks the category in ✓.
  const SUGGESTED_BLUE = '#1d4ed8'
  const fmtDmy = (iso) => {
    if (!iso) return ''
    const [y, m, d] = String(iso).slice(0, 10).split('-')
    return `${d}/${m}/${y}`
  }
  const categoryLabel = (name, sub) => (sub ? `${name} › ${sub}` : name)
  const renderCategoryCell = (transaction) => {
    if (transaction.status === 'matched') {
      const exps = expensesMap.get(transaction.id) || []
      if (exps.length === 0) return <span style={{ color: '#9ca3af' }}>—</span>
      const labels = [...new Set(exps.map(e =>
        categoryLabel(e.expense_categories?.name || '—', e.subcategory_name)))]
      return <span style={{ color: '#111827', fontSize: 12 }}>{labels.join(', ')}</span>
    }
    const s = suggestionsMap.get(transaction.id)
    if (!s) return <span style={{ color: '#9ca3af' }} title="New payee, no earlier category to suggest">—</span>
    const openCount = s.invoiceCandidates?.length || 0
    const openChip = openCount > 0 && (
      <span style={{ marginLeft: 6, color: '#475569', fontWeight: 400, whiteSpace: 'nowrap' }}
        title={s.invoiceCandidates.map(i => `${i.number} · ${i.client_name} · €${i.amount.toFixed(2)}${i.cancelled ? ' · CANCELLED by credit note' : ''}`).join('\n')}>
        📄 {openCount} open invoice{openCount > 1 ? 's' : ''}
      </span>
    )
    if (!s.category_name) {
      return <span style={{ fontSize: 12 }}><span style={{ color: '#9ca3af' }}>—</span>{openChip}</span>
    }
    const tip = (s.date
      ? `Suggested: last used ${fmtDmy(s.date)}` +
        (s.reference_number ? ` (${s.reference_number})` : '') +
        `, matched on ${s.matchedOn}.`
      : `Suggested by the ${s.matchedOn}.`) + ' Click ✓ to check and save.'
    const alts = s.invoiceMatch?.alternatives?.length || 0
    return (
      <span title={tip + (alts ? `\nSame amount also fits: ${s.invoiceMatch.alternatives
        .map(a => a.map(i => `${i.number} (${i.client_name})`).join(' + ')).join('; ')}` : '')}
        style={{ color: SUGGESTED_BLUE, fontSize: 12, fontWeight: 600 }}>
        {categoryLabel(s.category_name, s.subcategory_name)}
        {s.needsShareholder && (
          <span style={{ marginLeft: 6, color: '#92400e', fontWeight: 600, whiteSpace: 'nowrap' }}>› choose YK / BK</span>
        )}
        {s.invoiceMatch && (
          <span style={{ fontWeight: 400 }}> · inv {s.invoice_number}</span>
        )}
        {alts > 0 && (
          <span style={{ marginLeft: 6, color: '#92400e', fontWeight: 600 }}>⚠ {alts} other match{alts > 1 ? 'es' : ''}</span>
        )}
        {s.invoiceMatch?.invoices?.some(i => i.cancelled) && (
          <span style={{ marginLeft: 6, color: '#991b1b', fontWeight: 600, whiteSpace: 'nowrap' }}
            title="This invoice was cancelled by a credit note: a payment for it is an overpayment, check the statement of account">
            ⚠ cancelled invoice
          </span>
        )}
        {openChip}
        <span style={{
          marginLeft: 6, padding: '0 6px', borderRadius: 999,
          background: '#dbeafe', border: '1px solid #93c5fd',
          fontSize: 10, fontWeight: 600, whiteSpace: 'nowrap',
        }}>suggested</span>
      </span>
    )
  }

  const getAccountAbbreviation = (accountName) => {
    if (!accountName) return '—'
    if (accountName.includes('Mastercard')) return 'RMC'
    if (accountName.includes('Current')) return 'RCC'
    return '—'
  }

  const getRowClassName = (transaction) => {
    const isIncoming = transaction.transaction_type === 'credit'
    const accountName = transaction.accounts?.name || ''
    const isMastercard = accountName.includes('Mastercard')

    if (isMastercard) {
      return isIncoming ? 'row-rmc-incoming' : 'row-rmc-outgoing'
    } else {
      return isIncoming ? 'row-rcc-incoming' : 'row-rcc-outgoing'
    }
  }

  const toggleTransaction = (id) => {
    const newSelected = new Set(selectedTransactions)
    if (newSelected.has(id)) {
      newSelected.delete(id)
    } else {
      newSelected.add(id)
    }
    setSelectedTransactions(newSelected)
  }

  // Bulk Approve — verifies imported data is correct and creates expense rows
  // with category = "Uncategorized" for each selected unmatched bank tx.
  // The user then categorizes each one later via the ↻ Re-categorize button.
  // ----- Per-row delete (PENDING bank transactions only) -----
  // Extracted from the inline onClick so it's debuggable + reusable. The
  // console.log at the top is intentional instrumentation: when the dev
  // server / HMR gets into a state where button clicks silently no-op,
  // we'll be able to SEE whether the handler is firing (log appears) or
  // the click never reaches us (no log). Was previously inline and gave
  // us no way to tell apart "handler ran and silently failed" vs "handler
  // never ran" — see task #149.
  const handleDeleteRow = async (transaction) => {
    console.log('🗑 delete clicked', { id: transaction.id, vendor: transaction.description, status: transaction.status })
    if (isLocked) { lockAlert('delete a bank transaction'); return }
    if (transaction.status === 'matched') {
      alert('This row is already finalized. Un-finalize it first via the Edit button → set status to Pending.')
      return
    }
    const ok = await confirm({
      title: 'Delete this bank transaction?',
      message:
        `${transaction.description}\n` +
        `€${Math.abs(transaction.amount).toFixed(2)} · ${transaction.transaction_date}\n\n` +
        `This row will be removed from the Bank Parser. The source uploaded file is unaffected.\n\n` +
        `This cannot be undone.`,
      confirmText: 'Delete',
      variant: 'danger',
    })
    if (!ok) return
    try {
      const { error } = await supabase
        .from('bank_transactions')
        .delete()
        .eq('id', transaction.id)
      if (error) throw error
      loadTransactions()
      if (onStatusChange) onStatusChange()
    } catch (err) {
      alert('Delete failed: ' + (err.message || err))
    }
  }

  // ----- Bulk delete (PENDING bank transactions only) -----
  // Mirrors handleBulkApprove's selection model but DELETES instead of
  // approving. Skips any selected rows that are already finalized
  // (matched). Useful for cleaning up duplicate imports — Betija's typical
  // import is ~10 rows so eyeballing duplicates + selecting + bulk-deleting
  // is a 2-click workflow.
  const handleBulkDelete = async () => {
    console.log('🗑 bulk delete clicked', { selectedCount: selectedTransactions.size })
    if (isLocked) { lockAlert('bulk-delete bank transactions'); return }
    const selected = transactions.filter(
      t => selectedTransactions.has(t.id) && t.status !== 'matched'
    )
    const skippedMatched = transactions.filter(
      t => selectedTransactions.has(t.id) && t.status === 'matched'
    ).length
    if (selected.length === 0) {
      alert(skippedMatched > 0
        ? `${skippedMatched} selected row(s) are already finalized — un-finalize them first (Edit → Pending). No pending rows to delete.`
        : 'No rows selected.')
      return
    }
    const previewLines = selected.slice(0, 5).map(t =>
      `${t.transaction_date} · €${Math.abs(t.amount).toFixed(2)} · ${t.description.slice(0, 60)}`
    )
    if (selected.length > 5) previewLines.push(`…and ${selected.length - 5} more`)
    const ok = await confirm({
      title: `Delete ${selected.length} bank transaction${selected.length === 1 ? '' : 's'}?`,
      message:
        (skippedMatched > 0
          ? `${skippedMatched} already-finalized row(s) will be skipped.\n\n`
          : '') +
        'This cannot be undone.',
      details: previewLines,
      confirmText: `Delete ${selected.length}`,
      variant: 'danger',
    })
    if (!ok) return

    setBulkDeleting(true)
    let okCount = 0, errCount = 0
    try {
      const ids = selected.map(t => t.id)
      const { error } = await supabase.from('bank_transactions').delete().in('id', ids)
      if (error) throw error
      okCount = ids.length
      setSelectedTransactions(new Set())
      loadTransactions()
      if (onStatusChange) onStatusChange()
      alert(`✓ Deleted ${okCount} bank transaction${okCount === 1 ? '' : 's'}.`)
    } catch (err) {
      console.error('Bulk delete error:', err)
      alert(`Bulk delete failed: ${err.message || err}`)
    } finally {
      setBulkDeleting(false)
    }
  }

  const handleBulkApprove = async () => {
    if (isLocked) { lockAlert('bulk-approve bank transactions'); return }
    const selected = transactions.filter(
      t => selectedTransactions.has(t.id) && t.status === 'unmatched'
    )
    if (selected.length === 0) {
      alert('No unmatched transactions selected.')
      return
    }
    if (!uncategorizedIds.out || !uncategorizedIds.in) {
      alert('"Uncategorized" categories not found. Did you run the V7 migration?')
      return
    }
    const ok = await confirm({
      title: `Approve ${selected.length} bank transaction${selected.length === 1 ? '' : 's'}?`,
      message:
        'Each will be marked Uncategorized (data verified). You can categorize them later ' +
        'using the ↻ Re-categorize button on each row.',
      confirmText: `Approve ${selected.length}`,
      variant: 'primary',
    })
    if (!ok) return

    setBulkApproving(true)
    let okCount = 0, errCount = 0

    try {
      for (const tx of selected) {
        try {
          const direction = tx.transaction_type === 'credit' ? 'in' : 'out'
          const categoryId = uncategorizedIds[direction]
          const [y, m] = tx.transaction_date.split('-').map(Number)
          const mainSeq = await nextMainRefSeq(companyId, y, m)
          // Company-aware reference: "26/1/4" for Rabona, "E26/1/4" for Espargos.
          const referenceNumber = buildMainRef(y, m, mainSeq, selectedCompany)

          const { data: inserted, error: insertErr } = await supabase
            .from('expenses')
            .insert([{
              company_id:        companyId,
              category_id:       categoryId,
              account_id:        tx.account_id,
              date:              tx.transaction_date,
              amount:            Math.abs(Number(tx.amount || 0)),
              currency:          'EUR',
              description:       null,
              vendor:            tx.description,
              reference_number:  referenceNumber,
              expense_type:      direction === 'out' ? 'regular' : 'income',
              direction,
              main_ref_year:     y,
              main_ref_month:    m,
              main_ref_seq:      mainSeq,
              bank_transaction_id: tx.id,
              status:            'pending',
            }])
            .select('id')
            .single()
          if (insertErr) throw insertErr

          const { error: updErr } = await supabase
            .from('bank_transactions')
            .update({
              status: 'matched',
              matched_expense_id: inserted.id,
              updated_at: new Date().toISOString(),
            })
            .eq('id', tx.id)
          if (updErr) throw updErr

          okCount++
        } catch (e) {
          console.error('Bulk approve row error for tx', tx.id, e)
          errCount++
        }
      }

      if (errCount === 0) {
        alert(`✓ Approved ${okCount} transaction${okCount === 1 ? '' : 's'}. Click ↻ on each row to set the category.`)
      } else {
        alert(`Approved ${okCount} of ${selected.length}. ${errCount} failed — check console for details.`)
      }

      setSelectedTransactions(new Set())
      loadTransactions()
      if (onStatusChange) onStatusChange()
    } finally {
      setBulkApproving(false)
    }
  }

  const handleImportSelected = async () => {
    if (selectedTransactions.size === 0) {
      alert('Please select at least one transaction')
      return
    }

    try {
      // Update selected transactions status to 'matched'
      const transactionsToImport = transactions.filter(t =>
        selectedTransactions.has(t.id)
      )

      for (const transaction of transactionsToImport) {
        await supabase
          .from('bank_transactions')
          .update({ status: 'matched' })
          .eq('id', transaction.id)
      }

      alert(`${transactionsToImport.length} transaction(s) finalized`)
      loadTransactions()
      setSelectedTransactions(new Set())

      // Trigger parent callback to refresh stats
      if (onStatusChange) {
        onStatusChange()
      }
    } catch (err) {
      console.error('Error finalizing transactions:', err)
      alert('Error finalizing transactions')
    }
  }

  if (loading) {
    return <div className="loading">Loading transactions...</div>
  }

  if (transactions.length === 0) {
    return (
      <div className="empty-state">
        <p>No transactions imported yet</p>
      </div>
    )
  }

  const selectedCount = selectedTransactions.size
  const importedCount = transactions.filter(t => t.status === 'matched').length
  const unmatchedCount = transactions.filter(t => t.status === 'unmatched').length

  // Count of finalized transactions whose linked expense is still "Uncategorized"
  const needsCategoryCount = transactions.filter(t => {
    if (t.status !== 'matched') return false
    const exps = expensesMap.get(t.id) || []
    return exps.some(isUncategorized)
  }).length

  // Filter transactions based on selected filter
  const filteredTransactions = transactions.filter(t => {
    if (accountFilter && (t.accounts?.name || '') !== accountFilter) return false
    if (filterStatus === 'matched') return t.status === 'matched'
    if (filterStatus === 'unmatched') return t.status === 'unmatched'
    if (filterStatus === 'needs-category') {
      if (t.status !== 'matched') return false
      const exps = expensesMap.get(t.id) || []
      return exps.some(isUncategorized)
    }
    return true
  })

  // ----- Account order and transfer pairs -----
  // Current account rows first, then Mastercard. A transfer between the two
  // accounts (same 9-digit bank reference, same amount, opposite direction)
  // is kept together: the second account's leg goes directly under the
  // first account's leg, marked ⇄.
  const accountNames = [...new Set(transactions.map(t => t.accounts?.name).filter(Boolean))]
    .sort((a, b) => (/master/i.test(a) - /master/i.test(b)) || a.localeCompare(b))
  const accountRank = (t) => {
    const i = accountNames.indexOf(t.accounts?.name)
    return i < 0 ? 99 : i
  }
  const refsOf = (text) => String(text || '').match(/(?<!\d)\d{9}(?!\d)/g) || []
  const orderRows = (rows, dateAsc) => {
    const byDate = (a, b) => dateAsc
      ? (a.transaction_date || '').localeCompare(b.transaction_date || '')
      : (b.transaction_date || '').localeCompare(a.transaction_date || '')
    const sorted = [...rows].sort((a, b) => accountRank(a) - accountRank(b) || byDate(a, b))
    // Pair each later-account leg with an earlier-account leg.
    const attachedTo = new Map()   // later leg id → earlier leg id
    const attachments = new Map()  // earlier leg id → [later legs]
    for (const later of sorted) {
      const myRefs = refsOf(later.description)
      if (!myRefs.length) continue
      const amt = Math.abs(Number(later.amount || 0))
      const partner = sorted.find(e =>
        e.id !== later.id && accountRank(e) < accountRank(later) && !attachments.has(e.id) &&
        e.transaction_type !== later.transaction_type &&
        Math.abs(Math.abs(Number(e.amount || 0)) - amt) < 0.005 &&
        refsOf(e.description).some(r => myRefs.includes(r)))
      if (partner) {
        attachedTo.set(later.id, partner.id)
        attachments.set(partner.id, [later])
      }
    }
    const out = []
    for (const t of sorted) {
      if (attachedTo.has(t.id)) continue
      out.push({ t, paired: false })
      for (const a of attachments.get(t.id) || []) out.push({ t: a, paired: true })
    }
    return out
  }

  // ----- Group by category (toggle above the table) -----
  const NO_SUGGESTION = 'No suggestion yet'
  // Both legs of a transfer between own accounts in one group.
  const MERGED_GROUPS = { 'Movement Between Accounts (in)': 'Movement Between Accounts' }
  // Pending rows: their suggested category. Finalized rows: the saved
  // category (split rows: "Split"). No suggestion: "No suggestion yet".
  const groupLabelFor = (t) => {
    if (t.status === 'matched') {
      const exps = expensesMap.get(t.id) || []
      if (exps.length > 1) return 'Split transactions'
      const e = exps[0]
      if (!e) return 'Finalized (no category)'
      const n = e.expense_categories?.name || 'No category'
      return MERGED_GROUPS[n] || n
    }
    const sg = suggestionsMap.get(t.id)
    if (!sg || !sg.category_name) return NO_SUGGESTION
    return MERGED_GROUPS[sg.category_name] || sg.category_name
  }
  const groupedTransactions = (() => {
    if (groupBy !== 'category') return []
    const map = new Map()
    for (const t of filteredTransactions) {
      const label = groupLabelFor(t)
      if (!map.has(label)) map.set(label, { key: label, label, rows: [], inTotal: 0, outTotal: 0, pending: 0 })
      const g = map.get(label)
      g.rows.push(t)
      const a = Math.abs(Number(t.amount || 0))
      if (t.transaction_type === 'credit') g.inTotal += a; else g.outTotal += a
      if (t.status !== 'matched') g.pending++
    }
    let groups = [...map.values()]
    for (const g of groups) g.ordered = orderRows(g.rows, true)
    // One category chosen: that category, then right after it the rows with
    // no suggestion at all (some of them may belong to it too).
    if (focusCategory && focusCategory !== NO_SUGGESTION) {
      return groups
        .filter(g => g.label === focusCategory || g.label === NO_SUGGESTION)
        .sort((a, b) => (a.label === NO_SUGGESTION) - (b.label === NO_SUGGESTION))
    }
    if (focusCategory === NO_SUGGESTION) return groups.filter(g => g.label === NO_SUGGESTION)
    // All categories: groups still to check first, "No suggestion yet" last, then A-Z.
    groups.sort((a, b) =>
      (a.label === NO_SUGGESTION) - (b.label === NO_SUGGESTION) ||
      (b.pending > 0) - (a.pending > 0) ||
      a.label.localeCompare(b.label))
    return groups
  })()
  // Categories present in the current filter, for the picker (with counts).
  const categoryOptions = (() => {
    if (groupBy !== 'category') return []
    const counts = new Map()
    for (const t of filteredTransactions) {
      const l = groupLabelFor(t)
      counts.set(l, (counts.get(l) || 0) + 1)
    }
    return [...counts.entries()]
      .sort((a, b) => (a[0] === NO_SUGGESTION) - (b[0] === NO_SUGGESTION) || a[0].localeCompare(b[0]))
  })()

  const renderRow = (transaction, paired = false) => (
                <tr key={transaction.id} className={getRowClassName(transaction)}
                  style={paired ? { boxShadow: 'inset 4px 0 0 #6366f1' } : undefined}
                  title={paired ? 'Other leg of the transfer above (same bank reference)' : undefined}>
                  <td>
                    <input
                      type="checkbox"
                      checked={selectedTransactions.has(transaction.id)}
                      onChange={() => toggleTransaction(transaction.id)}
                      disabled={transaction.status !== 'unmatched'}
                    />
                  </td>
                  <td className="account-badge">
                    {paired ? '⇄ ' : ''}{getAccountAbbreviation(transaction.accounts?.name)}
                  </td>
                  <td>
                    {(() => {
                      const [year, month, day] = transaction.transaction_date.split('-')
                      return `${day}/${month}/${year}`
                    })()}
                  </td>
                  <td>{transaction.description}</td>
                  <td className={transaction.transaction_type === 'credit' ? 'amount-incoming' : 'amount-outgoing'}>
                    ${Math.abs(transaction.amount).toFixed(2)}
                  </td>
                  <td>{transaction.transaction_type === 'credit' ? '➕ In' : '➖ Out'}</td>
                  <td>{renderCategoryCell(transaction)}</td>
                  <td>{renderStatusCell(transaction)}</td>
                  <td>
                    <div style={{ display: 'flex', gap: 4 }}>
                      <button
                        onClick={() => setEditingTransaction(transaction)}
                        className="btn-edit"
                        title="Edit transaction details (date / vendor / amount)"
                      >
                        ✎
                      </button>
                      {transaction.status !== 'matched' && (
                        <button
                          onClick={() => setFinalizingTransaction(transaction)}
                          className="btn-edit"
                          title="Finalize & categorize — creates an expense row"
                          style={{ background: '#16a34a', color: 'white', borderColor: '#16a34a' }}
                        >
                          ✓
                        </button>
                      )}
                      {transaction.status !== 'matched' && (
                        <button
                          onClick={() => handleDeleteRow(transaction)}
                          className="btn-edit"
                          title="Delete this row (only available before finalizing)"
                          style={{ background: '#dc2626', color: 'white', borderColor: '#dc2626' }}
                        >
                          🗑
                        </button>
                      )}
                      {transaction.status === 'matched' && (() => {
                        const exps = expensesMap.get(transaction.id) || []
                        const needsCat = exps.some(isUncategorized)
                        return (
                          <button
                            onClick={async () => {
                              // Fetch the existing expense linked to this transaction
                              const { data: exp, error: expErr } = await supabase
                                .from('expenses')
                                .select('*')
                                .eq('bank_transaction_id', transaction.id)
                                .maybeSingle()
                              if (expErr || !exp) {
                                alert('Could not find the expense linked to this transaction.')
                                return
                              }
                              setRecategorizing({ transaction, expense: exp })
                            }}
                            className="btn-edit"
                            title={needsCat
                              ? '⚠ This expense still has placeholder category — click to set a real one'
                              : 'Re-categorize — edit category, subcategory, reimbursable, etc.'}
                            style={needsCat
                              ? {
                                  background: '#dc2626', color: 'white', borderColor: '#dc2626',
                                  boxShadow: '0 0 0 3px rgba(220, 38, 38, 0.2)',
                                }
                              : { background: '#f59e0b', color: 'white', borderColor: '#f59e0b' }
                            }
                          >
                            ↻
                          </button>
                        )
                      })()}
                    </div>
                  </td>
                </tr>
  )

  return (
    <div className="transaction-section">
      <div className="transaction-header">
        <h3>Parsed Transactions</h3>
        <div className="transaction-stats">
          <span>Total: {transactions.length}</span>
          <span>Selected: {selectedCount}</span>
          <span>Finalized: {importedCount}</span>
          {needsCategoryCount > 0 && (
            <span style={{ color: '#92400e', fontWeight: 600 }}>
              Needs category: {needsCategoryCount}
            </span>
          )}
        </div>
      </div>

      {/* Account filter (only when the month has more than one account) */}
      {accountNames.length > 1 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, margin: '6px 0', fontSize: 13 }}>
          <strong>Account:</strong>
          {[['', 'All'], ...accountNames.map(n => [n, `${getAccountAbbreviation(n)} · ${n}`])].map(([v, label]) => (
            <button
              key={v || 'all'}
              type="button"
              onClick={() => setAccountFilter(v)}
              className={`filter-btn ${accountFilter === v ? 'active' : ''}`}
            >
              {label} ({v ? transactions.filter(t => t.accounts?.name === v).length : transactions.length})
            </button>
          ))}
        </div>
      )}

      {/* Group by */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, margin: '6px 0', fontSize: 13 }}>
        <strong>Group by:</strong>
        {[['date', 'Date'], ['category', 'Category']].map(([v, label]) => (
          <button
            key={v}
            type="button"
            onClick={() => setGroupBy(v)}
            className={`filter-btn ${groupBy === v ? 'active' : ''}`}
          >
            {label}
          </button>
        ))}
        {groupBy === 'category' && (
          <>
            <span style={{ marginLeft: 10 }}><strong>Show:</strong></span>
            <select
              value={focusCategory}
              onChange={(e) => setFocusCategory(e.target.value)}
              style={{ padding: '4px 6px', fontSize: 13 }}
            >
              <option value="">All categories</option>
              {categoryOptions.map(([label, n]) => (
                <option key={label} value={label}>{label} ({n})</option>
              ))}
            </select>
            {focusCategory && focusCategory !== NO_SUGGESTION && (
              <span style={{ color: '#6b7280', fontSize: 12 }}>
                followed by the rows with no suggestion
              </span>
            )}
          </>
        )}
      </div>

      {/* Filter buttons */}
      <div className="filter-group">
        <button
          className={`filter-btn ${filterStatus === 'all' ? 'active' : ''}`}
          onClick={() => setFilterStatus('all')}
        >
          All ({transactions.length})
        </button>
        <button
          className={`filter-btn ${filterStatus === 'unmatched' ? 'active' : ''}`}
          onClick={() => setFilterStatus('unmatched')}
        >
          Pending ({unmatchedCount})
        </button>
        <button
          className={`filter-btn ${filterStatus === 'matched' ? 'active' : ''}`}
          onClick={() => setFilterStatus('matched')}
        >
          Finalized ({importedCount})
        </button>
        {needsCategoryCount > 0 && (
          <button
            className={`filter-btn ${filterStatus === 'needs-category' ? 'active' : ''}`}
            onClick={() => setFilterStatus('needs-category')}
            style={{
              background: filterStatus === 'needs-category' ? '#f59e0b' : '#fef3c7',
              color: filterStatus === 'needs-category' ? 'white' : '#92400e',
              borderColor: '#fcd34d',
              fontWeight: 600,
            }}
            title="Show only finalized rows that still have the Uncategorized placeholder"
          >
            🟡 Needs category ({needsCategoryCount})
          </button>
        )}
      </div>

      {/* Bulk action bar — appears when rows are selected */}
      {selectedCount > 0 && (
        <div className="action-buttons" style={{
          background: '#fef3c7', border: '1px solid #fde68a',
          borderRadius: 4, padding: 10, fontSize: 13, color: '#92400e',
          display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12,
          flexWrap: 'wrap',
        }}>
          <div>
            <strong>{selectedCount} selected.</strong> You can:
            <ul style={{ margin: '4px 0 0 18px', padding: 0 }}>
              <li>
                <strong>Bulk Approve</strong> — verify data, create Uncategorized expenses. Categorize each later via ↻.
              </li>
              <li>
                <strong>Finalize per-row</strong> — use the ✓ button on each row to set category at the same time.
              </li>
            </ul>
          </div>
          <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
            <button
              onClick={handleBulkDelete}
              disabled={bulkApproving || bulkDeleting}
              style={{
                background: '#dc2626', color: 'white', border: 'none',
                borderRadius: 4, padding: '8px 16px', fontSize: 13,
                fontWeight: 600, cursor: bulkDeleting ? 'wait' : 'pointer',
                whiteSpace: 'nowrap',
                opacity: (bulkApproving || bulkDeleting) ? 0.6 : 1,
              }}
              title="Delete the selected pending bank transactions (skips any already finalized)"
            >
              {bulkDeleting
                ? '⏳ Deleting…'
                : `🗑 Bulk Delete ${selectedCount}`}
            </button>
            <button
              onClick={handleBulkApprove}
              disabled={bulkApproving || bulkDeleting}
              style={{
                background: '#16a34a', color: 'white', border: 'none',
                borderRadius: 4, padding: '8px 16px', fontSize: 13,
                fontWeight: 600, cursor: bulkApproving ? 'wait' : 'pointer',
                whiteSpace: 'nowrap',
                opacity: (bulkApproving || bulkDeleting) ? 0.6 : 1,
              }}
            >
              {bulkApproving
                ? '⏳ Approving…'
                : `✓ Bulk Approve ${selectedCount} (Uncategorized)`}
            </button>
          </div>
        </div>
      )}

      <div className="table-container">
        {filteredTransactions.length === 0 ? (
          <div className="empty-state">
            <p>No transactions match the current filter</p>
          </div>
        ) : (
          <table className="bank-transactions-table">
            <thead>
              <tr>
                <th width="40">
                  <input
                    type="checkbox"
                    checked={selectedCount === filteredTransactions.filter(t => t.status === 'unmatched').length && selectedCount > 0}
                    onChange={(e) => {
                      if (e.target.checked) {
                        const unmatchedIds = filteredTransactions
                          .filter(t => t.status === 'unmatched')
                          .map(t => t.id)
                        setSelectedTransactions(new Set(unmatchedIds))
                      } else {
                        setSelectedTransactions(new Set())
                      }
                    }}
                  />
                </th>
                <th>Account</th>
                <th>Date</th>
                <th>Description</th>
                <th>Amount</th>
                <th>Type</th>
                <th>Category</th>
                <th>Status</th>
                <th width="120">Actions</th>
              </tr>
            </thead>
            <tbody>
              {groupBy === 'category'
                ? groupedTransactions.map(g => (
                    <Fragment key={`grp-${g.key}`}>
                      <tr className="parser-group-header">
                        <td colSpan={9} style={{
                          background: '#eef2f7', fontWeight: 700, fontSize: 13, color: '#1f2937',
                          padding: '8px 10px', borderTop: '2px solid #cbd5e1',
                        }}>
                          {g.label}
                          <span style={{ fontWeight: 400, color: '#475569', marginLeft: 8 }}>
                            {g.rows.length} row{g.rows.length === 1 ? '' : 's'}
                            {g.inTotal > 0 && ` · in €${g.inTotal.toFixed(2)}`}
                            {g.outTotal > 0 && ` · out €${g.outTotal.toFixed(2)}`}
                            {g.pending > 0 && ` · ${g.pending} pending`}
                          </span>
                        </td>
                      </tr>
                      {g.ordered.map(({ t, paired }) => renderRow(t, paired))}
                    </Fragment>
                  ))
                : orderRows(filteredTransactions, false).map(({ t, paired }) => renderRow(t, paired))}
            </tbody>
          </table>
        )}
      </div>

      {editingTransaction && (
        <EditTransaction
          transaction={editingTransaction}
          onClose={() => setEditingTransaction(null)}
          onSave={() => {
            // EditTransaction lets the user change Direction + Status,
            // so a save can flip a row between Pending and Finalized —
            // bump parent refreshTrigger so the top stat cards recount.
            loadTransactions()
            if (onStatusChange) onStatusChange()
          }}
        />
      )}

      {finalizingTransaction && companyId && (
        <FinalizeTransaction
          transaction={finalizingTransaction}
          companyId={companyId}
          companyName={selectedCompany}
          suggestion={suggestionsMap.get(finalizingTransaction.id) || null}
          onClose={() => setFinalizingTransaction(null)}
          onSave={(res) => {
            loadTransactions()
            if (onStatusChange) onStatusChange()
            offerTransferLink(res)
          }}
        />
      )}

      {recategorizing && companyId && (
        <FinalizeTransaction
          transaction={recategorizing.transaction}
          companyId={companyId}
          companyName={selectedCompany}
          existingExpense={recategorizing.expense}
          onClose={() => setRecategorizing(null)}
          onSave={(res) => {
            loadTransactions()
            if (onStatusChange) onStatusChange()
            offerTransferLink(res)
          }}
        />
      )}

      {linkingTransfer && (
        <LinkTransferFlow
          expense={linkingTransfer}
          currentCompany={selectedCompany}
          onClose={() => setLinkingTransfer(null)}
          onSaved={() => {
            loadTransactions()
            if (onStatusChange) onStatusChange()
          }}
        />
      )}

      {/* React-rendered confirm dialog — replaces window.confirm() so
          Firefox can't suppress it. Mounted once at the component root;
          imperative `confirm()` calls from handlers show/hide it. */}
      {confirmModal}
    </div>
  )
}
