// `cvm api`, `cvm open` and `cvm upgrade`: any route of the API as the
// signed-in person, the console in the browser, and cvm itself brought up to
// date.
import {execFileSync,spawnSync} from 'node:child_process';
import {existsSync,readFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {CloudError,inertJSON} from '../dist/cloud-client.mjs';
import {readBoundedResponseText,validateBaseURL} from './platform2027.mjs';
import {resolveWinExec,version} from './agents.mjs';

const usage=message=>new CloudError('cave_usage',message,2);
const statusExit=status=>status===401||status===403?3:status===409?4:status===429?7:status===400||status===422?2:1;
const clean=text=>String(text??'').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g,'');

// ---- cvm api ------------------------------------------------------------------
export const API_USAGE='cvm api PATH [-X METHOD] [-f KEY=TEXT]... [-F KEY=JSON]... [--input FILE] [--timeout SECONDS]';
const METHODS=['GET','POST','PUT','PATCH','DELETE'];
// The path of a request: under /api/v1 on the signed-in address and nowhere
// else, so a pasted URL never receives the credential. {project} is the
// selected project.
export function apiPath(raw,projectId){
 let path=String(raw);
 if(!path.startsWith('/')||path.startsWith('//')||/[\s\\\x00-\x1f\x7f]/.test(path))throw usage(`PATH is a path such as /org/members, not a URL. Use ${API_USAGE}.`);
 if(path.includes('{project}')){
  if(!projectId)throw new CloudError('cave_project_required','No project is selected. Run cvm context set PROJECT_ID, or put its id in the path.',2);
  path=path.replaceAll('{project}',encodeURIComponent(projectId));
 }
 if(!/^\/api\/v1(\/|\?|$)/.test(path))path='/api/v1'+path;
 const url=new URL(path,'http://cvm.invalid');
 if(url.host!=='cvm.invalid'||!/^\/api\/v1\/./.test(url.pathname))throw usage(`PATH stays under /api/v1. Use ${API_USAGE}.`);
 return url.pathname+url.search;
}
function field(raw,flag,json){
 const at=raw.indexOf('=');
 if(at<1)throw usage(`${flag} is KEY=${json?'JSON':'TEXT'}, not ${clean(raw).slice(0,80)}.`);
 const key=raw.slice(0,at),value=raw.slice(at+1);
 if(!json)return [key,value];
 try{return [key,JSON.parse(value)];}catch{throw usage(`${flag} ${clean(key).slice(0,80)} is not JSON. Use -f for text.`);}
}
async function stdin(){const chunks=[];for await(const chunk of process.stdin)chunks.push(chunk);return Buffer.concat(chunks).toString('utf8');}

export async function api(argv,{context}){
 const text={type:'string'},many={type:'string',multiple:true};
 let values,positionals;
 try{({values,positionals}=parseArgs({args:argv,strict:true,allowPositionals:true,options:{method:{...text,short:'X'},'raw-field':{...many,short:'f'},field:{...many,short:'F'},input:text,timeout:text,help:{type:'boolean',short:'h'}}}));}
 catch(error){throw usage(`${error.message} Use ${API_USAGE}.`);}
 if(values.help){
  process.stdout.write(`${API_USAGE}\n\nCalls any route of the Cloud API as you, and prints its answer. What you may do is the server's to say.\nFields make a JSON body and a POST; --input sends a JSON file (- for stdin). {project} in PATH is the selected project.\n\n  cvm api /org/members\n  cvm api /org/members/invite -f email=ada@example.com -f role=engineer\n  cvm api /projects/{project}/keys\n\nThe routes: https://docs.caveman.so\n`);
  return 0;
 }
 if(positionals.length!==1)throw usage(`Use ${API_USAGE}.`);
 const seconds=values.timeout===undefined?60:Number(values.timeout);
 if(!(seconds>0&&seconds<=3600))throw usage('--timeout is 1 to 3600 seconds.');
 const fields=[...(values['raw-field']??[]).map(raw=>field(raw,'-f',false)),...(values.field??[]).map(raw=>field(raw,'-F',true))];
 if(fields.length&&values.input!==undefined)throw usage('Give fields or --input, not both.');
 let body=fields.length?JSON.stringify(Object.fromEntries(fields)):undefined;
 if(values.input!==undefined){
  try{body=values.input==='-'?await stdin():readFileSync(values.input,'utf8');}catch(error){throw usage(`Could not read ${values.input}: ${error.code??error.message}.`);}
  try{JSON.parse(body);}catch{throw usage('--input holds no JSON.');}
 }
 const method=(values.method??(body===undefined?'GET':'POST')).toUpperCase();
 if(!METHODS.includes(method))throw usage(`-X is one of ${METHODS.join(', ')}.`);
 if(method==='GET'&&body!==undefined)throw usage('A GET takes no body: put the query in PATH, or name a method with -X.');
 // Checked before the sign-in is read, which may refresh it.
 apiPath(positionals[0],'00000000-0000-0000-0000-000000000000');
 const {baseURL,token,projectId}=await context();
 if(!token)throw new CloudError('cave_auth_required','Run cvm login, or set CAVE_TOKEN.',3);
 const path=apiPath(positionals[0],projectId);
 let response,answer;
 try{
  response=await fetch(validateBaseURL(baseURL)+path,{method,redirect:'error',headers:{authorization:`Bearer ${token}`,accept:'application/json','x-cave-client':'cvm','x-cave-csrf':'cli',...(body===undefined?{}:{'content-type':'application/json'})},...(body===undefined?{}:{body}),signal:AbortSignal.timeout(seconds*1000)});
  answer=await readBoundedResponseText(response);
 }catch(error){
  if(error instanceof CloudError)throw error;
  const late=error?.name==='TimeoutError',unsure=method==='GET'?'':' It may have been carried out: read the state before you repeat it.';
  throw new CloudError(late?'cave_timeout':'cave_network_error',`${late?`No answer within ${seconds} seconds.`:`Could not reach ${baseURL}.`}${unsure}`,late?6:1);
 }
 let parsed;try{parsed=answer?JSON.parse(answer):undefined;}catch{}
 // A refusal is its body on stdout, as gh and curl leave it, and the exit code.
 if(parsed!==undefined)process.stdout.write(inertJSON(parsed,process.stdout.isTTY?2:undefined)+'\n');
 else if(answer)process.stdout.write(clean(answer).replace(/\n*$/,'\n'));
 if(!response.ok){process.stderr.write(`HTTP ${response.status}\n`);return statusExit(response.status);}
 return 0;
}

