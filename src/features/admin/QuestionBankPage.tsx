import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { BackLink } from '../../components/ui/BackLink'
import { useAuth } from '../auth'
import { listManagedBatches, listManagedCourses, type ManagedBatch, type ManagedCourse } from './academicAdminService'
import { AdminSubnav } from './AdminSubnav'
import { MathContent } from '../../components/math/MathContent'
import { QuestionVisuals } from '../../components/QuestionVisuals'
import { QuestionSvgDiagramBuilder } from '../../components/QuestionSvgDiagramBuilder'
import { requireSupabase } from '../../services/supabase/client'
import { BulkLatexImport } from './BulkLatexImport'
import { CollectionPager,CollectionToolbar,useCollectionPagination } from './CollectionControls'
import { listManagedLectures, listManagedModules, listManagedSubjects, type ManagedLecture, type ManagedModule, type ManagedSubject } from './contentAdminService'
import { ASSESSMENT_EXPLANATION_MAX_LENGTH, deleteManagedQuestion, listManagedQuestions, saveManagedQuestion, type AssessmentDifficulty, type AssessmentQuestionSource, type AssessmentQuestionStatus, type AssessmentQuestionType, type ManagedQuestion, type QuestionVisual } from './questionBankService'

type OptionDraft={text:string;isCorrect:boolean}
type FormState={
  id:string|null;subjectId:string|null;moduleId:string|null;lectureId:string|null;type:AssessmentQuestionType;difficulty:AssessmentDifficulty
  source:AssessmentQuestionSource;sourceLabel:string;sourceYear:string;prompt:string;explanation:string;marks:string;negativeMarks:string
  status:AssessmentQuestionStatus;options:OptionDraft[];answerText:string;numericAnswer:string;numericTolerance:string;visualContent:QuestionVisual[];visualSvgDraft:string
}
const types:AssessmentQuestionType[]=['single_choice','multiple_choice','numeric','short_text']
const difficulties:AssessmentDifficulty[]=['easy','medium','hard']
const statuses:AssessmentQuestionStatus[]=['draft','published','archived']
const humanize=(v:string)=>v.replaceAll('_',' ').replace(/\b\w/g,(l)=>l.toUpperCase())
const errorMessage=(e:unknown)=>e instanceof Error?e.message:'Something went wrong.'

function blankForm(subjectId:string|null,moduleId:string|null,lectureId:string|null):FormState{
  return{id:null,subjectId,moduleId,lectureId,type:'single_choice',difficulty:'medium',source:'original',sourceLabel:'',sourceYear:'',prompt:'',explanation:'',marks:'1',negativeMarks:'0',status:'draft',
    options:[{text:'',isCorrect:true},{text:'',isCorrect:false},{text:'',isCorrect:false},{text:'',isCorrect:false}],answerText:'',numericAnswer:'',numericTolerance:'0',visualContent:[],visualSvgDraft:''}
}
function fromQuestion(q:ManagedQuestion):FormState{
  return{id:q.id,subjectId:q.subjectId,moduleId:q.moduleId,lectureId:q.lectureId,type:q.type,difficulty:q.difficulty,source:q.source,
    sourceLabel:q.sourceLabel??'',sourceYear:q.sourceYear?.toString()??'',prompt:q.prompt,explanation:q.explanation??'',marks:q.marks.toString(),
    negativeMarks:q.negativeMarks.toString(),status:q.status,options:q.options.length?q.options.map((o)=>({text:o.text,isCorrect:o.isCorrect})):[{text:'',isCorrect:true},{text:'',isCorrect:false}],
    answerText:q.answerText,numericAnswer:q.numericAnswer?.toString()??'',numericTolerance:q.numericTolerance.toString(),visualContent:q.visualContent??[],visualSvgDraft:''}
}


