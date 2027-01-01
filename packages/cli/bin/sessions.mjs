// `cvm sessions`: durable session operations (list, get, send, cancel, watch, waits, fork, to-eval, migrate).
import {randomUUID} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {parseArgs} from 'node:util';
import {CloudClient,CloudError,inertJSON} from '../dist/cloud-client.mjs';
import {formatOf} from './agent-build.mjs';
import {clean,failure,table} from './deploy.mjs';
import {validateBaseURL} from './platform2027.mjs';

const UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const SETTLED=new Set(['idle','requires_action','terminated']);
const enc=encodeURIComponent;
const one=text=>clean(text).replace(/\s+/g,' ').trim();
const own=(code,message,exit)=>Object.assign(new CloudError(code,message,exit),{local:true});
const usage=message=>own('cave_usage',message,2);
const statusExit=status=>status===401||status===403?3:status===409?4:status===429?7:status===422||status===400?2:1;

const sessionsUsage='cvm sessions <list [--workspace ID] [--deployment ID] [--agent ID] [--origin ORIGIN] | get ID | send ID MESSAGE... | cancel ID | watch ID [--after SEQ] [--timeout SECONDS] | waits ID | fork ID [--at SEQ] [--model MODEL] [--message TEXT] | to-eval ID [--out FILE] | migrate ID [--revision N]> [--format json|table]';

function formatEventLine(event){
 const type=event?.type||'event';
 const data=event?.data??{};
 if(type==='agent.message'&&typeof data.text==='string')return clean(data.text).replace(/\n*$/,'\n');
 if(type==='agent.tool_use'&&typeof data.name==='string')return `tool     ${one(data.name)}\n`;
 if(type==='session.error')return `error    ${one(data.code||'')}: ${one(data.message||'')}\n`;
 if(type==='session.status')return `status   ${one(data.status||'')}${data.stop_reason?` (${one(data.stop_reason)})`:''}\n`;
 return `${one(type).padEnd(9)}${one(JSON.stringify(data))}\n`;
}

async function confirmSettled(api,id,signal){
 try{
  const session=await api.request(`/api/v1/code/sessions/${enc(id)}`,{signal});
  return SETTLED.has(session?.status);
 }catch(err){
  if(signal?.aborted)throw err;
  return false;
 }
}

function updateWatchStatus(lastStatus,event){
 if(event?.type==='session.status')return event.data?.status??null;
 if(event?.type==='user.message'&&lastStatus!=='terminated')return 'running';
 return lastStatus;
}

async function pollEvents(api,id,{after,timeoutMs,format,signal,lastStatus=null}){
 let seq=after;
 let wait=250;
 const deadline=Date.now()+timeoutMs;
 for(;;){
  if(signal.aborted){
   if(signal.reason instanceof CloudError)throw signal.reason;
   return;
  }
  const res=await api.request(`/api/v1/code/sessions/${enc(id)}/events?after=${seq}`,{signal});
  const events=res.events??[];
  for(const event of events){
   if(!(event?.seq>seq))continue;
   seq=event.seq;
   process.stdout.write(format==='table'?formatEventLine(event):inertJSON(event)+'\n');
   lastStatus=updateWatchStatus(lastStatus,event);
  }
  // Drain every full page before deciding whether the session has settled so historical
  // idle/waiting statuses from earlier turns do not end multi-turn watching prematurely.
  if(events.length>=500){wait=250;continue;}
  if(lastStatus==='terminated')return;
  if(SETTLED.has(lastStatus)){
   if(await confirmSettled(api,id,signal))return;
   lastStatus='running';
  }
  if(events.length>0)wait=250;
  const remaining=deadline-Date.now();
  if(remaining<=0)throw own('cave_wait_timeout',`Session ${id} did not settle within ${Math.round(timeoutMs/1000)} seconds.`,6);
  try{await delay(Math.min(wait,remaining),undefined,{signal});}catch{
   if(signal.aborted&&signal.reason instanceof CloudError)throw signal.reason;
   return;
  }
  wait=Math.min(wait*2,2000);
 }
}

