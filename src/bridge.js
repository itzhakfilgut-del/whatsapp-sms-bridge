// Integrated phone bridge on the existing Worker; D1 database is provided as env.DB.
import { registerVerifiedDevice, revokeDevice } from "./device-auth.js";
const json=(obj,status=200)=>new Response(JSON.stringify(obj),{status,headers:{'content-type':'application/json; charset=utf-8','cache-control':'no-store'}});
const uid=()=>crypto.randomUUID();
const hash=async value=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value)))).map(x=>x.toString(16).padStart(2,'0')).join('');
function bearer(request){const v=request.headers.get('Authorization')||'';return v.startsWith('Bearer ')?v.slice(7):''}
async function authorized(request,env){let t=bearer(request);if(!t) return null;let h=await hash(t);return await env.DB.prepare('SELECT id,sender,enabled,approved,revoked,fcm_token FROM devices WHERE token_hash=?').bind(h).first()}
const isAdmin=(request,env)=>env.ADMIN_TOKEN && bearer(request)===env.ADMIN_TOKEN;
async function body(request){try{return await request.json()}catch{return null}}
export default {async fetch(request,env,ctx){
 const path=new URL(request.url).pathname;
 if(path==='/health')return json({ok:true,service:'sms-bridge'});
 if(!env.DB)return json({error:'missing DB'},503);
 try{
  // Existing registration semantics preserved.
  if(path==='/device/register' && request.method==='POST'){
   return registerVerifiedDevice(request,env);
  }
  if(path==='/admin/job' && request.method==='POST'){
   if(!isAdmin(request,env))return json({error:'unauthorized'},401);
   let d=await body(request);let sender=String(d?.sender||'').trim(),phone=String(d?.phone||''),text=String(d?.text||'');
   if(!/^\+?[0-9]{9,15}$/.test(phone)||!text||text.length>800)return json({error:'invalid recipient/message'},400);
   let device=await env.DB.prepare('SELECT id,fcm_token FROM devices WHERE sender=? AND enabled=1 AND approved=1 AND revoked=0 ORDER BY created_at DESC LIMIT 1').bind(sender).first();
   if(!device)return json({error:'no active device; job not created'},409);
   let id=uid();await env.DB.prepare("INSERT INTO jobs(id,device_id,phone,text,status,created_at) VALUES(?,?,?,?, 'PENDING', ?)").bind(id,device.id,phone,text,Date.now()).run();
   let pushed=false;
   if(device.fcm_token){try{await push(env,device.fcm_token);pushed=true}catch(e){console.error('FCM failed',String(e))}}
   return json({id,status:'PENDING',pushRequested:pushed});
  }
  if(path==='/admin/jobs' && request.method==='GET'){
   if(!isAdmin(request,env))return json({error:'unauthorized'},401);
   let r=await env.DB.prepare('SELECT id,status,created_at,claimed_at,completed_at FROM jobs ORDER BY created_at DESC LIMIT 100').all();return json({jobs:r.results});
  }
  let device=await authorized(request,env);if(!device)return json({error:'unauthorized'},401);
  if(path==='/device/status' && request.method==='GET'){
   return json({status:device.revoked?'revoked':device.approved?'approved':'pending',approved:device.approved===1,enabled:device.enabled===1});
  }
  if(path==='/device/revoke' && request.method==='POST') return revokeDevice(request,env,device);
  if(path==='/device/notice' && request.method==='GET'){
   // "Message sent" notification content. Any approved, non-revoked device in the group may read it.
   if(device.revoked||!device.approved) return json({error:'device not approved'},403);
   const id=new URL(request.url).searchParams.get('id')||'';
   if(!/^[A-Za-z0-9_-]{1,128}$/.test(id)) return json({error:'invalid id'},400);
   const n=await env.DB.prepare('SELECT sender_name,text,created_at FROM message_notices WHERE message_id=? AND notified_at IS NOT NULL AND created_at>=?')
     .bind(id,Date.now()-NOTICE_TTL_MS).first();
   if(!n) return json({error:'not found'},404);
   return json({id,senderName:n.sender_name||'',text:n.text,createdAt:n.created_at});
  }
  if(path==='/device/notices' && request.method==='GET'){
   // History of every "message sent" notification, newest first, for the app's history screen.
   // Keyset pagination: pass the previous page's nextBefore/nextBeforeId back as before/beforeId.
   if(device.revoked||!device.approved) return json({error:'device not approved'},403);
   const q=new URL(request.url).searchParams;
   const limit=Math.min(Math.max(parseInt(q.get('limit')||'30',10)||30,1),50);
   const before=q.has('before')?Number(q.get('before')):Number.MAX_SAFE_INTEGER;
   const beforeId=q.get('beforeId')||'\uffff';
   if(!Number.isFinite(before)||!/^[A-Za-z0-9_\uffff-]{1,128}$/.test(beforeId)) return json({error:'invalid cursor'},400);
   const rows=(await env.DB.prepare('SELECT message_id,sender_name,text,created_at FROM message_notices WHERE notified_at IS NOT NULL AND (created_at<? OR (created_at=? AND message_id<?)) ORDER BY created_at DESC, message_id DESC LIMIT ?')
     .bind(before,before,beforeId,limit+1).all()).results||[];
   const page=rows.slice(0,limit);
   const last=page[page.length-1];
   return json({
    notices:page.map(r=>({id:r.message_id,senderName:r.sender_name||'',text:r.text,createdAt:r.created_at})),
    hasMore:rows.length>limit,
    nextBefore:rows.length>limit?last.created_at:null,
    nextBeforeId:rows.length>limit?last.message_id:null
   });
  }
  if(path==='/device/heartbeat' && request.method==='POST'){
   if(device.revoked) return json({error:'device revoked'},403);
   let d=await body(request);let fcm=String(d?.fcmToken||'').slice(0,4096);let enabled=d?.enabled===true?1:0;
   await env.DB.prepare('UPDATE devices SET fcm_token=?,enabled=?,last_seen_at=? WHERE id=?').bind(fcm,enabled,Date.now(),device.id).run();
   console.log('PHONE HEARTBEAT',JSON.stringify({sender:device.sender,enabled,hasFcm:Boolean(fcm)}));
   return json({ok:true});
  }
  // Unapproved devices may report diagnostics but may never see or claim SMS jobs.
  if(device.revoked) return json({error:'device revoked'},403);
  if(path!=='/device/diagnostic' && (!device.approved || !device.enabled)) {
   return json({error:'device not approved or disabled'},403);
  }
  // Debug events: no tokens, phone destinations or message bodies are recorded.
  if(path==='/device/diagnostic' && request.method==='POST'){
   const d=await body(request)||{};
   const stage=String(d.stage||'UNKNOWN').slice(0,40);
   const result=String(d.result||'UNKNOWN').slice(0,24);
   const detail=String(d.detail||'').slice(0,220);
   const seen=Math.max(0,Math.min(100,Number(d.seen)||0));
   const claimed=Math.max(0,Math.min(100,Number(d.claimed)||0));
   const dispatched=Math.max(0,Math.min(100,Number(d.dispatched)||0));
   const reportedAt=Date.now();
   await env.DB.prepare('INSERT INTO device_diagnostics(device_id,reported_at,stage,result,detail,seen,claimed,dispatched) VALUES(?,?,?,?,?,?,?,?)')
     .bind(device.id,reportedAt,stage,result,detail,seen,claimed,dispatched).run();
   console.log('PHONE DIAGNOSTIC',JSON.stringify({sender:device.sender,stage,result,detail,seen,claimed,dispatched}));
   return json({ok:true});
  }
  if(path==='/device/jobs' && request.method==='GET'){
   // Safety: never suddenly send days-old SMS after a phone reconnects.
   // Older PENDING entries remain in D1 for manual review.
   const cutoff=Date.now()-24*60*60*1000;
   let r=await env.DB.prepare("SELECT id,phone,text FROM jobs WHERE device_id=? AND status='PENDING' AND created_at>=? ORDER BY created_at LIMIT 10")
     .bind(device.id,cutoff).all();
   console.log('PHONE JOBS FETCH',JSON.stringify({sender:device.sender,count:(r.results||[]).length}));
   return json({jobs:r.results});
  }
  if(path==='/device/claim' && request.method==='POST'){
   let d=await body(request);let r=await env.DB.prepare("UPDATE jobs SET status='CLAIMED',claimed_at=? WHERE id=? AND device_id=? AND status='PENDING'").bind(Date.now(),d?.id,device.id).run();
   console.log('PHONE JOB CLAIM',JSON.stringify({sender:device.sender,claimed:r.meta.changes===1}));
   return json({claimed:r.meta.changes===1});
  }
  if(path==='/device/dispatched' && request.method==='POST'){
   let d=await body(request);await env.DB.prepare("UPDATE jobs SET status='DISPATCHED' WHERE id=? AND device_id=? AND status='CLAIMED'").bind(d?.id,device.id).run();return json({ok:true});
  }
  if(path==='/device/result' && request.method==='POST'){
   let d=await body(request);
   if(d?.status!=='UNKNOWN')return json({error:'unsupported result'},400);
   await env.DB.prepare("UPDATE jobs SET status='UNKNOWN', completed_at=? WHERE id=? AND device_id=? AND status IN ('CLAIMED','DISPATCHED')").bind(Date.now(),d.id,device.id).run();return json({ok:true});
  }
  if(path==='/device/part-result' && request.method==='POST'){
   let d=await body(request);let part=Number(d?.part),total=Number(d?.total),status=d?.status;
   if(!Number.isInteger(part)||!Number.isInteger(total)||part<0||total<1||total>20||part>=total||!['MODEM_ACCEPTED','FAILED_UNCERTAIN'].includes(status))return json({error:'invalid part'},400);
   let row=await env.DB.prepare('SELECT id,status FROM jobs WHERE id=? AND device_id=?').bind(d.id,device.id).first();
   if(!row || !['CLAIMED','DISPATCHED','UNKNOWN','MODEM_ACCEPTED','FAILED_UNCERTAIN'].includes(row.status))return json({error:'job not found'},404);
   await env.DB.prepare('INSERT INTO job_parts(job_id,part,status) VALUES(?,?,?) ON CONFLICT(job_id,part) DO UPDATE SET status=excluded.status').bind(d.id,part,status).run();
   let result=await env.DB.prepare('SELECT COUNT(*) AS count, SUM(CASE WHEN status=? THEN 1 ELSE 0 END) AS errors FROM job_parts WHERE job_id=?').bind('FAILED_UNCERTAIN',d.id).first();
   let finalStatus=result.errors>0?'FAILED_UNCERTAIN':result.count===total?'MODEM_ACCEPTED':'DISPATCHED';
   await env.DB.prepare('UPDATE jobs SET status=?,completed_at=? WHERE id=? AND device_id=?').bind(finalStatus,finalStatus==='DISPATCHED'?null:Date.now(),d.id,device.id).run();
   if(finalStatus==='MODEM_ACCEPTED'){
    // Never let a notification problem affect the phone's report; run after the response when possible.
    const task=notifySentOnce(env,d.id).catch(e=>console.error('SENT NOTICE FAILED',String(e)));
    if(ctx&&ctx.waitUntil)ctx.waitUntil(task);else await task;
   }
   return json({ok:true,status:finalStatus});
  }
  return json({error:'not found'},404);
 }catch(error){console.error('BRIDGE ERROR',String(error));return json({error:'internal'},500)}
}};

