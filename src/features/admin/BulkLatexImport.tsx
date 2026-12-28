import { useMemo, useState } from 'react'
import { MathContent } from '../../components/math/MathContent'
import { QuestionVisuals } from '../../components/QuestionVisuals'
import type { QuestionVisual } from './questionBankService'
import { saveManagedQuestion } from './questionBankService'
import '../../styles/bulk-latex-import.css'

type Kind='single_choice'|'multiple_choice'|'numeric'|'short_text'
type ImportType=Kind|'true_false'
type Parsed={number:number;prompt:string;options:string[];type:Kind;answer:string|null;explanation:string;visualContent:QuestionVisual[];confidence:'review'|'ready'}
type Props={subjectId:string|null;moduleId:string|null;lectureId:string|null;onSaved:()=>Promise<void>|void}

function readGroup(source:string,start:number):{value:string;end:number}|null{
 let i=start
 while(/\s/.test(source[i]??''))i++
 if(source[i]!=='{')return null
 const begin=++i
 let depth=1
 for(;i<source.length;i++){
  if(source[i]==='\\'){i++;continue}
  if(source[i]==='{')depth++
  else if(source[i]==='}'&&--depth===0)return{value:source.slice(begin,i),end:i+1}
 }
 return null
}
function commands(source:string,name:string){
 const found:{args:string[];index:number}[]=[]
 const re=new RegExp('\\\\'+name+'\\s*','g')
 let match:RegExpExecArray|null
 while((match=re.exec(source))){
  let cursor=re.lastIndex,args:string[]=[]
  while(true){const group=readGroup(source,cursor);if(!group)break;args.push(group.value);cursor=group.end}
  found.push({args,index:match.index});re.lastIndex=cursor
 }
 return found
}
function parsePaper(source:string,selectedType:ImportType):Parsed[]{
 const questions=commands(source,'Question')
 const answerMap=new Map<number,string>(),explanationMap=new Map<number,string>()
 for(const item of commands(source,'AnswerKey'))if(item.args.length>=2)answerMap.set(Number(item.args[0]),item.args[1].trim())
 for(const item of commands(source,'Explanation'))if(item.args.length>=2)explanationMap.set(Number(item.args[0]),item.args[1].trim())
 const optionCommands=commands(source,'Option')
 return questions.map((item,index)=>{
  const number=/^\\d+$/.test(item.args[0]??'')?Number(item.args[0]):index+1
  const rawPrompt=item.args.length>=3?(item.args[2]??''):(item.args[1]??'')
  const visualContent:QuestionVisual[]=[]
  const prompt=rawPrompt
   .replace(/\\includegraphics(?:\[[^\]]*\])?\{([^}\s]+)\}/g,(_match,url:string)=>{
    try{if(new URL(url).protocol==='https:')visualContent.push({kind:'image',source:url,alt:'Question illustration'})}catch{/* Ignore invalid image references. */}
    return ''
   })
   .replace(/\\begin\{tikzpicture\}[\s\S]*?\\end\{tikzpicture\}/g,(source:string)=>{
    const kind= /\\begin\{axis\}/.test(source)?'pgfplots':'tikz'
    visualContent.push({kind,source} as QuestionVisual)
    return '\n'
   })
  const cleanedPrompt=prompt
   .replace(/\\\\textbf\\s*\\{([^{}]*)\\}/g,'$1')
   .replace(/\\\\textit\\s*\\{([^{}]*)\\}/g,'$1')
   .replace(/\\\\emph\\s*\\{([^{}]*)\\}/g,'$1')
  const type:Kind=selectedType==='true_false'||selectedType==='single_choice'?'single_choice':selectedType
  const nextQuestion=questions[index+1]?.index??source.length
  const options=optionCommands.filter(o=>o.index>item.index&&o.index<nextQuestion).map(o=>o.args.length>=2?o.args[1]:(o.args[0]??'')).filter(Boolean)
  const answer=answerMap.get(number)??null
  const normalizedOptions=selectedType==='true_false'?['True','False']:options
  return{number,prompt:cleanedPrompt,options:normalizedOptions,type,answer,explanation:explanationMap.get(number)??'',visualContent,confidence:(prompt.trim().length>10?'ready':'review') as 'ready'|'review'}
 }).filter(q=>q.prompt.trim().length>0)
}

