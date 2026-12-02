// Invoice pairing for INCOMING bank payments (Bank Parser auto-suggest).
//
// Read-only. Suggests which issued invoice(s) an incoming payment settles,
// so the Finalize window can be pre-filled (Client Payment / Client
// Reimbursement, project, invoice numbers, and the fee / expenses split when
// one transfer pays both). Nothing is marked paid until the user saves; the
// existing invoicePaymentMatcher does that on save, as before.
//
// How a payment is paired, strongest first (see matchPayment for the exact
// order; invoices cancelled by a credit note come after live ones):
//   1. The bank line carries an invoice number ("Invoice 202607003",
//      "Invoice 2026.07 .004") that matches an open invoice.
//   2. The amount equals ONE open invoice.
//   3. The amount equals SEVERAL open invoices of one client added together
//      (e.g. the fee plus the expenses, or two months of fees).
//   Steps 2 and 3 look first at the clients this payer has paid for before
//   (613 Investment pays BAD City Hall, BAD Spa, 613 Retainer and
//   Thermalpark; BTS Real Estate pays Blue Lagoon; ...), then at all clients.
//   Ties: the oldest invoice first; other invoices that fit equally well are
//   listed as alternatives so the user can pick the right one.
//
// "Open" invoice = monthly fee, one off service, fixed / variable expense or
// one off reimbursement (no pro forma, no credit note), issued on or before
// the payment date, no date paid yet, not already quoted on a saved payment,
// and still owing after any credit note issued against it.

import { normalizeInvoiceNumber } from './invoicePaymentMatcher'

const PAYMENT_TYPES = new Set(['monthly_fee', 'one_off_service'])
const REIMBURSEMENT_TYPES = new Set(['fixed_expense', 'variable_expense', 'one_off_reimbursement'])
const MAX_COMBO = 4
const round2 = (n) => Math.round(n * 100) / 100
const sameAmount = (a, b) => Math.abs(a - b) < 0.005

// Invoice numbers written on a bank line: 2026-07-003, 2026/07/003,
// 2026.07 .004, 202607003 → normalized "2026/7/3".
function invoiceNumbersInText(text) {
  if (!text) return []
  const out = []
  const re = /(?<!\d)(20\d{2})[\s.\-/]*(\d{2})[\s.\-/]*(\d{3})(?!\d)/g
  let m
  while ((m = re.exec(String(text)))) {
    const month = parseInt(m[2], 10)
    if (month >= 1 && month <= 12) out.push(`${m[1]}/${month}/${parseInt(m[3], 10)}`)
  }
  return out
}

// The invoice a credit note cancels, from its description
// ("Credit note to invoice 2026/09/005", "... to inv no [2026/11/008]").
function creditedInvoiceNumber(description) {
  const m = String(description || '').match(/(20\d{2}[\s.\-/]\d{1,2}[\s.\-/]\d{1,3})/)
  return m ? normalizeInvoiceNumber(m[1]) : null
}