async function streamWatch(ctx,api,id,{after,timeoutMs,format}){
 const {baseURL,token}=ctx;
 if(!token)throw new CloudError('cave_auth_required','Run cvm login, or set CAVE_TOKEN.',3);
 const originURL=validateBaseURL(baseURL);
 const controller=new AbortController();
 const onSigint=()=>controller.abort();
 process.once('SIGINT',onSigint);
 const timer=setTimeout(()=>controller.abort(own('cave_wait_timeout',`Session ${id} watch timed out after ${Math.round(timeoutMs/1000)} seconds.`,6)),timeoutMs);
 try{
  const res=await fetch(`${originURL}/api/v1/code/sessions/${enc(id)}/events/stream?after=${after}`,{
   method:'GET',
   redirect:'error',
   headers:{authorization:`Bearer ${token}`,accept:'text/event-stream','x-cave-client':'cvm'},
   signal:controller.signal,
  });
  const contentType=(res.headers?.get?.('content-type')||'').toLowerCase();
  if(res.status===404||res.status===405||res.status===501||(res.ok&&!contentType.includes('text/event-stream'))){
   await Promise.resolve(res.body?.cancel?.()).catch(()=>undefined);
   await pollEvents(api,id,{after,timeoutMs,format,signal:controller.signal});
   return;
  }
  if(!res.ok){
   const raw=await res.text().catch(()=>'');
   let parsed={};
   try{parsed=raw?JSON.parse(raw):{};}catch{}
   const err=parsed?.error??{};
   throw own(typeof err.code==='string'?err.code:`http_${res.status}`,typeof err.message==='string'?one(err.message):`Session stream failed (HTTP ${res.status}).`,statusExit(res.status));
  }
  const reader=res.body?.getReader?.();
  if(!reader){
   await pollEvents(api,id,{after,timeoutMs,format,signal:controller.signal});
   return;
  }
  const decoder=new TextDecoder();
  let buffer='';
  let eventId='';
  let eventType='';
  let dataLines=[];
  let seq=after;
  let lastStatus=null;
  const flushFrame=()=>{
   if(!eventId&&!eventType&&!dataLines.length)return;
   const rawData=dataLines.join('\n');
   let parsedData={};
   try{parsedData=rawData?JSON.parse(rawData):{};}catch{parsedData={raw:rawData};}
   const seqNum=Number(eventId);
   const event={
    ...(Number.isSafeInteger(seqNum)&&seqNum>0?{seq:seqNum}:{}),
    type:eventType||parsedData.type||'message',
    data:parsedData.data??parsedData,
   };
   eventId='';eventType='';dataLines=[];
   if(event.seq>seq)seq=event.seq;
   process.stdout.write(format==='table'?formatEventLine(event):inertJSON(event)+'\n');
   lastStatus=updateWatchStatus(lastStatus,event);
  };
  const consumeLine=line=>{
   if(line===''){flushFrame();return;}
   if(line.startsWith(':'))return;
   const colon=line.indexOf(':');
   const field=colon<0?line:line.slice(0,colon);
   const val=colon<0?'':line.slice(colon+1).replace(/^ /,'');
   if(field==='id')eventId=val;
   else if(field==='event')eventType=val;
   else if(field==='data')dataLines.push(val);
  };
  try{
   for(;;){
    const {done,value}=await reader.read();
    if(done)break;
    buffer+=decoder.decode(value,{stream:true});
    // Process every complete frame in this chunk before checking settlement so a replayed
    // turn-1 idle status followed by turn-2 running events does not stop prematurely.
    for(;;){
     const nl=buffer.indexOf('\n');
     if(nl<0)break;
     const line=buffer.slice(0,nl).replace(/\r$/,'');
     buffer=buffer.slice(nl+1);
     consumeLine(line);
    }
    if(lastStatus==='terminated'){await reader.cancel().catch(()=>undefined);return;}
    if(SETTLED.has(lastStatus)){
     // Settled now says nothing of how much of the history has streamed: read
     // the rest of it in pages before ending.
     if(await confirmSettled(api,id,controller.signal)){
      await reader.cancel().catch(()=>undefined);
      await pollEvents(api,id,{after:seq,timeoutMs,format,signal:controller.signal,lastStatus});
      return;
     }
     lastStatus='running';
    }
   }
   buffer+=decoder.decode();
   if(buffer)consumeLine(buffer.replace(/\r$/,''));
   flushFrame();
   if(lastStatus==='terminated')return;
   if(await confirmSettled(api,id,controller.signal))return;
   throw own('cave_wait_timeout',`Session ${id} stream ended before the session settled. Resume with: cvm sessions watch ${id} --after ${seq}`,6);
  }finally{
   reader.releaseLock();
  }
 }catch(err){
  if(controller.signal.aborted){
   if(controller.signal.reason instanceof CloudError)throw controller.signal.reason;
   return;
  }
  throw err;
 }finally{
  clearTimeout(timer);
  process.removeListener('SIGINT',onSigint);
 }
}

