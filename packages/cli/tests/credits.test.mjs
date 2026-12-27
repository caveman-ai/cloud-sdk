import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {money} from '../bin/credits.mjs';

const bin=fileURLToPath(new URL('../bin/cvm.mjs',import.meta.url));
const token='synthetic-credits-token-never-print';
const PROJECT='00000000-0000-4000-8000-0000000000a1';

// The GET /api/v1/credits answer, as the control API's test captured it.
const view=(over={})=>({available:true,balance_micros:1284370000,held_micros:1200000,
 spend:{month_micros:2831060000,month_models_micros:2402180000,month_sandboxes_micros:428880000,last_7_days_micros:1854000000},runway_days:5.1,
 auto_reload:{enabled:true,below_micros:250000000,amount_micros:1000000000,monthly_limit_micros:5000000000,reloaded_this_month_micros:2000000000,ceiling_micros:10000000000,next_ceiling_micros:50000000000,next_ceiling_after:'after $2,000 paid at least 30 days ago',paused_reason:null,confirm_url:null,card:{brand:'visa',last4:'4242',exp_month:8,exp_year:2028}},
 purchase:{min_micros:10000000,max_micros:500000000,card_fee:{percent_bps:350,fixed_micros:300000}},low_balance_alert_micros:5000000,...over});

