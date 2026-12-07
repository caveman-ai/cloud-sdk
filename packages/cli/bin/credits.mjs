// `cvm credits`, `cvm keys create` and `cvm models`: the organization's one
// balance that pays for every provider the gateway sells, a gateway key that
// pays from it, and the models it reaches. Each is a thin client of the
// control API (/api/v1/credits*, /api/v1/projects/{id}/keys) or the gateway
// (GET /v1/models), signed in as cvm always is.
//
// Buying never happens here: `cvm credits buy` prints a Stripe Checkout link
// for a person to open and pay. A person's coding agent may run every verb;
// the money moves only when a person pays the link or saves a card.
import {parseArgs} from 'node:util';
import {CloudClient,CloudError,inertJSON} from '../dist/cloud-client.mjs';
import {formatOf} from './agent-build.mjs';
import {clean,failure,table} from './deploy.mjs';

const own=(code,message,exit)=>Object.assign(new CloudError(code,message,exit),{local:true});
const usage=message=>own('cave_usage',message,2);
const one=text=>clean(text).replace(/\s+/g,' ').trim();
const UUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const USD=1_000_000;
const PAYS=['byok','credits','byok_then_credits'];
const PERIODS=['daily','weekly','monthly','total'];

// dollars reads "25" or "25.50" as micro-dollars; whole demands whole dollars.
function dollars(value,flag,{whole=false}={}){
 const text=String(value??'').trim().replace(/^\$/,'');
 if(!(whole?/^\d{1,7}$/:/^\d{1,7}(\.\d{1,2})?$/).test(text))throw usage(`${flag} is an amount in dollars${whole?' (whole dollars)':', such as 25 or 25.50'}, not ${one(value)||'nothing'}.`);
 const [units,cents='']=text.split('.');
 return Number(units)*USD+Number((cents+'00').slice(0,2))*10_000;
}
// money writes micro-dollars as $1,284.37.
export function money(micros){
 if(typeof micros!=='number'||!Number.isFinite(micros))return '-';
 const sign=micros<0?'-':'',cents=Math.round(Math.abs(micros)/10_000);
 const units=String(Math.floor(cents/100)).replace(/\B(?=(\d{3})+(?!\d))/g,',');
 return `${sign}$${units}.${String(cents%100).padStart(2,'0')}`;
}
const client=async context=>new CloudClient({...await context(),timeout:30000});

// ---- cvm credits ----------------------------------------------------------------
function creditsTable(v){
 if(!v.available)return 'Credits are not sold on this Caveman Cloud.\n';
 const a=v.auto_reload??{},rows=[
  ['balance',`${money(v.balance_micros)}${v.held_micros?` (${money(v.held_micros)} held by calls in flight)`:''}`],
  ['spend',`${money(v.spend?.month_micros)} this month, ${money(v.spend?.last_7_days_micros)} in the last 7 days`],
  ['runway',typeof v.runway_days==='number'?`${v.runway_days} days at the last 7 days' pace`:'no spend in the last 7 days'],
  ['autopay',a.enabled?`on: adds ${money(a.amount_micros)} when below ${money(a.below_micros)}, up to ${money(a.monthly_limit_micros)} a month (${money(a.reloaded_this_month_micros)} this month)`:'off'],
 ];
 if(a.paused_reason)rows.push(['paused',one(a.paused_reason)+(a.confirm_url?`: confirm the payment at ${one(a.confirm_url)}`:'')]);
 if(a.card)rows.push(['card',`${one(a.card.brand)} ending ${one(a.card.last4)}`]);
 else if(a.enabled)rows.push(['card','none saved: cvm credits card prints a link to save one']);
 rows.push(['ceiling',`${money(a.ceiling_micros)} a month${a.next_ceiling_micros?`; ${money(a.next_ceiling_micros)} ${one(a.next_ceiling_after)}`:''}`]);
 const p=v.purchase??{};
 rows.push(['buy',`${money(p.min_micros)} to ${money(p.max_micros)} at a time, plus a card fee of ${(p.card_fee?.percent_bps??0)/100}% + ${money(p.card_fee?.fixed_micros)}: cvm credits buy USD`]);
 rows.push(['alert',v.low_balance_alert_micros?`emails owners and billing below ${money(v.low_balance_alert_micros)}`:'off']);
 return table(rows);
}

