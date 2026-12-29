import { useEffect, useMemo, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { BackLink } from '../../components/ui/BackLink'
import { ScoreTrendChart } from '../../components/charts/ScoreTrendChart'
import '../../styles/score-trend-chart.css'
import './StudentPerformancePage.css'
import { useAuth } from '../auth'
import { loadMyAssessmentAnalytics, loadMyAssessmentInsights, type StudentAssessmentAnalytics, type StudentAssessmentInsights } from '../admin/assessmentAnalyticsService'
import { loadMyAssessmentSchedules, type StudentTestSchedule } from '../admin/testScheduleService'
import { loadStudentCourseEnrollments, type StudentCourseEnrollment } from './courseService'

const errorMessage = (e: unknown) => e instanceof Error ? e.message : 'Unable to load performance.'
const pct = (value: number) => `${Math.round(value * 10) / 10}%`
const dateLabel = (value: string | null) => value
  ? new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
  : 'Date unavailable'

export function StudentPerformancePage() {
  const { batchId = '' } = useParams()
  const { identity } = useAuth()
  const [enrollment, setEnrollment] = useState<StudentCourseEnrollment | null>(null)
  const [analytics, setAnalytics] = useState<StudentAssessmentAnalytics | null>(null)
  const [insights, setInsights] = useState<StudentAssessmentInsights | null>(null)
  const [insightsUnavailable, setInsightsUnavailable] = useState(false)
  const [schedules, setSchedules] = useState<StudentTestSchedule[]>([])
  const [loading, setLoading] = useState(true)
  const [now] = useState(() => Date.now())
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!identity?.userId || !batchId) return
    let active = true
    void Promise.all([
      loadStudentCourseEnrollments(identity.userId),
      loadMyAssessmentAnalytics(batchId),
      loadMyAssessmentSchedules(batchId),
      loadMyAssessmentInsights(batchId).catch(() => null),
    ]).then(([enrollments, data, rows, extra]) => {
      if (!active) return
      const found = enrollments.find((item) => item.batch.id === batchId) ?? null
      if (!found) throw new Error('This batch is not assigned to your account.')
      setEnrollment(found)
      setAnalytics(data)
      setSchedules(rows)
      setInsights(extra)
      setInsightsUnavailable(extra === null)
    }).catch((loadError: unknown) => {
      if (active) setError(errorMessage(loadError))
    }).finally(() => {
      if (active) setLoading(false)
    })
    return () => { active = false }
  }, [batchId, identity?.userId])

  const attempts = analytics?.recentAttempts ?? []
  const subjects = analytics?.subjects ?? []
  const trendAttempts = [...attempts].reverse().slice(-10)
  const trendPoints = trendAttempts.map((attempt) => ({
    label: 'Attempt ' + attempt.attemptNumber,
    percentage: attempt.percentage,
  }))
  const trendChange = trendPoints.length > 1
    ? trendPoints[trendPoints.length - 1].percentage - trendPoints[0].percentage
    : null
  const questionTotals = useMemo(() => subjects.reduce((total, subject) => ({
    questions: total.questions + subject.questions,
    answered: total.answered + subject.answered,
    correct: total.correct + subject.correct,
    score: total.score + subject.score,
    maxScore: total.maxScore + subject.maxScore,
  }), { questions: 0, answered: 0, correct: 0, score: 0, maxScore: 0 }), [subjects])
  const unanswered = Math.max(0, questionTotals.questions - questionTotals.answered)
  const incorrect = Math.max(0, questionTotals.answered - questionTotals.correct)
  const answerRate = questionTotals.questions ? questionTotals.answered / questionTotals.questions * 100 : 0
  const accuracy = questionTotals.answered ? questionTotals.correct / questionTotals.answered * 100 : 0
  const activeSchedules = schedules.filter((test) => now >= new Date(test.opensAt).getTime() && now < new Date(test.closesAt).getTime())
  const closedSchedules = schedules.filter((test) => now >= new Date(test.closesAt).getTime())
  const bestAttempt = attempts.reduce<(typeof attempts)[number] | null>(
    (best, item) => !best || item.percentage > best.percentage ? item : best, null,
  )
  const latestAttempt = attempts[0] ?? null

  const topics = [...(insights?.topics ?? [])].sort((left, right) => left.accuracyPercentage - right.accuracyPercentage)
  const weakTopic = topics.find((topic) => topic.answered >= 3)
  const weakSubject = subjects
    .filter((subject) => subject.answered >= 3)
    .sort((left, right) => left.accuracyPercentage - right.accuracyPercentage)[0]
  const studyFocus = weakTopic
    ? { name: weakTopic.moduleTitle, context: weakTopic.subjectTitle, accuracy: weakTopic.accuracyPercentage, answered: weakTopic.answered }
    : weakSubject
      ? { name: weakSubject.subjectTitle, context: 'subject', accuracy: weakSubject.accuracyPercentage, answered: weakSubject.answered }
      : null

  if (loading) return <div className="auth-state">Loading performance…</div>

  return (
    <section className="student-performance-page">
      <div className="container student-performance-shell">
        <BackLink className="learning-back-link" to={`/learn/${batchId}`}>Learning space</BackLink>

        <header className="student-performance-hero">
          <span className="eyebrow">My performance</span>
          <h1>Performance report</h1>
          <p>{enrollment?.course.title} · {enrollment?.batch.title}</p>
        </header>
        {error && <div className="admin-alert admin-alert-error">{error}</div>}

        {analytics && <>
          <section className="performance-overview-grid" aria-label="Performance overview">
            <article className="performance-overview-card performance-overview-primary">
              <span>Overall average</span>
              <strong>{pct(analytics.summary.averagePercentage)}</strong>
              <small>Across {analytics.summary.attemptCount} released attempts</small>
            </article>
            <article className="performance-overview-card">
              <span>Best result</span>
              <strong>{pct(analytics.summary.bestPercentage)}</strong>
              <small>{bestAttempt?.testTitle ?? 'No result yet'}</small>
            </article>
            <article className="performance-overview-card">
              <span>Latest result</span>
              <strong>{latestAttempt ? pct(latestAttempt.percentage) : '—'}</strong>
              <small>{latestAttempt?.testTitle ?? 'No result yet'}</small>
            </article>
            <article className="performance-overview-card">
              <span>Tests attempted</span>
              <strong>{analytics.summary.attemptCount}</strong>
              <small>{activeSchedules.length} currently open · {closedSchedules.length} closed</small>
            </article>
            <article className="performance-overview-card performance-rank-card">
              <span>Batch rank</span>
              <strong>{analytics.rank.rank===null?'—':`#${analytics.rank.rank}`}</strong>
              <small>{analytics.rank.rank===null?'Rank appears after a released result':`Among ${analytics.rank.cohortSize} students with released results`}</small>
            </article>
          </section>

          <section className="performance-section performance-question-summary">
            <div className="student-performance-heading">
              <span className="eyebrow">Question analysis</span>
              <h2>How you're answering</h2>
              <p>Combined question outcomes from released results in this batch.</p>
            </div>
            <div className="performance-question-stats">
              <article><strong>{questionTotals.questions}</strong><span>Total questions</span></article>
              <article><strong>{questionTotals.correct}</strong><span>Correct</span></article>
              <article><strong>{incorrect}</strong><span>Incorrect</span></article>
              <article><strong>{unanswered}</strong><span>Unanswered</span></article>
            </div>
            <div className="performance-answer-rate">
              <div><span>Attempt rate</span><strong>{pct(answerRate)}</strong></div>
              <div className="performance-stacked-bar" role="img" aria-label={`Correct ${questionTotals.correct}, incorrect ${incorrect}, unanswered ${unanswered}`}>
                <i className="is-correct" style={{ width: `${questionTotals.questions ? questionTotals.correct / questionTotals.questions * 100 : 0}%` }} />
                <i className="is-incorrect" style={{ width: `${questionTotals.questions ? incorrect / questionTotals.questions * 100 : 0}%` }} />
                <i className="is-unanswered" style={{ width: `${questionTotals.questions ? unanswered / questionTotals.questions * 100 : 0}%` }} />
              </div>
              <div className="performance-legend"><span>Correct</span><span>Incorrect</span><span>Unanswered</span></div>
            </div>
            <div className="performance-secondary-metrics">
              <span>Accuracy on attempted questions <strong>{pct(accuracy)}</strong></span>
              <span>Marks earned <strong>{questionTotals.score} / {questionTotals.maxScore}</strong></span>
            </div>
          </section>

          {trendPoints.length > 0 && <section className="performance-section score-trend-panel">
            <div className="student-performance-heading">
              <span className="eyebrow">Progress over time</span>
              <h2>Score trend</h2>
              <p>Up to the last 10 released attempts, ordered from oldest to newest.</p>
            </div>
            <ScoreTrendChart points={trendPoints} description={`Last ${trendPoints.length} released test results, shown oldest to newest.`} />
            {trendChange !== null && <p className={`score-trend-change ${trendChange >= 0 ? 'is-positive' : 'is-negative'}`}>
              {trendChange >= 0 ? 'Improvement' : 'Change'} across this period: <strong>{trendChange > 0 ? '+' : ''}{Math.round(trendChange * 10) / 10} percentage points</strong>
            </p>}
          </section>}

          <section className="performance-section student-subject-performance">
            <div className="student-performance-heading">
              <span className="eyebrow">By subject</span>
              <h2>Strengths & gaps</h2>
              <p>Compare your marks and accuracy in each subject.</p>
            </div>
            {!subjects.length ? <div className="learning-empty-card"><h2>No subject results yet</h2><p>Subject analytics appear after at least one test result is released.</p></div> : (
              <div className="performance-subject-grid">
                {subjects.map((subject) => {
                  const wrong = Math.max(0, subject.answered - subject.correct)
                  const skipped = Math.max(0, subject.questions - subject.answered)
                  return <article className="performance-subject-card" key={subject.subjectId}>
                    <div className="performance-subject-title"><h3>{subject.subjectTitle}</h3><strong>{pct(subject.scorePercentage)}</strong></div>
                    <div className="performance-subject-progress"><i style={{ width: `${Math.max(0, Math.min(100, subject.scorePercentage))}%` }} /></div>
                    <div className="performance-subject-metrics">
                      <span>Marks <strong>{subject.score} / {subject.maxScore}</strong></span>
                      <span>Accuracy <strong>{pct(subject.accuracyPercentage)}</strong></span>
                    </div>
                    <div className="performance-subject-counts">
                      <span className="is-correct">{subject.correct} correct</span>
                      <span className="is-incorrect">{wrong} incorrect</span>
                      <span className="is-unanswered">{skipped} skipped</span>
                    </div>
                    <small>{subject.questions} questions analysed · {subject.answered} attempted</small>
                  </article>
                })}
              </div>
            )}
          </section>

          <section className="performance-section student-section-performance">
            <div className="student-performance-heading">
              <span className="eyebrow">Paper structure</span>
              <h2>Section-wise performance</h2>
              <p>See how you performed in each section across your released attempts.</p>
            </div>
            {!analytics.sections.length ? (
              <div className="learning-empty-card"><h2>Section analysis will appear here</h2><p>Section-wise results appear after a test with section data has been released.</p></div>
            ) : (
              <div className="performance-section-grid">
                {analytics.sections.map((section) => {
                  const incorrectCount = Math.max(0, section.answered - section.correct)
                  const unansweredCount = Math.max(0, section.questions - section.answered)
                  return (
                    <article className="performance-paper-section-card" key={section.sectionTitle}>
                      <div className="performance-paper-section-heading">
                        <div><span>TEST SECTION</span><h3>{section.sectionTitle}</h3></div>
                        <strong>{pct(section.scorePercentage)}</strong>
                      </div>
                      <div className="performance-section-progress"><i style={{ width: `${Math.max(0,Math.min(100,section.scorePercentage))}%` }} /></div>
                      <div className="performance-paper-section-metrics">
                        <span><strong>{section.score} / {section.maxScore}</strong>Marks</span>
                        <span><strong>{pct(section.accuracyPercentage)}</strong>Accuracy</span>
                        <span><strong>{section.questions}</strong>Questions</span>
                      </div>
                      <div className="performance-subject-counts">
                        <span className="is-correct">{section.correct} correct</span>
                        <span className="is-incorrect">{incorrectCount} incorrect</span>
                        <span className="is-unanswered">{unansweredCount} unanswered</span>
                      </div>
                    </article>
                  )
                })}
              </div>
            )}
          </section>

          {insights?.latestTestRank && <section className="performance-section performance-latest-test-rank">
            <div className="student-performance-heading">
              <span className="eyebrow">Test comparison</span>
              <h2>Latest test ranking</h2>
              <p>Your position among students with a released, scored result for the same scheduled test.</p>
            </div>
            <div className="performance-test-rank">
              <strong>#{insights.latestTestRank.rank}</strong>
              <div>
                <b>{insights.latestTestRank.testTitle}</b>
                <span>Among {insights.latestTestRank.participants} participants · best attempt {pct(insights.latestTestRank.bestPercentage)}</span>
              </div>
            </div>
            <small className="performance-insights-note">Tied scores share the same rank. This is a test-specific rank, separate from your batch rank.</small>
          </section>}

          <section className="performance-section performance-topic-insights">
            <div className="student-performance-heading">
              <span className="eyebrow">Chapter-level progress</span>
              <h2>Topic accuracy</h2>
              <p>Accuracy is calculated from released results only.</p>
            </div>
            {topics.length ? <div className="performance-topic-grid">
              {topics.map((topic) => <article className="performance-topic-card" key={topic.moduleId}>
                <div className="performance-topic-heading">
                  <div><strong>{topic.moduleTitle}</strong><small>{topic.source === 'module' ? 'Chapter' : 'Test section'} · {topic.subjectTitle}</small></div>
                  <b>{pct(topic.accuracyPercentage)}</b>
                </div>
                <div className="performance-topic-progress"><i style={{ width: `${Math.max(0, Math.min(100, topic.accuracyPercentage))}%` }} /></div>
                <small>{topic.correct} correct from {topic.answered} answered · {topic.questions} total questions</small>
              </article>)}
            </div> : <div className="learning-empty-card"><h2>No topic details yet</h2><p>Chapter accuracy appears when released test questions are linked to modules, or a test has named sections.</p></div>}
            {studyFocus ? <div className="performance-study-focus">
              <span className="eyebrow">Suggested revision focus</span>
              <p>Revise <strong>{studyFocus.name}</strong>{studyFocus.context === 'subject' ? '' : ` in ${studyFocus.context}`}. Current accuracy is <strong>{pct(studyFocus.accuracy)}</strong> across {studyFocus.answered} answered questions.</p>
              <Link className="button button-small button-secondary" to={`/learn/${batchId}/tests`}>Practice this batch</Link>
            </div> : <p className="performance-insights-note">Study guidance appears after at least three answers in a chapter, test section or subject.</p>}
            {insightsUnavailable && <p className="performance-insights-note">Extra topic insights are temporarily unavailable; the rest of your performance report is unaffected.</p>}
          </section>

          <section className="performance-section student-practice-tests">
            <div className="student-practice-heading-row">
              <div className="student-performance-heading">
                <span className="eyebrow">Keep practising</span>
                <h2>Practice Tests</h2>
                <p>Build confidence by retrying papers after their scheduled window closes.</p>
              </div>
              <span className="student-practice-total">{closedSchedules.length} available</span>
            </div>
            {!closedSchedules.length ? (
              <div className="student-practice-empty">
                <span className="student-practice-empty-icon">↗</span>
                <strong>You're all caught up</strong>
                <p>When a scheduled test closes, it will appear here for another practice attempt.</p>
              </div>
            ) : (
              <div className="student-practice-grid">
                {closedSchedules.map((test) => {
                  const testAttempts=attempts.filter((attempt)=>attempt.scheduleId===test.scheduleId)
                  const latest=testAttempts[0]
                  return (
                    <article className="student-practice-card" key={test.scheduleId}>
                      <div className="student-practice-card-top">
                        <span className="student-practice-pill">PRACTICE AVAILABLE</span>
                        <span className="student-practice-duration">{test.durationMinutes??'—'} min</span>
                      </div>
                      <h3>{test.title}</h3>
                      <p className="student-practice-closed-date">Original paper closed {dateLabel(test.closesAt)}</p>
                      <div className="student-practice-card-meta">
                        <span><strong>{testAttempts.length}</strong> released result{testAttempts.length===1?'':'s'}</span>
                        {latest&&<span>Latest score <strong>{pct(latest.percentage)}</strong></span>}
                      </div>
                      <div className="student-practice-card-actions">
                        <Link className="button button-small" to={`/learn/${batchId}/test/${test.scheduleId}?mode=practice`}>Start practice</Link>
                        {latest&&<Link className="button button-small button-secondary" to={`/learn/${batchId}/test/${test.scheduleId}?attempt=${latest.attemptId}`}>Latest solutions</Link>}
                      </div>
                    </article>
                  )
                })}
              </div>
            )}
          </section>

          <section className="performance-section student-recent-tests">
            <div className="student-performance-heading">
              <span className="eyebrow">History</span>
              <h2>Attempt history</h2>
              <p>Open a released result to review your answers and explanations.</p>
            </div>
            {!attempts.length ? <p className="learning-muted">No released test history yet.</p> : <div className="performance-history-list">
              {attempts.map((attempt) => <article key={attempt.attemptId}>
                <div className="performance-history-main">
                  <strong>{attempt.testTitle}</strong>
                  <small>Attempt {attempt.attemptNumber} · {dateLabel(attempt.submittedAt)}</small>
                </div>
                <div className="performance-history-score">
                  <strong>{attempt.score} / {attempt.maxScore}</strong>
                  <span>{pct(attempt.percentage)}</span>
                </div>
                <Link className="button button-small button-secondary" to={`/learn/${batchId}/test/${attempt.scheduleId}?attempt=${attempt.attemptId}`}>View solutions</Link>
              </article>)}
            </div>}
          </section>
        </>}
      </div>
    </section>
  )
}
