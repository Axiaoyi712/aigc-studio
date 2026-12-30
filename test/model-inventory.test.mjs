import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, statSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { catalog, featureGraphs, inventory, matches, scanPaths, resolveModels, fileIds, pathStamp } from '../model-inventory.mjs';
import { importWeight, shareModels, createManager } from '../model-manager.mjs';
import { checkGraph } from '../workflows.mjs';

const hash=s=>createHash('sha256').update(s).digest('hex');
function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'studio-library-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const comfyRoot=join(root,'ComfyUI');
  const models=join(comfyRoot,'models');
  mkdirSync(models,{recursive:true});
  const put=(path,value='1234')=>{mkdirSync(dirname(path),{recursive:true});writeFileSync(path,value);return path;};
  return {config:{comfyRoot},models,root,put};
}
const small={file:'vae/model.safetensors',bytes:4,sha256:hash('1234')};
const example={class_type:'VAELoader',inputs:{vae_name:'model.safetensors'}};
const infoWith=(...options)=>({VAELoader:{input:{required:{vae_name:[options]}}}});
const graphs=await featureGraphs();

test('each registered weight belongs to a supported workflow and has a pinned digest and trusted source',()=>{
  assert.equal(graphs.length,12);
  assert.deepEqual(new Set(graphs.flatMap(p=>p.files)),new Set(Object.keys(catalog)));
  for(const row of Object.values(catalog)) {
    assert.match(row.file,/^(vae|loras|diffusion_models|text_encoders|upscale_models)\/[\w.-]+\.(safetensors|pth)$/);
    assert.ok(row.bytes>0 && Number.isSafeInteger(row.bytes));
    assert.match(row.sha256,/^[a-f0-9]{64}$/);
    assert.ok(row.hf||row.github);
    for(const key of ['hf','ms','github']) if (row[key]) {
      const url=new URL(row[key]);
      assert.equal(url.protocol,'https:');
      assert.ok(['huggingface.co','github.com','modelscope.cn'].includes(url.hostname));
      assert.ok(!url.search&&!url.password&&!url.username);
      if(key==='hf') assert.match(url.pathname,/\/resolve\/[a-f0-9]{40}\//);
    }
  }
});
test('only optional packs pull expansion models and experimental Ref2VA is separate',()=>{
  const by=id=>graphs.find(g=>g.id===id);
  const files=ids=>new Set(ids.flatMap(id=>by(id).files));
  const total=ids=>([...files(ids)].reduce((n,k)=>n+catalog[k].bytes,0)/1024**3).toFixed(2);
  assert.deepEqual(files(['flux3-expand']),new Set([...by('flux3').files,'upsampler']));
  assert.deepEqual(files(['ideogram46-expand']),new Set([...by('ideogram46').files,'magic']));
  assert.deepEqual(files(['h3-fast']),new Set([...by('h3-base').files,'h3-speed']));
  assert.equal(files(['flux3','realesrgan','h3-fast']).size,9);
  assert.equal(total(['flux3','realesrgan','h3-fast']),'44.83');
  const full=graphs.map(p=>p.id).filter(id=>id!=='h3-reference');
  assert.equal(total(full),'103.69');
  assert.equal(files(full).size,20);
  assert.ok(!files(full).has('h3-ref'));
  assert.ok(by('flux2').variants.includes('flux-compose'));
  assert.ok(by('flux2').graphs.some(g=>Object.values(g).filter(n=>n.class_type==='LoadImage').length===20));
  assert.ok(by('flux3').graphs.some(g=>Object.values(g).filter(n=>n.class_type==='LoadImage').length===6));
  assert.throws(()=>fileIds({a:example}),/未登记/);
});
test('disabled Ref2VA remains marked even when many engine nodes are missing',async t=>{
  const {config}=fixture(t);
  const {packs}=await inventory({config,verified:{},features:graphs,info:{}});
  const reference=packs.find(p=>p.id==='h3-reference');
  assert.equal(reference.ready,false);
  assert.match(reference.issues[0],/实验选项/);
});
test('nested names resolve only on an unambiguous match in the actual loader',()=>{
  const graph=()=>({a:structuredClone(example)});
  const info=infoWith('nested/model.safetensors');
  assert.deepEqual(checkGraph(resolveModels(graph(),info),info),[]);
  assert.equal(resolveModels(graph(),{VAELoader:{input:{required:{vae_name:['COMBO',{options:['sub\\model.safetensors']}]}}}}).a.inputs.vae_name,'sub\\model.safetensors');
  assert.equal(resolveModels(graph(),infoWith('bad/model.safetensors','other/model.safetensors')).a.inputs.vae_name,'model.safetensors');
  assert.equal(resolveModels(graph(),infoWith('nested/model.safetensors','model.safetensors')).a.inputs.vae_name,'model.safetensors');
  assert.ok(checkGraph(graph(),{}).length);
});
test('file presence, live node availability, conflict and checksum cache are distinct',async t=>{
  const {config,models,put}=fixture(t);
  const files={esr:{...catalog.esr,bytes:4,sha256:hash('1234')}};
  const features=[graphs.find(p=>p.id==='realesrgan')];
  const info={};
  for (const g of features[0].graphs) for(const node of Object.values(g))info[node.class_type]={input:{required:{}}};
  const file=basename(files.esr.file);
  const check=(info,verified={})=>inventory({config,features,files,verified,info});
  assert.equal((await check(null)).rows.esr.status,'missing');
  const path=put(join(models,files.esr.file));
  const existing=await check(null);
  assert.equal(existing.rows.esr.status,'present');
  assert.equal(existing.packs[0].ready,false);
  info.UpscaleModelLoader.input.required.model_name=[[file]];
  assert.equal((await check(info)).packs[0].ready,true);
  const stamp=pathStamp(path,statSync(path));
  assert.equal((await check(info,{esr:{stamp,digest:hash('1234')}})).rows.esr.status,'verified');
  const wrong=await check(info,{esr:{stamp,digest:hash('5678')}});
  assert.equal(wrong.rows.esr.status,'conflict');
  assert.equal(wrong.packs[0].ready,false);
  info.UpscaleModelLoader.input.required.model_name=[['one/'+file,'two/'+file]];
  assert.equal((await check(info)).rows.esr.status,'ambiguous');
  info.UpscaleModelLoader.input.required.model_name=[[file]];
  put(path,'123');
  assert.equal((await check(info)).rows.esr.status,'conflict');
  put(path,'1234');
  assert.equal((await check(info,{esr:{stamp:'outdated',digest:hash('5678')}})).rows.esr.status,'present');
  rmSync(path);
  assert.equal((await check(info)).rows.esr.status,'external');
});
test('scans extra paths, nested files and Comfy aliases, ignoring partials and unrelated categories',t=>{
  const {config,root,models,put}=fixture(t);
  const path=put(join(root,'共享模型','sub',basename(catalog.q4.file)));
  put(join(models,'vae',basename(catalog.q4.file)));
  put(join(models,'text_encoders',basename(catalog.q4.file)+'.part'));
  put(join(models,'unet','test',basename(catalog.z.file)));
  put(join(models,'clip',basename(catalog.encoder4.file)));
  const result=scanPaths(config,{text_encoders:[dirname(dirname(path)),dirname(dirname(path))]});
  assert.equal(result.q4.length,1);
  assert.equal(result.q4[0].alias,'sub'+sep+basename(path));
  assert.equal(result.z.length,1);
  assert.equal(result.encoder4.length,1);
  assert.equal(result.sr,undefined);
  assert.ok(catalog['flux-vae'].compatible.every(v=>matches(catalog['flux-vae'],v.bytes,v.sha256)));
  assert.ok(!matches(small,4,hash('wrong')));
});
test('shared folders do not modify the other installation or duplicate model files',t=>{
  const {root,models,put}=fixture(t);
  put(join(models,'vae','example.test'));
  const other=put(join(root,'ComfyUI','extra_model_paths.yaml'),'untouched');
  assert.equal(shareModels(root,dirname(models)).length,1);
  assert.equal(shareModels(root,models).length,1);
  const saved=JSON.parse(readFileSync(join(root,'extra-model-paths.yaml'),'utf8'));
  assert.equal(saved.studio_0.base_path,models);
  assert.equal(saved.studio_0.text_encoders,'text_encoders\nclip');
  assert.equal(readFileSync(other,'utf8'),'untouched');
  assert.throws(()=>shareModels(root,join(root,'none')),/models/);
});
test('manual import verifies bytes and digest before hardlinking, never replacing another file',async t=>{
  const {root,models,put}=fixture(t);
  const source=put(join(root,'原件.safetensors'));
  const target=join(models,small.file);
  await assert.rejects(importWeight(small,put(join(root,'other.pt')),target),/大小/);
  await assert.rejects(importWeight(small,put(join(root,'bad.safetensors'),'0000'),target),/校验/);
  assert.equal(existsSync(target),false);
  assert.equal(await importWeight(small,source,target),small.sha256);
  assert.equal(statSync(source,{bigint:true}).ino,statSync(target,{bigint:true}).ino);
  await assert.rejects(importWeight(small,source,target),/同名/);
  assert.equal(readFileSync(source,'utf8'),'1234');
});
test('manager limits isolation to the selected conflicting file and checks the original stamp',async t=>{
  const {root,config,models,put}=fixture(t);
  const path=put(join(models,catalog.esr.file),'invalid');
  let response;
  const manager=createManager({config,dataRoot:root,appRoot:resolve(import.meta.dirname,'..'),
    send:(res,code,data)=>{response=data;},readBody:async req=>Buffer.from(JSON.stringify(req.body)),
    nodeInfo:async()=>({}),engineUrl:()=>'',resetInfo:()=>{},busy:()=>false});
  t.after(()=>manager.close());
  const post=(action,body)=>manager.handle({method:'POST',headers:{host:'127.0.0.1:23456','content-type':'application/json','x-aigc-local':'1'},url:'/api/manager/'+action,body},
    {setHeader(){}},{pathname:'/api/manager/'+action});
  const graph={a:{inputs:{model_name:basename(path)}}};
  assert.ok(manager.blocked(graph).length);
  await assert.rejects(manager.upscalePath(),/不通过/);
  await assert.rejects(post('download',{ids:['unknown']}),/有效/);
  await assert.rejects(post('download',{ids:['h3-ref']}),/实验/);
  await assert.rejects(post('isolate',{id:'esr',stamp:'stale'}),/变化/);
  await post('isolate',{id:'esr',stamp:pathStamp(path,statSync(path))});
  assert.ok(!existsSync(path));
  assert.equal(readFileSync(response.backup,'utf8'),'invalid');
  assert.equal(manager.blocked(graph).length,0);
});
