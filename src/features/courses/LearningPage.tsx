import { type MouseEvent, useEffect, useMemo, useState } from 'react'
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom'
import { flushSync } from 'react-dom'
import { BackLink } from '../../components/ui/BackLink'
import { RichContent } from '../../components/ui/RichContent'
// Preload the destination route before the user taps Watch. This lets flushSync
// mount its video element synchronously inside the original user gesture.
void import('./RecordingPlayerPage')
void import('./LecturePlayerPage')
void import('./ResourceViewerPage')
import { useAuth } from '../auth'
import { loadMyBatchAttendance, type StudentAttendanceRecord } from '../admin/attendanceService'
import { loadStudentCourseEnrollments, type StudentCourseEnrollment } from './courseService'
import {
  loadBatchDeliveryActions,
  loadBatchLearningContent,
  loadBatchLearningResources,
  loadBatchLectureVideoIds,
  loadBatchLiveClassroomAccess,
  type LectureDeliveryAction,
  type StudentLiveClassroomAccess,
  type StudentLearningResource,
  type StudentSubject,
} from './learningService'

type LearningState = {
  enrollment: StudentCourseEnrollment | null
  subjects: StudentSubject[]
  deliveryActions: LectureDeliveryAction[]
  resources: StudentLearningResource[]
  attendance: StudentAttendanceRecord[]
  videoLectureIds: string[]
  classroomAccess: StudentLiveClassroomAccess[]
  notice: string | null
  error: string | null
  loaded: boolean
}

function humanize(value: string) {
  return value.replaceAll('_', ' ').replace(/\b\w/g, (letter) => letter.toUpperCase())
}

function ResourceLinks({ resources, title = 'Study material', batchId }: {
  resources: StudentLearningResource[]
  title?: string
  batchId: string
}) {
  const location = useLocation()
  if (resources.length === 0) return null
  return (
    <div className="learning-resource-block">
      <span className="learning-resource-block-title">{title}</span>
      <div className="learning-resource-list">
        {resources.map((resource) => (
          resource.provider === 'google_drive' ? (
            <Link
              className="learning-resource-link"
              to={`/learn/${batchId}/resource/${resource.id}`}
              state={{ resource, returnTo: location.pathname + location.search }}
              key={resource.id}
            >
              <strong>{resource.title}</strong>
              <span>{resource.actionLabel}</span>
              <small>{humanize(resource.kind)} · Protected in-page viewer{resource.fileName ? ` · ${resource.fileName}` : ''}</small>
            </Link>
          ) : (
            <a className="learning-resource-link" href={resource.actionUrl} key={resource.id}>
              <strong>{resource.title}</strong>
              <span>{resource.actionLabel}</span>
              <small>{humanize(resource.kind)} · {humanize(resource.provider)}{resource.fileName ? ` · ${resource.fileName}` : ''}</small>
            </a>
          )
        ))}
      </div>
    </div>
  )
}

