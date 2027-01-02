import { requireSupabase } from '../../services/supabase/client'

export type AnnouncementScope='global'|'batch'|'subject'
export type AnnouncementStatus='draft'|'published'|'archived'

export interface ManagedAnnouncement{
  id:string
  scope:AnnouncementScope
  batchId:string|null
  subjectId:string|null
  title:string
  body:string
  status:AnnouncementStatus
  publishAt:string|null
  expiresAt:string|null
  createdAt:string
  updatedAt:string
  mobilePushEnabled:boolean

}
export interface InAppNotification{
  id:string
  kind:string
  sourceType:string|null
  sourceId:string|null
  title:string
  body:string
  actionUrl:string|null
  availableAt:string
  expiresAt:string|null
  readAt:string|null
  createdAt:string
}

type AnnouncementRow={id:string;scope:AnnouncementScope;batch_id:string|null;subject_id:string|null;title:string;body:string;status:AnnouncementStatus;publish_at:string|null;expires_at:string|null;created_at:string;updated_at:string;mobile_push_enabled:boolean}
type NotificationRow={id:string;kind:string;source_type:string|null;source_id:string|null;title:string;body:string;action_url:string|null;available_at:string;expires_at:string|null;read_at:string|null;created_at:string}
type SummaryRow={unread_count:number;total_count:number}
type AnnouncementSaveRow={announcement_id:string;in_app_recipients:number;delivery_channel:'in_app';mobile_push_requested:boolean}

const NOTIFICATION_UPDATE_EVENT='statistics-lover:notifications-updated'
function emitNotificationUpdate(){
  if(typeof window!=='undefined')window.dispatchEvent(new Event(NOTIFICATION_UPDATE_EVENT))
}

export async function listManagedAnnouncements():Promise<ManagedAnnouncement[]>{
  const {data,error}=await requireSupabase().from('announcements').select('id,scope,batch_id,subject_id,title,body,status,publish_at,expires_at,created_at,updated_at,mobile_push_enabled').order('created_at',{ascending:false})
  if(error)throw error
  return ((data??[]) as AnnouncementRow[]).map((r)=>({id:r.id,scope:r.scope,batchId:r.batch_id,subjectId:r.subject_id,title:r.title,body:r.body,status:r.status,publishAt:r.publish_at,expiresAt:r.expires_at,createdAt:r.created_at,updatedAt:r.updated_at,mobilePushEnabled:r.mobile_push_enabled===true}))
}

export async function saveAnnouncement(input:{id:string|null;scope:AnnouncementScope;batchId:string|null;subjectId:string|null;title:string;body:string;status:AnnouncementStatus;publishAt:string|null;expiresAt:string|null;mobilePush:boolean}){
  const {data,error}=await requireSupabase().rpc('save_announcement_with_notifications',{
    target_id:input.id,target_scope:input.scope,target_batch:input.scope==='global'?null:input.batchId,
    target_subject:input.scope==='subject'?input.subjectId:null,target_title:input.title,target_body:input.body,
    target_status:input.status,target_publish_at:input.publishAt,target_expires_at:input.expiresAt,
    target_mobile_push:input.status==='published'&&input.mobilePush,
  })
  if(error)throw error
  const row=data as AnnouncementSaveRow|null
  if(!row?.announcement_id)throw new Error('The announcement could not be saved.')
  emitNotificationUpdate()
  return{
    announcementId:row.announcement_id,
    inAppRecipients:Number(row.in_app_recipients??0),
    mobilePushRequested:row.mobile_push_requested===true,
  }
}

export async function deleteAnnouncement(id:string){
  const client=requireSupabase()
  const attachments=await listAnnouncementAttachments(id)
  if(attachments.length){
    const {error:storageError}=await client.storage.from('announcement-media').remove(attachments.map(item=>item.storagePath))
    if(storageError)throw storageError
  }
  const {error}=await client.from('announcements').delete().eq('id',id)
  if(error)throw error
  emitNotificationUpdate()
}

export async function loadMyNotifications(limit=100):Promise<InAppNotification[]>{
  const {data,error}=await requireSupabase().from('in_app_notifications').select('id,kind,source_type,source_id,title,body,action_url,available_at,expires_at,read_at,created_at').order('available_at',{ascending:false}).limit(limit)
  if(error)throw error
  return ((data??[]) as NotificationRow[]).map((r)=>({id:r.id,kind:r.kind,sourceType:r.source_type,sourceId:r.source_id,title:r.title,body:r.body,actionUrl:r.action_url,availableAt:r.available_at,expiresAt:r.expires_at,readAt:r.read_at,createdAt:r.created_at}))
}

