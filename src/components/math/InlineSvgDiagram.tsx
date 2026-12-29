import { useMemo } from 'react'

const SVG_ELEMENTS=new Set(['svg','g','path','line','polyline','polygon','circle','ellipse','rect','text','tspan','defs','clippath','lineargradient','radialgradient','stop'])
const SVG_ATTRIBUTES=new Set(['xmlns','id','viewbox','width','height','x','y','x1','y1','x2','y2','cx','cy','r','rx','ry','d','points','fill','fill-rule','stroke','stroke-width','stroke-linecap','stroke-linejoin','stroke-dasharray','stroke-dashoffset','opacity','fill-opacity','stroke-opacity','transform','offset','stop-color','stop-opacity','font-size','font-family','font-weight','text-anchor','dominant-baseline','preserveaspectratio','role','aria-label','clip-path'])

function isSafeAttributeValue(name:string,value:string):boolean{
 if(/javascript:|data:|https?:|\/\//i.test(value))return false
 if(/url\s*\(/i.test(value)){
  // Preserve only local SVG fragment references (gradients and clipping paths).
  return ['fill','stroke','clip-path'].includes(name)&&/^url\(#[A-Za-z_][\w:.-]*\)$/.test(value.trim())
 }
 return true
}

function sanitizeInlineSvg(source:string):string{
 if(source.length>200000||typeof DOMParser==='undefined'||typeof XMLSerializer==='undefined')return ''
 const parsed=new DOMParser().parseFromString(source,'image/svg+xml')
 const root=parsed.documentElement
 if(root.localName.toLowerCase()!=='svg'||parsed.querySelector('parsererror')||(root.namespaceURI&&root.namespaceURI!=='http://www.w3.org/2000/svg'))return ''
 const clean=(element:Element)=>{
  for(const attribute of Array.from(element.attributes)){
   const name=attribute.name.toLowerCase(),value=attribute.value
   if(!SVG_ATTRIBUTES.has(name)||!isSafeAttributeValue(name,value))element.removeAttribute(attribute.name)
  }
  for(const child of Array.from(element.children)){
   if((child.namespaceURI&&child.namespaceURI!=='http://www.w3.org/2000/svg')||!SVG_ELEMENTS.has(child.localName.toLowerCase()))child.remove()
   else clean(child)
  }
 }
 clean(root)
 return new XMLSerializer().serializeToString(root)
}

export function InlineSvgDiagram({source}:{source:string}){
 const safeSvg=useMemo(()=>sanitizeInlineSvg(source),[source])
 if(!safeSvg)return <span className="math-content-svg-warning" role="note">This embedded SVG is invalid or contains unsupported content.</span>
 return <span className="math-content-svg" role="img" dangerouslySetInnerHTML={{__html:safeSvg}}/>
}
