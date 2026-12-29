import { useMemo, useState } from 'react'
import { RichContent } from '../../components/ui/RichContent'
import { saveManagedQuestion, type AssessmentQuestionType } from './questionBankService'
import '../../styles/bulk-latex-import.css'

type ImportType=AssessmentQuestionType|'true_false'
type ParsedOption={label:string;text:string}
type Parsed={number:number;prompt:string;options:ParsedOption[];type:AssessmentQuestionType;answer:string|null;explanation:string;confidence:'review'|'ready';images:string[];requiresMarkedAnswer?:boolean}
type Command={args:string[];index:number}
type Group={value:string;end:number}

function readGroup(source:string,start:number):Group|null{
 let index=start
 while(/\s/.test(source[index]??''))index++
 if(source[index]!=='{')return null
 const begin=++index
 let depth=1
 for(;index<source.length;index++){
  if(source[index]==='\\'){index++;continue}
  if(source[index]==='{')depth++
  else if(source[index]==='}'&&--depth===0)return{value:source.slice(begin,index),end:index+1}
 }
 return null
}
function commands(source:string,name:string):Command[]{
 const found:Command[]=[]
 const pattern=new RegExp('\\\\'+name+'\\b\\s*','g')
 let match:RegExpExecArray|null
 while((match=pattern.exec(source))){
  const args:string[]=[]
  let cursor=pattern.lastIndex
  while(true){const group=readGroup(source,cursor);if(!group)break;args.push(group.value);cursor=group.end}
  found.push({args,index:match.index})
  if(cursor>pattern.lastIndex)pattern.lastIndex=cursor
 }
 return found
}
function stripComments(source:string){return source.replace(/(^|[^\\])%[^\n]*/g,'$1')}
function normalizeType(value:string|undefined,fallback:ImportType):AssessmentQuestionType{
 const type=(value??'').trim().toLowerCase().replace(/[ -]/g,'_')
 if(['mcq','single','single_choice','single_correct','single_correct_mcq'].includes(type))return'single_choice'
 if(['multiple','multiple_choice','multiple_correct','multi_select'].includes(type))return'multiple_choice'
 if(['numeric','nat','numerical','integer'].includes(type))return'numeric'
 if(['short_text','descriptive','subjective','text'].includes(type))return'short_text'
 if(['true_false','truefalse','tf'].includes(type))return'single_choice'
 return fallback==='true_false'?'single_choice':fallback
}
function extractImages(text:string):{text:string;images:string[]}{
 const images:string[]=[]
 const pattern=/\\(?:QuestionImage|includegraphics)\s*(?:\[[^\]]*\])?\s*\{([^{}]+)\}(?:\s*\{([^{}]*)\})?/g
 const cleaned=text.replace(pattern,(_whole,url)=>{const safe=String(url).trim();if(/^https:\/\//i.test(safe)||/^data:image\/(?:png|jpeg|webp);base64,/i.test(safe))images.push(safe);return ''})
 return{text:cleaned.trim(),images}
}
function parseExamClassPaper(input:string,fallback:ImportType):Parsed[]{
 const source=stripComments(input)
 const questionPattern=/\\question\b\s*/g
 const parsed:Parsed[]=[]
 while(questionPattern.exec(source)){
  const promptGroup=readGroup(source,questionPattern.lastIndex)
  if(!promptGroup)continue
  let cursor=promptGroup.end
  while(/\s/.test(source[cursor]??''))cursor++
  const options:Array<{text:string;correct:boolean}>=[]
  const opening='\\begin{choices}'
  const closing='\\end{choices}'
  if(source.startsWith(opening,cursor)){
   const blockStart=cursor+opening.length
   const blockEnd=source.indexOf(closing,blockStart)
   if(blockEnd>=0){
    const block=source.slice(blockStart,blockEnd)
    const choicePattern=/\\(correctchoice|choice)\b\s*/g
    let choiceMatch:RegExpExecArray|null
    while((choiceMatch=choicePattern.exec(block))){
     const group=readGroup(block,choicePattern.lastIndex)
     if(!group)continue
     options.push({text:group.value.trim(),correct:choiceMatch[1]==='correctchoice'})
     choicePattern.lastIndex=group.end
    }
    cursor=blockEnd+closing.length
   }
  }
  questionPattern.lastIndex=Math.max(questionPattern.lastIndex,cursor)
  const extracted=extractImages(promptGroup.value)
  const labeledOptions=options.map((option,index)=>({label:String.fromCharCode(65+index),text:option.text}))
  const correct=labeledOptions.filter((_option,index)=>options[index].correct).map(option=>option.label)
  const type:AssessmentQuestionType=options.length
   ? correct.length>1?'multiple_choice':'single_choice'
   : normalizeType(undefined,fallback)
  const normalizedOptions=options.length
   ? labeledOptions
   : fallback==='true_false'?[{label:'A',text:'True'},{label:'B',text:'False'}]:[]
  const prompt=extracted.text
  parsed.push({
   number:parsed.length+1,
   prompt,
   options:normalizedOptions,
   type,
   answer:correct.length?correct.join(','):null,
   explanation:'',
   images:extracted.images,
   confidence:prompt.trim().length>10?'ready':'review',
   requiresMarkedAnswer:options.length>0,
  })
 }
 return parsed.filter(question=>question.prompt.trim().length>0)
}

export function parsePaper(input:string,fallback:ImportType):Parsed[]{
 const source=stripComments(input)
 const questions=commands(source,'Question').filter(item=>item.args.length>=2)
 if(!questions.length)return parseExamClassPaper(source,fallback)
 const answerMap=new Map<number,string>(),explanationMap=new Map<number,string>()
 for(const name of ['AnswerKey','Answer'])for(const item of commands(source,name)){
  if(item.args.length>=2&&/^\d+$/.test(item.args[0].trim()))answerMap.set(Number(item.args[0]),item.args[1].trim())
 }
 for(const item of commands(source,'Explanation'))if(item.args.length>=2&&/^\d+$/.test(item.args[0].trim()))explanationMap.set(Number(item.args[0]),item.args[1].trim())
 const optionCommands=commands(source,'Option')
 const imageCommands=[...commands(source,'QuestionImage'),...commands(source,'includegraphics')]
 return questions.map((item,index)=>{
  const explicitNumber=/^\d+$/.test(item.args[0].trim())?Number(item.args[0]):index+1
  const hasType=item.args.length>=3
  const rawType=hasType?item.args[1]:undefined
  const promptRaw=hasType?item.args.slice(2).join(' '):item.args.slice(1).join(' ')
  const type=normalizeType(rawType,fallback)
  const next=questions[index+1]?.index??source.length
  const options=optionCommands.filter(option=>option.index>item.index&&option.index<next).map((option,optionIndex)=>({
   label:(option.args.length>=2?option.args[0]:String.fromCharCode(65+optionIndex)).trim()||String.fromCharCode(65+optionIndex),
   text:(option.args.length>=2?option.args[1]:option.args[0]??'').trim(),
  })).filter(option=>option.text)
  const answer=answerMap.get(explicitNumber)??null
  const inlineAnswer=commands(source.slice(item.index,next),'Answer').find(command=>command.args.length===1)?.args[0]
  const explanation=explanationMap.get(explicitNumber)??commands(source.slice(item.index,next),'Explanation').find(command=>command.args.length===1)?.args[0]??''
  const imageRefs=imageCommands.filter(image=>image.index>item.index&&image.index<next).map(image=>image.args[0]).filter((url):url is string=>Boolean(url&&/^https:\/\//i.test(url.trim())))
  const extracted=extractImages(promptRaw)
  const normalizedOptions=type==='single_choice'&&fallback==='true_false'&&!options.length?[{label:'A',text:'True'},{label:'B',text:'False'}]:options
  return{number:explicitNumber,prompt:extracted.text,options:normalizedOptions,type,answer:answer??inlineAnswer??null,explanation,images:[...new Set([...extracted.images,...imageRefs])],confidence:extracted.text.trim().length>10?'ready' as const:'review' as const}
 }).filter(question=>question.prompt.trim().length>0)
}

const unsupportedFeatures=(source:string)=>[
 {pattern:/\\begin\s*\{tikzpicture\}/i,label:'TikZ drawings'},
 {pattern:/\\begin\s*\{axis\}/i,label:'PGFPlots charts'},
 {pattern:/\\addplot\b/i,label:'PGFPlots plot data'},
 {pattern:/\\includegraphics\s*\{(?!https:\/\/)/i,label:'local image paths'},
].filter(item=>item.pattern.test(source)).map(item=>item.label)

type Props={subjectId:string|null;moduleId:string|null;lectureId:string|null;onSaved:()=>Promise<void>|void}
export function BulkLatexImport({subjectId,moduleId,lectureId,onSaved}:Props){
 const [open,setOpen]=useState(true),[source,setSource]=useState(''),[busy,setBusy]=useState(false),[message,setMessage]=useState('')
 const [selectedType,setSelectedType]=useState<ImportType>('single_choice')
 const [savedState,setSavedState]=useState<{source:string;numbers:number[]}>({source:'',numbers:[]})
 const savedNumbers=savedState.source===source?savedState.numbers:[]
 const parsed=useMemo(()=>parsePaper(source,selectedType),[source,selectedType])
 const unsupported=useMemo(()=>unsupportedFeatures(source),[source])
 const invalid=parsed.filter(question=>
  ((question.type==='single_choice'||question.type==='multiple_choice')&&(
   question.options.length<2||question.options.some(option=>!option.text.trim())||
   new Set(question.options.map(option=>option.label.toUpperCase())).size!==question.options.length||
   (question.answer!==null&&!question.answer.split(/[;,|]/).map(value=>value.trim()).filter(Boolean).every(answer=>question.options.some(option=>option.label.toUpperCase()===answer.toUpperCase()||option.text.trim().toUpperCase()===answer.toUpperCase())))
  ))||
  (question.type==='numeric'&&question.answer!==null&&!Number.isFinite(Number(question.answer)))||
  (question.requiresMarkedAnswer&&!question.answer)
 )
 const remaining=parsed.filter(question=>!savedNumbers.includes(question.number))
 async function saveAll(){
  if(!remaining.length||invalid.length||busy)return
  setBusy(true);setMessage('')
  const completed=new Set(savedNumbers)
  try{
   for(const question of remaining){
    const parts=(question.answer??'').split(/[;,|]/).map(value=>value.trim()).filter(Boolean)
    const options=question.options.map((option,position)=>({
     text:option.text,position,
     isCorrect:parts.some(answer=>answer.toUpperCase()===option.label.toUpperCase()||answer.toUpperCase()===option.text.trim().toUpperCase())||
      (question.type==='single_choice'&&question.options.length===2&&question.options[0].text==='True'&&question.options[1].text==='False'&&question.answer!==null&&(
       (['true','t'].includes(question.answer.trim().toLowerCase())&&option.label==='A')||
       (['false','f'].includes(question.answer.trim().toLowerCase())&&option.label==='B')
      )),
    }))
    if(question.type==='single_choice'&&options.filter(option=>option.isCorrect).length>1)throw new Error('Question '+question.number+' has multiple correct answers but is marked single-correct.')
    await saveManagedQuestion({id:null,subjectId,moduleId:subjectId?moduleId:null,lectureId:subjectId?lectureId:null,type:question.type,difficulty:'medium',source:'original',sourceLabel:'Bulk LaTeX import',sourceYear:null,prompt:question.prompt+(question.images.length?'\n'+question.images.map(url=>'\\QuestionImage{'+url+'}').join('\n'):''),explanation:question.explanation,marks:1,negativeMarks:0,status:'draft',options,answerText:question.type==='short_text'?question.answer??'':'',numericAnswer:question.type==='numeric'&&question.answer!==null?Number(question.answer):null,numericTolerance:0})
    completed.add(question.number)
    setSavedState({source,numbers:[...completed]})
   }
   setMessage('Saved all '+parsed.length+' questions as drafts.')
   await onSaved()
   setSource('')
  }catch(error){
   setMessage('Saved '+completed.size+' of '+parsed.length+'. '+(error instanceof Error?error.message:'Import failed.')+' Retry will save only the remaining questions.')
  }finally{setBusy(false)}
 }
 return <section className="bulk-latex-import admin-panel">
  <div className="admin-panel-heading"><div><span className="eyebrow">Question paper import</span><h2>Bulk LaTeX Import</h2><p>Import mixed question types using either the numbered app format or braced \\question&#123;...&#125; / choices format, with answer keys, explanations and linked graph images.</p></div><button className="button button-small" type="button" onClick={()=>setOpen(value=>!value)}>{open?'Close':'Open importer'}</button></div>
  {open&&<>
   <label className="form-field"><span>Default question type (used only when a question has no type marker)</span><select value={selectedType} onChange={event=>setSelectedType(event.target.value as ImportType)}><option value="single_choice">MCQ (single correct)</option><option value="multiple_choice">Multiple correct</option><option value="numeric">Numerical answer</option><option value="short_text">Descriptive</option><option value="true_false">True / False</option></select></label>
   <label className="form-field"><span>Complete LaTeX source</span><textarea rows={16} value={source} onChange={event=>setSource(event.target.value)} placeholder={'\\Question{1}{mcq}{Find $x^2$.}\n\\Option{A}{1}\n\\Option{B}{2}\n\\AnswerKey{1}{B}\n\\Explanation{1}{Because...}\n\n\\question{Find \\frac{1}{2} of 8?}\n\\begin{choices}\n\\choice{2}\n\\correctchoice{4}\n\\end{choices}'} /></label>
   <div className="bulk-import-summary">{parsed.length} questions detected · {invalid.length} need correction · {remaining.length} remaining to save</div>
   {unsupported.length>0&&<div className="admin-alert admin-alert-error"><strong>Unsupported graph code detected:</strong> {unsupported.join(', ')}. Convert each graph to a PNG/JPG/WebP image and reference it with <code>\\QuestionImage&#123;https://...&#125;</code>. Raw TikZ/PGFPlots is not executed in the browser.</div>}
   {parsed.map(question=><article className="bulk-import-question" key={question.number}>
    <div className="question-tags"><span>Q{question.number}</span><span>{question.type.replaceAll('_',' ')}</span><span>{question.confidence==='review'?'Needs review':'Detected'}</span></div>
    <RichContent content={question.prompt}/>
    {question.images.map((url,index)=><img className="bulk-import-image" key={index} src={url} alt={'Question '+question.number+' figure '+(index+1)} loading="lazy"/>)}
    {question.options.map((option,index)=><p key={option.label+'-'+index}>{option.label}. <RichContent inline content={option.text}/></p>)}
    {question.answer&&<small>Answer key: {question.answer}</small>}{question.explanation&&<small>Explanation: <RichContent inline content={question.explanation}/></small>}
   </article>)}
   {invalid.length>0&&<p role="alert">Choice questions need at least two non-empty options. Standard exam-class choices need at least one \\correctchoice. Numerical answer keys must be numeric. Missing custom answer keys remain blank for review.</p>}
   <div className="admin-form-actions"><button className="button button-small" type="button" disabled={!remaining.length||invalid.length>0||unsupported.length>0||busy} onClick={()=>void saveAll()}>{busy?'Saving…':'Save '+remaining.length+' remaining as drafts'}</button></div>
   {message&&<p role="status">{message}</p>}
  </>}
 </section>
}