export async function loadNotificationSummary(){
  const {data,error}=await requireSupabase().rpc('get_my_notification_summary')
  if(error)throw error
  const row=((data??[]) as SummaryRow[])[0]
  return{unreadCount:Number(row?.unread_count??0),totalCount:Number(row?.total_count??0)}
}
export async function markNotificationRead(id:string){
  const {error}=await requireSupabase().rpc('mark_notification_read',{target_notification:id})
  if(error)throw error
  emitNotificationUpdate()
}
export async function markAllNotificationsRead(){
  const {error}=await requireSupabase().rpc('mark_all_notifications_read')
  if(error)throw error
  emitNotificationUpdate()
}


export type AnnouncementMediaKind = 'image' | 'pdf' | 'video'
export interface AnnouncementAttachment {
  id:string
  announcementId:string
  storagePath:string
  fileName:string
  mimeType:string
  fileSizeBytes:number
  mediaKind:AnnouncementMediaKind
  allowDownload:boolean
  position:number
}
type AttachmentRow={id:string;announcement_id:string;storage_path:string;file_name:string;mime_type:string;file_size_bytes:number;media_kind:AnnouncementMediaKind;allow_download:boolean;position:number}

export interface StudentLiveClass {
  sessionId:string
  lectureId:string
  batchId:string
  batchTitle:string
  courseTitle:string
  subjectTitle:string
  moduleTitle:string
  lectureTitle:string
  teacherName:string
  scheduledAt:string
  joinOpensAt:string
  endsAt:string
  startedAt:string|null
  sessionStatus:'scheduled'|'live'|'open'|'ended'|'cancelled'
  durationMinutes:number
  actionUrl:string
}
export interface StudentEngagementSummary {
  currentStreak:number
  practiceCompleted:number
  practiceThisWeek:number
  classesAttendedThisWeek:number
  activeDaysThisWeek:number
  weekStarting:string
  timezone:string
}
export interface StudentNotificationPreferences {
  liveClassesEnabled:boolean
  announcementsEnabled:boolean
  assessmentsEnabled:boolean
  learningUpdatesEnabled:boolean
  achievementsEnabled:boolean
  practiceRemindersEnabled:boolean
  weeklySummaryEnabled:boolean
  practiceReminderTime:string
}
const defaultStudentNotificationPreferences:StudentNotificationPreferences={
  liveClassesEnabled:true,announcementsEnabled:true,assessmentsEnabled:true,
  learningUpdatesEnabled:true,achievementsEnabled:true,practiceRemindersEnabled:false,
  weeklySummaryEnabled:true,practiceReminderTime:'18:00',
}

function mapAttachment(row:AttachmentRow):AnnouncementAttachment {
  return {
    id:row.id,announcementId:row.announcement_id,storagePath:row.storage_path,
    fileName:row.file_name,mimeType:row.mime_type,fileSizeBytes:Number(row.file_size_bytes),
    mediaKind:row.media_kind,allowDownload:row.allow_download,position:row.position,
  }
}

export async function listAnnouncementAttachments(announcementId:string):Promise<AnnouncementAttachment[]> {
  const {data,error}=await requireSupabase().from('announcement_attachments')
    .select('id,announcement_id,storage_path,file_name,mime_type,file_size_bytes,media_kind,allow_download,position')
    .eq('announcement_id',announcementId).order('position',{ascending:true}).order('created_at',{ascending:true})
  if(error)throw error
  return ((data??[]) as AttachmentRow[]).map(mapAttachment)
}

export async function uploadAnnouncementAttachment(
  announcementId:string,file:File,allowDownload:boolean,position=0
):Promise<AnnouncementAttachment> {
  const supported=new Set(['image/jpeg','image/png','image/webp','image/gif','application/pdf','video/mp4','video/webm'])
  if(!supported.has(file.type))throw new Error('Choose an image, PDF, MP4 or WebM file.')
  if(file.size<=0||file.size>50*1024*1024)throw new Error('Each attachment must be smaller than 50 MB.')
  const safeName=file.name.replace(/[^a-zA-Z0-9._-]/g,'_').slice(-180)||'attachment'
  const path=`${announcementId}/${crypto.randomUUID()}-${safeName}`
  const client=requireSupabase()
  const {error:uploadError}=await client.storage.from('announcement-media').upload(path,file,{
    contentType:file.type,cacheControl:'900',upsert:false,
  })
  if(uploadError)throw uploadError
  const mediaKind:AnnouncementMediaKind=file.type.startsWith('image/')?'image':file.type==='application/pdf'?'pdf':'video'
  const {data,error}=await client.from('announcement_attachments').insert({
    announcement_id:announcementId,storage_path:path,file_name:file.name,
    mime_type:file.type,file_size_bytes:file.size,media_kind:mediaKind,
    allow_download:allowDownload,position,
  }).select('id,announcement_id,storage_path,file_name,mime_type,file_size_bytes,media_kind,allow_download,position').single()
  if(error){
    await client.storage.from('announcement-media').remove([path]).catch(()=>undefined)
    throw error
  }
  return mapAttachment(data as AttachmentRow)
}

