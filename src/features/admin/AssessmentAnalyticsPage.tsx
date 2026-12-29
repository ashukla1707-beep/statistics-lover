import { useEffect,useState } from 'react'
import { BackLink } from '../../components/ui/BackLink'
import { ScoreTrendChart } from '../../components/charts/ScoreTrendChart'
import { MathContent } from '../../components/math/MathContent'
import { QuestionVisuals } from '../../components/QuestionVisuals'
import '../../styles/score-trend-chart.css'
import { listManagedBatches,listManagedCourses,type ManagedBatch,type ManagedCourse } from './academicAdminService'
import { AdminSubnav } from './AdminSubnav'
import '../../styles/assessment-analytics.css'
import { calculateResponseAccuracy,loadAssessmentBatchAnalytics,loadAssessmentTestAnalytics,type BatchAssessmentAnalytics,type TestAnalytics } from './assessmentAnalyticsService'
import { listManagedTests,type ManagedTest } from './testBuilderService'

const errorMessage=(e:unknown)=>e instanceof Error?e.message:'Unable to load analytics.'
const humanize=(v:string)=>v.replaceAll('_',' ').replace(/\b\w/g,(letter)=>letter.toUpperCase())
const pct=(value:number)=>`${Math.round(value*10)/10}%`
const pctOrNone=(value:number|null)=>value===null?'No answers yet':pct(value)
const widthFor=(value:number|null)=>`${Math.max(0,Math.min(100,value??0))}% `.trim()

