// `cvm secrets`: the organization's secrets, the named values its deployed
// agents read. A person's own coding agent sets them up with these verbs and a
// person approves; each is a thin client of the /api/v1/code/org-secrets
// routes, signed in as cvm always is.
// A value goes one way: it is read from stdin or a file, never from argv
// (where ps, shell history and an agent's transcript keep it), sent once, and
// never printed. The API answers names and scopes only.
import {createReadStream} from 'node:fs';
import {parseArgs} from 'node:util';
import {CloudClient,CloudError,inertJSON} from '../dist/cloud-client.mjs';
import {formatOf} from './agent-build.mjs';
import {clean,failure,table} from './deploy.mjs';

const BASE='/api/v1/code/org-secrets';
const NAME=/^[A-Z][A-Z0-9_]{0,63}$/,AGENT=/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/,UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const ENVIRONMENTS=['production','preview','development'],DEFAULT_ENVIRONMENTS=['production','development'];
const MAX_AGENTS=50,MAX_VALUE=64<<10;
const own=(code,message,exit,extra)=>Object.assign(new CloudError(code,message,exit),{local:true,...extra});
const usage=message=>own('cave_usage',message,2);
const enc=encodeURIComponent;
const one=text=>clean(text).replace(/\s+/g,' ').trim();
const when=t=>typeof t==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(t)?t.slice(0,16).replace('T',' '):'never';

// What cvm says about a secret: the API's own fields, so a value could never
// reach the screen even from a server that sent one.
const FIELDS=['id','name','description','environments','all_agents','agents','created_by_user_id','updated_by_user_id','created_at','updated_at','last_used_at'];
const view=s=>Object.fromEntries(FIELDS.filter(key=>Object.hasOwn(s??{},key)).map(key=>[key,s[key]]));
const listOf=a=>(Array.isArray(a)?a:[]).map(one);
const agentsLine=(s,max=Infinity)=>{
 if(s.all_agents)return 'all agents';
 const names=listOf(s.agents);
 return names.length>max?`${names.slice(0,max).join(', ')} +${names.length-max} more`:names.join(', ');
};
const scopeLine=s=>`${listOf(s.environments).join(', ')}; ${s.all_agents?'all agents':`agents ${agentsLine(s)}`}`;
const PREVIEW_NOTE='preview deployments run pull-request code: this value reaches code no one has reviewed yet.';

// ---- what is typed ------------------------------------------------------------
// --env production,development (or repeated): the environments in the API's order.
function environmentsOf(given){
 if(given===undefined)return undefined;
 const named=given.flatMap(v=>v.split(',')).map(v=>v.trim()).filter(Boolean);
 const unknown=named.find(v=>!ENVIRONMENTS.includes(v));
 if(unknown!==undefined)throw usage(`--env names production, preview or development, not ${one(unknown)}.`);
 if(!named.length)throw usage('--env names at least one of production, preview and development.');
 return ENVIRONMENTS.filter(v=>named.includes(v));
}
// --agent NAME (repeated, or comma-separated): agent names, deduplicated and sorted as the API keeps them.
function agentsOf(given){
 const named=[...new Set((given??[]).flatMap(v=>v.split(',')).map(v=>v.trim()).filter(Boolean))].sort();
 // An empty --agent (an unset variable in a script) must not mean every agent.
 if(given!==undefined&&!named.length)throw usage('--agent names at least one agent. For every agent, leave it out or give --all-agents.');
 const bad=named.find(v=>!AGENT.test(v));
 if(bad!==undefined)throw usage(`--agent is an agent's name (letters, digits, '.', '_' and '-', a letter or digit first, at most 100), not ${one(bad).slice(0,100)}.`);
 if(named.length>MAX_AGENTS)throw usage(`--agent names at most ${MAX_AGENTS} agents; for more, leave --agent out and the secret serves every agent.`);
 return named;
}
const nameOf=value=>{
 if(!NAME.test(value??''))throw usage('A secret\'s name is the environment variable a build names: 1 to 64 capital letters, digits or _, a letter first, such as STRIPE_KEY.');
 return value;
};
const refOf=value=>{
 if(!(UUID.test(value??'')||NAME.test(value??'')))throw usage('Name a secret by its name (such as STRIPE_KEY) or its id. List them: cvm secrets list');
 return value;
};
const sameSet=(a,b)=>{
 if(!Array.isArray(a)||a.length!==b.length)return false;
 const x=[...a].sort(),y=[...b].sort();
 return x.every((v,i)=>v===y[i]);
};

