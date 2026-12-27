// The ways in and out of cvm (login, signup, logout, whoami) and the commands
// that need no family: api, open, upgrade.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {apiPath,consoleURL} from '../bin/account.mjs';

const cvm=fileURLToPath(new URL('../bin/cvm.mjs',import.meta.url));
const whoami=JSON.parse(readFileSync(new URL('../../../contracts/operations.public.json',import.meta.url),'utf8')).operations.find(o=>o.id==='context.whoami');
const project='00000000-0000-4000-8000-000000000001',elsewhere='00000000-0000-4000-8000-000000000002';
const me={schema_version:1,operation:whoami.id,version:whoami.version,contract_sha256:whoami.contract_sha256,ok:true,status:'completed',data:{user:{id:'u',email:'owner@caveman.local',name:'Owner',organization_id:'o',role:'owner'},plan:'free',deployment:'local',data:{level:'metadata',content:false,locked:false},can_invite:false,products:[]}};
const key='cave_live_0123456789abcdef';

async function fixture(t,routes={}){
 const seen=[];
 const server=createServer((req,res)=>{let body='';req.on('data',d=>body+=d);req.on('end',()=>{
  seen.push({at:`${req.method} ${req.url}`,auth:req.headers.authorization,body:body?JSON.parse(body):undefined});
  const answer=routes[`${req.method} ${req.url}`]??{
   'POST /api/v1/auth/device/code':[200,{device_code:'dc',user_code:'ABCD-EFGH',verification_uri:'https://console.invalid/activate',interval:0,expires_in:60}],
   'POST /api/v1/auth/device/token':[200,{access_token:'access.sig',project_id:project,delivery_ack_token:'ack'}],
   'POST /api/v1/auth/device/ack':[200,{}],
   'POST /api/v1/auth/logout':[200,{}],
  }[`${req.method} ${req.url}`]??(req.url.endsWith('/cloud/operations/context.whoami')?[200,me]:[404,{error:{code:'cave_not_found',message:'No such route.'}}]);
  const [status,reply]=typeof answer==='function'?answer(req):answer;
  res.writeHead(status,{'content-type':'application/json'});res.end(reply===undefined?undefined:typeof reply==='string'?reply:JSON.stringify(reply));
 });});
 await new Promise(done=>server.listen(0,'127.0.0.1',done));t.after(()=>server.close());
 const home=mkdtempSync(join(tmpdir(),'cvm-account-')),url=`http://127.0.0.1:${server.address().port}`,at=name=>join(home,'.caveman',name);
 mkdirSync(join(home,'.caveman'));
 const run=(args,{input,env={}}={})=>new Promise(done=>{
  const base={...process.env};for(const name of ['CAVE_TOKEN','CAVE_API_URL','CAVE_PROJECT_ID','CAVE_CLOUD_PROFILE','CLAUDE_CONFIG_DIR','CODEX_HOME','XDG_CONFIG_HOME','CAVEMAN_CODE_HOME'])delete base[name];
  const child=spawn(process.execPath,[cvm,...args],{cwd:home,env:{...base,HOME:home,USERPROFILE:home,CAVEMAN_HOME:join(home,'.caveman'),CAVE_NO_KEYCHAIN:'1',CAVE_NO_BROWSER:'1',...env}});
  let stdout='',stderr='';child.stdout.on('data',d=>stdout+=d);child.stderr.on('data',d=>stderr+=d);
  child.stdin.end(input??'');child.on('close',code=>done({code,stdout,stderr,json:()=>JSON.parse(stdout)}));
 });
 return {seen,url,home,run,at,
  signIn:(credentials={access_token:'access.sig'},config={})=>{writeFileSync(at('cloud.json'),JSON.stringify({baseURL:url,tokenStore:'file',projectId:project,...config}));writeFileSync(at('credentials'),JSON.stringify(credentials));},
  personalKey:(fields={})=>writeFileSync(at('code-key'),JSON.stringify({origin:url,key,key_id:'k1',service_account_id:'s1',project_id:project,...fields})),
  read:name=>JSON.parse(readFileSync(at(name),'utf8'))};
}