function base64url(bytes){return btoa(String.fromCharCode(...bytes)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=/g,'')}
async function getGoogleToken(serviceAccount){
 const pem=serviceAccount.private_key.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g,'');
 const binary=Uint8Array.from(atob(pem),c=>c.charCodeAt(0));
 const key=await crypto.subtle.importKey('pkcs8',binary,{name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'},false,['sign']);
 const now=Math.floor(Date.now()/1000);
 const h=base64url(new TextEncoder().encode(JSON.stringify({alg:'RS256',typ:'JWT'})));
 const p=base64url(new TextEncoder().encode(JSON.stringify({iss:serviceAccount.client_email,scope:'https://www.googleapis.com/auth/firebase.messaging',aud:'https://oauth2.googleapis.com/token',iat:now,exp:now+3600})));
 const content=h+'.'+p,signature=base64url(new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5',key,new TextEncoder().encode(content))));
 const form=new URLSearchParams({grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer',assertion:content+'.'+signature});
 const response=await fetch('https://oauth2.googleapis.com/token',{method:'POST',body:form});if(!response.ok)throw Error('oauth failed');return (await response.json()).access_token;
}
async function push(env,token){
 if(!env.GOOGLE_SERVICE_ACCOUNT_JSON)throw Error('missing firebase service account');
 let sa=JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON);let access=await getGoogleToken(sa);
 let response=await fetch(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(sa.project_id)}/messages:send`,{method:'POST',headers:{Authorization:'Bearer '+access,'Content-Type':'application/json'},body:JSON.stringify({message:{token,data:{type:'sms_job'},android:{priority:'HIGH'}}})});
 if(!response.ok)throw Error('FCM HTTP '+response.status);
}

export async function notifyPhone(env, token) {
  if (token) await push(env, token);
}

// ---- "Message sent" notifications -------------------------------------------------
const NOTICE_TTL_MS=24*60*60*1000;          // a notice can be opened for 24h after it was queued
const NOTICE_RETENTION_MS=90*24*60*60*1000; // history is kept 90 days, then purged (see purgeOldNotices)
const NOTICE_MAX_DEVICES=40;                // keeps one fan-out within Worker subrequest limits
const NOTICE_DEVICE_MAX_AGE_MS=90*24*60*60*1000; // skip devices unseen for 90 days (dead FCM tokens)

async function pushMany(env,tokens,data){
 if(!tokens.length)return 0;
 if(!env.GOOGLE_SERVICE_ACCOUNT_JSON)throw Error('missing firebase service account');
 const sa=JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON);
 const access=await getGoogleToken(sa); // one OAuth exchange for the whole fan-out
 const url=`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(sa.project_id)}/messages:send`;
 const results=await Promise.allSettled(tokens.map(async token=>{
  const r=await fetch(url,{method:'POST',headers:{Authorization:'Bearer '+access,'Content-Type':'application/json'},
   body:JSON.stringify({message:{token,data,android:{priority:'HIGH'}}})});
  if(!r.ok)throw Error('FCM HTTP '+r.status);
 }));
 const failed=results.filter(r=>r.status==='rejected').length;
 if(failed)console.error('SENT NOTICE PUSH PARTIAL FAILURE',JSON.stringify({failed,total:tokens.length}));
 return tokens.length-failed;
}

// Called when a phone job is confirmed by the modem. The first confirmation for a WhatsApp message
// atomically claims the notice (UPDATE ... WHERE notified_at IS NULL), so one WhatsApp message produces
// exactly one push per device, no matter how many recipients it fans out to. The push carries only the
// notice id; the content is fetched by the device over the authenticated /device/notice endpoint.
async function notifySentOnce(env,jobId){
 const link=await env.DB.prepare('SELECT message_id FROM phone_fallbacks WHERE job_id=?').bind(jobId).first();
 if(!link||!link.message_id)return;
 const claim=await env.DB.prepare('UPDATE message_notices SET notified_at=? WHERE message_id=? AND notified_at IS NULL').bind(Date.now(),link.message_id).run();
 if(claim.meta.changes!==1)return; // already notified, or no notice row (message queued before this feature)
 const rows=(await env.DB.prepare("SELECT fcm_token FROM devices WHERE approved=1 AND revoked=0 AND fcm_token IS NOT NULL AND fcm_token!='' AND last_seen_at>=? ORDER BY last_seen_at DESC LIMIT ?")
  .bind(Date.now()-NOTICE_DEVICE_MAX_AGE_MS,NOTICE_MAX_DEVICES).all()).results||[];
 const sent=await pushMany(env,rows.map(r=>r.fcm_token),{type:'sms_sent',noticeId:String(link.message_id)});
 console.log('SENT NOTICE',JSON.stringify({devices:rows.length,pushed:sent}));
}

export async function purgeOldNotices(env){
 if(new Date().getUTCMinutes()!==0)return; // the cron runs every minute; purge once an hour
 try{
  await env.SMS_DB.prepare('DELETE FROM message_notices WHERE created_at<?').bind(Date.now()-NOTICE_RETENTION_MS).run();
 }catch(e){
  if(!/no such table/i.test(String(e)))throw e; // migration not applied yet: nothing to purge
 }
}
