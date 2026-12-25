import { useEffect, useRef, useState } from 'react'
import { createWorker } from 'tesseract.js'
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { MathContent } from '../../components/math/MathContent'
import { saveManagedQuestion, type AssessmentQuestionType } from './questionBankService'
import '../../styles/question-image-import.css'

type ExtractedOption={text:string;is_correct:boolean}
type ExtractedQuestion={question_type:AssessmentQuestionType;prompt:string;options:ExtractedOption[];answer_text:string|null;numeric_answer:number|null;explanation:string;confidence:number;review_note:string;saved?:boolean}
type Props={subjectId:string;moduleId:string|null;lectureId:string|null;onSaved:()=>Promise<void>|void}
const MAX_FILE_BYTES=20*1024*1024
const MAX_PDF_PAGES=30
const ALLOWED=new Set(['application/pdf','image/jpeg','image/png','image/webp'])
function isSupportedSourceFile(file:File):boolean{
 const mime=file.type.toLowerCase()
 const extensionAllowed=/\.(pdf|jpe?g|png|webp)$/i.test(file.name)
 return ALLOWED.has(mime)||extensionAllowed
}
const LOCAL_IMPORT_DB='statistics-lover-local-imports'
const LOCAL_IMPORT_STORE='files'
function openLocalImportDb():Promise<IDBDatabase>{
 return new Promise((resolve,reject)=>{
  const request=indexedDB.open(LOCAL_IMPORT_DB,1)
  request.onupgradeneeded=()=>{if(!request.result.objectStoreNames.contains(LOCAL_IMPORT_STORE))request.result.createObjectStore(LOCAL_IMPORT_STORE)}
  request.onsuccess=()=>resolve(request.result)
  request.onerror=()=>reject(request.error??new Error('Could not open local file storage.'))
 })
}
async function storeLocalFile(key:string,file:File):Promise<void>{
 const db=await openLocalImportDb()
 try{await new Promise<void>((resolve,reject)=>{const tx=db.transaction(LOCAL_IMPORT_STORE,'readwrite');tx.objectStore(LOCAL_IMPORT_STORE).put({blob:file,name:file.name,type:file.type,lastModified:file.lastModified},key);tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error)})}finally{db.close()}
}
async function restoreLocalFile(key:string):Promise<File|null>{
 const db=await openLocalImportDb()
 try{return await new Promise<File|null>((resolve,reject)=>{const tx=db.transaction(LOCAL_IMPORT_STORE,'readonly'),request=tx.objectStore(LOCAL_IMPORT_STORE).get(key);request.onsuccess=()=>{const value=request.result as {blob:Blob;name:string;type:string;lastModified:number}|undefined;resolve(value?new File([value.blob],value.name,{type:value.type,lastModified:value.lastModified}):null)};request.onerror=()=>reject(request.error)})}finally{db.close()}
}
async function removeLocalFile(key:string):Promise<void>{
 const db=await openLocalImportDb()
 try{await new Promise<void>((resolve,reject)=>{const tx=db.transaction(LOCAL_IMPORT_STORE,'readwrite');tx.objectStore(LOCAL_IMPORT_STORE).delete(key);tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error)})}finally{db.close()}
}
const errorText=(e:unknown)=>e instanceof Error?e.message:'Could not process this file.'

function normalizeText(value:string){return value.replace(/\r/g,'').replace(/[\t ]+/g,' ').replace(/\n{3,}/g,'\n\n').trim()}

type PdfTextItem={str?:string;transform?:number[];width?:number;height?:number;hasEOL?:boolean}
type PositionedToken={text:string;x:number;y:number;width:number;size:number}
type TextRow={y:number;items:PositionedToken[];x0:number;x1:number;center:number;text:string}

const SUPERSCRIPT_MAP:Record<string,string>={'0':'⁰','1':'¹','2':'²','3':'³','4':'⁴','5':'⁵','6':'⁶','7':'⁷','8':'⁸','9':'⁹','+':'⁺','-':'⁻','=':'⁼','(':'⁽',')':'⁾','i':'ⁱ','n':'ⁿ','m':'ᵐ'}
const SUBSCRIPT_MAP:Record<string,string>={'0':'₀','1':'₁','2':'₂','3':'₃','4':'₄','5':'₅','6':'₆','7':'₇','8':'₈','9':'₉','+':'₊','-':'₋','=':'₌','(':'₍',')':'₎','i':'ᵢ','n':'ₙ','m':'ₘ'}
function mapScript(value:string,map:Record<string,string>){return Array.from(value).map(char=>map[char]??char).join('')}

