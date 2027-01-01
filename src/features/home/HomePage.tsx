import { Link } from 'react-router-dom'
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
      description: 'Find the right batch, follow a structured subject path and keep every lecture and resource in context.',
      href: '/store',
    },
    {
      number: '02',
      title: 'Live & Recorded Classes',
      description: 'Join scheduled classes, revisit recordings and continue learning at your own pace.',
      href: portalHref,
    },
    {
      number: '03',
      title: 'Tests & PYQs',
      description: 'Build confidence with scheduled assessments, practice attempts and previous-year questions.',
      href: portalHref,
    },
    {
      number: '04',
      title: 'Assignments & Resources',
      description: 'Submit coursework, access study material and review feedback in your learning space.',
      href: portalHref,
    },
  ]

  return (
    <>
      <section className="hero home-hero" id="home">
        <div className="hero-orb hero-orb-one" aria-hidden="true" />
        <div className="hero-orb hero-orb-two" aria-hidden="true" />
        <div className="container home-hero-grid">
          <div className="hero-copy">
            <span className="hero-kicker">Statistics learning, organized in one place</span>
            <h1>Learn, practice and track progress with <span>one connected platform.</span></h1>
            <p>{siteConfig.description}</p>
            <div className="hero-actions">
              <Link className="button" to="/store">Explore Courses <span aria-hidden="true">↗</span></Link>
              <Link className="button button-secondary" to={portalHref}>{portalLabel}</Link>
            </div>
            <div className="hero-trust" aria-label="Platform highlights">
              <span>Live & recorded classes</span>
              <span>Tests & analytics</span>
              <span>Assignments & resources</span>
            </div>
          </div>

          <div className="home-hero-preview" aria-label="Illustration of the student learning dashboard">
            <div className="preview-topline"><span className="preview-dot" /><span>Your learning space</span><span className="preview-live">ONE CONNECTED PLATFORM</span></div>
            <div className="preview-welcome"><div><span className="preview-eyebrow">KEEP MOVING FORWARD</span><h2>Every step<br/>counts.</h2><p>Learn something today.<br/>Get better every day.</p></div><div className="preview-orbit" aria-hidden="true"><span>SL</span><i/><b/></div></div>
            <div className="preview-mini-grid">
              <div><span className="preview-mini-icon">▤</span><strong>Learn</strong><small>Classes & notes</small></div>
              <div><span className="preview-mini-icon">⌁</span><strong>Practice</strong><small>Tests & PYQs</small></div>
              <div><span className="preview-mini-icon">↗</span><strong>Improve</strong><small>Track progress</small></div>
            </div>
            <span className="preview-caption">A focused space for your statistics journey</span>
          </div>
        </div>
      </section>

      <section className="section home-platform-section" id="platform">
        <div className="container">
          <SectionHeading eyebrow="Your learning toolkit" title="Everything you need to move from understanding to confidence" description="A connected experience for classes, practice, coursework and the resources that support your learning." />
          <div className="feature-grid">
            {learningAreas.map((area) => <FeatureCard key={area.number} {...area} />)}
          </div>
        </div>
      </section>

      <section className="section home-performance-section" id="performance">
        <div className="container home-performance-grid">
          <div className="home-performance-copy">
            <span className="eyebrow">Your progress. Your next step.</span>
            <h2>Make every practice session <span>count.</span></h2>
            <p>Your performance space brings your learning activity together, helping you understand what is going well and where to focus next.</p>
            <div className="home-performance-points">
              <div><span>01</span><p><strong>See your performance</strong>Review test results and your progress across enrolled batches.</p></div>
              <div><span>02</span><p><strong>Find your focus areas</strong>Use subject and topic-level insights to spot what needs more practice.</p></div>
              <div><span>03</span><p><strong>Plan the next attempt</strong>Revisit solutions and use feedback to guide your next study session.</p></div>
            </div>
            <Link className="button" to={portalHref}>View My Learning Space <span aria-hidden="true">↗</span></Link>
          </div>
          <div className="performance-preview" aria-label="Illustrative preview of personalized performance insights">
            <div className="performance-preview-head"><div><span className="preview-eyebrow">PERSONALIZED INSIGHTS</span><h3>Your progress, in perspective</h3></div><span className="performance-spark">✳</span></div>
            <div className="performance-preview-body">
              <div className="performance-topic-card"><div className="performance-topic-title"><span>Topic-wise understanding</span><span className="preview-tag">INSIGHT</span></div><div className="topic-line"><span>Strong topics</span><b>Keep it up</b><i className="topic-track"><em style={{width:'82%'}}/></i></div><div className="topic-line"><span>Topics to revisit</span><b>Practice more</b><i className="topic-track topic-track-pink"><em style={{width:'54%'}}/></i></div><div className="topic-line"><span>Next focus</span><b>Build consistency</b><i className="topic-track topic-track-gold"><em style={{width:'68%'}}/></i></div></div>
              <div className="performance-bottom-cards"><div><span className="performance-icon">◷</span><strong>Test history</strong><small>Attempts and results</small></div><div><span className="performance-icon">◎</span><strong>Study direction</strong><small>Choose what to revise</small></div></div>
            </div>
            <p className="performance-disclaimer">Illustrative preview · Your insights appear after you sign in and participate in course activities.</p>
          </div>
        </div>
      </section>

      <section className="section home-journey-section" id="assessments">
        <div className="container">
          <SectionHeading eyebrow="A simple learning rhythm" title="Learn it. Try it. Understand it. Improve." description="Keep the full learning cycle connected instead of jumping between unrelated tools." centered />
          <div className="journey-steps">
            <article><span>01</span><div className="journey-icon">▤</div><h3>Learn</h3><p>Attend live classes or revisit recorded lessons and study resources.</p></article>
            <article><span>02</span><div className="journey-icon">✎</div><h3>Practice</h3><p>Attempt tests, solve PYQs and submit assignments to build confidence.</p></article>
            <article><span>03</span><div className="journey-icon">↗</div><h3>Review</h3><p>Check released results, solutions and feedback to plan what comes next.</p></article>
          </div>
        </div>
      </section>

      <section className="section home-resources-section" id="resources">
        <div className="container home-resources-panel">
          <div><span className="eyebrow">Built around your course</span><h2>Good practice starts with the right resources.</h2><p>Find batches and keep notes, previous-year questions and other released study material connected to the subjects you are learning.</p><Link className="button button-secondary" to="/store">Explore Courses <span aria-hidden="true">↗</span></Link></div>
          <div className="resource-tiles"><div><span>01</span><strong>Previous-year questions</strong><small>Practice with purpose</small></div><div><span>02</span><strong>Study resources</strong><small>Keep learning material together</small></div><div><span>03</span><strong>Assignments</strong><small>Submit and review feedback</small></div></div>
        </div>
      </section>

      <section className="section home-final-section" id="about">
        <div className="container home-final-panel">
          <span className="eyebrow">Your next chapter starts here</span>
          <h2>Ready to make statistics<br/><span>make sense?</span></h2>
          <p>Explore a course, build a steady practice habit and keep your learning journey moving.</p>
          <div className="hero-actions"><Link className="button" to="/store">Browse Courses</Link><Link className="button button-secondary" to={portalHref}>{portalLabel}</Link></div>
          <a className="home-whatsapp-link" href={`https://wa.me/${siteConfig.whatsappNumber}`} target="_blank" rel="noreferrer">Need help choosing a course? Contact us on WhatsApp ↗</a>
        </div>
      </section>
    </>
  )
}