export function QuestionBankPage({teacherMode=false}:{teacherMode?:boolean}){
  const {identity}=useAuth()
  const canDelete=identity?.roles.some((role)=>role==='admin'||role==='owner')??false
  const [courses,setCourses]=useState<ManagedCourse[]>([]),[batches,setBatches]=useState<ManagedBatch[]>([])
  const [subjects,setSubjects]=useState<ManagedSubject[]>([]),[modules,setModules]=useState<ManagedModule[]>([]),[lectures,setLectures]=useState<ManagedLecture[]>([])
  const [questions,setQuestions]=useState<ManagedQuestion[]>([]),[form,setForm]=useState<FormState|null>(null)
  const [courseId,setCourseId]=useState(''),[batchId,setBatchId]=useState(''),[subjectId,setSubjectId]=useState(''),[moduleId,setModuleId]=useState(''),[lectureId,setLectureId]=useState('')
  const [independentLibrarySelected,setIndependentLibrarySelected]=useState(false)
  const [typeFilter,setTypeFilter]=useState<'all'|AssessmentQuestionType>('all'),[sourceFilter,setSourceFilter]=useState<'all'|AssessmentQuestionSource>('all'),[questionQuery,setQuestionQuery]=useState('')
  const [loading,setLoading]=useState(true),[saving,setSaving]=useState(false),[error,setError]=useState<string|null>(null),[notice,setNotice]=useState<string|null>(null)
  const editorRef=useRef<HTMLElement>(null)
  const isEditorOpen=Boolean(form)
  useEffect(()=>{if(isEditorOpen)editorRef.current?.scrollIntoView({behavior:'smooth',block:'start'})},[isEditorOpen])
  const draftKey=identity?.userId?`statistics-lover:question-bank:v1:${identity.userId}:${teacherMode?'teacher':'admin'}`:null

  const visible=useMemo(()=>{const query=questionQuery.trim().toLowerCase();return questions.filter((q)=>(!moduleId||q.moduleId===moduleId||q.moduleId===null)&&(!lectureId||q.lectureId===lectureId||q.lectureId===null)&&(typeFilter==='all'||q.type===typeFilter)&&(sourceFilter==='all'||q.source===sourceFilter)&&(!query||[q.prompt,q.explanation??'',q.sourceLabel??'',q.sourceYear?.toString()??''].some((value)=>value.toLowerCase().includes(query))))},[questions,moduleId,lectureId,typeFilter,sourceFilter,questionQuery])
  const questionPager=useCollectionPagination(visible,20,`${subjectId}|${moduleId}|${lectureId}|${typeFilter}|${sourceFilter}|${questionQuery}`)

  async function refresh(id=subjectId){setQuestions(await listManagedQuestions(id||undefined))}
  async function chooseLecture(id:string,known=lectures){setLectures(known);setLectureId(id);setForm(null)}
  async function chooseModule(id:string,known=modules){setModules(known);setModuleId(id);setLectureId('');setForm(null);if(!id){setLectures([]);return}const rows=await listManagedLectures(id);setLectures(rows)}
  async function chooseSubject(id:string,known=subjects){setSubjects(known);setSubjectId(id);setIndependentLibrarySelected(!id);setModuleId('');setLectureId('');setLectures([]);setForm(null);if(!id){setModules([]);setQuestions(await listManagedQuestions());return}const [m,q]=await Promise.all([listManagedModules(id),listManagedQuestions(id)]);setModules(m);setQuestions(q)}
  async function chooseBatch(id:string,known=batches){setBatches(known);setBatchId(id);setSubjectId('');setModuleId('');setLectureId('');setModules([]);setLectures([]);setQuestions([]);setForm(null);if(!id){setSubjects([]);return}const rows=await listManagedSubjects(id);setSubjects(rows);if(rows[0])await chooseSubject(rows[0].id,rows)}
  async function chooseCourse(id:string,known=courses){setCourses(known);setCourseId(id);setBatchId('');setSubjectId('');setModuleId('');setLectureId('');setSubjects([]);setModules([]);setLectures([]);setQuestions([]);setForm(null);if(!id){setBatches([]);return}const rows=await listManagedBatches(id);setBatches(rows);if(rows[0])await chooseBatch(rows[0].id,rows)}

  useEffect(()=>{
    if(!identity?.userId)return
    let active=true
    void (async()=>{
      try{
        const rows=await listManagedCourses()
        if(!active)return
        setCourses(rows)
        let saved:Partial<{courseId:string;batchId:string;subjectId:string;independentLibrarySelected:boolean;moduleId:string;lectureId:string;typeFilter:'all'|AssessmentQuestionType;sourceFilter:'all'|AssessmentQuestionSource;questionQuery:string;form:FormState|null}>={}
        try{const raw=localStorage.getItem(draftKey!)??sessionStorage.getItem(draftKey!);if(raw){const parsed=JSON.parse(raw);if(parsed?.version===1&&parsed?.userId===identity.userId)saved=parsed}}catch{/* Ignore unavailable or malformed local drafts. */}
        const course=rows.find(x=>x.id===saved.courseId)??rows[0]
        if(!course||!active)return
        setCourseId(course.id)
        const batchRows=await listManagedBatches(course.id);if(!active)return;setBatches(batchRows)
        const batch=batchRows.find(x=>x.id===saved.batchId)??batchRows[0]
        if(!batch){setLoading(false);return}
        setBatchId(batch.id)
        const subjectRows=await listManagedSubjects(batch.id);if(!active)return;setSubjects(subjectRows)
        const subject=saved.independentLibrarySelected===true
          ?null
          :saved.subjectId?subjectRows.find(x=>x.id===saved.subjectId)??subjectRows[0]??null
          :subjectRows[0]??null
        if(!subject){setSubjectId('');setIndependentLibrarySelected(saved.independentLibrarySelected===true);setModuleId('');setLectureId('');setModules([]);setLectures([]);setQuestions(await listManagedQuestions());if(active)setLoading(false);return}
        setSubjectId(subject.id);setIndependentLibrarySelected(false)
        const [moduleRows,questionRows]=await Promise.all([listManagedModules(subject.id),listManagedQuestions(subject.id)])
        if(!active)return
        setModules(moduleRows);setQuestions(questionRows)
        const module=moduleRows.find(x=>x.id===saved.moduleId)
        if(module){setModuleId(module.id);const lectureRows=await listManagedLectures(module.id);if(!active)return;setLectures(lectureRows);const lecture=lectureRows.find(x=>x.id===saved.lectureId);if(lecture)setLectureId(lecture.id)}
        if(saved.form&&saved.form.subjectId===subject.id)setForm(saved.form)
        if(saved.typeFilter)setTypeFilter(saved.typeFilter)
        if(saved.sourceFilter)setSourceFilter(saved.sourceFilter)
        if(typeof saved.questionQuery==='string')setQuestionQuery(saved.questionQuery)
      }catch(e){if(active)setError(errorMessage(e))}
      finally{if(active)setLoading(false)}
    })()
    return()=>{active=false}
  },[identity?.userId,teacherMode])

  useEffect(()=>{
    if(loading||!draftKey||!identity?.userId)return
    const snapshot={version:1,userId:identity.userId,courseId,batchId,subjectId,independentLibrarySelected,moduleId,lectureId,typeFilter,sourceFilter,questionQuery,form,updatedAt:Date.now()}
    const persistSnapshot=()=>{
      const serialized=JSON.stringify(snapshot)
      try{localStorage.setItem(draftKey,serialized)}catch{/* Fall back to session storage when persistent storage is unavailable. */}
      try{sessionStorage.setItem(draftKey,serialized)}catch{/* The in-memory page state can still continue when storage is unavailable. */}
    }
    persistSnapshot()
    const persistWhenHidden=()=>{if(document.visibilityState==='hidden')persistSnapshot()}
    window.addEventListener('pagehide',persistSnapshot)
    window.addEventListener('beforeunload',persistSnapshot)
    document.addEventListener('visibilitychange',persistWhenHidden)
    return()=>{
      window.removeEventListener('pagehide',persistSnapshot)
      window.removeEventListener('beforeunload',persistSnapshot)
      document.removeEventListener('visibilitychange',persistWhenHidden)
    }
  },[loading,draftKey,identity?.userId,courseId,batchId,subjectId,independentLibrarySelected,moduleId,lectureId,typeFilter,sourceFilter,questionQuery,form])

  function changeType(type:AssessmentQuestionType){
    setForm((current)=>current&&({...current,type,options:(type==='single_choice'||type==='multiple_choice')?(current.options.length>=2?current.options:[{text:'',isCorrect:true},{text:'',isCorrect:false}]):current.options}))
  }
  function setOption(index:number,patch:Partial<OptionDraft>){
    setForm((current)=>{
      if(!current)return current
      const options=current.options.map((option,i)=>i===index?{...option,...patch}:option)
      if(current.type==='single_choice'&&patch.isCorrect) options.forEach((option,i)=>{option.isCorrect=i===index})
      return{...current,options}
    })
  }

  async function uploadQuestionImage(file:File){
    if(!form)return
    if(form.visualContent.length>=10)throw new Error('A question can contain up to 10 visuals.')
    const userId=identity?.userId
    if(!userId)throw new Error('Sign in again before attaching question images.')
    const allowed:Record<string,string>={'image/png':'png','image/jpeg':'jpg','image/webp':'webp','image/gif':'gif'}
    const extension=allowed[file.type]
    if(!extension)throw new Error('Choose a PNG, JPEG, WebP or GIF image.')
    if(file.size>10*1024*1024)throw new Error('Question image must be 10 MB or smaller.')
    const path=`${userId}/${crypto.randomUUID()}.${extension}`
    const {error:uploadError}=await requireSupabase().storage.from('question-visuals').upload(path,file,{contentType:file.type,upsert:false})
    if(uploadError)throw uploadError
    setForm(current=>current?({...current,visualContent:[...current.visualContent,{kind:'image',source:`storage://${path}`,alt:file.name.split('.').slice(0,-1).join('.')||'Question illustration'}]}):current)
  }

  function addGeneratedSvg(source:string){
    if(!form)return
    if(form.visualContent.length>=10){setError('A question can contain up to 10 visuals.');return}
    if(source.length>200000||typeof DOMParser==='undefined'){setError('This SVG diagram is invalid or too large.');return}
    const parsed=new DOMParser().parseFromString(source,'image/svg+xml')
    if(parsed.querySelector('parsererror')||parsed.documentElement.localName.toLowerCase()!=='svg'){setError('The diagram builder produced invalid SVG.');return}
    setForm(current=>current?({...current,visualContent:[...current.visualContent,{kind:'svg',source}]}):current)
    setError(null)
  }

  function removeVisual(index:number){
    setForm(current=>current?({...current,visualContent:current.visualContent.filter((_,i)=>i!==index)}):current)
  }

  function addInlineSvg(){
    if(!form)return
    if(form.visualContent.length>=10){setError('A question can contain up to 10 visuals.');return}
    const source=form.visualSvgDraft.trim()
    if(source.length>200000||!source.toLowerCase().startsWith('<svg')||!source.toLowerCase().endsWith('</svg>')){setError('Enter one complete SVG diagram (maximum 200 KB).');return}
    setForm(current=>current?({...current,visualContent:[...current.visualContent,{kind:'svg',source}],visualSvgDraft:''}):current)
  }

  async function save(e:FormEvent){
    e.preventDefault();if(!form)return
    setSaving(true);setError(null);setNotice(null)
    try{
      const options=form.options.map((o,index)=>({text:o.text.trim(),position:index,isCorrect:o.isCorrect})).filter((o)=>o.text)
      await saveManagedQuestion({id:form.id,subjectId:form.subjectId||null,moduleId:form.subjectId?form.moduleId:null,lectureId:form.lectureId,type:form.type,difficulty:form.difficulty,source:form.source,
        sourceLabel:form.sourceLabel,sourceYear:form.sourceYear?Number(form.sourceYear):null,prompt:form.prompt,explanation:form.explanation,marks:Number(form.marks),negativeMarks:Number(form.negativeMarks),
        status:form.status,options,answerText:form.answerText,numericAnswer:form.numericAnswer===''?null:Number(form.numericAnswer),numericTolerance:Number(form.numericTolerance||0),visualContent:form.visualContent})
      await refresh(form.subjectId||undefined);setForm(null);setNotice('Question saved and answer shape validated.')
    }catch(e){setError(errorMessage(e))}finally{setSaving(false)}
  }
  async function remove(q:ManagedQuestion){if(!canDelete||!window.confirm('Delete this question from the bank? This cannot be undone.'))return;setSaving(true);try{await deleteManagedQuestion(q.id);await refresh(subjectId||undefined);setNotice('Question deleted.')}catch(e){setError(errorMessage(e))}finally{setSaving(false)}}

  return <section className="admin-page question-bank-page"><div className="container admin-shell">
    {teacherMode?<div className="teacher-mode-nav"><BackLink to="/teacher">Teacher workspace</BackLink><span>Subject-scoped access</span></div>:<AdminSubnav active="questions"/>}
    <header className="admin-page-heading"><div><span className="eyebrow">Assessment foundation</span><h1>Question Bank</h1><p>Create reusable questions and protected answer keys. Correct answers never flow through the student-facing tables.</p></div></header>
    {error&&<div className="admin-alert admin-alert-error" role="alert">{error}</div>}{notice&&<div className="admin-alert admin-alert-success" role="status" aria-live="polite">{notice}</div>}
    <div className="question-context-grid">
      <label className="form-field"><span>Course</span><select value={courseId} disabled={loading||!courses.length} onChange={(e)=>void chooseCourse(e.target.value)}>{courses.map((x)=><option key={x.id} value={x.id}>{x.title}</option>)}</select></label>
      <label className="form-field"><span>Batch</span><select value={batchId} disabled={!batches.length} onChange={(e)=>void chooseBatch(e.target.value)}>{batches.map((x)=><option key={x.id} value={x.id}>{x.title}</option>)}</select></label>
      <label className="form-field"><span>Question library</span><select value={subjectId} onChange={(e)=>void chooseSubject(e.target.value)}><option value="">All reusable questions (independent of batches)</option>{subjects.map((x)=><option key={x.id} value={x.id}>{x.title}</option>)}</select></label>
      <label className="form-field"><span>Module filter</span><select value={moduleId} disabled={!modules.length} onChange={(e)=>void chooseModule(e.target.value)}><option value="">All modules</option>{modules.map((x)=><option key={x.id} value={x.id}>{x.title}</option>)}</select></label>
      <label className="form-field"><span>Lecture filter</span><select value={lectureId} disabled={!moduleId||!lectures.length} onChange={(e)=>void chooseLecture(e.target.value)}><option value="">All lectures</option>{lectures.map((x)=><option key={x.id} value={x.id}>{x.title}</option>)}</select></label>
      <label className="form-field"><span>Type</span><select value={typeFilter} onChange={(e)=>setTypeFilter(e.target.value as 'all'|AssessmentQuestionType)}><option value="all">All types</option>{types.map((x)=><option key={x} value={x}>{humanize(x)}</option>)}</select></label>
      <label className="form-field"><span>Source</span><select value={sourceFilter} onChange={(e)=>setSourceFilter(e.target.value as 'all'|AssessmentQuestionSource)}><option value="all">All sources</option><option value="original">Original</option><option value="pyq">PYQ</option></select></label>
    </div>
    {identity?.userId&&identity.roles.some((role)=>['teacher','content_manager','admin','owner'].includes(role))&&<BulkLatexImport subjectId={subjectId||null} moduleId={subjectId?moduleId||null:null} lectureId={subjectId?lectureId||null:null} onSaved={()=>refresh(subjectId||undefined)}/>}
    <section className="admin-panel question-list-panel"><div className="admin-panel-heading compact"><div><span>{visible.length} questions</span><h2>{subjectId?(subjects.find((x)=>x.id===subjectId)?.title??'Question Bank'):'Question Library'}</h2></div><button className="admin-icon-button" disabled={loading} aria-label="Create question" title="Create question" onClick={()=>{setError(null);setNotice('New question editor opened below.');setForm(blankForm(subjectId||null,subjectId?moduleId||null:null,subjectId?lectureId||null:null))}}>+</button></div>
      <CollectionToolbar query={questionQuery} onQueryChange={setQuestionQuery} placeholder="Search question, explanation or PYQ source" shown={visible.length} total={questions.length}/>

      {!visible.length&&<p className="admin-empty">No matching questions yet. Create a question here; it will remain available even if its original course or batch is removed.</p>}
      <div className="question-bank-list">{questionPager.pageItems.map((q)=><article className="question-bank-row" key={q.id}><div><div className="question-tags"><span>{humanize(q.type)}</span><span>{humanize(q.difficulty)}</span><span>{q.source==='pyq'?`PYQ ${q.sourceYear??''}`:'Original'}</span><span>{q.marks} mark{q.marks===1?'':'s'}</span></div><div className="question-bank-prompt"><MathContent content={q.prompt}/></div><QuestionVisuals visuals={q.visualContent??[]} compact/>
          {(q.type==='single_choice'||q.type==='multiple_choice')&&q.options.length>0&&<ol className="question-bank-options" type="A">{q.options.map((option)=><li key={option.id}><MathContent content={option.text}/>{option.isCorrect&&<span className="question-bank-correct-answer"> · Correct answer</span>}</li>)}</ol>}
          {(q.type==='single_choice'||q.type==='multiple_choice')&&q.options.length===0&&<small className="question-bank-options-empty">No options saved for this question.</small>}
          {q.type==='numeric'&&q.numericAnswer!==null&&<small className="question-bank-answer"><strong>Correct answer:</strong> {q.numericAnswer}{q.numericTolerance>0?` (±${q.numericTolerance})`:''}</small>}
          {q.type==='short_text'&&q.answerText&&<div className="question-bank-answer"><strong>Expected answer:</strong> <MathContent content={q.answerText}/></div>}
          {q.explanation&&<div className="question-bank-explanation"><strong>Explanation:</strong> <MathContent content={q.explanation}/></div>}
          <small>{humanize(q.status)}{q.negativeMarks>0?` · -${q.negativeMarks} negative`:''}</small><small className="question-origin">Source: {[q.originCourseTitle,q.originBatchTitle,q.originSubjectTitle,q.originModuleTitle,q.originLectureTitle].filter(Boolean).join(' · ')||'Independent question library'}</small></div><div className="lecture-admin-actions"><button className="admin-text-button" onClick={()=>{setError(null);setNotice(`Editing question ${q.id.slice(0,8)}. Editor opened below.`);setForm(fromQuestion(q))}}>Edit</button>{canDelete&&<button className="admin-danger-button" disabled={saving} onClick={()=>void remove(q)}>Delete</button>}</div></article>)}</div>
      <CollectionPager page={questionPager.page} totalPages={questionPager.totalPages} pageSize={questionPager.pageSize} totalItems={visible.length} onPageChange={questionPager.setPage} onPageSizeChange={questionPager.setPageSize}/>
    </section>
    {form&&<section className="admin-panel question-editor" ref={editorRef}><form className="admin-form" onSubmit={save}>
      <div className="admin-form-subheading"><strong>{form.id?'Edit question':'New question'}</strong><button type="button" className="admin-text-button" onClick={()=>setForm(null)}>Close</button></div>
      <div className="admin-form-grid">
        <label className="form-field"><span>Type</span><select value={form.type} onChange={(e)=>changeType(e.target.value as AssessmentQuestionType)}>{types.map((x)=><option key={x} value={x}>{humanize(x)}</option>)}</select></label>
        <label className="form-field"><span>Difficulty</span><select value={form.difficulty} onChange={(e)=>setForm((x)=>x&&({...x,difficulty:e.target.value as AssessmentDifficulty}))}>{difficulties.map((x)=><option key={x} value={x}>{humanize(x)}</option>)}</select></label>
        <label className="form-field"><span>Status</span><select value={form.status} onChange={(e)=>setForm((x)=>x&&({...x,status:e.target.value as AssessmentQuestionStatus}))}>{statuses.map((x)=><option key={x} value={x}>{humanize(x)}</option>)}</select></label>
        <label className="form-field"><span>Source</span><select value={form.source} onChange={(e)=>setForm((x)=>x&&({...x,source:e.target.value as AssessmentQuestionSource}))}><option value="original">Original</option><option value="pyq">PYQ</option></select></label>
        {form.source==='pyq'&&<><label className="form-field"><span>PYQ year</span><input type="number" min={1900} max={2200} value={form.sourceYear} onChange={(e)=>setForm((x)=>x&&({...x,sourceYear:e.target.value}))}/></label><label className="form-field"><span>Exam/source label</span><input maxLength={180} value={form.sourceLabel} onChange={(e)=>setForm((x)=>x&&({...x,sourceLabel:e.target.value}))}/></label></>}
        <label className="form-field"><span>Marks</span><input type="number" min="0.01" step="0.01" value={form.marks} onChange={(e)=>setForm((x)=>x&&({...x,marks:e.target.value}))}/></label>
        <label className="form-field"><span>Negative marks</span><input type="number" min="0" step="0.01" value={form.negativeMarks} onChange={(e)=>setForm((x)=>x&&({...x,negativeMarks:e.target.value}))}/></label>
        <label className="form-field admin-field-wide"><span>Question (LaTeX supported)</span><textarea required rows={5} maxLength={10000} value={form.prompt} onChange={(e)=>setForm((x)=>x&&({...x,prompt:e.target.value}))}/><small>Wrap inline mathematics in $...$ and display equations in $...$. You can also use \(...\) and \[...\].</small></label>
        <div className="math-preview admin-field-wide"><span className="math-preview-label">Question preview</span><MathContent content={form.prompt||"Your question preview will appear here."}/></div>
        <label className="form-field admin-field-wide"><span>Explanation</span><textarea rows={4} maxLength={ASSESSMENT_EXPLANATION_MAX_LENGTH} value={form.explanation} onChange={(e)=>setForm((x)=>x&&({...x,explanation:e.target.value}))}/><div className="math-preview"><span className="math-preview-label">Explanation preview</span><MathContent content={form.explanation||"Your explanation preview will appear here."}/></div></label>
        <div className="question-visual-editor admin-field-wide">
          <QuestionSvgDiagramBuilder onAdd={addGeneratedSvg}/>
          <label className="form-field"><span>Advanced SVG source (optional)</span><textarea rows={4} maxLength={200000} value={form.visualSvgDraft} onChange={(e)=>setForm((x)=>x&&({...x,visualSvgDraft:e.target.value}))} placeholder="Paste or edit a complete SVG diagram"/></label>
          <div className="admin-form-actions"><button type="button" className="button button-small button-secondary" onClick={addInlineSvg} disabled={!form.visualSvgDraft.trim()||form.visualContent.length>=10}>Add SVG source</button></div>
          <label className="form-field"><span>Attach question image (PNG, JPEG, WebP or GIF · max 10 MB)</span><input type="file" accept="image/png,image/jpeg,image/webp,image/gif" onChange={(e)=>{const input=e.currentTarget;const file=input.files?.[0];input.value='';if(file)void uploadQuestionImage(file).catch((cause)=>setError(errorMessage(cause)))}}/></label>
          {form.visualContent.length>0&&<div className="question-visual-editor-preview"><strong>Attached visuals ({form.visualContent.length}/10)</strong>{form.visualContent.map((visual,index)=><div className="question-visual-editor-item" key={visual.kind+'-'+index}><QuestionVisuals visuals={[visual]} compact/><button type="button" className="admin-danger-button" onClick={()=>removeVisual(index)}>Remove visual {index+1}</button></div>)}</div>}
        </div>
      </div>
      {(form.type==='single_choice'||form.type==='multiple_choice')&&<div className="question-options-editor"><div className="admin-form-subheading"><strong>Answer options</strong><button type="button" className="admin-text-button" onClick={()=>setForm((x)=>x&&({...x,options:[...x.options,{text:'',isCorrect:false}]}))}>+ Add option</button></div>{form.options.map((option,index)=><div className="question-option-draft" key={index}><label><input type={form.type==='single_choice'?'radio':'checkbox'} name={form.type==='single_choice'?'correct-option':undefined} checked={option.isCorrect} onChange={(e)=>setOption(index,{isCorrect:e.target.checked})}/><span>Correct</span></label><input required value={option.text} placeholder={`Option ${index+1}`} onChange={(e)=>setOption(index,{text:e.target.value})}/>{form.options.length>2&&<button type="button" className="admin-danger-button" onClick={()=>setForm((x)=>x&&({...x,options:x.options.filter((_,i)=>i!==index)}))}>Remove</button>}</div>)}</div>}
      {form.type==='numeric'&&<div className="admin-form-grid"><label className="form-field"><span>Correct numeric answer</span><input required type="number" step="any" value={form.numericAnswer} onChange={(e)=>setForm((x)=>x&&({...x,numericAnswer:e.target.value}))}/></label><label className="form-field"><span>Allowed tolerance ±</span><input type="number" min="0" step="any" value={form.numericTolerance} onChange={(e)=>setForm((x)=>x&&({...x,numericTolerance:e.target.value}))}/></label></div>}
      {form.type==='short_text'&&<label className="form-field"><span>Expected answer</span><textarea required rows={3} maxLength={5000} value={form.answerText} onChange={(e)=>setForm((x)=>x&&({...x,answerText:e.target.value}))}/></label>}
      <div className="admin-form-actions"><button className="button button-small" disabled={saving}>{saving?'Saving…':'Save question'}</button></div>
    </form></section>}
  </div></section>
}