function toLatexExpression(value:string):string{
 let result=value
 const symbols:Record<string,string>={'𝑋':'X','𝑌':'Y','𝑍':'Z','𝑊':'W','𝑉':'V','𝑁':'N','𝑇':'T','𝑀':'M','𝑥':'x','𝑦':'y','𝑖':'i','𝑛':'n','𝑚':'m','𝑒':'e','𝑓':'f','𝐹':'F','𝑡':'t','𝛼':'\\alpha','𝜃':'\\theta','𝜎':'\\sigma','𝜇':'\\mu','𝜒':'\\chi','𝜖':'\\epsilon','∑':'\\sum','√':'\\sqrt','∞':'\\infty','≤':'\\leq','≥':'\\geq','≠':'\\ne','−':'-','×':'\\times'}
 for(const [from,to] of Object.entries(symbols))result=result.replaceAll(from,to)
 result=result.replace(/[₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ᵢₘₙ]+/g,script=>'_{'+Array.from(script).map(char=>({'₀':'0','₁':'1','₂':'2','₃':'3','₄':'4','₅':'5','₆':'6','₇':'7','₈':'8','₉':'9','₊':'+','₋':'-','₌':'=','ᵢ':'i','ₘ':'m','ₙ':'n'}[char]??char)).join('')+'}')
 result=result.replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ⁱⁿᵐ]+/g,script=>'^{'+Array.from(script).map(char=>({'⁰':'0','¹':'1','²':'2','³':'3','⁴':'4','⁵':'5','⁶':'6','⁷':'7','⁸':'8','⁹':'9','⁺':'+','⁻':'-','⁼':'=','⁽':'(','⁾':')','ⁱ':'i','ⁿ':'n','ᵐ':'m'}[char]??char)).join('')+'}')
 return result.replace(/\s+/g,' ').trim()
}
function toPlainOptionText(value:string):string{
 return value.replace(/\\\(\s*\\frac\{([^{}]+)\}\{([^{}]+)\}\s*\\\)/g,'$1/$2')
}
function rowText(items:PositionedToken[]):string{
 return items.slice().sort((a,b)=>a.x-b.x).map(item=>item.text).join(' ').replace(/\s+/g,' ').replace(/\s+([,.;:)\]])/g,'$1').replace(/([(\[])\s+/g,'$1').trim()
}
function isMathRow(value:string):boolean{
 const words=value.toLowerCase().match(/[a-z]{2,}/g)??[]
 const allowed=new Set(['log','var','lim','sqrt','gamma','exp','sin','cos','tan','min','max','chi','cdf','pdf'])
 if(words.some(word=>!allowed.has(word)))return false
 return /[=+−×÷∑√≤≥∫𝑋𝑌𝑍𝑊𝑉𝑁𝑇𝑀𝑥𝑦𝑈𝑒𝑖𝑛𝑚𝛼𝜃𝜎𝜇𝜒]/.test(value)
}
function withoutOptionLabel(value:string){return value.replace(/^\s*\(?[A-Da-d]\)?[.)]\s*/,'').trim()}
function isNumericFractionRow(value:string):boolean{const body=withoutOptionLabel(value);return /^\s*[\d\s.,()+-]+\s*$/.test(body)&&/\d/.test(body)}
function rowCenter(items:PositionedToken[]):number{
 const assignment=/^\s*[A-Za-z𝑋𝑌𝑍𝑊𝑉𝑁𝑇𝑀𝑥𝑦]\s*=\s*$/
 const optionLabel=/^\s*\(?[A-Da-d]\)?[.)]?\s*$/
 const body=items.filter(item=>!assignment.test(item.text)&&!optionLabel.test(item.text))
 const measured=body.length?body:items
 const min=Math.min(...measured.map(item=>item.x)),max=Math.max(...measured.map(item=>item.x+item.width))
 return(min+max)/2
}