test('each way to sign in reaches the sign-in page as its hint; a plain login sends none',async t=>{
 const f=await fixture(t);
 for(const [args,hint] of [
  [['login'],{}],
  [['login','--github'],{connection:'cli',provider:'github'}],
  [['login','--google'],{connection:'cli',provider:'google'}],
  [['login','--sso'],{connection:'cli',provider:'sso'}],
  [['login','--email','ada@example.com'],{connection:'cli',intent:'signin',email:'ada@example.com'}],
  [['signup'],{connection:'cli',intent:'signup'}],
  [['signup','--github'],{connection:'cli',provider:'github',intent:'signup'}],
  [['signup','--email','ada@example.com'],{connection:'cli',intent:'signup',email:'ada@example.com'}],
 ]){
  f.seen.length=0;
  const result=await f.run([...args,'--instance',f.url]);
  assert.equal(result.code,0,args.join(' ')+result.stdout+result.stderr);
  assert.deepEqual(f.seen[0],{at:'POST /api/v1/auth/device/code',auth:undefined,body:hint},args.join(' '));
  assert.equal(result.json().signed_in,true);
 }
});

test('two ways at once, a bad address and sign-up by single sign-on are usage errors, before any request',async t=>{
 const f=await fixture(t);
 for(const args of [['login','--github','--google'],['login','--email','ada'],['signup','--sso'],['login','now'],['logout','now']]){
  const result=await f.run(args,{env:{CAVE_API_URL:f.url}});
  assert.equal(result.code,2,args.join(' '));assert.equal(result.json().error.code,'cave_usage');
 }
 assert.deepEqual(f.seen,[]);
});

test('login, signup and logout explain themselves without signing anyone in or out',async t=>{
 const f=await fixture(t);f.signIn();
 for(const name of ['login','signup','logout'])for(const flag of ['--help','-h']){
  const result=await f.run([name,flag]);
  assert.equal(result.code,0);assert.match(result.json().usage,new RegExp(`^cvm ${name}`));
 }
 assert.deepEqual(f.seen,[]);assert.equal(f.read('credentials').access_token,'access.sig');
});

test('login --with-token stores a key the server knows, and only then; logout keeps it alive elsewhere',async t=>{
 let status=200;
 const f=await fixture(t,{'POST /api/v1/cloud/operations/context.whoami':()=>status===200?[200,me]:[status,{error:{code:'cave_auth',message:'no'}}]});
 const login=input=>f.run(['login','--with-token','--instance',f.url],{input});
 assert.equal((await login('not a key')).code,2);assert.deepEqual(f.seen,[]);
 status=401;const refused=await login(key);
 assert.equal(refused.code,3);assert.ok(!refused.stdout.includes(key)&&!refused.stderr.includes(key));assert.ok(!existsSync(f.at('credentials')));
 // Too narrow to say who it is, and still a live key.
 status=403;assert.equal((await login(key)).code,0);
 status=200;const stored=await login(key+'\n');
 assert.equal(stored.code,0,stored.stdout);assert.ok(!stored.stdout.includes(key)&&!stored.stderr.includes(key));
 assert.deepEqual(f.read('credentials'),{access_token:key});
 f.seen.length=0;
 assert.equal((await f.run(['whoami'])).json().data.user.email,'owner@caveman.local');
 assert.equal(f.seen[0].auth,`Bearer ${key}`);
 f.seen.length=0;const out=await f.run(['logout']);
 assert.equal(out.code,0);assert.match(out.stderr,/still works elsewhere/);assert.deepEqual(f.seen,[]);assert.ok(!existsSync(f.at('credentials')));
});

test('a sign-in under CAVE_TOKEN says commands use the variable',async t=>{
 const f=await fixture(t);
 assert.match((await f.run(['login','--instance',f.url],{env:{CAVE_TOKEN:'t'}})).stderr,/CAVE_TOKEN is set/);
});

