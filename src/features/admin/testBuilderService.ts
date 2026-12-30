import { requireSupabase } from '../../services/supabase/client'
import { ASSESSMENT_EXPLANATION_MAX_LENGTH } from './questionBankService'
import type { ManagedQuestion } from './questionBankService'

export type AssessmentTestScope='batch'|'subject'
export type AssessmentTestStatus='draft'|'published'|'archived'

export interface TestOnlyQuestion{
  type:ManagedQuestion['type'];prompt:string;explanation:string;options:Array<{text:string;position:number;isCorrect:boolean}>
  answerText:string;numericAnswer:number|null;numericTolerance:number
}
export interface ManagedTestQuestion{
  id:string
  questionId:string|null
  testOnlyQuestion:TestOnlyQuestion|null
  position:number
  marks:number
  negativeMarks:number
  prompt:string
  type:ManagedQuestion['type']
  source:ManagedQuestion['source']
  sourceLabel:string|null
  sourceYear:number|null
}
export interface ManagedTestSection{
  id:string
  subjectId:string
  title:string
  instructions:string|null
  position:number
  durationMinutes:number|null
  questions:ManagedTestQuestion[]
}
export interface ManagedTest{
  id:string
  batchId:string
  scope:AssessmentTestScope
  subjectId:string|null
  title:string
  description:string|null
  instructions:string|null
  status:AssessmentTestStatus
  durationMinutes:number|null
  maxAttempts:number
  shuffleQuestions:boolean
  shuffleOptions:boolean
  sections:ManagedTestSection[]
}

type TestRow={id:string;batch_id:string;scope:AssessmentTestScope;subject_id:string|null;title:string;description:string|null;instructions:string|null;status:AssessmentTestStatus;duration_minutes:number|null;max_attempts:number;shuffle_questions:boolean;shuffle_options:boolean}
type SectionRow={id:string;test_id:string;subject_id:string|null;title:string;instructions:string|null;position:number;duration_minutes:number|null}
type TQRow={id:string;section_id:string;question_id:string|null;test_only_question:Record<string,unknown>|null;position:number;marks:number;negative_marks:number}
type QRow={id:string;prompt:string;question_type:ManagedQuestion['type'];source_type:ManagedQuestion['source'];source_label:string|null;source_year:number|null}
type TestOnlyQuestionRow={
  question_type?:unknown;prompt?:unknown;explanation?:unknown;options?:unknown;
  answer_text?:unknown;numeric_answer?:unknown;numeric_tolerance?:unknown;
}
function parseTestOnlyQuestion(value:Record<string,unknown>|null):TestOnlyQuestion|null{
  if(!value)return null
  const row=value as TestOnlyQuestionRow
  const type:ManagedQuestion['type']=row.question_type==='multiple_choice'?'multiple_choice'
    :row.question_type==='numeric'?'numeric':row.question_type==='short_text'?'short_text':'single_choice'
  const options=(Array.isArray(row.options)?row.options:[]).map((entry,index)=>{
    const option=entry&&typeof entry==='object'?entry as Record<string,unknown>:{}
    const optionText=typeof option.text==='string'?option.text:String(option.text??'')
    const position=typeof option.position==='number'&&Number.isFinite(option.position)?option.position:index
    return{text:optionText,position,isCorrect:Boolean(option.is_correct??option.isCorrect)}
  })
  const rawAnswer=row.numeric_answer
  const numericAnswer=rawAnswer===null||rawAnswer===undefined||rawAnswer===''?null:Number(rawAnswer)
  const rawTolerance=Number(row.numeric_tolerance)
  return{
    type,
    prompt:typeof row.prompt==='string'?row.prompt:'',
    explanation:typeof row.explanation==='string'?row.explanation:'',
    options,
    answerText:typeof row.answer_text==='string'?row.answer_text:'',
    numericAnswer:numericAnswer!==null&&Number.isFinite(numericAnswer)?numericAnswer:null,
    numericTolerance:Number.isFinite(rawTolerance)?rawTolerance:0,
  }
}

