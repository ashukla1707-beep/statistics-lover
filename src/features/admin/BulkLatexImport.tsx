import { useMemo, useState } from 'react'
import { MathContent } from '../../components/math/MathContent'
import { saveManagedQuestion } from './questionBankService'
import '../../styles/bulk-latex-import.css'

type Parsed = { number:number; prompt:string; options:string[]; type:'single_choice'|'multiple_choice'|'numeric'|'short_text'; answer:string|null; confidence:'review'|'ready' }
type Props={subjectId:string;moduleId:string|null;lectureId:string|null;onSaved:()=>Promise<void>|void}
function clean(value:string){return value.replace(/\\\\begin\{(?:enumerate|itemize)\}(?:\[[^\]]*\])?/g,'').replace(/\\\\end\{(?:enumerate|itemize)\}/g,'').trim()}
function parsePaper(source:string):Parsed[]{
 const answers=new Map<number,string>()
 const answerSection=source.match(/(?:answer\s*key|answers)\s*:?([\s\S]*)$/i)?.[1]??''
 for(const m of answerSection.matchAll(/(?:Q(?:uestion)?\s*)?(\d+)\s*[.)\-:]\s*([A-E]|T(?:rue)?|F(?:alse)?|[-+]?\d+(?:\.\d+)?)/gi))answers.set(Number(m[1]),m[2])
 const body=source.replace(/(?:answer\s*key|answers)\s*:?([\s\S]*)$/i,'')
 const chunks=[...body.matchAll(/\\\\item(?:\s*\[[^\]]*\])?\s*([\s\S]*?)(?=\\\\item(?:\s*\[[^\]]*\])?\s*|$)/g)].map(x=>x[1].trim()).filter(Boolean)
 const fallback=chunks.length?chunks:body.split(/(?=^\s*\d+[.)]\s)/m).map(x=>x.trim()).filter(Boolean)
 return fallback.map((chunk,index)=>{
  const number=Number(chunk.match(/^(?:Q(?:uestion)?\s*)?(\d+)[.)\s:-]*/i)?.[1]??index+1)
  const optionMatches=[...chunk.matchAll(/\\\\(?:item\s*\[([A-E])\]|textbf\{([A-E])\}\.?)\s*([\s\S]*?)(?=\\\\(?:item\s*\[[A-E]\]|textbf\{[A-E]\})|$)/g)]
  const options=optionMatches.map(m=>clean(m[3]).replace(/\s+/g,' ').trim()).filter(Boolean)
  const prompt=clean(chunk.replace(/\\\\begin\{(?:enumerate|itemize)\}[\s\S]*?\\\\end\{(?:enumerate|itemize)\}/g,'')).replace(/^\d+[.)]\s*/,'').trim()
  const isNumeric=/numerical answer|NAT|enter.*value/i.test(prompt)
  const isTrueFalse=/true\s*\/\s*false/i.test(prompt)
  const type:Parsed['type']=isNumeric?'numeric':isTrueFalse?'single_choice':options.length?(options.length>4?'multiple_choice':'single_choice'):'short_text'
  return {number,prompt,options:isTrueFalse?['True','False']:options,type,answer:answers.get(number)??null,confidence:prompt.length>15?'ready':'review'}
 }).filter(q=>q.prompt.length>0)
}
export function BulkLatexImport({subjectId,moduleId,lectureId,onSaved}:Props){
 const [open,setOpen]=useState(false),[source,setSource]=useState(''),[busy,setBusy]=useState(false),[message,setMessage]=useState('')
 const parsed=useMemo(()=>parsePaper(source),[source])
 async function saveAll(){
  if(!parsed.length)return
  setBusy(true);setMessage('')
  try{
   for(const q of parsed){
    const answerIndex=q.options.findIndex(o=>q.answer?.toUpperCase()===String.fromCharCode(65+q.options.indexOf(o)))
    const options=q.options.map((text,position)=>({text,position,isCorrect:answerIndex===position}))
    await saveManagedQuestion({id:null,subjectId,moduleId,lectureId,type:q.type,difficulty:'medium',source:'original',sourceLabel:'Bulk LaTeX import',sourceYear:null,prompt:q.prompt,explanation:'',marks:1,negativeMarks:0,status:'draft',options,answerText:q.type==='short_text'?'':q.answer??'',numericAnswer:q.type==='numeric'&&q.answer?Number(q.answer):null,numericTolerance:0})
   }
   setMessage(`Saved ${parsed.length} questions as drafts.`);await onSaved();setSource('')
  }catch(e){setMessage(e instanceof Error?e.message:'Import failed. Some earlier questions may already have been saved.')}
  finally{setBusy(false)}
 }
 return <section className="bulk-latex-import admin-panel">
  <div className="admin-panel-heading"><div><span className="eyebrow">Question paper import</span><h2>Bulk LaTeX Import</h2><p>Paste one complete LaTeX paper. Questions are previewed separately and saved as drafts.</p></div><button className="button button-small" type="button" onClick={()=>setOpen(v=>!v)}>{open?'Close':'Open importer'}</button></div>
  {open&&<><label className="form-field"><span>Complete LaTeX source</span><textarea rows={12} value={source} onChange={e=>setSource(e.target.value)} placeholder="Paste the complete paper including \begin{enumerate} ..."/></label>
   <div className="bulk-import-summary">{parsed.length} questions detected</div>
   {parsed.map(q=><article className="bulk-import-question" key={q.number}><div className="question-tags"><span>Q{q.number}</span><span>{q.type.replace('_',' ')}</span><span>{q.confidence==='review'?'Needs review':'Detected'}</span></div><MathContent content={q.prompt}/>{q.options.map((o,i)=><p key={i}>{String.fromCharCode(65+i)}. <MathContent content={o}/></p>)}{q.answer&&<small>Answer key detected: {q.answer}</small>}</article>)}
   <div className="admin-form-actions"><button className="button button-small" type="button" disabled={!parsed.length||busy} onClick={()=>void saveAll()}>{busy?'Saving…':`Save ${parsed.length} as drafts`}</button></div>
   {message&&<p role="status">{message}</p>}
  </>}
 </section>
}
