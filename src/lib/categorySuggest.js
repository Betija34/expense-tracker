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

const PLACEHOLDER_CATEGORIES = new Set(['Uncategorized', 'Uncategorized (in)'])

// Words the bank prints on many unrelated lines. They say nothing about who
// was paid, so they are ignored when comparing payees.
const BOILERPLATE = new Set([
  'bank', 'boc', 'transfer', 'transf', 'internet', 'debit', 'credit', 'eur',
  'card', 'purchase', 'sale', 'auth', 'pos', 'payment', 'cy', 'cyp',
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
  const str = String(text)
  const words = str
    .toLowerCase()
    .replace(/[^\p{L}]+/gu, ' ')
    .split(' ')
    .filter(w => w.length > 1 && !BOILERPLATE.has(w))
  const accounts = (str.match(ACCOUNT_NUMBER) || []).map(n => `acct${n}`)
  return new Set([...words, ...accounts])
}

// Overlap of two word sets: shared words / all words (0 to 1).
function similarity(a, b) {
  if (!a.size || !b.size) return 0
  let shared = 0
  for (const w of a) if (b.has(w)) shared++
  return shared / (a.size + b.size - shared)
}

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

  const [categories, expenses, bankTxs] = await Promise.all([
    fetchAll(() => supabase
      .from('expense_categories')
      .select('id, name, is_active, direction')
      .order('id')),
    fetchAll(() => supabase
      .from('expenses')
      .select('id, date, updated_at, vendor, direction, category_id, subcategory_id, subcategory_name, is_split, split_group_id, bank_transaction_id, reference_number')
      .eq('company_id', companyId)
      .not('category_id', 'is', null)
      .order('id')),
    fetchAll(() => supabase
      .from('bank_transactions')
      .select('id, description')
      .eq('company_id', companyId)
      .eq('status', 'matched')
      .order('id')),
  ])

  const catById = new Map(categories.map(c => [c.id, c]))
  const descByTxId = new Map(bankTxs.map(b => [b.id, b.description]))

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
    history[dir].push({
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

  return function suggest(transaction) {
    if (!transaction) return null
    const dir = transaction.transaction_type === 'credit' ? 'in' : 'out'
    const tokens = payeeTokens(transaction.description)
    if (!tokens.size) return null

    let best = null
    let bestScore = 0
    for (const h of history[dir]) {
      const score = Math.max(similarity(tokens, h.descTokens), similarity(tokens, h.vendorTokens))
      if (score < MIN_SCORE) continue
      if (score > bestScore + 1e-9 || (Math.abs(score - bestScore) <= 1e-9 && isNewer(h, best))) {
        best = h
        bestScore = score
      }
    }
    if (!best) return null
    const { descTokens, vendorTokens, ...rest } = best
    return {
      ...rest,
      score: bestScore,
      matchedOn: bestScore >= 0.999 ? 'same payee wording' : `closest payee wording (${Math.round(bestScore * 100)}%)`,
    }
  }
}