test('logout revokes the sandbox key, and says so when the server did not',async t=>{
 const route='DELETE /api/v1/code/service-accounts/s1/keys/k1';let answer=[204];
 const f=await fixture(t,{[route]:()=>answer});
 for(const [reply,warned] of [[[204],false],[[404,{error:{code:'cave_key_not_found',message:'x'}}],false],[[404,{error:{code:'cave_not_found',message:'x'}}],true],[[403,{}],true]]){
  answer=reply;f.signIn();f.personalKey();f.seen.length=0;
  const result=await f.run(['logout']);
  assert.equal(result.code,0,result.stdout+result.stderr);
  assert.ok(f.seen.some(s=>s.at===route&&s.auth==='Bearer access.sig'));
  assert.equal(/Could not revoke the sandbox key k1/.test(result.stderr),warned,JSON.stringify(reply));
  assert.ok(!existsSync(f.at('code-key')));
 }
 // Signed up with no browser: the key is the only credential, and asks for its own end.
 answer=[204];writeFileSync(f.at('cloud.json'),JSON.stringify({baseURL:f.url}));f.personalKey();f.seen.length=0;
 assert.equal((await f.run(['logout'])).code,0);
 assert.deepEqual(f.seen.map(s=>[s.at,s.auth]),[[route,`Bearer ${key}`]]);
});

test('api calls a route as you: the method, the body, the project, and the answer as it is',async t=>{
 const f=await fixture(t,{
  'GET /api/v1/org/members?limit=2':[200,{members:[]}],
  'POST /api/v1/org/members/invite':[201,{ok:true}],
  [`PATCH /api/v1/projects/${project}/keys/k`]:[200,{id:'k'}],
  'DELETE /api/v1/things/1':[204],
  'GET /api/v1/refused':[403,{error:{code:'cave_forbidden',message:'Owners only.'}}],
 });f.signIn();
 const get=await f.run(['api','/org/members?limit=2']);
 assert.equal(get.code,0,get.stdout+get.stderr);assert.deepEqual(get.json(),{members:[]});assert.equal(f.seen[0].auth,'Bearer access.sig');
 assert.equal((await f.run(['api','/api/v1/org/members/invite','-f','email=a=b@example.com','-F','seats=2'])).code,0);
 assert.deepEqual(f.seen[1].body,{email:'a=b@example.com',seats:2});
 assert.equal((await f.run(['api','/projects/{project}/keys/k','-X','patch','--input','-'],{input:'{"pays":"credits"}'})).code,0);
 assert.deepEqual(f.seen[2].body,{pays:'credits'});
 const gone=await f.run(['api','/things/1','-X','DELETE']);assert.equal(gone.code,0);assert.equal(gone.stdout,'');
 const refused=await f.run(['api','/refused']);
 assert.equal(refused.code,3);assert.equal(refused.json().error.code,'cave_forbidden');assert.match(refused.stderr,/HTTP 403/);
});

test('api sends the credential nowhere but /api/v1 of the signed-in address',async t=>{
 for(const path of ['https://evil.example/','//evil.example/x','org/members','/\\evil.example','/../../etc','/api/v1/../../x','/api/v1/%2e%2e/%2e%2e/x','/a b'])assert.throws(()=>apiPath(path,project),{code:'cave_usage'},path);
 assert.equal(apiPath('/projects/{project}/keys',project),`/api/v1/projects/${project}/keys`);
 assert.throws(()=>apiPath('/projects/{project}/keys'),{code:'cave_project_required'});
 const f=await fixture(t);f.signIn();
 for(const args of [['api'],['api','/x','-f','novalue'],['api','/x','-F','a=nope'],['api','/x','-X','TRACE'],['api','/x','-X','GET','-f','a=b'],['api','https://evil.example/']])assert.equal((await f.run(args)).code,2,args.join(' '));
 assert.deepEqual(f.seen,[]);
 // Another address is not the saved sign-in's.
 assert.equal((await f.run(['api','/org/members'],{env:{CAVE_API_URL:'http://127.0.0.1:9'}})).code,3);
});

test('keys, secrets and api work in the project cvm context set chose, over the sign-in\'s',async t=>{
 const f=await fixture(t,{[`POST /api/v1/projects/${elsewhere}/keys`]:[201,{id:'k',name:'worker',full_key:key}],[`GET /api/v1/projects/${elsewhere}/keys`]:[200,{}]});f.signIn();
 mkdirSync(join(f.home,'.caveman-cloud'));writeFileSync(join(f.home,'.caveman-cloud','profiles.json'),JSON.stringify({schema_version:1,profiles:{},project_id:elsewhere}));
 const made=await f.run(['keys','create','worker']);assert.equal(made.code,0,made.stdout);
 assert.equal((await f.run(['api','/projects/{project}/keys'])).code,0);
});

