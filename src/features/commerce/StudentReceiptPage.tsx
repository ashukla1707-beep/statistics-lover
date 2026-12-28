import { useEffect,useState } from 'react'
import { Link,useParams } from 'react-router-dom'
import { requireSupabase } from '../../services/supabase/client'
type ReceiptRow={id:string;receipt_number:string;student_name:string|null;student_email:string|null;course_title:string;batch_title:string;currency:string;subtotal_minor:number;discount_minor:number;total_minor:number;issued_at:string;order:{order_number:string;provider:string;provider_payment_reference:string|null;paid_at:string|null;created_at:string;status:string}|null}
const money=(minor:number,currency:string)=>new Intl.NumberFormat('en-IN',{style:'currency',currency,maximumFractionDigits:2}).format(minor/100)
export function StudentReceiptPage(){
 const {orderId}=useParams();const [receipt,setReceipt]=useState<ReceiptRow|null>(null);const [loading,setLoading]=useState(true);const [error,setError]=useState<string|null>(null)
 useEffect(()=>{
  let active=true
  if(!orderId){setError('Receipt not found.');setLoading(false);return}
  void (async()=>{
   try{
    const {data,error:queryError}=await requireSupabase().from('commerce_receipts').select(`
     id,receipt_number,student_name,student_email,course_title,batch_title,currency,subtotal_minor,discount_minor,total_minor,issued_at,
     order:commerce_orders!commerce_receipts_order_id_fkey(order_number,provider,provider_payment_reference,paid_at,created_at,status)
    `).eq('order_id',orderId).maybeSingle()
    if(!active)return
    if(queryError)throw queryError
    if(!data){setError('No receipt is available for this order.');return}
    setReceipt(data as unknown as ReceiptRow)
   }catch(e){
    if(active)setError(e instanceof Error?e.message:'Unable to load receipt.')
   }finally{
    if(active)setLoading(false)
   }
  })()
  return()=>{active=false}
 },[orderId])
 return <section className="commerce-orders-page"><div className="container commerce-orders-shell">
 <div className="learning-hero-actions receipt-actions"><Link className="button button-small button-secondary" to="/orders">Back to My Orders</Link><button className="button button-small" type="button" onClick={()=>window.print()} disabled={!receipt}>Print / Save PDF</button></div>
 {loading?<div className="learning-empty-card"><h2>Loading receipt…</h2></div>:error?<div className="admin-alert admin-alert-error">{error}</div>:receipt&&<article className="student-receipt" aria-label="Payment receipt">
 <header className="student-receipt-header"><div><span className="eyebrow">Statistics Lover</span><h1>Payment Receipt</h1><p>Official transaction record</p></div><strong>{receipt.receipt_number}</strong></header>
 <div className="student-receipt-status"><span>Payment status</span><strong>{receipt.order?.status==='refunded'?'Refunded':'Paid / Verified'}</strong></div>
 <div className="student-receipt-grid">
 <div><small>Receipt number</small><strong>{receipt.receipt_number}</strong></div><div><small>Order number</small><strong>{receipt.order?.order_number??'—'}</strong></div>
 <div><small>Issued on</small><strong>{new Date(receipt.issued_at).toLocaleString()}</strong></div><div><small>Payment date</small><strong>{receipt.order?.paid_at?new Date(receipt.order.paid_at).toLocaleString():'—'}</strong></div>
 <div><small>Student</small><strong>{receipt.student_name||'Student'}</strong></div><div><small>Email</small><strong>{receipt.student_email||'—'}</strong></div>
 <div><small>Course</small><strong>{receipt.course_title}</strong></div><div><small>Batch</small><strong>{receipt.batch_title}</strong></div>
 <div><small>Payment provider</small><strong>{receipt.order?.provider??'—'}</strong></div><div><small>Transaction reference</small><strong>{receipt.order?.provider_payment_reference??'—'}</strong></div>
 </div><div className="student-receipt-totals"><div><span>Subtotal</span><strong>{money(receipt.subtotal_minor,receipt.currency)}</strong></div>
 {receipt.discount_minor>0&&<div><span>Discount</span><strong>− {money(receipt.discount_minor,receipt.currency)}</strong></div>}
 <div className="student-receipt-total"><span>Total paid</span><strong>{money(receipt.total_minor,receipt.currency)}</strong></div></div>
 <footer>Thank you for learning with Statistics Lover. This receipt is generated electronically.</footer>
 </article>}
 </div></section>
}
