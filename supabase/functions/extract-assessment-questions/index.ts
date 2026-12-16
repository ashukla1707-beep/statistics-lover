import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
const cors={"Access-Control-Allow-Origin":Deno.env.get("APP_ORIGIN")??"*","Access-Control-Allow-Headers":"authorization, x-client-info, apikey, content-type","Access-Control-Allow-Methods":"POST, OPTIONS"};
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{...cors,"Content-Type":"application/json"}});
Deno.serve(async(req)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:cors});
 if(req.method!=="POST")return json({error:"Method not allowed"},405);
 try{
  const auth=req.headers.get("Authorization");if(!auth?.startsWith("Bearer "))return json({error:"Authentication required"},401);
  const token=auth.slice(7),url=Deno.env.get("SUPABASE_URL"),anon=Deno.env.get("SUPABASE_ANON_KEY")??Deno.env.get("SUPABASE_PUBLISHABLE_KEY"),aiKey=Deno.env.get("GEMINI_API_KEY");
  if(!url||!anon||!aiKey)return json({error:"Extraction service is not configured."},503);
  const sb=createClient(url,anon,{global:{headers:{Authorization:"Bearer "+token}},auth:{persistSession:false,autoRefreshToken:false}});
  const {data:userData,error:userError}=await sb.auth.getUser(token);if(userError||!userData.user)return json({error:"Invalid session."},401);
  const {data:roles,error:roleError}=await sb.from("user_roles").select("role").eq("user_id",userData.user.id);
  if(roleError)return json({error:"Could not verify staff permissions."},403);
  if(!(roles??[]).some((r)=>["teacher","content_manager","admin","owner"].includes(r.role)))return json({error:"Teaching staff only."},403);
  const body=await req.json(),path=typeof body.path==="string"?body.path:"",name=typeof body.fileName==="string"?body.fileName.slice(0,180):"source",mime=typeof body.mimeType==="string"?body.mimeType:"";
  if(!path.startsWith(userData.user.id+"/")||!["application/pdf","image/jpeg","image/png","image/webp"].includes(mime))return json({error:"Invalid source file."},400);
  const {data:file,error:downloadError}=await sb.storage.from("assessment-question-sources").download(path);
  if(downloadError||!file)return json({error:"Could not read uploaded source."},404);
  if(file.size>20*1024*1024)return json({error:"File exceeds 20 MB."},413);
  const bytes=new Uint8Array(await file.arrayBuffer());let binary="";for(let i=0;i<bytes.length;i+=32768)binary+=String.fromCharCode(...bytes.subarray(i,i+32768));
  const dataUrl="data:"+mime+";base64,"+btoa(binary);
  const media={inlineData:{mimeType:mime,data:dataUrl.split(",")[1]}};
  const prompt="Extract every complete exam question, including printed and handwritten content. Preserve numbering and options. Convert equations to valid LaTeX using $...$ inline and $$...$$ display. Never guess illegible text or answers: explain uncertainty in review_note and lower confidence. Return JSON with questions array. Each question has question_type (single_choice, multiple_choice, numeric, short_text), prompt, options [{text,is_correct}], answer_text (string or null), numeric_answer (number or null), explanation, confidence (0..1), review_note. If no reliable answer key is visible, do not invent one; leave correct flags false and answers null.";
  const model=Deno.env.get("GEMINI_EXTRACTION_MODEL")??"gemini-2.5-flash";
  const response=await fetch("https://generativelanguage.googleapis.com/v1beta/models/"+encodeURIComponent(model)+":generateContent?key="+encodeURIComponent(aiKey),{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({contents:[{role:"user",parts:[{text:prompt},media]}],generationConfig:{responseMimeType:"application/json",maxOutputTokens:12000,temperature:0.1}})});
  if(!response.ok){console.error("Gemini extraction failed",response.status,(await response.text()).slice(0,1000));return json({error:"AI extraction failed. Check Gemini API configuration and retry."},502);}
  const result=await response.json(),output=result.candidates?.[0]?.content?.parts?.map((part:any)=>typeof part.text==="string"?part.text:"").join("").trim();
  if(!output)return json({error:"AI returned no question content."},502);
  const parsed=JSON.parse(output),questions=Array.isArray(parsed.questions)?parsed.questions.slice(0,100).map((q:any)=>({question_type:["single_choice","multiple_choice","numeric","short_text"].includes(q.question_type)?q.question_type:"short_text",prompt:typeof q.prompt==="string"?q.prompt.slice(0,10000):"",options:Array.isArray(q.options)?q.options.slice(0,10).map((o:any)=>({text:typeof o.text==="string"?o.text.slice(0,5000):"",is_correct:o.is_correct===true})):[],answer_text:typeof q.answer_text==="string"?q.answer_text.slice(0,5000):null,numeric_answer:typeof q.numeric_answer==="number"&&Number.isFinite(q.numeric_answer)?q.numeric_answer:null,explanation:typeof q.explanation==="string"?q.explanation.slice(0,12000):"",confidence:typeof q.confidence==="number"?Math.max(0,Math.min(1,q.confidence)):0,review_note:typeof q.review_note==="string"?q.review_note.slice(0,500):"Verify manually."})).filter((q:any)=>q.prompt.length>=2):[];
  return json({questions,sourcePath:path});
 }catch(error){console.error("extract-assessment-questions error",error);return json({error:"Unexpected extraction error."},500);}
});