export function AssessmentAnalyticsPage({teacherMode=false}:{teacherMode?:boolean}){
  const [courses,setCourses]=useState<ManagedCourse[]>([]),[batches,setBatches]=useState<ManagedBatch[]>([]),[tests,setTests]=useState<ManagedTest[]>([])
  const [courseId,setCourseId]=useState(''),[batchId,setBatchId]=useState(''),[testId,setTestId]=useState('')
  const [analytics,setAnalytics]=useState<TestAnalytics|null>(null),[batchAnalytics,setBatchAnalytics]=useState<Array<{test:ManagedTest;analytics:TestAnalytics}>>([]),[batchOverview,setBatchOverview]=useState<BatchAssessmentAnalytics|null>(null),[loading,setLoading]=useState(true),[error,setError]=useState<string|null>(null)

  async function chooseTest(id:string,known=tests){
    setTests(known);setTestId(id);setAnalytics(null);setError(null)
    if(!id)return
    setAnalytics(await loadAssessmentTestAnalytics(id))
  }
  async function chooseBatch(id:string,known=batches){
    setBatches(known);setBatchId(id);setTestId('');setAnalytics(null);setBatchAnalytics([]);setBatchOverview(null)
    if(!id){setTests([]);return}
    const [rows,overview]=await Promise.all([listManagedTests(id),loadAssessmentBatchAnalytics(id)])
    setTests(rows);setBatchOverview(overview)
    const summaries=await Promise.all(rows.map(async test=>{try{return {test,analytics:await loadAssessmentTestAnalytics(test.id)}}catch{return null}}))
    setBatchAnalytics(summaries.filter((item):item is {test:ManagedTest;analytics:TestAnalytics}=>item!==null))
    if(rows[0])await chooseTest(rows[0].id,rows)
  }
  async function chooseCourse(id:string,known=courses){
    setCourses(known);setCourseId(id);setBatchId('');setTestId('');setTests([]);setAnalytics(null);setBatchOverview(null)
    if(!id){setBatches([]);return}
    const rows=await listManagedBatches(id);setBatches(rows);if(rows[0])await chooseBatch(rows[0].id,rows)
  }

  useEffect(()=>{let active=true;void listManagedCourses().then(async rows=>{if(!active)return;setCourses(rows);if(rows[0])await chooseCourse(rows[0].id,rows)}).catch(e=>active&&setError(errorMessage(e))).finally(()=>active&&setLoading(false));return()=>{active=false}},[])

  const selectedTest=tests.find((test)=>test.id===testId)??null
  const trendAttempts=analytics?[...analytics.recentAttempts].reverse().slice(-8):[]
  const trendPoints=trendAttempts.map((attempt)=>({label:'Attempt '+attempt.attemptNumber,percentage:attempt.percentage}))
  const questionTypes=analytics?Object.values(analytics.questions.reduce<Record<string,{type:string;questions:number;correct:number;answered:number}>>((groups,q)=>{
    const group=groups[q.type]??{type:q.type,questions:0,correct:0,answered:0}
    group.questions+=1;group.correct+=q.correct;group.answered+=q.answered;groups[q.type]=group;return groups
  },{})).map(group=>({...group,accuracy:calculateResponseAccuracy(group.correct,group.answered)})).sort((a,b)=>(a.accuracy??101)-(b.accuracy??101)):[]
  const rankedQuestions=analytics?[...analytics.questions].filter(q=>q.answered>0&&q.accuracyPercentage!==null).sort((a,b)=>(a.accuracyPercentage??101)-(b.accuracyPercentage??101)):[]
  const studentTrends=analytics?Object.values(analytics.recentAttempts.reduce<Record<string,{studentId:string;name:string;email:string|null;attempts:typeof analytics.recentAttempts}>>((groups,attempt)=>{
    const group=groups[attempt.studentId]??{studentId:attempt.studentId,name:attempt.fullName||attempt.email||'Student',email:attempt.email,attempts:[]}
    group.attempts.push(attempt);groups[attempt.studentId]=group;return groups
  },{})).map(group=>{
    const ordered=[...group.attempts].sort((a,b)=>new Date(a.submittedAt??0).getTime()-new Date(b.submittedAt??0).getTime())
    const first=ordered[0],last=ordered[ordered.length-1]
    return {...group,attemptCount:ordered.length,latest:last.percentage,change:ordered.length>1?last.percentage-first.percentage:null}
  }).sort((a,b)=>a.latest-b.latest):[]
  const needsAttention=Boolean(analytics&&(analytics.summary.averagePercentage<50||rankedQuestions.some(q=>(q.accuracyPercentage??100)<40)))
  const batchAttemptCount=batchOverview?.summary.attemptCount??0
  const batchStudentCount=batchOverview?.summary.studentCount??0
  const batchAverage=batchOverview?.summary.averagePercentage??0
  const batchLatestAverage=batchOverview?.summary.latestStudentAveragePercentage??0
  const batchCategories=batchOverview?.categories??[]
  const batchTestAlerts=batchAnalytics.filter(item=>item.analytics.summary.attemptCount>0&&(item.analytics.summary.averagePercentage<50||item.analytics.questions.some(q=>q.answered>0&&(q.accuracyPercentage??100)<40)))

  return <section className="admin-page assessment-analytics-page"><div className="container admin-shell">
    {teacherMode?<div className="teacher-mode-nav"><BackLink to="/teacher">Teacher workspace</BackLink><span>Assignment-scoped analytics</span></div>:<AdminSubnav active="analytics"/>}
    <header className="admin-page-heading"><div><span className="eyebrow">Assessment intelligence</span><h1>Performance Analytics</h1><p>Review test performance from finalized attempt snapshots, including question accuracy and recent student attempts.</p></div></header>
    {error&&<div className="admin-alert admin-alert-error">{error}</div>}
    <div className="assessment-analytics-context">
      <label className="form-field"><span>Course</span><select value={courseId} disabled={loading||!courses.length} onChange={e=>void chooseCourse(e.target.value)}>{courses.map(c=><option key={c.id} value={c.id}>{c.title}</option>)}</select></label>
      <label className="form-field"><span>Batch</span><select value={batchId} disabled={!batches.length} onChange={e=>void chooseBatch(e.target.value)}>{batches.map(b=><option key={b.id} value={b.id}>{b.title}</option>)}</select></label>
      <label className="form-field"><span>Test</span><select value={testId} disabled={!tests.length} onChange={e=>void chooseTest(e.target.value)}>{tests.map(t=><option key={t.id} value={t.id}>{t.title}</option>)}</select></label>
    </div>
    {batchId&&<section className="batch-analytics-overview">
      <div className="admin-panel-heading compact"><div><span>Batch overview</span><h2>All tests performance</h2></div></div>
      {!batchOverview||batchAttemptCount===0?<p className="admin-empty">No finalized scored test attempts are available in this batch yet.</p>:<>
        <div className="assessment-kpi-grid">
          <article><span>Scored attempts</span><strong>{batchAttemptCount}</strong><small>{batchOverview.summary.scheduledAttemptCount} scheduled · {batchOverview.summary.practiceAttemptCount} practice</small></article>
          <article><span>Average score</span><strong>{pct(batchAverage)}</strong><small>All attempts · latest per student/test {pct(batchLatestAverage)}</small></article>
          <article><span>Unique students</span><strong>{batchStudentCount}</strong><small>De-duplicated across the full batch</small></article>
          <article><span>Tests to review</span><strong>{batchTestAlerts.length}</strong><small>Below 50% average or a question below 40%</small></article>
        </div>
        <p className="assessment-analytics-note batch-analytics-scope-note">Across {batchOverview.summary.testsWithResults} tests with scored results. The latest-score average uses one latest scored attempt per student per test, so repeated practice attempts do not dominate that comparison.</p>
        <section className="admin-panel batch-subject-panel"><div className="admin-panel-heading compact"><div><span>Learning breakdown</span><h2>Performance by subject and test section</h2></div></div>
          {!batchCategories.length?<p className="admin-empty">Subject and section metadata is not available on the scored question snapshots.</p>:<>
            <div className="assessment-type-grid">{batchCategories.map(category=><article key={category.categoryId}>
              <span>{category.categoryType==='subject'?'Subject':'Test section'}</span>
              <strong>{category.categoryTitle}</strong>
              <b>{pctOrNone(category.accuracyPercentage)}</b>
              <small>{category.questions} unique questions · {category.responses} responses · {category.answered} answered</small>
              {category.accuracyPercentage!==null&&<div><i style={{width:widthFor(category.accuracyPercentage)}}/></div>}
            </article>)}</div>
            <p className="assessment-analytics-note">Question-bank subjects are used only when they belong to this batch. Otherwise, results are grouped under the test and section rather than being attributed to an unrelated subject.</p>
          </>}
        </section>
        <section className="admin-panel batch-test-alerts"><div className="admin-panel-heading compact"><div><span>Teacher action list</span><h2>Tests needing attention</h2></div></div>
          {!batchTestAlerts.length?<p className="admin-empty">No test-level alerts based on the current thresholds.</p>:batchTestAlerts.map(item=><article key={item.test.id}><strong>{item.test.title}</strong><span>{pct(item.analytics.summary.averagePercentage)} average · {item.analytics.summary.attemptCount} attempts</span><small>{item.analytics.questions.filter(q=>q.answered>0&&(q.accuracyPercentage??100)<40).length} question(s) below 40% accuracy{item.analytics.summary.attemptCount<5?' · early signal (small sample)':''}</small></article>)}
        </section>
      </>}
    </section>}
    {!selectedTest&&<div className="learning-empty-card"><h2>Select a test</h2><p>Analytics appear after students submit scored attempts.</p></div>}
    {selectedTest&&analytics&&<>
      <section className="assessment-kpi-grid">
        <article><span>Attempts</span><strong>{analytics.summary.attemptCount}</strong><small>{analytics.summary.studentCount} unique students · {analytics.summary.scheduledAttemptCount} scheduled / {analytics.summary.practiceAttemptCount} practice</small></article>
        <article><span>Average</span><strong>{pct(analytics.summary.averagePercentage)}</strong><small>All attempts · latest per student {pct(analytics.summary.latestStudentAveragePercentage)}</small></article>
        <article><span>Highest</span><strong>{pct(analytics.summary.highestPercentage)}</strong><small>Best attempt</small></article>
        <article><span>Lowest</span><strong>{pct(analytics.summary.lowestPercentage)}</strong><small>Lowest scored attempt</small></article>
      </section>
      {trendPoints.length>0&&<section className="admin-panel analytics-trend-panel"><div className="admin-panel-heading compact"><div><span>Progress over time</span><h2>Recent score trend</h2></div></div><ScoreTrendChart points={trendPoints} description={'Last '+trendPoints.length+' scored attempts, shown oldest to newest. The chart uses the recent-attempt sample.'}/></section>}
      <section className="assessment-insight-grid">
        <article className={needsAttention?'assessment-insight-card is-warning':'assessment-insight-card'}>
          <span>Teacher attention</span><strong>{needsAttention?'Review recommended':'No major alert'}</strong>
          <p>{analytics.summary.averagePercentage<50?'All-attempt average is below 50%. ':''}{rankedQuestions.filter(q=>(q.accuracyPercentage??100)<40).length?rankedQuestions.filter(q=>(q.accuracyPercentage??100)<40).length+' answered question(s) have under 40% accuracy. ':'No answered question has fallen below the 40% accuracy threshold.'}</p>
        </article>
        <article className="assessment-insight-card"><span>Question coverage</span><strong>{analytics.questions.length} analysed</strong><p>Question-level results are based on scored attempts. Accuracy uses answered responses as its denominator.</p></article>
      </section>
      <section className="assessment-question-highlights">
        <article className="admin-panel">
          <div className="admin-panel-heading compact"><div><span>Needs reinforcement</span><h2>Lowest accuracy</h2></div></div>
          {!rankedQuestions.length?<p className="admin-empty">No answered question data yet.</p>:rankedQuestions.slice(0,3).map(q=><div className="assessment-highlight-row" key={q.questionId}><strong>{q.sectionTitle} · Q{q.questionPosition+1}</strong><span>{pctOrNone(q.accuracyPercentage)} accuracy</span></div>)}
        </article>
        <article className="admin-panel">
          <div className="admin-panel-heading compact"><div><span>Strong understanding</span><h2>Highest accuracy</h2></div></div>
          {!rankedQuestions.length?<p className="admin-empty">No answered question data yet.</p>:[...rankedQuestions].reverse().slice(0,3).map(q=><div className="assessment-highlight-row" key={q.questionId}><strong>{q.sectionTitle} · Q{q.questionPosition+1}</strong><span>{pctOrNone(q.accuracyPercentage)} accuracy</span></div>)}
        </article>
      </section>
      <section className="admin-panel analytics-type-panel">
        <div className="admin-panel-heading compact"><div><span>Question type comparison</span><h2>Performance by question type</h2></div></div>
        {!questionTypes.length?<p className="admin-empty">No question-type data yet.</p>:<div className="assessment-type-grid">{questionTypes.map(group=><article key={group.type}><span>{humanize(group.type)}</span><strong>{pctOrNone(group.accuracy)}</strong><small>{group.questions} questions · {group.answered} answered responses</small>{group.accuracy!==null&&<div><i style={{width:widthFor(group.accuracy)}}/></div>}</article>)}</div>}
      </section>
      <section className="admin-panel analytics-student-trends">
        <div className="admin-panel-heading compact"><div><span>Student improvement</span><h2>Individual score movement</h2></div></div>
        {!studentTrends.length?<p className="admin-empty">No student attempt history yet.</p>:<div className="assessment-student-table"><div className="assessment-student-table-head"><span>Student</span><span>Attempts sampled</span><span>Latest score</span><span>Change</span></div>{studentTrends.map(student=><article key={student.studentId}><div><strong>{student.name}</strong><small>{student.email||'Student account'}</small></div><span>{student.attemptCount}</span><strong>{pct(student.latest)}</strong><span className={student.change===null?'':student.change>=0?'is-positive':'is-negative'}>{student.change===null?'—':(student.change>0?'+':'')+Math.round(student.change*10)/10+' pp'}</span></article>)}</div>}
        <p className="assessment-analytics-note">Student trends use the recent-attempt sample returned by the analytics service (up to 50 attempts), not a complete lifetime history.</p>
      </section>
      <section className="admin-panel analytics-question-panel"><div className="admin-panel-heading compact"><div><span>Question analysis</span><h2>{selectedTest.title}</h2><p>Questions are collapsed for scanning. Expand a row to read the full mathematical prompt and view its diagrams.</p></div></div>
        {!analytics.questions.length?<p className="admin-empty">No scored question data yet.</p>:<div className="analytics-question-list">{analytics.questions.map((q)=><details className="analytics-question-item" key={q.questionId+'-'+q.sectionPosition+'-'+q.questionPosition}>
          <summary className="analytics-question-summary">
            <div className="analytics-question-summary-title"><span>{q.sectionTitle} · Q{q.questionPosition+1}</span><strong>{humanize(q.type)}</strong></div>
            <div className="analytics-question-summary-metric"><strong>{pctOrNone(q.accuracyPercentage)}</strong><small>{q.correct}/{q.answered} correct · {q.answered}/{q.attempts} answered</small></div>
            <span className="analytics-question-disclosure" aria-hidden="true">⌄</span>
          </summary>
          <div className="analytics-question-expanded">
            <MathContent content={q.prompt.trimStart()} fitDisplayMath/>
            <QuestionVisuals visuals={q.visualContent} compact/>
            <div className="analytics-question-response-stats">
              <span>{q.correct} correct</span><span>{q.answered} answered</span><span>{q.attempts-q.answered} unanswered</span>
              <span>Average awarded: {q.averageAwarded} / {q.marks} marks</span>
            </div>
          </div>
        </details>)}</div>}
        <p className="assessment-analytics-note">Accuracy is calculated only from answered responses. Questions with no answers are shown as “No answers yet”, not 0% accuracy.</p>
      </section>
      <section className="admin-panel analytics-attempt-panel"><div className="admin-panel-heading compact"><div><span>Recent attempts</span><h2>Student performance</h2><p>Latest 50 scored attempts at most; summary counts above cover the full test history.</p></div></div>
        {!analytics.recentAttempts.length?<p className="admin-empty">No scored attempts yet.</p>:<div className="analytics-attempt-list">{analytics.recentAttempts.map(a=><article key={a.attemptId}><div><strong>{a.fullName||a.email||'Student'}</strong><small>{a.email} · Attempt {a.attemptNumber}{a.submittedAt?` · ${new Date(a.submittedAt).toLocaleString()}`:''}</small></div><div><strong>{a.score} / {a.maxScore}</strong><span>{pct(a.percentage)}</span></div></article>)}</div>}
      </section>
    </>}
  </div></section>
}