// data: { invoices, clients, usedInvoiceNumbers: Set("clientId|norm") }
// payerClientIds(description) → Set of client ids this payer paid before.
export function buildInvoiceMatcher({ invoices, clients, usedInvoiceNumbers, payerClientIds }) {
  const clientById = new Map((clients || []).map(c => [c.id, c]))

  // One "document" per client + invoice number: a multi month invoice is
  // stored as several rows sharing one number (V27) but is paid once.
  const docs = new Map()
  for (const inv of invoices || []) {
    const isPay = PAYMENT_TYPES.has(inv.invoice_type)
    const isReim = REIMBURSEMENT_TYPES.has(inv.invoice_type)
    if ((!isPay && !isReim) || !inv.invoice_number || !inv.client_id) continue
    const norm = normalizeInvoiceNumber(inv.invoice_number)
    const key = `${inv.client_id}|${norm}`
    if (!docs.has(key)) {
      docs.set(key, {
        key, norm, number: inv.invoice_number, client_id: inv.client_id,
        kind: isPay ? 'payment' : 'reimbursement',
        total: 0, issued: null, paid: null, credits: [],
      })
    }
    const d = docs.get(key)
    d.total = round2(d.total + Number(inv.amount_total || 0))
    if (inv.date_issued && (!d.issued || inv.date_issued < d.issued)) d.issued = inv.date_issued
    if (inv.date_paid) d.paid = inv.date_paid
  }
  for (const cn of invoices || []) {
    if (cn.invoice_type !== 'credit_note') continue
    const target = creditedInvoiceNumber(cn.description)
    if (!target) continue
    const d = docs.get(`${cn.client_id}|${target}`)
    if (d) d.credits.push({ number: cn.invoice_number, amount: Number(cn.amount_total || 0), issued: cn.date_issued })
  }
  const allDocs = [...docs.values()]

  const describe = (list) => list.map(d => ({
    number: d.number,
    kind: d.kind,
    amount: d.owing,
    original_amount: d.total,
    client_id: d.client_id,
    client_name: clientById.get(d.client_id)?.trade_name || '',
    issued: d.issued,
    // Credit notes issued against this invoice (on or before the payment
    // date). cancelled = fully cancelled: a payment for it is an overpayment
    // on the client's statement of account (Betija, 2 Dec 2026: still show
    // it, with the credit note, so she can check the SOA).
    credit_notes: d.appliedCredits || [],
    cancelled: !!d.cancelled,
  }))

  // Unpaid issued invoices at a date. Fully credit-noted invoices are kept
  // apart (cancelled: true, amount = original invoice amount): never paired
  // ahead of a live invoice, but still listed and paired as a last resort,
  // because a client sometimes pays an invoice that was already cancelled.
  const unpaidAt = (date) => {
    const open = []
    const cancelled = []
    for (const d of allDocs) {
      if (d.paid || !d.issued || d.issued > date) continue
      if (usedInvoiceNumbers?.has(d.key)) continue
      const appliedCredits = d.credits.filter(c => !c.issued || c.issued <= date)
      const credited = appliedCredits.reduce((s, c) => s + c.amount, 0)
      const owing = round2(d.total - credited)
      if (owing <= 0.004) cancelled.push({ ...d, owing: d.total, appliedCredits, cancelled: true })
      else open.push({ ...d, owing, appliedCredits })
    }
    return { open, cancelled }
  }
  const byAge = (a, b) => (a.issued || '').localeCompare(b.issued || '') || a.norm.localeCompare(b.norm)

  // Every open (unpaid) invoice this payer could be paying: the open
  // invoices of the clients it has paid for before; when the payer is not
  // recognised, all open invoices. Listed in the Finalize window so the
  // user can pick, e.g. for 613 Investment with its four projects.
  function candidatesFor({ description, date }) {
    if (!date) return { invoices: [], payerKnown: false }
    const { open: live, cancelled } = unpaidAt(date)
    const open = [...live, ...cancelled]
    const known = payerClientIds ? payerClientIds(description) : new Set()
    const list = known.size ? open.filter(d => known.has(d.client_id)) : open
    const clientName = (d) => clientById.get(d.client_id)?.trade_name || ''
    list.sort((a, b) => clientName(a).localeCompare(clientName(b)) || byAge(a, b))
    return { invoices: describe(list), payerKnown: known.size > 0 }
  }

  // Search order (first hit wins):
  //   0. invoice number(s) written on the bank line
  //   1. the payer's own clients: live invoices, one or several together
  //   2. the payer's own clients: invoices CANCELLED by a credit note
  //   3. other clients: one live invoice with exactly this amount
  //   4. other clients: one cancelled invoice with exactly this amount
  // When the payer is not recognised, steps 1 and 2 run on all clients.
  function matchPayment({ description, amount, date }) {
    const amt = round2(Math.abs(Number(amount || 0)))
    if (!amt || !date) return null
    const { open, cancelled } = unpaidAt(date)
    const all = [...open, ...cancelled]
    if (!all.length) return null
    const flag = (res) => (res && res.invoices.some(i => i.cancelled)
      ? { ...res, how: `${res.how}, CANCELLED invoice` } : res)

    // 0. Invoice number on the bank line.
    const written = new Set(invoiceNumbersInText(description))
    if (written.size) {
      const hits = all.filter(d => written.has(d.norm))
      const total = round2(hits.reduce((s, d) => s + d.owing, 0))
      if (hits.length && sameAmount(total, amt) && new Set(hits.map(h => h.client_id)).size === 1) {
        return flag({ invoices: describe(hits.sort(byAge)), alternatives: [], how: 'invoice number on the bank line' })
      }
    }

    const known = payerClientIds ? payerClientIds(description) : new Set()
    const mine = (d) => !known.size || known.has(d.client_id)
    const steps = [
      { list: open.filter(mine), combos: true, how: known.size ? 'amount and payer' : 'amount' },
      { list: cancelled.filter(mine), combos: true, how: known.size ? 'amount and payer' : 'amount' },
    ]
    if (known.size) {
      steps.push({ list: open.filter(d => !mine(d)), combos: false, how: 'amount' })
      steps.push({ list: cancelled.filter(d => !mine(d)), combos: false, how: 'amount' })
    }
    // Runners-up shown as alternatives: same amount, same group of clients.
    const sameGroup = (d) => (known.size ? mine(d) : true)
    for (const { list, combos, how } of steps) {
      const res = searchList(list, amt, combos, how, all.filter(d => sameAmount(d.owing, amt)))
      if (res) {
        const first = res.first
        if (res.single) {
          res.alternatives = all
            .filter(d => d !== first && sameAmount(d.owing, amt) && sameGroup(d) === sameGroup(first))
            .sort(byAge).slice(0, 4).map(d => describe([d]))
        }
        delete res.first; delete res.single
        return flag(res)
      }
    }
    return null
  }

  function searchList(list, amt, combos, how) {
    if (!list.length) return null
    // One invoice with exactly this amount.
    const singles = list.filter(d => sameAmount(d.owing, amt)).sort(byAge)
    if (singles.length) {
      return { invoices: describe([singles[0]]), alternatives: [], how: `${how}, one invoice`, first: singles[0], single: true }
    }
    if (!combos) return null
    // Several invoices of ONE client adding up exactly.
    const byClient = new Map()
    for (const d of list) {
      if (!byClient.has(d.client_id)) byClient.set(d.client_id, [])
      byClient.get(d.client_id).push(d)
    }
    const found = []
    for (const group of byClient.values()) {
      group.sort(byAge)
      const pick = (start, chosen, sum) => {
        if (chosen.length >= 2 && sameAmount(sum, amt)) found.push([...chosen])
        if (chosen.length === MAX_COMBO || sum > amt + 0.005) return
        for (let i = start; i < group.length; i++) {
          chosen.push(group[i])
          pick(i + 1, chosen, round2(sum + group[i].owing))
          chosen.pop()
        }
      }
      pick(0, [], 0)
    }
    if (!found.length) return null
    const newest = (c) => c.reduce((m, d) => ((d.issued || '') > m ? (d.issued || '') : m), '')
    found.sort((a, b) => a.length - b.length || newest(a).localeCompare(newest(b)))
    return {
      invoices: describe(found[0]),
      alternatives: found.slice(1, 4).map(describe),
      how: `${how}, ${found[0].length} invoices together`,
    }
  }

  return { matchPayment, candidatesFor }
}
