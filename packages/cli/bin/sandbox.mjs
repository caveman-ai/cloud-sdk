// `cvm sandbox`: make a sandbox, run commands in it from this terminal, put it to sleep, wake it and
// delete it; take snapshots of its disk, restore it to one and make new sandboxes from one. A sandbox
// is a computer in Caveman Cloud with nothing of Caveman inside it; its API is
// /api/v1/code/computers, and a command reaches it through the relay. Every verb runs on the
// TypeScript SDK's Sandboxes client (dist/sandboxes.mjs, bundled by scripts/build.mjs), signed in
// as cvm always is: an organization's code:run key in CAVE_TOKEN acts as its service account and sees
// the sandboxes that service account made. Nothing here prints a credential or echoes a response
// body, but url: its link (and, as JSON, its token) is a short-lived credential for one port of one
// sandbox, made to be handed to a browser or a program. A refusal shows the API's error code and its
// message.
import {parseArgs} from 'node:util';
import {once} from 'node:events';
import {createReadStream,existsSync,mkdirSync,readdirSync,readFileSync,writeFileSync} from 'node:fs';
import {open,rename,rm,stat} from 'node:fs/promises';
import {createServer} from 'node:net';
import {execFileSync} from 'node:child_process';
import {homedir} from 'node:os';
import {basename,dirname,join,posix,resolve} from 'node:path';
import {CloudError,inertJSON} from '../dist/cloud-client.mjs';
import {CloudError as SDKError,SandboxCommand,Sandboxes,SandboxError,SandboxExecError,SandboxStateError,SnapshotStateError,sandboxReasons} from '../dist/sandboxes.mjs';
import {formatOf} from './agent-build.mjs';
import {clean} from './deploy.mjs';

const UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i,SIZE=/^[1-9][0-9]?cpu-[1-9][0-9]{0,3}gb$/;
const own=(code,message,exit)=>Object.assign(new CloudError(code,message,exit),{local:true});
const usage=message=>own('cave_usage',message,2);
const one=text=>clean(text).replace(/\s+/g,' ').trim();
const statusExit=status=>status===401||status===403?3:status===409?4:status===429?7:status===422||status===400?2:1;
// The computers API switched off (computers.api.enabled): every route then answers as before it
// existed, with no code that says off, so cvm reads it from what its sign-in gets (the contract's
// GET /code/computers says how): a key's 403 cave_api_key_route_forbidden, any caller's 405 on a
// create, a person's list without computers_api or get without bare. Each is this one line.
const off=()=>own('cave_sandboxes_off','Sandboxes are switched off on this Caveman Cloud (computers.api.enabled): ask its admin to turn them on.',4);

// The verbs, in the order `cvm sandbox` lists them.
export const verbs=[
 {id:'sandbox.init',usage:'cvm sandbox init [DIR] [--env FILE]... [--target auto|cloud|mac] [--write]',summary:'Zero-port auto-setup: detects your repo stack, Apple/macOS vs Linux target, pre-warmed BuildSpec, and zero-secret-in-VM .env broker bindings. Writes .caveman/sandbox.toml with --write (never writes secrets).'},
 {id:'sandbox.up',usage:'cvm sandbox up [DIR] [--env FILE]... [--desktop] [--browser] [--target auto|cloud|mac] [--size SIZE] [--image REF] [--network none|internet|allowlist] [--no-sync] [--no-wait]',summary:'One-command launch: auto-detects this repo + .env.local, creates a Cloud or Mac sandbox, binds brokered credentials onto the host egress proxy (0 secrets in VM), and syncs workspace files into /workspace.'},
 {id:'sandbox.create',usage:'cvm sandbox create [--name NAME] [--size 4cpu-16gb] [--package standard|browser|desktop|agent_box] [--target auto|cloud|mac] [--compute-class standard|performance|nested] [--region us-east|eu-central] [--nested-kvm] [--auto-snapshot 60s|5m|0] [--auto-snapshot-keep 5] [--sleep-after 10m|2h|0] [--pause-after 5s|30s|0] [--lifetime 1h] [--network none|internet|allowlist] [--egress-allow HOST]... [--egress-deny HOST]... [--end-user ID] [--wake-on-http] [--no-wait]',summary:'Make a sandbox and wait until it runs. Supports opt-in packages (standard, browser, desktop, agent_box), hybrid --target cloud|mac|auto routing, bare-metal compute classes & multi-region routing, --nested-kvm (/dev/kvm + Docker), rolling --auto-snapshot, 5s idle pause (--pause-after), allowlist/denylist egress policies, B2B2C --end-user scoping, and --wake-on-http.'},
 {id:'sandbox.list',usage:'cvm sandbox list [--mine]',summary:'The sandboxes your key made, newest first. Signed in as a person, --mine keeps the ones you made.'},
 {id:'sandbox.get',usage:'cvm sandbox get SANDBOX',summary:'One sandbox: whether it runs, sleeps or failed, and its size.'},
 {id:'sandbox.exec',usage:'cvm sandbox exec [-i] [-t] [-e KEY=VALUE]... [-w DIR] [-u USER] SANDBOX -- COMMAND [ARG...]',summary:'Run a command in a running sandbox, its output streamed here; cvm exits with the command\'s exit code. -i sends this terminal\'s input, -t gives the command a terminal of this one\'s size, -e sets its environment, -w its folder, -u its user. Ctrl-C sends it INT; a second ends it.'},
 {id:'sandbox.cp',usage:'cvm sandbox cp [--root] SOURCE TARGET',summary:'Copy one file into a sandbox or out of it: SANDBOX:/PATH is the sandbox\'s side, the other a file here, or - for this terminal\'s input or output. --root reads and writes as the sandbox\'s root.'},
 {id:'sandbox.ls',usage:'cvm sandbox ls [--root] SANDBOX PATH',summary:'List a folder of a sandbox: each file\'s type and permissions, size, time modified and name.'},
 {id:'sandbox.port-forward',usage:'cvm sandbox port-forward SANDBOX [LOCAL:]PORT',summary:'Reach a port on a sandbox\'s own loopback from 127.0.0.1:LOCAL here (the same number unless LOCAL says, 0 for any free one), until Ctrl-C.'},
 {id:'sandbox.url',usage:'cvm sandbox url SANDBOX PORT [--public|--private] [--ttl 1h]',summary:'A port of a sandbox at its own URL (https://PORT-SANDBOX.DOMAIN, where this Caveman Cloud serves ports so): a link to open it in a browser, good for a few minutes, after which the browser keeps it open until --ttl (1m to 24h, an hour by default). A port is private until --public makes it open to anyone with the address (only who made the sandbox may); --private closes it again. --format json adds the token a program sends in its Caveman-Port-Token header.'},
 {id:'sandbox.sleep',usage:'cvm sandbox sleep SANDBOX [--wait]',summary:'Put a sandbox to sleep: it stops running and keeps its disk.'},
 {id:'sandbox.resume',usage:'cvm sandbox resume SANDBOX [--no-wait]',summary:'Wake a sleeping sandbox and wait until it runs.'},
 {id:'sandbox.delete',usage:'cvm sandbox delete SANDBOX --yes',summary:'Delete a sandbox and its disk, for good; any command running in it ends.'},
 {id:'sandbox.snapshot',usage:'cvm sandbox snapshot SANDBOX [--name NAME] [--kind disk|memory] [--codec zstd|s2|lz4] [--no-wait]',summary:'Take a snapshot of a sandbox\'s disk (or live memory) and wait until it is ready. Only the key whose service account made the sandbox sees it.'},
 {id:'sandbox.snapshots',usage:'cvm sandbox snapshots SANDBOX',summary:'A sandbox\'s snapshots, newest first: each one\'s state, name, and when it was asked for and taken.'},
 {id:'sandbox.restore',usage:'cvm sandbox restore SANDBOX SNAPSHOT [--no-wait]',summary:'Put a running sandbox back on one of its snapshots: its commands end and it starts again on the snapshot\'s disk. Waits until it is restored.'},
 {id:'sandbox.fork',usage:'cvm sandbox fork SANDBOX SNAPSHOT [--name NAME] [--size 4cpu-16gb] [--sleep-after 10m|2h|0] [--no-wait]',summary:'Make a new sandbox from a snapshot\'s disk and wait until it runs. It runs at the snapshot\'s size unless --size says otherwise.'},
 {id:'sandbox.snapshot-delete',usage:'cvm sandbox snapshot-delete SANDBOX SNAPSHOT --yes',summary:'Delete a snapshot, for good; sandboxes made from it keep their disks.'},
 {id:'sandbox.status',usage:'cvm sandbox status',summary:'Whether sandboxes work right now on this Caveman Cloud, from its canary\'s recent rounds: each step\'s state, when it last passed and how long it takes.'},
];
const usageOf=verb=>verbs.find(v=>v.id==='sandbox.'+verb).usage;
const verbNames=verbs.map(v=>v.id.slice('sandbox.'.length)).join('|');
const common='[--relay URL] [--format json|table]';

