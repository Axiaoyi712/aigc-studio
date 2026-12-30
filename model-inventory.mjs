import { readFileSync, existsSync, statSync, readdirSync, realpathSync, writeFileSync, renameSync } from 'node:fs';
import { basename, join, resolve, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadGraph, compileGraph, checkGraph, templates } from './workflows.mjs';
import { fail, freeBytes } from './setup-system.mjs';

export const catalog = JSON.parse(readFileSync(new URL('./model-catalog.json', import.meta.url), 'utf8'));
const byName = new Map(Object.entries(catalog).map(([id,entry]) => [basename(entry.file).toLowerCase(),id]));
const loaderFields = ['unet_name','clip_name','vae_name','lora_name','model_name'];
const base = dirname(fileURLToPath(import.meta.url));
const aliases = { unet:'diffusion_models', clip:'text_encoders' };
const families = [
  ['flux3','写实人物与多图参考','FLUX 3 Image Klein','多图合成、写实短剧首帧','FLUX Kommunity · 需官方授权','https://huggingface.co/black-forest-labs/flux-3-image-klein-comfy'],
  ['flux2','快速图片编辑','FLUX.2 Klein 4B','单图、双人合成与旧版项目参考','查看模型说明','https://huggingface.co/black-forest-labs/FLUX.2-klein-4b-fp8'],
  ['z-image','文字生成图片','Z-Image Turbo','快速试图与旧版自动首帧','查看模型说明','https://huggingface.co/Comfy-Org/Z-Image-Turbo'],
  ['qwen21','中文图片编辑','Qwen-Image 2.1 Turbo','中文指令、编辑与多图合成','研究与评估使用，商用需单独授权','https://huggingface.co/Qwen/Qwen-Image-2.1/blob/main/LICENSE'],
  ['ideogram46','局部修改','Ideogram 4.6 Dev','可保留单图未修改的区域','请核对商业使用条件','https://ideogram.ai/legal/ideogram-4-6-non-commercial-model-agreement/'],
  ['realesrgan','快速放大','Real-ESRGAN ×2','图片 2K / 4K、视频 1080p 精修','查看项目说明','https://github.com/xinntao/Real-ESRGAN'],
  ['kandinsky','细节精修','Kandinsky ImageSR 2.0','分块精修到 2K / 4K','查看模型说明','https://huggingface.co/kandinskylab/Kandinsky-ImageSR-2.0-INT8-ConvRot'],
  ['h3-fast','快速视频','MiniMax H3 · 8 步','首帧视频、首尾帧过渡，含基础版权重','H3 社区协议','https://huggingface.co/Comfy-Org/MiniMax-H3'],
  ['h3-base','基础视频','MiniMax H3 · 20 步','已有首帧即可制作，跳过生图模型','H3 社区协议','https://huggingface.co/Comfy-Org/MiniMax-H3'],
  ['flux3-expand','写实提示词扩写','FLUX 3 · Qwen3.5 9B','可选，含 FLUX 3 基础组件','需官方授权','https://huggingface.co/black-forest-labs/flux-3-image-klein-comfy'],
  ['ideogram46-expand','编辑提示词扩写','Ideogram · Magic Prompt','可选，含 Ideogram 基础组件','请核对商业使用条件','https://ideogram.ai/legal/ideogram-4-6-non-commercial-model-agreement/'],
  ['h3-reference','多参考视频 · 实验','MiniMax H3 · Ref2VA','独立权重，需手动启用实验选项','H3 社区协议','https://huggingface.co/Comfy-Org/MiniMax-H3']
];

