import {useCallback,useEffect,useMemo,useState} from 'react'
import {Link} from 'react-router-dom'
import {
  getAnnouncementAttachmentDownloadUrl,getAnnouncementAttachmentPreviewUrl,loadMyLearningEngagement,
  loadMyNotifications,loadMyStudentNotificationPreferences,loadMyUpcomingLiveClasses,
  listAnnouncementAttachments,markAllNotificationsRead,markNotificationRead,
  saveMyStudentNotificationPreferences,
  type AnnouncementAttachment,type InAppNotification,type StudentEngagementSummary,
  type StudentLiveClass,type StudentNotificationPreferences,
} from './announcementService'

type Category='all'|'live'|'announcements'|'assessments'|'learning'|'achievements'
const categoryLabels:Record<Category,string>={all:'All updates',live:'Live classes',announcements:'Announcements',assessments:'Tests & results',learning:'Learning updates',achievements:'Achievements'}
const preferenceLabels=[
  {key:'liveClassesEnabled',label:'Live class alerts',description:'Class schedules, 15-minute reminders and start updates.'},
  {key:'announcementsEnabled',label:'Announcements',description:'Important notices from your course team.'},
  {key:'assessmentsEnabled',label:'Tests and results',description:'Test schedules, deadlines and result releases.'},
  {key:'learningUpdatesEnabled',label:'Learning updates',description:'New study material, assignments and course resources.'},
  {key:'achievementsEnabled',label:'Achievements',description:'Practice milestones and learning streaks.'},
  {key:'weeklySummaryEnabled',label:'Weekly learning recap',description:'A summary of your practice and class attendance.'},
  {key:'practiceRemindersEnabled',label:'Daily practice reminder',description:'A gentle reminder when you have not practised that day.'},
] as const

function categoryFor(item:InAppNotification):Exclude<Category,'all'> {
  const kind=item.kind.toLowerCase(),source=(item.sourceType??'').toLowerCase()
  if(kind.startsWith('live_classroom')||source.startsWith('live_class'))return 'live'
  if(kind==='announcement'||source==='announcement')return 'announcements'
  if(kind.includes('achievement')||source.includes('achievement'))return 'achievements'
  if(kind.includes('assessment')||kind.includes('test')||source.includes('assessment')||source.startsWith('test_'))return 'assessments'
  return 'learning'
}
function isEnabled(category:Exclude<Category,'all'>,p:StudentNotificationPreferences){
  return category==='live'?p.liveClassesEnabled:category==='announcements'?p.announcementsEnabled:
    category==='assessments'?p.assessmentsEnabled:category==='achievements'?p.achievementsEnabled:
    category==='learning'?p.learningUpdatesEnabled:true
}
function notificationEnabled(item:InAppNotification,p:StudentNotificationPreferences){
  if(item.kind==='practice_reminder'||item.sourceType==='practice_reminder')return p.practiceRemindersEnabled
  if(item.kind==='weekly_learning_summary'||item.sourceType==='weekly_learning_summary')return p.weeklySummaryEnabled
  return isEnabled(categoryFor(item),p)
}
function dateLabel(value:string){
  const date=new Date(value)
  return Number.isNaN(date.getTime())?'':new Intl.DateTimeFormat(undefined,{weekday:'short',day:'numeric',month:'short',hour:'numeric',minute:'2-digit'}).format(date)
}
function countdown(value:string,now:number){
  const minutes=Math.max(0,Math.ceil((new Date(value).getTime()-now)/60000))
  if(minutes===0)return 'Starting now'
  if(minutes<60)return `Starts in ${minutes} min`
  const hours=Math.floor(minutes/60),rest=minutes%60
  return rest?`Starts in ${hours}h ${rest}m`:`Starts in ${hours}h`
}