// readValue reads the value from --value-file or stdin, at most 64 KiB of
// UTF-8 text without NUL. One line break at the end (a file's last line, an
// echo's) is not part of it. A terminal on stdin is refused: typed there, the
// value would sit in the scrollback.
async function readValue(file,stdin){
 if(file===undefined&&stdin.isTTY)throw usage('cvm secrets set reads the value from stdin or --value-file, never from the command line: cvm secrets set NAME < value-file, or pipe it in.');
 const source=file===undefined?stdin:createReadStream(file);
 const chunks=[];let bytes=0;
 try{
  for await(const chunk of source){
   bytes+=chunk.length;
   if(bytes>MAX_VALUE+2)throw own('cave_value_too_large','A secret\'s value is at most 64 KiB.',2);
   chunks.push(chunk);
  }
 }catch(error){
  if(error?.local)throw error;
  throw usage(`Could not read ${file===undefined?'stdin':`--value-file ${one(file)}`}${error?.code?` (${one(error.code)})`:''}.`);
 }
 let raw=Buffer.concat(chunks);
 if(raw.at(-1)===0x0a)raw=raw.subarray(0,raw.at(-2)===0x0d?-2:-1);
 if(!raw.length)throw usage(`No value came in on ${file===undefined?'stdin':'--value-file'}: cvm secrets set NAME < value-file, or pipe it in.`);
 if(raw.length>MAX_VALUE)throw own('cave_value_too_large','A secret\'s value is at most 64 KiB.',2);
 let text;
 try{text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(raw);}catch{throw usage('A secret\'s value is UTF-8 text.');}
 if(text.includes('\0'))throw usage('A secret\'s value has no NUL byte.');
 return text;
}

// ---- the API ------------------------------------------------------------------
const client=async context=>new CloudClient({...await context(),timeout:30000});
async function secretsOf(api){
 const answer=await api.request(BASE);
 if(!Array.isArray(answer?.secrets))throw own('cave_invalid_response','Caveman Cloud answered without a list of secrets.',6);
 return answer.secrets;
}
// resolve finds the secret a NAME means: exactly one of that name, else the
// ids to choose from. An id is taken as given.
async function resolve(api,ref){
 if(UUID.test(ref))return {id:ref};
 const named=(await secretsOf(api)).filter(s=>s?.name===ref);
 if(named.length===1)return named[0];
 if(!named.length)throw own('cave_not_found',`No secret is named ${ref}. List them: cvm secrets list`,1);
 throw own('cave_code_secret_ambiguous',`${named.length} secrets are named ${ref}. Give the id of the one you mean: ${named.map(s=>`${one(s.id)} (${scopeLine(s)})`).join('; ')}.`,2,{candidates:named.map(view)});
}

// ---- the verbs ----------------------------------------------------------------
async function list(c){
 const secrets=(await secretsOf(await client(c.context))).map(view);
 if(c.format!=='table'){c.out(inertJSON(secrets)+'\n');return;}
 c.out(secrets.length
  ?table([['NAME','ENVIRONMENTS','AGENTS','LAST USED','UPDATED','ID'],...secrets.map(s=>[one(s.name),listOf(s.environments).join(', '),agentsLine(s,3),when(s.last_used_at),when(s.updated_at),one(s.id)])])
  :'No secrets yet. Store one with: cvm secrets set NAME < value-file\n');
}

