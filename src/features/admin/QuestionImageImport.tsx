import { useEffect, useRef, useState } from 'react'
import { createWorker } from 'tesseract.js'
import tesseractWorkerUrl from 'tesseract.js/dist/worker.min.js?url'
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { MathContent } from '../../components/math/MathContent'
import { saveManagedQuestion, type AssessmentQuestionType } from './questionBankService'
import '../../styles/question-image-import.css'

type ExtractedOption={text:string;is_correct:boolean}
type ExtractedQuestion={question_type:AssessmentQuestionType;prompt:string;options:ExtractedOption[];answer_text:string|null;numeric_answer:number|null;explanation:string;confidence:number;review_note:string;saved?:boolean;source_number?:number;source_pages?:number[];extraction_source?:'model'|'local'}
type Props={subjectId:string;moduleId:string|null;lectureId:string|null;onSaved:()=>Promise<void>|void}
const MAX_FILE_BYTES=20*1024*1024
const MAX_MODEL_PDF_PAGES=20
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


type ModelDeviceCheck={
 compatible:boolean
 reasons:string[]
 deviceMemoryGB:number|null
 availableStorageBytes:number|null
 shaderF16:boolean
 webgpu:boolean
 cached:boolean
 storagePersistent:boolean|null
 memoryWarning:boolean
}
type ModelProgress={message:string;percent:number|null}
const MODEL_RECOMMENDED_MEMORY_GB=8
const MODEL_REQUIRED_STORAGE_BYTES=2_500_000_000
const MODEL_DOWNLOAD_BYTES=2_038_286_862

function formatBytes(value:number):string{
 if(value<1024*1024)return Math.round(value/1024)+' KB'
 return (value/(1024*1024*1024)).toFixed(2)+' GB'
}
async function checkLocalModelDevice():Promise<ModelDeviceCheck>{
 const diagnostics=await import('@sotaocr/paddleocr-vl-webgpu/diagnostics')
 let storagePersistent:boolean|null=null
 try{
  if(navigator.storage?.persisted)storagePersistent=await navigator.storage.persisted()
  if(storagePersistent!==true&&navigator.storage?.persist){
   storagePersistent=await navigator.storage.persist()
  }
 }catch{storagePersistent=null}
 const result=await diagnostics.diagnoseBrowser()
 const cacheNames='caches' in globalThis?await caches.keys().catch(()=>[]):[]
 const cached=cacheNames.some(name=>name.startsWith('sotaocr-free-ocr-'))
 let availableStorageBytes=result.storageAvailableBytes
 try{
  const estimate=await navigator.storage?.estimate?.()
  if(typeof estimate?.quota==='number'&&typeof estimate.usage==='number'){
   availableStorageBytes=Math.max(0,estimate.quota-estimate.usage)
  }
 }catch{/* Use the model diagnostics estimate when StorageManager is unavailable. */}
 const hardReasons:string[]=[]
 if(!result.webgpu)hardReasons.push('This browser does not expose WebGPU.')
 if(!result.adapter)hardReasons.push('No compatible WebGPU graphics adapter was found.')
 if(!result.shaderF16)hardReasons.push('The graphics adapter does not support shader-f16, which this model requires.')
 if((result.maxBufferSize!==null&&result.maxBufferSize<diagnostics.MIN_BUFFER_BYTES)||
    (result.maxStorageBufferBindingSize!==null&&result.maxStorageBufferBindingSize<diagnostics.MIN_STORAGE_BUFFER_BYTES)){
  hardReasons.push('The graphics adapter does not provide the minimum GPU buffer sizes required by the model.')
 }
 const requiredStorageBytes=MODEL_DOWNLOAD_BYTES+128*1024*1024
 if(!cached&&availableStorageBytes!==null&&availableStorageBytes<requiredStorageBytes){
  hardReasons.push('Available browser storage is '+formatBytes(availableStorageBytes)+'. This model needs about '+formatBytes(requiredStorageBytes)+' free, including download overhead. Increase this site\'s browser storage or clear space used by this site, then check again.')
 }
 const memoryWarning=result.deviceMemoryGB===null||result.deviceMemoryGB<MODEL_RECOMMENDED_MEMORY_GB||(!cached&&availableStorageBytes===null)||(result.jsHeapLimitBytes!==null&&result.jsHeapLimitBytes<MODEL_REQUIRED_STORAGE_BYTES)
 return{
  compatible:hardReasons.length===0,
  reasons:hardReasons,
  deviceMemoryGB:result.deviceMemoryGB,
  availableStorageBytes,
  shaderF16:result.shaderF16,
  webgpu:result.webgpu&&result.adapter,
  cached,
  storagePersistent,
  memoryWarning,
 }
}