function LiveClassCard({item,now}:{item:StudentLiveClass;now:number}){
  const live=item.sessionStatus==='live'||item.sessionStatus==='open'||Boolean(item.startedAt)
  const canJoin=new Date(item.joinOpensAt).getTime()<=now&&new Date(item.endsAt).getTime()>now
  return <article className={`engagement-live-card${live?' is-live':''}`}>
    <div className="engagement-live-top"><span className={`engagement-live-status${live?' is-live':''}`}>{live?'LIVE':'UPCOMING'}</span><span>{dateLabel(item.scheduledAt)}</span></div>
    <h3>{item.lectureTitle}</h3>
    <p>{item.courseTitle} · {item.batchTitle}</p>
    <div className="engagement-live-meta"><span>{item.subjectTitle}</span><span>{item.durationMinutes} min</span><span>With {item.teacherName}</span></div>
    <div className="engagement-live-bottom">
      <strong>{live?'Your class is in progress':countdown(item.scheduledAt,now)}</strong>
      {canJoin?<Link className="button button-small" to={item.actionUrl}>Join class</Link>:
        <span className="engagement-join-locked">{live?'Join window closed':`Join opens ${dateLabel(item.joinOpensAt)}`}</span>}
    </div>
  </article>
}

function AttachmentPreviews({notification}:{notification:InAppNotification}){
  const [items,setItems]=useState<Array<{attachment:AnnouncementAttachment;url:string;downloadUrl:string|null}>>([])
  const [error,setError]=useState('')
  useEffect(()=>{
    let active=true
    const attachmentsPromise=notification.sourceType==='announcement'&&notification.sourceId
      ?listAnnouncementAttachments(notification.sourceId):Promise.resolve([])
    void attachmentsPromise.then(async attachments=>{
      const resolved=await Promise.all(attachments.map(async attachment=>{
        const url=await getAnnouncementAttachmentPreviewUrl(attachment.storagePath)
        const downloadUrl=attachment.allowDownload
          ?await getAnnouncementAttachmentDownloadUrl(attachment.storagePath,attachment.fileName).catch(()=>null)
          :null
        return {attachment,url,downloadUrl}
      }))
      if(active)setItems(resolved)
    }).catch(reason=>{if(active)setError(reason instanceof Error?reason.message:'Attachment preview unavailable.')})
    return()=>{active=false}
  },[notification.sourceId,notification.sourceType])
  if(error)return <p className="notification-media-error">{error}</p>
  if(!items.length)return null
  return <div className="notification-attachment-grid">{items.map(({attachment,url,downloadUrl})=><div className="notification-attachment" key={attachment.id}>
    {attachment.mediaKind==='image'?<img src={url} alt={attachment.fileName} loading="lazy"/>:
      attachment.mediaKind==='video'?<video src={url} controls playsInline preload="metadata"/>:
      <iframe src={`${url}#toolbar=0&navpanes=0&view=FitH`} title={attachment.fileName} loading="lazy"/>}
    <div className="notification-attachment-footer"><span>{attachment.fileName}</span>
      {downloadUrl&&<a href={downloadUrl} download={attachment.fileName}>Download</a>}
    </div>
  </div>)}</div>
}