// failure turns any error into one cvm prints: the API's refusal or the sandbox's (its code and
// message, made terminal-inert, and what to do next when cvm knows), else a fixed line.
export function failure(error,id){
 if(error?.local)return error;
 const id2=id??'SANDBOX';
 const next={
  cave_forbidden:' Sandboxes are made and used with an organization\'s code:run key: set CAVE_TOKEN to one (cave_live_...).',
  cave_code_computer_not_running:` Wake it with: cvm sandbox resume ${id2}`,
  cave_code_computer_stopped:' It was put to sleep or deleted while the command ran.',
  cave_code_computer_host_unreachable:` Its host is restarting; cvm tried again for as long as it may. Run the command again in a moment.`,
  cave_code_computer_asleep:` Wake it with: cvm sandbox resume ${id2}`,
  cave_code_computer_snapshot_not_ready:` cvm sandbox snapshots ${id2} says each one's state: only a ready one is restored or forked.`,
  cave_code_computer_limit_snapshots:` Delete one with: cvm sandbox snapshot-delete ${id2} SNAPSHOT --yes`,
 };
 // What cvm says in place of the API's own words, where it knows what to do here.
 const instead={
  cave_code_computer_device_login_forbidden:'cvm login cannot call sandbox routes directly. Run `cvm key quick` to bootstrap a personal code:run key, `cvm signup --email you@co.com --accept-terms` for headless signup, or set CAVE_TOKEN=cave_live_....',
 };
 if(error instanceof SandboxStateError)return new CloudError('cave_sandbox_state',one(error.message),1);
 if(error instanceof SnapshotStateError)return new CloudError('cave_snapshot_state',one(error.message),1);
 if(error instanceof SandboxError||error instanceof SandboxExecError){
  if(error instanceof SandboxError&&['cave_api_key_route_forbidden','cave_method_not_allowed'].includes(error.code))return off();
  const code=/^[a-z0-9_]{1,80}$/.test(error.code)?error.code:'cave_request_failed';
  const said=(one(error.message)||'The request was refused.').slice(0,500);
  const message=instead[code]??(next[code]?said.replace(/([^.!?])$/,'$1.')+next[code]:said);
  const exit=error.code==='cave_timeout'?6:error.status?statusExit(error.status):['cave_rate_limit_exceeded','cave_code_computer_streams_limit','cave_code_computer_clients_limit','cave_code_computer_host_unreachable'].includes(error.code)?7:1;
  return new CloudError(code,message,exit);
 }
 // The SDK's own refusals of what it was given (its CloudError, apart from cvm's): an address, a key.
 if((error instanceof CloudError||error instanceof SDKError)&&['cave_auth_required','cave_endpoint_invalid','cave_timeout_invalid'].includes(error.code))
  return new CloudError(error.code,error.code==='cave_auth_required'?'Set CAVE_TOKEN to an organization\'s code:run key (cave_live_...).':one(error.message),error.code==='cave_auth_required'?3:2);
 return new CloudError('cave_failed','The sandbox request failed.',1);
}
function printFailure(format,error,{stderr=false}={}){
 const line=format==='table'||stderr?`failed   ${error.code}: ${error.message}\n`:inertJSON({schema_version:1,ok:false,status:'failed',error:{code:error.code,message:error.message}})+'\n';
 (stderr?process.stderr:process.stdout).write(line);
 return error.exitCode;
}
// Pads columns two spaces apart.
const table=rows=>{
 const widths=rows.reduce((w,row)=>row.map((cell,i)=>Math.max(w[i]??0,String(cell).length)),[]);
 return rows.map(row=>row.map((cell,i)=>i===row.length-1?String(cell):String(cell).padEnd(widths[i])).join('  ').trimEnd()).join('\n')+'\n';
};
// What a sandbox is doing, in a person's words: its observed state, and what it is asked to be when that differs.
const WORDS={pending:'starting',starting:'starting',running:'running',stopping:'going to sleep',stopped:'asleep',suspended:'asleep',deleted:'deleted',failed:'failed'};
const ASKED={running:'waking',suspended:'going to sleep',stopped:'going to sleep',deleted:'being deleted'};
// A reason's code (observed_reason_code) that passes by itself or needs the caller says its sentence: a sandbox
// whose host is restarting reads waiting, not failed; one its host stopped says to start it again. One on its
// way to running says why it is not there yet (booting, or waiting for room).
function stateOf(s){
 const now=WORDS[s.observed_state]??one(s.observed_state);
 const asked=s.desired_state==='running'?'running':s.desired_state==='deleted'?'deleted':'asleep';
 const wait=Object.hasOwn(sandboxReasons,s.observed_reason_code??'')?sandboxReasons[s.observed_reason_code]:'ends_if_failed';
 if(wait==='continues'&&s.observed_reason)return `${s.observed_state==='failed'?'waiting':now}: ${one(s.observed_reason)}`;
 if(s.observed_state==='failed')return `failed${s.observed_reason?`: ${one(s.observed_reason)}`:''}`;
 if(wait==='ends'&&s.observed_reason)return `${now}: ${one(s.observed_reason)}`;
 if(now==='starting'&&asked==='running'&&s.observed_reason)return `starting: ${one(s.observed_reason)}`;
 return now===asked||now==='starting'&&asked==='running'?now:`${now}, ${ASKED[s.desired_state]??one(s.desired_state)}`;
}
const sizeOf=s=>s.size?one(s.size):'default';
// The public status of sandboxes (GET /api/v1/status/sandboxes) not served here: computers.status.enabled,
// or the computers API, is off.
// Ports at their own URLs switched off (computers.portUrls): their routes answer as unknown ones do.
const portsOff=id=>own('cave_sandbox_ports_off',`This Caveman Cloud does not serve ports at their own URLs (computers.portUrls): reach the port from here with cvm sandbox port-forward ${id} PORT.`,4);
const statusOff=()=>own('cave_sandbox_status_off','This Caveman Cloud does not publish whether sandboxes work (computers.status.enabled): ask its admin.',4);
const ms=v=>typeof v==='number'?`${v}ms`:'-';
// statusTable is the status as a person reads it: the whole, then each step the canary takes.
function statusTable(s){
 const head=`sandboxes ${one(s.state)}, as of ${one(s.checked_at)}${s.last_round_at?`; the canary's last round ended ${one(s.last_round_at)}`:'; no round of the canary\'s read'}\n\n`;
 const rows=[['STEP','STATE','LAST PASSED','ATTEMPTS','FAILED','P50','P95'],...(s.probes??[]).map(p=>[one(p.name),one(p.state),p.last_success_at?one(p.last_success_at):'-',String(p.attempts),String(p.failures),ms(p.p50_ms),ms(p.p95_ms)])];
 const c=s.create_to_command??{};
 return head+table(rows)+`\nnew sandbox to its first command: ${one(c.state??'unknown')}, p95 ${ms(c.p95_ms)} (objective ${ms(c.threshold_ms)}); counted over the last ${Math.round((s.window_seconds??3600)/60)} minutes\n`;
}
const rowsOf=s=>[['sandbox',one(s.id)],['name',one(s.name)||'-'],['state',stateOf(s)],['size',sizeOf(s)],
 ...(s.package?[['package',one(s.package)]]:[]),
 ...(s.compute_class&&s.compute_class!=='standard'?[['compute class',one(s.compute_class)]]:[]),
 ...(s.region?[['region',one(s.region)]]:[]),
 ...(s.nested_kvm?[['nested kvm','yes']]:[]),
 ...(s.auto_snapshot_interval_seconds>0?[['auto snapshot',`every ${duration(s.auto_snapshot_interval_seconds)} (keep ${s.auto_snapshot_keep??5})`]]:[]),
 ...(s.end_user_id?[['end user',one(s.end_user_id)]]:[]),
 ...(s.wake_on_http?[['wake on http','yes']]:[]),
 ...(s.sleep_after_seconds!==undefined?[['sleeps after',s.sleep_after_seconds===0?'never':duration(s.sleep_after_seconds)+' unused']]:[]),
 ...(s.idle?.pause_after_seconds>0?[['pauses after',duration(s.idle.pause_after_seconds)+' idle']]:[]),
 ...(s.network!==undefined?[['network',one(s.network)]]:[]),
 ...(s.expires_at!==undefined?[['deleted at',one(s.expires_at)]]:[]),['made',one(s.created_at)]];
const duration=seconds=>seconds%3600===0?`${seconds/3600}h`:seconds%60===0?`${seconds/60}m`:`${seconds}s`;
// A time as cvm takes one: a whole number of seconds, or a number with s, m, h or d; NaN otherwise.
const secondsOf=text=>{const m=/^(\d+)(s|m|h|d)?$/.exec(text);return m?Number(m[1])*({s:1,m:60,h:3600,d:86400}[m[2]??'s']):NaN;};
// --sleep-after: 0 or never, or a time up to 30 days.
function sleepAfter(text){
 if(text===undefined)return undefined;
 if(text==='never'||text==='0')return 0;
 const seconds=secondsOf(text);
 if(!Number.isSafeInteger(seconds)||seconds>2592000)throw usage('--sleep-after is 0 (never), or a time up to 30d: 600, 10m, 2h, 1d.');
 return seconds;
}
// --lifetime: a time from a minute to 30 days.
function lifetime(text){
 if(text===undefined)return undefined;
 const seconds=secondsOf(text);
 if(!Number.isSafeInteger(seconds)||seconds<60||seconds>2592000)throw usage('--lifetime is a time from 1m to 30d: 90s, 10m, 2h, 7d.');
 return seconds;
}
// --ttl: how long a port's token opens it, from a minute to a day.
function portTTL(text){
 if(text===undefined)return undefined;
 const seconds=secondsOf(text);
 if(!Number.isSafeInteger(seconds)||seconds<60||seconds>86400)throw usage('--ttl is a time from 1m to 24h: 90s, 10m, 2h.');
 return seconds;
}
const isValidSandboxName=value=>typeof value==='string'&&value.length>=1&&value.length<=200&&value.trim().length>0&&!/[\x00-\x1f\x7f/\\:]/.test(value);
const sandboxRef=(value,line)=>{
 if(value===undefined)throw usage(`Name the sandbox. Use ${line}.`);
 if(UUID.test(value))return {id:value.toLowerCase()};
 if(!isValidSandboxName(value))throw usage('A sandbox is named by its id, such as 01a1f5db-671c-7622-93b8-9ed320c07da7, or its name (cvm sandbox list shows them).');
 return {name:value};
};
async function resolveSandboxID(sandboxes,ref){
 if(ref.id)return ref.id;
 let page=await sandboxes.list();
 const all=[...page.computers??[]];
 for(const seen=new Set();page.next_cursor&&!seen.has(page.next_cursor);){
  seen.add(page.next_cursor);
  page=await sandboxes.list({cursor:page.next_cursor});
  all.push(...page.computers??[]);
 }
 if(page.computers_api!==true)throw off();
 const matches=all.filter(c=>c?.name===ref.name&&c.observed_state!=='deleted'&&c.desired_state!=='deleted');
 if(matches.length===1)return matches[0].id.toLowerCase();
 if(matches.length>1)throw own('cave_sandbox_ambiguous',`Multiple sandboxes are named ${one(ref.name)} (${matches.map(m=>one(m.id)).join(', ')}). Pass its id from cvm sandbox list.`,2);
 throw own('cave_not_found',`No sandbox named ${one(ref.name)}. Run cvm sandbox list to see your sandboxes.`,1);
}

const snapshotID=(value,line)=>{
 if(value===undefined)throw usage(`Name the snapshot. Use ${line}.`);
 if(!UUID.test(value))throw usage('A snapshot is named by its id, such as 01a1f5db-671c-7622-93b8-9ed320c07da7 (cvm sandbox snapshots SANDBOX shows them).');
 return value.toLowerCase();
};
// What a snapshot is, and its last restore, in a person's words: a failure with its sentence.
const SNAP={taking:'being taken',ready:'ready',failed:'failed',deleting:'being deleted',deleted:'deleted'};
const snapStateOf=s=>`${SNAP[s.state]??one(s.state)}${s.state==='failed'&&s.reason?`: ${one(s.reason)}`:''}`;
const restoreOf=r=>r.state==='failed'?`failed${r.reason?`: ${one(r.reason)}`:''}`:r.state==='restored'?`restored ${one(r.done_at??'')}`.trim():one(r.state);
const snapRowsOf=s=>[['snapshot',one(s.id)],['sandbox',one(s.computer_id)],['name',one(s.name)||'-'],['state',snapStateOf(s)],['size',sizeOf(s)],
 ['asked',one(s.created_at)],['taken',s.ready_at?one(s.ready_at):'-'],...(s.restore&&s.restore.state!=='none'?[['restore',restoreOf(s.restore)]]:[])];
// The snapshot routes are not served while the computers API is off: every one answers 404 then, as a path that is
// not there. A 404 is read again as the sandbox: one cvm cannot read as a sandbox says sandboxes are off.
async function snapshotsOff(sandboxes,id,error){
 if(!(error instanceof SandboxError)||error.status!==404)return error;
 try{if((await sandboxes.get(id)).bare===undefined)return off();}catch(read){if(read instanceof SandboxError&&['cave_api_key_route_forbidden','cave_method_not_allowed'].includes(read.code))return off();}
 return error;
}
// What a create and a fork take: --name, --size, --sleep-after.
function makeInput(values){
 if(values.size!==undefined&&!SIZE.test(values.size))throw usage('--size is <cores>cpu-<gigabytes>gb, such as 2cpu-4gb.');
 if(values.name!==undefined&&(values.name.length>200||/[\x00-\x1f\x7f]/.test(values.name)))throw usage('--name is at most 200 characters, with no control characters.');
 const after=sleepAfter(values['sleep-after']);
 return {...(values.name!==undefined?{name:values.name}:{}),...(values.size!==undefined?{size:values.size}:{}),...(after!==undefined?{sleep_after_seconds:after}:{})};
}

// A path in a sandbox is absolute, as the files API takes it.
const sandboxPath=path=>{
 if(typeof path!=='string'||!path.startsWith('/'))throw usage('A path in a sandbox is absolute, such as /home/user/notes.txt.');
 if(path.length>4096||path.includes('\0'))throw usage('A path in a sandbox is at most 4096 bytes, with no NUL.');
 return path;
};
// SANDBOX:/PATH, the sandbox's side of a cp (UUID or unique sandbox name); anything else is a file here.
const remoteOf=text=>{
 const uuidMatch=/^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}):(.*)$/is.exec(text);
 if(uuidMatch)return {ref:{id:uuidMatch[1].toLowerCase()},path:sandboxPath(uuidMatch[2])};
 // Require at least 2 chars before ':/' so Windows drive paths (C:\...) and local paths are never mistaken for sandbox names.
 const idx=text.indexOf(':/');
 if(idx>=2&&idx<=200){
  const name=text.slice(0,idx);
  if(isValidSandboxName(name))return {ref:{name},path:sandboxPath(text.slice(idx+1))};
 }
 return undefined;
};
// A file's type and permission bits as ls -l writes them: drwxr-xr-x.
const modeOf=f=>({dir:'d',symlink:'l',file:'-'}[f.type]??'?')+[6,3,0].map(shift=>{const bits=(f.mode>>shift)&7;return (bits&4?'r':'-')+(bits&2?'w':'-')+(bits&1?'x':'-');}).join('');
// A file here that cvm could not read or write: its system's code, in a line of cvm's.
const localFailure=(error,path)=>error?.code==='ENOENT'?own('cave_local_file_not_found',`There is no ${one(path)} here.`,1)
 :error?.code==='EISDIR'?usage(`${one(path)} is a folder: cp copies one file.`)
 :own('cave_local_file_refused',`cvm could not use ${one(path)} here: ${one(error?.code??'')||'it was refused'}.`,1);

// client is the SDK's Sandboxes for cvm's sign-in. The relay is CAVE_RELAY_URL or --relay, else the
// Cloud address itself (where a Caveman Cloud serves /relay beside /api/v1).
async function client(context,relay){
 const {baseURL,token}=await context();
 if(!token)throw new CloudError('cave_auth_required','Set CAVE_TOKEN to an organization\'s code:run key.',3);
 const relayURL=relay??process.env.CAVE_RELAY_URL;
 return new Sandboxes({controlURL:baseURL,apiKey:token,...(relayURL?{relayURL}:{})});
}

function help(format){
 if(format==='table'){
  process.stdout.write('cvm sandbox: sandboxes, computers in Caveman Cloud you run commands in from here.\nSign in with an organization\'s code:run key: CAVE_TOKEN=cave_live_...\n\n'+table(verbs.map(v=>[v.usage,v.summary]))+`\nEvery verb takes ${common}. A sandbox is named by its id or unique name.\n`);
 }else process.stdout.write(inertJSON({usage:`cvm sandbox ${verbNames}`,summary:'Sandboxes: computers in Caveman Cloud you run commands in from here, with an organization\'s code:run key (CAVE_TOKEN).',commands:verbs})+'\n');
 return 0;
}

// The snapshot verbs: each one's calls, and its wait unless --no-wait. A wait that fails names what was asked: a
// snapshot asked for, a sandbox made from one, exists all the same.
const snapshotVerbs={
 async snapshot(sandboxes,id,_,input,values){
  const taken=await sandboxes.snapshot(id,input);
  if(values['no-wait'])return taken;
  try{return await sandboxes.waitForSnapshot(id,taken.id);}
  catch(error){const f=failure(error,id);throw own(f.code,`Asked for snapshot ${one(taken.id)}, but it is not ready: ${f.message}`,f.exitCode);}
 },
 snapshots:(sandboxes,id)=>sandboxes.listSnapshots(id),
 async restore(sandboxes,id,snap,_,values){
  const asked=await sandboxes.restore(id,snap);
  return values['no-wait']?asked:sandboxes.waitForRestore(id,snap);
 },
 async fork(sandboxes,id,snap,input,values){
  const made=await sandboxes.fork(id,snap,input);
  if(values['no-wait'])return made;
  try{return {...made,...await sandboxes.waitFor(made.id,'running')};}
  catch(error){const f=failure(error,made.id);throw own(f.code,`Made ${one(made.id)} from snapshot ${snap}, but it is not running: ${f.message}`,f.exitCode);}
 },
 'snapshot-delete':(sandboxes,id,snap)=>sandboxes.deleteSnapshot(id,snap),
};

// Zero-port local repo inspection for `cvm sandbox init` and `cvm sandbox up`.
const KNOWN_BROKERS={
 OPENAI_API_KEY:{hosts:['api.openai.com'],header:'Authorization'},
 ANTHROPIC_API_KEY:{hosts:['api.anthropic.com'],header:'x-api-key'},
 GEMINI_API_KEY:{hosts:['generativelanguage.googleapis.com'],header:'x-goog-api-key'},
 STRIPE_SECRET_KEY:{hosts:['api.stripe.com'],header:'Authorization'},
 GITHUB_TOKEN:{hosts:['api.github.com','github.com'],header:'Authorization'},
 GH_TOKEN:{hosts:['api.github.com','github.com'],header:'Authorization'},
 SLACK_BOT_TOKEN:{hosts:['slack.com'],header:'Authorization'},
 SUPABASE_SERVICE_ROLE_KEY:{hosts:['*.supabase.co'],header:'apikey'},
 RESEND_API_KEY:{hosts:['api.resend.com'],header:'Authorization'},
 ELEVENLABS_API_KEY:{hosts:['api.elevenlabs.io'],header:'xi-api-key'},
 LINEAR_API_KEY:{hosts:['api.linear.app'],header:'Authorization'},
 CLOUDFLARE_API_TOKEN:{hosts:['api.cloudflare.com'],header:'Authorization'},
};
const SECRET_RE=/(?:^|_)(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|AUTH|PRIVATE|WEBHOOK|DSN|DATABASE_URL)(?:$|_)/i;
function detectLocalProject(dir,{envFiles=['.env','.env.local','.env.development'],target='auto'}={}){
 const root=resolve(dir||'.');
 const name=basename(root).toLowerCase().replace(/[^a-z0-9-]+/g,'-').replace(/^-|-$/g,'')||'sandbox';
 const entries=existsSync(root)?readdirSync(root):[];
 const set=new Set(entries);
 const detectedFiles=[];
 const resolvedEnvPaths=[];
 const mergedEnv={};
 for(const rel of envFiles){
  const full=resolve(root,rel);
  resolvedEnvPaths.push(full);
  if(!existsSync(full))continue;
  detectedFiles.push(rel);
  for(const raw of readFileSync(full,'utf8').split(/\r?\n/)){
   const t=raw.trim();if(!t||t.startsWith('#'))continue;
   const s=t.startsWith('export ')?t.slice(7).trim():t;
   const eq=s.indexOf('=');if(eq<=0)continue;
   const k=s.slice(0,eq).trim();if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k))continue;
   let v=s.slice(eq+1).trim();
   if((v.startsWith('"')&&v.endsWith('"'))||(v.startsWith("'")&&v.endsWith("'")))v=v.slice(1,-1);
   mergedEnv[k]=v;
  }
 }
 const brokered=[],allowDomains=new Set(),unmappedSecrets=[],plainKeys=[];
 for(const [k,v] of Object.entries(mergedEnv)){
  if(!v)continue;
  if(KNOWN_BROKERS[k]){brokered.push({name:k,value:v,allowed_hosts:KNOWN_BROKERS[k].hosts,header_name:KNOWN_BROKERS[k].header,inject_location:'header'});for(const h of KNOWN_BROKERS[k].hosts)allowDomains.add(h);}
  else if(/^(?:NEXT_PUBLIC_|VITE_|PUBLIC_)/.test(k))plainKeys.push(k);
  else if(SECRET_RE.test(k)||v.startsWith('sk-')||v.startsWith('ghp_'))unmappedSecrets.push(k);
  else plainKeys.push(k);
 }
 const hasXcode=entries.some(e=>e.endsWith('.xcodeproj')||e.endsWith('.xcworkspace'));
 const isMac=hasXcode||set.has('Podfile')||(set.has('Package.swift')&&!set.has('Dockerfile'));
 const executionTarget=target!=='auto'?target:(isMac?'mac':'cloud');
 const stack=isMac?'macos-apple':set.has('Dockerfile')?'dockerfile':set.has('flake.nix')?'nix-flake':set.has('package.json')?(set.has('bun.lock')||set.has('bun.lockb')?'bun':'node'):set.has('pyproject.toml')||set.has('requirements.txt')?'python':set.has('go.mod')?'go':set.has('Cargo.toml')?'rust':'generic-linux';
 const baseImage=stack==='node'?'node:22-bookworm-slim':stack==='bun'?'oven/bun:1-debian':stack==='python'?'python:3.12-slim':stack==='go'?'golang:1.24-bookworm':stack==='rust'?'rust:1.85-slim':stack==='nix-flake'?'nixos/nix:latest':'ubuntu:24.04';
 return {name,root,stack,executionTarget,baseImage,detectedFiles,resolvedEnvPaths,brokered,allowDomains:[...allowDomains].sort(),unmappedSecrets:unmappedSecrets.sort(),plainKeys:plainKeys.sort()};
}

const SYNC_SKIP_DIRS=new Set(['.git','node_modules','__pycache__','.venv','venv','target','dist','build','.next','.nuxt','.caveman','.turbo','.cache','.aws','.ssh','.gnupg']);
const SYNC_SECRET_FILES=new Set(['.npmrc','.pypirc','.netrc','.dev.vars','credentials.json']);
const SYNC_SECRET_EXT_RE=/\.(?:pem|key|p12|pfx|jks|kdbx|env)$/i;
const SYNC_SSH_KEY_RE=/^id_(?:rsa|ed25519|ecdsa|dsa)(?:\..+)?$/i;

function isSecretFileName(name){
 return name.startsWith('.env')||name.startsWith('.dev.vars.')||SYNC_SECRET_FILES.has(name)||SYNC_SECRET_EXT_RE.test(name)||SYNC_SSH_KEY_RE.test(name);
}

function globToRegExp(glob){
 let re='';
 for(let i=0;i<glob.length;i++){
  const ch=glob[i];
  if(ch==='\\'&&i+1<glob.length){
   const next=glob[++i];
   re+='\\.^$+()[]{}|'.includes(next)?'\\'+next:next;
  }else if(ch==='*'){
   if(glob[i+1]==='*'){
    if(glob[i+2]==='/'){re+='(?:.*/)?';i+=2;}
    else{re+='.*';i++;}
   }else re+='[^/]*';
  }else if(ch==='?')re+='[^/]';
  else if(ch==='['){
   let j=i+1;
   let neg=false;
   if(j<glob.length&&(glob[j]==='!'||glob[j]==='^')){neg=true;j++;}
   let body='';
   if(j<glob.length&&glob[j]===']'){body+='\\]';j++;}
   let closed=false;
   for(;j<glob.length;j++){
    const c=glob[j];
    if(c===']'){closed=true;break;}
    if(c==='\\'&&j+1<glob.length){
     const esc=glob[++j];
     body+=esc==='\\'||esc===']'||esc==='-'||esc==='^'?'\\'+esc:esc;
    }else if(c==='\\'||c==='[')body+='\\'+c;
    else body+=c;
   }
   if(closed&&body.length>0){
    // Guard with (?!/): Git fnmatch character classes (positive or negated) never match '/'.
    re+=`(?!/)[${neg?'^':''}${body}]`;
    i=j;
   }else re+='\\[';
  }else if('\\.^$+()[]{}|'.includes(ch))re+='\\'+ch;
  else re+=ch;
 }
 return new RegExp(`^${re}$`);
}

function parseGitignore(content,baseRel){
 const rules=[];
 for(const rawLine of content.split(/\r?\n/)){
  let line=rawLine.replace(/\r$/,'').trimEnd();
  if(!line||line.startsWith('#'))continue;
  let negated=false;
  if(line.startsWith('!')){negated=true;line=line.slice(1);}
  else if(line.startsWith('\\#')||line.startsWith('\\!'))line=line.slice(1);
  const dirOnly=line.endsWith('/');
  if(dirOnly)line=line.replace(/\/+$/,'');
  if(!line)continue;
  const anchored=line.startsWith('/')||line.includes('/');
  if(line.startsWith('/'))line=line.slice(1);
  const matcher=globToRegExp(line);
  rules.push({negated,dirOnly,anchored,baseRel,matcher});
 }
 return rules;
}

function isGitignored(rel,name,isDir,rules){
 let ignored=false;
 for(const rule of rules){
  if(rule.dirOnly&&!isDir)continue;
  let scoped=rel;
  if(rule.baseRel){
   if(!rel.startsWith(rule.baseRel+'/'))continue;
   scoped=rel.slice(rule.baseRel.length+1);
  }
  const matched=rule.anchored?rule.matcher.test(scoped):rule.matcher.test(name)||rule.matcher.test(scoped);
  if(matched)ignored=!rule.negated;
 }
 return ignored;
}

export function collectWorkspaceFiles(root,optsOrMaxFiles=500,maxBytesArg=2*1024*1024){
 const opts=typeof optsOrMaxFiles==='object'&&optsOrMaxFiles!==null?optsOrMaxFiles:{maxFiles:optsOrMaxFiles,maxBytes:maxBytesArg};
 const maxFiles=opts.maxFiles??500;
 const maxBytes=opts.maxBytes??2*1024*1024;
 const absRoot=resolve(root);
 const excludedAbs=new Set((opts.excludePaths??[]).map(p=>resolve(absRoot,p)));
 const files=[];
 const walk=(dir,prefix,inheritedRules)=>{
  if(files.length>=maxFiles)return;
  let rules=inheritedRules;
  const gitignorePath=join(dir,'.gitignore');
  if(existsSync(gitignorePath)){
   try{rules=[...inheritedRules,...parseGitignore(readFileSync(gitignorePath,'utf8'),prefix)];}catch{}
  }
  for(const entry of readdirSync(dir,{withFileTypes:true})){
   if(files.length>=maxFiles)break;
   const name=entry.name;
   const full=resolve(dir,name);
   if(excludedAbs.has(full))continue;
   const rel=prefix?`${prefix}/${name}`:name;
   if(entry.isDirectory()){
    if(SYNC_SKIP_DIRS.has(name)||isGitignored(rel,name,true,rules))continue;
    walk(full,rel,rules);
   }else if(entry.isFile()){
    // In a worktree or a submodule .git is a file that points into this computer.
    if(name==='.git'||isSecretFileName(name)||isGitignored(rel,name,false,rules))continue;
    const raw=readFileSync(full);
    if(raw.byteLength<=maxBytes)files.push({rel,data:raw});
   }
  }
 };
 // What git ignores for any reason: a parent's .gitignore, the checkout's own
 // exclude file (a worktree's too) and the person's core.excludesFile. No git or
 // no checkout: the lists below, where git keeps them by default. A checkout's
 // config may name a program to watch files, which is not run.
 try{
  for(const path of execFileSync('git',['-C',absRoot,'-c','core.fsmonitor=false','ls-files','--others','--ignored','--exclude-standard','--directory','-z'],{encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:20000,maxBuffer:64<<20}).split('\0'))if(path)excludedAbs.add(resolve(absRoot,path));
 }catch{}
 const personal=[join(process.env.XDG_CONFIG_HOME||join(homedir(),'.config'),'git','ignore'),join(absRoot,'.git','info','exclude')].flatMap(path=>{try{return parseGitignore(readFileSync(path,'utf8'),'');}catch{return [];}});
 if(existsSync(absRoot))walk(absRoot,'',personal);
 return files;
}

async function initOrUp(verb,args,{context}){
 const line=`${usageOf(verb)} ${common}`;
 let format=process.stdout.isTTY?'table':'json';
 try{
  const {values,positionals}=parseArgs({args,strict:true,allowPositionals:true,options:{
   format:{type:'string'},help:{type:'boolean',short:'h'},relay:{type:'string'},
   env:{type:'string',multiple:true},target:{type:'string'},
   ...(verb==='init'?{write:{type:'boolean'}}:{desktop:{type:'boolean'},browser:{type:'boolean'},size:{type:'string'},image:{type:'string'},network:{type:'string'},'no-sync':{type:'boolean'},'no-wait':{type:'boolean'}}),
  }});
  format=formatOf(values);
  if(values.help){process.stdout.write(inertJSON({usage:line,summary:verbs.find(v=>v.id==='sandbox.'+verb).summary},format==='table'?2:undefined)+'\n');return 0;}
  if(positionals.length>1)throw usage(`Use ${line}.`);
  if(values.target!==undefined&&!['auto','cloud','mac'].includes(values.target))throw usage('--target is auto, cloud, or mac.');
  if(values.network!==undefined&&!['none','internet','allowlist'].includes(values.network))throw usage('--network is none, internet, or allowlist.');
  const plan=detectLocalProject(positionals[0]??'.',{...(values.env?.length?{envFiles:values.env}:{}),target:values.target??'auto'});
  // Never emit secret values to stdout or disk!
  const safePlan={name:plan.name,stack:plan.stack,execution_target:plan.executionTarget,base_image:plan.baseImage,detected_files:plan.detectedFiles,brokered_credentials:plan.brokered.map(c=>({name:c.name,allowed_hosts:c.allowed_hosts,header_name:c.header_name})),allow_domains:plan.allowDomains,unmapped_secrets:plan.unmappedSecrets};
  if(verb==='init'){
   let wrotePath=null;
   if(values.write){
    const dir=join(plan.root,'.caveman');
    mkdirSync(dir,{recursive:true});
    wrotePath=join(dir,'sandbox.toml');
    const toml=['# Generated by `cvm sandbox init` — zero secrets stored here.',`name = ${JSON.stringify(plan.name)}`,`stack = ${JSON.stringify(plan.stack)}`,`execution_target = ${JSON.stringify(plan.executionTarget)}`,'',`[image]`,`base_image = ${JSON.stringify(plan.baseImage)}`,...(plan.allowDomains.length?['','[network]','mode = "internet"',`# Set mode = "allowlist" to restrict egress strictly to allow_domains.`,`allow_domains = [${plan.allowDomains.map(d=>JSON.stringify(d)).join(', ')}]`]:[])].join('\n')+'\n';
    writeFileSync(wrotePath,toml,'utf8');
   }
   const out={...safePlan,...(wrotePath?{wrote:wrotePath}:{})};
   if(format==='table'){
    process.stdout.write(table([['project',plan.name],['stack',plan.stack],['target',plan.executionTarget],['base image',plan.baseImage],['brokered secrets',plan.brokered.map(c=>c.name).join(', ')||'none'],['allow domains',plan.allowDomains.join(', ')||'none'],...(wrotePath?[['wrote',wrotePath]]:[])]));
   }else process.stdout.write(inertJSON(out)+'\n');
   return 0;
  }
  const pkg=values.desktop?'desktop':values.browser?'browser':'standard';
  const sandboxes=await client(context,values.relay);
  const strictAllowlist=values.network==='allowlist';
  const createInput={
   name:plan.name,
   package:pkg,
   execution_target:plan.executionTarget,
   // Only pass `image` when explicitly requested via --image: control-api rejects
   // `image` on deployments where optional custom image environments are disabled.
   ...(values.image&&plan.executionTarget!=='mac'?{image:values.image}:{}),
   ...(values.size?{size:values.size}:{}),
   ...(values.network?{network:values.network}:{}),
   ...(strictAllowlist&&plan.allowDomains.length?{network_policy:{allow_domains:plan.allowDomains,audit_logs:true}}:{}),
  };
  let answer=await sandboxes.create(createInput);
  if(!values['no-wait']){
   try{answer={...answer,...await sandboxes.waitFor(answer.id,'running')};}
   catch(error){
    const f=failure(error,answer.id);
    throw own(f.code,`Created sandbox ${one(answer.id)}, but it is not running yet: ${f.message}`,f.exitCode);
   }
  }
  let syncedFiles=0;
  try{
   if(plan.brokered.length>0){
    const {baseURL,token}=await context();
    for(const cred of plan.brokered){
     const res=await fetch(`${baseURL.replace(/\/+$/,'')}/api/v1/code/computers/${encodeURIComponent(answer.id)}/credentials`,{
      method:'POST',
      redirect:'error',
      headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},
      body:JSON.stringify(cred),
      signal:AbortSignal.timeout(30000),
     });
     if(!res.ok){
      let detail='';
      try{
       const rawText=(await res.text()).slice(0,4096);
       const body=rawText?JSON.parse(rawText):{};
       const errCode=typeof body?.error?.code==='string'?one(body.error.code):'';
       const errMsg=typeof body?.error?.message==='string'?one(body.error.message):'';
       detail=[errCode,errMsg].filter(Boolean).join(': ').slice(0,300);
      }catch{}
      throw own('cave_credential_bind_failed',`Binding broker credential ${cred.name} failed (HTTP ${res.status}${detail?`: ${detail}`:''}); destroyed sandbox ${one(answer.id)}.`,statusExit(res.status));
     }
    }
   }
   if(!values['no-wait']&&!values['no-sync']&&plan.executionTarget!=='mac'){
    const localFiles=collectWorkspaceFiles(plan.root,{excludePaths:plan.resolvedEnvPaths});
    // A file's folder must exist before it is written.
    const folders=[...new Set(localFiles.map(f=>posix.dirname(f.rel)).filter(dir=>dir!=='.'))].sort();
    for(const dir of folders)await sandboxes.makeDir(answer.id,`/workspace/${dir}`,{parents:true});
    for(const f of localFiles){
     await sandboxes.writeFile(answer.id,`/workspace/${f.rel}`,f.data,{atomic:true});
     syncedFiles++;
    }
   }
  }catch(err){
   await sandboxes.delete(answer.id).catch(()=>undefined);
   throw err;
  }
  const out={sandbox:answer,plan:safePlan,synced_files:syncedFiles};
  if(format==='table'){
   process.stdout.write(table([...rowsOf(answer),['target',plan.executionTarget],['brokered secrets',plan.brokered.map(c=>c.name).join(', ')||'none'],['synced files',String(syncedFiles)]]));
  }else process.stdout.write(inertJSON(out)+'\n');
  return 0;
 }catch(error){return printFailure(format,failure(error));}
}

