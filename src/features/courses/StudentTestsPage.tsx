import './StudentTestsPage.css'
import { useEffect, useMemo, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { BackLink } from '../../components/ui/BackLink'
import { CourseSectionTabs } from './CourseSectionTabs'
import { useAuth } from '../auth'
import { loadStudentCourseEnrollments, type StudentCourseEnrollment } from './courseService'
import {
  loadMyAssessmentSchedules,
  loadStudentAssessmentAttempts,
  type StudentAssessmentAttemptSummary,
  type StudentTestSchedule,
} from '../admin/testScheduleService'

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : 'Unable to load tests.'

export function StudentTestsPage() {
  const { batchId = '' } = useParams()
  const { identity } = useAuth()
  const [enrollment, setEnrollment] = useState<StudentCourseEnrollment | null>(null)
  const [tests, setTests] = useState<StudentTestSchedule[]>([])
  const [attempts, setAttempts] = useState<StudentAssessmentAttemptSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [currentTime] = useState(() => Date.now())

  useEffect(() => {
    if (!identity?.userId || !batchId) return
    let active = true

    void Promise.all([
      loadStudentCourseEnrollments(identity.userId),
      loadMyAssessmentSchedules(batchId),
    ])
      .then(async ([enrollments, rows]) => {
        const found = enrollments.find((item) => item.batch.id === batchId) ?? null
        if (!found) throw new Error('This batch is not assigned to your account.')
        const studentAttempts = await loadStudentAssessmentAttempts(
          [found.enrollmentId],
          rows.map((row) => row.scheduleId),
        )
        if (!active) return
        setEnrollment(found)
        setTests(rows)
        setAttempts(studentAttempts)
      })
      .catch((loadError: unknown) => {
        if (active) setError(errorMessage(loadError))
      })
      .finally(() => {
        if (active) setLoading(false)
      })

    return () => {
      active = false
    }
  }, [batchId, identity?.userId])

  const orderedTests = useMemo(() => [...tests].sort((a, b) => {
    const stateRank = (test: StudentTestSchedule) => {
      const opensAt = new Date(test.opensAt).getTime()
      const closesAt = new Date(test.closesAt).getTime()
      if (currentTime >= opensAt && currentTime < closesAt) return 0
      if (currentTime < opensAt) return 1
      return 2
    }
    return stateRank(a) - stateRank(b) ||
      new Date(a.opensAt).getTime() - new Date(b.opensAt).getTime()
  }), [currentTime, tests])

  if (loading) return <div className="auth-state">Loading tests…</div>

  return (
    <section className="student-tests-page">
      <div className="container student-tests-shell">
        <BackLink className="learning-back-link" to={`/learn/${batchId}`}>
          Learning space
        </BackLink>
        <CourseSectionTabs batchId={batchId} />
        <header className="student-tests-hero">
          <span className="eyebrow">Assessments</span>
          <h1>Tests</h1>
          <p>{enrollment?.course.title} · {enrollment?.batch.title}</p>
        </header>

        {error && <div className="admin-alert admin-alert-error">{error}</div>}

        {!orderedTests.length ? (
          <div className="learning-empty-card">
            <h2>No scheduled tests</h2>
            <p>Tests assigned to you will appear here.</p>
          </div>
        ) : (
          <div className="student-test-list">
            {orderedTests.map((test) => {
              const opensAt = new Date(test.opensAt).getTime()
              const closesAt = new Date(test.closesAt).getTime()
              const upcoming = currentTime < opensAt
              const closed = currentTime >= closesAt
              const open = !upcoming && !closed
              const testAttempts = attempts.filter((attempt) => attempt.scheduleId === test.scheduleId)
              const inProgress = testAttempts.find((attempt) => attempt.status === 'in_progress' && !attempt.isPractice)
              const completed = testAttempts.find((attempt) => attempt.status === 'submitted')
              const latestSolution = testAttempts.find((attempt) => attempt.status === 'submitted')
              const stateLabel = upcoming ? 'Upcoming' : closed ? 'Closed' : completed ? 'Completed' : 'Open'
              const stateClass = completed && open ? 'student-test-state is-completed' : open ? 'student-test-state is-open' : 'student-test-state'

              return (
                <article className="student-test-card" key={test.scheduleId}>
                  <div>
                    <span className={stateClass}>{stateLabel}</span>
                    <h2>{test.title}</h2>
                    {test.description && <p>{test.description}</p>}
                  </div>
                  <div className="student-test-meta">
                    <span>Opens {new Date(test.opensAt).toLocaleString()}</span>
                    <span>Closes {new Date(test.closesAt).toLocaleString()}</span>
                    {test.durationMinutes && <span>{test.durationMinutes} min</span>}
                    <span>{test.maxAttempts} attempt{test.maxAttempts === 1 ? '' : 's'}</span>
                  </div>

                  {upcoming ? (
                    <button className="button button-small" disabled>Not open yet</button>
                  ) : closed ? (
                    <div className="student-test-actions">
                      <Link
                        className="button button-small"
                        to={`/learn/${batchId}/test/${test.scheduleId}?mode=practice`}
                      >
                        Reattempt
                      </Link>
                      {latestSolution && (
                        <Link
                          className="button button-small button-secondary"
                          to={`/learn/${batchId}/test/${test.scheduleId}?attempt=${latestSolution.id}`}
                        >
                          View solutions
                        </Link>
                      )}
                    </div>
                  ) : completed ? (
                    <div className="student-test-actions">
                      <span className="student-test-completed-label">Completed</span>
                      {latestSolution && (
                        <Link
                          className="button button-small button-secondary"
                          to={`/learn/${batchId}/test/${test.scheduleId}?attempt=${latestSolution.id}`}
                        >
                          View solutions
                        </Link>
                      )}
                    </div>
                  ) : (
                    <Link
                      className="button button-small"
                      to={`/learn/${batchId}/test/${test.scheduleId}`}
                    >
                      {inProgress ? 'Resume test' : 'Start test'}
                    </Link>
                  )}
                </article>
              )
            })}
          </div>
        )}
      </div>
    </section>
  )
}
