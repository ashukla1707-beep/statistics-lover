import { useEffect } from 'react'
import { QuestionVisuals } from '../../components/QuestionVisuals'
import { MathContent } from '../../components/math/MathContent'
import type { ManagedTest } from './testBuilderService'
import type { ManagedQuestion } from './questionBankService'
export type AssessmentPrintMode='paper'|'key'|'solutions'
export function AssessmentPrintDocument({test,mode,banks,onClose}:{test:ManagedTest;mode:AssessmentPrintMode;banks:Record<string,ManagedQuestion[]>;onClose:()=>void}){
 useEffect(()=>{const after=()=>onClose();window.addEventListener('afterprint',after);const timer=window.setTimeout(()=>window.print(),350);return()=>{window.clearTimeout(timer);window.removeEventListener('afterprint',after)}},[onClose])
 let number=0
 return <div className="assessment-print-document">
  <div className="assessment-print-controls"><strong>Print preview · {mode==='paper'?'Question paper':mode==='key'?'Answer key':'Solutions'}</strong><button type="button" onClick={()=>window.print()}>Print / Save as PDF</button><button type="button" onClick={onClose}>Close</button></div>
  <header className="assessment-print-header"><h1>{test.title}</h1>{test.description&&<p>{test.description}</p>}<div className="assessment-print-meta"><span>Duration: {test.durationMinutes?test.durationMinutes+' minutes':'Not specified'}</span><span>Maximum marks: {test.sections.reduce((sum,s)=>sum+s.questions.reduce((n,q)=>n+q.marks,0),0)}</span><span>Name: ____________________</span></div>{test.instructions&&<div className="assessment-print-instructions"><strong>Instructions</strong><p>{test.instructions}</p></div>}</header>
  {test.sections.map(section=><section className="assessment-print-section" key={section.id}><h2>{section.title}</h2>{section.instructions&&<p>{section.instructions}</p>}{section.questions.map(placement=>{
   number++
   const bank=(banks[section.subjectId]??[]).find(item=>item.id===placement.questionId)
   const extra=placement.testOnlyQuestion
   const prompt=extra?.prompt??bank?.prompt??placement.prompt
   const type=extra?.type??bank?.type
   const options=extra?.options??bank?.options.map(o=>({text:o.text,isCorrect:o.isCorrect}))??[]
   const explanation=extra?.explanation??bank?.explanation
   const answerText=extra?.answerText??bank?.answerText
   const numericAnswer=extra?.numericAnswer??bank?.numericAnswer
   const tolerance=extra?.numericTolerance??bank?.numericTolerance??0
   return <article className="assessment-print-question" key={placement.id}>
    <div className="assessment-print-question-heading"><strong>Q{number}.</strong><span><MathContent content={prompt} fitDisplayMath/></span><small>{placement.marks} marks{placement.negativeMarks?' · −'+placement.negativeMarks+' negative':''}</small></div>
    {bank?.visualContent?.length?<QuestionVisuals visuals={bank.visualContent} compact/>:null}
    {(type==='single_choice'||type==='multiple_choice')&&<ol className="assessment-print-options" type="A">{options.map((option,index)=><li key={index}><MathContent content={option.text} fitDisplayMath/>{mode!=='paper'&&option.isCorrect&&<strong className="assessment-print-correct"> ✓ Correct</strong>}</li>)}</ol>}
    {mode!=='paper'&&<div className="assessment-print-answer"><strong>{mode==='key'?'Answer:':'Answer and solution:'}</strong>{type==='numeric'&&<p>{numericAnswer??'Not set'}{tolerance?' (tolerance ±'+tolerance+')':''}</p>}{type==='short_text'&&<p><MathContent content={answerText||'Not set'} fitDisplayMath/></p>}{(type==='single_choice'||type==='multiple_choice')&&<p><MathContent content={options.filter(o=>o.isCorrect).map(o=>o.text).join('; ')||'Not set'} fitDisplayMath/></p>}{mode==='solutions'&&explanation&&<div><strong>Explanation</strong><MathContent content={explanation} fitDisplayMath/></div>}</div>}
   </article>
  })}</section>)}
  <footer className="assessment-print-footer">Statistics Lover · {mode==='paper'?'Question paper':mode==='key'?'Answer key':'Solutions'} · {test.title}</footer>
 </div>
}