export async function sandbox(argv,{context}){
 const [verb,...args]=argv;
 if(verb==='init'||verb==='up')return initOrUp(verb,args,{context});
 if(verb==='exec')return exec(args,{context});
 if(verb==='cp')return cp(args,{context});
 if(verb==='port-forward')return portForward(args,{context});
 let format=process.stdout.isTTY?'table':'json',id;
 try{
  // The format a failure prints in is the one asked for, even when the rest of the line is wrong.
  const loose=parseArgs({args:argv,strict:false,allowPositionals:true,options:{format:{type:'string'}}}).values.format;
  if(['json','table'].includes(loose))format=loose;
  if(verb===undefined||verb==='help'||verb.startsWith('-'))return help(formatOf({format:loose}));
  const known=verbs.find(v=>v.id==='sandbox.'+verb);
  if(!known)throw usage(`Unknown sandbox command ${one(verb)}. Use cvm sandbox ${verbNames}.`);
  const line=`${known.usage} ${common}`;
  let values,positionals;
  try{({values,positionals}=parseArgs({args,strict:true,allowPositionals:true,options:{
   format:{type:'string'},help:{type:'boolean',short:'h'},relay:{type:'string'},
   ...(['create','fork'].includes(verb)?{name:{type:'string'},size:{type:'string'},'sleep-after':{type:'string'}}:{}),
   ...(verb==='create'?{lifetime:{type:'string'},network:{type:'string'},package:{type:'string'},target:{type:'string'},'compute-class':{type:'string'},region:{type:'string'},'nested-kvm':{type:'boolean'},'auto-snapshot':{type:'string'},'auto-snapshot-keep':{type:'string'},'pause-after':{type:'string'},'egress-allow':{type:'string',multiple:true},'egress-deny':{type:'string',multiple:true},'end-user':{type:'string'},'wake-on-http':{type:'boolean'}}:{}),
   ...(verb==='snapshot'?{name:{type:'string'},kind:{type:'string'},codec:{type:'string'}}:{}),
   ...(['create','resume','snapshot','restore','fork'].includes(verb)?{'no-wait':{type:'boolean'}}:{}),
   ...(verb==='sleep'?{wait:{type:'boolean'}}:{}),
   ...(['delete','snapshot-delete'].includes(verb)?{yes:{type:'boolean',short:'y'}}:{}),
   ...(verb==='list'?{mine:{type:'boolean'}}:{}),
   ...(verb==='ls'?{root:{type:'boolean'}}:{}),
   ...(verb==='url'?{public:{type:'boolean'},private:{type:'boolean'},ttl:{type:'string'}}:{}),
  }}));}catch(error){throw usage(`${error.message} Use ${line}.`);}
  format=formatOf(values);
  if(values.help){process.stdout.write(inertJSON({usage:line,summary:known.summary},format==='table'?2:undefined)+'\n');return 0;}
  const snapshotVerb=['snapshot','snapshots','restore','fork','snapshot-delete'].includes(verb);
  const takes=['create','list','status'].includes(verb)?0:['ls','restore','fork','snapshot-delete','url'].includes(verb)?2:1;
  if(positionals.length!==takes)throw usage(`Use ${line}.`);
  const ref=takes?sandboxRef(positionals[0],line):undefined;
  if(ref?.id)id=ref.id;
  if(verb==='ls')sandboxPath(positionals[1]);
  const snap=['restore','fork','snapshot-delete'].includes(verb)?snapshotID(positionals[1],line):undefined;
  let input;
  if(verb==='create'||verb==='fork')input=makeInput(values);
  if(verb==='url'){
   const port=/^\d{1,5}$/.test(positionals[1])?Number(positionals[1]):0;
   if(port<1||port>65535)throw usage('The port is a number from 1 to 65535, such as 3000.');
   if(values.public&&values.private)throw usage('A port is --public or --private, not both.');
   input={port,ttlSeconds:portTTL(values.ttl),...(values.public||values.private?{public:Boolean(values.public)}:{})};
  }
  if(verb==='create'){
   const life=lifetime(values.lifetime);
   if(values.network!==undefined&&!['none','internet','allowlist'].includes(values.network))throw usage('--network is none, internet, or allowlist.');
   if(values.package!==undefined&&!['standard','browser','desktop','agent_box'].includes(values.package))throw usage('--package is standard, browser, desktop, or agent_box.');
   if(values.target!==undefined&&!['auto','cloud','mac'].includes(values.target))throw usage('--target is auto, cloud, or mac.');
   if(values['compute-class']!==undefined&&!['standard','performance','nested'].includes(values['compute-class']))throw usage('--compute-class is standard, performance, or nested.');
   if(values.region!==undefined&&!/^[a-z0-9-]{2,32}$/.test(values.region))throw usage('--region must be 2 to 32 lowercase letters, digits, or hyphens (such as us-east or eu-central).');
   let autoSnap,autoKeep;
   if(values['auto-snapshot']!==undefined){
    autoSnap=values['auto-snapshot']==='0'||values['auto-snapshot']==='off'?0:secondsOf(values['auto-snapshot']);
    if(!Number.isSafeInteger(autoSnap)||(autoSnap!==0&&(autoSnap<60||autoSnap>86400)))throw usage('--auto-snapshot is 0 (off) or 60s to 24h.');
   }
   if(values['auto-snapshot-keep']!==undefined){
    autoKeep=Number(values['auto-snapshot-keep']);
    if(!Number.isSafeInteger(autoKeep)||autoKeep<1||autoKeep>30)throw usage('--auto-snapshot-keep is 1 to 30.');
   }
   let pauseAfter;
   if(values['pause-after']!==undefined){
    pauseAfter=values['pause-after']==='never'||values['pause-after']==='0'?0:secondsOf(values['pause-after']);
    if(!Number.isSafeInteger(pauseAfter)||(pauseAfter!==0&&(pauseAfter<5||pauseAfter>2592000)))throw usage('--pause-after is 0 (never) or 5s to 30d.');
   }
   const allowDomains=values['egress-allow']??[],denyDomains=values['egress-deny']??[];
   const netPolicy=allowDomains.length||denyDomains.length?{...(allowDomains.length?{allow_domains:allowDomains}:{}),...(denyDomains.length?{deny_domains:denyDomains}:{})}:undefined;
   input={...input,
    ...(life!==undefined?{lifetime_seconds:life}:{}),
    ...(values.network!==undefined?{network:values.network}:{}),
    ...(netPolicy?{network_policy:netPolicy}:{}),
    ...(values.package!==undefined?{package:values.package}:{}),
    ...(values.target!==undefined?{execution_target:values.target}:{}),
    ...(values['compute-class']!==undefined?{compute_class:values['compute-class']}:{}),
    ...(values.region!==undefined?{region:values.region}:{}),
    ...(values['nested-kvm']!==undefined?{nested_kvm:Boolean(values['nested-kvm'])}:{}),
    ...(autoSnap!==undefined?{auto_snapshot_interval_seconds:autoSnap}:{}),
    ...(autoKeep!==undefined?{auto_snapshot_keep:autoKeep}:{}),
    ...(pauseAfter!==undefined?{idle:{pause_after_seconds:pauseAfter}}:{}),
    ...(values['end-user']!==undefined?{end_user_id:values['end-user']}:{}),
    ...(values['wake-on-http']!==undefined?{wake_on_http:Boolean(values['wake-on-http'])}:{})};
  }
  if(verb==='snapshot'){
   if(values.name!==undefined&&(values.name.length>200||/[\x00-\x1f\x7f]/.test(values.name)))throw usage('--name is at most 200 characters, with no control characters.');
   if(values.kind!==undefined&&!['disk','memory'].includes(values.kind))throw usage('--kind is disk or memory.');
   if(values.codec!==undefined&&!['zstd','s2','lz4'].includes(values.codec))throw usage('--codec is zstd, s2, or lz4.');
   input={...(values.name!==undefined?{name:values.name}:{}),...(values.kind!==undefined?{kind:values.kind}:{}),...(values.codec!==undefined?{codec:values.codec}:{})};
  }
  // Confirmed before anything is sent, a sign-in refresh included.
  if(verb==='delete'&&!values.yes)throw own('cave_confirmation_required',`Deleting ${ref.id??one(ref.name)} ends any command running in it and deletes its disk, for good. Repeat with --yes to confirm.`,2);
  if(verb==='snapshot-delete'&&!values.yes)throw own('cave_confirmation_required',`Deleting snapshot ${snap} deletes it for good; sandboxes made from it keep their disks. Repeat with --yes to confirm.`,2);
  const sandboxes=await client(context,values.relay);
  if(ref)id=await resolveSandboxID(sandboxes,ref);
  let answer;
  if(snapshotVerb)try{answer=await snapshotVerbs[verb](sandboxes,id,snap,input,values);}catch(error){throw await snapshotsOff(sandboxes,id,error);}
  else if(verb==='create'){
   answer=await sandboxes.create(input);
   // A wait that fails still names the sandbox: it was made, and may need deleting.
   if(!values['no-wait'])try{answer={...answer,...await sandboxes.waitFor(answer.id,'running')};}
   catch(error){const f=failure(error,answer.id);throw own(f.code,`Made ${one(answer.id)}, but it is not running: ${f.message}`,f.exitCode);}
  }else if(verb==='list'){
   // Every page: a list says next_cursor until its last (none at all while the computers API is off).
   const mine=values.mine?{mine:true}:{};
   answer=await sandboxes.list(mine);
   for(const seen=new Set();answer.next_cursor&&!seen.has(answer.next_cursor);){
    seen.add(answer.next_cursor);
    const next=await sandboxes.list({...mine,cursor:answer.next_cursor});
    answer={...next,computers:[...answer.computers??[],...next.computers??[]]};
   }
   if(answer.computers_api!==true)throw off();
  }else if(verb==='status'){
   // Public: the key cvm sends is ignored there. An install that does not serve it answers as an
   // unknown path does (404 cave_not_found).
   try{answer=await sandboxes.status();}
   catch(error){if(error instanceof SandboxError&&error.code==='cave_not_found')throw statusOff();throw error;}
  }else if(verb==='get'){
   answer=await sandboxes.get(id);
   if(answer.bare===undefined)throw off();
  }else if(verb==='url'){
   // The sandbox is read first, so one that is not there, or sandboxes switched off, is said as such; a 404 or a
   // 405 after it is the port routes not served here.
   if((await sandboxes.get(id)).bare===undefined)throw off();
   const {port,ttlSeconds,...visibility}=input;
   let got;
   try{got=await sandboxes.url(id,port,{...(ttlSeconds!==undefined?{ttlSeconds}:{}),...visibility});}
   catch(error){if(error instanceof SandboxError&&['cave_not_found','cave_method_not_allowed'].includes(error.code))throw portsOff(id);throw error;}
   answer={sandbox:id,port,visibility:got.visibility,url:got.url,link:got.link,link_expires_at:got.linkExpiresAt,token:got.token,
    header:Object.keys(got.headers)[0],expires_at:got.expiresAt};
  }
  else if(verb==='ls'){
   const entries=await sandboxes.listFiles(id,positionals[1],values.root?{root:true}:{});
   answer={path:positionals[1],entries:entries.sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)};
  }else if(verb==='sleep'){
   answer=await sandboxes.sleep(id);
   if(values.wait)answer=await sandboxes.waitFor(id,'suspended');
  }else if(verb==='resume'){
   answer=await sandboxes.resume(id);
   if(!values['no-wait'])answer=await sandboxes.waitFor(id,'running');
  }else answer=await sandboxes.delete(id);
  if(format!=='table'){process.stdout.write(inertJSON(answer)+'\n');return 0;}
  if(verb==='status')process.stdout.write(statusTable(answer));
  else if(verb==='snapshots'){
   const list=answer.snapshots??[];
   process.stdout.write(list.length?table([['SNAPSHOT','STATE','NAME','ASKED','TAKEN'],...list.map(s=>[one(s.id),snapStateOf(s),one(s.name)||'-',one(s.created_at),s.ready_at?one(s.ready_at):'-'])])
    :`No snapshots of ${id} yet. Take one with: cvm sandbox snapshot ${id}\n`);
  }else if(verb==='snapshot-delete')process.stdout.write(answer.state==='deleted'?`Deleted snapshot ${one(answer.id)}.\n`:`Deleting snapshot ${one(answer.id)}: its copies are being deleted.\n`);
  else if(verb==='snapshot'||verb==='restore'){
   process.stdout.write(table(snapRowsOf(answer)));
   if(verb==='snapshot'&&answer.state==='ready')process.stdout.write(`\nMake a sandbox from it: cvm sandbox fork ${one(answer.computer_id)} ${one(answer.id)}\n`);
  }
  else if(verb==='url'){
   // stdout is what to open; stderr says for how long, and how a program sends the token instead.
   const at=one(answer.url);
   if(answer.visibility==='public'){
    process.stdout.write(at+'\n');
    process.stderr.write(`Port ${answer.port} of ${one(id)} is public: anyone with ${at} reaches it. Close it with: cvm sandbox url ${one(id)} ${answer.port} --private\n`);
   }else{
    process.stdout.write(one(answer.link)+'\n');
    process.stderr.write(`Open the link before ${one(answer.link_expires_at)}; the browser then keeps port ${answer.port} open until ${one(answer.expires_at)}. `+
     `A program sends the ${one(answer.header)} header with each request to ${at} (cvm sandbox url --format json shows the token).\n`);
   }
  }
  else if(verb==='list'){
   const list=answer.computers??[];
   process.stdout.write(list.length?table([['SANDBOX','NAME','STATE','SIZE','MADE'],...list.map(s=>[one(s.id),one(s.name)||'-',stateOf(s),sizeOf(s),one(s.created_at)])]):'No sandboxes yet. Make one with: cvm sandbox create\n');
  }else if(verb==='ls'){
   process.stdout.write(answer.entries.length?table([['MODE','SIZE','MODIFIED','NAME'],...answer.entries.map(f=>[modeOf(f),String(f.size),one(f.mtime),one(f.name)+(f.link!==undefined?` -> ${one(f.link)}`:'')])]):`${one(answer.path)} is empty.\n`);
  }else if(verb==='delete')process.stdout.write(`Deleted ${one(answer.id)}.\n`);
  else{
   process.stdout.write(table(rowsOf(answer)));
   if(['create','resume','fork'].includes(verb))process.stdout.write(`\nRun a command in it: cvm sandbox exec ${one(answer.id)} -- uname -a\n`);
  }
  return 0;
 }catch(error){return printFailure(format,failure(error,id));}
}

