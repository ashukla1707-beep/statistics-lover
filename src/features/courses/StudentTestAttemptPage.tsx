import { useEffect,useMemo,useRef,useState } from 'react'
import { Link,useNavigate,useParams,useSearchParams } from 'react-router-dom'
import { BackLink } from '../../components/ui/BackLink'
import { RichContent } from '../../components/ui/RichContent'
import { MathContent } from '../../components/math/MathContent'
import { QuestionVisuals } from '../../components/QuestionVisuals'
import './StudentTestAttemptPage.css'
import { loadAssessmentAttempt,loadAssessmentResult,saveAssessmentAnswer,startAssessmentAttempt,startAssessmentPracticeAttempt,submitAssessmentAttempt,type AssessmentAttemptPayload,type AssessmentAttemptResult,type AttemptQuestion } from './assessmentAttemptService'

type LocalAnswer={selectedOptionIds:string[];answerText:string;numericAnswer:string}
const errorMessage=(e:unknown)=>e instanceof Error?e.message:'Something went wrong.'
const formatTime=(seconds:number)=>{const safe=Math.max(0,seconds);const h=Math.floor(safe/3600),m=Math.floor((safe%3600)/60),s=safe%60;return h>0?`${h}:${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`:`${m}:${String(s).padStart(2,'0')}`}

