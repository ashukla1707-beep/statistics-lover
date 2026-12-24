import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { BackLink } from '../../components/ui/BackLink'
import { useAuth } from '../auth'
import { listManagedBatches, listManagedCourses, type ManagedBatch, type ManagedCourse } from './academicAdminService'
import { AdminSubnav } from './AdminSubnav'
import { MathContent } from '../../components/math/MathContent'
import '../../styles/question-import.css'
import { CollectionPager,CollectionToolbar,useCollectionPagination } from './CollectionControls'
import { listManagedLectures, listManagedModules, listManagedSubjects, type ManagedLecture, type ManagedModule, type ManagedSubject } from './contentAdminService'
import { deleteManagedQuestion, listManagedQuestions, saveManagedQuestion, type AssessmentDifficulty, type AssessmentQuestionSource, type AssessmentQuestionStatus, type AssessmentQuestionType, type ManagedQuestion } from './questionBankService'

type OptionDraft={text:string;isCorrect:boolean}
type ImportRow={row:number;type:AssessmentQuestionType;prompt:string;explanation:string;marks:number;difficulty:AssessmentDifficulty;options:OptionDraft[];answerText:string;numericAnswer:number|null;valid:boolean;issue:string;saved?:boolean}
type FormState={
  id:string|null;subjectId:string;moduleId:string|null;lectureId:string|null;type:AssessmentQuestionType;difficulty:AssessmentDifficulty
  source:AssessmentQuestionSource;sourceLabel:string;sourceYear:string;prompt:string;explanation:string;marks:string;negativeMarks:string
  status:AssessmentQuestionStatus;options:OptionDraft[];answerText:string;numericAnswer:string;numericTolerance:string
}
const types:AssessmentQuestionType[]=['single_choice','multiple_choice','numeric','short_text']
const difficulties:AssessmentDifficulty[]=['easy','medium','hard']
const statuses:AssessmentQuestionStatus[]=['draft','published','archived']
const humanize=(v:string)=>v.replaceAll('_',' ').replace(/\b\w/g,(l)=>l.toUpperCase())
const errorMessage=(e:unknown)=>e instanceof Error?e.message:'Something went wrong.'

function blankForm(subjectId:string,moduleId:string|null,lectureId:string|null):FormState{
  return{id:null,subjectId,moduleId,lectureId,type:'single_choice',difficulty:'medium',source:'original',sourceLabel:'',sourceYear:'',prompt:'',explanation:'',marks:'1',negativeMarks:'0',status:'draft',
    options:[{text:'',isCorrect:true},{text:'',isCorrect:false},{text:'',isCorrect:false},{text:'',isCorrect:false}],answerText:'',numericAnswer:'',numericTolerance:'0'}
}
function fromQuestion(q:ManagedQuestion):FormState{
  return{id:q.id,subjectId:q.subjectId,moduleId:q.moduleId,lectureId:q.lectureId,type:q.type,difficulty:q.difficulty,source:q.source,
    sourceLabel:q.sourceLabel??'',sourceYear:q.sourceYear?.toString()??'',prompt:q.prompt,explanation:q.explanation??'',marks:q.marks.toString(),
    negativeMarks:q.negativeMarks.toString(),status:q.status,options:q.options.length?q.options.map((o)=>({text:o.text,isCorrect:o.isCorrect})):[{text:'',isCorrect:true},{text:'',isCorrect:false}],
    answerText:q.answerText,numericAnswer:q.numericAnswer?.toString()??'',numericTolerance:q.numericTolerance.toString()}
}


