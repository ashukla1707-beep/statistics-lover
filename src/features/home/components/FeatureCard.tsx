import { Link } from 'react-router-dom'

interface FeatureCardProps {
  number: string
  title: string
  description: string
  href: string
}

export function FeatureCard({ number, title, description, href }: FeatureCardProps) {
  return (
    <Link className="feature-card" to={href}>
      <span className="feature-number">{number}</span>
      <h3>{title}</h3>
      <p>{description}</p>
      <span className="feature-link">Explore →</span>
    </Link>
  )
}