export async function sessions(argv,{context}){
 let format=process.stdout.isTTY?'table':'json';
 try{
  let parsed;
  try{
   parsed=parseArgs({
    args:argv,strict:true,allowPositionals:true,
    options:{
     at:{type:'string'},
     after:{type:'string'},
     timeout:{type:'string'},
     model:{type:'string'},
     message:{type:'string'},
     out:{type:'string'},
     revision:{type:'string'},
     workspace:{type:'string'},
     deployment:{type:'string'},
     agent:{type:'string'},
     origin:{type:'string'},
     format:{type:'string'},
     help:{type:'boolean',short:'h'},
    },
   });
  }catch(error){throw usage(`${error.message} Use ${sessionsUsage}.`);}
  const {values,positionals}=parsed;
  format=formatOf(values);
  if(values.help||positionals.length===0){
   process.stdout.write(inertJSON({
    usage:sessionsUsage,
    summary:'List, inspect, message, cancel or watch sessions; inspect durable waits, time-travel fork a session, export a session with frozen step mocks to an eval case, or migrate a parked session to a newer deployment revision.',
   },format==='table'?2:undefined)+'\n');
   return 0;
  }
  const [verb,id,...rest]=positionals;
  const known=['list','get','send','cancel','watch','waits','fork','to-eval','migrate'];
  if(!known.includes(verb))throw usage(`Unknown sessions command ${one(verb)}. Use ${sessionsUsage}.`);

  if(verb==='list'){
   if(id!==undefined)throw usage(`list takes no positional arguments. Use ${sessionsUsage}.`);
   const api=new CloudClient({...await context(),timeout:30000});
   const q=new URLSearchParams();
   if(values.workspace)q.set('workspace_id',values.workspace);
   if(values.deployment)q.set('deployment_id',values.deployment);
   if(values.agent)q.set('agent_id',values.agent);
   if(values.origin)q.set('origin',values.origin);
   const qs=q.size?`?${q}`:'';
   const res=await api.request(`/api/v1/code/sessions${qs}`);
   if(format!=='table'){process.stdout.write(inertJSON(res)+'\n');return 0;}
   const list=res.sessions??[];
   process.stdout.write(list.length
    ?table([['SESSION','STATUS','ORIGIN','DEPLOYMENT','UPDATED'],...list.map(s=>[one(s.id),one(s.status||'-'),one(s.origin||'-'),one(s.deployment?.name||s.deployment_id||'-'),one(s.updated_at||s.created_at||'-')])])
    :'No sessions found.\n');
   return 0;
  }

  if(!id||!UUID.test(id))throw usage(`Supply one session UUID. Use ${sessionsUsage}.`);
  if(verb!=='send'&&rest.length)throw usage(`Supply one session UUID. Use ${sessionsUsage}.`);
  const ctx=await context();
  const api=new CloudClient({...ctx,timeout:30000});

  if(verb==='get'){
   const res=await api.request(`/api/v1/code/sessions/${enc(id)}`);
   if(format!=='table'){process.stdout.write(inertJSON(res)+'\n');return 0;}
   process.stdout.write(table([
    ['session',one(res.id||id)],
    ['status',one(res.status||'-')],
    ...(res.stop_reason?[['stop reason',one(res.stop_reason)]]:[]),
    ...(res.origin?[['origin',one(res.origin)]]:[]),
    ...(res.deployment?.name?[['deployment',one(res.deployment.name)]]:[]),
    ...(res.updated_at?[['updated',one(res.updated_at)]]:[]),
    ...(res.created_at?[['created',one(res.created_at)]]:[]),
   ]));
   return 0;
  }

  if(verb==='send'){
   const text=(values.message??rest.join(' ')).trim();
   if(!text)throw usage('Supply a message to send: cvm sessions send SESSION_ID MESSAGE.');
   const res=await api.request(`/api/v1/code/sessions/${enc(id)}/events`,{
    body:{request_id:randomUUID(),type:'user.message',text},
   });
   if(format!=='table'){process.stdout.write(inertJSON(res)+'\n');return 0;}
   process.stdout.write(table([['session',id],['sent','user.message'],...(res.id?[['mail',one(res.id)]]:[])]));
   return 0;
  }

  if(verb==='cancel'){
   let res;
   let methodUsed='cancel';
   try{
    res=await api.request(`/api/v1/code/sessions/${enc(id)}/cancel`,{body:{}});
   }catch(err){
    if(err instanceof CloudError&&(err.httpStatus===404||err.httpStatus===405)){
     methodUsed='user.interrupt';
     res=await api.request(`/api/v1/code/sessions/${enc(id)}/events`,{body:{request_id:randomUUID(),type:'user.interrupt'}});
    }else throw err;
   }
   if(format!=='table'){process.stdout.write(inertJSON(res)+'\n');return 0;}
   process.stdout.write(table([['session',id],['action',methodUsed],...(res?.status?[['status',one(res.status)]]:[])]));
   return 0;
  }

  if(verb==='watch'){
   let after=0;
   if(values.after!==undefined){
    after=Number(values.after);
    if(!/^\d+$/.test(values.after)||!Number.isSafeInteger(after)||after<0)throw usage('--after must be an integer sequence number (0 or greater).');
   }
   let timeoutSec=900;
   if(values.timeout!==undefined){
    timeoutSec=Number(values.timeout);
    if(!/^\d+$/.test(values.timeout)||!Number.isSafeInteger(timeoutSec)||timeoutSec<1||timeoutSec>86400)throw usage('--timeout must be an integer number of seconds from 1 to 86400.');
   }
   await streamWatch(ctx,api,id,{after,timeoutMs:timeoutSec*1000,format});
   return 0;
  }

  if(verb==='waits'){
   const res=await api.request(`/api/v1/code/sessions/${enc(id)}/waits`);
   if(format!=='table'){process.stdout.write(inertJSON(res)+'\n');return 0;}
   const list=res.waits??[];
   process.stdout.write(list.length
    ?table([['WAIT ID','KIND','STATUS','TARGET / ASK','EXPIRES','ACTION'],...list.map(w=>[w.id.slice(0,8),one(w.kind),one(w.status),one(w.ask_id||w.target_id||'-'),one(w.expires_at||'-'),one(w.timeout_action||'resume')])])
    :'No durable waits recorded for this session.\n');
   return 0;
  }

  if(verb==='fork'){
   const body={request_id:randomUUID()};
   if(values.at!==undefined){
    const seq=Number(values.at);
    if(!/^\d+$/.test(values.at)||!Number.isSafeInteger(seq)||seq<0)throw usage('--at must be an event sequence number (0 or greater).');
    body.at_seq=seq;
   }
   if(values.model)body.model=values.model;
   if(values.message)body.message=values.message;
   const res=await api.request(`/api/v1/code/sessions/${enc(id)}/fork`,{body});
   if(format!=='table'){process.stdout.write(inertJSON(res)+'\n');return 0;}
   process.stdout.write(table([
    ['forked',res.session?.id??''],
    ['from',`${res.forked_from} @ seq ${res.at_seq}`],
    ...(res.forked_drives&&Object.keys(res.forked_drives).length?[['drives',Object.entries(res.forked_drives).map(([k,v])=>`${k}->${v}`).join(', ')]]:[]),
    ['follow',`cvm run --session ${res.session?.id??''}`],
   ]));
   return 0;
  }

  if(verb==='to-eval'){
   const res=await api.request(`/api/v1/code/sessions/${enc(id)}/to-eval`,{body:{}});
   if(values.out){
    const payload=JSON.stringify(res.case??res,null,2)+'\n';
    writeFileSync(values.out,payload,'utf8');
    if(format==='table')process.stdout.write(table([['eval',values.out],['mocks',String(res.case?.mocks?.length??0)]]));
    else process.stdout.write(inertJSON({ok:true,out:values.out,session_id:id,mocks:res.case?.mocks?.length??0})+'\n');
    return 0;
   }
   process.stdout.write(inertJSON(res,format==='table'?2:undefined)+'\n');
   return 0;
  }

  if(verb==='migrate'){
   const body={};
   if(values.revision!==undefined){
    const rev=Number(values.revision);
    if(!/^\d+$/.test(values.revision)||!Number.isSafeInteger(rev)||rev<1)throw usage('--revision must be a positive integer.');
    body.revision=rev;
   }
   const res=await api.request(`/api/v1/code/sessions/${enc(id)}/migrate`,{body});
   if(format!=='table'){process.stdout.write(inertJSON(res)+'\n');return 0;}
   process.stdout.write(table([['session',id],['migrated',`revision ${res.revision}`]]));
   return 0;
  }
  return 0;
 }catch(error){
  const e=failure(error,'The sessions request');
  process.stdout.write(format==='table'?`failed   ${e.code}: ${e.message}\n`:inertJSON({schema_version:1,ok:false,status:'failed',error:{code:e.code,message:e.message}})+'\n');
  return e.exitCode;
 }
}
