import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {secrets as secretsVerb} from '../bin/secrets.mjs';

const bin=fileURLToPath(new URL('../bin/cvm.mjs',import.meta.url));
const token='synthetic-secrets-token-never-print';
const value='sk_test_synthetic-value-never-print';
const BASE='/api/v1/code/org-secrets';
const ID1='00000000-0000-4000-8000-0000000000e1',ID2='00000000-0000-4000-8000-0000000000e2',ID3='00000000-0000-4000-8000-0000000000e3';
const secret=(over={})=>({id:ID1,name:'STRIPE_KEY',description:'',environments:['production','development'],all_agents:true,agents:[],created_by_user_id:'u1',updated_by_user_id:'u1',created_at:'2026-11-24T09:00:00Z',updated_at:'2026-11-24T10:00:00Z',last_used_at:null,...over});

// An isolated home with a synthetic credential; the control API is a loopback
// server whose routes each test writes. A route answers [status, body]; no
// body is an empty reply (DELETE's 204).
async function fixture(t,routes={}){
 const home=await mkdtemp(join(tmpdir(),'cvm-secrets-'));
 await mkdir(join(home,'.caveman'));
 const seen=[];
 const server=createServer((req,res)=>{
  let body='';req.on('data',chunk=>body+=chunk);req.on('end',async()=>{
   const request={method:req.method,path:req.url,headers:req.headers,body:body?JSON.parse(body):undefined};seen.push(request);
   const key=`${req.method} ${req.url.split('?')[0]}`;
   const [status,reply]=routes[key]?await routes[key](request,seen):[404,{error:{code:'cave_not_found',message:`No route ${key}.`}}];
   if(reply===undefined){res.writeHead(status);res.end();return;}
   res.writeHead(status,{'content-type':'application/json'});
   res.end(typeof reply==='string'?reply:JSON.stringify(reply));
  });
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const url=`http://127.0.0.1:${server.address().port}`;
 t.after(async()=>{await new Promise(resolve=>server.close(resolve));await rm(home,{recursive:true,force:true});});
 await writeFile(join(home,'.caveman','cloud.json'),JSON.stringify({baseURL:url,tokenStore:'file'}));
 await writeFile(join(home,'.caveman','credentials'),JSON.stringify({access_token:token}),{mode:0o600});
 // input is what stdin carries; none is an empty stdin, never a terminal.
 const run=(args,{input,env={}}={})=>new Promise((resolve,reject)=>{
  const child=spawn(process.execPath,[bin,...args],{cwd:home,env:{HOME:home,USERPROFILE:home,CAVEMAN_HOME:join(home,'.caveman'),PATH:process.env.PATH,CAVE_NO_KEYCHAIN:'1',CAVE_NO_BROWSER:'1',...env},stdio:['pipe','pipe','pipe']});
  let stdout='',stderr='';child.stdout.on('data',d=>stdout+=d);child.stderr.on('data',d=>stderr+=d);
  child.on('error',reject);child.on('close',code=>{
   for(const never of [token,value])assert.ok(!(stdout+stderr).includes(never),'must not print the credential or the value');
   resolve({code,stdout,stderr,json:()=>JSON.parse(stdout)});
  });
  child.stdin.on('error',()=>{});
  child.stdin.end(input??'');
 });
 return {home,seen,url,run};
}
const listing=list=>()=>[200,{secrets:list}];

test('list: a table of name, environments, agents, last used, updated and id; JSON is the array; never a value',async t=>{
 const f=await fixture(t,{[`GET ${BASE}`]:listing([
  secret(),
  secret({id:ID2,name:'STRIPE_KEY',all_agents:false,agents:['billing','refunds','support','triage'],environments:['production'],last_used_at:'2026-11-24T11:30:00Z',value:'leaked-by-a-broken-server'}),
 ])});
 const json=await f.run(['secrets','list']);
 assert.equal(json.code,0,json.stdout);
 assert.ok(Array.isArray(json.json()));
 assert.deepEqual(json.json().map(s=>[s.id,s.all_agents,s.agents]),[[ID1,true,[]],[ID2,false,['billing','refunds','support','triage']]]);
 assert.ok(!json.stdout.includes('leaked-by-a-broken-server'),'a value a server sends is never printed');
 assert.equal((await f.run(['secrets','list','--json'])).stdout,json.stdout,'--json is the piped default');
 const screen=await f.run(['secrets','list','--format','table']);
 const lines=screen.stdout.split('\n');
 const row=(...cells)=>cells.map((cell,i)=>i===cells.length-1?cell:cell.padEnd([10,23,33,16,16][i])).join('  ');
 assert.deepEqual(lines,[
  row('NAME','ENVIRONMENTS','AGENTS','LAST USED','UPDATED','ID'),
  row('STRIPE_KEY','production, development','all agents','never','2026-11-24 10:00',ID1),
  row('STRIPE_KEY','production','billing, refunds, support +1 more','2026-11-24 11:30','2026-11-24 10:00',ID2),
  '',
 ]);
 for(const r of f.seen)assert.deepEqual([r.method,r.path,r.headers.authorization],['GET',BASE,`Bearer ${token}`]);
 const empty=await (await fixture(t,{[`GET ${BASE}`]:listing([])})).run(['secrets','list','--format','table']);
 assert.equal(empty.stdout,'No secrets yet. Store one with: cvm secrets set NAME < value-file\n');
});

test('set: a new secret reads its value from stdin, drops one trailing line break, serves production and development and every agent by default',async t=>{
 const f=await fixture(t,{[`GET ${BASE}`]:listing([]),[`POST ${BASE}`]:req=>[201,secret({environments:req.body.environments})]});
 const result=await f.run(['secrets','set','STRIPE_KEY','--format','table'],{input:value+'\n'});
 assert.equal(result.code,0,result.stdout);
 assert.deepEqual(f.seen.map(r=>`${r.method} ${r.path}`),[`GET ${BASE}`,`POST ${BASE}`]);
 assert.deepEqual(f.seen[1].body,{name:'STRIPE_KEY',value,environments:['production','development'],all_agents:true});
 assert.equal(result.stdout,`created  STRIPE_KEY\nscope    production, development; all agents\nid       ${ID1}\n`);
 const json=await f.run(['secrets','set','STRIPE_KEY'],{input:value+'\r\n'});
 assert.equal(f.seen.at(-1).body.value,value,'a CRLF at the end is a line break too');
 assert.deepEqual(json.json(),{schema_version:1,ok:true,status:'created',secret:secret()});
});

test('set: the secret of this name with exactly this scope gets the new value; scope order does not matter; --description goes along',async t=>{
 const list=[
  secret(),
  secret({id:ID2,environments:['production'],all_agents:false,agents:['billing','triage']}),
  secret({id:ID3,name:'OTHER_KEY'}),
 ];
 const f=await fixture(t,{[`GET ${BASE}`]:listing(list),[`PATCH ${BASE}/${ID1}`]:()=>[200,secret()],[`PATCH ${BASE}/${ID2}`]:()=>[200,list[1]]});
 let result=await f.run(['secrets','set','STRIPE_KEY','--env','development,production','--format','table'],{input:value});
 assert.equal(result.code,0,result.stdout);
 assert.deepEqual([f.seen.at(-1).method,f.seen.at(-1).path,f.seen.at(-1).body],['PATCH',`${BASE}/${ID1}`,{value}]);
 assert.match(result.stdout,/^updated  STRIPE_KEY \(value replaced\)$/m);
 result=await f.run(['secrets','set','STRIPE_KEY','--env','production','--agent','triage','--agent','billing,triage','--description','Stripe live key'],{input:value});
 assert.equal(result.code,0,result.stdout);
 assert.deepEqual([f.seen.at(-1).method,f.seen.at(-1).path,f.seen.at(-1).body],['PATCH',`${BASE}/${ID2}`,{value,description:'Stripe live key'}]);
 assert.equal(result.json().status,'updated');
 assert.ok(!f.seen.some(r=>r.method==='POST'),'nothing new is made when the scope matches');
});

test('set: another scope makes a new secret naming the agents; preview is said out loud',async t=>{
 const f=await fixture(t,{[`GET ${BASE}`]:listing([secret()]),[`POST ${BASE}`]:req=>[201,secret({id:ID2,environments:req.body.environments,all_agents:false,agents:req.body.agents})]});
 const result=await f.run(['secrets','set','STRIPE_KEY','--env','preview','--env','production','--agent','triage,billing','--format','table'],{input:value});
 assert.equal(result.code,0,result.stdout);
 assert.deepEqual(f.seen.at(-1).body,{name:'STRIPE_KEY',value,environments:['production','preview'],agents:['billing','triage']});
 assert.match(result.stdout,/^scope    production, preview; agents billing, triage$/m);
 assert.match(result.stdout,/^note     preview deployments run pull-request code: this value reaches code no one has reviewed yet\.$/m);
 const json=await f.run(['secrets','set','STRIPE_KEY','--env','preview','--agent','triage'],{input:value});
 assert.match(json.json().warning,/^preview deployments run pull-request code/);
});

test('set --value-file reads the value from the file, and stdin is left alone',async t=>{
 const f=await fixture(t,{[`GET ${BASE}`]:listing([]),[`POST ${BASE}`]:()=>[201,secret()]});
 await writeFile(join(f.home,'stripe.key'),value+'\n');
 const result=await f.run(['secrets','set','STRIPE_KEY','--value-file','stripe.key'],{input:'not this'});
 assert.equal(result.code,0,result.stdout);
 assert.equal(f.seen.at(-1).body.value,value);
 const missing=await f.run(['secrets','set','STRIPE_KEY','--value-file','nowhere.key']);
 assert.equal(missing.code,2);assert.deepEqual(missing.json().error,{code:'cave_usage',message:'Could not read --value-file nowhere.key (ENOENT).'});
});

test('set: what is wrong is refused before anything is sent, a sign-in included',async t=>{
 const f=await fixture(t,{[`GET ${BASE}`]:listing([]),[`POST ${BASE}`]:()=>[201,secret()]});
 for(const [args,input,message] of [
  [['stripe_key'],value,/^A secret's name is the environment variable/],
  [['1KEY'],value,/^A secret's name/],
  [['STRIPE_KEY','--env','staging'],value,/^--env names production, preview or development, not staging\.$/],
  [['STRIPE_KEY','--env',','],value,/^--env names at least one/],
  [['STRIPE_KEY','--agent','bad name'],value,/^--agent is an agent's name/],
  [['STRIPE_KEY','--agent',Array.from({length:51},(_,i)=>`a${i}`).join(',')],value,/^--agent names at most 50 agents/],
  [['STRIPE_KEY','--agent','triage','--all-agents'],value,/^--agent names the agents; --all-agents says every agent/],
  [['STRIPE_KEY'],'',/^No value came in on stdin/],
  [['STRIPE_KEY'],'\n',/^No value came in on stdin/],
  [['STRIPE_KEY'],Buffer.from([0x73,0x6b,0xff,0xfe,0x61,0x62,0x63,0x64]),/^A secret's value is UTF-8 text\.$/],
  [['STRIPE_KEY'],'sk_test\0abcdef',/^A secret's value has no NUL byte\.$/],
  [['STRIPE_KEY','--yes'],value,/^--yes is not for cvm secrets set\./],
  [['STRIPE_KEY','EXTRA'],value,/^Use cvm secrets set NAME /],
 ]){
  const result=await f.run(['secrets','set',...args],{input});
  assert.equal(result.code,2,`${args.join(' ')}: ${result.stdout}`);
  assert.match(result.json().error.message,message,args.join(' '));
 }
 const big=await f.run(['secrets','set','STRIPE_KEY'],{input:'x'.repeat((64<<10)+1)});
 assert.equal(big.code,2);assert.deepEqual(big.json().error,{code:'cave_value_too_large',message:'A secret\'s value is at most 64 KiB.'});
 const signedOut=await f.run(['secrets','set','stripe_key'],{input:value,env:{CAVE_API_URL:'http://127.0.0.1:9'}});
 assert.equal(signedOut.json().error.code,'cave_usage','a bad name is refused before the sign-in is read');
 assert.deepEqual(f.seen,[],'nothing is sent for a refused command');
 const edge=await f.run(['secrets','set','STRIPE_KEY'],{input:'x'.repeat(64<<10)+'\n'});
 assert.equal(edge.code,0,'64 KiB and a line break is within the limit');
 assert.equal(f.seen.at(-1).body.value,'x'.repeat(64<<10));
});

test('set: a value is never read from a terminal',async()=>{
 let written='',asked=false;
 const code=await secretsVerb(['set','STRIPE_KEY','--format','json'],{context:async()=>{asked=true;return {};},stdin:{isTTY:true},out:chunk=>written+=chunk});
 assert.equal(code,2);assert.equal(asked,false);
 assert.deepEqual(JSON.parse(written).error,{code:'cave_usage',message:'cvm secrets set reads the value from stdin or --value-file, never from the command line: cvm secrets set NAME < value-file, or pipe it in.'});
});

test('set: an overlapping scope is the server\'s refusal, printed with its message and where to look',async t=>{
 const message='STRIPE_KEY already has a value for every agent in production. Edit that secret, or give this one other environments.';
 const f=await fixture(t,{[`GET ${BASE}`]:listing([secret()]),[`POST ${BASE}`]:()=>[409,{error:{code:'cave_code_secret_conflict',message}}]});
 const result=await f.run(['secrets','set','STRIPE_KEY','--env','production'],{input:value});
 assert.equal(result.code,4,result.stdout);
 assert.deepEqual(result.json().error,{code:'cave_code_secret_conflict',message});
 assert.match(result.json().fix,/^cvm secrets list shows each STRIPE_KEY secret's scope; change one with cvm secrets scope ID/);
 const screen=await f.run(['secrets','set','STRIPE_KEY','--env','production','--format','table'],{input:value});
 assert.match(screen.stdout,new RegExp(`^failed   cave_code_secret_conflict: ${message.replace(/\./g,'\\.')}\nfix      cvm secrets list`));
});

test('scope: a NAME one secret has, or an id, is patched with only what was said; the value is never sent',async t=>{
 const f=await fixture(t,{
  [`GET ${BASE}`]:listing([secret(),secret({id:ID3,name:'OTHER_KEY'})]),
  [`PATCH ${BASE}/${ID3}`]:req=>[200,secret({id:ID3,name:'OTHER_KEY',all_agents:false,agents:req.body.agents,environments:req.body.environments})],
  [`PATCH ${BASE}/${ID1}`]:req=>[200,secret({description:req.body.description??''})],
 });
 let result=await f.run(['secrets','scope','OTHER_KEY','--env','production,preview','--agent','triage','--format','table']);
 assert.equal(result.code,0,result.stdout);
 assert.deepEqual(f.seen.map(r=>`${r.method} ${r.path}`),[`GET ${BASE}`,`PATCH ${BASE}/${ID3}`]);
 assert.deepEqual(f.seen[1].body,{environments:['production','preview'],agents:['triage']});
 assert.match(result.stdout,/^updated  OTHER_KEY\nscope    production, preview; agents triage\nnote     preview/);
 const before=f.seen.length;
 result=await f.run(['secrets','scope',ID1,'--all-agents','--description','Stripe']);
 assert.equal(result.code,0,result.stdout);
 assert.deepEqual(f.seen.slice(before).map(r=>[r.method,r.path,r.body]),[['PATCH',`${BASE}/${ID1}`,{all_agents:true,description:'Stripe'}]],'an id needs no list');
 assert.equal(result.json().secret.description,'Stripe');
});

test('scope and delete: a NAME two secrets have asks for the id and lists them; one no secret has is not found; nothing is changed',async t=>{
 const list=[secret(),secret({id:ID2,environments:['production'],all_agents:false,agents:['triage']})];
 const f=await fixture(t,{[`GET ${BASE}`]:listing(list)});
 for(const args of [['scope','STRIPE_KEY','--env','production'],['delete','STRIPE_KEY','--yes']]){
  const result=await f.run(['secrets',...args]);
  assert.equal(result.code,2,result.stdout);
  assert.equal(result.json().error.code,'cave_code_secret_ambiguous');
  assert.equal(result.json().error.message,`2 secrets are named STRIPE_KEY. Give the id of the one you mean: ${ID1} (production, development; all agents); ${ID2} (production; agents triage).`);
  assert.deepEqual(result.json().candidates.map(s=>s.id),[ID1,ID2]);
 }
 const missing=await f.run(['secrets','scope','NO_SUCH','--env','production']);
 assert.equal(missing.code,1);assert.deepEqual(missing.json().error,{code:'cave_not_found',message:'No secret is named NO_SUCH. List them: cvm secrets list'});
 assert.ok(f.seen.every(r=>r.method==='GET'));
 const count=f.seen.length;
 for(const [args,message] of [
  [['scope','STRIPE_KEY'],/^Say what changes: --env, --agent, --all-agents or --description\./],
  [['scope','STRIPE_KEY','--agent','a','--all-agents'],/^--agent names the agents/],
  [['scope','STRIPE_KEY','--value-file','x'],/^--value-file is not for cvm secrets scope\./],
  [['scope','not-a-name','--env','production'],/^Name a secret by its name/],
  [['delete','not-a-name','--yes'],/^Name a secret by its name/],
 ]){
  const result=await f.run(['secrets',...args]);
  assert.equal(result.code,2,`${args.join(' ')}: ${result.stdout}`);assert.match(result.json().error.message,message);
 }
 assert.equal(f.seen.length,count,'nothing is sent for a refused command');
});

test('delete: needs --yes before anything is sent; by NAME it lists, deletes the one and says which; by id it deletes it',async t=>{
 const f=await fixture(t,{
  [`GET ${BASE}`]:listing([secret(),secret({id:ID3,name:'OTHER_KEY'})]),
  [`DELETE ${BASE}/${ID1}`]:()=>[204],
  [`DELETE ${BASE}/${ID3}`]:()=>[204],
 });
 const unconfirmed=await f.run(['secrets','delete','STRIPE_KEY'],{env:{CAVE_API_URL:'http://127.0.0.1:9'}});
 assert.equal(unconfirmed.code,2);
 assert.deepEqual(unconfirmed.json().error,{code:'cave_confirmation_required',message:'Deleting STRIPE_KEY is for good: sessions that start from then on no longer get its value. Repeat with --yes to confirm.'});
 assert.deepEqual(f.seen,[]);
 const byName=await f.run(['secrets','delete','STRIPE_KEY','--yes','--format','table']);
 assert.equal(byName.code,0,byName.stdout);
 assert.deepEqual(f.seen.map(r=>`${r.method} ${r.path}`),[`GET ${BASE}`,`DELETE ${BASE}/${ID1}`]);
 assert.equal(byName.stdout,`deleted  STRIPE_KEY ${ID1}\nscope    production, development; all agents\n`);
 const byId=await f.run(['secrets','delete',ID3,'-y']);
 assert.equal(byId.code,0,byId.stdout);
 assert.deepEqual(f.seen.slice(2).map(r=>`${r.method} ${r.path}`),[`DELETE ${BASE}/${ID3}`]);
 assert.deepEqual(byId.json(),{schema_version:1,ok:true,status:'deleted',secret:{id:ID3}});
});

test('a refusal is the API\'s code and message; any other body is never echoed',async t=>{
 let reply=[403,{error:{code:'cave_forbidden',message:'You need org:update to change secrets.\u001b[31m'}}];
 const f=await fixture(t,{[`GET ${BASE}`]:listing([]),[`POST ${BASE}`]:()=>reply});
 let result=await f.run(['secrets','set','STRIPE_KEY'],{input:value});
 assert.equal(result.code,3);assert.deepEqual(result.json().error,{code:'cave_forbidden',message:'You need org:update to change secrets.'});
 reply=[502,`<html>${token}</html>`];
 result=await f.run(['secrets','set','STRIPE_KEY'],{input:value});
 assert.equal(result.code,1);assert.deepEqual(result.json().error,{code:'cave_request_failed',message:'The secrets request failed (HTTP 502).'});
 const signedOut=await f.run(['secrets','list'],{env:{CAVE_API_URL:'http://127.0.0.1:9'}});
 assert.equal(signedOut.code,3);assert.equal(signedOut.json().error.code,'cave_auth_required');
});

test('help: the family, each verb, and the rows cvm.mjs lists, with no sign-in and no request; cvm --help lists the family',async t=>{
 const f=await fixture(t);
 const verbs=['list','set','scope','delete'];
 for(const args of [['secrets'],['secrets','--help']]){
  const top=await f.run(args);
  assert.equal(top.code,0,top.stdout);
  assert.equal(top.json().usage,'cvm secrets VERB [ID|NAME] [flags] [--format json|table]');
  assert.deepEqual(top.json().commands.map(c=>c.verb),verbs);
  assert.ok(top.json().notes.some(n=>n.includes('secrets in agent.json')));
  assert.ok(top.json().notes.some(n=>n.includes('so a secret serves preview only when --env says so')));
 }
 const dispatcher=await readFile(bin,'utf8');
 for(const command of (await f.run(['secrets','--help'])).json().commands){
  assert.match(command.usage,new RegExp(`^cvm secrets ${command.verb} `));
  assert.ok(dispatcher.includes(`{id:'secrets.${command.verb}',usage:'${command.usage.replace(/'/g,"\\'")}',`),`cvm.mjs lists cvm secrets ${command.verb} as its help does`);
  const one=await f.run(['secrets',command.verb,'--help']);
  assert.equal(one.code,0,one.stdout);assert.deepEqual(one.json(),{usage:command.usage,summary:command.summary});
 }
 const screen=await f.run(['secrets','--help','--format','table']);
 assert.match(screen.stdout,/^Secrets: named values your organization's deployed agents read\. A person sets each one; no one can read it back\.\n\n {2}cvm secrets list \[--json\]\n/);
 const unknown=await f.run(['secrets','get','X']);
 assert.equal(unknown.code,2);assert.match(unknown.json().error.message,/^Unknown secrets command get\./);
 const conflicting=await f.run(['secrets','list','--json','--format','table']);
 assert.equal(conflicting.code,2);assert.match(conflicting.json().error.message,/^--json is --format json/);
 const cvmTop=await f.run(['--help','--format','json']);
 assert.ok(cvmTop.json().families.includes('secrets'));
 assert.deepEqual(f.seen,[]);
});
