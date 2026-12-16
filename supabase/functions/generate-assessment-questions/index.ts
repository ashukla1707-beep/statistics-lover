import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
const cors={"Access-Control-Allow-Origin":Deno.env.get("APP_ORIGIN")??"*","Access-Control-Allow-Headers":"authorization, x-client-info, apikey, content-type","Access-Control-Allow-Methods":"POST, OPTIONS"};
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{...cors,"Content-Type":"application/json"}});
Deno.serve(async(req)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:cors});
 if(req.method!=="POST")return json({error:"Method not allowed"},405);
 try{
  const auth=req.headers.get("Authorization");if(!auth?.startsWith("Bearer "))return json({error:"Authentication required"},401);
  const token=auth.slice(7),url=Deno.env.get("SUPABASE_URL"),key=Deno.env.get("SUPABASE_ANON_KEY")??Deno.env.get("SUPABASE_PUBLISHABLE_KEY"),aiKey=Deno.env.get("OPENAI_API_KEY");
  if(!url||!key||!aiKey)return json({error:"AI generation is not configured."},503);
  const sb=createClient(url,key,{global:{headers:{Authorization:"Bearer "+token}},auth:{persistSession:false,autoRefreshToken:false}});
  const {data:userData,error:userError}=await sb.auth.getUser(token);if(userError||!userData.user)return json({error:"Invalid session."},401);
  const {data:roles,error:roleError}=await sb.from("user_roles").select("role").eq("user_id",userData.user.id);
  if(roleError)return json({error:"Could not verify staff permissions."},403);
  if(!(roles??[]).some((r)=>["teacher","content_manager","admin","owner"].includes(r.role)))return json({error:"Teaching staff only."},403);
  const body=await req.json(),topic=typeof body.topic==="string"?body.topic.trim():"",subject=typeof body.subjectTitle==="string"?body.subjectTitle.trim().slice(0,180):"";
  const syllabus=typeof body.syllabusContext==="string"?body.syllabusContext.slice(0,12000):"";
  const difficulty=["easy","medium","hard","mixed"].includes(body.difficulty)?body.difficulty:"medium";
  const type=["single_choice","multiple_choice","numeric","short_text","mixed"].includes(body.questionType)?body.questionType:"mixed";
  const count=Number(body.count);
  if(topic.length<2||topic.length>180||!Number.isInteger(count)||count<1||count>25)return json({error:"Provide a topic and a quantity between 1 and 25."},400);
  const prompt="You are an assessment author for Statistics Lover. Create exactly "+count+" original educational questions for subject "+(subject||"General")+", topic "+topic+". Difficulty: "+difficulty+". Requested type: "+type+". "+(syllabus?"Use this supplied syllabus/reference context as the source boundary; do not introduce unrelated topics:\n"+syllabus:"Use standard curriculum knowledge for this topic.")+"\nRequirements: Questions must be mathematically correct, unambiguous, and not copied from named copyrighted exam papers. Use LaTeX delimiters $...$ for inline math and $$...$$ for display equations. Create varied, non-repetitive items. Every question must have a correct answer and a concise worked explanation. Include a difficulty field for each question (easy, medium or hard). When a specific question type is requested, every question must use that exact type. Multiple-choice questions must have at least two correct options. For choice types, provide 4 distinct options and mark correct options. For numeric questions, provide numeric_answer. For short_text questions, provide answer_text. Do not put the answer in the prompt. Return a JSON object {questions:[{question_type,difficulty,prompt,options:[{text,is_correct}],answer_text,numeric_answer,explanation,review_note}]}. Use only question_type single_choice, multiple_choice, numeric, short_text. For single_choice exactly one option is correct; multiple_choice has at least two correct options. Use null when answer_text or numeric_answer do not apply. Include a note when a teacher should verify assumptions, units or rounding.";
  const response=await fetch("https://api.openai.com/v1/responses",{method:"POST",headers:{Authorization:"Bearer "+aiKey,"Content-Type":"application/json"},body:JSON.stringify({model:Deno.env.get("OPENAI_GENERATION_MODEL")??"gpt-4.1",input:[{role:"user",content:[{type:"input_text",text:prompt}]}],text:{format:{type:"json_object"}},max_output_tokens:16000})});
  if(!response.ok){console.error("AI question generation failed",response.status,(await response.text()).slice(0,1000));return json({error:"AI generation failed. Check provider configuration and retry."},502);}
  const result=await response.json(),output=(result.output??[]).flatMap((item:any)=>item.content??[]).find((part:any)=>part.type==="output_text")?.text;
  if(!output)return json({error:"AI returned no question content."},502);
  const parsed=JSON.parse(output);
  const rawQuestions=Array.isArray(parsed.questions)?parsed.questions.slice(0,count):[];
  const questions=rawQuestions.map((q:any)=>({
   question_type:type!=="mixed"?type:(["single_choice","multiple_choice","numeric","short_text"].includes(q.question_type)?q.question_type:""),
   difficulty:["easy","medium","hard"].includes(q.difficulty)?q.difficulty:(difficulty==="mixed"?"medium":difficulty),
   prompt:typeof q.prompt==="string"?q.prompt.slice(0,10000):"",
   options:Array.isArray(q.options)?q.options.slice(0,8).map((o:any)=>({text:typeof o.text==="string"?o.text.slice(0,5000):"",is_correct:o.is_correct===true})):[],
   answer_text:typeof q.answer_text==="string"?q.answer_text.slice(0,5000):null,
   numeric_answer:typeof q.numeric_answer==="number"&&Number.isFinite(q.numeric_answer)?q.numeric_answer:null,
   explanation:typeof q.explanation==="string"?q.explanation.slice(0,12000):"",
   review_note:typeof q.review_note==="string"?q.review_note.slice(0,500):"AI-generated content must be verified by a teacher."
  }));
  const valid=questions.filter((q:any)=>{
   if(!q.question_type||q.prompt.length<2||!q.explanation)return false;
   if(q.question_type==="single_choice")return q.options.length>=2&&q.options.every((o:any)=>o.text.trim())&&q.options.filter((o:any)=>o.is_correct).length===1;
   if(q.question_type==="multiple_choice")return q.options.length>=2&&q.options.every((o:any)=>o.text.trim())&&q.options.filter((o:any)=>o.is_correct).length>=2;
   if(q.question_type==="numeric")return q.numeric_answer!==null;
   return Boolean(q.answer_text?.trim());
  });
  if(valid.length!==count)return json({error:"AI returned incomplete or invalid question structures. Retry with a smaller batch or another question type."},502);
  return json({questions:valid});
 }catch(error){console.error("generate-assessment-questions error",error);return json({error:"Unexpected AI generation error."},500);}
});