type ModelPdfResult={text:string;pageCount:number}
async function extractPdfWithLocalModel(
 file:File,
 onProgress:(progress:ModelProgress)=>void,
):Promise<ModelPdfResult>{
 const pdfjs=await import('pdfjs-dist')
 pdfjs.GlobalWorkerOptions.workerSrc=pdfWorkerUrl
 const loadingTask=pdfjs.getDocument({data:new Uint8Array(await file.arrayBuffer())})
 const pdf=await loadingTask.promise
 let engine:Awaited<ReturnType<typeof import('@sotaocr/paddleocr-vl-webgpu').createPaddleOcrVlEngine>>|null=null
 const pageTexts:string[]=[]
 try{
  if(pdf.numPages<1||pdf.numPages>MAX_MODEL_PDF_PAGES){
   throw new Error('The local vision model supports up to '+MAX_MODEL_PDF_PAGES+' PDF pages per extraction. This file has '+pdf.numPages+' pages.')
  }
  if(navigator.storage?.persist){
   try{await navigator.storage.persist()}catch{/* Persistent storage is best-effort. */}
  }
  onProgress({message:'Preparing the local vision model…',percent:0})
  const model=await import('@sotaocr/paddleocr-vl-webgpu')
  engine=await model.createPaddleOcrVlEngine()
  for(let pageNumber=1;pageNumber<=pdf.numPages;pageNumber++){
   const page=await pdf.getPage(pageNumber)
   const baseViewport=page.getViewport({scale:1})
   const scale=Math.min(2,1800/baseViewport.width,2400/baseViewport.height)
   const viewport=page.getViewport({scale})
   const canvas=document.createElement('canvas')
   canvas.width=Math.ceil(viewport.width);canvas.height=Math.ceil(viewport.height)
   const context=canvas.getContext('2d',{alpha:false})
   if(!context)throw new Error('Could not render PDF page '+pageNumber+'.')
   context.fillStyle='#fff';context.fillRect(0,0,canvas.width,canvas.height)
   await page.render({canvas,viewport}).promise
   onProgress({message:'Reading PDF page '+pageNumber+' of '+pdf.numPages+' on this device…',percent:Math.round(((pageNumber-1)/pdf.numPages)*100)})
   const result=await engine.recognizeCanvas(canvas,{
    task:'ocr',
    maxGeneratedTokens:1024,
    onProgress:update=>{
     if(update.kind==='download'){
      const loaded=update.modelLoadedBytes??0
      const total=update.modelTotalBytes??MODEL_DOWNLOAD_BYTES
      const percent=total>0?Math.min(99,Math.round(loaded/total*100)):null
      onProgress({
       message:update.fromPersistentCache?'Loading cached model…':'Downloading model '+(update.asset??'weights')+'… '+formatBytes(loaded)+' / '+formatBytes(total),
       percent,
      })
     }else{
      onProgress({message:'Model is reading page '+pageNumber+': '+(update.detail??update.stage??'processing…'),percent:Math.round(((pageNumber-1)/pdf.numPages)*100)})
     }
    },
   })
   const pageText=(result.text??'').replace(/^OCR:\s*/i,'').trim()
   if(pageText)pageTexts.push('[[PAGE:'+pageNumber+']]\n'+pageText)
   canvas.width=0;canvas.height=0
   page.cleanup()
   onProgress({message:'Completed page '+pageNumber+' of '+pdf.numPages+'.',percent:Math.round((pageNumber/pdf.numPages)*100)})
  }
  const text=pageTexts.join('\n\n').trim()
  if(!text)throw new Error('The local model could not read text from this PDF. Try a clearer scan or use basic local extraction.')
  return{text,pageCount:pdf.numPages}
 }finally{
  if(engine)await engine.dispose().catch(()=>undefined)
  await loadingTask.destroy().catch(()=>undefined)
 }
}

function normalizeText(value:string){return value.replace(/\r/g,'').replace(/[\t ]+/g,' ').replace(/\n{3,}/g,'\n\n').trim()}
function hasReadablePdfText(value:string):boolean{
 const text=value.trim()
 if(text.length<45)return false
 const compact=text.replace(/\s/g,'')
 if(!compact)return false
 const suspicious=[...text].filter(character=>{
  const code=character.codePointAt(0)??0
  return code===0xfffd||(code>=0&&code<=8)||code===11||code===12||(code>=14&&code<=31)||(code>=0xe000&&code<=0xf8ff)
 }).length
 if(suspicious/compact.length>0.015)return false
 const words=text.match(/[\p{L}\p{N}]{2,}/gu)??[]
 const useful=(text.match(/[\p{L}\p{N}]/gu)??[]).length
 return words.length>=4||(text.length>=160&&useful/compact.length>=0.42)
}

type PdfTextItem={str?:string;transform?:ArrayLike<number>;width?:number;height?:number;hasEOL?:boolean}
type PdfMarkedContent={type:'beginMarkedContent'|'beginMarkedContentProps'|'endMarkedContent';id?:string}
type PdfContentItem=PdfTextItem|PdfMarkedContent
type PdfStructChild=PdfStructNode|{type:'content'|'object'|'annotation';id:string}
type PdfStructNode={role?:string;mathML?:string;alt?:string;children?:PdfStructChild[]}
type PdfPageWithStructure={
 getStructTree:()=>Promise<PdfStructNode|null>
 getTextContent:(params?:{enableMarkedContent?:boolean})=>Promise<{items:PdfContentItem[]}>
}
type FormulaRef={group:string;latex:string}
type FormulaScope={endIndex:number;hasEOL:boolean}

