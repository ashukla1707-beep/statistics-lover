import { useMemo, useState } from 'react'
import { MathContent } from '../../components/math/MathContent'
import { requireSupabase } from '../../services/supabase/client'
import { saveManagedQuestion, type AssessmentQuestionType } from './questionBankService'
import '../../styles/ai-question-generator.css'

type DraftOption={text:string;is_correct:boolean}
type DraftQuestion={question_type:AssessmentQuestionType;difficulty:'easy'|'medium'|'hard';prompt:string;options:DraftOption[];answer_text:string|null;numeric_answer:number|null;explanation:string;review_note:string}
type Props={subjectId:string;moduleId:string|null;lectureId:string|null;subjectTitle:string;existingPrompts:string[];onSaved:()=>Promise<void>|void}
type RequestedType=AssessmentQuestionType|'mixed'
const questionTypes:RequestedType[]=['mixed','single_choice','multiple_choice','numeric','short_text']
const normalize=(value:string)=>value.toLowerCase().replace(/[^a-z0-9]+/g,' ').trim().replace(/\s+/g,' ')
const humanize=(value:string)=>value.replaceAll('_',' ').replace(/\b\w/g,c=>c.toUpperCase())
const errText=(e:unknown)=>e instanceof Error?e.message:'Question generation failed.'

