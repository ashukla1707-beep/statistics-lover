import { Link } from 'react-router-dom'
import brandLogo from '../../assets/statistics-lover-logo-clean.jpg'
import { SectionHeading } from '../../components/ui/SectionHeading'
import { siteConfig } from '../../config/site'
import { useAuth } from '../auth'
import { FeatureCard } from './components/FeatureCard'

export function HomePage() {
  const { status } = useAuth()
  const portalHref = status === 'authenticated'
    ? '/dashboard'
    : status === 'suspended'
      ? '/account-suspended'
      : '/login'
  const portalLabel = status === 'authenticated'
    ? 'Open Dashboard'
    : status === 'suspended'
      ? 'Account Status'
      : 'Student Login'

  const learningAreas = [
    {
      number: '01',
      title: 'Courses & Batches',
      description: 'Browse active batches, enroll and continue into a structured subject, module and lecture hierarchy.',
      href: '/store',
    },
    {
      number: '02',
      title: 'Student Dashboard',
      description: 'Keep classes, tests, assignments, attendance, orders and notifications together in one learning space.',
      href: portalHref,
    },
    {
      number: '03',
      title: 'Tests & Performance',
      description: 'Take scheduled tests, resume secure attempts and review released results with subject-level analytics.',
      href: portalHref,
    },
    {
      number: '04',
      title: 'Assignments & Resources',
      description: 'Access released study resources, submit coursework and review grades and feedback from the same course.',
      href: portalHref,
    },
  ]

  return (
    <>
      <section className="hero" id="home">
        <div className="hero-orb hero-orb-one" aria-hidden="true" />
        <div className="hero-orb hero-orb-two" aria-hidden="true" />
        <div className="container hero-grid">
          <div className="hero-copy">
            <span className="hero-kicker">Statistics learning, organized in one place</span>
            <h1>
              Learn, practice and track progress with <span>one connected platform.</span>
            </h1>
            <p>{siteConfig.description}</p>
            <div className="hero-actions">
              <Link className="button" to="/store">Browse Courses</Link>
              <Link className="button button-secondary" to={portalHref}>{portalLabel}</Link>
            </div>
            <div className="hero-trust" aria-label="Platform highlights">
              <span>Live & recorded classes</span>
              <span>Tests & analytics</span>
              <span>Assignments & resources</span>
            </div>
          </div>

          <div className="hero-visual" aria-label="Statistics Lover learning platform">
            <div className="logo-card">
              <img src={brandLogo} alt="Statistics Lover" width="420" height="420" fetchPriority="high" />
            </div>
            <div className="floating-card floating-card-top" aria-hidden="true">
              <strong>Learn</strong>
              <span>Live & recorded classes</span>
            </div>
            <div className="floating-card floating-card-bottom" aria-hidden="true">
              <strong>Practice</strong>
              <span>Tests, PYQs & assignments</span>
            </div>
          </div>
        </div>
      </section>

      <section className="section" id="platform">
        <div className="container">
          <SectionHeading
            eyebrow="Everything in one place"
            title="A complete learning workflow, not a collection of disconnected links"
            description="Statistics Lover connects course access, teaching, assessment, coursework, attendance and account activity so students can move through one consistent learning experience."
          />
          <div className="feature-grid">
            {learningAreas.map((area) => (
              <FeatureCard key={area.number} {...area} />
            ))}
          </div>
        </div>
      </section>

      <section className="section section-soft" id="assessments">
        <div className="container split-panel">
          <div>
            <SectionHeading
              eyebrow="From class to result"
              title="Study, submit and measure progress without leaving the platform"
              description="Enrolled students can move from lectures to resources, assignments and scheduled assessments while keeping attendance, released results and performance history connected to the same batch."
            />
            <div className="principles">
              <div><strong>01</strong><span>Resume timed tests with server-side scoring and controlled result release.</span></div>
              <div><strong>02</strong><span>Submit assignments privately and review grades and teacher feedback.</span></div>
              <div><strong>03</strong><span>Track attendance, upcoming classes and course-level performance.</span></div>
            </div>
          </div>
          <aside className="architecture-card" aria-label="Student learning workflow">
            <span className="architecture-label">Student workflow</span>
            <h3>Learn → Practice → Review</h3>
            <ul>
              <li>Enrolled course learning spaces</li>
              <li>Live and recorded lecture access</li>
              <li>Protected study resources</li>
              <li>Tests, PYQs and performance analytics</li>
              <li>Assignments, attendance and notifications</li>
            </ul>
          </aside>
        </div>
      </section>

      <section className="section" id="resources">
        <div className="container callout">
          <span className="eyebrow">PYQs & study resources</span>
          <h2>Practice material stays connected to the course where it belongs.</h2>
          <p>
            Previous-year questions, notes and other released resources can be organized by batch, subject, module or lecture instead of being scattered across separate pages and links.
          </p>
          <Link className="button" to="/store">Explore available batches</Link>
        </div>
      </section>

      <section className="section section-soft" id="about">
        <div className="container callout">
          <span className="eyebrow">Statistics Lover</span>
          <h2>Learn • Practice • Succeed</h2>
          <p>
            Use the course store to browse available batches, sign in to continue learning, or contact Statistics Lover if you need help choosing the right course.
          </p>
          <div className="hero-actions home-contact-actions">
            <Link className="button" to={portalHref}>{portalLabel}</Link>
            <a className="button button-secondary" href={`https://wa.me/${siteConfig.whatsappNumber}`} target="_blank" rel="noreferrer">
              Contact on WhatsApp
            </a>
          </div>
        </div>
      </section>
    </>
  )
}