const GREEK_LATEX:Record<string,string>={
 '𝛼':'\\alpha','𝜶':'\\alpha','α':'\\alpha','𝛽':'\\beta','β':'\\beta','𝛾':'\\gamma','γ':'\\gamma',
 '𝛿':'\\delta','δ':'\\delta','𝜀':'\\epsilon','𝜖':'\\epsilon','ε':'\\epsilon','𝜁':'\\zeta','ζ':'\\zeta',
 '𝜂':'\\eta','η':'\\eta','𝜃':'\\theta','θ':'\\theta','𝜅':'\\kappa','κ':'\\kappa','𝜆':'\\lambda','λ':'\\lambda',
 '𝜇':'\\mu','μ':'\\mu','𝜈':'\\nu','ν':'\\nu','𝜉':'\\xi','ξ':'\\xi','𝜋':'\\pi','π':'\\pi',
 '𝜌':'\\rho','ρ':'\\rho','𝜎':'\\sigma','σ':'\\sigma','𝜏':'\\tau','τ':'\\tau','𝜐':'\\upsilon','υ':'\\upsilon',
 '𝜙':'\\phi','φ':'\\phi','𝜒':'\\chi','χ':'\\chi','𝜓':'\\psi','ψ':'\\psi','𝜔':'\\omega','ω':'\\omega',
 'Φ':'\\Phi','Γ':'\\Gamma','Δ':'\\Delta','Θ':'\\Theta','Λ':'\\Lambda','Ξ':'\\Xi','Π':'\\Pi','Σ':'\\Sigma',
 'Υ':'\\Upsilon','Ψ':'\\Psi','Ω':'\\Omega'
}
const MATH_OPERATOR_LATEX:Record<string,string>={
 '∑':'\\sum','∏':'\\prod','∫':'\\int','√':'\\sqrt','∞':'\\infty','≤':'\\leq','≥':'\\geq','≠':'\\ne',
 '→':'\\to','←':'\\leftarrow','↔':'\\leftrightarrow','∼':'\\sim','≈':'\\approx','≃':'\\simeq',
 '∈':'\\in','∉':'\\notin','⊂':'\\subset','⊆':'\\subseteq','∩':'\\cap','∪':'\\cup','∅':'\\emptyset',
 '∀':'\\forall','∃':'\\exists','⋅':'\\cdot','×':'\\times','÷':'\\div','−':'-','⋯':'\\cdots','…':'\\ldots',
 '¯':'\\bar{}','\u2061':'','\u2001':'\\quad','\u2004':'\\quad','\u00a0':'\\,'
}
function mathIdentifier(value:string):string{
 if(GREEK_LATEX[value])return GREEK_LATEX[value]
 const functions:Record<string,string>={lim:'\\lim',log:'\\log',min:'\\min',max:'\\max',sin:'\\sin',cos:'\\cos',tan:'\\tan',exp:'\\exp'}
 if(functions[value])return functions[value]
 const variants:Record<string,string>={'𝑋':'X','𝑌':'Y','𝑍':'Z','𝑊':'W','𝑉':'V','𝑁':'N','𝑇':'T','𝑀':'M','𝑥':'x','𝑦':'y','𝑖':'i','𝑛':'n','𝑚':'m','𝑒':'e','𝑓':'f','𝐹':'F','𝑡':'t'}
 return Array.from(value).map(char=>variants[char]??GREEK_LATEX[char]??char).join('')
}
function escapeLatexText(value:string):string{
 return value.replace(/([\\{}$&#%_])/g,'\\$1').replace(/\s+/g,' ')
}
function mathMlNodeToLatex(node:Element):string{
 const tag=node.localName.toLowerCase()
 const children=Array.from(node.children)
 const child=(index:number)=>children[index]?mathMlNodeToLatex(children[index]):''
 const all=()=>children.map(mathMlNodeToLatex).join('')
 const raw=node.textContent??''
 switch(tag){
  case 'math':case 'mrow':case 'mstyle':case 'mpadded':case 'mphantom':case 'mtd':
   return all()
  case 'mi':
   return mathIdentifier(raw.trim())
  case 'mn':
   return raw.trim()
  case 'mo':{
   const value=raw.replace(/\\\(/g,'(').replace(/\\\)/g,')').trim()
   return MATH_OPERATOR_LATEX[value]??value
  }
  case 'mtext':
   return '\\text{'+escapeLatexText(raw)+'}'
  case 'mspace':
   return '\\,'
  case 'mfrac':
   return '\\frac{'+child(0)+'}{'+child(1)+'}'
  case 'msub':
   return '{'+child(0)+'}_{'+child(1)+'}'
  case 'msup':
   return '{'+child(0)+'}^{'+child(1)+'}'
  case 'msubsup':
   return '{'+child(0)+'}_{'+child(1)+'}^{'+child(2)+'}'
  case 'msqrt':
   return '\\sqrt{'+all()+'}'
  case 'mroot':
   return '\\sqrt['+child(1)+']{'+child(0)+'}'
  case 'munderover':{
   const base=child(0),under=child(1),over=child(2)
   return base+'_{'+under+'}^{'+over+'}'
  }
  case 'munder':{
   const base=child(0),under=child(1)
   return base==='\\lim'?'\\lim_{'+under+'}':'\\underset{'+under+'}{'+base+'}'
  }
  case 'mover':{
   const base=child(0),over=child(1)
   if(over==='¯'||node.getAttribute('accent')==='true')return '\\overline{'+base+'}'
   if(over==='→')return '\\overrightarrow{'+base+'}'
   if(over==='˜')return '\\widetilde{'+base+'}'
   return '\\overset{'+over+'}{'+base+'}'
  }
  case 'mtable':{
   const rows=children.filter(element=>element.localName.toLowerCase()==='mtr')
   const body=rows.map(row=>Array.from(row.children).map(mathMlNodeToLatex).join(' & ')).join(' \\\\ ')
   return '\\begin{cases}'+body+'\\end{cases}'
  }
  case 'mtr':
   return children.map(mathMlNodeToLatex).join(' & ')
  default:
   return all()||escapeLatexText(raw.trim())
 }
}
function toPlainOptionText(value:string):string{
 return value.replace(/\\\(\s*\\frac\{([^{}]+)\}\{([^{}]+)\}\s*\\\)/g,'$1/$2')
}
function mathMLToLatex(source:string):string|null{
 try{
  const xml=new DOMParser().parseFromString(source,'application/xml')
  if(xml.getElementsByTagName('parsererror').length)return null
  const root=xml.documentElement
  const latex=mathMlNodeToLatex(root).replace(/\s+/g,' ').trim()
  return latex||null
 }catch{return null}
}

function collectContentIds(node:PdfStructNode,ids:string[]){
 for(const child of node.children??[]){
  if('type' in child&&child.type==='content'){if(child.id)ids.push(child.id)}
  else if('children' in child)collectContentIds(child,ids)
 }
}
function collectFormulaMap(root:PdfStructNode|null):Map<string,FormulaRef>{
 const result=new Map<string,FormulaRef>()
 let nextGroup=0
 const walk=(node:PdfStructNode)=>{
  if(node.role==='Formula'&&node.mathML){
   const latex=mathMLToLatex(node.mathML)
   const ids:string[]=[]
   collectContentIds(node,ids)
   if(latex&&ids.length){
    const group='formula-'+(nextGroup++)
    ids.forEach(id=>result.set(id,{group,latex}))
   }
   return
  }
  for(const child of node.children??[])if('children' in child)walk(child)
 }
 if(root)walk(root)
 return result
}
function skipMarkedScope(items:PdfContentItem[],start:number):FormulaScope|null{
 let depth=1,lastTextHasEOL=false
 for(let index=start+1;index<items.length;index++){
  const item=items[index]
  if('type' in item){
   if(item.type==='beginMarkedContent'||item.type==='beginMarkedContentProps')depth++
   else if(item.type==='endMarkedContent'){
    depth--
    if(depth===0)return{endIndex:index,hasEOL:lastTextHasEOL}
   }
  }else lastTextHasEOL=Boolean(item.hasEOL)
 }
 return null
}
function appendTextItem(line:string,item:PdfTextItem,previous:PdfTextItem|null):string{
 const text=(item.str??'').replace(/\u00a0/g,' ').trim()
 if(!text)return line
 if(previous&&line&&!/\s$/.test(line)){
  const previousX=previous.transform?.[4]??0
  const previousRight=previousX+(previous.width??0)
  const currentX=item.transform?.[4]??previousRight
  const gap=currentX-previousRight
  if(gap>Math.max(1.1,(item.height??previous.height??10)*0.12))line+=' '
 }
 return line+text
}
function plainTextFromPdfItems(items:PdfContentItem[]):string{
 const lines:string[]=[]
 let line='',previous:PdfTextItem|null=null
 for(const item of items){
  if('type' in item)continue
  line=appendTextItem(line,item,previous)
  if(item.hasEOL){if(line.trim())lines.push(line.trim());line='';previous=null}
  else previous=item
 }
 if(line.trim())lines.push(line.trim())
 return lines.join('\n').replace(/\n{3,}/g,'\n\n').trim()
}
function taggedTextFromPdfItems(items:PdfContentItem[],formulaMap:Map<string,FormulaRef>):{text:string;formulaCount:number}|null{
 if(!formulaMap.size)return null
 const lines:string[]=[]
 const handledGroups=new Set<string>()
 let line='',previous:PdfTextItem|null=null,formulaCount=0
 const flushLine=()=>{if(line.trim())lines.push(line.trim());line='';previous=null}
 for(let index=0;index<items.length;index++){
  const item=items[index]
  if('type' in item){
   if(item.type==='beginMarkedContentProps'&&item.id){
    const formula=formulaMap.get(item.id)
    if(formula){
     const scope=skipMarkedScope(items,index)
     if(!scope)return null
     if(!handledGroups.has(formula.group)){
      line+=(line&&!/\s$/.test(line)?' ':'')+'\\('+formula.latex+'\\)'
      handledGroups.add(formula.group)
      formulaCount++
     }
     if(scope.hasEOL)flushLine()
     index=scope.endIndex
    }
   }
   continue
  }
  line=appendTextItem(line,item,previous)
  if(item.hasEOL)flushLine()
  else previous=item
 }
 flushLine()
 const text=lines.join('\n').replace(/[ \t]+\n/g,'\n').replace(/\n{3,}/g,'\n\n').trim()
 return formulaCount>0?{text,formulaCount}:null
}
type ParsedQuestionChunk={number:number|null;page:number|null;pages:number[];lines:string[];answerLetter:string|null;numericAnswer:number|null}

function parseQuestionHeader(line:string):{number:number;answerLetter:string|null;numericAnswer:number|null}|null{
 const match=line.match(/^(?:Question|Q)\.?\s*(\d{1,3})(?:\s+Answer\s*[-:]\s*(?:\(?([A-E])\)?|([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*\(\s*NAT\s*\)))?\s*$/i)
 if(!match)return null
 return{
  number:Number(match[1]),
  answerLetter:match[2]?.toUpperCase()??null,
  numericAnswer:match[3]===undefined?null:Number(match[3]),
 }
}

function parseNumberedQuestionLine(line:string):{number:number;text:string}|null{
 const match=line.match(/^(?:(?:Question|Q)\.?\s*(\d{1,3})\s*[).:-]\s*|(\d{1,3})\s*[).:-]\s*)(.+)$/i)
 if(!match)return null
 return{number:Number(match[1]??match[2]),text:match[3].trim()}
}

// PDF.js does not always mark visual lines in older or unusual PDFs. Split
// compactly formatted numbered question sequences before parsing individual
// questions. Require at least two consecutive numbers to avoid splitting on
// incidental numbers and formula decimals.
function splitCompactNumberedQuestions(text:string):string{
 // Accept question numbers at a new visual line, or directly after a sentence
 // boundary. Requiring punctuation before the number avoids false starts such
 // as the "1." in "variance 1. If P(X...)".
 const pattern=/(^|[\r\n]|[.!?][ \t]+|\]\][ \t]*[\r\n]+)((?:Q(?:uestion)?\s*)?(\d{1,3})[.):])(?=\s*[\p{L}(])/gimu
 const candidates=[...text.matchAll(pattern)].map(match=>({
  index:(match.index??0)+(match[1]?.length??0),
  number:Number(match[3]),
 }))
 if(candidates.length<2)return text
 const boundaryIndexes=new Set<number>()
 let runStart=0
 for(let index=1;index<=candidates.length;index++){
  const continues=index<candidates.length&&candidates[index].number===candidates[index-1].number+1
  if(continues)continue
  if(index-runStart>=2){
   for(let runIndex=runStart;runIndex<index;runIndex++)boundaryIndexes.add(candidates[runIndex].index)
  }
  runStart=index
 }
 if(!boundaryIndexes.size)return text
 let result=''
 for(let index=0;index<text.length;index++){
  if(boundaryIndexes.has(index)&&index>0&&!/[\r\n]$/.test(result))result+='\n'
  result+=text[index]
 }
 return result
}

function parseSeparateAnswerKey(lines:Array<{line:string;page:number|null}>):{content:Array<{line:string;page:number|null}>;answers:Map<number,string>}{
 const content:Array<{line:string;page:number|null}>=[]
 const answers=new Map<number,string>()
 let readingKey=false
 for(const entry of lines){
  const line=entry.line.trim()
  const heading=line.match(/^(?:answer\s*key|answers?\s*key|correct\s*answers?)\s*[:：]?\s*(.*)$/i)
  if(heading){
   readingKey=true
   const sameLine=heading[1]?.trim()
   if(!sameLine)continue
   const inlinePairs=[...sameLine.matchAll(/(?:Q(?:uestion)?\s*)?(\d{1,3})(?:\s*[-.:)]\s*|\s+)\(?([A-E])\)?/gi)]
   if(inlinePairs.length){
    for(const pair of inlinePairs)answers.set(Number(pair[1]),pair[2].toUpperCase())
    continue
   }
   // Keep a non-empty heading suffix as content if it is not a key mapping.
   readingKey=false
   content.push({line:sameLine,page:entry.page})
   continue
  }
  if(readingKey){
   const pairs=[...line.matchAll(/(?:Q(?:uestion)?\s*)?(\d{1,3})\s*(?:[-.:)]\s*|\s+)\(?([A-E])\)?/gi)]
   if(pairs.length){
    for(const pair of pairs)answers.set(Number(pair[1]),pair[2].toUpperCase())
    continue
   }
   // A fresh question heading ends the answer-key block; retain it for parsing.
   if(parseQuestionHeader(line)||parseNumberedQuestionLine(line)){
    readingKey=false
    content.push(entry)
    continue
   }
   // Ignore decorative lines and whitespace within the key block. A prose
   // paragraph ends it so explanations are not accidentally discarded.
   if(!line||/^[-_=.\s]+$/.test(line))continue
   readingKey=false
  }
  content.push(entry)
 }
 return{content,answers}
}