async function readZipEntries(file:File):Promise<Map<string,string>>{
 const bytes=new Uint8Array(await file.arrayBuffer()),view=new DataView(bytes.buffer);let end=-1;
 for(let i=bytes.length-22;i>=Math.max(0,bytes.length-65558);i--){if(view.getUint32(i,true)===0x06054b50){end=i;break}}
 if(end<0)throw new Error('Invalid Office document archive.');const count=view.getUint16(end+10,true);let offset=view.getUint32(end+16,true);const out=new Map<string,string>();
 for(let n=0;n<count;n++){if(view.getUint32(offset,true)!==0x02014b50)throw new Error('Invalid Office document directory.');
  const method=view.getUint16(offset+10,true),size=view.getUint32(offset+20,true),nl=view.getUint16(offset+28,true),el=view.getUint16(offset+30,true),cl=view.getUint16(offset+32,true),local=view.getUint32(offset+42,true),name=new TextDecoder().decode(bytes.slice(offset+46,offset+46+nl)),ln=view.getUint16(local+26,true),le=view.getUint16(local+28,true),data=bytes.slice(local+30+ln+le,local+30+ln+le+size);
  if(method===0)out.set(name,new TextDecoder().decode(data));else if(method===8){const stream=new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw' as CompressionFormat));out.set(name,await new Response(stream).text())}
  offset+=46+nl+el+cl;
 }return out;
}
function officeXml(s:string):Document{return new DOMParser().parseFromString(s,'application/xml')}
function officeText(e:Element):string{return Array.from(e.getElementsByTagNameNS('*','t')).map(x=>x.textContent??'').join('').trim()}
async function readOfficeMatrix(file:File):Promise<string[][]>{
 const z=await readZipEntries(file);
 if(file.name.toLowerCase().endsWith('.docx')){const x=z.get('word/document.xml');if(!x)throw new Error('DOCX document content is missing.');const tables=Array.from(officeXml(x).getElementsByTagNameNS('*','tbl'));if(!tables.length)throw new Error('DOCX import requires a table with the question column headers.');return Array.from(tables[0].getElementsByTagNameNS('*','tr')).map(r=>Array.from(r.getElementsByTagNameNS('*','tc')).map(cell=>Array.from(cell.getElementsByTagNameNS('*','p')).map(p=>Array.from(p.getElementsByTagNameNS('*','t')).map(t=>t.textContent??'').join('')).join('\n').trim())).filter(r=>r.some(Boolean))}
 const w=z.get('xl/workbook.xml');if(!w)throw new Error('Excel workbook content is missing.');const sh=officeXml(w).getElementsByTagNameNS('*','sheet')[0];if(!sh)throw new Error('Workbook has no worksheet.');
 const rid=sh.getAttribute('r:id'),rels=z.get('xl/_rels/workbook.xml.rels');let path='xl/worksheets/sheet1.xml';if(rels&&rid){const rel=Array.from(officeXml(rels).getElementsByTagNameNS('*','Relationship')).find(e=>e.getAttribute('Id')===rid),target=rel?.getAttribute('Target');if(target)path=target.startsWith('/')?target.slice(1):target.startsWith('xl/')?target:'xl/'+target}
 const sx=z.get(path);if(!sx)throw new Error('First worksheet could not be found.');const ss=z.get('xl/sharedStrings.xml'),strings=ss?Array.from(officeXml(ss).getElementsByTagNameNS('*','si')).map(officeText):[];
 return Array.from(officeXml(sx).getElementsByTagNameNS('*','row')).map(r=>{const a:string[]=[];for(const cell of Array.from(r.getElementsByTagNameNS('*','c'))){const letters=(cell.getAttribute('r')??'A').match(/[A-Z]+/)?.[0]??'A';let col=0;for(const ch of letters)col=col*26+ch.charCodeAt(0)-64;col--;const t=cell.getAttribute('t'),v=cell.getElementsByTagNameNS('*','v')[0]?.textContent??'';a[col]=t==='s'?(strings[Number(v)]??''):t==='inlineStr'?officeText(cell):v}return a.map(v=>v??'')}).filter(r=>r.some(v=>v.trim()));
}

export function QuestionBankPage({teacherMode=false}:{teacherMode?:boolean}){
  const {identity}=useAuth()
  const canDelete=identity?.roles.some((role)=>role==='admin'||role==='owner')??false
  const [courses,setCourses]=useState<ManagedCourse[]>([]),[batches,setBatches]=useState<ManagedBatch[]>([])
  const [subjects,setSubjects]=useState<ManagedSubject[]>([]),[modules,setModules]=useState<ManagedModule[]>([]),[lectures,setLectures]=useState<ManagedLecture[]>([])
  const [questions,setQuestions]=useState<ManagedQuestion[]>([]),[form,setForm]=useState<FormState|null>(null)
  const [courseId,setCourseId]=useState(''),[batchId,setBatchId]=useState(''),[subjectId,setSubjectId]=useState(''),[moduleId,setModuleId]=useState(''),[lectureId,setLectureId]=useState('')
  const [typeFilter,setTypeFilter]=useState<'all'|AssessmentQuestionType>('all'),[sourceFilter,setSourceFilter]=useState<'all'|AssessmentQuestionSource>('all'),[questionQuery,setQuestionQuery]=useState('')
  const [loading,setLoading]=useState(true),[saving,setSaving]=useState(false),[error,setError]=useState<string|null>(null),[notice,setNotice]=useState<string|null>(null)
  const [importRows,setImportRows]=useState<ImportRow[]|null>(null),[importName,setImportName]=useState('')
  const draftKey=identity?.userId?`statistics-lover:question-bank:v1:${identity.userId}:${teacherMode?'teacher':'admin'}`:null

  const visible=useMemo(()=>{const query=questionQuery.trim().toLowerCase();return questions.filter((q)=>(!moduleId||q.moduleId===moduleId||q.moduleId===null)&&(!lectureId||q.lectureId===lectureId||q.lectureId===null)&&(typeFilter==='all'||q.type===typeFilter)&&(sourceFilter==='all'||q.source===sourceFilter)&&(!query||[q.prompt,q.explanation??'',q.sourceLabel??'',q.sourceYear?.toString()??''].some((value)=>value.toLowerCase().includes(query))))},[questions,moduleId,lectureId,typeFilter,sourceFilter,questionQuery])
  const questionPager=useCollectionPagination(visible,20,`${subjectId}|${moduleId}|${lectureId}|${typeFilter}|${sourceFilter}|${questionQuery}`)

  async function refresh(id=subjectId){setQuestions(id?await listManagedQuestions(id):[])}
  async function chooseLecture(id:string,known=lectures){setLectures(known);setLectureId(id);setForm(null)}
  async function chooseModule(id:string,known=modules){setModules(known);setModuleId(id);setLectureId('');setForm(null);if(!id){setLectures([]);return}const rows=await listManagedLectures(id);setLectures(rows)}
  async function chooseSubject(id:string,known=subjects){setSubjects(known);setSubjectId(id);setModuleId('');setLectureId('');setLectures([]);setForm(null);if(!id){setModules([]);setQuestions([]);return}const [m,q]=await Promise.all([listManagedModules(id),listManagedQuestions(id)]);setModules(m);setQuestions(q)}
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
        let saved:Partial<{courseId:string;batchId:string;subjectId:string;moduleId:string;lectureId:string;typeFilter:'all'|AssessmentQuestionType;sourceFilter:'all'|AssessmentQuestionSource;questionQuery:string;form:FormState|null;importRows:ImportRow[]|null;importName:string}>={}
        try{const raw=localStorage.getItem(draftKey!)??sessionStorage.getItem(draftKey!);if(raw){const parsed=JSON.parse(raw);if(parsed?.version===1&&parsed?.userId===identity.userId)saved=parsed}}catch{/* Ignore unavailable or malformed local drafts. */}
        const course=rows.find(x=>x.id===saved.courseId)??rows[0]
        if(!course||!active)return
        setCourseId(course.id)
        const batchRows=await listManagedBatches(course.id);if(!active)return;setBatches(batchRows)
        const batch=batchRows.find(x=>x.id===saved.batchId)??batchRows[0]
        if(!batch){setLoading(false);return}
        setBatchId(batch.id)
        const subjectRows=await listManagedSubjects(batch.id);if(!active)return;setSubjects(subjectRows)
        const subject=subjectRows.find(x=>x.id===saved.subjectId)??subjectRows[0]
        if(!subject){setLoading(false);return}
        setSubjectId(subject.id)
        const [moduleRows,questionRows]=await Promise.all([listManagedModules(subject.id),listManagedQuestions(subject.id)])
        if(!active)return
        setModules(moduleRows);setQuestions(questionRows)
        const module=moduleRows.find(x=>x.id===saved.moduleId)
        if(module){setModuleId(module.id);const lectureRows=await listManagedLectures(module.id);if(!active)return;setLectures(lectureRows);const lecture=lectureRows.find(x=>x.id===saved.lectureId);if(lecture)setLectureId(lecture.id)}
        if(saved.form&&saved.form.subjectId===subject.id)setForm(saved.form)
        if(Array.isArray(saved.importRows)){setImportRows(saved.importRows);setImportName(typeof saved.importName==='string'?saved.importName:'')}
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
    const snapshot={version:1,userId:identity.userId,courseId,batchId,subjectId,moduleId,lectureId,typeFilter,sourceFilter,questionQuery,form,importRows,importName,updatedAt:Date.now()}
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
  },[loading,draftKey,identity?.userId,courseId,batchId,subjectId,moduleId,lectureId,typeFilter,sourceFilter,questionQuery,form,importRows,importName])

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

  function parseCsv(text:string):string[][]{
    const rows:string[][]=[];let row:string[]=[];let cell='';let quoted=false
    for(let i=0;i<text.length;i++){
      const ch=text[i]
      if(quoted){if(ch==='"'&&text[i+1]==='"'){cell+='"';i++}else if(ch==='"')quoted=false;else cell+=ch}
      else if(ch==='"')quoted=true
      else if(ch===','){row.push(cell);cell=''}
      else if(ch==='\n'){row.push(cell);if(row.some((v)=>v.trim()))rows.push(row);row=[];cell=''}
      else if(ch!=='\r')cell+=ch
    }
    if(quoted)throw new Error('CSV contains an unclosed quoted field.')
    row.push(cell);if(row.some((v)=>v.trim()))rows.push(row)
    return rows
  }
  async function readImportFile(file:File){
    setError(null);setNotice(null);setImportRows(null);setImportName(file.name)
    try{
      const ext=file.name.toLowerCase().split('.').pop()
      if(!['csv','xlsx','docx'].includes(ext??''))throw new Error('Supported formats: CSV, Excel (.xlsx), and Word (.docx). Legacy .xls and .doc are not supported.')
      if(file.size>5*1024*1024)throw new Error('Import file must be 5 MB or smaller.')
      const matrix=ext==='csv'?parseCsv(await file.text()):await readOfficeMatrix(file)
      if(matrix.length<2)throw new Error('CSV must include a header row and at least one question.')
      const headers=matrix[0].map((h)=>h.trim().toLowerCase())
      const required=['type','prompt','options','correct_answer']
      const missing=required.filter((h)=>!headers.includes(h))
      if(missing.length)throw new Error('Missing required CSV columns: '+missing.join(', '))
      if(matrix.length-1>200)throw new Error('Import is limited to 200 questions per batch. Split the file into smaller CSV files.')
      const column=(row:string[],name:string)=>row[headers.indexOf(name)]?.trim()??''
      const parsed=matrix.slice(1).map((values,index)=>{
        const rawType=column(values,'type').toLowerCase().replaceAll(' ','_')
        const type=types.includes(rawType as AssessmentQuestionType)?rawType as AssessmentQuestionType:'single_choice'
        const prompt=column(values,'prompt')
        const answer=column(values,'correct_answer')
        const optionsText=column(values,'options')
        const correctAnswers=answer.split('|').map((value)=>value.trim()).filter(Boolean)
        const options=optionsText?optionsText.split('|').map((text)=>({text:text.trim(),isCorrect:correctAnswers.includes(text.trim())})).filter((o)=>o.text):[]
        const marksText=column(values,'marks')||'1',marks=Number(marksText)
        const difficultyRaw=column(values,'difficulty').toLowerCase()
        const difficulty=difficulties.includes(difficultyRaw as AssessmentDifficulty)?difficultyRaw as AssessmentDifficulty:'medium'
        let issue=''
        if(!types.includes(rawType as AssessmentQuestionType))issue='Unsupported question type.'
        else if(prompt.length<2||prompt.length>10000)issue='Question must be 2–10,000 characters.'
        else if(!Number.isFinite(marks)||marks<=0)issue='Marks must be a positive number.'
        else if(type==='single_choice'||type==='multiple_choice'){
          if(options.length<2)issue='Add at least two pipe-separated options.'
          else if(!options.some((o)=>o.isCorrect))issue='Correct answer must exactly match one option.'
          else if(type==='single_choice'&&options.filter((o)=>o.isCorrect).length!==1)issue='Single-choice questions need exactly one correct option.'
        }else if(type==='numeric'&&!Number.isFinite(Number(answer)))issue='Correct answer must be numeric.'
        else if(type==='short_text'&&!answer)issue='Enter a correct answer.'
        return{row:index+2,type,prompt,explanation:column(values,'explanation'),marks,difficulty,options,answerText:type==='short_text'?answer:'',numericAnswer:type==='numeric'?Number(answer):null,valid:!issue,issue}
      })
      setImportRows(parsed.map((r)=>({...r,saved:false})))
      if(!parsed.some((r)=>r.valid))setError('No valid questions found. Fix the file and upload it again.')
    }catch(e){setError(errorMessage(e))}
  }
  async function importQuestions(){
    if(!subjectId||!importRows)return
    const validRows=importRows.filter((row)=>row.valid&&!row.saved)
    if(!validRows.length)return
    setSaving(true);setError(null);setNotice(null)
    let saved=0;const failed:number[]=[]
    for(const row of validRows){
      try{
        await saveManagedQuestion({id:null,subjectId,moduleId:moduleId||null,lectureId:lectureId||null,type:row.type,
          difficulty:row.difficulty,source:'original',sourceLabel:'',sourceYear:null,prompt:row.prompt,explanation:row.explanation,
          marks:row.marks,negativeMarks:0,status:'draft',options:row.options.map((o,position)=>({...o,position})),
          answerText:row.answerText,numericAnswer:row.numericAnswer,numericTolerance:0})
        saved++;setImportRows(current=>current?.map(item=>item.row===row.row?{...item,saved:true}:item)??null)
      }catch{failed.push(row.row)}
    }
    try{await refresh(subjectId)}catch(e){setError(errorMessage(e))}
    setSaving(false)
    setNotice(`Imported ${saved} question(s) as drafts. ${failed.length} failed.`)
    if(failed.length)setError('Could not import file row(s): '+failed.join(', ')+'. Retry will submit only unsaved rows.')
    else{setImportRows(null);setImportName('')}
  }

  async function save(e:FormEvent){
    e.preventDefault();if(!form)return
    setSaving(true);setError(null);setNotice(null)
    try{
      const options=form.options.map((o,index)=>({text:o.text.trim(),position:index,isCorrect:o.isCorrect})).filter((o)=>o.text)
      await saveManagedQuestion({id:form.id,subjectId:form.subjectId,moduleId:form.moduleId,lectureId:form.lectureId,type:form.type,difficulty:form.difficulty,source:form.source,
        sourceLabel:form.sourceLabel,sourceYear:form.sourceYear?Number(form.sourceYear):null,prompt:form.prompt,explanation:form.explanation,marks:Number(form.marks),negativeMarks:Number(form.negativeMarks),
        status:form.status,options,answerText:form.answerText,numericAnswer:form.numericAnswer===''?null:Number(form.numericAnswer),numericTolerance:Number(form.numericTolerance||0)})
      await refresh(form.subjectId);setForm(null);setNotice('Question saved and answer shape validated.')
    }catch(e){setError(errorMessage(e))}finally{setSaving(false)}
  }
  async function remove(q:ManagedQuestion){if(!canDelete||!window.confirm('Delete this question from the bank?'))return;setSaving(true);try{await deleteManagedQuestion(q.id);await refresh(q.subjectId);setNotice('Question deleted.')}catch(e){setError(errorMessage(e))}finally{setSaving(false)}}

  return <section className="admin-page question-bank-page"><div className="container admin-shell">
    {teacherMode?<div className="teacher-mode-nav"><BackLink to="/teacher">Teacher workspace</BackLink><span>Subject-scoped access</span></div>:<AdminSubnav active="questions"/>}
    <header className="admin-page-heading"><div><span className="eyebrow">Assessment foundation</span><h1>Question Bank</h1><p>Create reusable questions and protected answer keys. Correct answers never flow through the student-facing tables.</p></div></header>
    {error&&<div className="admin-alert admin-alert-error">{error}</div>}{notice&&<div className="admin-alert admin-alert-success">{notice}</div>}
    <section className="admin-panel question-import-panel">
      <div className="admin-panel-heading compact"><div><span>Bulk import</span><h2>Import questions from files</h2><p>Upload CSV, Excel (.xlsx), or a Word (.docx) table. Imported questions are always saved as drafts.</p></div></div>
      <p className="admin-help-text">Required columns: <code>type</code>, <code>prompt</code>, <code>options</code>, <code>correct_answer</code>. Optional: <code>explanation</code>, <code>marks</code>, <code>difficulty</code>. Separate options with |; for multiple-choice, separate multiple correct answers with | too. Types: single_choice, multiple_choice, numeric, short_text.</p>
      <label className="form-field"><span>Choose file (CSV, XLSX, DOCX · max 5 MB, 200 rows)</span><input type="file" accept=".csv,.xlsx,.docx,text/csv" disabled={!subjectId||saving} onChange={(e)=>{const file=e.target.files?.[0];if(file)void readImportFile(file);e.currentTarget.value=''}}/></label>
      {importRows&&<div className="question-import-preview"><div className="admin-form-subheading"><strong>{importName}</strong><span>{importRows.filter((r)=>r.valid&&!r.saved).length} ready · {importRows.filter((r)=>r.saved).length} imported · {importRows.filter((r)=>!r.valid).length} need attention</span></div>
        <div className="question-import-rows">{importRows.map((row)=><div className="question-import-row" key={row.row}><div><strong>Row {row.row} · {humanize(row.type)}</strong><p>{row.prompt||'Missing question text'}</p></div><span className={row.valid?'question-import-valid':'question-import-invalid'}>{row.saved?'Imported':row.valid?'Ready':row.issue}</span></div>)}</div>
        <div className="admin-form-actions"><button type="button" className="button button-small" disabled={saving||!importRows.some((r)=>r.valid&&!r.saved)} onClick={()=>void importQuestions()}>{saving?'Importing…':'Import '+importRows.filter((r)=>r.valid&&!r.saved).length+' questions'}</button><button type="button" className="admin-text-button" disabled={saving} onClick={()=>{setImportRows(null);setImportName('')}}>Cancel</button></div>
      </div>}
    </section>
    <section className="admin-panel question-import-entry">
      <div className="admin-panel-heading compact"><div><span>PDF and image import</span><h2>Use the dedicated import workspace</h2><p>Choose a source file, extract its questions locally, review each answer, and save them to the selected subject.</p></div><Link to="/question-import" className="button button-small">Open import workspace</Link></div>
    </section>
    <div className="question-context-grid">
      <label className="form-field"><span>Course</span><select value={courseId} disabled={loading||!courses.length} onChange={(e)=>void chooseCourse(e.target.value)}>{courses.map((x)=><option key={x.id} value={x.id}>{x.title}</option>)}</select></label>
      <label className="form-field"><span>Batch</span><select value={batchId} disabled={!batches.length} onChange={(e)=>void chooseBatch(e.target.value)}>{batches.map((x)=><option key={x.id} value={x.id}>{x.title}</option>)}</select></label>
      <label className="form-field"><span>Subject</span><select value={subjectId} disabled={!subjects.length} onChange={(e)=>void chooseSubject(e.target.value)}>{subjects.map((x)=><option key={x.id} value={x.id}>{x.title}</option>)}</select></label>
      <label className="form-field"><span>Module filter</span><select value={moduleId} disabled={!modules.length} onChange={(e)=>void chooseModule(e.target.value)}><option value="">All modules</option>{modules.map((x)=><option key={x.id} value={x.id}>{x.title}</option>)}</select></label>
      <label className="form-field"><span>Lecture filter</span><select value={lectureId} disabled={!moduleId||!lectures.length} onChange={(e)=>void chooseLecture(e.target.value)}><option value="">All lectures</option>{lectures.map((x)=><option key={x.id} value={x.id}>{x.title}</option>)}</select></label>
      <label className="form-field"><span>Type</span><select value={typeFilter} onChange={(e)=>setTypeFilter(e.target.value as 'all'|AssessmentQuestionType)}><option value="all">All types</option>{types.map((x)=><option key={x} value={x}>{humanize(x)}</option>)}</select></label>
      <label className="form-field"><span>Source</span><select value={sourceFilter} onChange={(e)=>setSourceFilter(e.target.value as 'all'|AssessmentQuestionSource)}><option value="all">All sources</option><option value="original">Original</option><option value="pyq">PYQ</option></select></label>
    </div>
    <section className="admin-panel question-list-panel"><div className="admin-panel-heading compact"><div><span>{visible.length} questions</span><h2>{subjects.find((x)=>x.id===subjectId)?.title??'Select subject'}</h2></div><button className="admin-icon-button" disabled={!subjectId} onClick={()=>setForm(blankForm(subjectId,moduleId||null,lectureId||null))}>+</button></div>
      {subjectId&&<CollectionToolbar query={questionQuery} onQueryChange={setQuestionQuery} placeholder="Search question, explanation or PYQ source" shown={visible.length} total={questions.length}/>}
      {!subjectId&&<p className="admin-empty">Select a subject to open its question bank.</p>}{subjectId&&!visible.length&&<p className="admin-empty">No matching questions yet.</p>}
      <div className="question-bank-list">{questionPager.pageItems.map((q)=><article className="question-bank-row" key={q.id}><div><div className="question-tags"><span>{humanize(q.type)}</span><span>{humanize(q.difficulty)}</span><span>{q.source==='pyq'?`PYQ ${q.sourceYear??''}`:'Original'}</span><span>{q.marks} mark{q.marks===1?'':'s'}</span></div><strong><MathContent content={q.prompt}/></strong><small>{humanize(q.status)}{q.negativeMarks>0?` · -${q.negativeMarks} negative`:''}</small></div><div className="lecture-admin-actions"><button className="admin-text-button" onClick={()=>setForm(fromQuestion(q))}>Edit</button>{canDelete&&<button className="admin-danger-button" disabled={saving} onClick={()=>void remove(q)}>Delete</button>}</div></article>)}</div>
      <CollectionPager page={questionPager.page} totalPages={questionPager.totalPages} pageSize={questionPager.pageSize} totalItems={visible.length} onPageChange={questionPager.setPage} onPageSizeChange={questionPager.setPageSize}/>
    </section>
    {form&&<section className="admin-panel question-editor"><form className="admin-form" onSubmit={save}>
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
        <label className="form-field admin-field-wide"><span>Explanation</span><textarea rows={4} maxLength={12000} value={form.explanation} onChange={(e)=>setForm((x)=>x&&({...x,explanation:e.target.value}))}/></label>
      </div>
      {(form.type==='single_choice'||form.type==='multiple_choice')&&<div className="question-options-editor"><div className="admin-form-subheading"><strong>Answer options</strong><button type="button" className="admin-text-button" onClick={()=>setForm((x)=>x&&({...x,options:[...x.options,{text:'',isCorrect:false}]}))}>+ Add option</button></div>{form.options.map((option,index)=><div className="question-option-draft" key={index}><label><input type={form.type==='single_choice'?'radio':'checkbox'} name={form.type==='single_choice'?'correct-option':undefined} checked={option.isCorrect} onChange={(e)=>setOption(index,{isCorrect:e.target.checked})}/><span>Correct</span></label><input required value={option.text} placeholder={`Option ${index+1}`} onChange={(e)=>setOption(index,{text:e.target.value})}/>{form.options.length>2&&<button type="button" className="admin-danger-button" onClick={()=>setForm((x)=>x&&({...x,options:x.options.filter((_,i)=>i!==index)}))}>Remove</button>}</div>)}</div>}
      {form.type==='numeric'&&<div className="admin-form-grid"><label className="form-field"><span>Correct numeric answer</span><input required type="number" step="any" value={form.numericAnswer} onChange={(e)=>setForm((x)=>x&&({...x,numericAnswer:e.target.value}))}/></label><label className="form-field"><span>Allowed tolerance ±</span><input type="number" min="0" step="any" value={form.numericTolerance} onChange={(e)=>setForm((x)=>x&&({...x,numericTolerance:e.target.value}))}/></label></div>}
      {form.type==='short_text'&&<label className="form-field"><span>Expected answer</span><textarea required rows={3} maxLength={5000} value={form.answerText} onChange={(e)=>setForm((x)=>x&&({...x,answerText:e.target.value}))}/></label>}
      <div className="admin-form-actions"><button className="button button-small" disabled={saving}>{saving?'Saving…':'Save question'}</button></div>
    </form></section>}
  </div></section>
}
