// Category auto-suggest for the Bank Statement Parser.
//
// For each PENDING bank transaction, suggest the expense category (and
// subcategory / project) that was used the LAST time the same payee was
// categorised for the same company and the same direction (in / out).
//
// Read-only: this module never writes to the database. The suggestion is
// only a pre-fill; nothing is saved until the user checks it and saves the
// Finalize window.
//
// What counts as history:
//   - expenses rows of this company, same direction
//   - category active, and not the "Uncategorized" placeholders
//   - not split portions (a split has several categories, so there is no
//     single answer to suggest)
//
// How a payee is matched:
//   Each description is reduced to its distinctive words: the bank's own
//   wording that appears on every line ("1Bank - Transfer-Internet-Debit",
//   "BOC Transfer", "PURCHASE SALE CARD", "AUTH" ...), month names, dates,
//   amounts and reference numbers are dropped; Bank of Cyprus account
//   numbers are kept. E.g. "1Bank - Transfer-Internet-Debit Salary October
//   ... BOC Transfer KEDEMA KLOMP... 294517470" -> "salary kedema klomp".
//   The past payment whose words overlap most wins (overlap / all words,
//   checked against both the bank description and the typed Vendor name).
//   So a salary line matches the earlier salary, not an ordinary transfer to
//   the same personal account.
//   Among equally close matches the most recent wins. (Betija's rule,
//   2 Dec 2026: most recent, not most frequent.)
//   No suggestion when nothing overlaps enough.

import { supabase } from '../supabaseClient'
import { normalizeInvoiceNumber } from './invoicePaymentMatcher'
import { buildInvoiceMatcher } from './invoiceMatchSuggest'

const PLACEHOLDER_CATEGORIES = new Set(['Uncategorized', 'Uncategorized (in)'])

// Words the bank prints on many unrelated lines. They say nothing about who
// was paid, so they are ignored when comparing payees.
const BOILERPLATE = new Set([
  'bank', 'boc', 'transfer', 'transf', 'internet', 'debit', 'credit', 'eur',
  'card', 'car', 'purchase', 'sale', 'auth', 'pos', 'payment', 'other', 'na',
  'inward', 'outward', 'by', 'tips', 'advice',
  // country codes the bank prints before / after card merchants
  'cy', 'cyp', 'gr', 'grc', 'il', 'isr', 'it', 'ita', 'irl', 'ie', 'est', 'ee',
  'hu', 'hun', 'gb', 'gbr', 'uk', 'de', 'deu', 'fr', 'fra', 'nl', 'nld', 'at',
  'aut', 'us', 'usa', 'es', 'esp', 'pt', 'prt', 'ch', 'che', 'lu', 'lux', 'bg', 'bgr',
  'ltd', 'limited', 'the', 'to', 'from', 'of', 'and', 'for',
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august',
  'september', 'october', 'november', 'december',
  'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec',
])
const MIN_SCORE = 0.34

// Bank of Cyprus account numbers (12 digits starting 357, e.g. 357032438089
// Rabona current, 357535881125 Rabona Mastercard, 357035271533 Espargos)
// tell one transfer from another, so they are kept; every other number is
// dropped.
const ACCOUNT_NUMBER = /(?<!\d)357\d{9}(?!\d)/g

// Distinctive words of a description, as a Set. Letters only (any alphabet,
// so Greek payees work), lowercased, single letters and boilerplate removed,
// account numbers added as "acct<number>".
export function payeeTokens(text) {
  if (!text) return new Set()
  // OCR reads the letter O as zero inside merchant codes ("Z0IA51" vs
  // "ZOIA51"); a 0 touching a letter is turned back into "o".
  const str = String(text).replace(/(?<=\p{L})0|0(?=\p{L})/gu, 'o')
  const words = str
    .toLowerCase()
    .replace(/[^\p{L}]+/gu, ' ')
    .split(' ')
    .filter(w => w.length > 1 && !BOILERPLATE.has(w))
  const accounts = (str.match(ACCOUNT_NUMBER) || []).map(n => `acct${n}`)
  return new Set([...words, ...accounts])
}

// Bank fee lines (card admin fee, cash advance fee, membership fee,
// commission) often repeat the merchant of the purchase they belong to, e.g.
// "CardTxnAdmin GR 7011Z0IA51 SINGLEPERSON" next to the hotel purchase
// itself. Fee lines and ordinary payments are therefore only ever compared
// with their own kind.
const FEE_WORDS = ['cardtxnadmin', 'fee', 'fees', 'commission']
function isFeeLine(text) {
  if (!text) return false
  const padded = ' ' + String(text).toLowerCase().replace(/[^\p{L}]+/gu, ' ') + ' '
  return FEE_WORDS.some(w => padded.includes(` ${w} `))
}