function reconstructPdfPageText(items:PdfTextItem[]):string{
 const tokens:PositionedToken[]=items.filter((item):item is PdfTextItem & {transform:number[]}=>Boolean(item.str?.trim())&&Array.isArray(item.transform)&&item.transform.length>=6).map(item=>({
  text:(item.str??'').trim(),x:item.transform![4],y:item.transform![5],
  width:Math.max(0,item.width??0),size:Math.hypot(item.transform![2]??0,item.transform![3]??0)||item.height||12
 })).filter(item=>item.text.length>0)
 if(!tokens.length)return''

 // Reattach smaller, vertically offset glyphs as superscripts or subscripts.
 const sizes=tokens.map(token=>token.size).sort((a,b)=>a-b)
 const mainSize=sizes[Math.floor(sizes.length/2)]??14
 const main=tokens.filter(token=>token.size>=mainSize*0.82)
 const small=tokens.filter(token=>token.size<mainSize*0.82)
 const scripts=new Map<PositionedToken,{sup:string[];sub:string[]}>()
 const attached=new Set<PositionedToken>()
 for(const script of small){
  if(!/^[0-9A-Za-z𝑖𝑛𝑚𝑋𝑌𝑍𝑊𝑉𝑁𝑥𝑦𝑡𝛼𝜃𝜎𝜇𝜒+=-]{1,4}$/.test(script.text))continue
  let best:{base:PositionedToken;cost:number;vertical:number}|null=null
  const scriptCenter=script.y+script.size*0.5
  for(const base of main){
   if(/^\s*\(?[A-Da-d]\)?[.)]?\s*$/.test(base.text))continue
   const dx=script.x-(base.x+base.width)
   const vertical=scriptCenter-(base.y+base.size*0.5)
   if(dx< -3||dx>4||Math.abs(vertical)<0.6||Math.abs(vertical)>12)continue
   const cost=Math.abs(dx)*1.4+Math.abs(Math.abs(vertical)-4.5)
   if(!best||cost<best.cost)best={base,cost,vertical}
  }
  if(!best)continue
  const entry=scripts.get(best.base)??{sup:[],sub:[]}
  if(best.vertical>0||(Math.abs(best.vertical)<=2.5&&/^\d+$/.test(script.text)))entry.sup.push(script.text)
  else entry.sub.push(script.text)
  scripts.set(best.base,entry)
  attached.add(script)
 }
 const positioned:PositionedToken[]=main.map(base=>{
  const entry=scripts.get(base)
  if(!entry)return base
  const sub=entry.sub.length?mapScript(entry.sub.join(''),SUBSCRIPT_MAP):''
  const sup=entry.sup.length?mapScript(entry.sup.join(''),SUPERSCRIPT_MAP):''
  return{...base,text:base.text+sub+sup}
 })
 positioned.push(...small.filter(script=>!attached.has(script)))

 // Group actual PDF text baselines; math font metrics can vary by 4-5 points.
 const rows:TextRow[]=[]
 for(const token of positioned.slice().sort((a,b)=>b.y-a.y)){
  let row=rows.find(candidate=>Math.abs(candidate.y-token.y)<=5.5)
  if(!row){
   row={y:token.y,items:[],x0:token.x,x1:token.x+token.width,center:token.x+token.width/2,text:''}
   rows.push(row)
  }
  row.items.push(token)
  row.x0=Math.min(row.x0,token.x)
  row.x1=Math.max(row.x1,token.x+token.width)
  row.center=rowCenter(row.items)
  row.text=rowText(row.items)
 }

 // Numerator and denominator are separate positioned rows in many Word PDFs.
 const removed=new Set<TextRow>()
 const fractions:TextRow[]=[]
 for(const top of rows.slice().sort((a,b)=>b.y-a.y)){
  if(removed.has(top))continue
  const candidates=rows.filter(bottom=>{
   if(bottom===top||removed.has(bottom))return false
   const gap=top.y-bottom.y
   if(gap<9||gap>27||Math.abs(rowCenter(top.items)-rowCenter(bottom.items))>8)return false
   // Never use a second labelled option as a fraction denominator.
   if(/^\s*\(?[A-Da-d]\)?[.)]/.test(bottom.text))return false
   return (isNumericFractionRow(top.text)&&(isNumericFractionRow(bottom.text)||isMathRow(bottom.text)))||(isMathRow(top.text)&&isMathRow(bottom.text))
  })
  if(!candidates.length)continue
  candidates.sort((a,b)=>
   (Math.abs(rowCenter(top.items)-rowCenter(a.items))+Math.abs((top.y-a.y)-17))-
   (Math.abs(rowCenter(top.items)-rowCenter(b.items))+Math.abs((top.y-b.y)-17))
  )
  const bottom=candidates[0]
  const assignment=/^\s*[A-Za-z𝑋𝑌𝑍𝑊𝑉𝑁𝑇𝑀𝑥𝑦]\s*=\s*$/
  const optionLabel=/^\s*\(?[A-Da-d]\)?[.)]?\s*$/
  const topPrefix=top.items.filter(item=>assignment.test(item.text))
  const bottomPrefix=bottom.items.filter(item=>assignment.test(item.text))
  const optionPrefixes=top.items.filter(item=>optionLabel.test(item.text))
  const prefix=[...topPrefix,...bottomPrefix].map(item=>item.text).join(' ').trim()
  const numerator=rowText(top.items.filter(item=>!topPrefix.includes(item)&&!optionPrefixes.includes(item)))
  const denominator=rowText(bottom.items.filter(item=>!bottomPrefix.includes(item)))
  if(!numerator||!denominator)continue
  const optionText=optionPrefixes.map(item=>item.text).join(' ').trim()
  const fraction=(optionText?optionText+' ':'')+'\\('+(prefix?toLatexExpression(prefix)+' ':'')+'\\frac{'+toLatexExpression(numerator)+'}{'+toLatexExpression(denominator)+'}\\)'
  const x0=Math.min(top.x0,bottom.x0),x1=Math.max(top.x1,bottom.x1)
  fractions.push({y:(top.y+bottom.y)/2,items:[{text:fraction,x:x0,y:(top.y+bottom.y)/2,width:x1-x0,size:mainSize}],x0,x1,center:(x0+x1)/2,text:fraction})
  removed.add(top);removed.add(bottom)
 }

 const finalRows=[...rows.filter(row=>!removed.has(row)),...fractions].sort((a,b)=>b.y-a.y)
 const merged:TextRow[]=[]
 for(const row of finalRows){
  const previous=merged.find(candidate=>Math.abs(candidate.y-row.y)<=7&&Math.min(candidate.x1,row.x1)-Math.max(candidate.x0,row.x0)>=-10)
  if(!previous){merged.push({...row,items:row.items.slice()});continue}
  previous.items.push(...row.items)
  previous.x0=Math.min(previous.x0,row.x0)
  previous.x1=Math.max(previous.x1,row.x1)
  previous.text=rowText(previous.items)
  previous.y=(previous.y+row.y)/2
 }
 return merged.sort((a,b)=>b.y-a.y).map(row=>row.text).filter(Boolean).join('\n')
}
function splitIntoQuestions(raw:string,confidence:number):ExtractedQuestion[]{
 const text=normalizeText(raw)
 if(!text)return[]
 const lines=text.split('\n').map(line=>line.trim()).filter(Boolean)
 const headers=lines.map((line,index)=>({line,index,match:line.match(/^Question\s*(\d{1,3})\s*Answer\s*[-:]\s*(?:([A-D])|([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*\(\s*NAT\s*\))\s*$/i)})).filter(item=>item.match)
 if(!headers.length)return splitLegacyQuestionText(text,confidence)
 return headers.map((header,questionIndex)=>{
  const start=header.index+1
  const end=headers[questionIndex+1]?.index??lines.length
  const bodyLines=lines.slice(start,end).filter(line=>!/^Test Series[- ]?\d+$/i.test(line)&&!/^Page\s+\d+$/i.test(line))
  const answerLetter=(header.match?.[2]??'').toUpperCase()
  const natValue=header.match?.[3]
  // Only recognize option labels at the beginning of a physical text line.
  // This avoids treating A, B, C or D inside formulas as answer choices.
  const optionPattern=/^\s*(?:\(([A-D])\)|([A-D])[.)])(?:\s+|$)/i
  const optionStarts:number[]=[]
  bodyLines.forEach((line,index)=>{if(optionPattern.test(line))optionStarts.push(index)})
  const options:ExtractedOption[]=[]
  let promptLines=bodyLines
  if(optionStarts.length>=2&&optionStarts.length<=4){
   promptLines=bodyLines.slice(0,optionStarts[0])
   optionStarts.forEach((lineIndex,optionIndex)=>{
    const next=optionStarts[optionIndex+1]??bodyLines.length
    const firstLine=bodyLines[lineIndex].replace(optionPattern,'').trim()
    const continuation=bodyLines.slice(lineIndex+1,next)
    const optionText=[firstLine,...continuation].filter(Boolean).join(' ').replace(/\s+/g,' ').trim()
    if(optionText)options.push({text:toPlainOptionText(optionText),is_correct:optionPattern.exec(bodyLines[lineIndex])?.[1]?.toUpperCase()===answerLetter||optionPattern.exec(bodyLines[lineIndex])?.[2]?.toUpperCase()===answerLetter})
   })
  }
  const prompt=promptLines.join('\n').trim()
  const numericAnswer=natValue?Number(natValue):null
  const questionType:AssessmentQuestionType=natValue?'numeric':options.length>=2?'single_choice':'short_text'
  const answerNote=answerLetter?'Answer key from PDF: '+answerLetter+'. Verify before publishing.':natValue?'NAT answer from PDF: '+natValue+'. Verify before publishing.':'No answer key found in heading.'
  return{
   question_type:questionType,
   prompt:prompt||bodyLines.join('\n').trim(),
   options,
   answer_text:null,
   numeric_answer:numericAnswer,
   explanation:'',
   confidence:Math.max(0,Math.min(1,confidence)),
   review_note:(options.length>=2?'MCQ detected. ':'')+answerNote,
   saved:false
  }
 }).filter(question=>question.prompt.length>=3).slice(0,100)
}

function splitLegacyQuestionText(text:string,confidence:number):ExtractedQuestion[]{
 const lines=text.split('\n').map(line=>line.trim()).filter(Boolean)
 const starts:number[]=[]
 lines.forEach((line,index)=>{if(/^(?:(?:Q(?:uestion)?\s*)?\d{1,3}\s*[.)]|\d{1,3}\s*[-:])\s*/i.test(line))starts.push(index)})
 const chunks:string[]=[]
 if(starts.length){if(starts[0]>0)chunks.push(lines.slice(0,starts[0]).join('\n'));starts.forEach((start,index)=>chunks.push(lines.slice(start,starts[index+1]??lines.length).join('\n')))}
 else chunks.push(lines.join('\n'))
 return chunks.map(chunk=>{
  const clean=chunk.replace(/^(?:(?:Q(?:uestion)?\s*)?\d{1,3}\s*[.)-:]\s*)/i,'').trim()
  const rows=clean.split('\n')
  const marker=/^\s*(?:\(([A-D])\)|([A-D])[.)])(?:\s+|$)/i
  const starts:number[]=[]
  rows.forEach((line,index)=>{if(marker.test(line))starts.push(index)})
  const options:ExtractedOption[]=[]
  let prompt=clean
  if(starts.length>=2&&starts.length<=4){
   prompt=rows.slice(0,starts[0]).join('\n').trim()
   starts.forEach((lineIndex,index)=>{
    const next=starts[index+1]??rows.length
    const first=rows[lineIndex].replace(marker,'').trim()
    const value=[first,...rows.slice(lineIndex+1,next)].filter(Boolean).join(' ').trim()
    if(value)options.push({text:value,is_correct:false})
   })
  }
  const questionType:AssessmentQuestionType=options.length>=2?'single_choice':'short_text'
  return{question_type:questionType,prompt:prompt||clean,options,answer_text:null,numeric_answer:null,explanation:'',confidence:Math.max(0,Math.min(1,confidence)),review_note:options.length>=2?'MCQ detected. No answer key found; verify manually.':'Check wording, symbols and formulas.',saved:false}
 }).filter(question=>question.prompt.length>=3).slice(0,100)
}