export function AIQuestionGenerator({subjectId,moduleId,lectureId,subjectTitle,existingPrompts,onSaved}:Props){
 const [topic,setTopic]=useState('')
 const [sourceText,setSourceText]=useState('')
 const [difficulty,setDifficulty]=useState<'easy'|'medium'|'hard'|'mixed'>('medium')
 const [requestedType,setRequestedType]=useState<RequestedType>('mixed')
 const [count,setCount]=useState('5')
 const [marks,setMarks]=useState('1')
 const [negativeMarks,setNegativeMarks]=useState('0')
 const [drafts,setDrafts]=useState<DraftQuestion[]>([])
 const [busy,setBusy]=useState(false)
 const [error,setError]=useState('')
 const [notice,setNotice]=useState('')
 const duplicateSet=useMemo(()=>new Set(existingPrompts.map(normalize)),[existingPrompts])
 const duplicates=useMemo(()=>{const seen=new Set(duplicateSet);return drafts.map(q=>{const key=normalize(q.prompt);const duplicate=Boolean(key)&&seen.has(key);if(key)seen.add(key);return duplicate})},[drafts,duplicateSet])
 const duplicateCount=duplicates.filter(Boolean).length

 async function generate(){
  const total=Number(count),markValue=Number(marks),negativeValue=Number(negativeMarks)
  if(topic.trim().length<2){setError('Enter a topic or chapter name.');return}
  if(!Number.isInteger(total)||total<1||total>25){setError('Generate between 1 and 25 questions per batch.');return}
  if(sourceText.length>12000){setError('Syllabus context must be 12,000 characters or fewer.');return}
  if(!Number.isFinite(markValue)||markValue<=0||!Number.isFinite(negativeValue)||negativeValue<0){setError('Enter valid marks and negative marks.');return}
  setBusy(true);setError('');setNotice('Generating questions for teacher review…');setDrafts([])
  try{
   const {data,error:functionError}=await requireSupabase().functions.invoke('generate-assessment-questions',{body:{
    subjectTitle,topic:topic.trim(),syllabusContext:sourceText.trim(),difficulty,questionType:requestedType,count:total
   }})
   if(functionError)throw functionError
   if(!data||!Array.isArray(data.questions)||!data.questions.length)throw new Error('The AI service returned no questions.')
   const rows:DraftQuestion[]=data.questions.map((q:DraftQuestion)=>({...q,difficulty:['easy','medium','hard'].includes(q.difficulty)?q.difficulty:(difficulty==='mixed'?'medium':difficulty),options:Array.isArray(q.options)?q.options:[]}))
   setDrafts(rows);setNotice('Generated '+rows.length+' draft question(s). Check the wording, mathematics and answer keys before saving.')
  }catch(e){setError(errText(e));setNotice('')}finally{setBusy(false)}
 }
 function patch(index:number,update:Partial<DraftQuestion>){setDrafts(rows=>rows.map((q,i)=>i===index?{...q,...update}:q))}
 async function saveDrafts(){
  if(!drafts.length)return
  setBusy(true);setError('');setNotice('')
  let saved=0
  try{
   for(let i=0;i<drafts.length;i++){
    const q=drafts[i],prompt=q.prompt.trim()
    if(prompt.length<2)throw new Error('Question '+(i+1)+' needs valid question text.')
    if((q.question_type==='single_choice'||q.question_type==='multiple_choice')&&(q.options.length<2||q.options.some(o=>!o.text.trim())||!q.options.some(o=>o.is_correct)))throw new Error('Question '+(i+1)+' needs at least two complete options and a correct answer.')
    if(q.question_type==='single_choice'&&q.options.filter(o=>o.is_correct).length!==1)throw new Error('Single-choice question '+(i+1)+' must have exactly one correct option.')
    if(q.question_type==='multiple_choice'&&q.options.filter(o=>o.is_correct).length<2)throw new Error('Multiple-choice question '+(i+1)+' must have at least two correct options.')
    if(q.question_type==='numeric'&&(q.numeric_answer===null||!Number.isFinite(q.numeric_answer)))throw new Error('Numeric question '+(i+1)+' needs a numeric answer.')
    if(q.question_type==='short_text'&&!q.answer_text?.trim())throw new Error('Short-text question '+(i+1)+' needs an expected answer.')
    await saveManagedQuestion({id:null,subjectId,moduleId,lectureId,type:q.question_type,difficulty:q.difficulty,source:'original',sourceLabel:'AI-generated · '+topic.trim().slice(0,150),sourceYear:null,
     prompt,explanation:q.explanation||'',marks:Number(marks),negativeMarks:Number(negativeMarks),status:'draft',
     options:q.options.map((o,position)=>({text:o.text.trim(),position,isCorrect:o.is_correct})),
     answerText:q.question_type==='short_text'?q.answer_text||'':'',numericAnswer:q.question_type==='numeric'?q.numeric_answer:null,numericTolerance:0})
    saved++
   }
   setDrafts([]);await onSaved();setNotice('Saved '+saved+' AI-generated question(s) as drafts in the Question Bank.')
  }catch(e){if(saved)setDrafts(rows=>rows.slice(saved));setError(errText(e));if(saved)setNotice('Saved '+saved+' question(s). The saved items were removed from this review batch; retry only the remaining drafts.')}finally{setBusy(false)}
 }
 return <section className="admin-panel ai-question-generator">
  <div className="admin-panel-heading compact"><div><span>AI authoring</span><h2>Generate questions</h2><p>Create topic-based drafts for the selected subject. Generated answers must be checked by a teacher.</p></div></div>
  <div className="admin-form-grid">
   <label className="form-field"><span>Topic or chapter</span><input maxLength={180} value={topic} onChange={e=>setTopic(e.target.value)} placeholder="e.g. Probability distributions"/></label>
   <label className="form-field"><span>Difficulty</span><select value={difficulty} onChange={e=>setDifficulty(e.target.value as typeof difficulty)}><option value="easy">Easy</option><option value="medium">Medium</option><option value="hard">Hard</option><option value="mixed">Mixed</option></select></label>
   <label className="form-field"><span>Question type</span><select value={requestedType} onChange={e=>setRequestedType(e.target.value as RequestedType)}>{questionTypes.map(t=><option key={t} value={t}>{humanize(t)}</option>)}</select></label>
   <label className="form-field"><span>Number of questions (1–25 per batch)</span><input type="number" min="1" max="25" step="1" value={count} onChange={e=>setCount(e.target.value)}/></label>
   <label className="form-field"><span>Marks per question</span><input type="number" min="0.01" step="0.25" value={marks} onChange={e=>setMarks(e.target.value)}/></label>
   <label className="form-field"><span>Negative marks</span><input type="number" min="0" step="0.25" value={negativeMarks} onChange={e=>setNegativeMarks(e.target.value)}/></label>
   <label className="form-field admin-field-wide"><span>Syllabus, learning outcomes or reference notes (optional)</span><textarea rows={4} maxLength={12000} value={sourceText} onChange={e=>setSourceText(e.target.value)} placeholder="Paste only the relevant syllabus extract or learning outcomes. Do not include student personal data."/></label>
  </div>
  <div className="admin-form-actions"><button type="button" className="button button-small" disabled={busy||!subjectId} onClick={()=>void generate()}>{busy?'Working…':'Generate question drafts'}</button><span className="ai-generator-scope">Subject: {subjectTitle}</span></div>
  {notice&&<p className="admin-alert admin-alert-success">{notice}</p>}{error&&<p className="admin-alert admin-alert-error">{error}</p>}
  {drafts.length>0&&<div className="ai-generated-review">
   <div className="admin-form-subheading"><strong>Review generated questions</strong><span>{drafts.length} drafts · {duplicateCount} possible existing match(es)</span></div>
   {drafts.map((q,index)=><article className="ai-generated-card" key={index}>
    <div className="question-tags"><span>Draft {index+1}</span><span>{humanize(q.question_type)}</span><span>{humanize(q.difficulty)}</span>{duplicates[index]&&<span className="ai-duplicate-warning">Possible duplicate</span>}</div>
    {q.review_note&&<p className="ai-review-note">{q.review_note}</p>}
    <label className="form-field"><span>Question text (LaTeX supported)</span><textarea rows={4} value={q.prompt} onChange={e=>patch(index,{prompt:e.target.value})}/></label>
    <div className="math-preview"><span className="math-preview-label">Preview</span><MathContent content={q.prompt}/></div>
    {(q.question_type==='single_choice'||q.question_type==='multiple_choice')&&<div className="question-options-editor">
     <div className="admin-form-subheading"><strong>Answer options</strong></div>
     {q.options.map((o,oi)=><div className="question-option-draft" key={oi}><label><input type={q.question_type==='single_choice'?'radio':'checkbox'} name={'ai-correct-'+index} checked={o.is_correct} onChange={()=>patch(index,{options:q.options.map((v,i)=>({...v,is_correct:q.question_type==='single_choice'?i===oi:(i===oi?!v.is_correct:v.is_correct)}))})}/><span>Correct</span></label><input value={o.text} onChange={e=>patch(index,{options:q.options.map((v,i)=>i===oi?{...v,text:e.target.value}:v)})}/></div>)}
    </div>}
    {q.question_type==='numeric'&&<label className="form-field"><span>Correct numeric answer</span><input type="number" step="any" value={q.numeric_answer??''} onChange={e=>patch(index,{numeric_answer:e.target.value===''?null:Number(e.target.value)})}/></label>}
    {q.question_type==='short_text'&&<label className="form-field"><span>Expected answer</span><textarea rows={2} value={q.answer_text??''} onChange={e=>patch(index,{answer_text:e.target.value})}/></label>}
    <label className="form-field"><span>Explanation / solution</span><textarea rows={3} value={q.explanation} onChange={e=>patch(index,{explanation:e.target.value})}/></label>
   </article>)}
   <div className="admin-form-actions"><button type="button" className="button button-small" disabled={busy} onClick={()=>void saveDrafts()}>{busy?'Saving…':'Save reviewed questions as drafts'}</button><button type="button" className="admin-text-button" disabled={busy} onClick={()=>setDrafts([])}>Discard generated drafts</button></div>
  </div>}
 </section>
}