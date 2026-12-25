import { useEffect, useRef, useState } from 'react'
import { createWorker } from 'tesseract.js'
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { MathContent } from '../../components/math/MathContent'
import { saveManagedQuestion, type AssessmentQuestionType } from './questionBankService'
import { requireSupabase } from '../../services/supabase/client'
import '../../styles/question-image-import.css'

type ExtractedOption={text:string;is_correct:boolean}
type ExtractedQuestion={question_type:AssessmentQuestionType;prompt:string;options:ExtractedOption[];answer_text:string|null;numeric_answer:number|null;explanation:string;confidence:number;review_note:string;saved?:boolean;source_number?:number;source_pages?:number[];extraction_source?:'model'|'local'|'shared'}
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
type SharedWorkerStatus={online:boolean;workerName:string|null;lastSeen:string|null}
type SharedExtractionResult={text:string;pageCount:number}
const SHARED_WORKER_ONLINE_WINDOW_MS=90_000
const SHARED_JOB_TIMEOUT_MS=15*60_000
const wait=(milliseconds:number)=>new Promise(resolve=>window.setTimeout(resolve,milliseconds))

async function checkSharedWorkerStatus():Promise<SharedWorkerStatus>{
 const cutoff=new Date(Date.now()-SHARED_WORKER_ONLINE_WINDOW_MS).toISOString()
 const {data,error}=await requireSupabase()
  .from('question_extraction_workers')
  .select('worker_id,worker_name,last_seen,status')
  .gte('last_seen',cutoff)
  .limit(1)
 if(error)throw error
 const worker=data?.[0]
 return worker
  ?{online:true,workerName:worker.worker_name,lastSeen:worker.last_seen}
  :{online:false,workerName:null,lastSeen:null}
}

async function extractPdfOnSharedComputer(
 file:File,
 scope:{subjectId:string;moduleId:string|null;lectureId:string|null},
 onProgress:(message:string)=>void,
):Promise<SharedExtractionResult>{
 const client=requireSupabase()
 const {data:userResult,error:userError}=await client.auth.getUser()
 if(userError||!userResult.user)throw new Error('Sign in again before using the shared extraction computer.')
 const status=await checkSharedWorkerStatus()
 if(!status.online)throw new Error('The shared extraction computer is offline. Start the Statistics Lover worker on its host computer and try again.')

 const jobId=crypto.randomUUID()
 const safeName=file.name.replace(/[^a-zA-Z0-9._-]/g,'_').slice(-100)||'question-paper.pdf'
 const filePath=userResult.user.id+'/'+scope.subjectId+'/'+jobId+'/'+safeName
 let uploaded=false
 try{
  onProgress('Uploading PDF to the private shared-computer queue…')
  const {error:uploadError}=await client.storage.from('question-imports').upload(filePath,file,{
   contentType:'application/pdf',
   cacheControl:'0',
   upsert:false,
  })
  if(uploadError)throw uploadError
  uploaded=true

  const {error:jobError}=await client.from('question_extraction_jobs').insert({
   id:jobId,
   requested_by:userResult.user.id,
   subject_id:scope.subjectId,
   module_id:scope.moduleId,
   lecture_id:scope.lectureId,
   file_path:filePath,
   status:'queued',
  })
  if(jobError)throw jobError

  const startedAt=Date.now()
  let lastStatus=''
  while(Date.now()-startedAt<SHARED_JOB_TIMEOUT_MS){
   await wait(3000)
   const {data,error}=await client.from('question_extraction_jobs')
    .select('status,result_text,page_count,error_message')
    .eq('id',jobId)
    .single()
   if(error)throw error
   if(data.status!==lastStatus){
    lastStatus=data.status
    onProgress(data.status==='queued'
     ?'PDF queued. Waiting for the shared computer…'
     :data.status==='processing'
      ?'Shared computer is extracting the PDF…'
      :data.status==='completed'
       ?'Extraction finished. Preparing review cards…'
       :'Shared extraction failed.')
   }
   if(data.status==='failed')throw new Error(data.error_message||'The shared extraction worker could not process this PDF.')
   if(data.status==='completed'){
    if(typeof data.result_text!=='string'||!data.result_text.trim())throw new Error('The shared computer returned an empty extraction result.')
    return{text:data.result_text,pageCount:Number(data.page_count)||0}
   }
  }
  throw new Error('The shared extraction job is taking longer than 15 minutes. It may still be queued; check the worker and retry from the extraction history.')
 }finally{
  // The worker deletes its input after processing. If submission failed before
  // a job was created, clean up the orphaned upload from the browser.
  if(uploaded){
   const {data}=await client.from('question_extraction_jobs').select('status').eq('id',jobId).maybeSingle()
   if(!data)await client.storage.from('question-imports').remove([filePath]).catch(()=>undefined)
  }
 }
}

