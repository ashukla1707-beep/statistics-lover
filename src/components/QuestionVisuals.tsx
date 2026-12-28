import { useEffect, useMemo, useState } from 'react'
import type { QuestionVisual } from '../features/admin/questionBankService'
import { requireSupabase } from '../services/supabase/client'
import './question-visuals.css'

const SVG_ELEMENTS=new Set(['svg','g','path','line','polyline','polygon','circle','ellipse','rect','text','tspan','defs','clippath','lineargradient','radialgradient','stop'])
const SVG_ATTRIBUTES=new Set(['xmlns','viewbox','width','height','x','y','x1','y1','x2','y2','cx','cy','r','rx','ry','d','points','fill','fill-rule','stroke','stroke-width','stroke-linecap','stroke-linejoin','stroke-dasharray','stroke-dashoffset','opacity','fill-opacity','stroke-opacity','transform','offset','stop-color','stop-opacity','font-size','font-family','font-weight','text-anchor','dominant-baseline','preserveaspectratio','role','aria-label'])

function sanitizeInlineSvg(source:string):string{
  if(source.length>200000)return ''
  const parsed=new DOMParser().parseFromString(source,'image/svg+xml')
  const root=parsed.documentElement
  if(root.localName.toLowerCase()!=='svg'||parsed.querySelector('parsererror'))return ''
  const clean=(element:Element)=>{
    for(const attribute of Array.from(element.attributes)){
      const name=attribute.name.toLowerCase()
      if(!SVG_ATTRIBUTES.has(name)||/url\s*\(|javascript:|data:/i.test(attribute.value))element.removeAttribute(attribute.name)
    }
    for(const child of Array.from(element.children)){
      if(!SVG_ELEMENTS.has(child.localName.toLowerCase()))child.remove()
      else clean(child)
    }
  }
  clean(root)
  return new XMLSerializer().serializeToString(root)
}

export function InlineSvgDiagram({source}:{source:string}){
  const safeSvg=useMemo(()=>sanitizeInlineSvg(source),[source])
  if(!safeSvg)return <p className="question-visual-warning">This embedded SVG is invalid or contains unsupported content.</p>
  return <span className="question-visual-svg" role="img" dangerouslySetInnerHTML={{__html:safeSvg}}/>
}

function QuestionImage({visual}:{visual:QuestionVisual}){
  const [src,setSrc]=useState('')
  const [error,setError]=useState('')
  useEffect(()=>{
    let active=true
    if(visual.source.startsWith('storage://')){
      const path=visual.source.slice('storage://'.length)
      void requireSupabase().storage.from('question-visuals').createSignedUrl(path,3600).then(({data,error:signError})=>{
        if(!active)return
        if(signError||!data?.signedUrl)setError('Image is currently unavailable.')
        else setSrc(data.signedUrl)
      })
    }else{
      try{const url=new URL(visual.source);if(url.protocol==='https:')setSrc(url.toString());else setError('Only HTTPS image URLs are supported.')}catch{setError('Invalid image URL.')}
    }
    return()=>{active=false}
  },[visual.source])
  if(error)return <p className="question-visual-warning">{error}</p>
  if(!src)return <p className="question-visual-warning">Loading question image…</p>
  return <figure className="question-visual-image"><img src={src} alt={visual.alt||'Question illustration'} loading="lazy" referrerPolicy="no-referrer"/><figcaption>{visual.alt||'Question illustration'}</figcaption></figure>
}

export function QuestionVisuals({ visuals, compact = false }: { visuals: QuestionVisual[]; compact?: boolean }) {
  if (!visuals.length) return null
  return <div className={compact ? 'question-visuals is-compact' : 'question-visuals'}>
    {visuals.map((visual,index)=><div key={index}>
      {visual.kind==='image'?<QuestionImage visual={visual}/>:<InlineSvgDiagram source={visual.source}/> }
    </div>)}
  </div>
}
