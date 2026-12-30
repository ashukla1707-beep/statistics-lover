import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { BackLink } from '../../components/ui/BackLink'
import { useAuth } from '../auth'
import { listManagedBatches, listManagedCourses, type ManagedBatch, type ManagedCourse } from './academicAdminService'
import { AdminSubnav } from './AdminSubnav'
import { MathContent } from '../../components/math/MathContent'
import { QuestionVisuals } from '../../components/QuestionVisuals'
import { CollectionPager,CollectionToolbar,useCollectionPagination } from './CollectionControls'
import { listAllManagedSubjects, type ManagedSubject } from './contentAdminService'
import { ASSESSMENT_EXPLANATION_MAX_LENGTH, listManagedQuestions, type ManagedQuestion, type AssessmentQuestionType } from './questionBankService'
import { archiveManagedTest, deleteManagedTest, getManagedTestAttemptCount, listManagedTests, saveManagedTest, type AssessmentTestScope, type AssessmentTestStatus, type ManagedTest, type TestOnlyQuestion } from './testBuilderService'
import { AssessmentPrintDocument, type AssessmentPrintMode } from './AssessmentPrintDocument'
import '../../styles/assessment-print.css'

type PlacementDraft={questionId:string|null;testOnlyQuestion:TestOnlyQuestion|null;marks:string;negativeMarks:string}
type SectionQuestionFilters={course:string;batch:string;subject:string;module:string;lecture:string;questionType:'all'|AssessmentQuestionType;source:'all'|'original'|'pyq';year:string}
type SectionDraft={subjectId:string;title:string;instructions:string;durationMinutes:string;questions:PlacementDraft[];filters:SectionQuestionFilters}
const defaultSectionQuestionFilters=(pyqOnly=false):SectionQuestionFilters=>({course:'all',batch:'all',subject:'all',module:'all',lecture:'all',questionType:'all',source:pyqOnly?'pyq':'all',year:'all'})
type InlineQuestionDraft={
  sectionIndex:number;type:AssessmentQuestionType;prompt:string;explanation:string;marks:string
  options:Array<{text:string;isCorrect:boolean}>;answerText:string;numericAnswer:string;numericTolerance:string
}
type TestForm={
  id:string|null;batchId:string;scope:AssessmentTestScope;subjectId:string;title:string;description:string;instructions:string
  status:AssessmentTestStatus;durationMinutes:string;maxAttempts:string;shuffleQuestions:boolean;shuffleOptions:boolean;sections:SectionDraft[]
}

const statuses:AssessmentTestStatus[]=['draft','published','archived']
const humanize=(v:string)=>v.replaceAll('_',' ').replace(/\b\w/g,(l)=>l.toUpperCase())
const errorMessage=(e:unknown)=>{
  if(e instanceof Error)return e.message
  if(e&&typeof e==='object'){
    const value=e as {message?:unknown;details?:unknown;hint?:unknown;code?:unknown}
    const message=typeof value.message==='string'?value.message:''
    const details=typeof value.details==='string'?value.details:''
    const hint=typeof value.hint==='string'?value.hint:''
    return [message,details,hint].filter(Boolean).join(' — ')||'Something went wrong.'
  }
  return typeof e==='string'&&e.trim()?e:'Something went wrong.'
}

function fromTest(test:ManagedTest):TestForm{
  return{id:test.id,batchId:test.batchId,scope:test.scope,subjectId:test.subjectId??'',title:test.title,description:test.description??'',instructions:test.instructions??'',status:test.status,durationMinutes:test.durationMinutes?.toString()??'',maxAttempts:test.maxAttempts.toString(),shuffleQuestions:test.shuffleQuestions,shuffleOptions:test.shuffleOptions,sections:test.sections.map((s)=>({subjectId:s.subjectId,title:s.title,instructions:s.instructions??'',durationMinutes:s.durationMinutes?.toString()??'',questions:s.questions.map((q)=>({questionId:q.questionId,testOnlyQuestion:q.testOnlyQuestion,marks:q.marks.toString(),negativeMarks:q.negativeMarks.toString()})),filters:defaultSectionQuestionFilters()}))}
}

