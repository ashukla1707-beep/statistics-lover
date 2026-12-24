import { useEffect, useState } from 'react'
import { BackLink } from '../../components/ui/BackLink'
import { useAuth } from '../auth'
import { listManagedBatches, listManagedCourses, type ManagedBatch, type ManagedCourse } from './academicAdminService'
import { QuestionImageImport } from './QuestionImageImport'
import {
  listManagedLectures,
  listManagedModules,
  listManagedSubjects,
  type ManagedLecture,
  type ManagedModule,
  type ManagedSubject,
} from './contentAdminService'
import '../../styles/question-bank.css'

type SavedQuestionContext = {
  userId?: string
  courseId?: string
  batchId?: string
  subjectId?: string
  moduleId?: string
  lectureId?: string
}

const messageForShareError = (code: string | null) => {
  if (code === 'no-file') return 'No supported file was received. Share one PDF, JPG, PNG or WebP file.'
  if (code === 'multiple-files') return 'Please share one file at a time.'
  if (code === 'too-large') return 'The shared file exceeds the 20 MB limit.'
  if (code === 'unsupported') return 'That file type is not supported. Choose a PDF, JPG, PNG or WebP file.'
  if (code === 'save-failed') return 'Android sent the file, but this browser could not save it locally. Please try again.'
  return null
}

function readSavedContext(userId: string, teacherMode: boolean): SavedQuestionContext {
  try {
    const raw = localStorage.getItem(`statistics-lover:question-import-context:v1:${userId}`)
      ?? sessionStorage.getItem(`statistics-lover:question-import-context:v1:${userId}`)
    if (raw) {
      const parsed = JSON.parse(raw) as SavedQuestionContext
      if (parsed?.userId === userId) return parsed
    }
  } catch {
    // Fall back to the last Question Bank selection.
  }
  const keys = teacherMode
    ? [
        `statistics-lover:question-bank:v1:${userId}:teacher`,
        `statistics-lover:question-bank:v1:${userId}:admin`,
      ]
    : [
        `statistics-lover:question-bank:v1:${userId}:admin`,
        `statistics-lover:question-bank:v1:${userId}:teacher`,
      ]
  for (const key of keys) {
    try {
      const raw = localStorage.getItem(key) ?? sessionStorage.getItem(key)
      if (!raw) continue
      const parsed = JSON.parse(raw) as SavedQuestionContext
      if (parsed?.userId === userId) return parsed
    } catch {
      // Ignore stale or unavailable local drafts.
    }
  }
  return {}
}

