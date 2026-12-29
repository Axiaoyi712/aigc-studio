import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadGraph, parseRequest, compileGraph, checkGraph } from '../workflows.mjs';
import { upscaleSize } from '../image-workflows.mjs';
import { normalizeComposition, compositionSizes, imageStage } from '../public/composition.js';
import { normalizeProduction, imageSize } from '../public/director-options.js';
import { shotPlan } from '../production.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const nodes = (graph, type) => Object.values(graph).filter(n => n.class_type === type).map(n => n.inputs);
const request = (template, count, options = {}) => parseRequest({
  template, images: Array.from({length:count}, (_,i) => 'image-' + i + '.png'), prompt:'窗边自然光，保留人物五官和站位。', seed:42, size:'1152x2048', ...options
});
async function compile(input) {
  const graph = compileGraph(await loadGraph(root, input.template), {...input,storagePrefix:'项目/镜头01/首帧'}, 'test');
  assert.equal(nodes(graph,'SaveImage').length,1);
  assert.equal(nodes(graph,'SaveImage')[0].filename_prefix,'项目/镜头01/首帧');
  for (const node of Object.values(graph)) for (const v of Object.values(node.inputs)) {
    if (Array.isArray(v)) assert.ok(graph[v[0]], node.class_type + ' missing source ' + v[0]);
  }
  return graph;
}

test('image status distinguishes local prompt processing, image sampling and tiled 2K refinement',async () => {
  const graph=await compile(request('ideogram46',2,{expand:true,finish:'kandinsky'}));
  const stage=type=>Object.entries(graph).filter(([,node])=>node.class_type===type)
    .map(([node])=>imageStage({section:'image',status:'running',workflowSnapshot:{graph},node}));
  assert.deepEqual(stage('Ideogram46MagicPrompt'),['本机扩写提示词']);
  assert.deepEqual(stage('SamplerCustomAdvanced'),['生成画面','分块精修']);
  assert.deepEqual(stage('ImageMergeTileList'),['合并精修分块']);
  assert.equal(imageStage({section:'video',status:'running'}),'');
  assert.equal(imageStage({status:'success'}),'');
});