// exec streams the command's output to this terminal and exits with its exit code. Its own failures
// go to stderr (stdout is the command's) with the CLI's exit codes.
async function exec(args,{context}){
 const split=args.indexOf('--');
 const line=`${usageOf('exec')} [--relay URL]`;
 let id,sandboxes,asked=false;
 try{
  let values,positionals;
  try{({values,positionals}=parseArgs({args:split<0?args:args.slice(0,split),strict:true,allowPositionals:true,options:{
   interactive:{type:'boolean',short:'i'},tty:{type:'boolean',short:'t'},relay:{type:'string'},help:{type:'boolean',short:'h'},
   env:{type:'string',short:'e',multiple:true},workdir:{type:'string',short:'w'},user:{type:'string',short:'u'},
  }}));}catch(error){throw usage(`${error.message} Use ${line}.`);}
  if(values.help){process.stdout.write(inertJSON({usage:line,summary:verbs.find(v=>v.id==='sandbox.exec').summary},process.stdout.isTTY?2:undefined)+'\n');return 0;}
  const command=split<0?positionals.slice(1):args.slice(split+1);
  if(positionals.length!==1||!command.length)throw usage(`Name the sandbox, then the command after --. Use ${line}.`);
  const ref=sandboxRef(positionals[0],line);
  if(ref.id)id=ref.id;
  if(values.tty&&!process.stdin.isTTY)throw usage('-t gives the command a terminal, and this input is not one. Leave out -t, or run cvm from a terminal.');
  // -e KEY=VALUE, as many as asked (a later one of a key wins); -w an absolute folder.
  const env={};
  for(const pair of values.env??[]){
   const at=pair.indexOf('=');
   if(at<1)throw usage(`-e is KEY=VALUE, not ${one(pair)}.`);
   env[pair.slice(0,at)]=pair.slice(at+1);
  }
  if(values.workdir!==undefined&&!values.workdir.startsWith('/'))throw usage('-w is an absolute folder in the sandbox, such as /tmp.');
  const options={...(Object.keys(env).length?{env}:{}),...(values.workdir!==undefined?{cwd:values.workdir}:{}),...(values.user?{user:values.user}:{})};
  asked=Object.keys(options).length>0;
  sandboxes=await client(context,values.relay);
  id=await resolveSandboxID(sandboxes,ref);
  const controller=new AbortController(),control=new SandboxCommand();
  // Ctrl-C sends the command INT, and a second ends the stream (the sandbox then ends the command);
  // so does the first, where the sandbox cannot send a signal. With -t -i it is the command's: the
  // terminal's raw input carries it there.
  const end=()=>controller.abort(own('cave_interrupted','Interrupted: the command was ended.',130));
  let interrupted=false;
  const interrupt=()=>{if(interrupted)return end();interrupted=true;control.sendSignal('INT');};
  process.on('SIGINT',interrupt);
  const raw=values.tty&&values.interactive&&process.stdin.isTTY;
  if(raw)process.stdin.setRawMode(true);
  // -t: the terminal is this one's size, and follows it.
  const sized=values.tty&&process.stdout.isTTY&&process.stdout.columns>0&&process.stdout.rows>0;
  const resize=()=>{if(process.stdout.columns>0&&process.stdout.rows>0)control.resize(process.stdout.columns,process.stdout.rows);};
  if(sized)process.on('SIGWINCH',resize);
  const writer=stream=>async chunk=>{if(!stream.write(chunk))await once(stream,'drain');};
  try{
   const code=await sandboxes.exec(id,command,{tty:Boolean(values.tty),signal:controller.signal,stdout:writer(process.stdout),stderr:writer(process.stderr),
    ...(values.interactive?{stdin:process.stdin}:{}),...options,...(sized?{cols:process.stdout.columns,rows:process.stdout.rows}:{}),control,
    // A signal the sandbox cannot send: the stream ends instead, as it did before signals.
    onRefused:refusal=>{if(refusal.of==='signal'&&interrupted)end();}});
   return code;
  }finally{
   if(raw)process.stdin.setRawMode(false);
   process.removeListener('SIGINT',interrupt);
   if(sized)process.removeListener('SIGWINCH',resize);
   if(values.interactive)process.stdin.destroy();
  }
 }catch(error){
  let failed=error?.code==='cave_interrupted'?error:failure(error,id);
  // cave_code_computer_not_running is a sandbox asleep, or one still starting (asked to run, not up yet): say which.
  if(error instanceof SandboxExecError&&error.code==='cave_code_computer_not_running'&&sandboxes){
   const s=await sandboxes.get(id).catch(()=>undefined);
   if(s?.desired_state==='running')failed=new CloudError('cave_code_computer_not_running',`The sandbox is still starting: run the command again once cvm sandbox get ${id} says running.`,failed.exitCode);
  }
  // A sandbox that takes no options: say which of cvm's flags asked for one.
  if(asked&&error instanceof SandboxExecError&&error.code==='cave_code_computer_unsupported')
   failed=new CloudError(failed.code,`${failed.message.replace(/([^.!?])$/,'$1.')} This sandbox runs commands without options: leave out -e, -w and -u.`,failed.exitCode);
  return printFailure('table',failed,{stderr:true});
 }
}