// The payer's name on an incoming transfer: the words after "by" on
// "INWARD CY2611... by 613 INVESTMEN... Transfer to Other ..". The bank
// cuts names off at different lengths ("613 INVESTMENT GR", "613 INVESTMEN",
// "613 Investment Group"), so names are compared word by word on their
// common beginning. Lines without "by" (e.g. Urban City's "Credit Advice
// ... BOC Transfer RABONA HOLDIN") fall back to the word overlap.
function payerName(text) {
  const m = String(text || '').match(/\bby\s+(.+?)(?:\.{2,}|\s+transfer\b|\s+tips\b|$)/i)
  if (!m) return null
  const words = m[1].toLowerCase().replace(/(?<=\p{L})0|0(?=\p{L})/gu, 'o')
    .replace(/[^\p{L}\d]+/gu, ' ').trim().split(' ').filter(Boolean).slice(0, 2)
  return words.length ? words : null
}
function samePayer(a, b) {
  if (!a || !b) return false
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) {
    const x = a[i], y = b[i]
    const short = x.length <= y.length ? x : y
    const long = short === x ? y : x
    if (short.length < 2 || !long.startsWith(short)) return false
    if (i === 0 && short.length < 2) return false
  }
  return n > 0
}

// Overlap of two word sets: shared words / all words (0 to 1).
function similarity(a, b) {
  if (!a.size || !b.size) return 0
  let shared = 0
  for (const w of a) if (b.has(w)) shared++
  return shared / (a.size + b.size - shared)
}

// Airline rule (Betija, 2 Dec 2026): any OUTGOING payment to an airline is
// suggested as Travel Expenses > Transportation, whatever it was booked as
// before. If it was really a shareholder's personal expense she changes it.
// Matched as whole words on the letters-only description; card admin fees
// that merely mention an airline are left to the normal matching.
const AIRLINE_NAMES = [
  'airline', 'airlines', 'airways',
  'cyprus airways', 'aegean', 'olympic air', 'sky express', 'skyexpress',
  'el al', 'elal', 'israir', 'arkia',
  'ryanair', 'wizz air', 'wizzair', 'easyjet', 'transavia', 'volotea',
  'eurowings', 'lufthansa', 'austrian', 'swiss intl', 'swiss international',
  'condor', 'tus airways', 'blue bird', 'bluebird', 'smartwings',
  'turkish', 'pegasus', 'flypgs', 'british airways', 'klm', 'air france',
  'emirates', 'ita airways', 'air serbia', 'lot polish', 'tarom',
]
const AIRLINE_EXCLUDE = ['cardtxnadmin', 'fee', 'fees', 'commission']

function isAirlinePayment(text) {
  if (!text) return false
  if (isFeeLine(text)) return false
  // Card merchant category code 4511 = airlines ("GR 4511 AEGEAN WEB").
  if (/(?:^|\s)[A-Z]{2}\s?4511(?!\d)/.test(String(text))) return true
  const padded = ' ' + String(text).toLowerCase().replace(/[^\p{L}\d]+/gu, ' ').replace(/(\d)(\p{L})/gu, '$1 $2').replace(/\d+/g, ' ').replace(/\s+/g, ' ').trim() + ' '
  if (AIRLINE_EXCLUDE.some(w => padded.includes(` ${w} `))) return false
  return AIRLINE_NAMES.some(a => padded.includes(` ${a} `))
}

// Fixed rules, checked before the history. Outgoing payments only; bank fee
// lines (card admin fee etc.) are never caught by a rule.
//   - Airlines -> Travel Expenses > Transportation (Betija, 2 Dec 2026)
//   - ZOIA51 / SINGLEPERSON SA, the Athens accommodation provider ->
//     Travel Expenses > Accommodation, whatever the amount (Betija, 2 Dec 2026)
// To add a merchant, add a line here.
const FIXED_RULES = [
  {
    label: 'airline rule (all airline payments are Travel Expenses)',
    test: isAirlinePayment,
    category: 'Travel Expenses',
    subcategory: 'Transportation',
  },
  {
    label: 'Athens accommodation rule (ZOIA51 / SINGLEPERSON SA)',
    test: (text) => {
      const t = payeeTokens(text)
      return t.has('zoia') || t.has('singleperson')
    },
    category: 'Travel Expenses',
    subcategory: 'Accommodation',
  },
]