export function QuestionImportPage() {
  const { identity } = useAuth()
  const teacherMode = Boolean(
    identity?.roles.includes('teacher')
    && !identity.roles.some((role) => ['content_manager', 'admin', 'owner'].includes(role)),
  )
  const [courses, setCourses] = useState<ManagedCourse[]>([])
  const [batches, setBatches] = useState<ManagedBatch[]>([])
  const [subjects, setSubjects] = useState<ManagedSubject[]>([])
  const [modules, setModules] = useState<ManagedModule[]>([])
  const [lectures, setLectures] = useState<ManagedLecture[]>([])
  const [courseId, setCourseId] = useState('')
  const [batchId, setBatchId] = useState('')
  const [subjectId, setSubjectId] = useState('')
  const [moduleId, setModuleId] = useState('')
  const [lectureId, setLectureId] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!identity?.userId) return
    let active = true
    const saved = readSavedContext(identity.userId, teacherMode)
    void (async () => {
      try {
        const courseRows = await listManagedCourses()
        if (!active) return
        setCourses(courseRows)
        const course = courseRows.find((item) => item.id === saved.courseId) ?? courseRows[0]
        if (!course) return
        setCourseId(course.id)

        const batchRows = await listManagedBatches(course.id)
        if (!active) return
        setBatches(batchRows)
        const batch = batchRows.find((item) => item.id === saved.batchId) ?? batchRows[0]
        if (!batch) return
        setBatchId(batch.id)

        const subjectRows = await listManagedSubjects(batch.id)
        if (!active) return
        setSubjects(subjectRows)
        const subject = subjectRows.find((item) => item.id === saved.subjectId) ?? subjectRows[0]
        if (!subject) return
        setSubjectId(subject.id)

        const moduleRows = await listManagedModules(subject.id)
        if (!active) return
        setModules(moduleRows)
        const module = moduleRows.find((item) => item.id === saved.moduleId)
        if (module) {
          setModuleId(module.id)
          const lectureRows = await listManagedLectures(module.id)
          if (!active) return
          setLectures(lectureRows)
          const lecture = lectureRows.find((item) => item.id === saved.lectureId)
          if (lecture) setLectureId(lecture.id)
        }
      } catch (cause) {
        if (active) setError(cause instanceof Error ? cause.message : 'Could not load the academic workspace.')
      } finally {
        if (active) setLoading(false)
      }
    })()
    return () => { active = false }
  }, [identity?.userId, teacherMode])

  useEffect(() => {
    if (loading || !identity?.userId) return
    const key = `statistics-lover:question-import-context:v1:${identity.userId}`
    const snapshot: SavedQuestionContext = { userId: identity.userId, courseId, batchId, subjectId, moduleId, lectureId }
    const serialized = JSON.stringify(snapshot)
    try { localStorage.setItem(key, serialized) } catch { /* Session fallback below. */ }
    try { sessionStorage.setItem(key, serialized) } catch { /* Storage may be unavailable in private browsing. */ }
  }, [loading, identity?.userId, courseId, batchId, subjectId, moduleId, lectureId])

  async function chooseCourse(id: string) {
    setCourseId(id)
    setBatchId('')
    setSubjectId('')
    setModuleId('')
    setLectureId('')
    setBatches([])
    setSubjects([])
    setModules([])
    setLectures([])
    if (!id) return
    try {
      const rows = await listManagedBatches(id)
      setBatches(rows)
      if (rows[0]) await chooseBatch(rows[0].id, rows)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load batches.')
    }
  }

  async function chooseBatch(id: string, known?: ManagedBatch[]) {
    setBatchId(id)
    setSubjectId('')
    setModuleId('')
    setLectureId('')
    setSubjects([])
    setModules([])
    setLectures([])
    if (known) setBatches(known)
    if (!id) return
    try {
      const rows = await listManagedSubjects(id)
      setSubjects(rows)
      if (rows[0]) await chooseSubject(rows[0].id, rows)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load subjects.')
    }
  }

  async function chooseSubject(id: string, known?: ManagedSubject[]) {
    setSubjectId(id)
    setModuleId('')
    setLectureId('')
    setModules([])
    setLectures([])
    if (known) setSubjects(known)
    if (!id) return
    try {
      const rows = await listManagedModules(id)
      setModules(rows)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load modules.')
    }
  }

  async function chooseModule(id: string) {
    setModuleId(id)
    setLectureId('')
    setLectures([])
    if (!id) return
    try {
      setLectures(await listManagedLectures(id))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load lectures.')
    }
  }

  const shareError = messageForShareError(new URLSearchParams(window.location.search).get('shareError'))

  return (
    <section className="admin-page question-bank-page">
      <div className="container admin-shell">
        <BackLink to={teacherMode ? '/teacher/questions' : '/admin/questions'}>Back to Question Bank</BackLink>
        <header className="admin-page-heading">
          <div>
            <span className="eyebrow">Question Bank · Import workspace</span>
            <h1>Import from PDF or image</h1>
            <p>Choose the academic destination once, then bring in a source file and review the extracted questions before saving.</p>
          </div>
        </header>

        {error && <div className="admin-alert admin-alert-error">{error}</div>}
        {shareError && <div className="admin-alert admin-alert-error">{shareError}</div>}

        <section className="admin-panel question-share-help">
          <div className="admin-panel-heading compact">
            <div>
              <span>Android file sharing</span>
              <h2>Send a file from Files</h2>
              <p>For browsers that lose a file selection when returning from the system picker, use the installed app's Share target instead.</p>
            </div>
          </div>
          <ol>
            <li>Install this Statistics Lover preview to your Android home screen.</li>
            <li>Open Android Files and select one PDF or image.</li>
            <li>Tap Share and choose Statistics Lover. The file will appear in this workspace.</li>
          </ol>
          <p className="admin-help-text">Share-to-app is available only after installing the web app and where the browser supports receiving shared files. The normal file picker remains available below as a fallback.</p>
        </section>

        <div className="question-context-grid">
          <label className="form-field">
            <span>Course</span>
            <select value={courseId} disabled={loading || !courses.length} onChange={(event) => void chooseCourse(event.target.value)}>
              {courses.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
            </select>
          </label>
          <label className="form-field">
            <span>Batch</span>
            <select value={batchId} disabled={!batches.length} onChange={(event) => void chooseBatch(event.target.value)}>
              {batches.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
            </select>
          </label>
          <label className="form-field">
            <span>Subject</span>
            <select value={subjectId} disabled={!subjects.length} onChange={(event) => void chooseSubject(event.target.value)}>
              {subjects.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
            </select>
          </label>
          <label className="form-field">
            <span>Module (optional)</span>
            <select value={moduleId} disabled={!modules.length} onChange={(event) => void chooseModule(event.target.value)}>
              <option value="">All modules</option>
              {modules.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
            </select>
          </label>
          <label className="form-field">
            <span>Lecture (optional)</span>
            <select value={lectureId} disabled={!moduleId || !lectures.length} onChange={(event) => setLectureId(event.target.value)}>
              <option value="">All lectures</option>
              {lectures.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
            </select>
          </label>
        </div>

        {loading && <div className="admin-empty">Loading your saved academic selection…</div>}
        {!loading && !subjectId && <div className="admin-empty">No subject is available for this account yet.</div>}
        {!loading && subjectId && (
          <QuestionImageImport
            subjectId={subjectId}
            moduleId={moduleId || null}
            lectureId={lectureId || null}
            onSaved={() => Promise.resolve()}
          />
        )}
      </div>
    </section>
  )
}
