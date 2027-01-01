// install.sh against a release served here: a stand-in archive of the real
// shape, so what is tested is the script and not a 45 MB download.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {execFile,execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,existsSync,readdirSync,readlinkSync,symlinkSync,chmodSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const script=fileURLToPath(new URL('../../../install.sh',import.meta.url));
const unix=process.platform==='darwin'||process.platform==='linux';
const target=`${process.platform}-${process.arch}`;

function archive(version,files={}){
 const root=mkdtempSync(join(tmpdir(),'cvm-release-')),cvm=join(root,'cvm');
 for(const [path,text] of Object.entries({'bin/cvm':`#!/bin/sh\necho ${version}\n`,'cli/install.sh':'#!/bin/sh\n',...files})){
  if(text===null)continue;
  mkdirSync(join(cvm,path,'..'),{recursive:true});writeFileSync(join(cvm,path),text);chmodSync(join(cvm,path),0o755);
 }
 execFileSync('tar',['-czf',join(root,'a.tgz'),'-C',root,'cvm'],{env:{...process.env,COPYFILE_DISABLE:'1'}});
 return readFileSync(join(root,'a.tgz'));
}
async function setup(t){
 const releases=new Map(),seen=[];
 const publish=(at,bytes,{sum=createHash('sha256').update(bytes).digest('hex'),name=`cvm-${target}.tar.gz`}={})=>{
  releases.set(`/${at}/cvm-${target}.tar.gz`,bytes);releases.set(`/${at}/cvm-SHA256SUMS`,`${sum}  ${name}\n`);
 };
 const server=createServer((req,res)=>{seen.push(req.url);const body=releases.get(req.url);res.writeHead(body===undefined?404:200);res.end(body);});
 await new Promise(done=>server.listen(0,'127.0.0.1',done));t.after(()=>server.close());
 const home=mkdtempSync(join(tmpdir(),'cvm-home-'));
 const run=(env={},args=[])=>new Promise(done=>execFile('/bin/sh',[script,...args],{env:{HOME:home,SHELL:'/bin/zsh',PATH:'/usr/bin:/bin:/usr/sbin:/sbin',CVM_RELEASES_URL:`http://127.0.0.1:${server.address().port}`,...env}},(error,stdout,stderr)=>done({code:error?.code??0,stdout,stderr})));
 return {publish,run,home,seen,dir:join(home,'.caveman','cvm'),link:join(home,'.local','bin','cvm')};
}

test('installs, links and puts cvm on the PATH once; a second run replaces it with the newer version',{skip:!unix},async t=>{
 const f=await setup(t);f.publish('latest/download',archive('2.1.0'));
 const first=await f.run();
 assert.equal(first.code,0,first.stderr);
 assert.match(first.stdout,/Installed cvm 2\.1\.0/);assert.match(first.stdout,/cvm signup/);
 assert.equal(readlinkSync(f.link),join(f.dir,'bin','cvm'));
 assert.equal(execFileSync(f.link,{encoding:'utf8'}),'2.1.0\n');
 f.publish('latest/download',archive('2.2.0'));
 const second=await f.run();
 assert.equal(second.code,0,second.stderr);
 assert.equal(execFileSync(f.link,{encoding:'utf8'}),'2.2.0\n');
 assert.equal(readFileSync(join(f.home,'.zshrc'),'utf8').split('export PATH=').length,2);
 assert.deepEqual(readdirSync(join(f.home,'.caveman')),['cvm'],'nothing of the download is left');
});

test('CVM_VERSION fetches that release, and CVM_NO_MODIFY_PATH leaves the startup file alone',{skip:!unix},async t=>{
 const f=await setup(t);f.publish('download/v2.0.9',archive('2.0.9'));
 const result=await f.run({CVM_VERSION:'v2.0.9',CVM_NO_MODIFY_PATH:'1'});
 assert.equal(result.code,0,result.stderr);
 assert.ok(f.seen.every(path=>path.startsWith('/download/v2.0.9/')));
 assert.ok(!existsSync(join(f.home,'.zshrc')));assert.match(result.stdout,/export PATH=/);
 assert.equal((await f.run({CVM_VERSION:'../x'})).code,1);
});