export function NotificationsPage(){
  const [notifications,setNotifications]=useState<InAppNotification[]>([])
  const [liveClasses,setLiveClasses]=useState<StudentLiveClass[]>([])
  const [engagement,setEngagement]=useState<StudentEngagementSummary|null>(null)
  const [preferences,setPreferences]=useState<StudentNotificationPreferences|null>(null)
  const [category,setCategory]=useState<Category>('all')
  const [loading,setLoading]=useState(true)
  const [busy,setBusy]=useState(false)
  const [savingPreferences,setSavingPreferences]=useState(false)
  const [error,setError]=useState('')
  const [notice,setNotice]=useState('')
  const [now,setNow]=useState(0)

  const refresh=useCallback(async()=>{
    const results=await Promise.allSettled([
      loadMyNotifications(),loadMyUpcomingLiveClasses(),loadMyLearningEngagement(),loadMyStudentNotificationPreferences(),
    ])
    if(results[0].status==='fulfilled')setNotifications(results[0].value)
    else setError(results[0].reason instanceof Error?results[0].reason.message:'Notifications could not be loaded.')
    if(results[1].status==='fulfilled')setLiveClasses(results[1].value)
    if(results[2].status==='fulfilled')setEngagement(results[2].value)
    if(results[3].status==='fulfilled')setPreferences(results[3].value)
    setLoading(false)
  },[])

  useEffect(()=>{
    const initialLoad=window.setTimeout(()=>void refresh(),0)
    const clockStart=window.setTimeout(()=>setNow(Date.now()),0)
    const tick=window.setInterval(()=>setNow(Date.now()),1000)
    const reload=()=>void refresh()
    window.addEventListener('statistics-lover:notifications-updated',reload)
    return()=>{window.clearTimeout(initialLoad);window.clearTimeout(clockStart);window.clearInterval(tick);window.removeEventListener('statistics-lover:notifications-updated',reload)}
  },[refresh])

  const visibleNotifications=useMemo(()=>{
    return notifications.filter(item=>{
      if(preferences&&!notificationEnabled(item,preferences))return false
      return category==='all'||categoryFor(item)===category
    })
  },[notifications,category,preferences])
  const unreadCount=visibleNotifications.filter(item=>!item.readAt).length
  const counts=useMemo(()=>Object.fromEntries((Object.keys(categoryLabels) as Category[]).map(key=>[
    key,key==='all'?notifications.filter(n=>!n.readAt&&(!preferences||notificationEnabled(n,preferences))).length:
      notifications.filter(n=>!n.readAt&&categoryFor(n)===key&&(!preferences||notificationEnabled(n,preferences))).length,
  ])) as Record<Category,number>,[notifications,preferences])

  async function markRead(id:string){
    setBusy(true);setError('');setNotice('')
    try{await markNotificationRead(id);setNotifications(current=>current.map(item=>item.id===id?{...item,readAt:new Date().toISOString()}:item))}
    catch(reason){setError(reason instanceof Error?reason.message:'Could not mark the update as read.')}
    finally{setBusy(false)}
  }
  async function markAllRead(){
    setBusy(true);setError('');setNotice('')
    try{await markAllNotificationsRead();setNotifications(current=>current.map(item=>({...item,readAt:item.readAt??new Date().toISOString()})));setNotice('All updates marked as read.')}
    catch(reason){setError(reason instanceof Error?reason.message:'Could not mark updates as read.')}
    finally{setBusy(false)}
  }
  async function updatePreference(key:keyof StudentNotificationPreferences,value:boolean|string){
    if(!preferences)return
    const next={...preferences,[key]:value} as StudentNotificationPreferences
    setPreferences(next);setSavingPreferences(true);setError('');setNotice('')
    try{await saveMyStudentNotificationPreferences(next);setNotice('Notification preferences saved.')}
    catch(reason){setPreferences(preferences);setError(reason instanceof Error?reason.message:'Could not save notification preferences.')}
    finally{setSavingPreferences(false)}
  }

  return <section className="notifications-page"><div className="container notifications-shell">
    <header className="notifications-hero"><div><span className="eyebrow">Your learning hub</span><h1>Student engagement center</h1><p>Live classes, course announcements and the small wins that keep you moving.</p></div>
      <div className="notifications-hero-actions"><span className="notification-unread-count">{unreadCount} unread</span><button className="button button-small button-secondary" onClick={()=>void refresh()} disabled={loading}>Refresh</button></div>
    </header>
    {error&&<div className="admin-alert admin-alert-error">{error}</div>}{notice&&<div className="admin-alert admin-alert-success">{notice}</div>}

    {engagement&&<section className="engagement-summary" aria-label="Learning progress">
      <div className="engagement-summary-heading"><div><span className="eyebrow">Your momentum</span><h2>Keep your learning streak alive</h2></div><span className="engagement-week-label">Week of {engagement.weekStarting?new Intl.DateTimeFormat(undefined,{day:'numeric',month:'short'}).format(new Date(`${engagement.weekStarting}T00:00:00`)):'this week'}</span></div>
      <div className="engagement-stat-grid">
        <article><span className="engagement-stat-icon">🔥</span><strong>{engagement.currentStreak}</strong><span>day streak</span></article>
        <article><span className="engagement-stat-icon">✍️</span><strong>{engagement.practiceCompleted}</strong><span>practice sessions</span></article>
        <article><span className="engagement-stat-icon">📚</span><strong>{engagement.practiceThisWeek}</strong><span>practice this week</span></article>
        <article><span className="engagement-stat-icon">🎓</span><strong>{engagement.classesAttendedThisWeek}</strong><span>classes attended</span></article>
      </div>
      <div className="engagement-week-progress"><div><span>{engagement.activeDaysThisWeek} of 7 active days this week</span><strong>{Math.round(engagement.activeDaysThisWeek/7*100)}%</strong></div><span className="engagement-progress-track"><i style={{width:`${Math.min(100,engagement.activeDaysThisWeek/7*100)}%`}}/></span></div>
    </section>}

    <section className="engagement-live-section"><div className="engagement-section-heading"><div><span className="eyebrow">Your timetable</span><h2>Live classes</h2></div><span>{liveClasses.length} upcoming</span></div>
      {!liveClasses.length?<div className="engagement-empty">No upcoming live classes are scheduled for your enrolled batches.</div>:
        <div className="engagement-live-grid">{liveClasses.map(item=><LiveClassCard item={item} now={now} key={item.sessionId}/>)}</div>}
    </section>

    <section className="student-notification-center">
      <div className="engagement-section-heading"><div><span className="eyebrow">Stay in the loop</span><h2>Notifications</h2></div>
        <button className="admin-text-button" disabled={busy||!unreadCount} onClick={()=>void markAllRead()}>Mark all as read</button>
      </div>
      <div className="notification-category-tabs" role="tablist" aria-label="Notification categories">
        {(Object.keys(categoryLabels) as Category[]).map(key=><button key={key} className={category===key?'is-active':''} onClick={()=>setCategory(key)} role="tab" aria-selected={category===key}>
          {categoryLabels[key]}{counts[key]>0&&<span>{counts[key]}</span>}
        </button>)}
      </div>
      {loading?<div className="engagement-empty">Loading your updates…</div>:!visibleNotifications.length?
        <div className="engagement-empty">{category==='all'?'You are all caught up.':'No updates in this category yet.'}</div>:
        <div className="notification-list">{visibleNotifications.map(item=><article className={item.readAt?'':'is-unread'} key={item.id}>
          <span className="notification-dot" aria-hidden="true"/>
          <div className="notification-content"><div className="notification-title-row"><strong>{item.title}</strong><time>{dateLabel(item.availableAt)}</time></div>
            <p>{item.body}</p><AttachmentPreviews notification={item}/>
            <div className="notification-actions">{item.actionUrl&&<Link to={item.actionUrl} onClick={()=>{if(!item.readAt)void markRead(item.id)}}>Open update</Link>}
              {!item.readAt&&<button disabled={busy} onClick={()=>void markRead(item.id)}>I've read this</button>}
              {item.readAt&&<span className="notification-read-label">Read</span>}
            </div>
          </div>
        </article>)}</div>}
    </section>

    {preferences&&<details className="engagement-preferences"><summary><span><strong>Notification preferences</strong><small>Choose which updates reach your inbox and phone.</small></span><span>{savingPreferences?'Saving…':'Manage preferences'}</span></summary>
      <div className="engagement-preferences-grid">{preferenceLabels.map(option=><label key={option.key} className="engagement-preference-row">
        <span><strong>{option.label}</strong><small>{option.description}</small></span>
        <input type="checkbox" checked={Boolean(preferences[option.key])} disabled={savingPreferences} onChange={event=>void updatePreference(option.key,event.target.checked)}/>
      </label>)}</div>
      <label className="engagement-reminder-time"><span><strong>Daily practice reminder time</strong><small>Uses India Standard Time for your account.</small></span>
        <input type="time" value={preferences.practiceReminderTime} disabled={savingPreferences||!preferences.practiceRemindersEnabled} onChange={event=>setPreferences(current=>current&&({...current,practiceReminderTime:event.target.value}))} onBlur={event=>void updatePreference('practiceReminderTime',event.target.value)}/>
      </label>
      <p className="engagement-preferences-note">Daily practice reminders are off until you enable them. You can change these settings at any time.</p>
    </details>}
  </div></section>
}
