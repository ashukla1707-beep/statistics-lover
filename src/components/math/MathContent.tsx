import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import katex from 'katex'
import 'katex/dist/katex.min.css'
import { InlineSvgDiagram } from './InlineSvgDiagram'
import '../../styles/math-content.css'

type MathPart={kind:'text'|'math'|'image'|'svg';value:string;display?:boolean;alt?:string}
const DELIMITERS=[{open:'$$',close:'$$',display:true},{open:'\\[',close:'\\]',display:true},{open:'\\(',close:'\\)',display:false},{open:'$',close:'$',display:false}] as const
function isEscaped(value:string,index:number){let slashes=0;for(let cursor=index-1;cursor>=0&&value[cursor]==='\\';cursor--)slashes++;return slashes%2===1}
function findOpening(value:string,from:number){for(let index=from;index<value.length;index++){if(isEscaped(value,index))continue;for(const delimiter of DELIMITERS){if(value.startsWith(delimiter.open,index)){if(delimiter.open==='$'&&(value.startsWith('$$',index)||value[index+1]==='$'))continue;return{index,delimiter}}}}return null}
function safeImageUrl(value:string){try{const url=new URL(value,window.location.origin);return url.protocol==='https:'||url.protocol==='data:'&&/^data:image\/(png|jpeg|webp);base64,/i.test(value)?url.href:null}catch{return null}}
function splitText(value:string):MathPart[]{
 const parts:MathPart[]=[];let cursor=0
 const imagePattern=/\\(?:QuestionImage|includegraphics)\s*(?:\[[^\]]*\])?\s*\{([^{}]+)\}(?:\s*\{([^{}]*)\})?/g
 while(cursor<value.length){
  imagePattern.lastIndex=cursor
  const image=imagePattern.exec(value),opening=findOpening(value,cursor)
  if(image&&(!opening||image.index<opening.index)){
   if(image.index>cursor)parts.push({kind:'text',value:value.slice(cursor,image.index)})
   const url=safeImageUrl(image[1].trim())
   if(url)parts.push({kind:'image',value:url,alt:image[2]?.trim()||'Question figure'})
   else parts.push({kind:'text',value:image[2]?.trim()||'[Image URL not allowed]'})
   cursor=imagePattern.lastIndex;continue
  }
  if(!opening)break
  if(opening.index>cursor)parts.push({kind:'text',value:value.slice(cursor,opening.index)})
  const start=opening.index+opening.delimiter.open.length,close=value.indexOf(opening.delimiter.close,start)
  if(close<0||isEscaped(value,close)){parts.push({kind:'text',value:value.slice(opening.index)});return parts}
  const expression=value.slice(start,close)
  if(expression.trim())parts.push({kind:'math',value:expression,display:opening.delimiter.display})
  else parts.push({kind:'text',value:value.slice(opening.index,close+opening.delimiter.close.length)})
  cursor=close+opening.delimiter.close.length
 }
 if(cursor<value.length)parts.push({kind:'text',value:value.slice(cursor)})
 return parts.length?parts:[{kind:'text',value}]
}
function splitContent(value:string):MathPart[]{
 const parts:MathPart[]=[];let cursor=0
 const svgPattern=/<svg\b[\s\S]*?<\/svg\s*>/gi
 let match:RegExpExecArray|null
 while((match=svgPattern.exec(value))){
  if(match.index>cursor)parts.push(...splitText(value.slice(cursor,match.index)))
  parts.push({kind:'svg',value:match[0]})
  cursor=svgPattern.lastIndex
 }
 if(cursor<value.length)parts.push(...splitText(value.slice(cursor)))
 return parts.length?parts:splitText(value)
}
function renderTextFormatting(value:string,keyPrefix='math-text'):ReactNode[]{
 const nodes:ReactNode[]=[]
 const command=/\\(textbf|textit|emph)\s*\{/g
 let cursor=0,match:RegExpExecArray|null,part=0
 while((match=command.exec(value))){
  let depth=1,end=command.lastIndex
  for(;end<value.length&&depth>0;end++){
   if(value[end]==='\\'){end++;continue}
   if(value[end]==='{')depth++
   else if(value[end]==='}')depth--
  }
  if(depth!==0)break
  const contentEnd=end-1
  if(match.index>cursor)nodes.push(value.slice(cursor,match.index))
  const children=renderTextFormatting(value.slice(command.lastIndex,contentEnd),keyPrefix+'-'+part)
  const key=keyPrefix+'-'+part++
  nodes.push(match[1]==='textbf'
   ? <strong key={key}>{children}</strong>
   : <em key={key}>{children}</em>)
  cursor=end
  command.lastIndex=end
 }
 if(cursor<value.length)nodes.push(value.slice(cursor))
 return nodes.length?nodes:[value]
}


export function calculateMathFitScale(availableWidth:number,naturalWidth:number):number{
 if(!Number.isFinite(availableWidth)||!Number.isFinite(naturalWidth)||availableWidth<=0||naturalWidth<=0)return 1
 return Math.min(1,availableWidth/naturalWidth)
}

function FittedDisplayMath({html}:{html:string}){
 const frameRef=useRef<HTMLSpanElement>(null)
 const contentRef=useRef<HTMLSpanElement>(null)
 const [fit,setFit]=useState({scale:1,height:0})

 useLayoutEffect(()=>{
  const frame=frameRef.current
  const content=contentRef.current
  if(!frame||!content)return

  const measure=()=>{
   const availableWidth=frame.clientWidth
   const naturalWidth=content.scrollWidth
   const naturalHeight=content.scrollHeight
   if(!availableWidth||!naturalWidth||!naturalHeight)return
   const scale=calculateMathFitScale(availableWidth,naturalWidth)
   const height=Math.ceil(naturalHeight*scale)
   setFit(current=>current.scale===scale&&current.height===height?current:{scale,height})
  }

  measure()
  if(typeof ResizeObserver==='undefined'){
   window.addEventListener('resize',measure)
   return()=>window.removeEventListener('resize',measure)
  }
  const observer=new ResizeObserver(measure)
  observer.observe(frame)
  return()=>observer.disconnect()
 },[html])

 return <span ref={frameRef} className="math-content-display-fit" style={fit.height?{height:fit.height}:undefined}>
  <span ref={contentRef} className="math-content-display-fit-inner" style={{transform:`scale(${fit.scale})`}} dangerouslySetInnerHTML={{__html:html}}/>
 </span>
}

export function MathContent({content,className,fitDisplayMath=false}:{content:string|null|undefined;className?:string;fitDisplayMath?:boolean}){
 const parts=useMemo(()=>splitContent(content??''),[content])
 return <span className={['math-content',className].filter(Boolean).join(' ')}>
  {parts.map((part,index)=>part.kind==='text'?<span className="math-content-text" key={index}>{renderTextFormatting(part.value,'math-text-'+index)}</span>:part.kind==='svg'?<InlineSvgDiagram source={part.value} key={index}/>:part.kind==='image'?<img className="math-content-image" key={index} src={part.value} alt={part.alt??'Question figure'} loading="lazy"/>:part.display&&fitDisplayMath?<FittedDisplayMath html={katex.renderToString(part.value,{displayMode:true,throwOnError:false,strict:'warn',trust:false,output:'htmlAndMathml',maxExpand:1000,maxSize:10})} key={index}/>:<span className={part.display?'math-content-display':'math-content-inline'} key={index} dangerouslySetInnerHTML={{__html:katex.renderToString(part.value,{displayMode:Boolean(part.display),throwOnError:false,strict:'warn',trust:false,output:'htmlAndMathml',maxExpand:1000,maxSize:10})}} />)}
 </span>
}
