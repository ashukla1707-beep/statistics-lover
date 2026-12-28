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
function splitContent(value:string):MathPart[]{
 const parts:MathPart[]=[];let cursor=0
 const svgPattern=/<svg\b[\s\S]*?<\/svg\s*>/gi
 const imagePattern=/\\(?:QuestionImage|includegraphics)\s*(?:\[[^\]]*\])?\s*\{([^{}]+)\}(?:\s*\{([^{}]*)\})?/g
 while(cursor<value.length){
  svgPattern.lastIndex=cursor;imagePattern.lastIndex=cursor
  const svg=svgPattern.exec(value),image=imagePattern.exec(value),opening=findOpening(value,cursor)
  const nextIndex=Math.min(svg?.index??Infinity,image?.index??Infinity,opening?.index??Infinity)
  if(nextIndex===Infinity)break
  if(nextIndex>cursor)parts.push({kind:'text',value:value.slice(cursor,nextIndex)})
  if(svg&&svg.index===nextIndex){parts.push({kind:'svg',value:svg[0]});cursor=svgPattern.lastIndex;continue}
  if(image&&image.index===nextIndex){
   const url=safeImageUrl(image[1].trim())
   if(url)parts.push({kind:'image',value:url,alt:image[2]?.trim()||'Question figure'})
   else parts.push({kind:'text',value:image[2]?.trim()||'[Image URL not allowed]'})
   cursor=imagePattern.lastIndex;continue
  }
  if(opening&&opening.index===nextIndex){
   const start=opening.index+opening.delimiter.open.length,close=value.indexOf(opening.delimiter.close,start)
   if(close<0||isEscaped(value,close)){parts.push({kind:'text',value:value.slice(opening.index)});return parts}
   const expression=value.slice(start,close)
   if(expression.trim())parts.push({kind:'math',value:expression,display:opening.delimiter.display})
   else parts.push({kind:'text',value:value.slice(opening.index,close+opening.delimiter.close.length)})
   cursor=close+opening.delimiter.close.length
  }
 }
 if(cursor<value.length)parts.push({kind:'text',value:value.slice(cursor)})
 return parts.length?parts:[{kind:'text',value}]
}
export function MathContent({content,className}:{content:string|null|undefined;className?:string}){
 const parts=useMemo(()=>splitContent(content??''),[content])
 return <span className={['math-content',className].filter(Boolean).join(' ')}>
  {parts.map((part,index)=>part.kind==='text'?<span className="math-content-text" key={index}>{part.value}</span>:part.kind==='svg'?<InlineSvgDiagram source={part.value} key={index}/>:part.kind==='image'?<img className="math-content-image" key={index} src={part.value} alt={part.alt??'Question figure'} loading="lazy"/>:<span className={part.display?'math-content-display':'math-content-inline'} key={index} dangerouslySetInnerHTML={{__html:katex.renderToString(part.value,{displayMode:Boolean(part.display),throwOnError:false,strict:'warn',trust:false,output:'htmlAndMathml',maxExpand:1000,maxSize:10})}} />)}
 </span>
}
