import { requireSupabase } from '../../services/supabase/client'
import type { QuestionVisual } from './questionBankService'

export interface TestAnalyticsSummary{
  attemptCount:number
  studentCount:number
  averagePercentage:number
  latestStudentAveragePercentage:number
  scheduledAttemptCount:number
  practiceAttemptCount:number
  highestPercentage:number
  lowestPercentage:number
  averageScore:number
  averageMaxScore:number
}
export interface TestQuestionAnalytics{
  questionId:string
  sectionTitle:string
  sectionPosition:number
  questionPosition:number
  prompt:string
  visualContent:QuestionVisual[]
  type:string
  attempts:number
  answered:number
  correct:number
  accuracyPercentage:number|null
  averageAwarded:number
  marks:number
}

export interface TestSubjectAnalytics{
  subjectId:string
  subjectTitle:string
  questions:number
  responses:number
  answered:number
  correct:number
  accuracyPercentage:number|null
  score:number
  maxScore:number
  scorePercentage:number|null
}

export interface BatchAssessmentAnalyticsSummary{
  attemptCount:number
  studentCount:number
  testsWithResults:number
  averagePercentage:number
  latestStudentAveragePercentage:number
  scheduledAttemptCount:number
  practiceAttemptCount:number
}

export interface BatchAssessmentAnalyticsCategory{
  categoryId:string
  categoryType:'subject'|'section'
  categoryTitle:string
  questions:number
  responses:number
  answered:number
  correct:number
  accuracyPercentage:number|null
  score:number
  maxScore:number
  scorePercentage:number|null
}

export interface BatchAssessmentAnalytics{
  summary:BatchAssessmentAnalyticsSummary
  categories:BatchAssessmentAnalyticsCategory[]
}

export function calculateResponseAccuracy(correct:number,answered:number):number|null{
  if(!Number.isFinite(correct)||!Number.isFinite(answered)||answered<=0)return null
  return Math.max(0,Math.min(100,correct/answered*100))
}
export interface TestAttemptAnalytics{
  attemptId:string
  studentId:string
  fullName:string|null
  email:string|null
  score:number
  maxScore:number
  percentage:number
  submittedAt:string|null
  attemptNumber:number
}
export interface TestAnalytics{
  summary:TestAnalyticsSummary
  subjects:TestSubjectAnalytics[]
  questions:TestQuestionAnalytics[]
  recentAttempts:TestAttemptAnalytics[]
}

export interface StudentAnalyticsSummary{
  attemptCount:number
  averagePercentage:number
  bestPercentage:number
  totalCorrect:number
  totalIncorrect:number
  totalUnanswered:number
}
export interface StudentSubjectAnalytics{
  subjectId:string
  subjectTitle:string
  questions:number
  answered:number
  correct:number
  accuracyPercentage:number
  score:number
  maxScore:number
  scorePercentage:number
}
export interface StudentAttemptAnalytics{
  attemptId:string
  scheduleId:string
  testTitle:string
  score:number
  maxScore:number
  percentage:number
  submittedAt:string|null
  attemptNumber:number
}
export interface StudentSectionAnalytics {
  sectionTitle: string
  questions: number
  answered: number
  correct: number
  score: number
  maxScore: number
  accuracyPercentage: number
  scorePercentage: number
}
export interface StudentAssessmentRank { rank: number | null; cohortSize: number; averagePercentage: number | null }
export interface StudentAssessmentAnalytics{
  summary:StudentAnalyticsSummary
  subjects:StudentSubjectAnalytics[]
  sections:StudentSectionAnalytics[]
  rank: StudentAssessmentRank
  recentAttempts:StudentAttemptAnalytics[]
}