export function BulkLatexImport({subjectId,moduleId,lectureId,onSaved}:Props){
 const [open,setOpen]=useState(true),[source,setSource]=useState(''),[busy,setBusy]=useState(false),[message,setMessage]=useState('')
 const [selectedType,setSelectedType]=useState<ImportType>('single_choice')
 const parsed=useMemo(()=>parsePaper(source,selectedType),[source,selectedType])
 const invalid=parsed.filter(q=>(q.type==='single_choice'||q.type==='multiple_choice')&&q.options.length<2||q.type==='numeric'&&q.answer!==null&&!Number.isFinite(Number(q.answer)))
 async function saveAll(){
  if(!parsed.length||invalid.length)return
  setBusy(true);setMessage('')
  let saved=0
  try{
   for(const q of parsed){
    const answerParts=(q.answer??'').split(/[;,|]/).map(x=>x.trim()).filter(Boolean)
    const optionLetters=q.options.map((_,i)=>String.fromCharCode(65+i))
    const correct= new Set(answerParts.map(a=>a.toUpperCase()))
    const options=q.options.map((text,position)=>({text,position,isCorrect:correct.has(optionLetters[position])||correct.has(text.trim().toUpperCase())}))
    const type=q.type
    if(q.options.length===2&&q.options[0]==='True'&&q.options[1]==='False'&&q.answer){const value=q.answer.toLowerCase();if(value==='true'||value==='t')correct.add('A');if(value==='false'||value==='f')correct.add('B')}
    await saveManagedQuestion({id:null,subjectId,moduleId,lectureId,type,difficulty:'medium',source:'original',sourceLabel:'Bulk LaTeX import',sourceYear:null,prompt:q.prompt,explanation:q.explanation,marks:1,negativeMarks:0,status:'draft',options,answerText:type==='short_text'?q.answer??'':'',numericAnswer:type==='numeric'&&q.answer!==null?Number(q.answer):null,numericTolerance:0,visualContent:q.visualContent})
    saved++
   }
   setMessage(`Saved ${saved} questions as drafts.`);await onSaved();setSource('')
  }catch(e){setMessage(`Saved ${saved} of ${parsed.length}. ${e instanceof Error?e.message:'Import failed.'}`)}
  finally{setBusy(false)}
 }
 return <section className="bulk-latex-import admin-panel">
  <div className="admin-panel-heading"><div><span className="eyebrow">Question paper import</span><h2>Bulk LaTeX Import</h2><p>Select the question type first, then paste the complete structured LaTeX paper. Each question becomes its own draft record.</p></div><button className="button button-small" type="button" onClick={()=>setOpen(v=>!v)}>{open?'Close':'Open importer'}</button></div>
  {open&&<><label className="form-field"><span>Question type for this import</span><select value={selectedType} onChange={e=>setSelectedType(e.target.value as ImportType)}><option value="single_choice">MCQ (single correct)</option><option value="multiple_choice">Multiple correct</option><option value="numeric">Numerical answer</option><option value="short_text">Descriptive</option><option value="true_false">True / False</option></select></label><label className="form-field"><span>Complete LaTeX source</span><textarea rows={14} value={source} onChange={e=>setSource(e.target.value)} placeholder="Paste the complete paper using \\Question{1}{mcq}{...} markers"/></label>
   <div className="bulk-import-summary">{parsed.length} questions detected · {invalid.length} need correction</div>
   {parsed.map(q=><article className="bulk-import-question" key={q.number}><div className="question-tags"><span>Q{q.number}</span><span>{selectedType.replace('_',' ')}</span><span>{q.confidence==='review'?'Needs review':'Detected'}</span></div><MathContent content={q.prompt}/><QuestionVisuals visuals={q.visualContent}/>{q.options.map((o,i)=><p key={i}>{String.fromCharCode(65+i)}. <MathContent content={o}/></p>)}{q.answer&&<small>Answer key: {q.answer}</small>}{q.explanation&&<small>Explanation: <MathContent content={q.explanation}/></small>}</article>)}
   {invalid.length>0&&<p role="alert">Choice questions need at least two options. Numerical answer keys, when supplied, must be numeric. Missing answer keys remain blank for review.</p>}
   <div className="admin-form-actions"><button className="button button-small" type="button" disabled={!parsed.length||invalid.length>0||busy} onClick={()=>void saveAll()}>{busy?'Saving…':`Save ${parsed.length} as drafts`}</button></div>
   {message&&<p role="status">{message}</p>}
  </>}
 </section>
}