export function optionsFor(node, key, info) {
  const schema = info?.[node.class_type]?.input;
  const def = schema?.required?.[key] || schema?.optional?.[key];
  return Array.isArray(def?.[0]) ? def[0] : def?.[1]?.options || [];
}
function eachWeight(graph, use) {
  for (const n of Object.values(graph)) for (const k of loaderFields) {
    if (typeof n.inputs[k] === 'string') use(n,k,n.inputs[k]);
  }
}
export function resolveModels(graph, info) {
  eachWeight(graph,(node,key,value) => {
    const options = optionsFor(node,key,info);
    if (!options.includes(value)) {
      const matches = options.filter(s => typeof s === 'string' && s.split(/[\\/]/).at(-1).toLowerCase() === value.toLowerCase());
      if (matches.length === 1) node.inputs[key] = matches[0];
    }
  });
  return graph;
}
export function fileIds(graph) {
  const ids = new Set();
  eachWeight(graph, (n,k,value) => {
    const id = byName.get(value.toLowerCase());
    if (!id) throw fail('下载清单未登记工作流中的文件 ' + value);
    ids.add(id);
  });
  return [...ids];
}
// Inspect the same graph variants used for submissions, including optional encoders and six-role recipes.
export async function featureGraphs(root = base) {
  const result = [];
  for (const [id,title,model,summary,license,link] of families) {
    const expand = id.endsWith('-expand');
    const main = expand ? id.slice(0,-7) : id;
    const variants = main === 'flux2' ? ['flux-edit','flux-2ref','flux-3ref','flux-multi','flux-compose']
      : main === 'h3-fast' ? ['h3-fast','h3-keyframes'] : [main];
    const graphs = [];
    for (const template of variants) {
      const t = templates.find(t => t.id === template);
      const graph = await loadGraph(root,template);
      const counts = t.flexible ? [0,1,6,10] : [template === 'flux-compose' ? 6 : template === 'flux-multi' ? 20 : t.images];
      for (const count of counts) {
        const sample = {template, seed:42, prompt:'环境检查', images:Array(count).fill('example.png'), expand,
          size: count === 6 || t.upscale ? '1152x2048' : '512x512', scale:2, creativity:2,
          snapback:template === 'ideogram46' && count === 1};
        graphs.push(compileGraph(graph,sample,'check'));
      }
    }
    result.push({id,title,model,summary,license,link,variants,files:[...new Set(graphs.flatMap(fileIds))],graphs});
  }
  return result;
}
export function matches(entry,size,hash) {
  return [entry,...entry.compatible || []].some(option => option.bytes === size && (!hash || option.sha256 === hash));
}
export function jsonSave(path, value) {
  writeFileSync(path + '.tmp', JSON.stringify(value,null,2) + '\n');
  renameSync(path + '.tmp',path);
}
export function readSaved(path, fallback) {
  try { return JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,'')); }
  catch { return fallback; }
}
export function pathStamp(path, stat) {
  return [realpathSync(path),stat.size,stat.mtimeMs,stat.ctimeMs].join('|');
}
export function scanPaths(config, extras = {}, files = catalog) {
  const byFile = new Map(Object.entries(files).map(([k,v])=>[v.file.toLowerCase(),k]));
  const found = {};
  const seen = new Set();
  function scan(dir,folder,root) {
    if (!existsSync(dir)) return;
    let entries;
    try {
      const key = folder + '|' + realpathSync(dir);
      if (seen.has(key)) return;
      seen.add(key);
      entries = readdirSync(dir, {withFileTypes:true});
    } catch { return; }
    for (const e of entries) {
      const path = join(dir,e.name);
      if (e.isDirectory()) { scan(path,folder,root); continue; }
      if (e.isSymbolicLink()) {
        try { if (statSync(path).isDirectory()) { scan(path,folder,root); continue; } }
        catch { continue; }
      }
      const id = byFile.get(folder + '/' + e.name.toLowerCase());
      if (!id) continue;
      try {
        const stat = statSync(path);
        if (stat.isFile()) (found[id] ||= []).push({path, size:stat.size, stamp:pathStamp(path,stat), alias:relative(root,path)});
      } catch { /* File moved during scan. */ }
    }
  }
  const folders = [...new Set(Object.values(files).map(f=>f.file.split('/')[0]))];
  for (const folder of [...folders,...Object.keys(aliases)]) {
    const key = aliases[folder] || folder;
    const root = resolve(config.comfyRoot,'models',folder);
    scan(root,key,root);
  }
  for (const folder of folders) for (const root of extras[folder] || []) scan(root,folder,root);
  return found;
}
export async function inventory({config, health, info, verified, features, files = catalog}) {
  const found = scanPaths(config,health?.folders,files);
  const rows = {};
  const visible = new Map();
  if (info) for (const {graphs} of features) for (const graph of graphs) eachWeight(graph,(n,k,name) => {
    const id = byName.get(name.toLowerCase());
    if (!visible.has(id)) visible.set(id,optionsFor(n,k,info).filter(s =>
      typeof s === 'string' && s.split(/[\\/]/).at(-1).toLowerCase() === name.toLowerCase()));
  });
  for (const [id,entry] of Object.entries(files)) {
    const candidates = found[id] || [];
    const choices = visible.get(id) || [];
    const preferred = choices.find(s=>s===basename(entry.file)) || choices[0];
    const item = candidates.find(c=>c.alias === preferred) || candidates[0];
    const digest = item && verified[id]?.stamp === item.stamp ? verified[id].digest : null;
    const ambiguous = choices.length > 1 && !choices.includes(basename(entry.file));
    const status = ambiguous ? 'ambiguous' : !item ? (preferred ? 'external' : 'missing')
      : !matches(entry,item.size,digest) ? 'conflict' : digest ? 'verified' : 'present';
    rows[id] = { ...entry, id, status, path:item?.path || resolve(config.comfyRoot,'models',entry.file),
      actual:item?.size, visible:!!choices.length, stamp:item?.stamp };
  }
  const packs = features.map(({graphs,...pack}) => {
    const issues = info ? [...new Set(graphs.flatMap(g=>checkGraph(resolveModels(structuredClone(g), info),info)))] : ['生成引擎未连接'];
    if (pack.id === 'h3-reference' && !config.enableRef2VA) issues.unshift('请单独启用实验选项。');
    const missing = pack.files.filter(id=>rows[id].status==='missing');
    const conflicts = pack.files.filter(id=>['ambiguous','conflict'].includes(rows[id].status));
    return { ...pack, missing, conflicts, issues:issues.slice(0,8), ready:!missing.length && !conflicts.length && !issues.length };
  });
  return { rows, packs, free:freeBytes(join(config.comfyRoot,'models')), root:join(config.comfyRoot,'models'), connected:!!info };
}
