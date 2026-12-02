import { useState, useRef } from 'react'
import { supabase } from '../../supabaseClient'
import { LinkInterCompanyModal } from './LinkInterCompanyModal'
import { FinalizeTransaction } from '../BankParser/FinalizeTransaction'

/**
 * LinkTransferFlow — link a transfer to its other leg, including a leg that is
 * imported in the Bank Parser but not finalized yet.
 *
 *   1. Shows LinkInterCompanyModal (finalized counterparts → 🔗 Link, as before;
 *      plus pending bank rows of the other leg → "Finalize & link").
 *   2. "Finalize & link" opens that bank row's Finalize window with the
 *      matching category / subcategory pre-filled in blue
 *      (e.g. Intercompany Funding › From Rabona — Direct Transfer).
 *   3. When the user saves it, both expenses are linked
 *      (expenses.linked_expense_id on both rows), same as the 🔗 Link button.
 *
 * Used after finalizing a transfer in the Bank Parser and from View Expenses.
 */
export function LinkTransferFlow({ expense, currentCompany, onClose, onSaved }) {
  const [finalizeOther, setFinalizeOther] = useState(null)
  const savedRef = useRef(false)

  const openFinalizeOther = async ({ bankTransaction, companyId, companyName, counterpart }) => {
    let suggestion = null
    if (counterpart) {
      const { data: cats } = await supabase
        .from('expense_categories')
        .select('id, name, direction')
        .eq('name', counterpart.category)
        .eq('is_active', true)
      const cat = (cats || []).find(c => c.direction === counterpart.direction) || (cats || [])[0]
      if (cat) {
        let sub = null
        if (counterpart.subcategory) {
          const { data: subs } = await supabase
            .from('expense_subcategories')
            .select('id, name')
            .eq('category_id', cat.id)
            .eq('name', counterpart.subcategory)
          sub = (subs || [])[0] || null
        }
        suggestion = {
          category_id: cat.id,
          category_name: cat.name,
          subcategory_id: sub ? sub.id : '',
          subcategory_name: sub ? sub.name : '',
          date: null,
          reference_number: '',
          vendor: '',
          matchedOn: `transfer link (other leg of ${expense.reference_number || 'this transfer'})`,
        }
      }
    }
    setFinalizeOther({ transaction: bankTransaction, companyId, companyName, suggestion })
  }

  const linkBoth = async (otherExpenseId) => {
    const { error: errA } = await supabase
      .from('expenses').update({ linked_expense_id: otherExpenseId }).eq('id', expense.id)
    if (errA) throw errA
    const { error: errB } = await supabase
      .from('expenses').update({ linked_expense_id: expense.id }).eq('id', otherExpenseId)
    if (errB) {
      await supabase.from('expenses').update({ linked_expense_id: null }).eq('id', expense.id)
      throw errB
    }
  }

  if (finalizeOther) {
    return (
      <FinalizeTransaction
        transaction={finalizeOther.transaction}
        companyId={finalizeOther.companyId}
        companyName={finalizeOther.companyName}
        suggestion={finalizeOther.suggestion}
        onSave={async (res) => {
          savedRef.current = true
          try {
            if (res?.expenseId) await linkBoth(res.expenseId)
            onSaved && onSaved()
            onClose && onClose()
          } catch (e) {
            console.error('Link after finalize failed:', e)
            alert(`The ${finalizeOther.companyName} entry was saved, but linking failed: ${e.message || e}\nUse the 🔗 button in View Expenses to link it.`)
            onSaved && onSaved()
            onClose && onClose()
          }
        }}
        onClose={() => {
          // After a save, onSave above closes everything; only a cancel goes
          // back to the link window.
          if (!savedRef.current) setFinalizeOther(null)
        }}
      />
    )
  }

  return (
    <>
      <LinkInterCompanyModal
        expense={expense}
        currentCompany={currentCompany}
        onClose={onClose}
        onSaved={onSaved}
        onFinalizeOther={openFinalizeOther}
      />
    </>
  )
}