type SavedQuestionReview={version:1;questions:ExtractedQuestion[];language:string;savedAt:number}
function readQuestionReview(key:string):SavedQuestionReview|null{
 try{
  const raw=localStorage.getItem(key)??sessionStorage.getItem(key)
  if(!raw)return null
  const parsed=JSON.parse(raw) as SavedQuestionReview
  if(parsed?.version!==1||!Array.isArray(parsed.questions)||parsed.questions.length>100)return null
  return parsed
 }catch{return null}
}

function isPdfSource(file:File){return file.type.toLowerCase()==='application/pdf'||/\.pdf$/i.test(file.name)}
function imageMimeType(file:File){const extension=file.name.toLowerCase().split('.').pop();return extension==='png'?'image/png':extension==='webp'?'image/webp':'image/jpeg'}
async function canvasForImage(file:File):Promise<HTMLCanvasElement>{
 const imageBlob=file.type.startsWith('image/')?file:new Blob([file],{type:imageMimeType(file)})
 const bitmap=await createImageBitmap(imageBlob),scale=Math.min(2,2400/bitmap.width,2400/bitmap.height),canvas=document.createElement('canvas')
 canvas.width=Math.max(1,Math.round(bitmap.width*scale));canvas.height=Math.max(1,Math.round(bitmap.height*scale))
 const context=canvas.getContext('2d');if(!context)throw new Error('Your browser could not prepare this image.')
 context.fillStyle='#fff';context.fillRect(0,0,canvas.width,canvas.height);context.drawImage(bitmap,0,0,canvas.width,canvas.height);bitmap.close();return canvas
}
async function extractFromFile(file:File,onProgress:(message:string)=>void,language:string):Promise<{text:string;confidence:number}>{
 const workerState:{current:Awaited<ReturnType<typeof createWorker>>|null}={current:null}
 const getOcrWorker=async()=>{
  if(!workerState.current)workerState.current=await createWorker(language==='eng+hin'?['eng','hin']:language,1,{logger:event=>{
   if(event.status==='recognizing text')onProgress('Recognizing text… '+Math.round((event.progress??0)*100)+'%')
   else if(event.status==='loading language traineddata')onProgress('Downloading OCR language data…')
  }})
  return workerState.current
 }
 try{
  if(!isPdfSource(file)){
   onProgress('Preparing image…')
   const canvas=await canvasForImage(file),result=await (await getOcrWorker()).recognize(canvas)
   return{text:result.data.text,confidence:(result.data.confidence??45)/100}
  }
  onProgress('Opening PDF…')
  const pdfjs=await import('pdfjs-dist')
  pdfjs.GlobalWorkerOptions.workerSrc=pdfWorkerUrl
  const pdfDoc=await pdfjs.getDocument({data:new Uint8Array(await file.arrayBuffer())}).promise
  if(pdfDoc.numPages>MAX_PDF_PAGES)throw new Error('This PDF has '+pdfDoc.numPages+' pages. Please split it into files of '+MAX_PDF_PAGES+' pages or fewer.')
  const pageTexts:string[]=[];let totalConfidence=0
  for(let pageNumber=1;pageNumber<=pdfDoc.numPages;pageNumber++){
   onProgress('Reading PDF page '+pageNumber+' of '+pdfDoc.numPages+'…')
   const page=await pdfDoc.getPage(pageNumber),textContent=await page.getTextContent()
   const items=textContent.items as PdfTextItem[]
   const directText=reconstructPdfPageText(items).trim()
   if(directText.length>=45){pageTexts.push(directText);totalConfidence+=0.98;continue}
   onProgress('Scanning page '+pageNumber+' with OCR…')
   const viewport=page.getViewport({scale:1.8}),canvas=document.createElement('canvas')
   canvas.width=Math.ceil(viewport.width);canvas.height=Math.ceil(viewport.height)
   const context=canvas.getContext('2d');if(!context)throw new Error('Could not render PDF page '+pageNumber+'.')
   await page.render({canvas,viewport}).promise
   const result=await (await getOcrWorker()).recognize(canvas)
   pageTexts.push(result.data.text);totalConfidence+=(result.data.confidence??40)/100
   canvas.width=0;canvas.height=0
  }
  return{text:pageTexts.join('\n\n'),confidence:totalConfidence/Math.max(1,pdfDoc.numPages)}
 }finally{if(workerState.current)await workerState.current.terminate()}
}