// cp copies one file into a sandbox or out of it, a piece at a time. Out of one, it is written beside its target and
// renamed over it once whole, so a failed copy leaves no half file; - writes it to stdout, which then carries only
// the file (cvm's own failures go to stderr). Into one, a file here keeps its permission bits.
async function cp(args,{context}){
 const line=`${usageOf('cp')} ${common}`;
 let format=process.stdout.isTTY?'table':'json',id,toStdout=false;
 const controller=new AbortController();
 const interrupt=()=>controller.abort(own('cave_interrupted','Interrupted: the copy was ended.',130));
 process.once('SIGINT',interrupt);
 try{
  let values,positionals;
  try{({values,positionals}=parseArgs({args,strict:true,allowPositionals:true,options:{
   root:{type:'boolean'},format:{type:'string'},relay:{type:'string'},help:{type:'boolean',short:'h'},
  }}));}catch(error){throw usage(`${error.message} Use ${line}.`);}
  format=formatOf(values);
  if(values.help){process.stdout.write(inertJSON({usage:line,summary:verbs.find(v=>v.id==='sandbox.cp').summary},format==='table'?2:undefined)+'\n');return 0;}
  if(positionals.length!==2)throw usage(`Name the file and where it goes. Use ${line}.`);
  const [from,to]=positionals,[there,here]=[remoteOf(from),remoteOf(to)];
  if(Boolean(there)===Boolean(here))throw usage(`One side is the sandbox's, SANDBOX:/PATH, and the other a file here or -. Use ${line}.`);
  const root=values.root?{root:true}:{};
  if(here){
   // Into the sandbox: a target ending in / is a folder, the file keeps its name.
   if(here.ref.id)id=here.ref.id;
   if(here.path.endsWith('/')&&from==='-')throw usage('Name the file to write in the sandbox: SANDBOX:/PATH/NAME.');
   const path=here.path.endsWith('/')?here.path+basename(from):here.path;
   let data=process.stdin,mode;
   if(from!=='-'){
    const info=await stat(from).catch(error=>{throw localFailure(error,from);});
    if(info.isDirectory())throw localFailure({code:'EISDIR'},from);
    // The file keeps its permission bits. A Windows file has none: Node reports 0o666 for every
    // writable one (0o444 read-only), which would land world-writable in the sandbox. There the
    // sandbox's own 0o644 applies, as drive put sends no executable bit from Windows.
    if(process.platform!=='win32')mode=info.mode&0o777;
    data=createReadStream(from);
    // A read refused here ends the copy with its own line, not the stream's.
    await once(data,'open').catch(error=>{throw localFailure(error,from);});
   }
   const sandboxes=await client(context,values.relay);
   id=await resolveSandboxID(sandboxes,here.ref);
   const file=await sandboxes.writeFile(id,path,data,{...root,...(mode?{mode}:{}),signal:controller.signal});
   process.stdout.write(format==='table'?`Copied ${file.size} bytes to ${id}:${one(path)}.\n`:inertJSON({sandbox:id,path,file})+'\n');
   return 0;
  }
  // Out of the sandbox: a target that is a folder here keeps the file's name.
  if(there.ref.id)id=there.ref.id;
  toStdout=to==='-';
  const sandboxes=await client(context,values.relay);
  id=await resolveSandboxID(sandboxes,there.ref);
  if(toStdout){
   await sandboxes.streamFile(id,there.path,async chunk=>{if(!process.stdout.write(chunk))await once(process.stdout,'drain');},{...root,signal:controller.signal});
   return 0;
  }
  const folder=to.endsWith('/')||(await stat(to).catch(()=>undefined))?.isDirectory();
  const target=folder?join(to,basename(there.path)):to;
  const part=join(dirname(target),`.${basename(target)}.cvm-${process.pid}-${Date.now()}`);
  const handle=await open(part,'wx',0o666).catch(error=>{throw localFailure(error,dirname(target));});
  let file;
  try{
   file=await sandboxes.streamFile(id,there.path,async chunk=>{for(let at=0;at<chunk.length;)at+=(await handle.write(chunk,at)).bytesWritten;},{...root,signal:controller.signal});
   // An executable there is one here: x wherever this file may be read (this terminal's umask kept).
   if(file.mode&0o111){const made=(await handle.stat()).mode&0o777;await handle.chmod(made|((made&0o444)>>2));}
   await handle.close();
   await rename(part,target).catch(error=>{throw localFailure(error,target);});
  }catch(error){
   await handle.close().catch(()=>undefined);
   await rm(part,{force:true});
   throw error;
  }
  process.stdout.write(format==='table'?`Copied ${file.size} bytes from ${id}:${one(there.path)} to ${one(target)}.\n`:inertJSON({sandbox:id,path:there.path,file,to:target})+'\n');
  return 0;
 }catch(error){
  const failed=error?.code==='cave_interrupted'?error:failure(error,id);
  return printFailure(toStdout?'table':format,failed,{stderr:toStdout});
 }finally{process.removeListener('SIGINT',interrupt);}
}

