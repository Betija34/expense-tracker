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
// How a payee is matched, strongest first:
//   1. Same bank description once dates, amounts, reference numbers,
//      punctuation and "EUR" are stripped (e.g. two Aegean card payments).
//   2. A payee name the user typed on an earlier expense (the Vendor field)
//      appears word for word inside the new bank description. When several
//      do, the longest name wins.
// "Most recent" = latest expense date, then latest update. (Betija's rule,
// 2 Dec 2026: always the category used most recently, not the most frequent.)

import { supabase } from '../supabaseClient'

const PLACEHOLDER_CATEGORIES = new Set(['Uncategorized', 'Uncategorized (in)'])
const DROP_TOKENS = new Set(['eur'])
const MIN_VENDOR_KEY_LENGTH = 4

// Bank of Cyprus account numbers (12 digits starting 357, e.g. 357032438089
// Rabona current, 357535881125 Rabona Mastercard, 357035271533 Espargos).
// They are what tells one transfer from another (Rabona to Rabona between
// accounts vs Rabona to Espargos), so they are kept in the key while every
// other number (dates, amounts, references) is dropped.
const ACCOUNT_NUMBER = /(?<!\d)357\d{9}(?!\d)/g

// Lowercase, letters only (any alphabet, so Greek payees work), no other
// digits, single spaces, single-letter fragments and "eur" removed, then any
// account numbers appended as "acct<number>" tokens.
export function payeeKey(text) {
  if (!text) return ''
  const str = String(text)
  const words = str
    .toLowerCase()
    .replace(/[^\p{L}]+/gu, ' ')
    .split(' ')
    .filter(w => w.length > 1 && !DROP_TOKENS.has(w))
  const accounts = [...new Set(str.match(ACCOUNT_NUMBER) || [])].map(n => `acct${n}`)
  return [...words, ...accounts].join(' ')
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

  // direction → Map(key → latest entry)
  const byDescKey = { in: new Map(), out: new Map() }
  const byVendorKey = { in: new Map(), out: new Map() }

  for (const e of expenses) {
    const cat = catById.get(e.category_id)
    if (!cat || !cat.is_active || PLACEHOLDER_CATEGORIES.has(cat.name)) continue
    if (e.is_split || e.split_group_id) continue
    const dir = e.direction === 'in' ? 'in' : 'out'

    const entry = {
      category_id: e.category_id,
      category_name: cat.name,
      subcategory_id: e.subcategory_id || '',
      subcategory_name: e.subcategory_name || '',
      date: e.date,
      updated_at: e.updated_at,
      vendor: e.vendor || '',
      reference_number: e.reference_number || '',
    }

    const descKey = payeeKey(e.bank_transaction_id ? descByTxId.get(e.bank_transaction_id) : null)
    if (descKey && isNewer(entry, byDescKey[dir].get(descKey))) byDescKey[dir].set(descKey, entry)

    const vendorKey = payeeKey(e.vendor)
    if (vendorKey.length >= MIN_VENDOR_KEY_LENGTH && isNewer(entry, byVendorKey[dir].get(vendorKey))) {
      byVendorKey[dir].set(vendorKey, entry)
    }
  }

  return function suggest(transaction) {
    if (!transaction) return null
    const dir = transaction.transaction_type === 'credit' ? 'in' : 'out'
    const key = payeeKey(transaction.description)
    if (!key) return null

    // 1. Same bank description, or a typed payee name equal to it.
    const exactCandidates = [byDescKey[dir].get(key), byVendorKey[dir].get(key)].filter(Boolean)
    if (exactCandidates.length) {
      const best = exactCandidates.reduce((a, b) => (isNewer(b, a) ? b : a))
      return { ...best, matchedOn: 'same bank description' }
    }

    // 2. A typed payee name contained, as whole words, in the description.
    const padded = ` ${key} `
    let best = null
    let bestLen = 0
    for (const [vKey, entry] of byVendorKey[dir]) {
      if (!padded.includes(` ${vKey} `)) continue
      if (vKey.length > bestLen || (vKey.length === bestLen && isNewer(entry, best))) {
        best = entry
        bestLen = vKey.length
      }
    }
    return best ? { ...best, matchedOn: `payee "${best.vendor}"` } : null
  }
}