function splitInlineOptionRows(lines:string[]):string[]{
 const marker=/(?:\(([A-E])\)|(?<![\p{L}\p{N}])([A-E])[.)])\s*/giu
 return lines.flatMap(line=>{
  const matches=[...line.matchAll(marker)]
  if(matches.length<2)return[line]
  return matches.map((match,index)=>{
   const markerStart=match.index??0
   const contentStart=markerStart+match[0].length
   const next=matches[index+1]
   const contentEnd=next?(next.index??line.length):line.length
   const label=(match[1]??match[2]??'').toUpperCase()
   const value=line.slice(contentStart,contentEnd).trim()
   return value?'('+label+') '+value:''
  }).filter(Boolean)
 })
}

function splitIntoQuestions(raw:string,confidence:number):ExtractedQuestion[]{
 const normalized=normalizeText(raw)
 if(!normalized)return[]
 const structuredText=splitCompactNumberedQuestions(normalized)
 const pageMarker=/^\[\[PAGE:(\d+)\]\]$/
 const sourceLines=structuredText.split('\n').map(line=>line.trim()).filter(Boolean)
 const taggedLines:Array<{line:string;page:number|null}>=[]
 let activePage:number|null=null
 for(const line of sourceLines){
  const page=line.match(pageMarker)
  if(page){activePage=Number(page[1]);continue}
  taggedLines.push({line,page:activePage})
 }
 const {content:questionLines,answers}=parseSeparateAnswerKey(taggedLines)
 const chunks:ParsedQuestionChunk[]=[]
 let current:ParsedQuestionChunk|null=null
 const flush=()=>{
  if(current&&current.lines.some(line=>line.trim()))chunks.push(current)
  current=null
 }
 for(const entry of questionLines){
  const line=entry.line
  const explicit=parseQuestionHeader(line)
  const numbered=parseNumberedQuestionLine(line)
  if(explicit){
   flush()
   current={number:explicit.number,page:entry.page,pages:entry.page===null?[]:[entry.page],lines:[],answerLetter:explicit.answerLetter,numericAnswer:explicit.numericAnswer}
   continue
  }
  if(numbered){
   flush()
   current={number:numbered.number,page:entry.page,pages:entry.page===null?[]:[entry.page],lines:[numbered.text],answerLetter:null,numericAnswer:null}
   continue
  }
  if(!current){
   current={number:null,page:entry.page,pages:entry.page===null?[]:[entry.page],lines:[line],answerLetter:null,numericAnswer:null}
  }else{
   current.lines.push(line)
  }
  if(entry.page!==null){if(current.page===null)current.page=entry.page;if(!current.pages.includes(entry.page))current.pages.push(entry.page)}
 }
 flush()
 if(!chunks.length)return[]

 const result:ExtractedQuestion[]=[]
 const firstNumberedChunk=chunks.findIndex(chunk=>chunk.number!==null)
 for(const [chunkIndex,chunk] of chunks.entries()){
  // Ignore a title/instructions block that appears before the first numbered question.
  if(firstNumberedChunk>0&&chunkIndex<firstNumberedChunk&&chunk.number===null)continue
  const rows=splitInlineOptionRows(chunk.lines)
  const optionPattern=/^\s*(?:\(([A-E])\)|([A-E])[.)])(?:\s+|$)/i
  const optionStarts:number[]=[]
  rows.forEach((line,index)=>{if(optionPattern.test(line))optionStarts.push(index)})
  const detectedOptions:ExtractedOption[]=[]
  const optionLabels:string[]=[]
  let promptLines=rows
  if(optionStarts.length>=2&&optionStarts.length<=5){
   promptLines=rows.slice(0,optionStarts[0])
   optionStarts.forEach((lineIndex,index)=>{
    const next=optionStarts[index+1]??rows.length
    const firstLine=rows[lineIndex].replace(optionPattern,'').trim()
    const continuation=rows.slice(lineIndex+1,next)
    const optionText=[firstLine,...continuation].filter(Boolean).join(' ').replace(/\s+/g,' ').trim()
    const match=rows[lineIndex].match(optionPattern)
    const label=(match?.[1]??match?.[2]??'').toUpperCase()
    if(optionText)detectedOptions.push({text:toPlainOptionText(optionText),is_correct:false})
    // Preserve labels in source order for answer-key mapping below.
    if(optionText)optionLabels.push(label)
   })
  }
  const prompt=promptLines.join('\n').trim()
  const answerLetter=chunk.answerLetter??(chunk.number===null?null:answers.get(chunk.number)??null)
  // When labels are present, apply only an explicit printed answer key.
  if(answerLetter&&detectedOptions.length){
   const correctIndex=optionLabels.indexOf(answerLetter)
   if(correctIndex>=0)detectedOptions[correctIndex]={...detectedOptions[correctIndex],is_correct:true}
  }
  const promptForType=prompt||rows.join('\n')
  const multipleCorrect=/\b(?:select|choose)\s+all\s+that\s+apply\b|\bmultiple\s+correct\s+answers?\b|\bmore\s+than\s+one\s+(?:option|answer)\s+(?:may|can)\s+be\s+correct\b/i.test(promptForType)
  const questionType:AssessmentQuestionType=chunk.numericAnswer!==null?'numeric':detectedOptions.length>=2?(multipleCorrect?'multiple_choice':'single_choice'):'short_text'
  const answerNote=answerLetter
   ?optionLabels.includes(answerLetter)?'Answer key read from the PDF. Verify it against the printed key before publishing.':'Answer key lists '+answerLetter+', but that option label was not detected. Verify the answer manually.'
   :chunk.numericAnswer!==null?'Numerical answer read from the PDF heading. Verify before publishing.'
   :'No explicit answer key was found. Correct answers have not been guessed.'
  const pageNumbers=[...new Set(chunk.pages.length?chunk.pages:[chunk.page].filter((page):page is number=>page!==null))]
  result.push({
   question_type:questionType,
   prompt:prompt||rows.join('\n').trim(),
   options:detectedOptions,
   answer_text:null,
   numeric_answer:chunk.numericAnswer,
   explanation:'',
   confidence:Math.max(0,Math.min(1,confidence)),
   review_note:(detectedOptions.length>=2?'MCQ detected from labelled options. ':'')+answerNote,
   saved:false,
   source_number:chunk.number??undefined,
   source_pages:pageNumbers,
   extraction_source:'local',
  })
 }
 return result.filter(question=>question.prompt.length>=3).slice(0,100)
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
  if(!workerState.current){
   const corePath=new URL(import.meta.env.BASE_URL+'ocr-core/',window.location.origin).href
   workerState.current=await createWorker(language==='eng+hin'?['eng','hin']:language,1,{
    workerPath:tesseractWorkerUrl,
    workerBlobURL:false,
    corePath,
    langPath:'https://tessdata.projectnaptha.com/4.0.0',
    cacheMethod:'write',
    logger:event=>{
     if(event.status==='recognizing text')onProgress('Recognizing text… '+Math.round((event.progress??0)*100)+'%')
     else if(event.status==='loading language traineddata')onProgress('Downloading OCR language data…')
     else if(event.status==='loading tesseract core')onProgress('Loading local OCR engine…')
    },
   })
  }
  return workerState.current
 }
 try{
  if(!isPdfSource(file)){
   onProgress('Preparing image…')
   const canvas=await canvasForImage(file)
   try{
    const result=await(await getOcrWorker()).recognize(canvas)
    return{text:result.data.text,confidence:(result.data.confidence??45)/100}
   }finally{canvas.width=0;canvas.height=0}
  }

  onProgress('Opening PDF…')
  const pdfjs=await import('pdfjs-dist')
  pdfjs.GlobalWorkerOptions.workerSrc=pdfWorkerUrl
  const loadingTask=pdfjs.getDocument({data:new Uint8Array(await file.arrayBuffer())})
  const pdfDoc=await loadingTask.promise
  try{
   if(pdfDoc.numPages>MAX_PDF_PAGES){
    throw new Error('This PDF has '+pdfDoc.numPages+' pages. Please split it into files of '+MAX_PDF_PAGES+' pages or fewer.')
   }
   const pageTexts:string[]=[]
   let totalConfidence=0
   for(let pageNumber=1;pageNumber<=pdfDoc.numPages;pageNumber++){
    onProgress('Reading PDF page '+pageNumber+' of '+pdfDoc.numPages+'…')
    const page=await pdfDoc.getPage(pageNumber)
    try{
     const structuredPage=page as unknown as PdfPageWithStructure
     const [structTree,textContent]=await Promise.all([
      structuredPage.getStructTree().catch(()=>null),
      structuredPage.getTextContent({enableMarkedContent:true}),
     ])
     const items=textContent.items
     const formulaMap=collectFormulaMap(structTree)
     const taggedText=taggedTextFromPdfItems(items,formulaMap)
     const directText=(taggedText?.text??plainTextFromPdfItems(items)).trim()
     if(hasReadablePdfText(directText)){
      pageTexts.push('[[PAGE:'+pageNumber+']]\n'+directText)
      totalConfidence+=taggedText?1:0.95
      continue
     }
     onProgress('Scanning page '+pageNumber+' with OCR…')
     const baseViewport=page.getViewport({scale:1})
     const renderScale=Math.min(2.1,2400/baseViewport.width,3000/baseViewport.height)
     const viewport=page.getViewport({scale:renderScale})
     const canvas=document.createElement('canvas')
     canvas.width=Math.ceil(viewport.width)
     canvas.height=Math.ceil(viewport.height)
     const context=canvas.getContext('2d')
     if(!context)throw new Error('Could not render PDF page '+pageNumber+'.')
     await page.render({canvas,viewport}).promise
     try{
      const result=await(await getOcrWorker()).recognize(canvas)
      pageTexts.push('[[PAGE:'+pageNumber+']]\n'+result.data.text)
      totalConfidence+=(result.data.confidence??40)/100
     }finally{canvas.width=0;canvas.height=0}
    }finally{page.cleanup()}
   }
   return{
    text:pageTexts.join('\n\n'),
    confidence:totalConfidence/Math.max(1,pdfDoc.numPages),
   }
  }finally{await loadingTask.destroy().catch(()=>undefined)}
 }finally{
  if(workerState.current)await workerState.current.terminate()
 }
}

