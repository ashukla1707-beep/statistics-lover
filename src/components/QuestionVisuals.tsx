import { useEffect, useState } from 'react'
import type { QuestionVisual } from '../features/admin/questionBankService'
import { requireSupabase } from '../services/supabase/client'
import './question-visuals.css'

const tikzRuntime='https://cdn.jsdelivr.net/npm/@planktimerr/tikzjax@1.0.8/dist/tikzjax.min.js'
let tikzLoad:Promise<void>|null=null
function loadTikzRuntime(){
  if(tikzLoad)return tikzLoad
  tikzLoad=new Promise((resolve,reject)=>{
    const css='https://cdn.jsdelivr.net/npm/@planktimerr/tikzjax@1.0.8/dist/fonts.css'
    if(!document.querySelector('link[data-tikzjax-fonts]')){const link=document.createElement('link');link.rel='stylesheet';link.href=css;link.dataset.tikzjaxFonts='true';document.head.appendChild(link)}
    const existing=document.querySelector<HTMLScriptElement>('script[data-tikzjax-runtime]')
    if(existing){if(existing.dataset.loaded==='true')resolve();else{existing.addEventListener('load',()=>resolve(),{once:true});existing.addEventListener('error',()=>reject(new Error('TikZ renderer could not load.')),{once:true})}return}
    const script=document.createElement('script');script.src=tikzRuntime;script.async=true;script.dataset.tikzjaxRuntime='true'
    script.onload=()=>{script.dataset.loaded='true';resolve()};script.onerror=()=>reject(new Error('TikZ renderer could not load.'));document.head.appendChild(script)
  })
  return tikzLoad
}

function TikzDiagram({source,pgfplots=false}:{source:string;pgfplots?:boolean}){
  const [status,setStatus]=useState('Loading TikZ renderer…')
  const [host,setHost]=useState<HTMLDivElement|null>(null)
  useEffect(()=>{
    if(!host)return
    let active=true
    void loadTikzRuntime().then(()=>{
      if(!active)return
      host.replaceChildren()
      const node=document.createElement('script');node.type='text/tikz';if(pgfplots)node.setAttribute('data-tex-packages','{"pgfplots":""}');node.textContent=source
      host.appendChild(node)
      setStatus('Rendering diagram…')
      window.setTimeout(()=>{if(active){if(host.querySelector('svg'))setStatus('');else setStatus('The TikZ source could not be rendered. Check package support and syntax.')}},1200)
    }).catch(e=>{if(active)setStatus(e instanceof Error?e.message:'TikZ renderer unavailable.')})
    return()=>{active=false}
  },[host,source,pgfplots])
  return <div className="question-visual-tikz"><div ref={setHost}/>{status&&<p className="question-visual-warning">{status}</p>}</div>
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
      {visual.kind==='image'?<QuestionImage visual={visual}/>:visual.kind==='tikz'?<><strong>TikZ diagram</strong><TikzDiagram source={visual.source}/></>:<><strong>PGFPlots graph</strong><TikzDiagram source={visual.source.includes('\\\\begin{tikzpicture}')?visual.source:'\\\\begin{tikzpicture}'+visual.source+'\\\\end{tikzpicture}'} pgfplots/></>}
    </div>)}
  </div>
}