// port-forward listens on 127.0.0.1 here (never another address) and carries each connection to the port on the
// sandbox's own loopback, a connection through the relay each; one end's half close reaches the other. A connection
// the sandbox refuses (nothing listens there) is closed with its line on stderr, and the rest go on until Ctrl-C.
async function portForward(args,{context}){
 const line=`${usageOf('port-forward')} ${common}`;
 let format=process.stdout.isTTY?'table':'json',id;
 try{
  let values,positionals;
  try{({values,positionals}=parseArgs({args,strict:true,allowPositionals:true,options:{
   format:{type:'string'},relay:{type:'string'},help:{type:'boolean',short:'h'},
  }}));}catch(error){throw usage(`${error.message} Use ${line}.`);}
  format=formatOf(values);
  if(values.help){process.stdout.write(inertJSON({usage:line,summary:verbs.find(v=>v.id==='sandbox.port-forward').summary},format==='table'?2:undefined)+'\n');return 0;}
  if(positionals.length!==2)throw usage(`Name the sandbox and its port. Use ${line}.`);
  const ref=sandboxRef(positionals[0],line);
  if(ref.id)id=ref.id;
  const m=/^(?:(\d{1,5}):)?(\d{1,5})$/.exec(positionals[1]);
  const port=m?Number(m[2]):0,local=m?.[1]!==undefined?Number(m[1]):port;
  if(!m||port<1||port>65535||local>65535)throw usage('The port is a number from 1 to 65535, after LOCAL: for another number here (0 for any free one), such as 8080 or 0:8080.');
  const sandboxes=await client(context,values.relay);
  id=await resolveSandboxID(sandboxes,ref);
  // The sandbox is read first, so one that is not there, or sandboxes switched off, is said before anything listens.
  if((await sandboxes.get(id)).bare===undefined)throw off();
  // Each connection here, and its connection there once dialed.
  const live=new Map();
  const server=createServer({allowHalfOpen:true},socket=>{
   live.set(socket,undefined);
   // back: the sandbox's side has half-closed; sent: this side's has. Gone before the way back is done, the
   // connection there is dropped; after, it ends as the sandbox ends it (gone before sending all, it is closed).
   const dropped=new AbortController();
   let back=false,sent=false;
   socket.once('close',()=>{const there=live.get(socket);live.delete(socket);if(!back)dropped.abort();else if(!sent)there?.close();});
   socket.on('error',()=>undefined);
   socket.pause();
   void (async()=>{
    try{
     const connection=await sandboxes.dialPort(id,port,{signal:dropped.signal});
     if(live.has(socket))live.set(socket,connection);
     // Here to there, a chunk at a time; this side's end is a half close. (Not for await: its end would destroy the
     // socket, and with it the way back.)
     socket.on('data',chunk=>{socket.pause();connection.write(chunk).then(()=>socket.resume(),()=>socket.destroy());});
     socket.once('end',()=>{sent=true;connection.closeWrite();});
     socket.resume();
     // There to here, until the sandbox's side half-closes.
     for await(const chunk of connection)if(!socket.write(chunk))await Promise.race([once(socket,'drain'),once(socket,'close')]);
     back=true;
     socket.end();
     await connection.closed;
    }catch(error){
     if(!dropped.signal.aborted)printFailure('table',failure(error,id),{stderr:true});
     socket.destroy();
    }
   })();
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(local,'127.0.0.1',resolve);}).catch(error=>{
   throw error?.code==='EADDRINUSE'?own('cave_local_port_in_use',`Port ${local} here is in use: name another, or 0:${port} for any free one.`,1):localFailure(error,`port ${local}`);
  });
  const at=`127.0.0.1:${server.address().port}`;
  process.stdout.write(format==='table'?`Forwarding ${at} to port ${port} of ${id}. Ctrl-C ends it.\n`:inertJSON({sandbox:id,port,local:at})+'\n');
  let stop;
  await new Promise(resolve=>{stop=resolve;process.once('SIGINT',stop);process.once('SIGTERM',stop);});
  process.removeListener('SIGINT',stop);
  process.removeListener('SIGTERM',stop);
  server.close();
  for(const [socket,there] of live){there?.close();socket.destroy();}
  return 0;
 }catch(error){return printFailure(format,failure(error,id));}
}