export function LearningPage() {
  const { batchId = '' } = useParams()
  const { identity } = useAuth()
  const navigate = useNavigate()
  const location = useLocation()

  const openClassRecording = (event: MouseEvent<HTMLAnchorElement>, recordingId: string) => {
    if (
      event.defaultPrevented
      || event.button !== 0
      || event.metaKey
      || event.ctrlKey
      || event.shiftKey
      || event.altKey
    ) return

    event.preventDefault()
    flushSync(() => {
      navigate(`/recording/${recordingId}`, {
        state: {
          returnTo: location.pathname + location.search,
          enterNativeFullscreen: true,
        },
      })
    })
  }
  const openLectureVideo = (
    event: MouseEvent<HTMLAnchorElement>,
    lectureId: string,
    watchProvider: 'google_drive' | 'supabase_storage',
  ) => {
    if (
      event.defaultPrevented
      || event.button !== 0
      || event.metaKey
      || event.ctrlKey
      || event.shiftKey
      || event.altKey
    ) return

    event.preventDefault()
    flushSync(() => {
      navigate(`/learn/${batchId}/lecture/${lectureId}`, {
        state: {
          returnTo: location.pathname + location.search,
          enterNativeFullscreen: true,
          watchProvider,
        },
      })
    })
  }

  const [state, setState] = useState<LearningState>({ enrollment: null, subjects: [], deliveryActions: [], resources: [], attendance: [], videoLectureIds: [], classroomAccess: [], notice: null, error: null, loaded: false })

  useEffect(() => {
    if (!identity?.userId || !batchId) return
    let active = true
    void loadStudentCourseEnrollments(identity.userId)
      .then(async (enrollments) => {
        const enrollment = enrollments.find((item) => item.batch.id === batchId) ?? null
        if (!enrollment) {
          if (active) setState({ enrollment: null, subjects: [], deliveryActions: [], resources: [], attendance: [], videoLectureIds: [], classroomAccess: [], notice: null, error: 'This batch is not assigned to your account.', loaded: true })
          return
        }
        const [subjectsResult, deliveryResult, resourcesResult, attendanceResult, videoIdsResult, classroomResult] = await Promise.allSettled([
          loadBatchLearningContent(batchId),
          loadBatchDeliveryActions(batchId),
          loadBatchLearningResources(batchId),
          loadMyBatchAttendance(batchId),
          loadBatchLectureVideoIds(batchId),
          loadBatchLiveClassroomAccess(batchId),
        ])
        if (subjectsResult.status === 'rejected') throw subjectsResult.reason
        const optionalResults = [deliveryResult, resourcesResult, attendanceResult, videoIdsResult, classroomResult]
        const hasOptionalFailure = optionalResults.some((result) => result.status === 'rejected')
        if (active) setState({
          enrollment,
          subjects: subjectsResult.value,
          deliveryActions: deliveryResult.status === 'fulfilled' ? deliveryResult.value : [],
          resources: resourcesResult.status === 'fulfilled' ? resourcesResult.value : [],
          attendance: attendanceResult.status === 'fulfilled' ? attendanceResult.value : [],
          videoLectureIds: videoIdsResult.status === 'fulfilled' ? videoIdsResult.value : [],
          classroomAccess: classroomResult.status === 'fulfilled' ? classroomResult.value : [],
          notice: hasOptionalFailure ? 'Some learning features are temporarily unavailable. Your course content is still available; please refresh later for the missing details.' : null,
          error: null,
          loaded: true,
        })
      })
      .catch(() => {
        if (active) setState({ enrollment: null, subjects: [], deliveryActions: [], resources: [], attendance: [], videoLectureIds: [], classroomAccess: [], notice: null, error: 'We could not load this learning space right now.', loaded: true })
      })
    return () => { active = false }
  }, [batchId, identity?.userId])

  useEffect(() => {
    if (!batchId || !state.loaded) return
    let active = true
    const refreshClassroomAccess = async () => {
      try {
        const [deliveryActions, classroomAccess] = await Promise.all([
          loadBatchDeliveryActions(batchId),
          loadBatchLiveClassroomAccess(batchId),
        ])
        if (active) setState((current) => ({ ...current, deliveryActions, classroomAccess }))
      } catch {
        // Keep the last known lecture controls visible during temporary refresh failures.
      }
    }
    const timer = window.setInterval(() => { void refreshClassroomAccess() }, 15_000)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [batchId, state.loaded])

  const actionsByLecture = useMemo(() => {
    const map = new Map<string, LectureDeliveryAction[]>()
    for (const action of state.deliveryActions) map.set(action.lectureId, [...(map.get(action.lectureId) ?? []), action])
    return map
  }, [state.deliveryActions])

  const resourcesByScope = useMemo(() => {
    const map = new Map<string, StudentLearningResource[]>()
    for (const resource of state.resources) {
      const targetId = resource.scope === 'batch' ? batchId : resource.scope === 'subject' ? resource.subjectId : resource.scope === 'module' ? resource.moduleId : resource.lectureId
      if (!targetId) continue
      const key = `${resource.scope}:${targetId}`
      map.set(key, [...(map.get(key) ?? []), resource])
    }
    return map
  }, [batchId, state.resources])

  if (!state.loaded) return <div className="auth-state">Loading your learning space…</div>
  if (state.error || !state.enrollment) {
    return <section className="learning-page"><div className="container learning-shell"><div className="learning-empty-card"><h1>Learning space unavailable</h1><p>{state.error}</p><Link className="button button-small" to="/dashboard">Back to dashboard</Link></div></div></section>
  }

  const { enrollment } = state
  const batchResources = resourcesByScope.get(`batch:${batchId}`) ?? []
  const countedAttendance = state.attendance.filter((record) => record.status !== 'excused')
  const attendedCount = countedAttendance.filter((record) => record.status === 'present' || record.status === 'late').length
  const attendanceRate = countedAttendance.length > 0 ? Math.round((attendedCount / countedAttendance.length) * 100) : null

  return (
    <section className="learning-page">
      <div className="container learning-shell">
        <BackLink className="learning-back-link" to="/dashboard">Dashboard</BackLink>
        {state.notice && <div className="admin-alert admin-alert-error" role="status">{state.notice}</div>}

        <header className="learning-hero">
          <span className="eyebrow">My course</span><h1>{enrollment.course.title}</h1><p>{enrollment.batch.title}</p>
          <div className="learning-meta-row">
            <span>{humanize(enrollment.batch.status)}</span>
            {enrollment.batch.startsOn && <span>Starts {new Date(`${enrollment.batch.startsOn}T00:00:00`).toLocaleDateString()}</span>}
            {enrollment.batch.endsOn && <span>Ends {new Date(`${enrollment.batch.endsOn}T00:00:00`).toLocaleDateString()}</span>}
          </div>
          <div className="learning-hero-actions">
            <Link className="button button-small" to={`/learn/${batchId}/tests`}>Open tests</Link>
            <Link className="button button-small button-secondary" to={`/learn/${batchId}/performance`}>Performance</Link>
            <Link className="button button-small button-secondary" to={`/learn/${batchId}/assignments`}>Open assignments</Link>
          </div>
        </header>

        {batchResources.length > 0 && <section className="learning-batch-resources"><ResourceLinks resources={batchResources} title="Batch resources" batchId={batchId} /></section>}

        {state.attendance.length > 0 && (
          <section className="student-attendance-card">
            <div className="student-attendance-heading">
              <div>
                <span className="eyebrow">My attendance</span>
                <h2>Lecture attendance</h2>
              </div>
              {attendanceRate !== null && <div className="student-attendance-rate">{attendanceRate}%</div>}
            </div>
            <div className="student-attendance-list">
              {state.attendance.slice(0, 6).map((record) => (
                <div className="student-attendance-row" key={record.lectureId}>
                  <div>
                    <strong>{record.lectureTitle}</strong>
                    <small>{record.subjectTitle} · {record.moduleTitle}{record.scheduledAt ? ` · ${new Date(record.scheduledAt).toLocaleDateString()}` : ''}</small>
                  </div>
                  <span className={`student-attendance-status student-attendance-status-${record.status}`}>{humanize(record.status)}</span>
                </div>
              ))}
            </div>
          </section>
        )}

        {state.subjects.length === 0 ? (
          <div className="learning-empty-card"><h2>Content is being prepared</h2><p>No published subjects are available in this batch yet.</p></div>
        ) : (
          <div className="learning-subject-list">
            {state.subjects.map((subject, subjectIndex) => {
              const subjectResources = resourcesByScope.get(`subject:${subject.id}`) ?? []
              return <section className="learning-subject-card" key={subject.id}>
                <header><div><span className="learning-number">{String(subjectIndex + 1).padStart(2, '0')}</span><h2>{subject.title}</h2>{subject.code && <small>{subject.code}</small>}</div><span className="learning-count">{subject.modules.length} {subject.modules.length === 1 ? 'module' : 'modules'}</span></header>
                {subject.description && <div className="learning-description"><RichContent content={subject.description}/></div>}
                <ResourceLinks resources={subjectResources} title="Subject resources" batchId={batchId} />
                {subject.modules.length === 0 ? <p className="learning-muted">No published modules yet.</p> : (
                  <div className="learning-module-list">{subject.modules.map((module) => {
                    const moduleResources = resourcesByScope.get(`module:${module.id}`) ?? []
                    return <details className="learning-module" key={module.id} open={subject.modules.length === 1}>
                      <summary><div><strong>{module.title}</strong><span>{module.lectures.length} {module.lectures.length === 1 ? 'lecture' : 'lectures'}</span></div></summary>
                      {module.description && <div className="learning-module-rich-description"><RichContent content={module.description}/></div>}
                      {moduleResources.length > 0 && <div className="learning-module-resource-wrap"><ResourceLinks resources={moduleResources} title="Module resources" batchId={batchId} /></div>}
                      {module.lectures.length === 0 ? <p className="learning-muted">No available lectures yet.</p> : (
                        <div className="learning-lecture-list">{module.lectures.map((lecture) => {
                          const deliveryActions = actionsByLecture.get(lecture.id) ?? []
                          const lectureResources = resourcesByScope.get(`lecture:${lecture.id}`) ?? []
                          const classroomAccess = state.classroomAccess.find((item) => item.lectureId === lecture.id)
                          const hasInternalLiveClassroom = (lecture.deliveryMode === 'live' || lecture.deliveryMode === 'hybrid')
                            && Boolean(lecture.scheduledAt && lecture.durationMinutes && lecture.durationMinutes >= 10)
                          const joinAction = deliveryActions.find((action) => action.actionKind === 'join') ?? null
                          const watchAction = deliveryActions.find((action) => action.actionKind === 'watch') ?? null
                          const liveEnded = classroomAccess?.classEnded === true
                          const isLiveOnly = lecture.deliveryMode === 'live'
                          const isHybrid = lecture.deliveryMode === 'hybrid'
                          const recordingProcessing = ['starting', 'recording', 'processing'].includes(classroomAccess?.recordingStatus ?? '')
                          const showPrivateUpload = lecture.deliveryMode === 'recorded'
                            && state.videoLectureIds.includes(lecture.id)
                            && !watchAction
                          const showDeliveryActions = Boolean(
                            showPrivateUpload
                            || (hasInternalLiveClassroom && (isLiveOnly || isHybrid))
                            || (!hasInternalLiveClassroom && joinAction)
                            || watchAction
                          )
                          return <article className="learning-lecture" key={lecture.id}>
                            <div className="learning-lecture-index">{lecture.position + 1}</div>
                            <div className="learning-lecture-copy">
                              <div className="learning-lecture-title-row"><strong>{lecture.title}</strong><span className={`learning-status learning-status-${lecture.status}`}>{humanize(lecture.status)}</span></div>
                              <span>{humanize(lecture.deliveryMode)}{lecture.durationMinutes ? ` · ${lecture.durationMinutes} min` : ''}</span>
                              {lecture.scheduledAt && <small>{new Date(lecture.scheduledAt).toLocaleString()}</small>}
                              {lecture.description && <div className="learning-lecture-rich-description"><RichContent content={lecture.description}/></div>}
                              {showDeliveryActions && <div className="learning-delivery-actions">
                                {showPrivateUpload && <Link className="button button-small" to={`/learn/${batchId}/lecture/${lecture.id}`} onClick={(event) => openLectureVideo(event, lecture.id, 'supabase_storage')}>Watch private video</Link>}
                                {hasInternalLiveClassroom && isLiveOnly && !liveEnded && (
                                  <Link className="button button-small" to={`/learn/${batchId}/live/${lecture.id}`}>Join live classroom</Link>
                                )}
                                {hasInternalLiveClassroom && isLiveOnly && liveEnded && (
                                  <span className="learning-delivery-ended" role="status">Class ended</span>
                                )}
                                {hasInternalLiveClassroom && isHybrid && !liveEnded && (
                                  <Link className="button button-small" to={`/learn/${batchId}/live/${lecture.id}`}>Join live classroom</Link>
                                )}
                                {hasInternalLiveClassroom && isHybrid && liveEnded && watchAction && (
                                  watchAction.provider === 'google_drive' ? (
                                    <Link className="button button-small button-secondary" to={`/learn/${batchId}/lecture/${lecture.id}`} onClick={(event) => openLectureVideo(event, lecture.id, 'google_drive')}>{watchAction.label}</Link>
                                  ) : (
                                    <a className="button button-small button-secondary" href={watchAction.actionUrl} target="_blank" rel="noreferrer">{watchAction.label}</a>
                                  )
                                )}
                                {hasInternalLiveClassroom && isHybrid && liveEnded && !watchAction && classroomAccess?.recordingId && (
                                  <Link className="button button-small button-secondary" to={`/recording/${classroomAccess.recordingId}`} onClick={(event) => openClassRecording(event, classroomAccess.recordingId!)}>Watch recording</Link>
                                )}
                                {hasInternalLiveClassroom && isHybrid && liveEnded && !watchAction && !classroomAccess?.recordingId && recordingProcessing && (
                                  <span className="learning-delivery-pending" role="status">Recording is processing…</span>
                                )}
                                {hasInternalLiveClassroom && isHybrid && liveEnded && !watchAction && !classroomAccess?.recordingId && !recordingProcessing && (
                                  <span className="learning-delivery-ended" role="status">Class ended</span>
                                )}
                                {!hasInternalLiveClassroom && joinAction && (
                                  <a className="button button-small" href={joinAction.actionUrl} target="_blank" rel="noreferrer">{joinAction.label}</a>
                                )}
                                {!hasInternalLiveClassroom && watchAction && (
                                  watchAction.provider === 'google_drive' ? (
                                    <Link className="button button-small" to={`/learn/${batchId}/lecture/${lecture.id}`} onClick={(event) => openLectureVideo(event, lecture.id, 'google_drive')}>{watchAction.label}</Link>
                                  ) : (
                                    <a className="button button-small" href={watchAction.actionUrl} target="_blank" rel="noreferrer">{watchAction.label}</a>
                                  )
                                )}
                              </div>}
                              <ResourceLinks resources={lectureResources} title="Lecture resources" batchId={batchId} />
                              {(deliveryActions.length > 0 || state.videoLectureIds.includes(lecture.id) || hasInternalLiveClassroom) && <small className="learning-provider-note">{hasInternalLiveClassroom ? "Live classroom opens automatically 15 minutes before class · attendance is automatic" : "Access checked for your enrollment · private video links expire after 60 minutes"}</small>}
                            </div>
                          </article>
                        })}</div>
                      )}
                    </details>
                  })}</div>
                )}
              </section>
            })}
          </div>
        )}
      </div>
    </section>
  )
}
