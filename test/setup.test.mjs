import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { engineChoice, createSetup, initCatalog, writeConfig, runtime, installEngine } from '../setup.mjs';
import { checkOrigin, findPortable, freeBytes, recommendation, localPath, GiB } from '../setup-system.mjs';
import { listenLocal } from '../local-http.mjs';

const machine={windows:true,gpus:[{mib:8151,driver:'600.00',compute:12}]};
const root=resolve(import.meta.dirname,'..');
function fixture(t) {
  const appRoot=mkdtempSync(join(tmpdir(),'aigc 安装 '));
  t.after(()=>rmSync(appRoot,{recursive:true,force:true}));
  const put=(name,value='')=>{
    const path=join(appRoot,name);
    mkdirSync(dirname(path),{recursive:true});writeFileSync(path,value);return path;
  };
  const portable=join(appRoot,'engine','ComfyUI_windows_portable');
  const comfy=join(portable,'ComfyUI');
  put('engine/ComfyUI_windows_portable/ComfyUI/main.py');
  put('engine/ComfyUI_windows_portable/python_embeded/python.exe');
  for (const path of ['config.example.json','library/catalog.example.json','public/setup.html','public/setup.js','public/manager.css']) {
    copyFileSync(join(root,path),put(path));
  }
  return {appRoot,put,portable,comfy};
}
async function harness(t,options={}) {
  const f=fixture(t);
  const {appRoot,put,comfy}=f;
  const calls=[];
  const server=createSetup({appRoot,detect:async()=>machine,
    readBody:async req=>{let input='';for await (const c of req) input+=c;return Buffer.from(input);},
    send:(res,code,data)=>{res.writeHead(code,{'Content-Type':'application/json'});res.end(JSON.stringify(data));},
    inspect:async()=>({python:'3.13',missing:[]}),
    install:async()=>{calls.push('install');return comfy;},
    boot:async(path,configPath)=>{
      calls.push('boot');
      assert.equal(path,appRoot);
      assert.equal(JSON.parse(readFileSync(configPath,'utf8')).comfyRoot,comfy);
      put('data/comfy-server.json',JSON.stringify({URL:'http://127.0.0.1:18194',Status:'Ready'}));
    },
    activate:async cfg=>{calls.push('activate');return 'http://127.0.0.1:'+cfg.port;},
    ...options});
  const url=await listenLocal(server);
  t.after(()=>server.close());
  const post=async (action,data={},headers={})=>fetch(url+'/api/setup/'+action,{method:'POST',headers:{
    'Content-Type':'application/json','X-AIGC-Local':'1',...headers},body:JSON.stringify(data)});
  const status=async()=> (await fetch(url+'/api/setup/status')).json();
  const finish=async()=>{
    for(let i=0;i<100;i++){const s=await status();if(['done','error'].includes(s.phase))return s;await delay(5);}
    assert.fail('setup never finished');
  };
  return {...f,calls,server,url,post,status,finish};
}
test('GPU options, driver limits and disk totals are checked before selecting an engine',()=>{
  for (const [mib,plan] of [[0,''],[2048,''],[4096,'light'],[6144,'light'],[8151,'drama'],[12287,'detail'],[16384,'cinema'],[24576,'cinema']])
    assert.equal(recommendation(mib).plan,plan);
  assert.ok(freeBytes(tmpdir())>0 && GiB===1073741824);
  assert.equal(engineChoice(machine),runtime.standard);
  assert.equal(engineChoice({windows:true,gpus:[{compute:7,driver:'580.01'}]}),runtime.legacy);
  assert.throws(()=>engineChoice({windows:true,gpus:[]}),/NVIDIA/);
  assert.throws(()=>engineChoice({windows:true,gpus:[{compute:12,driver:'570.01'}]}),/驱动/);
  assert.throws(()=>engineChoice({windows:true,gpus:[{}]}),/驱动/);
  for(const asset of Object.values(runtime)){
    assert.match(asset.github,/^https:\/\/github\.com\/(Comfy-Org\/ComfyUI|ip7z\/7zip)\/releases\/download\//);
    assert.match(asset.sha256,/^[0-9a-f]{64}$/);
  }
});
test('portable structure detection, path restrictions and protection of existing installations',async t=>{
  const {appRoot,portable,comfy}=fixture(t);
  for (const p of [dirname(portable),portable,comfy]) assert.equal(findPortable(p),comfy);
  assert.equal(localPath('"'+appRoot+'"'),appRoot);
  for (const p of [null,'../relative','//remote/share','\\\\server\\folder','http://remote.test/','no\0name'])
    assert.throws(()=>localPath(p));
  await assert.rejects(installEngine(dirname(portable),machine),/已有/);
  rmSync(join(portable,'python_embeded/python.exe'));
  assert.equal(findPortable(portable),null);
});
test('setup only initializes missing config and library once',t=>{
  const {appRoot,put}=fixture(t);
  const catalog=put('library/catalog.json','["original"]');
  initCatalog(appRoot);
  writeConfig(appRoot,{instance:1});
  assert.throws(()=>writeConfig(appRoot,{instance:2}),/不会覆盖/);
  assert.equal(JSON.parse(readFileSync(join(appRoot,'config.json'),'utf8')).instance,1);
  assert.equal(readFileSync(catalog,'utf8'),'["original"]');
});
test('setup rejects foreign origins, forms and cross-site requests',async t=>{
  const {url,post,calls}=await harness(t);
  for (const headers of [{origin:'https://other.test'},{'X-AIGC-Local':'0'},{'Content-Type':'text/plain'}])
    assert.equal((await post('start',{},headers)).status,403);
  for(const headers of [{host:'other.test:8080'},{host:'localhost:8080','sec-fetch-site':'cross-site'}])
    assert.throws(()=>checkOrigin({method:'GET',headers,url:'/'}),/本机/);
  assert.equal((await fetch(url+'/config.example.json')).status,404);
  assert.equal((await fetch(url+'/api/setup/start')).status,404);
  assert.equal((await fetch(url)).headers.get('x-frame-options'),'DENY');
  assert.deepEqual(calls,[]);
});
for (const mode of ['existing','new']) test('wizard '+mode+' creates config only after boot and never starts a model download',async t=>{
  const {url,appRoot,portable,comfy,post,finish,calls}=await harness(t);
  const id=await (await fetch(url+'/api/identity')).json();
  assert.equal(id.setup,true);
  assert.equal((await (await fetch(url+'/api/setup/detect')).json()).engine.name,runtime.standard.name);
  assert.equal((await post('start',{path:portable,mode})).status,202);
  const result=await finish();
  assert.equal(result.phase,'done',result.message);
  assert.deepEqual(calls,mode==='new'?['install','boot','activate']:['boot','activate']);
  const config=JSON.parse(readFileSync(join(appRoot,'config.json'),'utf8'));
  assert.equal(config.comfyRoot,comfy);
  assert.equal(config.comfyUrl,'http://127.0.0.1:18194');
  assert.ok(existsSync(join(appRoot,'library/catalog.json')));
  assert.ok(!existsSync(join(appRoot,'data/setup-pending.json')));
  assert.ok(!existsSync(join(appRoot,'data/model-transfers.json')));
  assert.equal((await post('start',{path:portable,mode})).status,404);
});
test('resetting setup cannot accidentally rebind existing project history',async t=>{
  const {post,finish,portable,put,calls}=await harness(t);
  put('data/state.json','{}');
  await post('start',{path:portable,mode:'existing'});
  assert.match((await finish()).message,/原 config/);
  assert.deepEqual(calls,[]);
});
test('unready engine cannot persist a broken config, retry with an existing environment succeeds',async t=>{
  const f=await harness(t,{boot:async()=>{}});
  await f.post('start',{path:f.portable,mode:'existing'});
  const result=await f.finish();
  assert.equal(result.phase,'error');
  assert.equal(result.root,f.comfy);
  assert.ok(!existsSync(join(f.appRoot,'config.json')));
  assert.ok(!existsSync(join(f.appRoot,'data/setup-pending.json')));
  f.put('data/comfy-server.json',JSON.stringify({URL:'http://127.0.0.1:18199',Status:'Ready'}));
  await f.post('start',{path:f.comfy,mode:'existing'});
  assert.equal((await f.finish()).phase,'done');
});
test('a second setup cannot race the first, pause stops only a pending engine download',async t=>{
  const f=await harness(t,{install:async(path,machine,signal,update)=>{
    update({phase:'download'});
    await delay(3000,null,{signal});
  }});
  const opts={mode:'new',path:f.appRoot};
  assert.equal((await f.post('start',opts)).status,202);
  assert.equal((await f.post('start',opts)).status,409);
  assert.ok((await f.post('pause')).ok);
  assert.match((await f.finish()).message,/已暂停/);
  assert.ok(!existsSync(join(f.appRoot,'config.json')));
});
test('listen retries a busy port and stays on loopback',async t=>{
  const a=createServer(),b=createServer();
  t.after(()=>{a.close();b.close();});
  await listenLocal(a);
  const url=new URL(await listenLocal(b,a.address().port));
  assert.equal(url.hostname,'127.0.0.1');
  assert.notEqual(Number(url.port),a.address().port);
});