// ---- cvm open -----------------------------------------------------------------
export const OPEN_USAGE='cvm open [PAGE] [--print]';
// The console: where the sign-in page was, else beside the API (api.HOST and app.HOST).
export function consoleURL(baseURL,page=''){
 const url=new URL(validateBaseURL(baseURL));
 if(url.hostname.startsWith('api.'))url.hostname='app.'+url.hostname.slice(4);
 const path=page.replace(/^\/+/,'');
 if(/[\s\\\x00-\x1f\x7f]/.test(path)||path.split(/[/?#]/).includes('..'))throw usage('PAGE is a console page, such as traces or settings.');
 return new URL('/'+path,url).href;
}
export async function open(argv,{instance,openBrowser}){
 let values,positionals;
 try{({values,positionals}=parseArgs({args:argv,strict:true,allowPositionals:true,options:{print:{type:'boolean'},help:{type:'boolean',short:'h'}}}));}catch{throw usage(`Use ${OPEN_USAGE}.`);}
 if(values.help){process.stdout.write(`${OPEN_USAGE}\n\nOpens the console in the browser, at PAGE when one is named (cvm open traces). --print only prints the address.\n`);return 0;}
 if(positionals.length>1)throw usage(`Use ${OPEN_USAGE}.`);
 const url=consoleURL(await instance(),positionals[0]);
 process.stdout.write(url+'\n');
 if(!values.print&&!process.env.CAVE_NO_BROWSER)openBrowser(url);
 return 0;
}

// ---- cvm upgrade ----------------------------------------------------------------
export const UPGRADE_USAGE='cvm upgrade [--version X.Y.Z]';
const packageRoot=dirname(dirname(fileURLToPath(import.meta.url)));
// The curl install carries its own installer beside the package; npm's does not.
export const installer=()=>{const path=join(packageRoot,'install.sh');return existsSync(path)?path:undefined;};
export async function upgrade(argv){
 let values;
 try{({values}=parseArgs({args:argv,strict:true,options:{version:{type:'string'},help:{type:'boolean',short:'h'}}}));}catch{throw usage(`Use ${UPGRADE_USAGE}.`);}
 if(values.help){process.stdout.write(`${UPGRADE_USAGE}\n\nInstalls the newest cvm, or the version named, the way this one was installed.\n`);return 0;}
 const wanted=values.version?.replace(/^v/,'');
 if(wanted!==undefined&&!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(wanted))throw usage('--version is a version, such as 2.1.0.');
 const script=installer();
 if(script){
  // packageRoot is DIR/cli: the installer replaces DIR.
  const {status,error}=spawnSync('/bin/sh',[script],{stdio:'inherit',env:{...process.env,CVM_INSTALL_DIR:dirname(packageRoot),CVM_UPGRADE:version,...(wanted?{CVM_VERSION:wanted}:{})}});
  if(error)throw new CloudError('cave_upgrade_failed',`Could not start the installer: ${error.message}.`,1);
  return status??1;
 }
 const target=`@caveman-ai/cloud@${wanted??'latest'}`;
 if(!/[\\/]node_modules[\\/]/.test(packageRoot))throw new CloudError('cave_upgrade_unsupported',`This cvm runs from a source checkout. Install a release: npm install -g ${target}`,2);
 process.stderr.write(`npm install -g ${target}\n`);
 const [command,args]=process.platform==='win32'?resolveWinExec('npm',['install','-g',target]):['npm',['install','-g',target]];
 try{execFileSync(command,args,{stdio:'inherit',shell:false});}catch{throw new CloudError('cave_upgrade_failed',`npm could not install it. Run: npm install -g ${target}`,1);}
 return 0;
}
