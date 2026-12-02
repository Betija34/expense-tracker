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

  const [categories, subcategories, expenses, bankTxs] = await Promise.all([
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

  return function suggest(transaction) {
    if (!transaction) return null
    const dir = transaction.transaction_type === 'credit' ? 'in' : 'out'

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
