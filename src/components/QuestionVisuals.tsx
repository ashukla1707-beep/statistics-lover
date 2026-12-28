import { useEffect, useMemo, useState } from 'react'
import type { QuestionVisual } from '../features/admin/questionBankService'
import { requireSupabase } from '../services/supabase/client'
import './question-visuals.css'

const tikzAssetBase='/vendor/tikzjax'
let tikzLoad:Promise<void>|null=null

function loadTikzRuntime():Promise<void>{
  if(tikzLoad)return tikzLoad
  tikzLoad=new Promise<void>((resolve,reject)=>{
    const cssHref=tikzAssetBase+'/fonts.css'
    if(!document.querySelector('link[data-tikzjax-fonts]')){
      const link=document.createElement('link')
      link.rel='stylesheet'
      link.href=cssHref
      link.dataset.tikzjaxFonts='true'
      document.head.appendChild(link)
    }

    const existing=document.querySelector<HTMLScriptElement>('script[data-tikzjax-runtime]')
    if(existing){
      if(existing.dataset.loaded==='true'){resolve();return}
      existing.addEventListener('load',()=>resolve(),{once:true})
      existing.addEventListener('error',()=>reject(new Error('Self-hosted TikZJax script failed to load from '+tikzAssetBase+'.')),{once:true})
      return
    }

    const script=document.createElement('script')
    script.src=tikzAssetBase+'/tikzjax.js'
    script.async=true
    script.dataset.tikzjaxRuntime='true'
    script.onload=()=>{script.dataset.loaded='true';resolve()}
    script.onerror=()=>reject(new Error('Self-hosted TikZJax script failed to load from '+tikzAssetBase+'.'))
    document.head.appendChild(script)
  }).catch((error:unknown)=>{
    tikzLoad=null
    throw error
  })
  return tikzLoad
}

function TikzDiagram({source,pgfplots=false}:{source:string;pgfplots?:boolean}){
  const [status,setStatus]=useState('Loading TikZ renderer…')
  const [host,setHost]=useState<HTMLDivElement|null>(null)

  useEffect(()=>{
    if(!host)return
    let active=true
    let timeoutId:number|undefined
    const onRendered=(event:Event)=>{
      const target=event.target
      if(target instanceof Node&&host.contains(target)){
        if(timeoutId!==undefined)window.clearTimeout(timeoutId)
        if(active)setStatus('')
      }
    }
    document.addEventListener('tikzjax-load-finished',onRendered)

    void loadTikzRuntime().then(()=>{
      if(!active)return
      host.replaceChildren()
      const node=document.createElement('script')
      node.type='text/tikz'
      node.className='tikzjax-source'
      node.dataset.renderTimeout='45000'
      node.dataset.width='640'
      node.dataset.height='360'
      if(pgfplots)node.setAttribute('data-tex-packages','{"pgfplots":""}')
      node.textContent=source
      host.appendChild(node)
      setStatus('Rendering diagram…')
      timeoutId=window.setTimeout(()=>{
        if(active&& !host.querySelector('svg'))setStatus('TikZJax did not produce an SVG within 45 seconds. Check the diagram syntax and browser console.')
      },50000)
    }).catch(error=>{
      if(active)setStatus(error instanceof Error?error.message:'TikZJax could not initialize.')
    })

    return()=>{
      active=false
      document.removeEventListener('tikzjax-load-finished',onRendered)
      if(timeoutId!==undefined)window.clearTimeout(timeoutId)
    }
  },[host,source,pgfplots])

  return <div className="question-visual-tikz tikzjax-scaled-container">
    <div ref={setHost}/>
    {status&&<p className="question-visual-warning" role="status">{status}</p>}
  </div>
}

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

function InlineSvgDiagram({source}:{source:string}){
  const safeSvg=useMemo(()=>sanitizeInlineSvg(source),[source])
  if(!safeSvg)return <p className="question-visual-warning">This embedded SVG is invalid or contains unsupported content.</p>
  return <div className="question-visual-svg" role="img" dangerouslySetInnerHTML={{__html:safeSvg}}/>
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
      {visual.kind==='image'?<QuestionImage visual={visual}/>:visual.kind==='svg'?<><strong>SVG diagram</strong><InlineSvgDiagram source={visual.source}/></>:visual.kind==='tikz'?<><strong>TikZ diagram</strong><TikzDiagram source={visual.source}/></>:<><strong>PGFPlots graph</strong><TikzDiagram source={visual.source.includes('\\begin{tikzpicture}')?visual.source:'\\begin{tikzpicture}'+visual.source+'\\end{tikzpicture}'} pgfplots/></>}
    </div>)}
  </div>
}