type RawTestAnalytics={
  summary?:{attempt_count?:number;student_count?:number;average_percentage?:number;latest_student_average_percentage?:number;scheduled_attempt_count?:number;practice_attempt_count?:number;highest_percentage?:number;lowest_percentage?:number;average_score?:number;average_max_score?:number}
  subjects?:Array<{subject_id:string;subject_title:string;questions:number;responses:number;answered:number;correct:number;accuracy_percentage:number|null;score:number;max_score:number;score_percentage:number|null}>
  questions?:Array<{source_question_id:string;section_title:string;section_position:number;question_position:number;prompt:string;visual_content?:QuestionVisual[];type:string;attempts:number;answered:number;correct:number;accuracy_percentage:number|null;average_awarded:number;marks:number}>
  recent_attempts?:Array<{attempt_id:string;student_id:string;full_name:string|null;email:string|null;score:number;max_score:number;percentage:number;submitted_at:string|null;attempt_number:number}>
}
type RawBatchAnalytics={
  summary?:{attempt_count?:number;student_count?:number;tests_with_results?:number;average_percentage?:number;latest_student_average_percentage?:number;scheduled_attempt_count?:number;practice_attempt_count?:number}
  categories?:Array<{category_id:string;category_type:'subject'|'section';category_title:string;questions:number;responses:number;answered:number;correct:number;accuracy_percentage:number|null;score:number;max_score:number;score_percentage:number|null}>
}
type RawStudentAnalytics={
  summary?:{attempt_count?:number;average_percentage?:number;best_percentage?:number;total_correct?:number;total_incorrect?:number;total_unanswered?:number}
  subjects?:Array<{subject_id:string;subject_title:string;questions:number;answered:number;correct:number;accuracy_percentage:number;score:number;max_score:number;score_percentage:number}>
  recent_attempts?:Array<{attempt_id:string;test_title:string;score:number;max_score:number;percentage:number;submitted_at:string|null;attempt_number:number}>
}

const numeric=(value:number|undefined)=>Number(value??0)

export async function loadAssessmentTestAnalytics(testId:string):Promise<TestAnalytics>{
  const {data,error}=await requireSupabase().rpc('get_assessment_test_analytics',{target_test:testId})
  if(error)throw error
  const raw=(data??{}) as RawTestAnalytics
  return{
    summary:{
      attemptCount:numeric(raw.summary?.attempt_count),studentCount:numeric(raw.summary?.student_count),
      averagePercentage:numeric(raw.summary?.average_percentage),
      latestStudentAveragePercentage:numeric(raw.summary?.latest_student_average_percentage),
      scheduledAttemptCount:numeric(raw.summary?.scheduled_attempt_count),
      practiceAttemptCount:numeric(raw.summary?.practice_attempt_count),
      highestPercentage:numeric(raw.summary?.highest_percentage),
      lowestPercentage:numeric(raw.summary?.lowest_percentage),averageScore:numeric(raw.summary?.average_score),
      averageMaxScore:numeric(raw.summary?.average_max_score),
    },
    subjects:(raw.subjects??[]).map((s)=>({
      subjectId:s.subject_id,subjectTitle:s.subject_title,questions:numeric(s.questions),responses:numeric(s.responses),
      answered:numeric(s.answered),correct:numeric(s.correct),
      accuracyPercentage:s.accuracy_percentage===null?null:numeric(s.accuracy_percentage),
      score:numeric(s.score),maxScore:numeric(s.max_score),
      scorePercentage:s.score_percentage===null?null:numeric(s.score_percentage),
    })),
    questions:(raw.questions??[]).map((q)=>({
      questionId:q.source_question_id,sectionTitle:q.section_title||'General section',
      sectionPosition:numeric(q.section_position),questionPosition:numeric(q.question_position),
      prompt:q.prompt,visualContent:Array.isArray(q.visual_content)?q.visual_content:[],type:q.type,
      attempts:numeric(q.attempts),answered:numeric(q.answered),correct:numeric(q.correct),
      accuracyPercentage:q.accuracy_percentage===null?null:numeric(q.accuracy_percentage),
      averageAwarded:numeric(q.average_awarded),marks:numeric(q.marks),
    })),
    recentAttempts:(raw.recent_attempts??[]).map((a)=>({attemptId:a.attempt_id,studentId:a.student_id,fullName:a.full_name,email:a.email,score:numeric(a.score),maxScore:numeric(a.max_score),percentage:numeric(a.percentage),submittedAt:a.submitted_at,attemptNumber:numeric(a.attempt_number)})),
  }
}