// An isolated home with a synthetic credential; the control API and the
// gateway are one loopback server whose routes each test writes.
async function fixture(t,routes={}){
 const home=await mkdtemp(join(tmpdir(),'cvm-credits-'));
 await mkdir(join(home,'.caveman'));
 const seen=[];
 const server=createServer((req,res)=>{
  let body='';req.on('data',chunk=>body+=chunk);req.on('end',async()=>{
   const request={method:req.method,path:req.url,headers:req.headers,body:body?JSON.parse(body):undefined};seen.push(request);
   const key=`${req.method} ${req.url.split('?')[0]}`;
   const [status,reply]=routes[key]?await routes[key](request):[404,{error:{code:'cave_not_found',message:`No route ${key}.`}}];
   res.writeHead(status,{'content-type':'application/json'});
   res.end(JSON.stringify(reply));
  });
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const url=`http://127.0.0.1:${server.address().port}`;
 t.after(async()=>{await new Promise(resolve=>server.close(resolve));await rm(home,{recursive:true,force:true});});
 await writeFile(join(home,'.caveman','cloud.json'),JSON.stringify({baseURL:url,tokenStore:'file',projectId:PROJECT}));
 await writeFile(join(home,'.caveman','credentials'),JSON.stringify({access_token:token}),{mode:0o600});
 const run=(args,{env={}}={})=>new Promise((resolve,reject)=>{
  const child=spawn(process.execPath,[bin,...args],{cwd:home,env:{HOME:home,USERPROFILE:home,CAVEMAN_HOME:join(home,'.caveman'),PATH:process.env.PATH,CAVE_NO_KEYCHAIN:'1',CAVE_NO_BROWSER:'1',...env},stdio:['pipe','pipe','pipe']});
  let stdout='',stderr='';child.stdout.on('data',d=>stdout+=d);child.stderr.on('data',d=>stderr+=d);
  child.on('error',reject);child.on('close',code=>{
   assert.ok(!(stdout+stderr).includes(token),'must not print the credential');
   resolve({code,stdout,stderr,json:()=>JSON.parse(stdout)});
  });
  child.stdin.end('');
 });
 return {seen,url,run};
}

test('money writes micro-dollars as dollars and cents',()=>{
 assert.equal(money(1284370000),'$1,284.37');
 assert.equal(money(-5000000),'-$5.00');
 assert.equal(money(1180000),'$1.18');
 assert.equal(money(undefined),'-');
});

test('credits: the balance, spend, runway and automatic reload; JSON is the API answer',async t=>{
 const f=await fixture(t,{'GET /api/v1/credits':()=>[200,view()]});
 const json=await f.run(['credits']);
 assert.equal(json.code,0,json.stdout);
 assert.deepEqual(json.json(),view());
 const screen=await f.run(['credits','--format','table']);
 assert.equal(screen.code,0,screen.stdout);
 for(const line of ['balance  $1,284.37 ($1.20 held by calls in flight)','spend    $2,831.06 this month, $1,854.00 in the last 7 days','runway   5.1 days at the last 7 days\' pace',
  'autopay  on: adds $1,000.00 when below $250.00, up to $5,000.00 a month ($2,000.00 this month)','card     visa ending 4242','buy      $10.00 to $500.00 at a time, plus a card fee of 3.5% + $0.30: cvm credits buy USD'])
  assert.ok(screen.stdout.includes(line),`missing ${line} in\n${screen.stdout}`);
 assert.deepEqual(f.seen.map(r=>[r.method,r.path,r.headers.authorization]),[['GET','/api/v1/credits',`Bearer ${token}`],['GET','/api/v1/credits',`Bearer ${token}`]]);
 const off=await (await fixture(t,{'GET /api/v1/credits':()=>[200,{available:false}]})).run(['credits','--format','table']);
 assert.equal(off.stdout,'Credits are not sold on this Caveman Cloud.\n');
});

test('credits buy prints the Checkout link for a person and never pays',async t=>{
 const f=await fixture(t,{'POST /api/v1/credits/checkout':r=>[200,{url:'https://checkout.stripe.test/c/pay_1',amount_micros:r.body.amount_micros,fee_micros:1180000,total_micros:r.body.amount_micros+1180000}]});
 const json=await f.run(['credits','buy','25']);
 assert.equal(json.code,0,json.stdout);
 assert.deepEqual(json.json(),{schema_version:1,ok:true,status:'checkout',url:'https://checkout.stripe.test/c/pay_1',amount_micros:25000000,fee_micros:1180000,total_micros:26180000});
 assert.deepEqual(f.seen[0].body,{amount_micros:25000000});
 const cents=await f.run(['credits','buy','$12.50','--format','table']);
 assert.deepEqual(f.seen[1].body,{amount_micros:12500000});
 assert.match(cents.stdout,/pay\s+https:\/\/checkout\.stripe\.test\/c\/pay_1\nOpen the link to pay\. Nothing is charged until you do\.\n$/);
 for(const bad of [['credits','buy'],['credits','buy','ten'],['credits','buy','1.234']]){
  const r=await f.run(bad);
  assert.equal(r.code,2,r.stdout);
  assert.equal(r.json().error.code,'cave_usage');
 }
 assert.equal(f.seen.length,2,'a bad amount is never sent');
 // The server's refusal is shown as it said it.
 const refused=await (await fixture(t,{'POST /api/v1/credits/checkout':()=>[400,{error:{code:'cave_credits_amount_invalid',message:'amount_micros must be whole cents from $10.00 to $500.00.'}}]})).run(['credits','buy','5']);
 assert.equal(refused.json().error.code,'cave_credits_amount_invalid');
});

test('credits auto sets automatic reload in micro-dollars, or turns it off',async t=>{
 const f=await fixture(t,{'PUT /api/v1/credits/auto':r=>[200,{...view().auto_reload,enabled:r.body.enabled,below_micros:r.body.below_micros??0,amount_micros:r.body.amount_micros??0,monthly_limit_micros:r.body.monthly_limit_micros??0,card:null}]});
 const on=await f.run(['credits','auto','--below','5','--add','20','--monthly','100','--format','table']);
 assert.equal(on.code,0,on.stdout);
 assert.deepEqual(f.seen[0].body,{enabled:true,below_micros:5000000,amount_micros:20000000,monthly_limit_micros:100000000});
 assert.match(on.stdout,/autopay\s+on: adds \$20\.00 when below \$5\.00, up to \$100\.00 a month\ncard\s+none saved: cvm credits card prints a link to save one\n/);
 const off=await f.run(['credits','auto','--off']);
 assert.deepEqual(f.seen[1].body,{enabled:false});
 assert.equal(off.json().enabled,false);
 for(const bad of [['credits','auto'],['credits','auto','--off','--below','5'],['credits','auto','--add','20.50'],['credits','buy','25','--off']]){
  const r=await f.run(bad);
  assert.equal(r.code,2,`${bad.join(' ')}: ${r.stdout}`);
 }
 assert.equal(f.seen.length,2);
});

test('keys create sends pays and the credit limit and prints the secret once',async t=>{
 const f=await fixture(t,{[`POST /api/v1/projects/${PROJECT}/keys`]:r=>[201,{id:'00000000-0000-4000-8000-0000000000b1',name:r.body.name,key_prefix:'cave_ab',full_key:'cave_ab_full_secret',pays:r.body.pays??'byok_then_credits',budget_usd:r.body.budget_usd??0,budget_period:r.body.budget_period??'monthly'}]});
 const made=await f.run(['keys','create','prod-support','--pays','credits','--limit','25/monthly','--format','table']);
 assert.equal(made.code,0,made.stdout);
 assert.deepEqual(f.seen[0].body,{name:'prod-support',pays:'credits',budget_usd:25,budget_period:'monthly'});
 assert.match(made.stdout,/key\s+cave_ab_full_secret  \(shown once: store it now\)\npays\s+credits\nlimit\s+\$25\.00 monthly\n/);
 const json=await f.run(['keys','create','batch','--project',PROJECT,'--limit','100/total']);
 assert.equal(json.json().key.pays,'byok_then_credits','the server picks the default');
 assert.deepEqual(f.seen[1].body,{name:'batch',budget_usd:100,budget_period:'total'});
 for(const bad of [['keys','create','x','--pays','card'],['keys','create','x','--limit','25/yearly'],['keys','create'],['keys','create','x','--project','nope']]){
  const r=await f.run(bad);
  assert.equal(r.code,2,`${bad.join(' ')}: ${r.stdout}`);
 }
 assert.equal(f.seen.length,2);
});

test('keys pays changes how an existing key pays and keeps its secret',async t=>{
 const KEY='00000000-0000-4000-8000-0000000000b2';
 const f=await fixture(t,{[`PATCH /api/v1/projects/${PROJECT}/keys/${KEY}`]:r=>[200,{id:KEY,name:'old-app',key_prefix:'cave_cd',pays:r.body.pays}]});
 const changed=await f.run(['keys','pays',KEY,'byok_then_credits','--format','table']);
 assert.equal(changed.code,0,changed.stdout);
 assert.deepEqual(f.seen[0].body,{pays:'byok_then_credits'});
 assert.match(changed.stdout,/updated\s+old-app \(00000000-0000-4000-8000-0000000000b2\)\npays\s+byok_then_credits\n/);
 assert.doesNotMatch(changed.stdout,/full_key|cave_cd_/,'no secret is printed or minted');
 const json=await f.run(['keys','pays',KEY,'credits','--project',PROJECT]);
 assert.equal(json.json().key.pays,'credits');
 for(const bad of [['keys','pays',KEY,'card'],['keys','pays','not-a-key','credits'],['keys','pays',KEY],['keys','pays',KEY,'credits','--project','nope']]){
  const r=await f.run(bad);
  assert.equal(r.code,2,`${bad.join(' ')}: ${r.stdout}`);
 }
 assert.equal(f.seen.length,2);
});

test('models reads the gateway\'s /v1/models, filters by query, and needs no sign-in',async t=>{
 const list={object:'list',data:[
  {id:'z-ai/glm-5.3',object:'model',name:'GLM 5.3',context_length:200000,pricing:{prompt:'0.95',completion:'3.40'},endpoints:[{provider:'deepinfra'},{provider:'fireworks'}]},
  {id:'openai/gpt-6-luna',object:'model',name:'GPT-6 Luna',context_length:400000,pricing:{prompt:'0.10',completion:'0.50'},endpoints:[{provider:'openai'}]},
 ]};
 const f=await fixture(t,{'GET /v1/models':()=>[200,list]});
 const json=await f.run(['models','glm'],{env:{CAVE_GATEWAY_URL:f.url}});
 assert.equal(json.code,0,json.stdout);
 assert.deepEqual(json.json().map(m=>m.id),['z-ai/glm-5.3']);
 assert.equal(f.seen[0].headers.authorization,undefined,'no credential goes to the gateway without a key');
 const screen=await f.run(['models','--gateway',f.url,'--format','table'],{env:{CAVE_API_KEY:'cave_gateway_key'}});
 assert.equal(screen.stdout.split('\n')[1].replace(/\s+/g,' '),'z-ai/glm-5.3 deepinfra, fireworks $0.95 $3.40 200k');
 assert.equal(f.seen[1].headers.authorization,'Bearer cave_gateway_key');
 const bad=await f.run(['models','--gateway','ftp://example.com']);
 assert.equal(bad.code,2);
 // app.caveman.so resolves to gateway.caveman.so just like api.caveman.so.
 const {models:runModels}=await import('../bin/credits.mjs');
 for(const baseURL of ['https://api.caveman.so','https://app.caveman.so']){
  let requested='';
  let captured='';
  const code=await runModels(['--format','json'],{
   context:async()=>({baseURL}),
   out:chunk=>{captured+=chunk;},
   fetch:async url=>{requested=url;return new Response(JSON.stringify(list),{status:200,headers:{'content-type':'application/json'}});},
  });
  assert.equal(code,0,captured);
  assert.equal(requested,'https://gateway.caveman.so/v1/models');
 }
});