export function QuestionImageImport({subjectId,moduleId,lectureId,onSaved}:Props){
 const reviewStateKey='statistics-lover:question-review:v1:'+subjectId+':'+(moduleId??'')+':'+(lectureId??'')
 const [initialReview]=useState(()=>readQuestionReview(reviewStateKey))
 const [file,setFile]=useState<File|null>(null),[questions,setQuestions]=useState<ExtractedQuestion[]>(()=>initialReview?.questions??[])
 const [busy,setBusy]=useState(false),[saveProgress,setSaveProgress]=useState(''),[filePersisting,setFilePersisting]=useState(false),[fileRestoring,setFileRestoring]=useState(true),[message,setMessage]=useState(()=>initialReview?.questions.length?'Restored '+initialReview.questions.length+' reviewed question(s) from this device.':'')
 const [error,setError]=useState(''),[language,setLanguage]=useState(()=>initialReview?.language??'eng')
 const [deviceCheck,setDeviceCheck]=useState<ModelDeviceCheck|null>(null),[checkingDevice,setCheckingDevice]=useState(false)
 const [allowLimitedDevice,setAllowLimitedDevice]=useState(false),[modelProgress,setModelProgress]=useState<ModelProgress|null>(null)
 const fileInputRef=useRef<HTMLInputElement|null>(null)
 const fileRef=useRef<File|null>(null)
 const restoringRef=useRef(false)
 const localFileKey='question-image:'+subjectId+':'+(moduleId??'')+':'+(lectureId??'')
 useEffect(()=>{
  const persistReview=()=>{
   if(!questions.length){
    try{localStorage.removeItem(reviewStateKey)}catch{/* Local review cache is optional. */}
    try{sessionStorage.removeItem(reviewStateKey)}catch{/* Session fallback is optional. */}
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
 async function checkDevice(){
  setCheckingDevice(true);setError('');setMessage('Checking WebGPU, graphics features, memory and local storage…')
  try{
   const result=await checkLocalModelDevice()
   setDeviceCheck(result)
   setAllowLimitedDevice(false)
   setModelProgress(null)
   setMessage(result.compatible?'Device check complete. '+(result.cached?'A model cache from a previous download was found.':'The local model is ready to download when you start extraction.'):'This device cannot currently run the local vision model.')
  }catch(e){
   setDeviceCheck(null)
   setError('Could not check this browser: '+errorText(e))
  }finally{setCheckingDevice(false)}
 }
 async function extractFromBasicPdf(){
  if(!file||!isPdfSource(file))return
  setBusy(true);setError('');setMessage('Using basic local PDF text extraction…')
  try{
   const result=await extractFromFile(file,setMessage,language)
   const extracted=splitIntoQuestions(result.text,result.confidence).map(question=>({...question,extraction_source:'local' as const}))
   if(!extracted.length)throw new Error('Basic extraction did not find clear question boundaries in this PDF.')
   setQuestions(extracted)
   setMessage('Basic local extraction found '+extracted.length+' possible question(s). This fallback is less accurate for mathematical layouts.')
  }catch(e){setError(errorText(e));setMessage('')}finally{setBusy(false)}
 }
 async function extract(){
  if(!file)return
  setBusy(true);setError('');setModelProgress(null)
  try{
   if(isPdfSource(file)){
    if(!deviceCheck){
     setBusy(false)
     await checkDevice()
     return
    }
    if(!deviceCheck.compatible)throw new Error('This device does not meet the local vision model requirements. Use basic local extraction or try another device.')
    if(deviceCheck.memoryWarning&&!allowLimitedDevice)throw new Error('This device has less than the recommended 8 GB RAM, or the browser cannot report its memory. Confirm “Try anyway” after reviewing the warning.')
    setMessage('Starting on-device PaddleOCR-VL. Your PDF stays in this browser.')
    const result=await extractPdfWithLocalModel(file,setModelProgress)
    const extracted=splitIntoQuestions(result.text,0.82).map(question=>({
     ...question,
     extraction_source:'model' as const,
     review_note:(question.review_note?question.review_note+' ':'')+'Read by the local PaddleOCR-VL model. Verify mathematical notation and answer keys against the source PDF.',
    }))
    if(!extracted.length)throw new Error('The local model read the pages but no question boundaries were detected. Try basic local extraction or inspect the page text manually.')
    setQuestions(extracted)
    setMessage('Locally extracted '+extracted.length+' possible question(s) from '+result.pageCount+' PDF page(s). No PDF was sent to a server. Review all questions, formulas, options and answer keys before saving.')
   }else{
    setMessage('Preparing local OCR…')
    const result=await extractFromFile(file,setMessage,language)
    const extracted=splitIntoQuestions(result.text,result.confidence).map(question=>({...question,extraction_source:'local' as const}))
    if(!extracted.length)throw new Error('No clear question text was detected. Try a sharper image.')
    setQuestions(extracted)
    setMessage('Extracted '+extracted.length+' possible question(s) locally. Review every question and enter correct answers; none are guessed.')
   }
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
   await onSaved();await removeLocalFile(localFileKey).catch(()=>undefined);setQuestions([]);fileRef.current=null;setFile(null);if(fileInputRef.current)fileInputRef.current.value='';setMessage('Successfully saved '+savedNow+' question(s) as drafts. You can complete their answer keys later. '+(questions.some(question=>question.extraction_source==='model')?'The PDF was processed locally with PaddleOCR-VL; no PDF was uploaded.':'The file was processed locally in this browser.'))
  }catch(e){setError(errorText(e));const totalSaved=questions.filter(q=>q.saved).length+savedNow;setMessage(totalSaved?'Saved '+totalSaved+' question(s). Retry will submit only the remaining unsaved questions.':'')}
  finally{setBusy(false);setSaveProgress('')}
 }
 return <section className="admin-panel question-image-import">
  <div className="admin-panel-heading compact"><div><span>Private on-device processing</span><h2>Extract questions from image or PDF</h2><p>PDF vision model runs on this device. No paid API or server-side PDF processing.</p></div></div>
  <p className="admin-help-text">PDFs are processed locally with the open-source PaddleOCR-VL browser model. The model downloads once (about 2.04 GB) and is cached on this device for later use. Your PDF stays in this browser. Uploaded images continue to use local Tesseract OCR. Review every formula, option and answer key before saving.</p>
  <div className="form-field question-file-picker"><span>Question source file</span><input ref={fileInputRef} className="question-file-input-native" type="file" accept=".pdf,.jpg,.jpeg,.png,.webp,application/pdf,image/jpeg,image/png,image/webp" disabled={busy||fileRestoring} onChange={e=>{const selected=e.currentTarget.files?.[0]??null;setQuestions([]);setError('');setDeviceCheck(null);setAllowLimitedDevice(false);setModelProgress(null);fileRef.current=selected;setFile(selected);if(!selected){setFilePersisting(false);setMessage('No file selected.');void removeLocalFile(localFileKey).catch(()=>undefined);return}if(!isSupportedSourceFile(selected)||selected.size>MAX_FILE_BYTES){setFilePersisting(false);setMessage('');return}setFilePersisting(true);setMessage('File selected: '+selected.name+' · saving a recovery copy on this device…');void storeLocalFile(localFileKey,selected).then(()=>{if(fileRef.current===selected)setMessage('File selected: '+selected.name)}).catch(err=>{if(fileRef.current===selected)setError('The file is selected and can still be processed, but local recovery could not be saved: '+errorText(err))}).finally(()=>{if(fileRef.current===selected)setFilePersisting(false)});}}/><button type="button" className="button button-small question-file-choose" disabled={busy||fileRestoring} onClick={()=>fileInputRef.current?.click()}>Choose PDF / Image</button><p className="admin-help-text">On Android, choose a file from Downloads, Images or your device storage. If the browser returns to this page, the selection is saved locally for recovery.</p></div>
  {file&&<p>{file.name} · {(file.size/1024/1024).toFixed(2)} MB{filePersisting?' · Saving recovery copy…':''}</p>}
  {file&&isPdfSource(file)&&<div className="local-model-check">
   {!deviceCheck&&<button type="button" className="button button-small" disabled={checkingDevice||busy} onClick={()=>void checkDevice()}>{checkingDevice?'Checking this device…':'Check device compatibility'}</button>}
   {deviceCheck&&<div className="local-model-status">
    <strong>{deviceCheck.compatible?(deviceCheck.memoryWarning?'Compatible with caution':'Compatible with local AI'):'Not compatible with this model'}</strong>
    <span>WebGPU: {deviceCheck.webgpu?'available':'not available'} · shader-f16: {deviceCheck.shaderF16?'available':'not available'}</span>
    <span>Device memory: {deviceCheck.deviceMemoryGB===null?'not reported':deviceCheck.deviceMemoryGB+' GB'} · 8 GB recommended</span>
    <span>Available browser storage: {deviceCheck.availableStorageBytes===null?'not reported':formatBytes(deviceCheck.availableStorageBytes)} · 2.5 GB required</span>
    <span>Model size: about 2.04 GB · {deviceCheck.cached?'a previous model cache was found':'first use requires a one-time download'}</span>
    {deviceCheck.storagePersistent===false&&<span className="question-review-warning">The browser has not granted persistent storage. It may clear cached model files when storage is low.</span>}
    {deviceCheck.reasons.map(reason=><span className="question-review-warning" key={reason}>{reason}</span>)}
    {deviceCheck.compatible&&deviceCheck.memoryWarning&&<label className="question-ai-consent"><input type="checkbox" checked={allowLimitedDevice} disabled={busy} onChange={e=>setAllowLimitedDevice(e.target.checked)}/><span><strong>Try on this device anyway</strong><small>Device memory or available storage is below the recommendation, or the browser cannot report it. The model may fail to load.</small></span></label>}
    <div className="local-model-actions">
     <button type="button" className="button button-small" disabled={!deviceCheck.compatible||busy||(deviceCheck.memoryWarning&&!allowLimitedDevice)||filePersisting||fileRestoring} onClick={()=>void extract()}>{busy?(modelProgress?.message??'Running local model…'):deviceCheck.cached?'Run cached local model':'Download model & extract'}</button>
     <button type="button" className="admin-text-button" disabled={checkingDevice||busy} onClick={()=>{setDeviceCheck(null);setAllowLimitedDevice(false);setModelProgress(null)}}>Check again</button>
    </div>
    {!deviceCheck.compatible&&<button type="button" className="button button-small" disabled={busy||filePersisting||fileRestoring} onClick={()=>void extractFromBasicPdf()}>Use basic local extraction instead</button>}
   </div>}
   {modelProgress&&<div className="local-model-progress"><span>{modelProgress.message}</span>{modelProgress.percent!==null&&<progress max="100" value={modelProgress.percent}/>}</div>}
  </div>}
  {file&&!isPdfSource(file)&&<label className="form-field"><span>OCR language</span><select value={language} disabled={busy} onChange={e=>setLanguage(e.target.value)}><option value="eng">English</option><option value="hin">Hindi</option><option value="eng+hin">English + Hindi</option></select></label>}
  {file&&!isPdfSource(file)&&<button type="button" className="button button-small" disabled={busy||filePersisting||fileRestoring||file.size>MAX_FILE_BYTES||!isSupportedSourceFile(file)} onClick={()=>void extract()}>{fileRestoring?'Restoring file…':filePersisting?'Saving file…':busy?'Processing…':'Extract image locally'}</button>}
  {file&&(!isSupportedSourceFile(file)||file.size>MAX_FILE_BYTES)&&<p className="admin-alert admin-alert-error">Choose PDF, JPG, PNG or WebP up to 20 MB.</p>}
  {message&&<p className="admin-alert admin-alert-success">{message}</p>}{error&&<p className="admin-alert admin-alert-error" role="alert">{error}</p>}{saveProgress&&<p className="admin-help-text" role="status">{saveProgress}</p>}
  {questions.length>0&&<div className="question-extraction-review"><div className="admin-form-subheading"><strong>Review extracted questions</strong><span>{questions.length} item(s)</span></div>
   {questions.map((q,index)=><article className="question-extraction-card" key={index}>
    <div className="question-tags"><span>Question {q.source_number??index+1}</span><span>{q.question_type==='single_choice'?'MCQ · single correct':q.question_type==='multiple_choice'?'MCQ · multiple correct':q.question_type.replaceAll('_',' ')}</span>{q.source_pages?.length===1&&<span>PDF page {q.source_pages[0]}</span>}{q.source_pages&&q.source_pages.length>1&&<span>PDF pages {q.source_pages.join(', ')}</span>}{q.saved&&<span>Imported</span>}<span>{q.extraction_source==='model'?'Local AI confidence':'OCR confidence'} {Math.round(q.confidence*100)}%</span></div>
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
