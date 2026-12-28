import { useEffect, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { BackLink } from '../../components/ui/BackLink'
import { useAuth } from '../auth'
import { loadStudentCourseEnrollments, type StudentCourseEnrollment } from './courseService'
import { loadMyAssessmentSchedules, type StudentTestSchedule } from '../admin/testScheduleService'

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : 'Unable to load tests.'

export function StudentTestsPage() {
  const { batchId = '' } = useParams()
  const { identity } = useAuth()
  const [enrollment, setEnrollment] = useState<StudentCourseEnrollment | null>(null)
  const [tests, setTests] = useState<StudentTestSchedule[]>([])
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
      .then(([enrollments, rows]) => {
        if (!active) return
        const found = enrollments.find((item) => item.batch.id === batchId) ?? null
        if (!found) throw new Error('This batch is not assigned to your account.')
        setEnrollment(found)
        setTests(rows)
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

  if (loading) return <div className="auth-state">Loading tests…</div>

  return (
    <section className="student-tests-page">
      <div className="container student-tests-shell">
        <BackLink className="learning-back-link" to={`/learn/${batchId}`}>
          Learning space
        </BackLink>
        <header className="student-tests-hero">
          <span className="eyebrow">Assessments</span>
          <h1>Tests</h1>
          <p>{enrollment?.course.title} · {enrollment?.batch.title}</p>
        </header>

        {error && <div className="admin-alert admin-alert-error">{error}</div>}

        {!tests.length ? (
          <div className="learning-empty-card">
            <h2>No scheduled tests</h2>
            <p>Tests assigned to you will appear here.</p>
          </div>
        ) : (
          <div className="student-test-list">
            {tests.map((test) => {
              const opensAt = new Date(test.opensAt).getTime()
              const closesAt = new Date(test.closesAt).getTime()
              const upcoming = currentTime < opensAt
              const closed = currentTime >= closesAt
              const open = !upcoming && !closed
              const stateLabel = upcoming ? 'Upcoming' : closed ? 'Closed' : 'Open'

              return (
                <article className="student-test-card" key={test.scheduleId}>
                  <div>
                    <span className={open ? 'student-test-state is-open' : 'student-test-state'}>
                      {stateLabel}
                    </span>
                    <h2>{test.title}</h2>
                    {test.description && <p>{test.description}</p>}
                  </div>
                  <div className="student-test-meta">
                    <span>Opens {new Date(test.opensAt).toLocaleString()}</span>
                    <span>Closes {new Date(test.closesAt).toLocaleString()}</span>
                    {test.durationMinutes && <span>{test.durationMinutes} min</span>}
                    <span>
                      {test.maxAttempts} attempt{test.maxAttempts === 1 ? '' : 's'}
                    </span>
                  </div>
                  {open ? (
                    <Link
                      className="button button-small"
                      to={`/learn/${batchId}/test/${test.scheduleId}`}
                    >
                      Start / resume test
                    </Link>
                  ) : upcoming ? (
                    <button className="button button-small" disabled>
                      Not open yet
                    </button>
                  ) : (
                    <Link
                      className="button button-small button-secondary"
                      to={`/learn/${batchId}/performance`}
                    >
                      Reattempt in Practice Tests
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