test('an empty --agent never means every agent',async t=>{
 const f=await fixture(t);f.signIn();
 const result=await f.run(['secrets','set','TOKEN','--agent',''],{input:'value'});
 assert.equal(result.code,2);assert.match(result.json().error.message,/--agent names at least one/);assert.deepEqual(f.seen,[]);
});

test('open prints the console beside the signed-in API, and refuses to leave it',async t=>{
 assert.equal(consoleURL('https://api.caveman.so','traces?x=1'),'https://app.caveman.so/traces?x=1');
 assert.equal(consoleURL('http://localhost:8080'),'http://localhost:8080/');
 for(const page of ['../x','a\\b','a b'])assert.throws(()=>consoleURL('https://api.caveman.so',page),{code:'cave_usage'});
 assert.equal(consoleURL('https://api.caveman.so','//evil.example/x'),'https://app.caveman.so/evil.example/x');
 const f=await fixture(t);
 assert.equal((await f.run(['open','traces','--print'])).stdout,'https://app.caveman.so/traces\n');
 assert.equal((await f.run(['login','--instance',f.url])).code,0);
 assert.equal((await f.run(['open','traces','--print'])).stdout,'https://console.invalid/traces\n');
 assert.equal((await f.run(['open','--print'],{env:{CAVE_API_URL:f.url+'/'}})).stdout,'https://console.invalid/\n');
 assert.equal((await f.run(['open','--print'],{env:{CAVE_API_URL:'https://api.other.example'}})).stdout,'https://app.other.example/\n');
});

test('upgrade leaves a source checkout alone and refuses what is not a version',async t=>{
 const f=await fixture(t);
 const source=await f.run(['upgrade']);assert.equal(source.code,2);assert.equal(source.json().error.code,'cave_upgrade_unsupported');
 assert.equal((await f.run(['upgrade','--version','latest; rm'])).json().error.code,'cave_usage');
});

const session=(oid,uid)=>Buffer.from(JSON.stringify({oid,uid,exp:Math.floor(Date.now()/1000)+3600})).toString('base64url')+'.sig';

test('sandbox commands use a key of this person and project, and never another\'s',async t=>{
 const other='cave_live_minted_for_this',mint='POST /api/v1/code/service-accounts/personal-key',run='POST /api/v1/code/computers/run';
 const f=await fixture(t,{[run]:[200,{exit_code:0}],[mint]:[201,{service_account:{id:'s2',project_id:elsewhere},key:{id:'k2',full_key:other}}]});
 const used=async env=>{f.seen.length=0;const r=await f.run(['run-box','true'],{env});assert.equal(r.code,0,r.stdout+r.stderr);return f.seen.map(s=>[s.at,s.auth]);};
 const token=session('o','u');
 // The same person and project: the cached key.
 f.signIn({access_token:token});f.personalKey({owner:'o/u'});
 assert.deepEqual(await used(),[[run,`Bearer ${key}`]]);
 // Another project: its own key, made once, beside the first.
 f.signIn({access_token:token},{projectId:elsewhere});
 assert.deepEqual(await used(),[[mint,`Bearer ${token}`],[run,`Bearer ${other}`]]);
 assert.deepEqual(await used(),[[run,`Bearer ${other}`]]);
 assert.equal(f.read('code-key').key,key);
 // Another person in the first project.
 f.signIn({access_token:session('o','v')});
 assert.equal((await used())[0][0],mint);
 // A key that names its person is not used for a sign-in that names none.
 f.signIn({access_token:'opaque'});f.personalKey({owner:'o/u'});assert.equal((await used())[0][0],mint);
 // Signed out, the key works in its own project and says so for another.
 writeFileSync(f.at('cloud.json'),JSON.stringify({baseURL:f.url}));f.seen.length=0;
 const wrong=await f.run(['run-box','true'],{env:{CAVE_PROJECT_ID:elsewhere}});assert.equal(wrong.code,2,wrong.stdout);assert.deepEqual(f.seen,[]);
 assert.deepEqual(await used(),[[run,`Bearer ${key}`]]);
 // The same key given explicitly is used as given, in any project.
 assert.deepEqual(await used({CAVE_TOKEN:key,CAVE_API_URL:f.url,CAVE_PROJECT_ID:elsewhere}),[[run,`Bearer ${key}`]]);
 f.signIn({access_token:key});assert.deepEqual(await used({CAVE_PROJECT_ID:elsewhere}),[[run,`Bearer ${key}`]]);
 // A key signed in with, a profile and the opt-out are used as they are.
 f.signIn({access_token:'cave_live_signed_in_with'});assert.deepEqual(await used(),[[run,'Bearer cave_live_signed_in_with']]);
 f.signIn({access_token:token});assert.deepEqual(await used({CAVE_NO_AUTO_KEY:'1'}),[[run,`Bearer ${token}`]]);
 mkdirSync(join(f.home,'.caveman-cloud'),{recursive:true});writeFileSync(join(f.home,'.caveman-cloud','profiles.json'),JSON.stringify({schema_version:1,selected:'team',profiles:{team:{endpoint:f.url,token_env:'TEAM_TOKEN',project_id:project}}}));
 assert.deepEqual(await used({TEAM_TOKEN:'team.session'}),[[run,'Bearer team.session']]);
});