export async function loadAssessmentBatchAnalytics(batchId:string):Promise<BatchAssessmentAnalytics>{
  const {data,error}=await requireSupabase().rpc('get_assessment_batch_analytics',{target_batch:batchId})
  if(error)throw error
  const raw=(data??{}) as RawBatchAnalytics
  return{
    summary:{
      attemptCount:numeric(raw.summary?.attempt_count),
      studentCount:numeric(raw.summary?.student_count),
      testsWithResults:numeric(raw.summary?.tests_with_results),
      averagePercentage:numeric(raw.summary?.average_percentage),
      latestStudentAveragePercentage:numeric(raw.summary?.latest_student_average_percentage),
      scheduledAttemptCount:numeric(raw.summary?.scheduled_attempt_count),
      practiceAttemptCount:numeric(raw.summary?.practice_attempt_count),
    },
    categories:(raw.categories??[]).map((category)=>({
      categoryId:category.category_id,
      categoryType:category.category_type,
      categoryTitle:category.category_title,
      questions:numeric(category.questions),
      responses:numeric(category.responses),
      answered:numeric(category.answered),
      correct:numeric(category.correct),
      accuracyPercentage:category.accuracy_percentage===null?null:numeric(category.accuracy_percentage),
      score:numeric(category.score),
      maxScore:numeric(category.max_score),
      scorePercentage:category.score_percentage===null?null:numeric(category.score_percentage),
    })),
  }
}

export async function loadMyAssessmentAnalytics(batchId:string):Promise<StudentAssessmentAnalytics>{
  const {data,error}=await requireSupabase().rpc('get_my_assessment_analytics',{target_batch:batchId})
  if(error)throw error
  const raw=(data??{}) as RawStudentAnalytics
  const {data:rankData,error:rankError}=await requireSupabase().rpc('get_my_assessment_batch_rank',{target_batch:batchId})
  if(rankError)throw rankError
  const rankRaw=(rankData??{}) as {rank:number|null;cohort_size?:number;average_percentage:number|null}
  const recentAttempts=(raw.recent_attempts??[])
  const attemptIds=recentAttempts.map((attempt)=>attempt.attempt_id)
  const scheduleByAttempt=new Map<string,string>()
  if(attemptIds.length){
    const {data:attemptRows,error:attemptError}=await requireSupabase()
      .from('assessment_attempts').select('id,schedule_id').in('id',attemptIds)
    if(attemptError)throw attemptError
    for(const row of (attemptRows??[]) as Array<{id:string;schedule_id:string}>){
      scheduleByAttempt.set(row.id,row.schedule_id)
    }
  }
  const sectionsByTitle = new Map<string,{questions:number;answered:number;correct:number;score:number;maxScore:number}>()
  if(attemptIds.length){
    const {data:questionRows,error:questionError}=await requireSupabase()
      .from('assessment_attempt_questions')
      .select('attempt_id,section_title,marks,was_answered,is_correct,awarded_score')
      .in('attempt_id',attemptIds)
    if(questionError)throw questionError
    for(const row of (questionRows??[]) as Array<{attempt_id:string;section_title:string|null;marks:number|string;was_answered:boolean;is_correct:boolean|null;awarded_score:number|string|null}>){
      const title=row.section_title?.trim()||'General'
      const current=sectionsByTitle.get(title)??{questions:0,answered:0,correct:0,score:0,maxScore:0}
      current.questions+=1
      current.answered+=row.was_answered?1:0
      current.correct+=row.is_correct===true?1:0
      current.score+=Number(row.awarded_score??0)
      current.maxScore+=Number(row.marks??0)
      sectionsByTitle.set(title,current)
    }
  }
  const sections=[...sectionsByTitle.entries()].map(([sectionTitle,item])=>({
    sectionTitle,...item,
    accuracyPercentage:item.answered?item.correct/item.answered*100:0,
    scorePercentage:item.maxScore?item.score/item.maxScore*100:0,
  }))
  return{
    summary:{
      attemptCount:numeric(raw.summary?.attempt_count),averagePercentage:numeric(raw.summary?.average_percentage),
      bestPercentage:numeric(raw.summary?.best_percentage),totalCorrect:numeric(raw.summary?.total_correct),
      totalIncorrect:numeric(raw.summary?.total_incorrect),totalUnanswered:numeric(raw.summary?.total_unanswered),
    },
    subjects:(raw.subjects??[]).map((s)=>({subjectId:s.subject_id,subjectTitle:s.subject_title,questions:numeric(s.questions),answered:numeric(s.answered),correct:numeric(s.correct),accuracyPercentage:numeric(s.accuracy_percentage),score:numeric(s.score),maxScore:numeric(s.max_score),scorePercentage:numeric(s.score_percentage)})),
    sections,
    rank:{rank:rankRaw.rank===null?null:Number(rankRaw.rank),cohortSize:numeric(rankRaw.cohort_size),averagePercentage:rankRaw.average_percentage===null?null:Number(rankRaw.average_percentage)},
    recentAttempts:recentAttempts.flatMap((a)=>{
      const scheduleId=scheduleByAttempt.get(a.attempt_id)
      return scheduleId?[{attemptId:a.attempt_id,scheduleId,testTitle:a.test_title,score:numeric(a.score),maxScore:numeric(a.max_score),percentage:numeric(a.percentage),submittedAt:a.submitted_at,attemptNumber:numeric(a.attempt_number)}]:[]
    }),
  }
}


