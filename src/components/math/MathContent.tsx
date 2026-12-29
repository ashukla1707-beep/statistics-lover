import { useMemo } from 'react'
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
export function MathContent({content,className}:{content:string|null|undefined;className?:string}){
 const parts=useMemo(()=>splitContent(content??''),[content])
 return <span className={['math-content',className].filter(Boolean).join(' ')}>
  {parts.map((part,index)=>part.kind==='text'?<span className="math-content-text" key={index}>{part.value}</span>:part.kind==='svg'?<InlineSvgDiagram source={part.value} key={index}/>:part.kind==='image'?<img className="math-content-image" key={index} src={part.value} alt={part.alt??'Question figure'} loading="lazy"/>:<span className={part.display?'math-content-display':'math-content-inline'} key={index} dangerouslySetInnerHTML={{__html:katex.renderToString(part.value,{displayMode:Boolean(part.display),throwOnError:false,strict:'warn',trust:false,output:'htmlAndMathml',maxExpand:1000,maxSize:10})}} />)}
 </span>
}