// set stores NAME's value. A secret of this name with exactly this scope gets
// the new value; otherwise a new one is made, and the API refuses one whose
// scope overlaps another of the same name and kind.
async function set(c){
 const name=nameOf(c.args[0]);
 if(c.values.agent&&c.values['all-agents'])throw usage('--agent names the agents; --all-agents says every agent. Give one of them.');
 const environments=environmentsOf(c.values.env)??DEFAULT_ENVIRONMENTS,agents=agentsOf(c.values.agent),all=!agents.length;
 const value=await readValue(c.values['value-file'],c.stdin);
 const api=await client(c.context);
 const same=(await secretsOf(api)).find(s=>s?.name===name&&sameSet(s.environments,environments)&&s.all_agents===all&&(all||sameSet(s.agents,agents)));
 const description=c.values.description===undefined?{}:{description:c.values.description};
 let secret;
 try{
  secret=same
   ?await api.request(`${BASE}/${enc(same.id)}`,{method:'PATCH',body:{value,...description}})
   :await api.request(BASE,{body:{name,value,...description,environments,...(all?{all_agents:true}:{agents})}});
 }catch(error){
  if(error?.code==='cave_code_secret_conflict')error.fix=`cvm secrets list shows each ${name} secret's scope; change one with cvm secrets scope ID, or set this one with other --env or --agent.`;
  throw error;
 }
 done(c,same?'updated':'created',secret,same?`${one(secret?.name??name)} (value replaced)`:one(secret?.name??name));
}

// scope changes which environments and agents a secret serves, or its
// description; the value stays.
async function scope(c){
 const ref=refOf(c.args[0]),values=c.values;
 if(values.agent&&values['all-agents'])throw usage('--agent names the agents; --all-agents says every agent. Give one of them.');
 const environments=environmentsOf(values.env),agents=agentsOf(values.agent);
 const body={...(environments?{environments}:{}),...(values['all-agents']?{all_agents:true}:{}),...(agents.length?{agents}:{}),...(values.description===undefined?{}:{description:values.description})};
 if(!Object.keys(body).length)throw usage('Say what changes: --env, --agent, --all-agents or --description. Use cvm secrets scope ID|NAME [--env production,preview,development] [--agent NAME]... [--all-agents] [--description TEXT].');
 const api=await client(c.context);
 const target=await resolve(api,ref);
 const secret=await api.request(`${BASE}/${enc(target.id)}`,{method:'PATCH',body});
 done(c,'updated',secret,one(secret?.name??ref));
}

async function remove(c){
 const ref=refOf(c.args[0]);
 // Confirmed before anything is sent, a sign-in refresh included.
 if(!c.values.yes)throw own('cave_confirmation_required',`Deleting ${ref} is for good: sessions that start from then on no longer get its value. Repeat with --yes to confirm.`,2);
 const api=await client(c.context);
 const target=await resolve(api,ref);
 await api.request(`${BASE}/${enc(target.id)}`,{method:'DELETE'});
 const secret=view(target);
 if(c.format!=='table'){c.out(inertJSON({schema_version:1,ok:true,status:'deleted',secret})+'\n');return;}
 c.out(table([['deleted',`${secret.name?`${one(secret.name)} `:''}${one(secret.id)}`],...(secret.environments?[['scope',scopeLine(secret)]]:[])]));
}

function done(c,status,raw,label){
 const secret=view(raw),preview=listOf(secret.environments).includes('preview');
 if(c.format!=='table'){c.out(inertJSON({schema_version:1,ok:true,status,secret,...(preview?{warning:PREVIEW_NOTE}:{})})+'\n');return;}
 c.out(table([[status,label],['scope',scopeLine(secret)],...(preview?[['note',PREVIEW_NOTE]]:[]),['id',one(secret.id)]]));
}