export function QuestionImageImport({subjectId,moduleId,lectureId,onSaved}:Props){
 const reviewStateKey='statistics-lover:question-review:v1:'+subjectId+':'+(moduleId??'')+':'+(lectureId??'')
 const [initialReview]=useState(()=>readQuestionReview(reviewStateKey))
 const [file,setFile]=useState<File|null>(null),[questions,setQuestions]=useState<ExtractedQuestion[]>(()=>initialReview?.questions??[])
 const [busy,setBusy]=useState(false),[saveProgress,setSaveProgress]=useState(''),[filePersisting,setFilePersisting]=useState(false),[fileRestoring,setFileRestoring]=useState(true),[message,setMessage]=useState(()=>initialReview?.questions.length?'Restored '+initialReview.questions.length+' reviewed question(s) from this device.':'')
 const [error,setError]=useState(''),[language,setLanguage]=useState(()=>initialReview?.language??'eng')
 const fileInputRef=useRef<HTMLInputElement|null>(null)
 const fileRef=useRef<File|null>(null)
 const restoringRef=useRef(false)
 const localFileKey='question-image:'+subjectId+':'+(moduleId??'')+':'+(lectureId??'')
 useEffect(()=>{
  const persistReview=()=>{
   if(!questions.length){
    try{localStorage.removeItem(reviewStateKey)}catch{}
    try{sessionStorage.removeItem(reviewStateKey)}catch{}
    return
   }
   const snapshot:SavedQuestionReview={version:1,questions,language,savedAt:Date.now()}
   const serialized=JSON.stringify(snapshot)
   try{localStorage.setItem(reviewStateKey,serialized)}catch{/* Session fallback below. */}
   try{sessionStorage.setItem(reviewStateKey,serialized)}catch{/* Review remains available in memory. */}
  }
  persistReview()
  const persistWhenHidden=()=>{if(document.visibilityState==='hidden')persistReview()}
  window.addEventListener('pagehide',persistReview)
  window.addEventListener('beforeunload',persistReview)
  document.addEventListener('visibilitychange',persistWhenHidden)
  return()=>{
   persistReview()
   window.removeEventListener('pagehide',persistReview)
   window.removeEventListener('beforeunload',persistReview)
   document.removeEventListener('visibilitychange',persistWhenHidden)
  }
 },[reviewStateKey,questions,language])
 useEffect(()=>{
  let active=true
  fileRef.current=null
  restoringRef.current=false
  setFile(null)
  const applyRestoredFile=async(restored:File)=>{
   if(!active)return
   if(restored.size>MAX_FILE_BYTES||!isSupportedSourceFile(restored)){
    setMessage('The received file is not supported. Choose a PDF, JPG, PNG or WebP file up to 20 MB.')
    return
   }
   fileRef.current=restored
   setFile(restored)
   try{if(fileInputRef.current){const transfer=new DataTransfer();transfer.items.add(restored);fileInputRef.current.files=transfer.files}}catch{/* The File remains usable in component state if the browser blocks input restoration. */}
   setMessage('File restored from this device: '+restored.name+'. Tap Extract questions to continue.')
  }
  const restore=async()=>{
   if(fileRef.current||restoringRef.current)return
   restoringRef.current=true
   setFileRestoring(true)
   try{
    const restored=await restoreLocalFile(localFileKey)
    if(restored)await applyRestoredFile(restored)
   }catch{
    if(active)setMessage('Could not restore the file from this device. Please share or choose the file again.')
   }finally{
    restoringRef.current=false
    if(active)setFileRestoring(false)
   }
  }
  const restoreWhenResumed=()=>{if(document.visibilityState==='visible')void restore()}
  void restore()
  window.addEventListener('pageshow',restoreWhenResumed)
  window.addEventListener('focus',restoreWhenResumed)
  document.addEventListener('visibilitychange',restoreWhenResumed)
  return()=>{
   active=false
   window.removeEventListener('pageshow',restoreWhenResumed)
   window.removeEventListener('focus',restoreWhenResumed)
   document.removeEventListener('visibilitychange',restoreWhenResumed)
  }
 },[localFileKey])
 async function extract(){
  if(!file)return
  setBusy(true);setError('');setMessage('Preparing local OCR…')
  try{
   const result=await extractFromFile(file,setMessage,language)
   const extracted=splitIntoQuestions(result.text,result.confidence)
   if(!extracted.length)throw new Error('No clear question text was detected. Try a sharper image or a text-based PDF.')
   setQuestions(extracted);setMessage('Extracted '+extracted.length+' possible question(s) locally. Review every question and enter correct answers; none are guessed.')
  }catch(e){setError(errorText(e));setMessage('')}finally{setBusy(false)}
 }
 function patch(index:number,patch:Partial<ExtractedQuestion>){setQuestions(rows=>rows.map((q,i)=>i===index?{...q,...patch}:q))}
 async function saveReviewed(){
  const pending=questions.map((q,index)=>({q,index})).filter(({q})=>!q.saved)
  if(!pending.length)return
  setBusy(true);setError('');setSaveProgress('Preparing '+pending.length+' draft questions…');let savedNow=0
  try{
   for(const {q,index} of pending){
    setSaveProgress('Saving question '+(savedNow+1)+' of '+pending.length+'…')
    if(q.prompt.trim().length<2)throw new Error('Every question needs valid question text.')
    if(q.question_type==='single_choice'||q.question_type==='multiple_choice'){
     if(q.options.length<2||q.options.some(o=>!o.text.trim()))throw new Error('Question '+(index+1)+': each choice question needs at least two non-empty options.')
     const correct=q.options.filter(o=>o.is_correct).length
     if(q.question_type==='single_choice'&&correct>1)throw new Error('Question '+(index+1)+': a single-correct MCQ can have at most one selected answer in a draft.')
    }
    if(q.question_type==='numeric'&&q.numeric_answer!==null&&!Number.isFinite(q.numeric_answer))throw new Error('Question '+(index+1)+': enter a valid numeric answer.')
    await saveManagedQuestion({id:null,subjectId,moduleId,lectureId,type:q.question_type,difficulty:'medium',source:'original',sourceLabel:'',sourceYear:null,prompt:q.prompt.trim(),explanation:q.explanation||'',marks:1,negativeMarks:0,status:'draft',options:q.options.map((o,position)=>({text:o.text.trim(),position,isCorrect:o.is_correct})),answerText:q.question_type==='short_text'?q.answer_text||'':'',numericAnswer:q.question_type==='numeric'?q.numeric_answer:null,numericTolerance:0})
    savedNow++;setQuestions(rows=>rows.map((item,i)=>i===index?{...item,saved:true}:item))
   }
   await onSaved();await removeLocalFile(localFileKey).catch(()=>undefined);setQuestions([]);fileRef.current=null;setFile(null);if(fileInputRef.current)fileInputRef.current.value='';setMessage('Successfully saved '+savedNow+' question(s) as drafts. You can complete their answer keys later. Your source file was processed in this browser and was not uploaded.')
  }catch(e){setError(errorText(e));const totalSaved=questions.filter(q=>q.saved).length+savedNow;setMessage(totalSaved?'Saved '+totalSaved+' question(s). Retry will submit only the remaining unsaved questions.':'')}
  finally{setBusy(false);setSaveProgress('')}
 }
 return <section className="admin-panel question-image-import">
  <div className="admin-panel-heading compact"><div><span>Free local OCR</span><h2>Extract questions from image or PDF</h2><p>Text-based PDF extraction and on-device OCR for scanned pages and images.</p></div></div>
  <p className="admin-help-text">Files up to 20 MB. Processing happens in this browser; files are not sent to an AI service or uploaded for extraction. OCR may misread handwriting, symbols and equations. Review all content before saving.</p>
  <div className="form-field question-file-picker"><span>Question source file</span><input ref={fileInputRef} className="question-file-input-native" type="file" accept=".pdf,.jpg,.jpeg,.png,.webp,application/pdf,image/jpeg,image/png,image/webp" disabled={busy||fileRestoring} onChange={e=>{const selected=e.currentTarget.files?.[0]??null;setQuestions([]);setError('');fileRef.current=selected;setFile(selected);if(!selected){setFilePersisting(false);setMessage('No file selected.');void removeLocalFile(localFileKey).catch(()=>undefined);return}if(!isSupportedSourceFile(selected)||selected.size>MAX_FILE_BYTES){setFilePersisting(false);setMessage('');return}setFilePersisting(true);setMessage('File selected: '+selected.name+' · saving a recovery copy on this device…');void storeLocalFile(localFileKey,selected).then(()=>{if(fileRef.current===selected)setMessage('File selected: '+selected.name)}).catch(err=>{if(fileRef.current===selected)setError('The file is selected and can still be processed, but local recovery could not be saved: '+errorText(err))}).finally(()=>{if(fileRef.current===selected)setFilePersisting(false)});}}/><button type="button" className="button button-small question-file-choose" disabled={busy||fileRestoring} onClick={()=>fileInputRef.current?.click()}>Choose PDF / Image</button><p className="admin-help-text">On Android, choose a file from Downloads, Images or your device storage. If the browser returns to this page, the selection is saved locally for recovery.</p></div>
  {file&&<p>{file.name} · {(file.size/1024/1024).toFixed(2)} MB{filePersisting?' · Saving recovery copy…':''}</p>}
  <label className="form-field"><span>OCR language</span><select value={language} disabled={busy} onChange={e=>setLanguage(e.target.value)}><option value="eng">English</option><option value="hin">Hindi</option><option value="eng+hin">English + Hindi</option></select></label>
  <button type="button" className="button button-small" disabled={!file||busy||filePersisting||fileRestoring||file.size>MAX_FILE_BYTES||!isSupportedSourceFile(file)} onClick={()=>void extract()}>{fileRestoring?'Restoring file…':filePersisting?'Saving file…':busy?'Processing…':'Extract questions'}</button>
  {file&&(!isSupportedSourceFile(file)||file.size>MAX_FILE_BYTES)&&<p className="admin-alert admin-alert-error">Choose PDF, JPG, PNG or WebP up to 20 MB.</p>}
  {message&&<p className="admin-alert admin-alert-success">{message}</p>}{error&&<p className="admin-alert admin-alert-error" role="alert">{error}</p>}{saveProgress&&<p className="admin-help-text" role="status">{saveProgress}</p>}
  {questions.length>0&&<div className="question-extraction-review"><div className="admin-form-subheading"><strong>Review extracted questions</strong><span>{questions.length} item(s)</span></div>
   {questions.map((q,index)=><article className="question-extraction-card" key={index}>
    <div className="question-tags"><span>Question {index+1}</span><span>{q.question_type==='single_choice'?'MCQ · single correct':q.question_type==='multiple_choice'?'MCQ · multiple correct':q.question_type.replaceAll('_',' ')}</span>{q.saved&&<span>Imported</span>}<span>OCR confidence {Math.round(q.confidence*100)}%</span></div>
    {q.review_note&&<p className="question-review-warning">{q.review_note}</p>}
    <label className="form-field"><span>Question type</span><select value={q.question_type} onChange={e=>patch(index,{question_type:e.target.value as AssessmentQuestionType})}><option value="single_choice">MCQ — one correct answer</option><option value="multiple_choice">MCQ — multiple correct answers</option><option value="numeric">Numeric</option><option value="short_text">Short text</option></select></label>
    <label className="form-field"><span>Question text (correct OCR and formulas here)</span><textarea rows={4} value={q.prompt} onChange={e=>patch(index,{prompt:e.target.value})}/></label>
    <div className="math-preview"><span className="math-preview-label">Math preview</span><MathContent content={q.prompt}/></div>
    {(q.question_type==='single_choice'||q.question_type==='multiple_choice')&&<div className="question-options-editor">{q.options.map((o,oi)=><div className="question-option-draft" key={oi}><label><input type={q.question_type==='single_choice'?'radio':'checkbox'} name={'extracted-correct-'+index} checked={o.is_correct} onChange={()=>patch(index,{options:q.options.map((option,i)=>({...option,is_correct:q.question_type==='single_choice'?i===oi:(i===oi?!option.is_correct:option.is_correct)}))})}/><span>Correct answer</span></label><input value={o.text} onChange={e=>patch(index,{options:q.options.map((option,i)=>i===oi?{...option,text:e.target.value}:option)})}/></div>)}</div>}
    {q.question_type==='numeric'&&<label className="form-field"><span>Correct numeric answer</span><input type="number" value={q.numeric_answer??''} onChange={e=>patch(index,{numeric_answer:e.target.value===''?null:Number(e.target.value)})}/></label>}
    {q.question_type==='short_text'&&<label className="form-field"><span>Expected answer (required)</span><textarea rows={2} value={q.answer_text??''} onChange={e=>patch(index,{answer_text:e.target.value})}/></label>}
    <label className="form-field"><span>Explanation (optional)</span><textarea rows={2} value={q.explanation??''} onChange={e=>patch(index,{explanation:e.target.value})}/></label>
   </article>)}
   <div className="admin-form-actions"><button type="button" className="button button-small" disabled={busy||!questions.some(q=>!q.saved)} onClick={()=>void saveReviewed()}>{busy?(saveProgress||'Saving…'):'Save '+questions.filter(q=>!q.saved).length+' remaining questions as drafts'}</button><button type="button" className="admin-text-button" disabled={busy} onClick={()=>{setQuestions([]);fileRef.current=null;setFile(null);if(fileInputRef.current)fileInputRef.current.value='';void removeLocalFile(localFileKey).catch(()=>undefined);setMessage('Selected file and extraction draft cleared from this device.')}}>Discard extraction</button></div>
  </div>}
 </section>
}