test('logout ends every sandbox key on this computer',async t=>{
 const f=await fixture(t,{'DELETE /api/v1/code/service-accounts/s1/keys/k1':[204],'DELETE /api/v1/code/service-accounts/s1/keys/k2':[204]});
 f.signIn();f.personalKey();writeFileSync(f.at(`code-key-${elsewhere}`),JSON.stringify({origin:f.url,key:'cave_live_second',key_id:'k2',service_account_id:'s1'}));
 assert.equal((await f.run(['logout'])).code,0);
 assert.deepEqual(f.seen.map(s=>s.at).filter(at=>at.startsWith('DELETE')).sort(),['DELETE /api/v1/code/service-accounts/s1/keys/k1','DELETE /api/v1/code/service-accounts/s1/keys/k2']);
 assert.ok(!existsSync(f.at('code-key'))&&!existsSync(f.at(`code-key-${elsewhere}`)));
});

test('logout asks another address about its key with that key alone, and says when it stays live',async t=>{
 const f=await fixture(t),there=await fixture(t,{'DELETE /api/v1/code/service-accounts/s1/keys/k1':[403,{}]});
 f.signIn();f.personalKey({origin:there.url});
 const result=await f.run(['logout']);
 assert.equal(result.code,0);assert.match(result.stderr,/Could not revoke the sandbox key k1/);
 assert.deepEqual(there.seen.map(s=>s.auth),[`Bearer ${key}`]);assert.ok(f.seen.every(s=>s.auth!==`Bearer ${key}`));
});

test('a quota change keeps every limit it does not name',async t=>{
 const at='/api/v1/code/end-users/u1/quota';let now=[200,{max_sandboxes:20,max_awake_sandboxes:4,monthly_budget_micros:50000000,tenant_id:'acme',allowed_packages:['standard']}];
 const f=await fixture(t,{[`GET ${at}`]:()=>now,[`PUT ${at}`]:[200,{}]});f.signIn();
 const change=async()=>{f.seen.length=0;const r=await f.run(['end-users','quota','u1','--max-awake','6']);return [r.code,f.seen.find(s=>s.at.startsWith('PUT'))?.body];};
 assert.deepEqual(await change(),[0,{max_sandboxes:20,max_awake_sandboxes:6,monthly_budget_micros:50000000,tenant_id:'acme',allowed_packages:['standard']}]);
 now=[404,{error:{code:'cave_not_found',message:'x'}}];assert.deepEqual(await change(),[0,{max_sandboxes:5,max_awake_sandboxes:6,monthly_budget_micros:0}]);
 now=[500,{}];assert.deepEqual(await change(),[1,undefined]);
 assert.equal((await f.run(['end-users','quota','u1','--max-awake','99999'])).code,2);
});

test('keys create still takes the operation\'s own input',async t=>{
 const f=await fixture(t);f.signIn();
 for(const args of [['--name','worker'],['--file','missing.json']])assert.doesNotMatch((await f.run(['keys','create',...args])).stdout,/Use cvm keys create NAME/,args.join(' '));
 assert.equal((await f.run(['keys','create'])).code,2);
});