export async function listManagedTests(batchId:string):Promise<ManagedTest[]>{
  const client=requireSupabase()
  const {data,error}=await client.from('assessment_tests').select('id,batch_id,scope,subject_id,title,description,instructions,status,duration_minutes,max_attempts,shuffle_questions,shuffle_options').eq('batch_id',batchId).order('created_at',{ascending:false})
  if(error)throw error
  const tests=(data??[]) as TestRow[]
  if(!tests.length)return[]
  const testIds=tests.map((t)=>t.id)
  const {data:sectionData,error:sectionError}=await client.from('assessment_test_sections').select('id,test_id,subject_id,title,instructions,position,duration_minutes').in('test_id',testIds).order('position')
  if(sectionError)throw sectionError
  const sections=(sectionData??[]) as SectionRow[]
  const sectionIds=sections.map((s)=>s.id)
  const {data:tqData,error:tqError}=sectionIds.length?await client.from('assessment_test_questions').select('id,section_id,question_id,test_only_question,position,marks,negative_marks').in('section_id',sectionIds).order('position'):{data:[],error:null}
  if(tqError)throw tqError
  const placements=(tqData??[]) as TQRow[]
  const questionIds=[...new Set(placements.map((p)=>p.question_id).filter((id):id is string=>Boolean(id)))]
  const {data:qData,error:qError}=questionIds.length?await client.from('assessment_questions').select('id,prompt,question_type,source_type,source_label,source_year').in('id',questionIds):{data:[],error:null}
  if(qError)throw qError
  const qMap=new Map(((qData??[]) as QRow[]).map((q)=>[q.id,q]))
  const placementMap=new Map<string,ManagedTestQuestion[]>()
  for(const p of placements){
    const q=p.question_id?qMap.get(p.question_id):undefined
    const extra=parseTestOnlyQuestion(p.test_only_question)
    placementMap.set(p.section_id,[...(placementMap.get(p.section_id)??[]),{id:p.id,questionId:p.question_id,testOnlyQuestion:extra?{
      type:extra.type,prompt:extra.prompt,explanation:extra.explanation,options:extra.options,
      answerText:extra.answerText,numericAnswer:extra.numericAnswer,numericTolerance:extra.numericTolerance
    }:null,position:p.position,marks:p.marks,negativeMarks:p.negative_marks,prompt:extra?.prompt??q?.prompt??'Question',type:extra?.type??q?.question_type??'single_choice',source:'original',sourceLabel:null,sourceYear:null}])
  }
  const sectionMap=new Map<string,ManagedTestSection[]>()
  for(const s of sections){
    sectionMap.set(s.test_id,[...(sectionMap.get(s.test_id)??[]),{id:s.id,subjectId:s.subject_id??'',title:s.title,instructions:s.instructions,position:s.position,durationMinutes:s.duration_minutes,questions:placementMap.get(s.id)??[]}])
  }
  return tests.map((t)=>({id:t.id,batchId:t.batch_id,scope:t.scope,subjectId:t.subject_id,title:t.title,description:t.description,instructions:t.instructions,status:t.status,durationMinutes:t.duration_minutes,maxAttempts:t.max_attempts,shuffleQuestions:t.shuffle_questions,shuffleOptions:t.shuffle_options,sections:sectionMap.get(t.id)??[]}))
}

function validateTestInput(input:{
  batchId:string;scope:AssessmentTestScope;subjectId:string|null;title:string;status:AssessmentTestStatus;durationMinutes:number|null;maxAttempts:number;
  sections:Array<{subjectId:string;title:string;durationMinutes:number|null;questions:Array<{questionId:string|null;testOnlyQuestion:TestOnlyQuestion|null;marks:number;negativeMarks:number}>}>
}){
  if(!input.batchId)throw new Error('Select a batch before saving the test.')
  if(input.scope==='subject'&&!input.subjectId)throw new Error('Select a subject for this test.')
  if(input.title.trim().length<2||input.title.trim().length>180)throw new Error('Test title must contain between 2 and 180 characters.')
  if(input.durationMinutes!==null&&(!Number.isInteger(input.durationMinutes)||input.durationMinutes<1))throw new Error('Test duration must be a positive whole number.')
  if(!Number.isInteger(input.maxAttempts)||input.maxAttempts<1||input.maxAttempts>100)throw new Error('Maximum attempts must be between 1 and 100.')
  if(!input.sections.length&&input.status==='published')throw new Error('Published tests require at least one section.')
  const usedQuestionIds=new Set<string>()
  input.sections.forEach((section,sectionIndex)=>{
    if(input.scope==='subject'&&!section.subjectId)throw new Error(`Choose a subject for section ${sectionIndex+1}.`)
    if(section.title.trim().length<1||section.title.trim().length>180)throw new Error(`Section ${sectionIndex+1} needs a valid title.`)
    if(section.durationMinutes!==null&&(!Number.isInteger(section.durationMinutes)||section.durationMinutes<1))throw new Error(`Section ${sectionIndex+1} duration must be a positive whole number.`)
    section.questions.forEach((q,questionIndex)=>{
      if((q.questionId===null)===(q.testOnlyQuestion===null))throw new Error(`Question ${questionIndex+1} in section ${sectionIndex+1} must have exactly one source.`)
      if(q.questionId){if(usedQuestionIds.has(q.questionId))throw new Error('The same Question Bank question can only be used once in an entire test.');usedQuestionIds.add(q.questionId)}
      if(!Number.isFinite(q.marks)||q.marks<=0||!Number.isFinite(q.negativeMarks)||q.negativeMarks<0||q.negativeMarks>q.marks)throw new Error(`Check marks and negative marks for question ${questionIndex+1} in section ${sectionIndex+1}.`)
      const extra=q.testOnlyQuestion
      if(!extra)return
      if(extra.prompt.trim().length<2||extra.prompt.length>10000)throw new Error(`Test-only question ${questionIndex+1} needs a valid prompt.`)
      if(extra.explanation.length>ASSESSMENT_EXPLANATION_MAX_LENGTH)throw new Error(`Question explanation cannot exceed ${ASSESSMENT_EXPLANATION_MAX_LENGTH.toLocaleString()} characters.`)
      if(extra.type==='single_choice'||extra.type==='multiple_choice'){
        if(extra.options.length<2||extra.options.length>1000||extra.options.some(o=>!o.text.trim()||o.text.length>5000))throw new Error('Choice questions need 2–1000 valid options.')
        const correct=extra.options.filter(o=>o.isCorrect).length
        if(correct<1||(extra.type==='single_choice'&&correct!==1))throw new Error(extra.type==='single_choice'?'Single-choice questions need exactly one correct option.':'Multiple-choice questions need at least one correct option.')
      }else if(extra.type==='numeric'){
        if(extra.numericAnswer===null||!Number.isFinite(extra.numericAnswer)||!Number.isFinite(extra.numericTolerance)||extra.numericTolerance<0)throw new Error('Enter a valid numeric answer and non-negative tolerance.')
      }else if(extra.type==='short_text'&&!extra.answerText.trim())throw new Error('Short-text questions need an expected answer.')
    })
  })
  if(input.status==='published'&&!input.sections.some(section=>section.questions.length))throw new Error('Published tests require at least one question.')
}

