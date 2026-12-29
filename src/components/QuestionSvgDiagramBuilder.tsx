import { useMemo, useState } from 'react'
import { InlineSvgDiagram } from './math/InlineSvgDiagram'

type DiagramType='coordinate'|'parabola'|'triangle'|'circle'|'number-line'
type Props={onAdd:(source:string)=>void}
const xml=(value:string)=>value.replace(/[<>&"']/g,c=>({'<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;',"'":'&apos;'}[c]??c))
const clamp=(value:string,fallback:number,min=-8,max=8)=>{const n=Number(value);return Number.isFinite(n)?Math.max(min,Math.min(max,n)):fallback}

function build(type:DiagramType,title:string,a:string,b:string,value:string){
 const h=title.trim()?'<text x="200" y="20" text-anchor="middle" font-size="13" font-weight="700">'+xml(title.trim())+'</text>':''
 const A=xml(a.trim()),B=xml(b.trim()),v=clamp(value,2)
 const start='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 260" width="400" height="260">'+h
 const end='</svg>'
 if(type==='coordinate')return start+'<g stroke="#e1e6ee"><path d="M40 40V220 M80 40V220 M120 40V220 M160 40V220 M200 40V220 M240 40V220 M280 40V220 M320 40V220 M360 40V220 M40 50H360 M40 90H360 M40 130H360 M40 170H360 M40 210H360"/></g><path d="M28 130H375 M200 235V35" stroke="#263449" stroke-width="2" fill="none"/><path d="M367 124L375 130L367 136 M194 43L200 35L206 43" stroke="#263449" fill="none" stroke-width="2"/><path d="M40 '+(130-v*12)+'L360 '+(130-v*12-120)+'" fill="none" stroke="#2563eb" stroke-width="3"/><circle cx="200" cy="'+(70-v*6)+'" r="5" fill="#d9466d"/><text x="380" y="145" font-size="12">x</text><text x="212" y="35" font-size="12">y</text><text x="212" y="150" font-size="11">O</text><text x="210" y="'+(60-v*6)+'" font-size="12">'+(A||'P')+'</text>'+end
 if(type==='parabola')return start+'<g stroke="#e1e6ee"><path d="M40 50V220 M80 50V220 M120 50V220 M160 50V220 M200 50V220 M240 50V220 M280 50V220 M320 50V220 M360 50V220 M40 60H360 M40 100H360 M40 140H360 M40 180H360 M40 220H360"/></g><path d="M30 140H375 M200 235V35" stroke="#263449" stroke-width="2" fill="none"/><path d="M80 45 Q200 '+(330+v*4)+' 320 45" fill="none" stroke="#2563eb" stroke-width="3"/><circle cx="200" cy="140" r="5" fill="#d9466d"/><text x="210" y="130" font-size="12">'+(A||'Vertex')+'</text><text x="380" y="155" font-size="12">x</text><text x="212" y="35" font-size="12">y</text>'+end
 if(type==='triangle')return start+'<path d="M200 48L65 210L335 210Z" fill="#dbeafe" fill-opacity=".55" stroke="#2563eb" stroke-width="3"/><path d="M200 48V210" stroke="#64748b" stroke-dasharray="5 4"/><text x="200" y="38" text-anchor="middle" font-size="13">'+(A||'A')+'</text><text x="52" y="226" font-size="13">'+(B||'B')+'</text><text x="342" y="226" font-size="13">'+(xml(value)||'C')+'</text><text x="210" y="130" font-size="12">h</text>'+end
 if(type==='circle'){const r=30+Math.abs(v)*8;return start+'<circle cx="200" cy="135" r="'+r+'" fill="#dbeafe" fill-opacity=".4" stroke="#2563eb" stroke-width="3"/><path d="M200 135H'+(200+r)+'" stroke="#d9466d" stroke-width="2"/><circle cx="200" cy="135" r="4" fill="#263449"/><text x="188" y="124" font-size="12">O</text><text x="'+(205+r/2)+'" y="126" font-size="13">'+(A||'r')+'</text><text x="200" y="'+(150+r)+'" text-anchor="middle" font-size="12">'+(B||'Circle')+'</text>'+end}
 return start+'<path d="M40 145H360 M40 137V153 M100 137V153 M160 137V153 M220 137V153 M280 137V153 M340 137V153 M352 139L360 145L352 151" stroke="#263449" stroke-width="2" fill="none"/><circle cx="200" cy="145" r="5" fill="#d9466d"/><text x="40" y="172" font-size="12">'+(A||'0')+'</text><text x="340" y="172" text-anchor="end" font-size="12">'+(B||'1')+'</text><text x="210" y="128" font-size="12">'+(xml(value)||'a')+'</text>'+end
}

export function QuestionSvgDiagramBuilder({onAdd}:Props){
 const [type,setType]=useState<DiagramType>('coordinate'),[title,setTitle]=useState(''),[a,setA]=useState(''),[b,setB]=useState(''),[value,setValue]=useState('2')
 const source=useMemo(()=>build(type,title,a,b,value),[type,title,a,b,value])
 const fields=type==='coordinate'||type==='parabola'?[['Point / curve label',a,setA],['Slope / shift',value,setValue]] as const:type==='triangle'?[['Top vertex',a,setA],['Left vertex',b,setB],['Right vertex',value,setValue]] as const:type==='circle'?[['Radius label',a,setA],['Caption',b,setB],['Radius size (1–8)',value,setValue]] as const:[['Left endpoint',a,setA],['Right endpoint',b,setB],['Marked point',value,setValue]] as const
 return <section className="question-svg-builder" aria-label="SVG diagram builder">
  <div className="question-svg-builder-heading"><strong>Build a mathematical diagram</strong><span>Choose a template, edit labels and preview before adding.</span></div>
  <label className="form-field"><span>Diagram type</span><select value={type} onChange={e=>setType(e.target.value as DiagramType)}><option value="coordinate">Coordinate axes and straight-line graph</option><option value="parabola">Parabola / quadratic graph</option><option value="triangle">Triangle geometry</option><option value="circle">Circle geometry</option><option value="number-line">Number line</option></select></label>
  <label className="form-field"><span>Diagram title (optional)</span><input value={title} maxLength={80} onChange={e=>setTitle(e.target.value)} placeholder="e.g. Graph of y = 2x + 1"/></label>
  <div className="question-svg-builder-fields">{fields.map(([label,val,set])=><label className="form-field" key={label}><span>{label}</span><input value={val} maxLength={30} onChange={e=>set(e.target.value)}/></label>)}</div>
  <div className="question-svg-builder-preview"><span className="question-svg-builder-preview-label">Live preview</span><InlineSvgDiagram source={source}/></div>
  <button type="button" className="button button-small button-secondary" onClick={()=>onAdd(source)}>Add this diagram to question</button>
 </section>
}
