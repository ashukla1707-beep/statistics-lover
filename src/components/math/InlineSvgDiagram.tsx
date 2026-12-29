import { useId, useMemo } from 'react'

const SVG_ELEMENTS=new Set(['svg','g','path','line','polyline','polygon','circle','ellipse','rect','text','tspan','defs','clippath','lineargradient','radialgradient','stop','marker','pattern'])
const SVG_ATTRIBUTES=new Set([
  'xmlns','id','viewbox','width','height','x','y','x1','y1','x2','y2','cx','cy','r','rx','ry','d','points',
  'fill','fill-rule','stroke','stroke-width','stroke-linecap','stroke-linejoin','stroke-miterlimit','stroke-dasharray','stroke-dashoffset',
  'opacity','fill-opacity','stroke-opacity','transform','offset','stop-color','stop-opacity','font-size','font-family','font-weight',
  'text-anchor','dominant-baseline','preserveaspectratio','role','aria-label','clip-path','marker-start','marker-mid','marker-end',
  'markerwidth','markerheight','markerunits','orient','refx','refy','gradientunits','gradienttransform','spreadmethod','fx','fy','fr',
  'patternunits','patterncontentunits','patterntransform','pathlength','vector-effect','shape-rendering','text-rendering',
])

function isSafeAttributeValue(name:string,value:string):boolean{
  if(name==='xmlns')return value==='http://www.w3.org/2000/svg'
  if(/javascript:|data:|https?:|\/\//i.test(value))return false
  if(/url\s*\(/i.test(value)){
    // Preserve only local SVG fragment references (gradients, patterns, clipping paths and markers).
    return ['fill','stroke','clip-path','marker-start','marker-mid','marker-end'].includes(name)
      && /^url\(#[A-Za-z_][\w:.-]*\)$/.test(value.trim())
  }
  return true
}

export function sanitizeInlineSvg(source:string,idPrefix=''):string{
  if(source.length>200000||typeof DOMParser==='undefined'||typeof XMLSerializer==='undefined')return ''
  const parsed=new DOMParser().parseFromString(source,'image/svg+xml')
  const root=parsed.documentElement
  if(root.localName.toLowerCase()!=='svg'||parsed.querySelector('parsererror')||(root.namespaceURI&&root.namespaceURI!=='http://www.w3.org/2000/svg'))return ''

  const clean=(element:Element)=>{
    for(const attribute of Array.from(element.attributes)){
      const name=attribute.name.toLowerCase(),value=attribute.value
      if(!SVG_ATTRIBUTES.has(name)||!isSafeAttributeValue(name,value))element.removeAttribute(attribute.name)
    }
    for(const child of Array.from(element.childNodes)){
      if(child.nodeType===1){
        const nested=child as Element
        if((nested.namespaceURI&&nested.namespaceURI!=='http://www.w3.org/2000/svg')||!SVG_ELEMENTS.has(nested.localName.toLowerCase()))nested.remove()
        else clean(nested)
      }else if(child.nodeType!==3&&child.nodeType!==4){
        // Drop comments and processing instructions; preserve SVG text and CDATA only.
        child.remove()
      }
    }
  }
  clean(root)

  // Prefix IDs per rendered diagram so multiple questions can use the same local defs safely.
  const safePrefix=idPrefix.replace(/[^A-Za-z0-9_-]/g,'')
  if(safePrefix){
    const elements=[root,...Array.from(root.querySelectorAll('*'))]
    const ids=new Map<string,string>()
    for(const element of elements){
      const oldId=element.getAttribute('id')
      if(oldId){
        const nextId=`${safePrefix}-${oldId}`
        ids.set(oldId,nextId)
        element.setAttribute('id',nextId)
      }
    }
    for(const element of elements){
      for(const attribute of ['fill','stroke','clip-path','marker-start','marker-mid','marker-end']){
        const value=element.getAttribute(attribute)
        if(!value)continue
        const match=value.match(/^url\(#([A-Za-z_][\w:.-]*)\)$/)
        const nextId=match?ids.get(match[1]):undefined
        if(nextId)element.setAttribute(attribute,`url(#${nextId})`)
      }
    }
  }

  return new XMLSerializer().serializeToString(root)
}

export function InlineSvgDiagram({source}:{source:string}){
  const reactId=useId()
  const safeSvg=useMemo(()=>sanitizeInlineSvg(source,`question-svg-${reactId}`),[source,reactId])
  if(!safeSvg)return <span className="math-content-svg-warning" role="note">This embedded SVG is invalid or contains unsupported content.</span>
  return <span className="math-content-svg" role="img" dangerouslySetInnerHTML={{__html:safeSvg}}/>
}
