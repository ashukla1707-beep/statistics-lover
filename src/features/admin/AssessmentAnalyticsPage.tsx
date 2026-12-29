import { useEffect,useMemo,useState } from 'react'
import { BackLink } from '../../components/ui/BackLink'
import { ScoreTrendChart } from '../../components/charts/ScoreTrendChart'
import { MathContent } from '../../components/math/MathContent'
import { QuestionVisuals } from '../../components/QuestionVisuals'
import '../../styles/score-trend-chart.css'
import { listManagedBatches,listManagedCourses,type ManagedBatch,type ManagedCourse } from './academicAdminService'
import { AdminSubnav } from './AdminSubnav'
import '../../styles/assessment-analytics.css'
import {
  calculateResponseAccuracy,
  loadAdminAssessmentAnalyticsDashboard,
  loadAdminAssessmentStudentDetail,
  loadAdminAssessmentTestAnalytics,
  type AdminAssessmentAnalyticsFilters,
  type AdminAssessmentAnalyticsDashboard,
  type AdminAssessmentStudentDetail,
  type AdminAssessmentStudentRow,
  type TestAnalytics,
} from './assessmentAnalyticsService'
import { listManagedTests,type ManagedTest } from './testBuilderService'

const errorMessage=(e:unknown)=>e instanceof Error?e.message:'Unable to load analytics.'
const humanize=(v:string)=>v.replaceAll('_',' ').replace(/\b\w/g,(letter)=>letter.toUpperCase())
const pct=(value:number)=>String(Math.round(value*10)/10)+'%'
const pctOrNone=(value:number|null)=>value===null?'No answers yet':pct(value)
const widthFor=(value:number|null)=>String(Math.max(0,Math.min(100,value??0)))+'%'
const dateText=(value:string|null)=>value?new Date(value).toLocaleDateString():'—'
const signedPoints=(value:number|null)=>value===null?'—':(value>0?'+':'')+String(Math.round(value*10)/10)+' pp'

function csvCell(value:unknown):string{
  const raw=String(value??'')
  const safe=/^[=+\-@\t\r]/.test(raw)?"'"+raw:raw
  return '"'+safe.replaceAll('"','""')+'"'
}
function downloadCsv(fileName:string,headers:string[],rows:unknown[][]){
  const csv='\uFEFF'+[headers,...rows].map(row=>row.map(csvCell).join(',')).join('\r\n')
  const blob=new Blob([csv],{type:'text/csv;charset=utf-8;'})
  const url=URL.createObjectURL(blob)
  const anchor=document.createElement('a')
  anchor.href=url
  anchor.download=fileName
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(()=>URL.revokeObjectURL(url),1000)
}
function exportStudentRows(rows:AdminAssessmentStudentRow[],suffix='students'){
  downloadCsv('statistics-lover-'+suffix+'-'+new Date().toISOString().slice(0,10)+'.csv',
    ['Rank','Student','Email','Scored attempts','Average %','Latest %','Previous %','Change (pp)','Status','Latest test','Last attempt'],
    rows.map(row=>[row.rank,row.fullName||'Student',row.email,row.attemptCount,row.averagePercentage,row.latestPercentage,row.previousPercentage,row.changePercentagePoints,row.status,row.latestTestTitle,row.lastAttemptAt]))
}