export function StudentTestAttemptPage(){
  const {batchId='',scheduleId=''}=useParams()
  const navigate=useNavigate()
  const [searchParams]=useSearchParams()
  const practiceMode=searchParams.get('mode')==='practice'
  const resultAttemptId=searchParams.get('attempt')
  const [payload,setPayload]=useState<AssessmentAttemptPayload|null>(null)
  const [result,setResult]=useState<AssessmentAttemptResult|null>(null)
  const [resultFilter,setResultFilter]=useState<'all'|'correct'|'incorrect'|'unanswered'>('all')
  const [answers,setAnswers]=useState<Record<string,LocalAnswer>>({})
  const [markedForReview,setMarkedForReview]=useState<Record<string,boolean>>({})
  const answersRef=useRef<Record<string,LocalAnswer>>({})
  const dirtyQuestionIds=useRef<Set<string>>(new Set())
  const answerRevisionById=useRef<Record<string,number>>({})
  const saveQueueByQuestion=useRef<Map<string,Promise<void>>>(new Map())
  const autoSubmitted=useRef(false)
  const [currentIndex,setCurrentIndex]=useState(0),[now,setNow]=useState(()=>Date.now())
  const [loading,setLoading]=useState(true),[saving,setSaving]=useState(false),[error,setError]=useState<string|null>(null),[notice,setNotice]=useState<string|null>(null)

  const questions=useMemo(()=>payload?.sections.flatMap((section)=>section.questions.map((question)=>({...question,sectionTitle:section.title})))??[],[payload])
  const current=questions[currentIndex]??null
  const remaining=payload?Math.max(0,Math.ceil((new Date(payload.attempt.expires_at).getTime()-now)/1000)):0

  async function persist(
    question:AttemptQuestion,
    source=answersRef.current,
    revision=answerRevisionById.current[question.id]??0,
  ){
    const answer=source[question.id]??{selectedOptionIds:[],answerText:'',numericAnswer:''}
    const previous=saveQueueByQuestion.current.get(question.id)??Promise.resolve()
    const queued=previous.catch(()=>undefined).then(()=>saveAssessmentAnswer({
      questionId:question.id,
      selectedOptionIds:answer.selectedOptionIds,
      answerText:answer.answerText||null,
      numericAnswer:answer.numericAnswer===''?null:Number(answer.numericAnswer),
    }))
    saveQueueByQuestion.current.set(question.id,queued)
    try{
      await queued
      if((answerRevisionById.current[question.id]??0)===revision){
        dirtyQuestionIds.current.delete(question.id)
      }
    }finally{
      if(saveQueueByQuestion.current.get(question.id)===queued){
        saveQueueByQuestion.current.delete(question.id)
      }
    }
  }
  async function persistAll(source=answersRef.current){
    if(!payload)return
    const pendingIds=[...dirtyQuestionIds.current]
    if(!pendingIds.length)return
    const questionById=new Map(payload.sections.flatMap(section=>section.questions).map(question=>[question.id,question]))
    await Promise.all(pendingIds.map(id=>{
      const question=questionById.get(id)
      if(!question){
        dirtyQuestionIds.current.delete(id)
        return Promise.resolve()
      }
      return persist(question,source,answerRevisionById.current[id]??0)
    }))
  }
  async function finalize(attemptId:string){
    if(autoSubmitted.current)return
    autoSubmitted.current=true
    setSaving(true)
    try{
      await submitAssessmentAttempt(attemptId)
      const nextResult=await loadAssessmentResult(attemptId)
      setResult(nextResult)
      setPayload((currentPayload)=>currentPayload?{...currentPayload,attempt:{...currentPayload.attempt,status:nextResult.status as AssessmentAttemptPayload['attempt']['status']}}:currentPayload)
    }catch(e){setError(errorMessage(e));autoSubmitted.current=false}finally{setSaving(false)}
  }

  useEffect(()=>{
    if(!scheduleId)return
    let active=true
    if(resultAttemptId){
      void loadAssessmentResult(resultAttemptId).then((data)=>{if(active)setResult(data)}).catch((e)=>{if(active)setError(errorMessage(e))}).finally(()=>{if(active)setLoading(false)})
      return()=>{active=false}
    }
    void (practiceMode?startAssessmentPracticeAttempt(scheduleId):startAssessmentAttempt(scheduleId)).then(async(attemptId)=>{
      const data=await loadAssessmentAttempt(attemptId)
      if(!active)return
      setPayload(data)
      const restoredAnswers=Object.fromEntries(data.sections.flatMap((section)=>section.questions.map((q)=>[q.id,{
        selectedOptionIds:q.answer.selected_option_ids??[],
        answerText:q.answer.answer_text??'',
        numericAnswer:q.answer.numeric_answer?.toString()??'',
      }])))
      answersRef.current=restoredAnswers
      dirtyQuestionIds.current.clear()
      answerRevisionById.current={}
      saveQueueByQuestion.current.clear()
      setAnswers(restoredAnswers)
      try{const stored=window.localStorage.getItem('assessment-review:'+attemptId);setMarkedForReview(stored?JSON.parse(stored):{})}catch{setMarkedForReview({})}
      if(data.attempt.status!=='in_progress') setResult(await loadAssessmentResult(attemptId))
    }).catch((e)=>{if(active)setError(errorMessage(e))}).finally(()=>{if(active)setLoading(false)})
    return()=>{active=false}
  },[scheduleId,practiceMode,resultAttemptId])

  useEffect(()=>{
    if(!payload||payload.attempt.status!=='in_progress'||result||saving||!Object.keys(answers).length)return
    if(!dirtyQuestionIds.current.size)return
    const timer=window.setTimeout(()=>{void persistAll(answersRef.current).then(()=>{setNotice('All changed answers saved automatically.');setError(null)}).catch(e=>setError(errorMessage(e)))},800)
    return()=>window.clearTimeout(timer)
  },[answers,payload?.attempt.id,payload?.attempt.status,result,saving])

  useEffect(()=>{
    if(!payload)return
    try{window.localStorage.setItem('assessment-review:'+payload.attempt.id,JSON.stringify(markedForReview))}catch{/* Review markers remain available in component state. */}
  },[markedForReview,payload?.attempt.id])

  useEffect(()=>{
    if(!payload||payload.attempt.status!=='in_progress'||result)return
    const expiry=new Date(payload.attempt.expires_at).getTime()
    const timer=window.setInterval(()=>{
      const stamp=Date.now();setNow(stamp)
      const ms=expiry-stamp
      if(ms<=0){
        window.clearInterval(timer)
        setNotice('Time is up. Submitting your saved answers…')
        void persistAll(answersRef.current).catch((e)=>setError('Some final answer changes could not be saved. Submitting previously saved answers. '+errorMessage(e))).finally(()=>finalize(payload.attempt.id))
      }
    },250)
    return()=>window.clearInterval(timer)
  },[payload,result])

  useEffect(()=>{
    if(!payload||payload.attempt.status!=='in_progress'||result)return
    const warnBeforeLeaving=(event:BeforeUnloadEvent)=>{
      event.preventDefault()
      event.returnValue=''
    }
    window.addEventListener('beforeunload',warnBeforeLeaving)
    return()=>window.removeEventListener('beforeunload',warnBeforeLeaving)
  },[payload?.attempt.id,payload?.attempt.status,result])

  function updateAnswer(questionId:string,patch:Partial<LocalAnswer>){
    const current=answersRef.current[questionId]??{selectedOptionIds:[],answerText:'',numericAnswer:''}
    const next={...current,...patch}
    answersRef.current={...answersRef.current,[questionId]:next}
    answerRevisionById.current[questionId]=(answerRevisionById.current[questionId]??0)+1
    dirtyQuestionIds.current.add(questionId)
    setAnswers(currentAnswers=>({...currentAnswers,[questionId]:next}))
  }
  async function selectOption(question:AttemptQuestion,optionId:string,checked:boolean){
    const existing=answersRef.current[question.id]??{selectedOptionIds:[],answerText:'',numericAnswer:''}
    const selected=question.type==='single_choice'?[optionId]:checked?[...new Set([...existing.selectedOptionIds,optionId])]:existing.selectedOptionIds.filter((id)=>id!==optionId)
    const next={...existing,selectedOptionIds:selected}
    updateAnswer(question.id,next)
    const revision=answerRevisionById.current[question.id]??0
    try{await persist(question,answersRef.current,revision);setNotice('Answer saved.')}catch(e){setError(errorMessage(e))}
  }
  async function saveAndExit(){
    if(!payload)return
    if(!window.confirm('Save your answers and leave this test? You can resume it before the test closes.'))return
    setSaving(true);setError(null);setNotice(null)
    try{await persistAll(answersRef.current);navigate('/learn/'+batchId+'/tests')}catch(e){setError('Could not save every changed answer. Please retry before exiting. '+errorMessage(e))}finally{setSaving(false)}
  }
  function toggleReview(questionId:string){setMarkedForReview(current=>({...current,[questionId]:!current[questionId]}))}
  async function submit(){
    if(!payload||!window.confirm('Submit this test? You will not be able to change answers afterward.'))return
    setSaving(true);setError(null);autoSubmitted.current=true
    try{await persistAll(answersRef.current);await submitAssessmentAttempt(payload.attempt.id);setResult(await loadAssessmentResult(payload.attempt.id));setPayload({...payload,attempt:{...payload.attempt,status:'submitted'}})}catch(e){autoSubmitted.current=false;setError(errorMessage(e))}finally{setSaving(false)}
  }

  if(loading)return <div className="assessment-runner-loading">Preparing secure test attempt…</div>
  if(error&&!payload)return <section className="assessment-runner-error"><h1>Test unavailable</h1><p>{error}</p><Link className="button button-small" to={`/learn/${batchId}/tests`}>Back to tests</Link></section>

  if(result){
    const reviewQuestions=result.questions??[]
    const filteredReviewQuestions=reviewQuestions.filter((question)=>resultFilter==='all'||(resultFilter==='correct'&&question.is_correct)||(resultFilter==='incorrect'&&question.was_answered&&!question.is_correct)||(resultFilter==='unanswered'&&!question.was_answered))
    return <section className="assessment-result-page"><div className="assessment-result-shell"><BackLink className="learning-back-link" to={`/learn/${batchId}/tests`}>Tests</BackLink>{result.released?<><header className="assessment-result-hero"><span className="eyebrow">Result</span><h1>{payload?.attempt.title??'Test solutions'}</h1><div className="assessment-result-score"><strong>{result.score}</strong><span>/ {result.max_score}</span></div><div className="assessment-result-counts" aria-label="Filter result questions"><button type="button" className={resultFilter==='correct'?'is-active is-correct':'is-correct'} aria-pressed={resultFilter==='correct'} onClick={()=>setResultFilter(current=>current==='correct'?'all':'correct')}><strong>{result.correct_count}</strong> correct</button><button type="button" className={resultFilter==='incorrect'?'is-active is-incorrect':'is-incorrect'} aria-pressed={resultFilter==='incorrect'} onClick={()=>setResultFilter(current=>current==='incorrect'?'all':'incorrect')}><strong>{result.incorrect_count}</strong> incorrect</button><button type="button" className={resultFilter==='unanswered'?'is-active is-unanswered':'is-unanswered'} aria-pressed={resultFilter==='unanswered'} onClick={()=>setResultFilter(current=>current==='unanswered'?'all':'unanswered')}><strong>{result.unanswered_count}</strong> unanswered</button>{resultFilter!=='all'&&<button type="button" className="assessment-result-show-all" onClick={()=>setResultFilter('all')}>Show all</button>}</div></header><div className="assessment-review-list">{filteredReviewQuestions.length?filteredReviewQuestions.map((q)=><article key={q.id} className={`assessment-review-card ${q.is_correct?'is-correct':q.was_answered?'is-wrong':'is-unanswered'}`}><header className="assessment-review-card-header"><span className="assessment-review-number">Question {reviewQuestions.findIndex((item)=>item.id===q.id)+1}</span><span className="assessment-review-status">{q.is_correct?'Correct':q.was_answered?'Incorrect':'Unanswered'}</span><strong className="assessment-review-marks">{q.awarded_score} / {q.marks} marks</strong></header><div className="assessment-review-prompt"><MathContent content={q.prompt}/></div><QuestionVisuals visuals={q.visual_content??[]}/><div className="assessment-review-options">{q.options.map((option)=><div key={option.id} className={q.correct_option_ids.includes(option.id)?'is-answer':q.selected_option_ids.includes(option.id)?'is-selected':''}><MathContent content={option.text}/><small>{q.correct_option_ids.includes(option.id)?'Correct answer':q.selected_option_ids.includes(option.id)?'Your answer':''}</small></div>)}</div>{q.correct_answer_text&&<p className="assessment-review-answer">Expected answer: <strong><MathContent content={q.correct_answer_text}/></strong></p>}{q.correct_numeric_answer!==null&&<p className="assessment-review-answer">Correct answer: <strong>{q.correct_numeric_answer}</strong>{q.numeric_tolerance>0?` ± ${q.numeric_tolerance}`:''}</p>}{q.explanation&&<details className="assessment-review-explanation"><summary>View explanation</summary><div><MathContent content={q.explanation}/></div></details>}</article>):<div className="assessment-review-empty">No {resultFilter} questions in this attempt.</div>}</div></>:<div className="learning-empty-card"><h1>Test submitted</h1><p>Your responses are saved. Results will appear according to the release policy set for this test.</p></div>}</div></section>
  }

  if(!payload||!current)return null
  const local=answers[current.id]??{selectedOptionIds:[],answerText:'',numericAnswer:''}
  const answered=(q:AttemptQuestion)=>{const a=answers[q.id];return Boolean(a&&(a.selectedOptionIds.length||a.answerText.trim()||a.numericAnswer!==''))}
  return <section className="assessment-runner"><header className="assessment-runner-header"><div><span>{practiceMode?'Practice reattempt':'Statistics Lover Assessment'}</span><strong>{payload.attempt.title}</strong></div><div className={remaining<=300?'assessment-timer is-urgent':'assessment-timer'}>{formatTime(remaining)}</div></header>
    <div className="assessment-runner-body"><aside className="assessment-palette"><div><span>Attempt {payload.attempt.attempt_number}</span><strong>{questions.filter(answered).length}/{questions.length} answered</strong></div><div className="assessment-palette-grid">{questions.map((q,index)=><button key={q.id} aria-label={"Question "+(index+1)+(answered(q)?", answered":", unanswered")+(markedForReview[q.id]?", marked for review":"")} title={markedForReview[q.id]?"Marked for review":answered(q)?"Answered":"Not answered"} className={(index===currentIndex?"is-current ":"")+(answered(q)?"is-answered ":"")+(markedForReview[q.id]?"is-review":"")} onClick={()=>setCurrentIndex(index)}>{index+1}</button>)}</div><button type="button" className="assessment-exit-button" disabled={saving} onClick={()=>void saveAndExit()}>{saving?"Saving…":"Save & exit"}</button></aside>
      <main className="assessment-question-stage"><div className="assessment-question-meta"><span>{current.sectionTitle}</span><span>{current.marks} marks{current.negative_marks>0?` · -${current.negative_marks}`:''}</span></div><div className="assessment-question-lead"><span className="assessment-question-number">Q{currentIndex+1}.</span><MathContent className="assessment-question-prompt-content" content={current.prompt.trimStart()} fitDisplayMath/></div><QuestionVisuals visuals={current.visual_content??[]}/>
        {(current.type==='single_choice'||current.type==='multiple_choice')&&<div className="assessment-options">{current.options.map(option=><label key={option.id} className={local.selectedOptionIds.includes(option.id)?'is-selected':''}><input type={current.type==='single_choice'?'radio':'checkbox'} name={current.type==='single_choice'?current.id:undefined} checked={local.selectedOptionIds.includes(option.id)} disabled={saving} onChange={(e)=>void selectOption(current,option.id,e.target.checked)}/><span><RichContent inline content={option.text}/></span></label>)}</div>}
        {current.type==='numeric'&&<label className="assessment-text-answer"><span>Numeric answer</span><input type="number" step="any" disabled={saving} value={local.numericAnswer} onChange={(e)=>updateAnswer(current.id,{numericAnswer:e.target.value})} onBlur={()=>void persist(current).catch((e)=>setError(errorMessage(e)))}/></label>}
        {current.type==='short_text'&&<label className="assessment-text-answer"><span>Your answer</span><textarea rows={5} maxLength={5000} disabled={saving} value={local.answerText} onChange={(e)=>updateAnswer(current.id,{answerText:e.target.value})} onBlur={()=>void persist(current).catch((e)=>setError(errorMessage(e)))}/></label>}
        {error&&<div className="admin-alert admin-alert-error">{error}</div>}{notice&&<small className="assessment-save-note">{notice}</small>}
        <div className="assessment-question-actions"><button type="button" className="button button-small button-secondary" disabled={saving} onClick={()=>toggleReview(current.id)}>{markedForReview[current.id]?"Unmark review":"Mark for review"}</button><button className="button button-small button-secondary" disabled={saving||currentIndex===0} onClick={()=>setCurrentIndex((i)=>Math.max(0,i-1))}>Previous</button>{currentIndex<questions.length-1?<button className="button button-small" disabled={saving} onClick={()=>{setCurrentIndex((i)=>Math.min(questions.length-1,i+1));window.scrollTo({top:0,behavior:'smooth'})}}>Next</button>:<button className="button button-small" disabled={saving} onClick={()=>void submit()}>{saving?"Submitting…":"Submit test"}</button>}</div>
      </main></div></section>
}