export function TestBuilderPage({teacherMode=false}:{teacherMode?:boolean}){
  const {identity}=useAuth()
  const canDelete=identity?.roles.some((r)=>r==='admin'||r==='owner')??false
  const [courses,setCourses]=useState<ManagedCourse[]>([]),[batches,setBatches]=useState<ManagedBatch[]>([]),[subjects,setSubjects]=useState<ManagedSubject[]>([])
  const [tests,setTests]=useState<ManagedTest[]>([]),[banks,setBanks]=useState<Record<string,ManagedQuestion[]>>({})
  const [inlineQuestion,setInlineQuestion]=useState<InlineQuestionDraft|null>(null)
  const [courseId,setCourseId]=useState(''),[batchId,setBatchId]=useState(''),[form,setForm]=useState<TestForm|null>(null)
  const [testQuery,setTestQuery]=useState(''),[testStatusFilter,setTestStatusFilter]=useState<'all'|AssessmentTestStatus>('all')
  const [loading,setLoading]=useState(true),[saving,setSaving]=useState(false),[bankLoading,setBankLoading]=useState(false),[openingTestId,setOpeningTestId]=useState<string|null>(null),[activeExport,setActiveExport]=useState<{testId:string;mode:AssessmentPrintMode}|null>(null),[error,setError]=useState<string|null>(null),[notice,setNotice]=useState<string|null>(null)
  const editorRef=useRef<HTMLElement>(null)
  const titleInputRef=useRef<HTMLInputElement>(null)
  const [printDocument,setPrintDocument]=useState<{test:ManagedTest;mode:AssessmentPrintMode;banks:Record<string,ManagedQuestion[]>}|null>(null)
  const closePrint=useCallback(()=>{setPrintDocument(null);setNotice('PDF preview closed.')},[])

  const isEditorOpen=Boolean(form)
  useEffect(()=>{if(isEditorOpen)editorRef.current?.scrollIntoView({behavior:'smooth',block:'start'})},[isEditorOpen])

  async function exportTest(test:ManagedTest,mode:AssessmentPrintMode){
    setError(null);setNotice(mode==='paper'?'Preparing question paper PDF…':mode==='key'?'Preparing answer key PDF…':'Preparing solutions PDF…');setActiveExport({testId:test.id,mode});setSaving(true)
    try{
      const subjectIds=[...new Set(test.sections.map(section=>section.subjectId))]
      const allQuestions=await listManagedQuestions()
      const loaded=subjectIds.map(id=>({id,questions:allQuestions}))
      const printBanks=Object.fromEntries(loaded.map(row=>[row.id,row.questions])) as Record<string,ManagedQuestion[]>
      const missing=test.sections.flatMap(section=>section.questions.filter(placement=>!placement.testOnlyQuestion&&!(printBanks[section.subjectId]??[]).some(question=>question.id===placement.questionId)))
      if(missing.length)throw new Error('Some questions or answer keys are unavailable. Check that the test questions still exist in the Question Bank.')
      setPrintDocument({test,mode,banks:printBanks})
      setNotice(mode==='paper'?'Question paper ready.':mode==='key'?'Answer key ready.':'Solutions document ready.')
    }catch(e){setError(errorMessage(e));setNotice(null)}finally{setSaving(false);setActiveExport(null)}
  }

  async function ensureBank(subjectId='__all__'){
    const bankKey=subjectId||'__all__'
    if(banks[bankKey])return
    setBankLoading(true)
    try{
      const rows=await listManagedQuestions()
      const reusable=rows.filter((q)=>q.status!=='archived')
      setBanks((current)=>({...current,[bankKey]:reusable}))
    }finally{setBankLoading(false)}
  }
  async function refresh(id=batchId){setTests(id?await listManagedTests(id):[])}
  async function chooseBatch(id:string,known=batches){
    setBatches(known);setBatchId(id);setForm(null);setBanks({})
    if(!id){setSubjects([]);setTests([]);return}
    const [allSubjects,t]=await Promise.all([listAllManagedSubjects(),listManagedTests(id)])
    setSubjects(allSubjects.filter((subject)=>subject.batchId===id));setTests(t)
  }
  async function chooseCourse(id:string,known=courses){
    setCourses(known);setCourseId(id);setBatchId('');setSubjects([]);setTests([]);setForm(null)
    if(!id){setBatches([]);return}
    const rows=await listManagedBatches(id);setBatches(rows);if(rows[0])await chooseBatch(rows[0].id,rows)
  }
  useEffect(()=>{let active=true;void listManagedCourses().then(async(rows)=>{if(!active)return;setCourses(rows);if(rows[0])await chooseCourse(rows[0].id,rows)}).catch((e)=>active&&setError(errorMessage(e))).finally(()=>active&&setLoading(false));return()=>{active=false}},[])

  function newTest(pyqMode=false){
    if(!batchId)return
    const next:TestForm={id:null,batchId,scope:'batch',subjectId:'',title:pyqMode?'PYQ Practice Test':'',description:pyqMode?'Practice test built from previous-year questions.':'',instructions:'',status:'draft',durationMinutes:'60',maxAttempts:'1',shuffleQuestions:false,shuffleOptions:false,sections:[{subjectId:'',title:'Section 1',instructions:'',durationMinutes:'',questions:[],filters:defaultSectionQuestionFilters(pyqMode)}]}
    setError(null)
    setNotice(pyqMode?'PYQ test builder opened. Choose previous-year questions from the filtered question bank.':'New test builder opened. Add sections and questions below.')
    setForm(next)
    void ensureBank().catch(e=>setError(errorMessage(e)))
  }
  async function editTest(test:ManagedTest){
    setError(null);setNotice(`Opening builder for “${test.title}”…`);setOpeningTestId(test.id)
    setForm(fromTest(test))
    try{await ensureBank();setNotice(`Builder ready for “${test.title}”.`)}
    catch(e){setError(errorMessage(e));setNotice(null)}
    finally{setOpeningTestId(null)}
  }
  function changeScope(scope:AssessmentTestScope){
    setForm((current)=>{
      if(!current)return current
      const subjectId=scope==='subject'?(current.subjectId||subjects[0]?.id||''):''
      const sections=current.sections.map((s)=>({...s,subjectId:scope==='subject'?subjectId:s.subjectId}))
      if(subjectId)void ensureBank().catch(e=>setError(errorMessage(e)))
      return{...current,scope,subjectId,sections}
    })
  }
  function patchSection(index:number,patch:Partial<SectionDraft>){
    setForm((current)=>{
      if(!current)return current
      const sections=current.sections.map((s,i)=>i===index?{...s,...patch}:s)
      return{...current,sections}
    })
  }
  function patchSectionFilter(index:number,key:keyof SectionQuestionFilters,value:string){
    setForm((current)=>{
      if(!current)return current
      const sections=current.sections.map((section,i)=>{
        if(i!==index)return section
        const filters={...section.filters,[key]:value} as SectionQuestionFilters
        if(key==='course'){filters.batch='all';filters.subject='all';filters.module='all';filters.lecture='all'}
        if(key==='batch'){filters.subject='all';filters.module='all';filters.lecture='all'}
        if(key==='subject'){filters.module='all';filters.lecture='all'}
        if(key==='module')filters.lecture='all'
        if(key==='source'&&value!=='pyq')filters.year='all'
        return{...section,filters}
      })
      return{...current,sections}
    })
  }
  function addSection(){
    if(!form)return
    const subjectId=form.scope==='subject'?form.subjectId:''
    if(form.scope==='subject'&&!subjectId)return
    setForm({...form,sections:[...form.sections,{subjectId,title:`Section ${form.sections.length+1}`,instructions:'',durationMinutes:'',questions:[],filters:defaultSectionQuestionFilters(form.sections[0]?.filters.source==='pyq')}]})
    void ensureBank().catch(e=>setError(errorMessage(e)))
  }
  function addQuestion(sectionIndex:number,q:ManagedQuestion){
    setForm((current)=>{
      if(!current)return current
      if(current.sections.some((section)=>section.questions.some((question)=>question.questionId===q.id)))return current
      const sections=current.sections.map((section,index)=>index===sectionIndex?{...section,questions:[...section.questions,{questionId:q.id,testOnlyQuestion:null,marks:q.marks.toString(),negativeMarks:q.negativeMarks.toString()}]}:section)
      return{...current,sections}
    })
  }
  function patchQuestion(sectionIndex:number,questionIndex:number,patch:Partial<PlacementDraft>){
    setForm((current)=>{
      if(!current)return current
      const sections=current.sections.map((section,index)=>index===sectionIndex?{...section,questions:section.questions.map((q,qi)=>qi===questionIndex?{...q,...patch}:q)}:section)
      return{...current,sections}
    })
  }

  function openInlineQuestion(sectionIndex:number){
    setInlineQuestion({sectionIndex,type:'single_choice',prompt:'',explanation:'',marks:'1',
      options:[{text:'',isCorrect:true},{text:'',isCorrect:false},{text:'',isCorrect:false},{text:'',isCorrect:false}],
      answerText:'',numericAnswer:'',numericTolerance:'0'})
    setError(null)
  }
  function changeInlineType(type:AssessmentQuestionType){
    setInlineQuestion((current)=>current&&({...current,type,
      options:type==='single_choice'||type==='multiple_choice'
        ?(current.options.length>=2?current.options:[{text:'',isCorrect:true},{text:'',isCorrect:false}])
        :current.options}))
  }
  function patchInlineOption(index:number,patch:Partial<{text:string;isCorrect:boolean}>){
    setInlineQuestion((current)=>{
      if(!current)return current
      const options=current.options.map((option,i)=>i===index?{...option,...patch}:option)
      if(current.type==='single_choice'&&patch.isCorrect)options.forEach((option,i)=>{option.isCorrect=i===index})
      return{...current,options}
    })
  }
  async function saveInlineQuestion(){
    if(!inlineQuestion||!form)return
    const section=form.sections[inlineQuestion.sectionIndex]
    if(!section){setError('The selected test section is no longer available.');return}
    const prompt=inlineQuestion.prompt.trim()
    if(prompt.length<2){setError('Enter a question with at least two characters.');return}
    if(!Number.isFinite(Number(inlineQuestion.marks))||Number(inlineQuestion.marks)<=0){setError('Enter a positive mark value.');return}
    const options=inlineQuestion.options.map((option,index)=>({text:option.text.trim(),position:index,isCorrect:option.isCorrect})).filter((option)=>option.text)
    if((inlineQuestion.type==='single_choice'||inlineQuestion.type==='multiple_choice')&&(options.length<2||!options.some((option)=>option.isCorrect))){
      {setError('Add at least two options and mark the correct answer.');return}
    }
    if(inlineQuestion.type==='numeric'&&(inlineQuestion.numericAnswer.trim()===''||!Number.isFinite(Number(inlineQuestion.numericAnswer)))){
      {setError('Enter a valid numeric answer.');return}
    }
    if(inlineQuestion.type==='short_text'&&!inlineQuestion.answerText.trim()){setError('Enter the expected answer.');return}
    setSaving(true);setError(null);setNotice(null)
    try{
      const extra:TestOnlyQuestion={type:inlineQuestion.type,prompt,explanation:inlineQuestion.explanation.trim(),options:options.map((o)=>({text:o.text,position:o.position,isCorrect:o.isCorrect})),answerText:inlineQuestion.type==='short_text'?inlineQuestion.answerText.trim():'',numericAnswer:inlineQuestion.type==='numeric'?Number(inlineQuestion.numericAnswer):null,numericTolerance:inlineQuestion.type==='numeric'?Number(inlineQuestion.numericTolerance||0):0}
      setForm((current)=>current?({...current,sections:current.sections.map((s,i)=>i===inlineQuestion.sectionIndex?({...s,questions:[...s.questions,{questionId:null,testOnlyQuestion:extra,marks:inlineQuestion.marks,negativeMarks:'0'}]}):s)}):current)
      setInlineQuestion(null)
      setNotice('Extra question added to this test only. It was not saved to the Question Bank.')
    }catch(e){setError(errorMessage(e))}finally{setSaving(false)}
  }
  async function save(e:FormEvent){
    e.preventDefault();if(!form)return
    setSaving(true);setError(null);setNotice(null)
    try{
      if(form.scope==='subject'&&!form.subjectId)throw new Error('Choose a subject or switch the test scope to Whole batch.')
      await saveManagedTest({id:form.id,batchId:form.batchId,scope:form.scope,subjectId:form.subjectId||null,title:titleInputRef.current?.value??form.title,description:form.description,instructions:form.instructions,status:form.status,durationMinutes:form.durationMinutes?Number(form.durationMinutes):null,maxAttempts:Number(form.maxAttempts||1),shuffleQuestions:form.shuffleQuestions,shuffleOptions:form.shuffleOptions,sections:form.sections.map((s,position)=>({subjectId:s.subjectId,title:s.title,instructions:s.instructions,position,durationMinutes:s.durationMinutes?Number(s.durationMinutes):null,questions:s.questions.map((q,qPosition)=>({questionId:q.questionId,testOnlyQuestion:q.testOnlyQuestion,position:qPosition,marks:Number(q.marks),negativeMarks:Number(q.negativeMarks||0)}))}))})
      await refresh(form.batchId);setForm(null);setNotice('Test structure saved.')
    }catch(e){setError(errorMessage(e))}finally{setSaving(false)}
  }
  async function remove(test:ManagedTest){
    if(!canDelete)return
    setSaving(true);setError(null);setNotice(null)
    try{
      const attemptCount=await getManagedTestAttemptCount(test.id)
      if(attemptCount>0){
        if(test.status==='archived'){
          setNotice(`“${test.title}” is already archived. Its ${attemptCount} student attempt(s) are preserved; attempt history is not automatically deleted when a course ends.`)
          return
        }
        const archiveInstead=window.confirm(
          `“${test.title}” has ${attemptCount} student attempt(s). Permanent deletion is blocked to protect student history. Archive this test instead? Archiving hides it from active student test lists and preserves its attempt records.`
        )
        if(!archiveInstead){setNotice('No changes made. The test and its student history are unchanged.');return}
        await archiveManagedTest(test.id)
        await refresh(test.batchId)
        setNotice(`“${test.title}” has been archived. All ${attemptCount} student attempt(s) remain preserved.`)
        return
      }

      const confirmDelete=window.confirm(
        `“${test.title}” has no student attempts. Permanently delete this test and its linked schedules and sections?`
      )
      if(!confirmDelete)return
      await deleteManagedTest(test.id)
      await refresh(test.batchId)
      setNotice('Test permanently deleted.')
    }catch(e){
      const message=errorMessage(e)
      const isAttemptReferenceError=/assessment_attempts_schedule_id_fkey|still referenced from table [\"']?assessment_attempts|foreign key constraint.*assessment_attempts/i.test(message)
      if(isAttemptReferenceError&&test.status!=='archived'){
        const archiveInstead=window.confirm(
          `A student attempt was created while this test was being deleted. The database protected its history. Archive “${test.title}” instead?`
        )
        if(archiveInstead){
          try{
            const attemptCount=await getManagedTestAttemptCount(test.id)
            await archiveManagedTest(test.id)
            await refresh(test.batchId)
            setNotice(`“${test.title}” has been archived. Its ${attemptCount} student attempt(s) remain preserved.`)
          }catch(archiveError){setError(errorMessage(archiveError))}
        }else{
          setNotice('No records were deleted. Student attempt history remains safe.')
        }
      }else{
        setError(message)
      }
    }finally{setSaving(false)}
  }

  const filteredTests=useMemo(()=>{const query=testQuery.trim().toLowerCase();return tests.filter((test)=>(testStatusFilter==='all'||test.status===testStatusFilter)&&(!query||[test.title,test.description??'',test.scope,test.status].some((value)=>value.toLowerCase().includes(query))))},[tests,testQuery,testStatusFilter])
  const testPager=useCollectionPagination(filteredTests,20,`${batchId}|${testQuery}|${testStatusFilter}`)

  return <section className="admin-page test-builder-page"><div className="container admin-shell">
    {teacherMode?<div className="teacher-mode-nav"><BackLink to="/teacher">Teacher workspace</BackLink><span>Assignment-scoped access</span></div>:<AdminSubnav active="tests"/>}
    <header className="admin-page-heading"><div><span className="eyebrow">Assessment builder</span><h1>Tests & Sections</h1><p>Compose subject or full-batch tests from the protected question bank, with section ordering and test-specific marking.</p></div></header>
    {error&&<div className="admin-alert admin-alert-error" role="alert">{error}</div>}{notice&&<div className="admin-alert admin-alert-success" role="status" aria-live="polite">{notice}</div>}
    <div className="test-context-grid"><label className="form-field"><span>Course</span><select value={courseId} disabled={loading||!courses.length} onChange={(e)=>void chooseCourse(e.target.value)}>{courses.map((x)=><option key={x.id} value={x.id}>{x.title}</option>)}</select></label><label className="form-field"><span>Batch</span><select value={batchId} disabled={!batches.length} onChange={(e)=>void chooseBatch(e.target.value)}>{batches.map((x)=><option key={x.id} value={x.id}>{x.title}</option>)}</select></label></div>
    <section className="admin-panel test-list-panel"><div className="admin-panel-heading compact"><div><span>{tests.length} tests</span><h2>Assessment library</h2></div><div className="test-create-actions"><button className="admin-text-button" type="button" disabled={!batchId} onClick={()=>newTest(true)}>+ PYQ test</button><button className="admin-icon-button" type="button" aria-label="Create new test" title="Create new test" disabled={!batchId} onClick={()=>newTest(false)}>+</button></div></div><CollectionToolbar query={testQuery} onQueryChange={setTestQuery} placeholder="Search tests" shown={filteredTests.length} total={tests.length}><select aria-label="Test status" value={testStatusFilter} onChange={(e)=>setTestStatusFilter(e.target.value as 'all'|AssessmentTestStatus)}><option value="all">All statuses</option>{statuses.map((status)=><option key={status} value={status}>{humanize(status)}</option>)}</select></CollectionToolbar>{!tests.length&&<p className="admin-empty">No tests in this batch yet.</p>}{tests.length>0&&!filteredTests.length&&<p className="admin-empty">No matching tests.</p>}<div className="test-admin-list">{testPager.pageItems.map((test)=><article className="test-admin-row" key={test.id}><div><span className={`admin-status admin-status-${test.status}`}>{humanize(test.status)}</span><strong>{test.title}</strong><small>{humanize(test.scope)} · {test.sections.length} section{test.sections.length===1?'':'s'} · {test.sections.reduce((n,s)=>n+s.questions.length,0)} questions{test.sections.reduce((n,s)=>n+s.questions.filter((q)=>q.source==='pyq').length,0)>0?` · ${test.sections.reduce((n,s)=>n+s.questions.filter((q)=>q.source==='pyq').length,0)} PYQ`:''}{test.durationMinutes?` · ${test.durationMinutes} min`:''}</small></div><div className="lecture-admin-actions"><button className="admin-text-button" disabled={Boolean(openingTestId)||saving} onClick={()=>void editTest(test)}>{openingTestId===test.id?'Opening…':'Edit builder'}</button><button className="admin-text-button" disabled={saving||!test.sections.some(section=>section.questions.length)} onClick={()=>void exportTest(test,'paper')}>{activeExport?.testId===test.id&&activeExport.mode==='paper'?'Preparing…':'Question paper PDF'}</button><button className="admin-text-button" disabled={saving||!test.sections.some(section=>section.questions.length)} onClick={()=>void exportTest(test,'key')}>{activeExport?.testId===test.id&&activeExport.mode==='key'?'Preparing…':'Answer key PDF'}</button><button className="admin-text-button" disabled={saving||!test.sections.some(section=>section.questions.length)} onClick={()=>void exportTest(test,'solutions')}>{activeExport?.testId===test.id&&activeExport.mode==='solutions'?'Preparing…':'Solutions PDF'}</button>{canDelete&&<button className="admin-danger-button" disabled={saving} onClick={()=>void remove(test)}>Delete</button>}</div></article>)}</div><CollectionPager page={testPager.page} totalPages={testPager.totalPages} pageSize={testPager.pageSize} totalItems={filteredTests.length} onPageChange={testPager.setPage} onPageSizeChange={testPager.setPageSize}/></section>
    {form&&<section className="admin-panel test-editor" ref={editorRef}><form className="admin-form" onSubmit={save}>
      <div className="admin-form-subheading"><div><strong>{form.id?'Edit test':'New test'}</strong><small className="test-builder-action-status" role="status" aria-live="polite">{bankLoading?'Loading question bank…':form.sections.some((section)=>section.filters.source==='pyq')?'PYQ filters are active in one or more sections.':'Builder ready · Each section has its own question filters.'}</small></div><button type="button" className="admin-text-button" onClick={()=>setForm(null)}>Close</button></div>
      <div className="admin-form-grid">
        <label className="form-field admin-field-wide"><span>Title</span><input ref={titleInputRef} required minLength={2} maxLength={180} defaultValue={form.title} autoComplete="off"/></label>
        {form.id&&<label className="form-field"><span>Legacy test scope</span><select value={form.scope} onChange={(e)=>changeScope(e.target.value as AssessmentTestScope)}><option value="subject">Subject</option><option value="batch">Whole batch</option></select></label>}
        {form.scope==='subject'&&<label className="form-field"><span>Subject</span><select value={form.subjectId} onChange={(e)=>{const id=e.target.value;setForm((x)=>x&&({...x,subjectId:id,sections:x.sections.map((s)=>({...s,subjectId:id}))}));void ensureBank(id).catch(e=>setError(errorMessage(e)))}}>{subjects.map((s)=><option key={s.id} value={s.id}>{s.title}</option>)}</select></label>}
        <label className="form-field"><span>Status</span><select value={form.status} onChange={(e)=>setForm((x)=>x&&({...x,status:e.target.value as AssessmentTestStatus}))}>{statuses.map((s)=><option key={s} value={s}>{humanize(s)}</option>)}</select></label>
        <label className="form-field"><span>Total duration (min)</span><input type="number" min={1} value={form.durationMinutes} onChange={(e)=>setForm((x)=>x&&({...x,durationMinutes:e.target.value}))}/></label>
        <label className="form-field"><span>Max attempts</span><input type="number" min={1} max={100} value={form.maxAttempts} onChange={(e)=>setForm((x)=>x&&({...x,maxAttempts:e.target.value}))}/></label>
        <label className="form-field admin-field-wide"><span>Description</span><textarea rows={3} value={form.description} onChange={(e)=>setForm((x)=>x&&({...x,description:e.target.value}))}/></label>
        <label className="form-field admin-field-wide"><span>Instructions</span><textarea rows={4} value={form.instructions} onChange={(e)=>setForm((x)=>x&&({...x,instructions:e.target.value}))}/></label>
        <label className="staff-check"><input type="checkbox" checked={form.shuffleQuestions} onChange={(e)=>setForm((x)=>x&&({...x,shuffleQuestions:e.target.checked}))}/><span>Shuffle questions</span></label>
        <label className="staff-check"><input type="checkbox" checked={form.shuffleOptions} onChange={(e)=>setForm((x)=>x&&({...x,shuffleOptions:e.target.checked}))}/><span>Shuffle options</span></label>
      </div>
      <div className="test-section-editor-list">{form.sections.map((section,sectionIndex)=>{
        const allBank=(banks['__all__']??[]).filter((q)=>q.status==='published'||q.status==='draft')
        const filters=section.filters??defaultSectionQuestionFilters()
        const selectedQuestionIds=new Set(form.sections.flatMap((item)=>item.questions.map((question)=>question.questionId).filter((id):id is string=>Boolean(id))))
        const uniqueTitles=(values:Array<string|null|undefined>)=>[...new Set(values.filter((value):value is string=>Boolean(value)))].sort((a,b)=>a.localeCompare(b))
        const courseQuestions=allBank.filter((q)=>filters.course==='all'||q.originCourseTitle===filters.course)
        const originCourses=uniqueTitles(allBank.map((q)=>q.originCourseTitle))
        const originBatches=uniqueTitles(courseQuestions.map((q)=>q.originBatchTitle))
        const batchQuestions=courseQuestions.filter((q)=>filters.batch==='all'||q.originBatchTitle===filters.batch)
        const originSubjects=uniqueTitles(batchQuestions.map((q)=>q.originSubjectTitle))
        const subjectQuestions=batchQuestions.filter((q)=>filters.subject==='all'||q.originSubjectTitle===filters.subject)
        const originModules=uniqueTitles(subjectQuestions.map((q)=>q.originModuleTitle))
        const moduleQuestions=subjectQuestions.filter((q)=>filters.module==='all'||q.originModuleTitle===filters.module)
        const originLectures=uniqueTitles(moduleQuestions.map((q)=>q.originLectureTitle))
        const originFilteredBank=moduleQuestions.filter((q)=>(filters.lecture==='all'||q.originLectureTitle===filters.lecture)&&(filters.questionType==='all'||q.type===filters.questionType))
        const pyqYears=uniqueTitles(originFilteredBank.filter((q)=>q.source==='pyq'&&q.sourceYear!==null).map((q)=>String(q.sourceYear))).sort((a,b)=>Number(b)-Number(a))
        const bank=originFilteredBank.filter((q)=>(filters.source==='all'||q.source===filters.source)&&(filters.year==='all'||q.sourceYear===Number(filters.year))&&!selectedQuestionIds.has(q.id))
        return <section className="test-section-editor" key={sectionIndex}>
          <div className="test-section-heading"><strong>Section {sectionIndex+1}</strong><button type="button" className="admin-danger-button" disabled={form.sections.length===1} onClick={()=>setForm((x)=>x&&({...x,sections:x.sections.filter((_,i)=>i!==sectionIndex)}))}>Remove section</button></div>
          <div className="admin-form-grid">
            <label className="form-field"><span>Section title</span><input required value={section.title} onChange={(e)=>patchSection(sectionIndex,{title:e.target.value})}/></label>
            
            <label className="form-field"><span>Section duration (optional)</span><input type="number" min={1} value={section.durationMinutes} onChange={(e)=>patchSection(sectionIndex,{durationMinutes:e.target.value})}/></label>
            <label className="form-field admin-field-wide"><span>Section instructions</span><input value={section.instructions} onChange={(e)=>patchSection(sectionIndex,{instructions:e.target.value})}/></label>
          </div>
          <div className="test-section-question-filters test-bank-filters">
            <div><span className="test-builder-label">Question course</span><select aria-label={`Section ${sectionIndex+1} question course`} value={filters.course} onChange={(e)=>patchSectionFilter(sectionIndex,'course',e.target.value)}><option value="all">All courses</option>{originCourses.map((name)=><option key={name} value={name}>{name}</option>)}</select></div>
            <div><span className="test-builder-label">Question batch</span><select aria-label={`Section ${sectionIndex+1} question batch`} value={filters.batch} onChange={(e)=>patchSectionFilter(sectionIndex,'batch',e.target.value)}><option value="all">All batches</option>{originBatches.map((name)=><option key={name} value={name}>{name}</option>)}</select></div>
            <div><span className="test-builder-label">Question library / subject</span><select aria-label={`Section ${sectionIndex+1} question library or subject`} value={filters.subject} onChange={(e)=>patchSectionFilter(sectionIndex,'subject',e.target.value)}><option value="all">All question libraries</option>{originSubjects.map((name)=><option key={name} value={name}>{name}</option>)}</select></div>
            <div><span className="test-builder-label">Question module</span><select aria-label={`Section ${sectionIndex+1} question module`} value={filters.module} onChange={(e)=>patchSectionFilter(sectionIndex,'module',e.target.value)}><option value="all">All modules</option>{originModules.map((name)=><option key={name} value={name}>{name}</option>)}</select></div>
            <div><span className="test-builder-label">Question lecture</span><select aria-label={`Section ${sectionIndex+1} question lecture`} value={filters.lecture} onChange={(e)=>patchSectionFilter(sectionIndex,'lecture',e.target.value)}><option value="all">All lectures</option>{originLectures.map((name)=><option key={name} value={name}>{name}</option>)}</select></div>
            <div><span className="test-builder-label">Question type</span><select aria-label={`Section ${sectionIndex+1} question type`} value={filters.questionType} onChange={(e)=>patchSectionFilter(sectionIndex,'questionType',e.target.value)}><option value="all">All types</option><option value="single_choice">Single choice</option><option value="multiple_choice">Multiple choice</option><option value="numeric">Numeric</option><option value="short_text">Short text</option></select></div>
            <div><span className="test-builder-label">Question source</span><select aria-label={`Section ${sectionIndex+1} question source`} value={filters.source} onChange={(e)=>patchSectionFilter(sectionIndex,'source',e.target.value)}><option value="all">All questions</option><option value="original">Original only</option><option value="pyq">PYQ only</option></select></div>
            {filters.source==='pyq'&&<div><span className="test-builder-label">PYQ year</span><select aria-label={`Section ${sectionIndex+1} PYQ year`} value={filters.year} onChange={(e)=>patchSectionFilter(sectionIndex,'year',e.target.value)}><option value="all">All years</option>{pyqYears.map((year)=><option key={year} value={year}>{year}</option>)}</select></div>}
            <p>Filters apply only to Section {sectionIndex+1}. Questions already selected in another section are hidden here.</p>
          </div>
          <div className="test-question-layout"><div className="test-selected-questions"><span className="test-builder-label">Selected questions</span>{!section.questions.length&&<p className="admin-empty">No questions selected.</p>}{section.questions.map((placement,qIndex)=>{const q=allBank.find((item)=>item.id===placement.questionId);const extra=placement.testOnlyQuestion;return <article key={placement.questionId??`extra-${qIndex}`}><div><strong><MathContent content={extra?.prompt??q?.prompt??'Question'} fitDisplayMath/></strong>{q&&<QuestionVisuals visuals={q.visualContent??[]} compact/>}<small>{extra?`${humanize(extra.type)} · Test-only question`:q?`${humanize(q.type)} · ${q.source==='pyq'?`PYQ ${q.sourceYear??''}${q.sourceLabel?` · ${q.sourceLabel}`:''}`:'Original'} · Source: ${[q.originCourseTitle,q.originBatchTitle,q.originSubjectTitle,q.originModuleTitle,q.originLectureTitle].filter(Boolean).join(' / ')||'Question library'}`:''}</small></div><label><span>Marks</span><input type="number" min="0.01" step="0.01" value={placement.marks} onChange={(e)=>patchQuestion(sectionIndex,qIndex,{marks:e.target.value})}/></label><label><span>Negative</span><input type="number" min="0" step="0.01" value={placement.negativeMarks} onChange={(e)=>patchQuestion(sectionIndex,qIndex,{negativeMarks:e.target.value})}/></label><button type="button" className="admin-danger-button" onClick={()=>patchSection(sectionIndex,{questions:section.questions.filter((_,i)=>i!==qIndex)})}>Remove</button></article>})}</div>
          <div className="test-question-bank"><div className="test-section-heading"><span className="test-builder-label">Question bank</span><button type="button" className="admin-text-button" onClick={()=>openInlineQuestion(sectionIndex)}>+ Create test-only question</button></div>{!bank.length&&<p className="admin-empty">No available questions match these filters. Questions already selected in another section are hidden here.</p>}{bank.map((q)=><button type="button" className="test-question-choice" key={q.id} onClick={()=>addQuestion(sectionIndex,q)}><strong><MathContent content={q.prompt} fitDisplayMath/></strong><small>{humanize(q.type)} · {q.marks} marks · {q.source==='pyq'?`PYQ ${q.sourceYear??''}${q.sourceLabel?` · ${q.sourceLabel}`:''}`:'Original'}</small><small>From: {[q.originCourseTitle,q.originBatchTitle,q.originSubjectTitle,q.originModuleTitle,q.originLectureTitle].filter(Boolean).join(' · ')||'Independent question library'}</small><span>+ Add</span></button>)}</div></div>
          {inlineQuestion?.sectionIndex===sectionIndex&&<div className="inline-question-editor admin-panel">
            <div className="admin-form-subheading"><strong>Create extra question · test only</strong><button type="button" className="admin-text-button" onClick={()=>setInlineQuestion(null)}>Close</button></div>
            <div className="admin-form-grid">
              <label className="form-field"><span>Question type</span><select value={inlineQuestion.type} onChange={(e)=>changeInlineType(e.target.value as AssessmentQuestionType)}><option value="single_choice">Single choice</option><option value="multiple_choice">Multiple choice</option><option value="numeric">Numeric</option><option value="short_text">Short text</option></select></label>
              <label className="form-field"><span>Default marks</span><input type="number" min="0.01" step="0.01" value={inlineQuestion.marks} onChange={(e)=>setInlineQuestion((current)=>current&&({...current,marks:e.target.value}))}/></label>
              <label className="form-field admin-field-wide"><span>Question (LaTeX supported)</span><textarea required rows={4} maxLength={10000} value={inlineQuestion.prompt} onChange={(e)=>setInlineQuestion((current)=>current&&({...current,prompt:e.target.value}))}/></label>
              <div className="math-preview admin-field-wide"><span className="math-preview-label">Preview</span><MathContent content={inlineQuestion.prompt||'Question preview'} fitDisplayMath/></div>
              {(inlineQuestion.type==='single_choice'||inlineQuestion.type==='multiple_choice')&&<div className="question-options-editor admin-field-wide">
                <div className="admin-form-subheading"><strong>Answer options</strong><button type="button" className="admin-text-button" onClick={()=>setInlineQuestion((current)=>current&&({...current,options:[...current.options,{text:'',isCorrect:false}]}))}>+ Add option</button></div>
                {inlineQuestion.options.map((option,index)=><div className="question-option-draft" key={index}>
                  <label><input type={inlineQuestion.type==='single_choice'?'radio':'checkbox'} name={inlineQuestion.type==='single_choice'?'inline-correct-option':undefined} checked={option.isCorrect} onChange={(e)=>patchInlineOption(index,{isCorrect:e.target.checked})}/><span>Correct</span></label>
                  <input value={option.text} placeholder={`Option ${index+1}`} onChange={(e)=>patchInlineOption(index,{text:e.target.value})}/>
                  {inlineQuestion.options.length>2&&<button type="button" className="admin-danger-button" onClick={()=>setInlineQuestion((current)=>current&&({...current,options:current.options.filter((_,i)=>i!==index)}))}>Remove</button>}
                </div>)}
              </div>}
              {inlineQuestion.type==='numeric'&&<><label className="form-field"><span>Correct numeric answer</span><input type="number" step="any" value={inlineQuestion.numericAnswer} onChange={(e)=>setInlineQuestion((current)=>current&&({...current,numericAnswer:e.target.value}))}/></label><label className="form-field"><span>Allowed tolerance ±</span><input type="number" min="0" step="any" value={inlineQuestion.numericTolerance} onChange={(e)=>setInlineQuestion((current)=>current&&({...current,numericTolerance:e.target.value}))}/></label></>}
              {inlineQuestion.type==='short_text'&&<label className="form-field admin-field-wide"><span>Expected answer</span><textarea rows={3} value={inlineQuestion.answerText} onChange={(e)=>setInlineQuestion((current)=>current&&({...current,answerText:e.target.value}))}/></label>}
              <label className="form-field admin-field-wide"><span>Explanation (optional)</span><textarea rows={3} maxLength={ASSESSMENT_EXPLANATION_MAX_LENGTH} value={inlineQuestion.explanation} onChange={(e)=>setInlineQuestion((current)=>current&&({...current,explanation:e.target.value}))}/></label>
            </div>
            <div className="admin-form-actions"><button type="button" className="button button-small" disabled={saving} onClick={()=>void saveInlineQuestion()}>{saving?'Adding…':'Add to this test'}</button></div>
          </div>}
        </section>
      })}</div>
      <div className="admin-form-actions"><button type="button" className="button button-small button-secondary" onClick={addSection}>Add section</button><button className="button button-small" disabled={saving}>{saving?'Saving…':'Save test'}</button></div>
    </form></section>}
    {printDocument&&<AssessmentPrintDocument test={printDocument.test} mode={printDocument.mode} banks={printDocument.banks} onClose={closePrint}/>}
  </div></section>
}