export async function deleteAnnouncementAttachment(item:AnnouncementAttachment):Promise<void> {
  const client=requireSupabase()
  const {error:storageError}=await client.storage.from('announcement-media').remove([item.storagePath])
  if(storageError)throw storageError
  const {error}=await client.from('announcement_attachments').delete().eq('id',item.id)
  if(error)throw error
}

export async function getAnnouncementAttachmentPreviewUrl(storagePath:string):Promise<string> {
  const {data,error}=await requireSupabase().storage.from('announcement-media').createSignedUrl(storagePath,15*60)
  if(error)throw error
  if(!data?.signedUrl)throw new Error('The attachment preview could not be opened.')
  return data.signedUrl
}

export async function getAnnouncementAttachmentDownloadUrl(storagePath:string,fileName:string):Promise<string> {
  const {data,error}=await requireSupabase().storage.from('announcement-media')
    .createSignedUrl(storagePath,15*60,{download:fileName})
  if(error)throw error
  if(!data?.signedUrl)throw new Error('The attachment download could not be prepared.')
  return data.signedUrl
}

export async function loadMyUpcomingLiveClasses():Promise<StudentLiveClass[]> {
  const {data,error}=await requireSupabase().rpc('get_my_upcoming_live_classes')
  if(error)throw error
  return ((data??[]) as Array<Record<string,unknown>>).map((row)=>({
    sessionId:String(row.session_id),lectureId:String(row.lecture_id),batchId:String(row.batch_id),
    batchTitle:String(row.batch_title??''),courseTitle:String(row.course_title??''),
    subjectTitle:String(row.subject_title??''),moduleTitle:String(row.module_title??''),
    lectureTitle:String(row.lecture_title??''),teacherName:String(row.teacher_name??''),
    scheduledAt:String(row.scheduled_at),joinOpensAt:String(row.join_opens_at),endsAt:String(row.ends_at),
    startedAt:row.started_at?String(row.started_at):null,durationMinutes:Number(row.duration_minutes??0),
    sessionStatus:String(row.session_status??'scheduled') as StudentLiveClass['sessionStatus'],
    actionUrl:String(row.action_url??'/dashboard'),
  }))
}

export async function loadMyLearningEngagement():Promise<StudentEngagementSummary> {
  const {data,error}=await requireSupabase().rpc('get_my_learning_engagement')
  if(error)throw error
  const row=(data??{}) as Record<string,unknown>
  return {
    currentStreak:Number(row.currentStreak??0),practiceCompleted:Number(row.practiceCompleted??0),
    practiceThisWeek:Number(row.practiceThisWeek??0),classesAttendedThisWeek:Number(row.classesAttendedThisWeek??0),
    activeDaysThisWeek:Number(row.activeDaysThisWeek??0),weekStarting:String(row.weekStarting??''),
    timezone:String(row.timezone??'Asia/Kolkata'),
  }
}

export async function loadMyStudentNotificationPreferences():Promise<StudentNotificationPreferences> {
  const {data,error}=await requireSupabase().from('notification_preferences')
    .select('live_classes_enabled,announcements_enabled,assessments_enabled,learning_updates_enabled,achievements_enabled,practice_reminders_enabled,weekly_summary_enabled,practice_reminder_time')
    .maybeSingle()
  if(error)throw error
  if(!data)return {...defaultStudentNotificationPreferences}
  return {
    liveClassesEnabled:data.live_classes_enabled,announcementsEnabled:data.announcements_enabled,
    assessmentsEnabled:data.assessments_enabled,learningUpdatesEnabled:data.learning_updates_enabled,
    achievementsEnabled:data.achievements_enabled,practiceRemindersEnabled:data.practice_reminders_enabled,
    weeklySummaryEnabled:data.weekly_summary_enabled,practiceReminderTime:String(data.practice_reminder_time??'18:00').slice(0,5),
  }
}

export async function saveMyStudentNotificationPreferences(p:StudentNotificationPreferences):Promise<void> {
  const {error}=await requireSupabase().rpc('save_my_student_notification_preferences',{
    target_live_classes_enabled:p.liveClassesEnabled,
    target_announcements_enabled:p.announcementsEnabled,
    target_assessments_enabled:p.assessmentsEnabled,
    target_learning_updates_enabled:p.learningUpdatesEnabled,
    target_achievements_enabled:p.achievementsEnabled,
    target_practice_reminders_enabled:p.practiceRemindersEnabled,
    target_weekly_summary_enabled:p.weeklySummaryEnabled,
    target_practice_reminder_time:p.practiceReminderTime,
  })
  if(error)throw error
}