// ---- help and dispatch --------------------------------------------------------
const VERBS={
 list:{usage:'cvm secrets list [--json]',summary:'The organization\'s secrets: each one\'s name, environments, agents, when a session last read it, when it changed and its id. Never a value: the API has none to give.',args:[0,0],run:list},
 set:{usage:'cvm secrets set NAME [--env production,development] [--agent NAME]... [--description TEXT] [--value-file PATH]',summary:'Store NAME\'s value, read from stdin or --value-file and never from the command line, where ps, shell history and an agent\'s transcript keep it: cvm secrets set NAME < value-file. It serves production and development unless --env says otherwise, and every agent unless --agent names some. The secret of this name with exactly this scope gets the new value; otherwise a new one is made. Prints the name and scope, never the value.',flags:['env','agent','all-agents','description','value-file'],args:[1,1],run:set},
 scope:{usage:'cvm secrets scope ID|NAME [--env production,preview,development] [--agent NAME]... [--all-agents] [--description TEXT]',summary:'Change which environments and agents a secret serves, or its description; the value stays. --env replaces its environments; --agent replaces its agents, and it no longer serves every agent; --all-agents makes it serve every agent. A NAME works when one secret has it; otherwise give the id from cvm secrets list.',flags:['env','agent','all-agents','description'],args:[1,1],run:scope},
 delete:{usage:'cvm secrets delete ID|NAME --yes',summary:'Delete a secret for good: sessions that start from then on no longer get its value. Without --yes nothing is sent. A NAME works when one secret has it; otherwise give the id from cvm secrets list.',flags:['yes'],args:[1,1],run:remove},
};
for(const spec of Object.values(VERBS))spec.flags??=[];
const text={type:'string'},flag={type:'boolean'};
const OPTIONS={env:{...text,multiple:true},agent:{...text,multiple:true},'all-agents':flag,description:text,'value-file':text,yes:{...flag,short:'y'},json:flag,format:text,help:{...flag,short:'h'}};
const NOTES=[
 'A deployed agent gets only the secrets its build names (secrets in agent.json). A session on a linux sandbox has each named value in the environment of every command it runs.',
 'Environments are production, preview and development. A session of a deployment is in its deployment\'s environment; any other run of an agent is in development. Preview deployments run pull-request code, so a secret serves preview only when --env says so.',
 'A secret that names agents overrides an every-agent secret of the same name for those agents. Two secrets of one name and kind never cover the same environment and agent.',
 'Reading names and scopes needs code:read; changing a secret needs org:update. Output is a table on a terminal and JSON when piped (--format json|table, or --json).',
];
function help(verb,format){
 if(verb)return inertJSON({usage:VERBS[verb].usage,summary:VERBS[verb].summary},format==='table'?2:undefined)+'\n';
 const usageLine='cvm secrets VERB [ID|NAME] [flags] [--format json|table]',summary='Secrets: named values your organization\'s deployed agents read. A person sets each one; no one can read it back.';
 if(format!=='table')return inertJSON({usage:usageLine,summary,commands:Object.entries(VERBS).map(([name,v])=>({verb:name,usage:v.usage,summary:v.summary})),notes:NOTES})+'\n';
 return `${summary}\n\n${Object.values(VERBS).map(v=>`  ${v.usage}\n      ${v.summary}`).join('\n')}\n\n${NOTES.join('\n')}\n`;
}
function printFailed(out,format,raw){
 const error=failure(raw,'The secrets request'),fix=raw?.fix,candidates=raw?.candidates;
 out(format==='table'
  ?`failed   ${error.code}: ${error.message}\n${fix?`fix      ${fix}\n`:''}`
  :inertJSON({schema_version:1,ok:false,status:'failed',error:{code:error.code,message:error.message},...(fix?{fix}:{}),...(candidates?{candidates}:{})})+'\n');
 return error.exitCode;
}

// secrets runs one cvm secrets command. context is the sign-in, as every cvm
// verb takes it; a test replaces stdin and where the output goes.
export async function secrets(argv,{context,stdin=process.stdin,out=chunk=>process.stdout.write(chunk)}={}){
 let format=process.stdout.isTTY?'table':'json';
 try{
  let parsed;
  try{parsed=parseArgs({args:argv,strict:true,allowPositionals:true,options:OPTIONS});}
  catch(error){throw usage(`${error.message} See cvm secrets --help.`);}
  const {values}=parsed,[verb,...args]=parsed.positionals;
  if(values.json&&values.format!==undefined&&values.format!=='json')throw usage('--json is --format json: give one of them.');
  format=formatOf(values.json?{...values,format:'json'}:values);
  if(verb!==undefined&&!Object.hasOwn(VERBS,verb))throw usage(`Unknown secrets command ${one(verb).slice(0,40)}. See cvm secrets --help.`);
  if(values.help||verb===undefined){out(help(verb,format));return 0;}
  const spec=VERBS[verb];
  for(const key of Object.keys(values))if(!['format','json','help'].includes(key)&&!spec.flags.includes(key))throw usage(`--${key} is not for cvm secrets ${verb}. Use ${spec.usage}.`);
  if(args.length<spec.args[0]||args.length>spec.args[1])throw usage(`Use ${spec.usage}.`);
  await spec.run({context,stdin,out,format,values,args});
  return 0;
 }catch(error){return printFailed(out,format,error);}
}