const MODEL_RECOMMENDED_MEMORY_GB=8
const MODEL_DOWNLOAD_BYTES=2_038_286_862

function formatBytes(value:number):string{
 if(value<1024*1024)return Math.round(value/1024)+' KB'
 return (value/(1024*1024*1024)).toFixed(2)+' GB'
}
async function checkLocalModelDevice():Promise<ModelDeviceCheck>{
 const diagnostics=await import('@sotaocr/paddleocr-vl-webgpu/diagnostics')
 const result=await diagnostics.diagnoseBrowser()
 const hardReasons:string[]=[]
 const cacheNames='caches' in globalThis?await caches.keys().catch(()=>[]):[]
 const cached=cacheNames.some(name=>name.startsWith('sotaocr-free-ocr-'))
 if(!result.webgpu)hardReasons.push('This browser does not expose WebGPU.')
 if(!result.adapter)hardReasons.push('No compatible WebGPU graphics adapter was found.')
 if(!result.shaderF16)hardReasons.push('The graphics adapter does not support shader-f16, which this model requires.')
 if((result.maxBufferSize!==null&&result.maxBufferSize<diagnostics.MIN_BUFFER_BYTES)||
    (result.maxStorageBufferBindingSize!==null&&result.maxStorageBufferBindingSize<diagnostics.MIN_STORAGE_BUFFER_BYTES)){
  hardReasons.push('The graphics adapter does not provide the minimum GPU buffer sizes required by the model.')
 }
 if(!cached&&result.storageAvailableBytes!==null&&result.storageAvailableBytes<diagnostics.MIN_STORAGE_BYTES){
  hardReasons.push('This device has less than 2.5 GB of available browser storage. Free at least 2.5 GB and check again.')
 }
 const memoryWarning=result.deviceMemoryGB===null||result.deviceMemoryGB<MODEL_RECOMMENDED_MEMORY_GB||result.storageAvailableBytes===null
 let storagePersistent:boolean|null=null
 try{storagePersistent=await navigator.storage?.persisted?.()??null}catch{storagePersistent=null}
 return{
  compatible:hardReasons.length===0,
  reasons:hardReasons,
  deviceMemoryGB:result.deviceMemoryGB,
  availableStorageBytes:result.storageAvailableBytes,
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
function splitIntoQuestions(raw:string,confidence:number):ExtractedQuestion[]{
 const text=normalizeText(raw)
 if(!text)return[]
 const lines=text.split('\n').map(line=>line.trim()).filter(Boolean)
 const pageMarker=/^\[\[PAGE:(\d+)\]\]$/
 const headers=lines.map((line,index)=>({line,index,match:line.match(/^Question\s*(\d{1,3})\s*Answer\s*[-:]\s*(?:([A-D])|([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*\(\s*NAT\s*\))\s*$/i)})).filter(item=>item.match)
 if(!headers.length)return splitLegacyQuestionText(text,confidence)
 return headers.map((header,questionIndex)=>{
  const start=header.index+1
  const end=headers[questionIndex+1]?.index??lines.length
  const previousPageTags=lines.slice(0,header.index).map(line=>line.match(pageMarker)?.[1]).filter(Boolean)
  const bodyRaw=lines.slice(start,end)
  const bodyPageTags=bodyRaw.map(line=>line.match(pageMarker)?.[1]).filter(Boolean)
  const sourcePages=[...new Set([...previousPageTags.slice(-1),...bodyPageTags].map(Number).filter(Number.isFinite))]
  const bodyLines=bodyRaw.filter(line=>!pageMarker.test(line)&&!/^Test Series[- ]?\d+$/i.test(line)&&!/^Page\s+\d+$/i.test(line))
  const answerLetter=(header.match?.[2]??'').toUpperCase()
  const natValue=header.match?.[3]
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
    const label=(optionPattern.exec(bodyLines[lineIndex])?.[1]??optionPattern.exec(bodyLines[lineIndex])?.[2]??'').toUpperCase()
    if(optionText)options.push({text:toPlainOptionText(optionText),is_correct:label===answerLetter})
   })
  }
  const prompt=promptLines.join('\n').trim()
  const numericAnswer=natValue?Number(natValue):null
  const questionType:AssessmentQuestionType=natValue?'numeric':options.length>=2?'single_choice':'short_text'
  const answerNote=answerLetter?'Answer key read from PDF heading: '+answerLetter+'. Verify before publishing.':natValue?'NAT answer read from PDF heading: '+natValue+'. Verify before publishing.':'No answer key found in heading.'
  return{
   question_type:questionType,
   prompt:prompt||bodyLines.join('\n').trim(),
   options,
   answer_text:null,
   numeric_answer:numericAnswer,
   explanation:'',
   confidence:Math.max(0,Math.min(1,confidence)),
   review_note:(options.length>=2?'MCQ detected. ':'')+answerNote,
   saved:false,
   source_number:Number(header.match?.[1]),
   source_pages:sourcePages.slice(0,1),
   extraction_source:'model' as const,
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
   const page=await pdfDoc.getPage(pageNumber)
   const structuredPage=page as unknown as PdfPageWithStructure
   const [structTree,textContent]=await Promise.all([
    structuredPage.getStructTree().catch(()=>null),
    structuredPage.getTextContent({enableMarkedContent:true})
   ])
   const items=textContent.items
   const formulaMap=collectFormulaMap(structTree)
   const taggedText=taggedTextFromPdfItems(items,formulaMap)
   const directText=(taggedText?.text??plainTextFromPdfItems(items)).trim()
   if(directText.length>=45){pageTexts.push(directText);totalConfidence+=taggedText?1:0.95;continue}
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
 const [error,setError]=useState(''),[language,setLanguage]=useState(()=>initialReview?.language??'eng'),[deviceCheck,setDeviceCheck]=useState<ModelDeviceCheck|null>(null),[checkingDevice,setCheckingDevice]=useState(false),[allowLimitedDevice,setAllowLimitedDevice]=useState(false),[modelProgress,setModelProgress]=useState<ModelProgress|null>(null)
 const [extractionMode,setExtractionMode]=useState<'local'|'shared'>('local'),[sharedWorkerStatus,setSharedWorkerStatus]=useState<SharedWorkerStatus|null>(null),[checkingSharedWorker,setCheckingSharedWorker]=useState(false)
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
 async function checkSharedComputer(){
  setCheckingSharedWorker(true);setError('')
  try{
   const status=await checkSharedWorkerStatus()
   setSharedWorkerStatus(status)
   setMessage(status.online
    ?'Shared computer is online: '+(status.workerName??'Extraction worker')+'.'
    :'Shared computer is offline. Start its worker program to enable remote extraction.')
  }catch(e){
   setSharedWorkerStatus({online:false,workerName:null,lastSeen:null})
   setError('Could not check the shared computer: '+errorText(e))
  }finally{setCheckingSharedWorker(false)}
 }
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
   if(extractionMode==='shared'){
    if(!isPdfSource(file))throw new Error('Shared computer extraction currently accepts PDF files only. Select Local device for images.')
    const result=await extractPdfOnSharedComputer(file,{subjectId,moduleId,lectureId},setMessage)
    const extracted=splitIntoQuestions(result.text,0.82).map(question=>({
     ...question,
     extraction_source:'shared' as const,
     review_note:(question.review_note?question.review_note+' ':'')+'Processed by the shared Statistics Lover computer. Verify every formula, option and answer key before saving.',
    }))
    if(!extracted.length)throw new Error('The shared computer read the PDF but the question parser found no question boundaries. Review the page text and try a different paper format.')
    setQuestions(extracted)
    setMessage('Shared computer extracted '+extracted.length+' possible question(s) from '+result.pageCount+' page(s). The worker deleted the uploaded PDF after processing. Review before saving.')
    return
   }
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
   await onSaved();await removeLocalFile(localFileKey).catch(()=>undefined);setQuestions([]);fileRef.current=null;setFile(null);if(fileInputRef.current)fileInputRef.current.value='';setMessage('Successfully saved '+savedNow+' question(s) as drafts. You can complete their answer keys later. '+(questions.some(question=>question.extraction_source==='shared')?'The PDF was processed by your shared computer.':questions.some(question=>question.extraction_source==='model')?'The PDF was processed locally on this device; no extraction API was used.':'The file was processed locally in this browser.'))
  }catch(e){setError(errorText(e));const totalSaved=questions.filter(q=>q.saved).length+savedNow;setMessage(totalSaved?'Saved '+totalSaved+' question(s). Retry will submit only the remaining unsaved questions.':'')}
  finally{setBusy(false);setSaveProgress('')}
 }
 return <section className="admin-panel question-image-import">
  <div className="admin-panel-heading compact"><div><span>Two extraction methods</span><h2>Extract questions from image or PDF</h2><p>Choose local processing or your shared extraction computer.</p></div></div>
  <p className="admin-help-text">Local device mode keeps the PDF in this browser. Shared computer mode uploads the PDF to a private queue and sends it to your own connected worker; the worker deletes the uploaded file after processing. No paid AI API is used.</p>
  <div className="extraction-mode-picker" role="group" aria-label="Extraction method">
   <button type="button" className={'extraction-mode-card'+(extractionMode==='local'?' active':'')} aria-pressed={extractionMode==='local'} disabled={busy} onClick={()=>{setExtractionMode('local');setSharedWorkerStatus(null);setError('');setMessage('Local mode selected. The PDF will stay on this device.')}}>
    <strong><span aria-hidden="true">⌂</span> Local device</strong>
    <small>Use this device's browser, CPU and compatible GPU. No PDF upload.</small>
    <span className="extraction-mode-default">Default</span>
   </button>
   <button type="button" className={'extraction-mode-card'+(extractionMode==='shared'?' active':'')} aria-pressed={extractionMode==='shared'} disabled={busy} onClick={()=>{setExtractionMode('shared');setDeviceCheck(null);setAllowLimitedDevice(false);setError('');setMessage('Shared computer mode selected. Check whether your worker is online.')}}>
    <strong><span aria-hidden="true">▣</span> Shared computer</strong>
    <small>Send a PDF to your private CPU worker through Supabase.</small>
    <span className="extraction-mode-default">Uses your computer</span>
   </button>
  </div>
  <div className="form-field question-file-picker"><span>Question source file</span><input ref={fileInputRef} className="question-file-input-native" type="file" accept=".pdf,.jpg,.jpeg,.png,.webp,application/pdf,image/jpeg,image/png,image/webp" disabled={busy||fileRestoring} onChange={e=>{const selected=e.currentTarget.files?.[0]??null;setQuestions([]);setError('');setDeviceCheck(null);setAllowLimitedDevice(false);setModelProgress(null);setSharedWorkerStatus(null);fileRef.current=selected;setFile(selected);if(!selected){setFilePersisting(false);setMessage('No file selected.');void removeLocalFile(localFileKey).catch(()=>undefined);return}if(!isSupportedSourceFile(selected)||selected.size>MAX_FILE_BYTES){setFilePersisting(false);setMessage('');return}setFilePersisting(true);setMessage('File selected: '+selected.name+' · saving a recovery copy on this device…');void storeLocalFile(localFileKey,selected).then(()=>{if(fileRef.current===selected)setMessage('File selected: '+selected.name)}).catch(err=>{if(fileRef.current===selected)setError('The file is selected and can still be processed, but local recovery could not be saved: '+errorText(err))}).finally(()=>{if(fileRef.current===selected)setFilePersisting(false)});}}/><button type="button" className="button button-small question-file-choose" disabled={busy||fileRestoring} onClick={()=>fileInputRef.current?.click()}>Choose PDF / Image</button><p className="admin-help-text">On Android, choose a file from Downloads, Images or your device storage. If the browser returns to this page, the selection is saved locally for recovery.</p></div>
  {file&&<p>{file.name} · {(file.size/1024/1024).toFixed(2)} MB{filePersisting?' · Saving recovery copy…':''}</p>}
  {file&&isPdfSource(file)&&extractionMode==='local'&&<div className="local-model-check">
   {!deviceCheck&&<button type="button" className="button button-small" disabled={checkingDevice||busy} onClick={()=>void checkDevice()}>{checkingDevice?'Checking this device…':'Check device compatibility'}</button>}
   {deviceCheck&&<div className="local-model-status">
    <strong>{deviceCheck.compatible?(deviceCheck.memoryWarning?'Compatible with caution':'Compatible with local AI'):'Not compatible with this model'}</strong>
    <span>WebGPU: {deviceCheck.webgpu?'available':'not available'} · shader-f16: {deviceCheck.shaderF16?'available':'not available'}</span>
    <span>Device memory: {deviceCheck.deviceMemoryGB===null?'not reported':deviceCheck.deviceMemoryGB+' GB'} · 8 GB recommended</span>
    <span>Available browser storage: {deviceCheck.availableStorageBytes===null?'not reported':formatBytes(deviceCheck.availableStorageBytes)} · 2.5 GB required</span>
    <span>Model size: about 2.04 GB · {deviceCheck.cached?'a previous model cache was found':'first use requires a one-time download'}</span>
    {deviceCheck.storagePersistent===false&&<span className="question-review-warning">The browser has not granted persistent storage. It may clear cached model files when storage is low.</span>}
    {deviceCheck.reasons.map(reason=><span className="question-review-warning" key={reason}>{reason}</span>)}
    {deviceCheck.compatible&&deviceCheck.memoryWarning&&<label className="local-model-override"><input type="checkbox" checked={allowLimitedDevice} disabled={busy} onChange={e=>setAllowLimitedDevice(e.target.checked)}/><span><strong>Try on this device anyway</strong><small>Memory is below the recommendation, or memory/storage could not be verified. The browser may run out of memory or storage during model loading.</small></span></label>}
    <div className="local-model-actions">
     <button type="button" className="button button-small" disabled={!deviceCheck.compatible||busy||(deviceCheck.memoryWarning&&!allowLimitedDevice)||filePersisting||fileRestoring} onClick={()=>void extract()}>{busy?(modelProgress?.message??'Running local model…'):deviceCheck.cached?'Run cached local model':'Download model & extract'}</button>
     <button type="button" className="admin-text-button" disabled={checkingDevice||busy} onClick={()=>{setDeviceCheck(null);setAllowLimitedDevice(false);setModelProgress(null)}}>Check again</button>
    </div>
    <button type="button" className="button button-small" disabled={busy||filePersisting||fileRestoring} onClick={()=>void extractFromBasicPdf()}>Use basic local extraction instead</button>
   </div>}
   {modelProgress&&<div className="local-model-progress"><span>{modelProgress.message}</span>{modelProgress.percent!==null&&<progress max="100" value={modelProgress.percent}/>}</div>}
  </div>}
  {file&&isPdfSource(file)&&extractionMode==='shared'&&<div className="shared-extraction-panel">
   <strong>Shared computer status</strong>
   {sharedWorkerStatus?.online
    ?<p className="shared-extraction-online">Online · {sharedWorkerStatus.workerName}</p>
    :<p className="shared-extraction-offline">Not connected. The shared worker must be installed and running on your host computer.</p>}
   <button type="button" className="button button-small" disabled={checkingSharedWorker||busy||filePersisting||fileRestoring} onClick={()=>void checkSharedComputer()}>{checkingSharedWorker?'Checking worker…':'Check shared computer'}</button>
   <p className="admin-help-text">Only this selected PDF is uploaded to the private queue. The shared worker processes it with CPU-based open-source OCR and deletes the source file after processing. Your device's local model is not downloaded in this mode.</p>
   <button type="button" className="button button-small" disabled={!sharedWorkerStatus?.online||busy||filePersisting||fileRestoring} onClick={()=>void extract()}>Send to shared computer & extract</button>
  </div>}
  {file&&!isPdfSource(file)&&<label className="form-field"><span>OCR language</span><select value={language} disabled={busy} onChange={e=>setLanguage(e.target.value)}><option value="eng">English</option><option value="hin">Hindi</option><option value="eng+hin">English + Hindi</option></select></label>}
  {file&&!isPdfSource(file)&&<button type="button" className="button button-small" disabled={extractionMode!=='local'||busy||filePersisting||fileRestoring||file.size>MAX_FILE_BYTES||!isSupportedSourceFile(file)} onClick={()=>void extract()}>{fileRestoring?'Restoring file…':filePersisting?'Saving file…':busy?'Processing…':'Extract image locally'}</button>}
  {file&&!isPdfSource(file)&&extractionMode==='shared'&&<p className="admin-alert admin-alert-error">Shared computer mode currently accepts PDFs only. Switch to Local device for image files.</p>}
  {file&&(!isSupportedSourceFile(file)||file.size>MAX_FILE_BYTES)&&<p className="admin-alert admin-alert-error">Choose PDF, JPG, PNG or WebP up to 20 MB.</p>}
  {message&&<p className="admin-alert admin-alert-success">{message}</p>}{error&&<p className="admin-alert admin-alert-error" role="alert">{error}</p>}{saveProgress&&<p className="admin-help-text" role="status">{saveProgress}</p>}
  {questions.length>0&&<div className="question-extraction-review"><div className="admin-form-subheading"><strong>Review extracted questions</strong><span>{questions.length} item(s)</span></div>
   {questions.map((q,index)=><article className="question-extraction-card" key={index}>
    <div className="question-tags"><span>Question {q.source_number??index+1}</span><span>{q.question_type==='single_choice'?'MCQ · single correct':q.question_type==='multiple_choice'?'MCQ · multiple correct':q.question_type.replaceAll('_',' ')}</span>{q.source_pages?.length===1&&<span>PDF page {q.source_pages[0]}</span>}{q.source_pages&&q.source_pages.length>1&&<span>PDF pages {q.source_pages.join(', ')}</span>}{q.saved&&<span>Imported</span>}<span>{q.extraction_source==='model'?'Local AI confidence':q.extraction_source==='shared'?'Shared OCR confidence':'OCR confidence'} {Math.round(q.confidence*100)}%</span></div>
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
