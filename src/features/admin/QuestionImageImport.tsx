import { useState } from 'react'
import { MathContent } from '../../components/math/MathContent'
import { requireSupabase } from '../../services/supabase/client'
import { saveManagedQuestion, type AssessmentQuestionType } from './questionBankService'
import '../../styles/question-image-import.css'

type ExtractedOption={text:string;is_correct:boolean}
type ExtractedQuestion={question_type:AssessmentQuestionType;prompt:string;options:ExtractedOption[];answer_text:string|null;numeric_answer:number|null;explanation:string;confidence:number;review_note:string;saved?:boolean}
type Props={subjectId:string;moduleId:string|null;lectureId:string|null;userId:string;onSaved:()=>Promise<void>|void}
const MAX_FILE_BYTES=20*1024*1024
const ALLOWED=new Set(['application/pdf','image/jpeg','image/png','image/webp'])
const errorText=(e:unknown)=>e instanceof Error?e.message:'Could not process this file.'

export function QuestionImageImport({subjectId,moduleId,lectureId,userId,onSaved}:Props){
 const [file,setFile]=useState<File|null>(null),[questions,setQuestions]=useState<ExtractedQuestion[]>([])
 const [busy,setBusy]=useState(false),[message,setMessage]=useState(''),[error,setError]=useState(''),[uploadedPath,setUploadedPath]=useState<string|null>(null)
 async function extract(){
  if(!file)return
  setBusy(true);setError('');setMessage('Uploading original file to private storage…')
  try{
   const client=requireSupabase(),ext=file.name.split('.').pop()?.toLowerCase()||'bin'
   const path=userId+'/'+crypto.randomUUID()+'.'+ext
   const {error:uploadError}=await client.storage.from('assessment-question-sources').upload(path,file,{contentType:file.type,upsert:false})
   if(uploadError)throw uploadError
   setUploadedPath(path);setMessage('Reading printed and handwritten questions…')
   const {data,error:functionError}=await client.functions.invoke('extract-assessment-questions',{body:{path,fileName:file.name,mimeType:file.type}})
   if(functionError)throw functionError
   if(!data||!Array.isArray(data.questions))throw new Error('Unexpected extraction response.')
   setQuestions(data.questions.map((q:ExtractedQuestion)=>({...q,saved:false})));setMessage('Check every extracted question and answer before saving.')
  }catch(e){setError(errorText(e));setMessage('')}finally{setBusy(false)}
 }
 function patch(index:number,patch:Partial<ExtractedQuestion>){setQuestions(rows=>rows.map((q,i)=>i===index?{...q,...patch}:q))}
 async function saveReviewed(){
  const pending=questions.map((q,index)=>({q,index})).filter(({q})=>!q.saved)
  if(!pending.length)return
  setBusy(true);setError('');let savedNow=0
  try{
   for(const {q,index} of pending){
    if(q.prompt.trim().length<2)throw new Error('Every question needs valid question text.')
    if(q.question_type==='single_choice'||q.question_type==='multiple_choice'){
     if(q.options.length<2||q.options.some(o=>!o.text.trim()))throw new Error('Each choice question needs at least two non-empty options.')
     const correct=q.options.filter(o=>o.is_correct).length
     if(correct===0)throw new Error('Each choice question needs at least one correct answer.')
     if(q.question_type==='single_choice'&&correct!==1)throw new Error('Single-choice questions must have exactly one correct answer.')
    }
    if(q.question_type==='numeric'&&(q.numeric_answer===null||!Number.isFinite(q.numeric_answer)))throw new Error('A numeric question is missing its valid answer.')
    if(q.question_type==='short_text'&&!q.answer_text?.trim())throw new Error('A short-text question is missing its expected answer.')
    await saveManagedQuestion({id:null,subjectId,moduleId,lectureId,type:q.question_type,difficulty:'medium',source:'original',sourceLabel:'',sourceYear:null,prompt:q.prompt.trim(),explanation:q.explanation||'',marks:1,negativeMarks:0,status:'draft',options:q.options.map((o,position)=>({text:o.text.trim(),position,isCorrect:o.is_correct})),answerText:q.question_type==='short_text'?q.answer_text||'':'',numericAnswer:q.question_type==='numeric'?q.numeric_answer:null,numericTolerance:0})
    savedNow++
    setQuestions(rows=>rows.map((item,i)=>i===index?{...item,saved:true}:item))
   }
   await onSaved()
   setQuestions([]);setFile(null);setMessage('Saved '+(savedNow)+' reviewed question(s) as drafts. Original file remains private.')
  }catch(e){
   setError(errorText(e))
   const totalSaved=questions.filter(q=>q.saved).length+savedNow
   setMessage(totalSaved?'Saved '+totalSaved+' question(s). Retry will submit only the remaining unsaved questions.':'')
  }finally{setBusy(false)}
 }
 return <section className="admin-panel question-image-import">
  <div className="admin-panel-heading compact"><div><span>AI-assisted extraction</span><h2>Upload question image or PDF</h2><p>Printed and handwritten questions; equations converted to LaTeX.</p></div></div>
  <p className="admin-help-text">One image or PDF, up to 20 MB. Original files stay private. AI output is a draft for review, never auto-published.</p>
  <label className="form-field"><span>Question source file</span><input type="file" accept="application/pdf,image/jpeg,image/png,image/webp" disabled={busy} onChange={e=>{setFile(e.target.files?.[0]??null);setQuestions([]);setUploadedPath(null);setError('');setMessage('')}}/></label>
  {file&&<p>{file.name} · {(file.size/1024/1024).toFixed(2)} MB</p>}
  <button type="button" className="button button-small" disabled={!file||busy||file.size>MAX_FILE_BYTES||!ALLOWED.has(file.type)} onClick={()=>void extract()}>{busy?'Processing…':'Extract questions'}</button>
  {file&&(!ALLOWED.has(file.type)||file.size>MAX_FILE_BYTES)&&<p className="admin-alert admin-alert-error">Choose PDF, JPG, PNG or WebP up to 20 MB.</p>}
  {message&&<p className="admin-alert admin-alert-success">{message}</p>}{error&&<p className="admin-alert admin-alert-error">{error}</p>}
  {uploadedPath&&<p className="question-source-path">Original stored privately: {uploadedPath.split('/').pop()}</p>}
  {questions.length>0&&<div className="question-extraction-review"><div className="admin-form-subheading"><strong>Review extracted questions</strong><span>{questions.length} item(s)</span></div>
   {questions.map((q,index)=><article className="question-extraction-card" key={index}>
    <div className="question-tags"><span>Question {index+1}</span><span>{q.question_type.replaceAll('_',' ')}</span>{q.saved&&<span>Imported</span>}<span>Confidence {Math.round(q.confidence*100)}%</span></div>
    {q.review_note&&<p className="question-review-warning">{q.review_note}</p>}
    <label className="form-field"><span>Question (edit LaTeX if needed)</span><textarea rows={4} value={q.prompt} onChange={e=>patch(index,{prompt:e.target.value})}/></label>
    <div className="math-preview"><span className="math-preview-label">Preview</span><MathContent content={q.prompt}/></div>
    {(q.question_type==='single_choice'||q.question_type==='multiple_choice')&&<div className="question-options-editor">{q.options.map((o,oi)=><div className="question-option-draft" key={oi}><label><input type={q.question_type==='single_choice'?'radio':'checkbox'} name={'extracted-correct-'+index} checked={o.is_correct} onChange={()=>patch(index,{options:q.options.map((option,i)=>({...option,is_correct:q.question_type==='single_choice'?i===oi:(i===oi?!option.is_correct:option.is_correct)}))})}/><span>Correct</span></label><input value={o.text} onChange={e=>patch(index,{options:q.options.map((option,i)=>i===oi?{...option,text:e.target.value}:option)})}/></div>)}</div>}
    {q.question_type==='numeric'&&<label className="form-field"><span>Correct numeric answer</span><input type="number" value={q.numeric_answer??''} onChange={e=>patch(index,{numeric_answer:e.target.value===''?null:Number(e.target.value)})}/></label>}
    {q.question_type==='short_text'&&<label className="form-field"><span>Expected answer</span><textarea rows={2} value={q.answer_text??''} onChange={e=>patch(index,{answer_text:e.target.value})}/></label>}
    <label className="form-field"><span>Explanation</span><textarea rows={2} value={q.explanation??''} onChange={e=>patch(index,{explanation:e.target.value})}/></label>
   </article>)}
   <div className="admin-form-actions"><button type="button" className="button button-small" disabled={busy||!questions.some(q=>!q.saved)} onClick={()=>void saveReviewed()}>{busy?'Saving…':'Save '+questions.filter(q=>!q.saved).length+' remaining questions as drafts'}</button><button type="button" className="admin-text-button" disabled={busy} onClick={()=>setQuestions([])}>Discard extraction</button></div>
  </div>}
 </section>
}