/** Private insights returned only for the signed-in student with access to this batch. */
export interface StudentTopicAnalytics {
  moduleId: string
  moduleTitle: string
  subjectTitle: string
  source: 'module' | 'test_section'
  questions: number
  answered: number
  correct: number
  accuracyPercentage: number
}
export interface StudentTestRanking {
  testTitle: string
  rank: number
  participants: number
  bestPercentage: number
}
export interface StudentAssessmentInsights {
  topics: StudentTopicAnalytics[]
  latestTestRank: StudentTestRanking | null
}
type RawStudentInsights = {
  topics?: Array<{
    module_id: string
    module_title: string
    subject_title: string
    source: 'module' | 'test_section'
    questions: number
    answered: number
    correct: number
    accuracy_percentage: number
  }>
  latest_test_rank?: {
    test_title: string
    rank: number
    participants: number
    best_percentage: number
  } | null
}

/** Loads release-aware topic accuracy and private latest-test ranking. */
export async function loadMyAssessmentInsights(batchId: string): Promise<StudentAssessmentInsights> {
  const { data, error } = await requireSupabase().rpc('get_my_assessment_insights', { target_batch: batchId })
  if (error) throw error
  const raw = (data ?? {}) as RawStudentInsights
  return {
    topics: (raw.topics ?? []).map((topic) => ({
      moduleId: topic.module_id,
      moduleTitle: topic.module_title,
      subjectTitle: topic.subject_title,
      source: topic.source === 'module' ? 'module' : 'test_section',
      questions: numeric(topic.questions),
      answered: numeric(topic.answered),
      correct: numeric(topic.correct),
      accuracyPercentage: numeric(topic.accuracy_percentage),
    })),
    latestTestRank: raw.latest_test_rank ? {
      testTitle: raw.latest_test_rank.test_title,
      rank: Number(raw.latest_test_rank.rank),
      participants: numeric(raw.latest_test_rank.participants),
      bestPercentage: numeric(raw.latest_test_rank.best_percentage),
    } : null,
  }
}
