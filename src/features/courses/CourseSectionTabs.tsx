import { NavLink } from 'react-router-dom'

type CourseSectionTabsProps = { batchId: string }

export function CourseSectionTabs({ batchId }: CourseSectionTabsProps) {
  const base = '/learn/' + batchId
  const tabs = [
    { label: 'Home', to: base, end: true },
    { label: 'Tests', to: base + '/tests' },
    { label: 'Assignments', to: base + '/assignments' },
    { label: 'Performance', to: base + '/performance' },
  ]
  return (
    <nav className="course-section-tabs" aria-label="Course sections">
      {tabs.map((tab) => (
        <NavLink key={tab.label} to={tab.to} end={tab.end} className={({ isActive }) => `course-section-tab${isActive ? ' is-active' : ''}`}>
          {tab.label}
        </NavLink>
      ))}
    </nav>
  )
}