for (const model of ['flux3','qwen21','ideogram46']) {
  test(model + ' accepts zero to ten references in order and rejects eleven',async () => {
    for (const count of [0,1,2,6,10]) {
      const input = request(model,count);
      const graph = await compile(input);
      assert.deepEqual(nodes(graph,'LoadImage').map(i=>i.image),input.images);
      const refs = nodes(graph,model === 'qwen21'?'TextEncodeQwenImage21':'ReferenceMultiLatent');
      assert.equal(refs.length,Number(!!count || model==='qwen21'));
      if (count) {
        const links = Object.entries(refs[0]).filter(([name])=>name.startsWith('images.'));
        assert.equal(links.length,count);
        links.forEach(([key,[id]],i)=>{
          assert.equal(key,model==='qwen21'?'images.image_' + (i+1):'images.image'+i);
          assert.equal(graph[graph[id].inputs.image[0]].inputs.image,input.images[i]);
        });
      }
      assert.equal(nodes(graph,'VAEDecodeTiled').length,1);
    }
    assert.throws(()=>request(model,11),/10/);
  });
  test(model + ' delivers the requested canvas for all presets and both 2K finishes',async () => {
    for (const size of compositionSizes) {
      const graph = await compile(request(model,1,{size}));
      const [width,height] = size.split('x').map(Number);
      const output = graph[nodes(graph,'SaveImage')[0].images[0]];
      if (output.class_type === 'ImageScale') assert.deepEqual([output.inputs.width,output.inputs.height],[width,height]);
      if (model === 'qwen21') {
        const sample = nodes(graph,'SamplerCustomAdvanced')[0];
        assert.equal(sample.latent_image[1],2);
        const source = graph[graph[sample.latent_image[0]].inputs['images.image_1'][0]];
        assert.equal(source.inputs.width%32,0);
        assert.equal(source.inputs.height%32,0);
      }
      if (Math.max(width,height)!==2048) continue;
      for (const finish of ['kandinsky','realesrgan']) {
        const g=await compile(request(model,2,{size,finish}));
        const canvas=nodes(g,model==='qwen21'?'EmptyLatentImage':'EmptyFlux2LatentImage')[0];
        assert.deepEqual([canvas.width,canvas.height],[width/2,height/2]);
        assert.equal(nodes(g,'VAEDecodeTiled').length,0);
        const out=nodes(g,finish==='kandinsky'?'ImageMergeTileList':'ImageScale')[0];
        assert.deepEqual([out.final_width??out.width,out.final_height??out.height],[width,height]);
      }
    }
  });
}
test('legacy image graphs save only the final refined version',async()=>{
  for (const [id,count] of [['z-image',0],['flux-edit',1],['flux-2ref',2],['flux-3ref',3],['flux-multi',20]]) {
    const graph = await compile(request(id,count,{finish:'kandinsky'}));
    assert.equal(nodes(graph,'LoadImage').length,count);
    assert.equal(nodes(graph,'KandinskyImageSRScheduler').length,1);
    assert.equal(graph[nodes(graph,'SaveImage')[0].images[0]].class_type,'ColorTransfer');
    const canvas=nodes(graph,id==='z-image'?'EmptySD3LatentImage':'EmptyFlux2LatentImage')[0];
    const value=v=>Array.isArray(v)?graph[v[0]].inputs.value:v;
    assert.deepEqual([value(canvas.width),value(canvas.height)],[576,1024]);
  }
  assert.throws(()=>request('z-image',0,{finish:'kandinsky',size:'512x512'}),/2K/);
  assert.throws(()=>request('flux3',0,{finish:'unknown'}),/2K/);
});
test('refinement respects source aspect, rejects a downgrade, and restores odd pixel sizes',async()=>{
  const dims = upscaleSize({width:1001,height:1567},2048);
  const graph = await compile({...request('kandinsky',1,{edge:2048,creativity:0}),...dims});
  const output=graph[nodes(graph,'SaveImage')[0].images[0]].inputs;
  assert.equal(output.width,Math.round(2048*1001/1567));
  assert.equal(output.height,2048);
  assert.equal(nodes(graph,'KandinskyImageSRScheduler')[0].creativity,0);
  assert.equal(upscaleSize({width:1152,height:2048},4096).size,'2304x4096');
  assert.throws(()=>upscaleSize({width:4096,height:2160},2048),/超过/);
  assert.throws(()=>upscaleSize({width:12,height:2000},2048),/过窄/);
  assert.throws(()=>request('realesrgan',0),/1/);
  assert.throws(()=>request('kandinsky',1,{creativity:99}),/强度/);
  assert.throws(()=>request('kandinsky',1,{edge:8192}),/长边/);
});
test('local expansion, snapback and model restrictions are reflected in the actual graph',async()=>{
  assert.throws(()=>request('qwen21',1,{expand:true}),/扩写/);
  assert.throws(()=>request('ideogram46',2,{snapback:true}),/单图/);
  assert.throws(()=>request('flux3',1,{snapback:true}),/单图/);
  const ide=await compile(request('ideogram46',1,{expand:true,snapback:true}));
  assert.equal(nodes(ide,'Ideogram46MagicPrompt').length,1);
  assert.equal(nodes(ide,'Ideogram46Snapback').length,1);
  assert.equal(ide[nodes(ide,'SaveImage')[0].images[0]].class_type,'Ideogram46Snapback');
  const flux=await compile(request('flux3',2,{expand:true}));
  const expansion=nodes(flux,'TextGenerateV2')[0];
  assert.ok(expansion['images.image1']&&expansion['images.image2']);
  assert.equal(nodes(flux,'KSampler')[0].steps,16);
  const qwen=await compile(request('qwen21',1));
  assert.equal(nodes(qwen,'ManualSigmas')[0].sigmas.split(',').length,9);
});
test('six-slot composition preserves roles, model, finish and optional expansion across recipe reload',async()=>{
  const references=['scene','outfitB','outfit','personB','person','pose'].map(role=>({role,uploadId:randomUUID()}));
  const old=normalizeComposition({references,mapping:'A 左 B 右'});
  assert.equal(old.model,'flux2');
  assert.equal(old.finish,'native');
  const recipe = normalizeComposition({...old,model:'flux3',finish:'kandinsky',size:'1152x2048',expand:true});
  const input = parseRequest({template:'flux-compose',composition:JSON.parse(JSON.stringify(recipe))});
  assert.deepEqual(input.images,['person','personB','outfit','outfitB','pose','scene'].map(role=>references.find(r=>r.role===role).uploadId));
  assert.match(input.prompt,/<ref_image_3> 图4：仅提供人物 B 的服装/);
  const graph=await compile(input);
  assert.equal(nodes(graph,'TextGenerateV2').length,1);
  assert.equal(nodes(graph,'KandinskyImageSRScheduler').length,1);
  assert.throws(()=>normalizeComposition({...recipe,model:'flux2'}),/扩写/);
});
test('project canvas and reference limits do not change legacy automatic selection',()=>{
  const assets=Array.from({length:11},(_,i)=>({id:'a'+i,name:'道具'+i,category:'prop'}));
  const shot={id:'s',imagePrompt:'一张静物照片',videoPrompt:'镜头缓慢推进',referenceIds:assets.map(a=>a.id)};
  const project={video:{aspect:'portrait'},videoTemplate:'h3-fast',shots:[shot]};
  project.production=normalizeProduction({frameQuality:'detail2k'});
  assert.equal(imageSize(project),'1152x2048');
  assert.equal(shotPlan(project,shot,assets).imageTemplate,'flux-multi');
  project.production.frameModel='flux3';
  assert.ok(shotPlan(project,shot,assets).imageErrors.some(e=>e.includes('10')));
  shot.referenceIds.pop();
  const plan=shotPlan(project,shot,assets);
  assert.deepEqual(plan.imageErrors,[]);
  assert.equal(plan.finish,'kandinsky');
  assert.match(plan.imagePrompt,/<ref_image_9> 参考图 10/);
  assert.throws(()=>normalizeProduction({frameModel:'unknown'}),/首帧模型/);
});
test('autogrow schemas allow empty optional groups and validate dotted connections',()=>{
  const schema={Join:{input:{required:{images:['COMFY_AUTOGROW_V3',{template:{min:0}}]}}},Load:{output:['IMAGE']}};
  const graph={a:{class_type:'Join',inputs:{}}};
  assert.deepEqual(checkGraph(graph,schema),[]);
  schema.Join.input.required.images[1].template.min=1;
  assert.equal(checkGraph(graph,schema).length,1);
  graph.a.inputs['images.image0']=['b',0];
  graph.b={class_type:'Load',inputs:{}};
  assert.deepEqual(checkGraph(graph,schema),[]);
  schema.Load.output=['LATENT'];
  assert.match(checkGraph(graph,schema)[0],/连接类型/);
});