async function show(c){
 const v=await (await client(c.context)).request('/api/v1/credits');
 c.out(c.format==='table'?creditsTable(v):inertJSON(v)+'\n');
}

async function buy(c){
 const amount=dollars(c.args[0],'The amount');
 const answer=await (await client(c.context)).request('/api/v1/credits/checkout',{body:{amount_micros:amount}});
 if(typeof answer?.url!=='string'||!/^https:\/\//.test(answer.url))throw own('cave_invalid_response','Caveman Cloud answered without a Checkout link.',6);
 if(c.format!=='table'){c.out(inertJSON({schema_version:1,ok:true,status:'checkout',url:answer.url,amount_micros:answer.amount_micros,fee_micros:answer.fee_micros,total_micros:answer.total_micros})+'\n');return;}
 c.out(table([['credits',money(answer.amount_micros)],['card fee',money(answer.fee_micros)],['total',`${money(answer.total_micros)} (plus tax, if any, shown at checkout)`],['pay',one(answer.url)]])+'Open the link to pay. Nothing is charged until you do.\n');
}

async function auto(c){
 const v=c.values;
 let body;
 if(v.off){
  if(v.below!==undefined||v.add!==undefined||v.monthly!==undefined)throw usage('--off turns automatic reload off; give it alone.');
  body={enabled:false};
 }else{
  if(v.below===undefined&&v.add===undefined&&v.monthly===undefined)throw usage('Say how it reloads: cvm credits auto --below USD --add USD --monthly USD, or --off.');
  body={enabled:true,...(v.below!==undefined?{below_micros:dollars(v.below,'--below')}:{}),...(v.add!==undefined?{amount_micros:dollars(v.add,'--add',{whole:true})}:{}),...(v.monthly!==undefined?{monthly_limit_micros:dollars(v.monthly,'--monthly',{whole:true})}:{})};
 }
 const a=await (await client(c.context)).request('/api/v1/credits/auto',{method:'PUT',body});
 if(c.format!=='table'){c.out(inertJSON(a)+'\n');return;}
 c.out(a.enabled
  ?table([['autopay',`on: adds ${money(a.amount_micros)} when below ${money(a.below_micros)}, up to ${money(a.monthly_limit_micros)} a month`],['card',a.card?`${one(a.card.brand)} ending ${one(a.card.last4)}`:'none saved: cvm credits card prints a link to save one']])
  :'autopay  off\n');
}

async function card(c){
 const answer=await (await client(c.context)).request('/api/v1/credits/auto/card',{body:{}});
 if(typeof answer?.url!=='string'||!/^https:\/\//.test(answer.url))throw own('cave_invalid_response','Caveman Cloud answered without a link.',6);
 c.out(c.format==='table'?`Open the link to save the card automatic reload charges: ${one(answer.url)}\n`:inertJSON({schema_version:1,ok:true,status:'card_setup',url:answer.url})+'\n');
}

const VERBS={
 show:{usage:'cvm credits',summary:'The balance, this month\'s and the last 7 days\' spend, how long it lasts, automatic reload and what one purchase may be.',args:[0,0],run:show},
 buy:{usage:'cvm credits buy USD',summary:'Print a Stripe Checkout link for USD of credits (from $10) plus the card fee, for a person to open and pay. Nothing is charged until they do.',args:[1,1],run:buy},
 auto:{usage:'cvm credits auto --below USD --add USD --monthly USD | --off',summary:'Automatic reload: add --add (whole dollars, from $10) whenever the balance falls below --below, at most --monthly a month; --off stops it. It charges the card cvm credits card saves.',flags:['below','add','monthly','off'],args:[0,0],run:auto},
 card:{usage:'cvm credits card',summary:'Print a link where a person saves the card automatic reload charges.',args:[0,0],run:card},
};
for(const spec of Object.values(VERBS))spec.flags??=[];
const text={type:'string'},flag={type:'boolean'};
const OPTIONS={below:text,add:text,monthly:text,off:flag,json:flag,format:text,help:{...flag,short:'h'}};
const NOTES=['One balance pays for every provider the gateway sells (at the provider\'s list price), Cloud computers and drives. Your own provider keys pay first where a key says so (cvm keys create --pays, or cvm keys pays for a key you have).','Reading needs a role that reads billing; buying and automatic reload need one that writes it. Output is a table on a terminal and JSON when piped (--format json|table, or --json).'];

function help(verb,format){
 if(verb)return inertJSON({usage:VERBS[verb].usage,summary:VERBS[verb].summary},format==='table'?2:undefined)+'\n';
 const summary='Credits: your organization\'s balance for models on every provider, computers and drives.';
 if(format!=='table')return inertJSON({usage:'cvm credits [buy USD | auto ... | card] [--format json|table]',summary,commands:Object.entries(VERBS).map(([name,v])=>({verb:name,usage:v.usage,summary:v.summary})),notes:NOTES})+'\n';
 return `${summary}\n\n${Object.values(VERBS).map(v=>`  ${v.usage}\n      ${v.summary}`).join('\n')}\n\n${NOTES.join('\n')}\n`;
}

function printFailed(out,format,raw,what){
 const error=failure(raw,what);
 out(format==='table'?`failed   ${error.code}: ${error.message}\n`:inertJSON({schema_version:1,ok:false,status:'failed',error:{code:error.code,message:error.message}})+'\n');
 return error.exitCode;
}

function parse(argv,options,family){
 try{return parseArgs({args:argv,strict:true,allowPositionals:true,options});}
 catch(error){throw usage(`${error.message} See cvm ${family} --help.`);}
}
function formatFrom(values){
 if(values.json&&values.format!==undefined&&values.format!=='json')throw usage('--json is --format json: give one of them.');
 return formatOf(values.json?{...values,format:'json'}:values);
}

// credits runs one cvm credits command; a test replaces where output goes.
export async function credits(argv,{context,out=chunk=>process.stdout.write(chunk)}={}){
 let format=process.stdout.isTTY?'table':'json';
 try{
  const {values,positionals}=parse(argv,OPTIONS,'credits');
  format=formatFrom(values);
  const [given,...args]=positionals,verb=given??'show';
  if(!Object.hasOwn(VERBS,verb))throw usage(`Unknown credits command ${one(verb).slice(0,40)}. See cvm credits --help.`);
  if(values.help){out(help(given,format));return 0;}
  const spec=VERBS[verb];
  for(const key of Object.keys(values))if(!['format','json','help'].includes(key)&&!spec.flags.includes(key))throw usage(`--${key} is not for cvm credits ${verb}. Use ${spec.usage}.`);
  if(args.length<spec.args[0]||args.length>spec.args[1])throw usage(`Use ${spec.usage}.`);
  await spec.run({context,out,format,values,args});
  return 0;
 }catch(error){return printFailed(out,format,error,'The credits request');}
}

// ---- cvm keys create --------------------------------------------------------------
const KEYS_USAGE='cvm keys create NAME [--project UUID] [--pays byok|credits|byok_then_credits] [--limit USD/daily|weekly|monthly|total]';

// keysCreate mints a gateway key in a project and prints its secret once.
// --pays says how its calls pay (the default: own keys first and credits
// after, where credits are sold and your role may let a key spend them);
// --limit is its credit limit, the key's budget, counted at list price.
export async function keysCreate(argv,{context,out=chunk=>process.stdout.write(chunk)}={}){
 let format=process.stdout.isTTY?'table':'json';
 try{
  const {values,positionals}=parse(argv,{project:text,pays:text,limit:text,json:flag,format:text,help:{...flag,short:'h'}},'keys create');
  format=formatFrom(values);
  if(values.help){out(inertJSON({usage:KEYS_USAGE,summary:'Mint a gateway key and print its secret once. --pays: byok (your own provider keys), credits (your organization\'s credits) or byok_then_credits (own keys first, credits for every other provider). --limit: what the key may spend a day, week, month or in total, at list price.'},format==='table'?2:undefined)+'\n');return 0;}
  if(positionals.length!==1)throw usage(`Use ${KEYS_USAGE}.`);
  const name=positionals[0];
  if(!/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,99}$/.test(name))throw usage('A key\'s name is 1 to 100 letters, digits, spaces, ., _ or -, a letter or digit first.');
  if(values.pays!==undefined&&!PAYS.includes(values.pays))throw usage(`--pays is byok, credits or byok_then_credits, not ${one(values.pays)}.`);
  const body={name,...(values.pays!==undefined?{pays:values.pays}:{})};
  if(values.limit!==undefined){
   const [amount,period='monthly',...rest]=String(values.limit).split('/');
   if(rest.length||!PERIODS.includes(period))throw usage('--limit is USD/daily, USD/weekly, USD/monthly or USD/total, such as 25/monthly.');
   body.budget_usd=dollars(amount,'--limit')/USD;
   body.budget_period=period;
  }
  const ctx=await context();
  const project=values.project??ctx.projectId;
  if(!UUID.test(project??''))throw usage('Name the project: --project UUID (or cvm setup picks one).');
  const key=await new CloudClient({...ctx,timeout:30000}).request(`/api/v1/projects/${encodeURIComponent(project)}/keys`,{body});
  if(format!=='table'){out(inertJSON({schema_version:1,ok:true,status:'created',key})+'\n');return 0;}
  const limit=key.budget_usd>0?`${money(Math.round(key.budget_usd*USD))} ${one(key.budget_period)}`:'none';
  out(table([['created',`${one(key.name)} (${one(key.id)})`],['key',`${one(key.full_key)}  (shown once: store it now)`],['pays',one(key.pays??'byok')],['limit',limit]]));
  return 0;
 }catch(error){return printFailed(out,format,error,'Creating the key');}
}

// ---- cvm keys pays -----------------------------------------------------------------
const KEYS_PAYS_USAGE='cvm keys pays KEY_ID byok|credits|byok_then_credits [--project UUID]';

// keysPays changes how an existing gateway key pays, keeping its secret: a key
// minted before credits were sold, or one turned back to your own keys. A key
// Caveman Code minted keeps its way of paying; the server says so.
export async function keysPays(argv,{context,out=chunk=>process.stdout.write(chunk)}={}){
 let format=process.stdout.isTTY?'table':'json';
 try{
  const {values,positionals}=parse(argv,{project:text,json:flag,format:text,help:{...flag,short:'h'}},'keys pays');
  format=formatFrom(values);
  if(values.help){out(inertJSON({usage:KEYS_PAYS_USAGE,summary:'Change how an existing gateway key pays, keeping its secret: byok (your own provider keys), credits (your organization\'s credits) or byok_then_credits (own keys first, credits for every other provider).'},format==='table'?2:undefined)+'\n');return 0;}
  if(positionals.length!==2)throw usage(`Use ${KEYS_PAYS_USAGE}.`);
  const [keyID,pays]=positionals;
  if(!UUID.test(keyID))throw usage('KEY_ID is the key\'s id, a UUID (the console\'s Keys table shows it).');
  if(!PAYS.includes(pays))throw usage(`A key pays with byok, credits or byok_then_credits, not ${one(pays)}.`);
  const ctx=await context();
  const project=values.project??ctx.projectId;
  if(!UUID.test(project??''))throw usage('Name the project: --project UUID (or cvm setup picks one).');
  const key=await new CloudClient({...ctx,timeout:30000}).request(`/api/v1/projects/${encodeURIComponent(project)}/keys/${encodeURIComponent(keyID)}`,{method:'PATCH',body:{pays}});
  if(format!=='table'){out(inertJSON({schema_version:1,ok:true,status:'updated',key})+'\n');return 0;}
  out(table([['updated',`${one(key.name)} (${one(key.id)})`],['pays',one(key.pays??pays)]]));
  return 0;
 }catch(error){return printFailed(out,format,error,'Changing how the key pays');}
}

// ---- cvm models ---------------------------------------------------------------------
const MODELS_USAGE='cvm models [QUERY] [--gateway URL] [--format json|table]';

// gatewayOf is where GET /v1/models is read: --gateway, CAVE_GATEWAY_URL, or
// the gateway beside the signed-in Cloud (api.HOST and app.HOST serve gateway.HOST).
function gatewayOf(flag,baseURL){
 const given=flag??process.env.CAVE_GATEWAY_URL;
 let url;
 try{url=new URL(given??baseURL??'');}catch{throw usage('Name the gateway: --gateway URL, or set CAVE_GATEWAY_URL.');}
 if(given===undefined){
  if(url.hostname.startsWith('api.'))url.hostname='gateway.'+url.hostname.slice(4);
  else if(url.hostname.startsWith('app.'))url.hostname='gateway.'+url.hostname.slice(4);
  else throw usage('Name the gateway: --gateway URL, or set CAVE_GATEWAY_URL.');
 }
 const loopback=['localhost','127.0.0.1','[::1]'].includes(url.hostname);
 if(!(url.protocol==='https:'||url.protocol==='http:'&&loopback)||url.username||url.password||url.search||url.hash||url.pathname!=='/'&&url.pathname!=='')throw usage('The gateway is an https:// origin (http:// on this machine), with no path, credentials, query or fragment.');
 return url.origin;
}

const price=p=>p===undefined||p===null||p===''?'-':`$${one(p)}`;
const shortCount=n=>typeof n!=='number'?'-':n>=1_000_000?`${n/1_000_000}M`:n>=1000?`${Math.round(n/1000)}k`:String(n);

// models lists the models the gateway sells: each slug, its providers, the
// cheapest endpoint's price per million tokens and its context. A query
// keeps the models whose id or name contains it. With CAVE_API_KEY set (a
// gateway key), each endpoint also says whether that key could use it.
export async function models(argv,{context,out=chunk=>process.stdout.write(chunk),fetch=globalThis.fetch}={}){
 let format=process.stdout.isTTY?'table':'json';
 try{
  const {values,positionals}=parse(argv,{gateway:text,json:flag,format:text,help:{...flag,short:'h'}},'models');
  format=formatFrom(values);
  if(values.help){out(inertJSON({usage:MODELS_USAGE,summary:'The models the gateway sells, by slug (maker/model): providers, the cheapest price per million tokens and context. QUERY keeps the ones whose id or name contains it.'},format==='table'?2:undefined)+'\n');return 0;}
  if(positionals.length>1)throw usage(`Use ${MODELS_USAGE}.`);
  const query=(positionals[0]??'').toLowerCase();
  let baseURL;
  if(values.gateway===undefined&&process.env.CAVE_GATEWAY_URL===undefined)({baseURL}=await context());
  const gateway=gatewayOf(values.gateway,baseURL);
  const headers={accept:'application/json'};
  if(process.env.CAVE_API_KEY)headers.authorization=`Bearer ${process.env.CAVE_API_KEY}`;
  let response;
  try{response=await fetch(`${gateway}/v1/models`,{headers,redirect:'error',signal:AbortSignal.timeout(30000)});}
  catch{throw own('cave_network_error','Could not reach the gateway.',1);}
  let answer;
  try{answer=await response.json();}catch{throw own('cave_invalid_response','The gateway answered with something that is not JSON.',6);}
  if(!response.ok)throw own(typeof answer?.error?.code==='string'?answer.error.code:'cave_request_failed',`The gateway refused the model list (HTTP ${response.status}).`,1);
  if(!Array.isArray(answer?.data))throw own('cave_invalid_response','The gateway answered without a list of models.',6);
  const listed=answer.data.filter(m=>!query||String(m?.id??'').toLowerCase().includes(query)||String(m?.name??'').toLowerCase().includes(query));
  if(format!=='table'){out(inertJSON(listed)+'\n');return 0;}
  if(!listed.length){out(query?`No model matches ${one(query)}.\n`:'The gateway sells no models yet.\n');return 0;}
  out(table([['MODEL','PROVIDERS','PROMPT $/M','COMPLETION $/M','CONTEXT'],...listed.map(m=>{
   const endpoints=Array.isArray(m.endpoints)?m.endpoints:[];
   return [one(m.id),endpoints.map(e=>one(e?.provider)).filter(Boolean).join(', ')||'-',price(m.pricing?.prompt),price(m.pricing?.completion),shortCount(m.context_length)];
  })]));
  return 0;
 }catch(error){return printFailed(out,format,error,'Reading the models');}
}
