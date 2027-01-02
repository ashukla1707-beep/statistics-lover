import { Link } from 'react-router-dom'
import { siteConfig } from '../../config/site'

export function PrivacyPolicyPage() {
  return (
    <main className="section">
      <div className="container" style={{ maxWidth: 860 }}>
        <span className="eyebrow">Legal information</span>
        <h1>Privacy Policy</h1>
        <p><strong>Statistics Lover</strong> · Last updated: 2 January 2027</p>
        <p>
          This page describes how Statistics Lover handles information when you use
          our website, student portal and Android application. This is a publication
          draft and must be reviewed against the final production data flows before
          it is treated as the definitive policy.
        </p>

        <h2>Information we handle</h2>
        <p>
          Depending on the features you use, the platform may process account
          identifiers and contact details, profile information, course enrolments,
          attendance, test and learning activity, submissions, support messages,
          notification device tokens, and order, payment and receipt records.
          Information you submit in forms or upload as learning work may also be
          processed to provide the service.
        </p>

        <h2>Why we use information</h2>
        <ul>
          <li>To create and secure accounts and provide enrolled learning services.</li>
          <li>To operate courses, classes, assessments, attendance and study resources.</li>
          <li>To send class reminders, announcements and account-related notifications.</li>
          <li>To process orders, payments, refunds and legally required transaction records.</li>
          <li>To prevent abuse, troubleshoot reliability and respond to support requests.</li>
        </ul>

        <h2>Service providers and sharing</h2>
        <p>
          The platform infrastructure includes Supabase for authentication, database
          and storage services, Firebase Cloud Messaging for Android push
          notifications, and payment providers where a payment method is used.
          External learning and file services may be used when a course resource
          links to them. These providers process information under their own terms
          and privacy documentation. The final policy must identify every provider,
          its data categories, purposes, retention and relevant transfer locations
          used by the production configuration.
        </p>

        <h2>Payments and records</h2>
        <p>
          Payment credentials are handled by the selected payment provider. Statistics
          Lover may retain order, payment-reference, invoice and receipt information
          for accounting, fraud prevention, dispute handling and other legal
          obligations. Deleting an account does not necessarily erase records that
          must be retained by law; personal information in retained records should
          be restricted or anonymised where legally permitted.
        </p>

        <h2>Security and retention</h2>
        <p>
          We use access controls and service-provider security features to protect
          information. No online service can guarantee absolute security. Information
          is retained for as long as needed to provide the service and meet applicable
          legal, accounting, security and dispute-resolution obligations.
        </p>

        <h2>Your choices and account deletion</h2>
        <p>
          You may request access, correction or deletion of personal information,
          subject to identity verification and lawful retention requirements. Account
          deletion must remove or de-identify eligible account information while
          preserving records that must legally remain. A verified, operational
          in-app deletion control and public web deletion-request form are still
          being implemented. Until those controls are available, contact us using
          the details below to request assistance; do not send passwords or payment
          credentials.
        </p>

        <h2>Children and age-related use</h2>
        <p>
          The service is intended for its declared learning audience. The publisher
          must complete the Play Console target-audience and children-related
          declarations accurately and apply any required parental-consent practices
          before release.
        </p>

        <h2>Contact</h2>
        <p>
          For privacy questions or an account-deletion request, contact Statistics
          Lover by telephone at <a href={`tel:+91${siteConfig.phone}`}>+91 {siteConfig.phone}</a>
          {' '}or via <a href={`https://wa.me/${siteConfig.whatsappNumber}`}>WhatsApp</a>.
          A monitored privacy/support email address must be added before Play Store
          submission.
        </p>
        <p><Link to="/">Return to Statistics Lover</Link></p>
      </div>
    </main>
  )
}
