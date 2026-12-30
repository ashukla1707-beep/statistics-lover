import { requireSupabase } from '../../services/supabase/client'

export type AssessmentQuestionType='single_choice'|'multiple_choice'|'numeric'|'short_text'
export type AssessmentDifficulty='easy'|'medium'|'hard'
export type AssessmentQuestionSource='original'|'pyq'
export type AssessmentQuestionStatus='draft'|'published'|'archived'
export const ASSESSMENT_EXPLANATION_MAX_LENGTH=100000
export type QuestionVisual={kind:'image'|'svg';source:string;alt?:string}

export interface ManagedQuestionOption{
  id:string
  text:string
  position:number
  isCorrect:boolean
}
export interface ManagedQuestion{
  id:string
  subjectId:string|null
  moduleId:string|null
  lectureId:string|null
  originCourseTitle:string|null
  originBatchTitle:string|null
  originSubjectTitle:string|null
  originModuleTitle:string|null
  originLectureTitle:string|null
  type:AssessmentQuestionType
  difficulty:AssessmentDifficulty
  source:AssessmentQuestionSource
  sourceLabel:string|null
  sourceYear:number|null
  prompt:string
  explanation:string|null
  visualContent:QuestionVisual[]
  marks:number
  negativeMarks:number
  status:AssessmentQuestionStatus
  options:ManagedQuestionOption[]
  answerText:string
  numericAnswer:number|null
  numericTolerance:number
}

type QuestionRow={
  id:string;subject_id:string|null;module_id:string|null;lecture_id:string|null;origin_course_title:string|null;origin_batch_title:string|null;origin_subject_title:string|null;origin_module_title:string|null;origin_lecture_title:string|null;question_type:AssessmentQuestionType
  difficulty:AssessmentDifficulty;source_type:AssessmentQuestionSource;source_label:string|null;source_year:number|null
  prompt:string;explanation:string|null;visual_content:unknown;default_marks:number;default_negative_marks:number;status:AssessmentQuestionStatus
}
type OptionRow={id:string;question_id:string;option_text:string;position:number;is_correct:boolean}
type KeyRow={question_id:string;answer_text:string|null;numeric_answer:number|null;numeric_tolerance:number}

const questionColumns='id,subject_id,module_id,lecture_id,origin_course_title,origin_batch_title,origin_subject_title,origin_module_title,origin_lecture_title,question_type,difficulty,source_type,source_label,source_year,prompt,explanation,visual_content,default_marks,default_negative_marks,status'

function normalizeVisuals(value:unknown):QuestionVisual[]{
  if(!Array.isArray(value))return[]
  return value.filter((item):item is QuestionVisual=>Boolean(item&&typeof item==='object'&&['image','svg'].includes((item as QuestionVisual).kind)&&typeof (item as QuestionVisual).source==='string'&&(item as QuestionVisual).source.length<=200000&&((item as QuestionVisual).alt===undefined||typeof (item as QuestionVisual).alt==='string')))
}

export async function listManagedQuestions(subjectId?:string|null):Promise<ManagedQuestion[]>{
  const client=requireSupabase()
  let query=client.from('assessment_questions').select(questionColumns)
  if(subjectId)query=query.eq('subject_id',subjectId)
  else if(subjectId===null)query=query.is('subject_id',null)
  const {data,error}=await query.order('created_at',{ascending:false})
  if(error)throw error
  const questions=(data??[]) as QuestionRow[]
  if(!questions.length)return[]
  const ids=questions.map((q)=>q.id)
  const [{data:optionData,error:optionError},{data:keyData,error:keyError}]=await Promise.all([
    client.from('assessment_question_options').select('id,question_id,option_text,position,is_correct').in('question_id',ids).order('position'),
    client.from('assessment_question_keys').select('question_id,answer_text,numeric_answer,numeric_tolerance').in('question_id',ids),
  ])
  if(optionError)throw optionError
  if(keyError)throw keyError
  const optionMap=new Map<string,ManagedQuestionOption[]>()
  for(const row of (optionData??[]) as OptionRow[]){
    optionMap.set(row.question_id,[...(optionMap.get(row.question_id)??[]),{id:row.id,text:row.option_text,position:row.position,isCorrect:row.is_correct}])
  }
  const keyMap=new Map(((keyData??[]) as KeyRow[]).map((row)=>[row.question_id,row]))
  return questions.map((q)=>{
    const key=keyMap.get(q.id)
    return{
      id:q.id,subjectId:q.subject_id,moduleId:q.module_id,lectureId:q.lecture_id,originCourseTitle:q.origin_course_title,originBatchTitle:q.origin_batch_title,originSubjectTitle:q.origin_subject_title,originModuleTitle:q.origin_module_title,originLectureTitle:q.origin_lecture_title,type:q.question_type,difficulty:q.difficulty,
      source:q.source_type,sourceLabel:q.source_label,sourceYear:q.source_year,prompt:q.prompt,explanation:q.explanation,visualContent:normalizeVisuals(q.visual_content),
      marks:q.default_marks,negativeMarks:q.default_negative_marks,status:q.status,options:optionMap.get(q.id)??[],
      answerText:key?.answer_text??'',numericAnswer:key?.numeric_answer??null,numericTolerance:key?.numeric_tolerance??0,
    }
  })
}