export function AssessmentAnalyticsPage({teacherMode=false}:{teacherMode?:boolean}){
  const [courses,setCourses]=useState<ManagedCourse[]>([])
  const [batches,setBatches]=useState<ManagedBatch[]>([])
  const [tests,setTests]=useState<ManagedTest[]>([])
  const [courseId,setCourseId]=useState('')
  const [batchId,setBatchId]=useState('')
  const [testId,setTestId]=useState('')
  const [analytics,setAnalytics]=useState<TestAnalytics|null>(null)
  const [dashboard,setDashboard]=useState<AdminAssessmentAnalyticsDashboard|null>(null)
  const [studentDetail,setStudentDetail]=useState<AdminAssessmentStudentDetail|null>(null)
  const [selectedStudentId,setSelectedStudentId]=useState('')
  const [studentSearch,setStudentSearch]=useState('')
  const [filters,setFilters]=useState<AdminAssessmentAnalyticsFilters>({dateFrom:'',dateTo:'',attemptType:'all'})
  const [loading,setLoading]=useState(true)
  const [dashboardLoading,setDashboardLoading]=useState(true)
  const [testAnalyticsLoading,setTestAnalyticsLoading]=useState(true)
  const [studentLoading,setStudentLoading]=useState(false)
  const [error,setError]=useState<string|null>(null)
  const [dashboardError,setDashboardError]=useState<string|null>(null)
  const [studentError,setStudentError]=useState<string|null>(null)

  async function chooseBatch(id:string,known=batches){
    setBatches(known)
    setBatchId(id)
    setDashboardLoading(Boolean(id))
    setDashboardError(null)
    setTestAnalyticsLoading(Boolean(id))
    setError(null)
    setStudentLoading(false)
    setStudentError(null)
    setTestId('')
    setAnalytics(null)
    setDashboard(null)
    setStudentDetail(null)
    setSelectedStudentId('')
    setStudentSearch('')
    if(!id){setTests([]);setDashboardLoading(false);setTestAnalyticsLoading(false);return}
    try{
      const rows=await listManagedTests(id)
      setTests(rows)
      if(rows[0])setTestId(rows[0].id)
    }catch(e){setError(errorMessage(e))}
  }

  async function chooseCourse(id:string,known=courses){
    setCourses(known)
    setCourseId(id)
    setBatchId('')
    setDashboardLoading(false)
    setDashboardError(null)
    setTestAnalyticsLoading(false)
    setError(null)
    setStudentLoading(false)
    setStudentError(null)
    setTests([])
    setTestId('')
    setAnalytics(null)
    setDashboard(null)
    setStudentDetail(null)
    setSelectedStudentId('')
    if(!id){setBatches([]);return}
    try{
      const rows=await listManagedBatches(id)
      setBatches(rows)
      if(rows[0])await chooseBatch(rows[0].id,rows)
    }catch(e){setError(errorMessage(e))}
  }

  function chooseTest(id:string){
    setTestId(id)
    setAnalytics(null)
    setTestAnalyticsLoading(Boolean(id))
    setError(null)
  }

  useEffect(()=>{
    let active=true
    async function initialize(){
      try{
        const courseRows=await listManagedCourses()
        if(!active)return
        setCourses(courseRows)
        const firstCourse=courseRows[0]
        if(!firstCourse)return
        setCourseId(firstCourse.id)
        const batchRows=await listManagedBatches(firstCourse.id)
        if(!active)return
        setBatches(batchRows)
        const firstBatch=batchRows[0]
        if(!firstBatch)return
        setBatchId(firstBatch.id)
        const testRows=await listManagedTests(firstBatch.id)
        if(!active)return
        setTests(testRows)
        if(testRows[0])setTestId(testRows[0].id)
      }catch(e){if(active)setError(errorMessage(e))}
      finally{if(active)setLoading(false)}
    }
    void initialize()
    return()=>{active=false}
  },[])

  useEffect(()=>{
    if(!batchId)return
    let active=true
    void loadAdminAssessmentAnalyticsDashboard(batchId,filters)
      .then(data=>{if(active)setDashboard(data)})
      .catch(e=>{if(active){setDashboard(null);setDashboardError(errorMessage(e))}})
      .finally(()=>{if(active)setDashboardLoading(false)})
    return()=>{active=false}
  },[batchId,filters])

  useEffect(()=>{
    if(!testId)return
    let active=true
    void loadAdminAssessmentTestAnalytics(testId,filters)
      .then(data=>{if(active)setAnalytics(data)})
      .catch(e=>{if(active){setAnalytics(null);setError(errorMessage(e))}})
      .finally(()=>{if(active)setTestAnalyticsLoading(false)})
    return()=>{active=false}
  },[testId,filters])

  useEffect(()=>{
    if(!batchId||!selectedStudentId)return
    let active=true
    void loadAdminAssessmentStudentDetail(batchId,selectedStudentId,filters)
      .then(data=>{if(active)setStudentDetail(data)})
      .catch(e=>{if(active){setStudentDetail(null);setStudentError(errorMessage(e))}})
      .finally(()=>{if(active)setStudentLoading(false)})
    return()=>{active=false}
  },[batchId,selectedStudentId,filters])

  const selectedTest=tests.find(test=>test.id===testId)??null
  const visibleStudents=useMemo(()=>{
    const rows=dashboard?.students??[]
    const term=studentSearch.trim().toLocaleLowerCase()
    if(!term)return rows
    return rows.filter(student=>
      (student.fullName??'').toLocaleLowerCase().includes(term)
      ||(student.email??'').toLocaleLowerCase().includes(term)
      ||(student.latestTestTitle??'').toLocaleLowerCase().includes(term))
  },[dashboard,studentSearch])
  const trendPoints=dashboard?.trend.map(point=>({label:point.label,percentage:point.averagePercentage}))??[]
  const testTrendPoints=analytics?[...analytics.recentAttempts].reverse().slice(-8).map(attempt=>({label:'Attempt '+attempt.attemptNumber,percentage:attempt.percentage})):[]
  const questionTypes=analytics?Object.values(analytics.questions.reduce<Record<string,{type:string;questions:number;correct:number;answered:number}>>((groups,question)=>{
    const group=groups[question.type]??{type:question.type,questions:0,correct:0,answered:0}
    group.questions+=1
    group.correct+=question.correct
    group.answered+=question.answered
    groups[question.type]=group
    return groups
  },{})).map(group=>({...group,accuracy:calculateResponseAccuracy(group.correct,group.answered)})).sort((a,b)=>(a.accuracy??101)-(b.accuracy??101)):[]
  const rankedQuestions=analytics?[...analytics.questions].filter(question=>question.answered>0&&question.accuracyPercentage!==null).sort((a,b)=>(a.accuracyPercentage??101)-(b.accuracyPercentage??101)):[]
  const needsAttention=Boolean(analytics&&(analytics.summary.averagePercentage<50||rankedQuestions.some(question=>(question.accuracyPercentage??100)<40)))
  const studentCount=dashboard?.summary.studentCount??0

  function updateFilter<K extends keyof AdminAssessmentAnalyticsFilters>(key:K,value:AdminAssessmentAnalyticsFilters[K]){
    setDashboard(null)
    setDashboardLoading(Boolean(batchId))
    setDashboardError(null)
    setAnalytics(null)
    setTestAnalyticsLoading(Boolean(testId))
    setError(null)
    setStudentDetail(null)
    setStudentLoading(Boolean(batchId&&selectedStudentId))
    setStudentError(null)
    setFilters(current=>({...current,[key]:value}))
  }
  function exportStudents(){if(dashboard)exportStudentRows(dashboard.students)}
  function exportTests(){
    if(!dashboard)return
    downloadCsv('statistics-lover-test-comparison-'+new Date().toISOString().slice(0,10)+'.csv',
      ['Rank','Test','Attempts','Students','Average %','Latest-per-student average %','Scheduled attempts','Practice attempts','Highest %','Lowest %'],
      dashboard.testComparison.map(test=>[test.rank,test.testTitle,test.attemptCount,test.studentCount,test.averagePercentage,test.latestStudentAveragePercentage,test.scheduledAttemptCount,test.practiceAttemptCount,test.highestPercentage,test.lowestPercentage]))
  }
  function exportStudentDetail(){
    if(!studentDetail)return
    const attempts=studentDetail.attempts.map(attempt=>[attempt.testTitle,attempt.attemptNumber,attempt.isPractice?'Practice':'Scheduled',attempt.score,attempt.maxScore,attempt.percentage,attempt.submittedAt])
    downloadCsv('statistics-lover-student-'+studentDetail.profile.studentId+'-'+new Date().toISOString().slice(0,10)+'.csv',
      ['Test','Attempt','Type','Score','Maximum score','Percentage','Date'],attempts)
  }

  return <section className="admin-page assessment-analytics-page"><div className="container admin-shell">
    {teacherMode?<div className="teacher-mode-nav"><BackLink to="/teacher">Teacher workspace</BackLink><span>Assignment-scoped analytics</span></div>:<AdminSubnav active="analytics"/>}
    <header className="admin-page-heading"><div><span className="eyebrow">Assessment intelligence</span><h1>{teacherMode?'Teacher Test Analytics':'Admin Test Analytics'}</h1><p>Monitor batch performance, identify students who need support, compare tests and inspect individual progress.</p></div></header>
    {error&&<div className="admin-alert admin-alert-error">{error}</div>}
    <div className="assessment-analytics-context">
      <label className="form-field"><span>Course</span><select value={courseId} disabled={loading||!courses.length} onChange={event=>void chooseCourse(event.target.value)}>{courses.map(course=><option key={course.id} value={course.id}>{course.title}</option>)}</select></label>
      <label className="form-field"><span>Batch</span><select value={batchId} disabled={loading||!batches.length} onChange={event=>void chooseBatch(event.target.value)}>{batches.map(batch=><option key={batch.id} value={batch.id}>{batch.title}</option>)}</select></label>
      <label className="form-field"><span>Test detail</span><select value={testId} disabled={loading||!tests.length} onChange={event=>chooseTest(event.target.value)}><option value="">Select a test</option>{tests.map(test=><option key={test.id} value={test.id}>{test.title}</option>)}</select></label>
    </div>

    {batchId&&<section className="admin-panel analytics-filter-panel">
      <div className="admin-panel-heading compact"><div><span>Report filters</span><h2>Choose the data window</h2><p>These filters apply to batch metrics, student rankings, score distribution, test comparisons and the selected test/student details.</p></div></div>
      <div className="analytics-filter-controls">
        <label className="form-field"><span>From date</span><input type="date" value={filters.dateFrom} max={filters.dateTo||undefined} onChange={event=>updateFilter('dateFrom',event.target.value)}/></label>
        <label className="form-field"><span>To date</span><input type="date" value={filters.dateTo} min={filters.dateFrom||undefined} onChange={event=>updateFilter('dateTo',event.target.value)}/></label>
        <label className="form-field"><span>Attempt type</span><select value={filters.attemptType} onChange={event=>updateFilter('attemptType',event.target.value as AdminAssessmentAnalyticsFilters['attemptType'])}><option value="all">All attempts</option><option value="scheduled">Scheduled tests</option><option value="practice">Practice tests</option></select></label>
        <button className="button button-secondary analytics-reset-button" type="button" onClick={()=>setFilters({dateFrom:'',dateTo:'',attemptType:'all'})}>Reset filters</button>
      </div>
      <p className="assessment-analytics-note">Date filters use the submission/start date in India Standard Time. Only finalized, scored attempts are included.</p>
    </section>}

    {batchId&&<>
      {dashboardError&&<div className="admin-alert admin-alert-error">{dashboardError}</div>}
      {dashboardLoading&&!dashboard?<div className="learning-empty-card"><h2>Loading batch analytics…</h2><p>Calculating the filtered batch report.</p></div>:dashboard&&<>
        <section className="batch-analytics-overview">
          <div className="admin-panel-heading compact"><div><span>Batch overview</span><h2>Performance at a glance</h2></div><div className="analytics-export-actions"><button className="button button-small button-secondary" type="button" onClick={exportStudents}>Export student report</button><button className="button button-small button-secondary" type="button" onClick={exportTests}>Export test comparison</button></div></div>
          <div className="assessment-kpi-grid analytics-admin-kpis">
            <article><span>Scored attempts</span><strong>{dashboard.summary.attemptCount}</strong><small>{dashboard.summary.scheduledAttemptCount} scheduled · {dashboard.summary.practiceAttemptCount} practice</small></article>
            <article><span>Average score</span><strong>{pct(dashboard.summary.averagePercentage)}</strong><small>Across all filtered attempts</small></article>
            <article><span>Unique students</span><strong>{dashboard.summary.studentCount}</strong><small>Counted once per batch</small></article>
            <article><span>Need attention</span><strong>{dashboard.summary.needsAttentionStudents}</strong><small>{dashboard.summary.decliningStudents} also showing a 10+ pp decline</small></article>
          </div>
          <p className="assessment-analytics-note">Includes {dashboard.summary.testsWithResults} tests with scored results. A student’s batch score distribution uses their latest scored result in the selected filter window.</p>
        </section>

        <section className="analytics-admin-grid">
          <article className="admin-panel analytics-score-distribution">
            <div className="admin-panel-heading compact"><div><span>Student score distribution</span><h2>Latest result by score band</h2></div></div>
            {!studentCount?<p className="admin-empty">No scored students in this filter range.</p>:<div className="analytics-distribution-list">{dashboard.scoreDistribution.map(band=><div className="analytics-distribution-row" key={band.label}><span>{band.label}</span><div className="analytics-distribution-track"><i style={{width:String(band.count/studentCount*100)+'%'}}/></div><strong>{band.count}</strong></div>)}</div>}
            <p className="assessment-analytics-note">Each student is counted once, using their latest scored attempt across the selected tests.</p>
          </article>
          <article className="admin-panel analytics-batch-trend">
            <div className="admin-panel-heading compact"><div><span>Batch trend</span><h2>Average score over time</h2></div></div>
            {trendPoints.length?<ScoreTrendChart points={trendPoints} description="Monthly average across all scored attempts in the selected date and attempt filters."/>:<p className="admin-empty">No monthly trend data in this period.</p>}
          </article>
        </section>

        <section className="admin-panel batch-subject-panel analytics-category-panel">
          <div className="admin-panel-heading compact"><div><span>Learning breakdown</span><h2>Performance by subject and test section</h2></div></div>
          {!dashboard.categories.length?<p className="admin-empty">Subject and section metadata is not available on scored question snapshots.</p>:<div className="assessment-type-grid">{dashboard.categories.map(category=><article key={category.categoryId}>
            <span>{category.categoryType==='subject'?'Subject':'Test section'}</span><strong>{category.categoryTitle}</strong>
            <b>{pctOrNone(category.accuracyPercentage)}</b>
            <small>{category.questions} unique questions · {category.responses} responses · {category.answered} answered</small>
            {category.accuracyPercentage!==null&&<div><i style={{width:widthFor(category.accuracyPercentage)}}/></div>}
          </article>)}</div>}
          <p className="assessment-analytics-note">Question-origin subjects are included only when they belong to this batch; otherwise the section is shown under its test.</p>
        </section>

        <section className="admin-panel analytics-student-overview">
          <div className="admin-panel-heading compact"><div><span>Student performance overview</span><h2>Rankings and students to support</h2><p>Rank is based on average percentage across the filtered attempts. Declining means the latest score is at least 10 percentage points below the previous score.</p></div></div>
          <div className="analytics-student-toolbar"><label className="form-field"><span>Find a student</span><input type="search" value={studentSearch} placeholder="Search name, email or latest test" onChange={event=>setStudentSearch(event.target.value)}/></label><span>{visibleStudents.length} of {dashboard.students.length} students</span></div>
          {!visibleStudents.length?<p className="admin-empty">No students match the current filters.</p>:<div className="analytics-admin-table-wrap"><table className="analytics-admin-table"><thead><tr><th>Rank</th><th>Student</th><th>Attempts</th><th>Average</th><th>Latest</th><th>Change</th><th>Status</th><th/></tr></thead><tbody>{visibleStudents.map(student=><tr key={student.studentId} className={selectedStudentId===student.studentId?'is-selected':''}>
            <td>#{student.rank}</td><td><strong>{student.fullName||'Student'}</strong><small>{student.email||'No email on profile'}</small></td>
            <td>{student.attemptCount}</td><td>{pct(student.averagePercentage)}</td><td>{pct(student.latestPercentage)}</td>
            <td className={student.changePercentagePoints===null?'':student.changePercentagePoints>=0?'is-positive':'is-negative'}>{signedPoints(student.changePercentagePoints)}</td>
            <td><span className={'analytics-status analytics-status-'+student.status}>{student.status==='needs_attention'?'Needs attention':student.status==='declining'?'Declining':'On track'}</span></td>
            <td><button className="button button-small button-secondary" type="button" onClick={()=>{setSelectedStudentId(student.studentId);setStudentDetail(null);setStudentLoading(true);setStudentError(null)}}>{selectedStudentId===student.studentId?'Selected':'View'}</button></td>
          </tr>)}</tbody></table></div>}
        </section>

        <section className="admin-panel analytics-test-comparison">
          <div className="admin-panel-heading compact"><div><span>Test comparison</span><h2>Compare tests in this batch</h2><p>Shows both the average across attempts and the average of each student’s latest attempt for each test.</p></div></div>
          {!dashboard.testComparison.length?<p className="admin-empty">No tests have scored attempts in this filter range.</p>:<div className="analytics-admin-table-wrap"><table className="analytics-admin-table"><thead><tr><th>Rank</th><th>Test</th><th>Attempts</th><th>Students</th><th>Average</th><th>Latest avg.</th><th>Type split</th><th/></tr></thead><tbody>{dashboard.testComparison.map(test=><tr key={test.testId}>
            <td>#{test.rank}</td><td><strong>{test.testTitle}</strong></td><td>{test.attemptCount}</td><td>{test.studentCount}</td>
            <td>{pct(test.averagePercentage)}</td><td>{pct(test.latestStudentAveragePercentage)}</td><td>{test.scheduledAttemptCount} / {test.practiceAttemptCount}</td>
            <td><button className="button button-small button-secondary" type="button" onClick={()=>chooseTest(test.testId)}>Analyze</button></td>
          </tr>)}</tbody></table></div>}
          <p className="assessment-analytics-note">Type split is scheduled / practice attempts. The same date and attempt-type filters apply to every test in this comparison.</p>
        </section>
      </>}
    </>}

    {selectedStudentId&&<section className="admin-panel analytics-student-detail">
      <div className="admin-panel-heading compact"><div><span>Student drill-down</span><h2>{studentDetail?.profile.fullName||'Student details'}</h2><p>{studentDetail?.profile.email||'Filtered attempts and learning breakdown for this batch.'}</p></div><div className="analytics-export-actions"><button className="button button-small button-secondary" type="button" disabled={!studentDetail} onClick={exportStudentDetail}>Export student attempts</button><button className="button button-small button-secondary" type="button" onClick={()=>{setSelectedStudentId('');setStudentDetail(null);setStudentLoading(false);setStudentError(null)}}>Close</button></div></div>
      {studentLoading?<p className="admin-empty">Loading student report…</p>:studentError?<div className="admin-alert admin-alert-error">{studentError}</div>:studentDetail&&<>
        <div className="assessment-kpi-grid analytics-student-detail-kpis">
          <article><span>Scored attempts</span><strong>{studentDetail.summary.attemptCount}</strong><small>Within selected filters</small></article>
          <article><span>Average</span><strong>{pct(studentDetail.summary.averagePercentage)}</strong><small>Across filtered attempts</small></article>
          <article><span>Best score</span><strong>{pct(studentDetail.summary.bestPercentage)}</strong><small>Highest filtered result</small></article>
          <article><span>Latest movement</span><strong>{signedPoints(studentDetail.summary.changePercentagePoints)}</strong><small>Latest minus previous result</small></article>
        </div>
        <div className="analytics-student-detail-grid">
          <div><h3>Weak subjects and sections</h3>{!studentDetail.categories.length?<p className="admin-empty">No subject or section details in this range.</p>:<div className="analytics-detail-category-list">{studentDetail.categories.map(category=><article key={category.categoryId}>
            <div><span>{category.categoryType==='subject'?'Subject':'Test section'}</span><strong>{category.categoryTitle}</strong></div><b>{pctOrNone(category.accuracyPercentage)}</b>
            <small>{category.correct}/{category.answered} correct · {category.questions} unique questions</small>
            {category.accuracyPercentage!==null&&<div className="analytics-detail-progress"><i style={{width:widthFor(category.accuracyPercentage)}}/></div>}
          </article>)}</div>}</div>
          <div><h3>Attempt history</h3>{!studentDetail.attempts.length?<p className="admin-empty">No scored attempts in this period.</p>:<div className="analytics-detail-attempt-list">{studentDetail.attempts.map(attempt=><article key={attempt.attemptId}>
            <div><strong>{attempt.testTitle}</strong><small>Attempt {attempt.attemptNumber} · {attempt.isPractice?'Practice':'Scheduled'} · {dateText(attempt.submittedAt)}</small></div>
            <div><strong>{attempt.score} / {attempt.maxScore}</strong><span>{pct(attempt.percentage)}</span></div>
          </article>)}</div>}</div>
        </div>
        <p className="assessment-analytics-note">The student history shows up to the latest 50 scored attempts. Summary values and category aggregates cover all attempts matching the selected filters.</p>
      </>}
    </section>}

    {!selectedTest&&<div className="learning-empty-card"><h2>Select a test</h2><p>Choose a test to inspect question accuracy, question-type performance and recent attempts.</p></div>}
    {selectedTest&&testAnalyticsLoading&&<div className="learning-empty-card"><h2>Loading test analysis…</h2><p>Applying the current report filters.</p></div>}
    {selectedTest&&analytics&&<>
      <section className="admin-panel analytics-selected-test-heading"><div className="admin-panel-heading compact"><div><span>Selected test analysis</span><h2>{selectedTest.title}</h2><p>All metrics below use the same date and attempt filters selected above.</p></div></div></section>
      <section className="assessment-kpi-grid">
        <article><span>Attempts</span><strong>{analytics.summary.attemptCount}</strong><small>{analytics.summary.studentCount} unique students · {analytics.summary.scheduledAttemptCount} scheduled / {analytics.summary.practiceAttemptCount} practice</small></article>
        <article><span>Average</span><strong>{pct(analytics.summary.averagePercentage)}</strong><small>All attempts · latest per student {pct(analytics.summary.latestStudentAveragePercentage)}</small></article>
        <article><span>Highest</span><strong>{pct(analytics.summary.highestPercentage)}</strong><small>Best attempt</small></article>
        <article><span>Lowest</span><strong>{pct(analytics.summary.lowestPercentage)}</strong><small>Lowest scored attempt</small></article>
      </section>
      {testTrendPoints.length>0&&<section className="admin-panel analytics-trend-panel"><div className="admin-panel-heading compact"><div><span>Progress over time</span><h2>Recent score trend</h2></div></div><ScoreTrendChart points={testTrendPoints} description="Latest 8 scored attempts in the filtered report, shown oldest to newest. Summary counts cover all matching attempts."/></section>}
      <section className="assessment-insight-grid">
        <article className={needsAttention?'assessment-insight-card is-warning':'assessment-insight-card'}>
          <span>Teacher attention</span><strong>{needsAttention?'Review recommended':'No major alert'}</strong>
          <p>{analytics.summary.averagePercentage<50?'All-attempt average is below 50%. ':''}{rankedQuestions.filter(question=>(question.accuracyPercentage??100)<40).length?rankedQuestions.filter(question=>(question.accuracyPercentage??100)<40).length+' answered question(s) have under 40% accuracy. ':'No answered question has fallen below the 40% accuracy threshold.'}</p>
        </article>
        <article className="assessment-insight-card"><span>Question coverage</span><strong>{analytics.questions.length} analysed</strong><p>Question-level results are based on scored attempts. Accuracy uses answered responses as its denominator.</p></article>
      </section>
      <section className="assessment-question-highlights">
        <article className="admin-panel"><div className="admin-panel-heading compact"><div><span>Needs reinforcement</span><h2>Lowest accuracy</h2></div></div>
          {!rankedQuestions.length?<p className="admin-empty">No answered question data yet.</p>:rankedQuestions.slice(0,3).map(question=><div className="assessment-highlight-row" key={question.questionId}><strong>{question.sectionTitle} · Q{question.questionPosition+1}</strong><span>{pctOrNone(question.accuracyPercentage)} accuracy</span></div>)}
        </article>
        <article className="admin-panel"><div className="admin-panel-heading compact"><div><span>Strong understanding</span><h2>Highest accuracy</h2></div></div>
          {!rankedQuestions.length?<p className="admin-empty">No answered question data yet.</p>:[...rankedQuestions].reverse().slice(0,3).map(question=><div className="assessment-highlight-row" key={question.questionId}><strong>{question.sectionTitle} · Q{question.questionPosition+1}</strong><span>{pctOrNone(question.accuracyPercentage)} accuracy</span></div>)}
        </article>
      </section>
      <section className="admin-panel analytics-type-panel"><div className="admin-panel-heading compact"><div><span>Question type comparison</span><h2>Performance by question type</h2></div></div>
        {!questionTypes.length?<p className="admin-empty">No question-type data yet.</p>:<div className="assessment-type-grid">{questionTypes.map(group=><article key={group.type}><span>{humanize(group.type)}</span><strong>{pctOrNone(group.accuracy)}</strong><small>{group.questions} questions · {group.answered} answered responses</small>{group.accuracy!==null&&<div><i style={{width:widthFor(group.accuracy)}}/></div>}</article>)}</div>}
      </section>
      <section className="admin-panel analytics-question-panel"><div className="admin-panel-heading compact"><div><span>Question analysis</span><h2>{selectedTest.title}</h2><p>Questions are collapsed for scanning. Expand a row to read the full mathematical prompt and view its diagrams.</p></div></div>
        {!analytics.questions.length?<p className="admin-empty">No scored question data yet.</p>:<div className="analytics-question-list">{analytics.questions.map(question=><details className="analytics-question-item" key={question.questionId+'-'+question.sectionPosition+'-'+question.questionPosition}>
          <summary className="analytics-question-summary"><div className="analytics-question-summary-title"><span>{question.sectionTitle} · Q{question.questionPosition+1}</span><strong>{humanize(question.type)}</strong></div>
            <div className="analytics-question-summary-metric"><strong>{pctOrNone(question.accuracyPercentage)}</strong><small>{question.correct}/{question.answered} correct · {question.answered}/{question.attempts} answered</small></div>
            <span className="analytics-question-disclosure" aria-hidden="true">⌄</span>
          </summary>
          <div className="analytics-question-expanded"><MathContent content={question.prompt.trimStart()} fitDisplayMath/><QuestionVisuals visuals={question.visualContent} compact/>
            <div className="analytics-question-response-stats"><span>{question.correct} correct</span><span>{question.answered} answered</span><span>{question.attempts-question.answered} unanswered</span><span>Average awarded: {question.averageAwarded} / {question.marks} marks</span></div>
          </div>
        </details>)}</div>}
        <p className="assessment-analytics-note">Accuracy uses answered responses only. Questions with no answers are shown as “No answers yet”.</p>
      </section>
      <section className="admin-panel analytics-attempt-panel"><div className="admin-panel-heading compact"><div><span>Recent attempts</span><h2>Student performance</h2><p>Latest 50 matching scored attempts; summary counts above cover the full filtered history.</p></div></div>
        {!analytics.recentAttempts.length?<p className="admin-empty">No scored attempts in this filter range.</p>:<div className="analytics-attempt-list">{analytics.recentAttempts.map(attempt=><article key={attempt.attemptId}>
          <div><strong>{attempt.fullName||attempt.email||'Student'}</strong><small>{attempt.email||'Student account'} · Attempt {attempt.attemptNumber}{attempt.submittedAt?' · '+new Date(attempt.submittedAt).toLocaleString():''}</small></div>
          <div><strong>{attempt.score} / {attempt.maxScore}</strong><span>{pct(attempt.percentage)}</span></div>
        </article>)}</div>}
      </section>
    </>}
  </div></section>
}