// Supabase returns at most 1000 rows per request, so page through.
async function fetchAll(buildQuery) {
  const PAGE = 1000
  const out = []
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await buildQuery().range(from, from + PAGE - 1)
    if (error) throw error
    out.push(...(data || []))
    if (!data || data.length < PAGE) break
  }
  return out
}

const isNewer = (a, b) => {
  if (!b) return true
  if ((a.date || '') !== (b.date || '')) return (a.date || '') > (b.date || '')
  return (a.updated_at || '') > (b.updated_at || '')
}

// Loads the history once and returns suggest(transaction) → suggestion | null.
export async function buildCategorySuggester(companyId) {
  const empty = () => null
  if (!companyId) return empty

  const [categories, subcategories, expenses, bankTxs, invoices, clients, companies, accounts, allBankTxs] = await Promise.all([
    fetchAll(() => supabase
      .from('expense_categories')
      .select('id, name, is_active, direction')
      .order('id')),
    fetchAll(() => supabase
      .from('expense_subcategories')
      .select('id, category_id, name')
      .order('id')),
    fetchAll(() => supabase
      .from('expenses')
      .select('id, date, updated_at, vendor, direction, category_id, subcategory_id, subcategory_name, is_split, split_group_id, bank_transaction_id, reference_number, invoice_number')
      .eq('company_id', companyId)
      .not('category_id', 'is', null)
      .order('id')),
    fetchAll(() => supabase
      .from('bank_transactions')
      .select('id, description')
      .eq('company_id', companyId)
      .eq('status', 'matched')
      .order('id')),
    fetchAll(() => supabase
      .from('invoices')
      .select('id, client_id, invoice_type, invoice_number, amount_total, date_issued, date_paid, description')
      .eq('company_id', companyId)
      .order('id')),
    fetchAll(() => supabase
      .from('clients')
      .select('id, trade_name')
      .eq('company_id', companyId)
      .order('id')),
    fetchAll(() => supabase.from('companies').select('id, name').order('id')),
    fetchAll(() => supabase.from('accounts').select('id, name, company_id').order('id')),
    // Every bank line of BOTH companies, to recognise the other leg of a
    // transfer (lib comment on detectTransfer below).
    fetchAll(() => supabase
      .from('bank_transactions')
      .select('id, company_id, account_id, transaction_date, amount, transaction_type, description')
      .order('id')),
  ])

  const catById = new Map(categories.map(c => [c.id, c]))
  const descByTxId = new Map(bankTxs.map(b => [b.id, b.description]))

  // ---- Transfers between Rabona and Espargos, and between own accounts ----
  // The receiving side's bank line often does not say who sent the money
  // (Espargos: "1Bank - Credit Advice BOC Transfer ESPARGOS LTD" looks the
  // same for a transfer from Rabona and from a shareholder). The other leg
  // tells: an opposite bank line for the same amount within 5 days whose
  // PAYING side names the receiving company ("... BOC Transfer ESPARGOS LTD"
  // on Rabona's current account; "... BOC Transfer RABONA HOLDIN..." for
  // Rabona's current account → Mastercard).
  const companyById = new Map(companies.map(c => [c.id, c]))
  const accountById = new Map(accounts.map(a => [a.id, a]))
  const shortName = (name) => (String(name || '').startsWith('Rabona') ? 'Rabona' : String(name || ''))
  const firstWord = (name) => String(name || '').split(/\s+/)[0].toLowerCase()
  const accountLabel = (acc) => (/master/i.test(acc?.name || '') ? 'Mastercard Account' : 'Current Account')
  const findCat = (name, direction) => categories.find(c => c.name === name && c.is_active && c.direction === direction)
  const findSub = (cat, name) => (cat && name ? subcategories.find(sc => sc.category_id === cat.id && sc.name === name) : null)
  const dayDiff = (a, b) => Math.abs((new Date(a) - new Date(b)) / 86400000)
  const TRANSFER_DAYS = 5
  const REF_DAYS = 31
  // Bank of Cyprus 9-digit transaction reference: a transfer between two of
  // our accounts carries the SAME number on both statements (e.g. 293851538
  // on Rabona's "Transfer ... ESPARGOS LTD" and on Espargos' "Credit
  // Advice"). The same number can also repeat on unrelated lines of ONE
  // account (a TIPS transfer and its fee, loan principal and interest), so a
  // reference match also needs the same amount, opposite direction and a
  // different company or account.
  const refsOf = (text) => new Set(String(text || '').match(/(?<!\d)\d{9}(?!\d)/g) || [])

  function detectTransfer(tx) {
    const amt = Math.abs(Number(tx.amount || 0))
    if (!amt || !tx.transaction_date) return null
    const isIn = tx.transaction_type === 'credit'
    const myRefs = refsOf(tx.description)
    const sharesRef = (b) => [...refsOf(b.description)].some(r => myRefs.has(r))
    const others = allBankTxs
      .filter(b => b.id !== tx.id
        && b.transaction_type !== tx.transaction_type
        && Math.abs(Math.abs(Number(b.amount || 0)) - amt) < 0.005
        && (b.company_id !== tx.company_id || (b.account_id && tx.account_id && b.account_id !== tx.account_id))
        && b.transaction_date
        && dayDiff(b.transaction_date, tx.transaction_date) <= (sharesRef(b) ? REF_DAYS : TRANSFER_DAYS))
      .map(b => ({ b, ref: sharesRef(b) }))
      // Same reference number first, then the closest date.
      .sort((x, y) => (y.ref - x.ref) ||
        (dayDiff(x.b.transaction_date, tx.transaction_date) - dayDiff(y.b.transaction_date, tx.transaction_date)))
    for (const { b: o, ref } of others) {
      const payer = isIn ? o : tx
      const receiver = isIn ? tx : o
      const payerText = String(payer.description || '').toLowerCase()
      const receiverCompany = companyById.get(receiver.company_id)
      if (!receiverCompany) continue
      // Without a shared reference: between Rabona and Espargos the paying
      // line must name the receiver; between two accounts of the SAME
      // company a shared reference is required (a shareholder's cash deposit
      // on the Mastercard can look like a transfer from the current account).
      if (!ref) {
        if (o.company_id === tx.company_id) continue
        if (!payerText.includes(firstWord(receiverCompany.name))) continue
      }
      let catName, subName
      if (o.company_id !== tx.company_id) {
        const payerCompany = companyById.get(payer.company_id)
        catName = isIn ? 'Intercompany Funding' : 'Transfers to Connected Accounts'
        subName = isIn ? `From ${shortName(payerCompany?.name)} — Direct Transfer` : `Transfers to ${shortName(receiverCompany.name)}`
      } else if (o.account_id && tx.account_id && o.account_id !== tx.account_id) {
        const from = accountLabel(accountById.get(payer.account_id))
        const to = accountLabel(accountById.get(receiver.account_id))
        catName = isIn ? 'Movement Between Accounts (in)' : 'Movement Between Accounts'
        subName = isIn ? `${to} ← ${from}` : `${from} → ${to}`
      } else {
        continue
      }
      const cat = findCat(catName, isIn ? 'in' : 'out')
      if (!cat) continue
      const sub = findSub(cat, subName)
      const otherWhere = o.company_id !== tx.company_id
        ? (companyById.get(o.company_id)?.name || 'the other company')
        : (accountById.get(o.account_id)?.name || 'the other account')
      return {
        category_id: cat.id,
        category_name: cat.name,
        subcategory_id: sub ? sub.id : '',
        subcategory_name: sub ? sub.name : '',
        date: null,
        reference_number: '',
        vendor: '',
        score: 1,
        matchedOn: `transfer: ${ref ? 'same bank reference, ' : ''}matching ${isIn ? 'payment out' : 'payment in'} of €${amt.toFixed(2)} on ` +
          `${o.transaction_date.split('-').reverse().join('/')} in ${otherWhere}`,
        transferCounterpart: { bank_transaction_id: o.id, company_id: o.company_id, account_id: o.account_id },
      }
    }
    return null
  }

  // ---- Invoice pairing for incoming payments (lib/invoiceMatchSuggest.js) ----
  // Which client(s) each invoice number belongs to.
  const clientsByInvoiceNo = new Map()
  for (const inv of invoices) {
    if (!inv.invoice_number || !inv.client_id) continue
    const n = normalizeInvoiceNumber(inv.invoice_number)
    if (!clientsByInvoiceNo.has(n)) clientsByInvoiceNo.set(n, new Set())
    clientsByInvoiceNo.get(n).add(inv.client_id)
  }
  // Invoices already quoted on a saved incoming payment (never suggested
  // again), and which clients each payer has paid for before.
  const usedInvoiceNumbers = new Set()
  const payerHistory = []
  for (const e of expenses) {
    if (e.direction !== 'in' || !e.invoice_number) continue
    const paidClients = new Set()
    for (const raw of String(e.invoice_number).split(',')) {
      const n = normalizeInvoiceNumber(raw.trim())
      for (const cid of clientsByInvoiceNo.get(n) || []) {
        usedInvoiceNumbers.add(`${cid}|${n}`)
        paidClients.add(cid)
      }
    }
    const desc = e.bank_transaction_id ? descByTxId.get(e.bank_transaction_id) : e.vendor
    const tokens = payeeTokens(desc)
    if (paidClients.size && (tokens.size || payerName(desc))) {
      payerHistory.push({ tokens, name: payerName(desc), clients: paidClients })
    }
  }
  const payerClientIds = (description) => {
    const t = payeeTokens(description)
    const name = payerName(description)
    const out = new Set()
    for (const h of payerHistory) {
      const match = name && h.name ? samePayer(name, h.name) : similarity(t, h.tokens) >= MIN_SCORE
      if (match) h.clients.forEach(c => out.add(c))
    }
    return out
  }
  const { matchPayment, candidatesFor } = buildInvoiceMatcher({ invoices, clients, usedInvoiceNumbers, payerClientIds })
  const catByName = (name) => categories.find(c => c.name === name && c.is_active && c.direction === 'in')
  const clientPaymentCat = catByName('Client Payment')
  const clientReimbCat = catByName('Client Reimbursement')

  // Resolve each fixed rule's category / subcategory names to ids once.
  const rules = FIXED_RULES.map(r => {
    const cat = categories.find(c => c.name === r.category && c.is_active && c.direction === 'out')
    const sub = cat && subcategories.find(sc => sc.category_id === cat.id && sc.name === r.subcategory)
    return cat ? { ...r, cat, sub } : null
  }).filter(Boolean)

  // Every usable past payment, per direction, with its word sets.
  const history = { in: [], out: [] }

  for (const e of expenses) {
    const cat = catById.get(e.category_id)
    if (!cat || !cat.is_active || PLACEHOLDER_CATEGORIES.has(cat.name)) continue
    if (e.is_split || e.split_group_id) continue
    const dir = e.direction === 'in' ? 'in' : 'out'
    const descTokens = payeeTokens(e.bank_transaction_id ? descByTxId.get(e.bank_transaction_id) : null)
    const vendorTokens = payeeTokens(e.vendor)
    if (!descTokens.size && !vendorTokens.size) continue
    const histText = e.bank_transaction_id ? descByTxId.get(e.bank_transaction_id) : e.vendor
    history[dir].push({
      isFee: isFeeLine(histText),
      descTokens,
      vendorTokens,
      category_id: e.category_id,
      category_name: cat.name,
      subcategory_id: e.subcategory_id || '',
      subcategory_name: e.subcategory_name || '',
      date: e.date,
      updated_at: e.updated_at,
      vendor: e.vendor || '',
      reference_number: e.reference_number || '',
    })
  }

  // Incoming payments: whatever is suggested, also attach the open invoices
  // this payer could be paying, for the pick list in the Finalize window.
  return function suggestWithCandidates(transaction) {
    const s = suggest(transaction)
    if (!transaction || transaction.transaction_type !== 'credit' || s?.transferCounterpart) return s
    const c = candidatesFor({ description: transaction.description, date: transaction.transaction_date })
    if (!c.invoices.length) return s
    return { ...(s || {}), invoiceCandidates: c.invoices, payerKnown: c.payerKnown }
  }

  function suggest(transaction) {
    if (!transaction) return null
    const dir = transaction.transaction_type === 'credit' ? 'in' : 'out'

    // A transfer between the two companies / own accounts wins over
    // everything else (history, fixed rules, invoice pairing).
    if (!isFeeLine(transaction.description)) {
      const t = detectTransfer(transaction)
      if (t) return t
    }

    if (dir === 'out' && !isFeeLine(transaction.description)) {
      const rule = rules.find(r => r.test(transaction.description))
      if (rule) {
        return {
          category_id: rule.cat.id,
          category_name: rule.cat.name,
          subcategory_id: rule.sub ? rule.sub.id : '',
          subcategory_name: rule.sub ? rule.sub.name : '',
          date: null,
          reference_number: '',
          vendor: '',
          score: 1,
          matchedOn: rule.label,
        }
      }
    }

    if (dir === 'in' && clientPaymentCat && clientReimbCat) {
      const m = matchPayment({
        description: transaction.description,
        amount: transaction.amount,
        date: transaction.transaction_date,
      })
      if (m) {
        const pay = m.invoices.filter(i => i.kind === 'payment')
        const reim = m.invoices.filter(i => i.kind === 'reimbursement')
        const nums = (list) => list.map(i => i.number).join(', ')
        const sum = (list) => Math.round(list.reduce((s, i) => s + i.amount, 0) * 100) / 100
        const client = m.invoices[0].client_name
        const base = {
          subcategory_id: '',
          subcategory_name: client,
          date: null,
          reference_number: '',
          vendor: '',
          score: 1,
          matchedOn: `invoice pairing (${m.how})`,
          invoiceMatch: m,
        }
        if (pay.length && reim.length) {
          return {
            ...base,
            category_id: '',
            category_name: 'Client Payment + Client Reimbursement',
            invoice_number: nums(m.invoices),
            split: {
              client_name: client,
              payment: { amount: sum(pay), invoice_number: nums(pay) },
              reimbursement: { amount: sum(reim), invoice_number: nums(reim) },
            },
          }
        }
        const cat = pay.length ? clientPaymentCat : clientReimbCat
        return { ...base, category_id: cat.id, category_name: cat.name, invoice_number: nums(m.invoices) }
      }
    }

    const byHistory = historySuggest(transaction, dir)

    // Incoming BOC transfer ("1Bank - Credit Advice ...") that is neither a
    // transfer from the other company / own account (no matching bank line)
    // nor an invoice payment: money from a shareholder. Suggest Shareholder
    // Funding with the shareholder LEFT EMPTY, so it is always chosen by hand
    // (Betija, 2 Dec 2026). NOT for refunds (refund / credit voucher /
    // reversal / chargeback wording, or an airline), and not when the line
    // names someone other than the company itself who was booked as something
    // else before: then the history wins.
    if (dir === 'in' && /credit\s+advice/i.test(transaction.description || '')) {
      const text = String(transaction.description || '')
      const isRefund = /\b(refund|credit\s*vouch|voucher|reversal|reversed|chargeback|return\s+of\s+funds)\b/i.test(text)
        || isAirlinePayment(text.replace(/credit\s+advice/ig, ''))
      const ownWords = payeeTokens(companyById.get(transaction.company_id)?.name || '')
      const otherWords = [...payeeTokens(text)].filter(w => !ownWords.has(w) && !['holdin', 'holdings'].includes(w))
      const namedElsewhere = byHistory && otherWords.length > 0 &&
        byHistory.category_name !== 'Shareholder Funding' && byHistory.score >= 0.5
      if (isRefund) return byHistory
      if (!namedElsewhere) {
        const sf = categories.find(c => c.name === 'Shareholder Funding' && c.is_active && c.direction === 'in')
        if (sf) {
          return {
            category_id: sf.id,
            category_name: sf.name,
            subcategory_id: '',
            subcategory_name: '',
            date: null,
            reference_number: '',
            vendor: '',
            score: 1,
            matchedOn: 'incoming bank transfer with no matching transfer or invoice: choose the shareholder (YK / BK)',
            needsShareholder: true,
          }
        }
      }
    }
    return byHistory
  }

  // Closest earlier booking of the same payee (same company, same direction).
  function historySuggest(transaction, dir) {
    const tokens = payeeTokens(transaction.description)
    if (!tokens.size) return null

    const txIsFee = isFeeLine(transaction.description)
    let best = null
    let bestScore = 0
    for (const h of history[dir]) {
      if (h.isFee !== txIsFee) continue
      const score = Math.max(similarity(tokens, h.descTokens), similarity(tokens, h.vendorTokens))
      if (score < MIN_SCORE) continue
      if (score > bestScore + 1e-9 || (Math.abs(score - bestScore) <= 1e-9 && isNewer(h, best))) {
        best = h
        bestScore = score
      }
    }
    if (!best) return null
    const { descTokens, vendorTokens, isFee, ...rest } = best
    return {
      ...rest,
      score: bestScore,
      matchedOn: bestScore >= 0.999 ? 'same payee wording' : `closest payee wording (${Math.round(bestScore * 100)}%)`,
    }
  }
}
