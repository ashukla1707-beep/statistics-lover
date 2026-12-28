import { useEffect,useState } from 'react'
import { Link,useParams } from 'react-router-dom'
import { BackLink } from '../../components/ui/BackLink'
import { useAuth } from '../auth'
import { loadStudentCourseEnrollments,type StudentCourseEnrollment } from './courseService'
import { loadMyAssessmentSchedules,type StudentTestSchedule } from '../admin/testScheduleService'
import { listMyScheduleAttempts,type StudentScheduleAttempt } from './assessmentAttemptService'

const errorMessage=(e:unknown)=>e instanceof Error?e.message:'Unable to load tests.'
export function StudentTestsPage(){
  const {batchId=''}=useParams();const {identity}=useAuth()
  const [enrollment,setEnrollment]=useState<StudentCourseEnrollment|null>(null),[tests,setTests]=useState<StudentTestSchedule[]>([])
  const [attempts,setAttempts]=useState<Record<string,StudentScheduleAttempt[]>>({})
  const [loading,setLoading]=useState(true),[error,setError]=useState<string|null>(null)
  const [currentTime,setCurrentTime]=useState(()=>Date.now())
  useEffect(()=>{const timer=window.setInterval(()=>setCurrentTime(Date.now()),30000);return()=>window.clearInterval(timer)},[])
  useEffect(()=>{
    if(!identity?.userId||!batchId)return
    let active=true
    void Promise.all([loadStudentCourseEnrollments(identity.userId),loadMyAssessmentSchedules(batchId)]).then(async([enrollments,rows])=>{
      if(!active)return
      const found=enrollments.find(x=>x.batch.id===batchId)??null
      if(!found)throw new Error('This batch is not assigned to your account.')
      const history=await Promise.all(rows.map(async row=>[row.scheduleId,await listMyScheduleAttempts(row.scheduleId)] as const))
      if(!active)return
      setEnrollment(found);setTests(rows);setAttempts(Object.fromEntries(history))
    }).catch(e=>{if(active)setError(errorMessage(e))}).finally(()=>{if(active)setLoading(false)})
    return()=>{active=false}
  },[batchId,identity?.userId])
  if(loading)return <div className="auth-state">Loading tests…</div>
  return <section className="student-tests-page"><div className="container student-tests-shell">
    <BackLink className="learning-back-link" to={`/learn/${batchId}`}>Learning space</BackLink>
    <header className="student-tests-hero"><span className="eyebrow">Assessments & practice</span><h1>Practice Tests</h1><p>{enrollment?.course.title} · {enrollment?.batch.title}</p></header>
    {error&&<div className="admin-alert admin-alert-error">{error}</div>}
    {!tests.length?<div className="learning-empty-card"><h2>No tests available</h2><p>Scheduled tests and completed tests will appear here.</p></div>:<div className="student-test-list">{tests.map(test=>{
      const opensAt=new Date(test.opensAt).getTime(),closesAt=new Date(test.closesAt).getTime()
      const upcoming=currentTime<opensAt,closed=currentTime>=closesAt,open=!upcoming&&!closed
      const history=attempts[test.scheduleId]??[]
      const activeAttempt=history.find(a=>a.status==='in_progress')
      const latest=history[0]
      return <article className="student-test-card" key={test.scheduleId}>
        <div><span className={open?'student-test-state is-open':'student-test-state'}>{upcoming?'Upcoming':closed?'Practice available':'Open'}</span><h2>{test.title}</h2>{test.description&&<p>{test.description}</p>}</div>
        <div className="student-test-meta"><span>Opens {new Date(test.opensAt).toLocaleString()}</span><span>Closes {new Date(test.closesAt).toLocaleString()}</span>{test.durationMinutes&&<span>{test.durationMinutes} min per attempt</span>}</div>
        {closed?<div className="student-practice-actions">
          <p>{history.length? `${history.length} attempt${history.length===1?'':'s'} completed`:'Scheduled window closed. Start practising this test.'}</p>
          <Link className="button button-small" to={`/learn/${batchId}/test/${test.scheduleId}`}>Reattempt</Link>
          {latest?.resultReleased&&<Link className="button button-small button-secondary" to={`/learn/${batchId}/test/${test.scheduleId}?attempt=${latest.attemptId}`}>View latest result & explanation</Link>}
        </div>:open?<Link className="button button-small" to={`/learn/${batchId}/test/${test.scheduleId}`}>{activeAttempt?'Resume test':history.length?'Continue test':'Start test'}</Link>:<button className="button button-small" disabled>Not open yet</button>}
        {history.length>0&&<div className="student-test-attempt-history"><strong>Attempt history</strong>{history.map(attempt=><div key={attempt.attemptId}><span>Attempt {attempt.attemptNumber} · {attempt.status}</span><span>{attempt.score!==null&&attempt.maxScore!==null?`${attempt.score} / ${attempt.maxScore}`:'Result pending'}</span>{attempt.resultReleased?<Link to={`/learn/${batchId}/test/${test.scheduleId}?attempt=${attempt.attemptId}`}>Review answers</Link>:<small>Review available after test closes</small>}</div>)}</div>}
      </article>
    })}</div>}
  </div></section>
}