test('a wrong, missing or unreadable download changes nothing',{skip:!unix},async t=>{
 const f=await setup(t);f.publish('latest/download',archive('2.1.0'));
 assert.equal((await f.run()).code,0);
 const kept=async(message)=>{
  const result=await f.run();
  assert.equal(result.code,1);assert.match(result.stderr,message);
  assert.equal(execFileSync(f.link,{encoding:'utf8'}),'2.1.0\n');assert.deepEqual(readdirSync(join(f.home,'.caveman')),['cvm']);
 };
 f.publish('latest/download',archive('6.6.6'),{sum:'0'.repeat(64)});await kept(/checksum .* does not match/);
 f.publish('latest/download',archive('6.6.6'),{name:'other.tar.gz'});await kept(/lists no checksum/);
 f.publish('latest/download',archive('6.6.6',{'cli/install.sh':null}));await kept(/is not a cvm build/);
 f.publish('latest/download',archive('6.6.6',{'bin/cvm':'#!/bin/sh\nexit 9\n'}));await kept(/does not run here/);
});

test('an upgrade stopped between the old cvm and the new one leaves the old one',{skip:!unix},async t=>{
 const f=await setup(t);f.publish('latest/download',archive('2.1.0'));
 assert.equal((await f.run()).code,0);
 // A mv that stops the installer as it puts the new cvm in place.
 const tools=mkdtempSync(join(tmpdir(),'cvm-tools-'));
 writeFileSync(join(tools,'mv'),'#!/bin/sh\ncase "$1" in */new) kill -TERM $PPID; exit 1 ;; esac\nexec /bin/mv "$@"\n');chmodSync(join(tools,'mv'),0o755);
 f.publish('latest/download',archive('2.2.0'));
 const stopped=await f.run({PATH:`${tools}:/usr/bin:/bin:/usr/sbin:/sbin`});
 assert.notEqual(stopped.code,0);
 assert.equal(execFileSync(f.link,{encoding:'utf8'}),'2.1.0\n');assert.deepEqual(readdirSync(join(f.home,'.caveman')),['cvm']);
});

test('it neither replaces nor removes what it did not make',{skip:!unix},async t=>{
 const f=await setup(t);f.publish('latest/download',archive('2.1.0'));
 mkdirSync(f.dir,{recursive:true});writeFileSync(join(f.dir,'mine'),'keep');
 const refused=await f.run();
 assert.equal(refused.code,1);assert.match(refused.stderr,/is not a cvm install/);
 assert.equal((await f.run({},['--uninstall'])).code,0);
 assert.equal(readFileSync(join(f.dir,'mine'),'utf8'),'keep');
 const other=join(f.home,'elsewhere');
 mkdirSync(join(f.home,'.local','bin'),{recursive:true});writeFileSync(f.link,'someone else\'s');
 const taken=await f.run({CVM_INSTALL_DIR:other});
 assert.equal(taken.code,1);assert.match(taken.stderr,/is another file/);
 assert.equal(readFileSync(f.link,'utf8'),'someone else\'s');
});

test('--uninstall removes cvm and its link, keeps the sign-in, and follows a home with two names',{skip:!unix},async t=>{
 const f=await setup(t);f.publish('latest/download',archive('2.1.0'));
 const alias=join(mkdtempSync(join(tmpdir(),'cvm-alias-')),'home');symlinkSync(f.home,alias);
 assert.equal((await f.run({HOME:alias})).code,0);
 writeFileSync(join(f.home,'.caveman','cloud.json'),'{}');
 const gone=await f.run({},['--uninstall']);
 assert.equal(gone.code,0,gone.stderr);
 assert.deepEqual(readdirSync(join(f.home,'.caveman')),['cloud.json']);
 assert.deepEqual(readdirSync(join(f.home,'.local','bin')),[]);
});