function validateQuestionInput(input:{
  subjectId:string|null;moduleId:string|null;lectureId:string|null;type:AssessmentQuestionType;status:AssessmentQuestionStatus;source:AssessmentQuestionSource;sourceLabel:string;sourceYear:number|null;
  prompt:string;explanation:string;marks:number;negativeMarks:number;options:Array<{text:string;position:number;isCorrect:boolean}>;
  answerText:string;numericAnswer:number|null;numericTolerance:number
}){
  if(input.subjectId===null&&(input.moduleId||input.lectureId))throw new Error('Library questions cannot be assigned to a module or lecture.')
  if(input.prompt.trim().length<2||input.prompt.length>10000)throw new Error('Question must contain between 2 and 10000 characters.')
  if(input.explanation.length>ASSESSMENT_EXPLANATION_MAX_LENGTH)throw new Error(`Explanation cannot exceed ${ASSESSMENT_EXPLANATION_MAX_LENGTH.toLocaleString()} characters.`)
  if(!Number.isFinite(input.marks)||input.marks<=0||!Number.isFinite(input.negativeMarks)||input.negativeMarks<0||input.negativeMarks>input.marks)throw new Error('Marks must be positive and negative marks cannot exceed the marks.')
  if(input.source==='pyq'&&input.sourceYear!==null&&(!Number.isInteger(input.sourceYear)||input.sourceYear<1900||input.sourceYear>2200))throw new Error('Enter a valid PYQ year between 1900 and 2200.')
  if(input.sourceLabel.length>180)throw new Error('Source label cannot exceed 180 characters.')
  if(input.type==='single_choice'||input.type==='multiple_choice'){
    if(input.options.length<2||input.options.length>1000||input.options.some(o=>!o.text.trim()||o.text.length>5000))throw new Error('Choice questions need 2–1000 valid options.')
    const correct=input.options.filter(o=>o.isCorrect).length
    if(input.status!=='draft'&&(correct<1||(input.type==='single_choice'&&correct!==1)))throw new Error(input.type==='single_choice'?'Published single-choice questions need exactly one correct option.':'Published multiple-choice questions need at least one correct option.')
  }else if(input.type==='numeric'&&input.status!=='draft'){
    if(input.numericAnswer===null||!Number.isFinite(input.numericAnswer)||!Number.isFinite(input.numericTolerance)||input.numericTolerance<0)throw new Error('Enter a valid numeric answer and non-negative tolerance.')
  }else if(input.type==='short_text'&&input.status!=='draft'&&!input.answerText.trim())throw new Error('Enter the expected text answer.')
  if(input.answerText.length>5000)throw new Error('Expected answer cannot exceed 5000 characters.')
}

export async function saveManagedQuestion(input:{
  id:string|null;subjectId:string|null;moduleId:string|null;lectureId:string|null;type:AssessmentQuestionType
  difficulty:AssessmentDifficulty;source:AssessmentQuestionSource;sourceLabel:string;sourceYear:number|null
  prompt:string;explanation:string;marks:number;negativeMarks:number;status:AssessmentQuestionStatus
  options:Array<{text:string;position:number;isCorrect:boolean}>;answerText:string;numericAnswer:number|null;numericTolerance:number;visualContent?:QuestionVisual[]
}){
  validateQuestionInput(input)
  const {data,error}=await requireSupabase().rpc('save_assessment_question_with_visuals',{
    target_question:input.id,target_subject:input.subjectId,target_module:input.moduleId,target_lecture:input.lectureId,
    target_type:input.type,target_difficulty:input.difficulty,target_source:input.source,target_source_label:input.sourceLabel.trim()||null,
    target_source_year:input.source==='pyq'?input.sourceYear:null,target_prompt:input.prompt,target_explanation:input.explanation.trim()||null,
    target_marks:input.marks,target_negative_marks:input.negativeMarks,target_status:input.status,target_options:input.options.map(option=>({text:option.text,position:option.position,is_correct:option.isCorrect})),
    target_answer_text:input.type==='short_text'?input.answerText:null,target_numeric_answer:input.type==='numeric'?input.numericAnswer:null,
    target_numeric_tolerance:input.type==='numeric'?input.numericTolerance:0,target_visual_content:input.visualContent??[],
  })
  if(error)throw error
  return data as string
}

export async function deleteManagedQuestion(id:string){
  const {error}=await requireSupabase().from('assessment_questions').delete().eq('id',id)
  if(error)throw error
}