export async function saveManagedTest(input:{
  id:string|null;batchId:string;scope:AssessmentTestScope;subjectId:string|null;title:string;description:string;instructions:string
  status:AssessmentTestStatus;durationMinutes:number|null;maxAttempts:number;shuffleQuestions:boolean;shuffleOptions:boolean
  sections:Array<{subjectId:string;title:string;instructions:string;position:number;durationMinutes:number|null;questions:Array<{questionId:string|null;testOnlyQuestion:TestOnlyQuestion|null;position:number;marks:number;negativeMarks:number}>}>
}){
  validateTestInput(input)
  const {data,error}=await requireSupabase().rpc('save_assessment_test',{
    target_test:input.id,target_batch:input.batchId,target_scope:input.scope,target_subject:input.scope==='subject'?input.subjectId:null,
    target_title:input.title,target_description:input.description.trim()||null,target_instructions:input.instructions.trim()||null,
    target_status:input.status,target_duration_minutes:input.durationMinutes,target_max_attempts:input.maxAttempts,
    target_shuffle_questions:input.shuffleQuestions,target_shuffle_options:input.shuffleOptions,
    target_sections:input.sections.map((s)=>({subject_id:s.subjectId||null,title:s.title,instructions:s.instructions,position:s.position,duration_minutes:s.durationMinutes,questions:s.questions.map((q)=>({question_id:q.questionId,test_only_question:q.testOnlyQuestion?{question_type:q.testOnlyQuestion.type,prompt:q.testOnlyQuestion.prompt,explanation:q.testOnlyQuestion.explanation,options:q.testOnlyQuestion.options.map(o=>({text:o.text,position:o.position,is_correct:o.isCorrect})),answer_text:q.testOnlyQuestion.answerText,numeric_answer:q.testOnlyQuestion.numericAnswer,numeric_tolerance:q.testOnlyQuestion.numericTolerance}:null,position:q.position,marks:q.marks,negative_marks:q.negativeMarks}))})),
  })
  if(error)throw error
  return data as string
}

export async function getManagedTestAttemptCount(testId:string):Promise<number>{
  const client=requireSupabase()
  const {data:schedules,error:scheduleError}=await client
    .from('assessment_test_schedules')
    .select('id')
    .eq('test_id',testId)
  if(scheduleError)throw scheduleError
  const scheduleIds=((schedules??[]) as Array<{id:string}>).map((schedule)=>schedule.id)
  if(!scheduleIds.length)return 0
  const {count,error}=await client
    .from('assessment_attempts')
    .select('id',{count:'exact',head:true})
    .in('schedule_id',scheduleIds)
  if(error)throw error
  return count??0
}

export async function archiveManagedTest(id:string){
  const {data,error}=await requireSupabase()
    .from('assessment_tests')
    .update({status:'archived'})
    .eq('id',id)
    .select('id')
    .single()
  if(error)throw error
  if(!data)throw new Error('The test could not be archived. Refresh the page and try again.')
}

export async function deleteManagedTest(id:string){
  const {error}=await requireSupabase().from('assessment_tests').delete().eq('id',id)
  if(error)throw error
}
