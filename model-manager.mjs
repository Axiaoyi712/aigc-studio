import { existsSync, statSync, lstatSync, mkdirSync, linkSync, constants, renameSync, unlinkSync, realpathSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { basename, dirname, resolve, join, extname, relative } from 'node:path';
import { fail, checkOrigin, desktop, freeBytes, hardware, localPath, pythonHealth, installMedia, startEngine } from './setup-system.mjs';
import { catalog, featureGraphs, inventory, readSaved, matches, pathStamp, scanPaths, jsonSave } from './model-inventory.mjs';
import { createTransfers, sha256, promote } from './model-transfer.mjs';

function sharedFolders(dataRoot) {
  const config=readSaved(join(dataRoot,'extra-model-paths.yaml'),{});
  return Object.values(config).map(v=>v.base_path).filter(Boolean);
}
export function shareModels(dataRoot,root) {
  const path=localPath(root);
  const directories=['diffusion_models','text_encoders','vae','loras','upscale_models','unet','clip'];
  const modelRoot=directories.some(d=>existsSync(join(path,d)))?path:join(path,'models');
  if (!directories.some(d=>statSync(join(modelRoot,d),{throwIfNoEntry:false})?.isDirectory())) throw fail('请选择包含 diffusion_models、vae 等子目录的 models 文件夹。');
  const roots=[...new Set([...sharedFolders(dataRoot),realpathSync(modelRoot)])];
  const configs=roots.map((base_path,i)=>['studio_'+i,{base_path,
    diffusion_models:'diffusion_models\nunet',text_encoders:'text_encoders\nclip',vae:'vae',loras:'loras',upscale_models:'upscale_models'}]);
  // JSON is valid YAML. Only the studio-owned auxiliary file is changed.
  jsonSave(join(dataRoot,'extra-model-paths.yaml'),Object.fromEntries(configs));
  return roots;
}
export async function importWeight(row,source,target) {
  const path=localPath(source);
  const stat=statSync(path,{throwIfNoEntry:false});
  if (!stat?.isFile() || extname(path).toLowerCase()!==extname(row.file) || !matches(row,stat.size)) throw fail('文件类型或大小不符，请选择对应版本。');
  const stamp=pathStamp(path,stat);
  const digest=await sha256(path);
  if (!matches(row,stat.size,digest) || pathStamp(path,statSync(path))!==stamp) throw fail('文件校验失败，请核对模型版本。');
  if (existsSync(target) && realpathSync(path)===realpathSync(target)) return digest;
  if (existsSync(target)) throw fail('已有同名文件，原件已保留。');
  mkdirSync(dirname(target),{recursive:true});
  try {linkSync(path,target);}
  catch(err) {
    if (!['EXDEV','EPERM','ENOTSUP','EACCES','EINVAL'].includes(err.code)) throw err;
    if ((freeBytes(dirname(target))??0) < stat.size) throw fail('此磁盘空间不足，建议添加共享目录。');
    const tmp=target+'.import.part';
    await copyFile(path,tmp,constants.COPYFILE_EXCL);
    try {
      if (await sha256(tmp)!==digest) throw fail('目标文件校验失败。');
      promote(tmp,target);
    } finally { if (existsSync(tmp)) unlinkSync(tmp); }
  }
  return digest;
}
export function createManager({config,appRoot,dataRoot,send,readBody,nodeInfo,engineUrl,resetInfo,busy}) {
  const root=resolve(config.comfyRoot,'models');
  const transfers=createTransfers({root,dataRoot,changed:resetInfo});
  let machine,health,features,checking,writing=false;
  const ensureHealth=()=>health ||= pythonHealth(config,dataRoot).then(result=>{
    // The studio path list is still usable if PyYAML or Python is unavailable.
    const folders={...result.folders};
    for (const dir of sharedFolders(dataRoot)) {
      for (const folder of ['diffusion_models','text_encoders','vae','loras','upscale_models','unet','clip']) {
        const path=join(dir,folder);
        const key=({unet:'diffusion_models',clip:'text_encoders'})[folder] || folder;
        if (existsSync(path) && !folders[key]?.includes(path)) (folders[key] ||= []).push(path);
      }
    }
    return {...result,folders};
  });
  async function scan(refresh=false) {
    if (refresh) {health=null;machine=null;resetInfo();}
    const [env,py,info,graphs]=await Promise.all([
      machine ||= hardware(appRoot), ensureHealth(), nodeInfo().catch(()=>null), features ||= featureGraphs(appRoot)
    ]);
    const result=await inventory({config,health:py,info,features:graphs,verified:transfers.verified});
    return {...result,machine:env,health:py,extra:sharedFolders(dataRoot),engine:engineUrl(),comfyRoot:config.comfyRoot,
      tasks:transfers.list(),checking};
  }
  async function verify(rows) {
    checking={total:rows.length,count:0,status:'running',errors:[]};
    for (const row of rows) {
      checking.id=row.id;
      checking.bytes=0;
      try {
        const digest=await sha256(row.path,undefined,n=>{checking.bytes+=n;});
        if (pathStamp(row.path,statSync(row.path))!==row.stamp) throw fail('文件已发生变化。');
        transfers.record(row.id,row.path,digest);
        if (!matches(row,row.actual,digest)) checking.errors.push(row.id);
      } catch {checking.errors.push(row.id);}
      checking.count++;
    }
    checking.status='done';
  }
  async function write(action,body) {
    if (action==='pause' || action==='cancel') {
      transfers.control(body.id,action);return {};
    }
    if (action==='clear') {transfers.clearCompleted();return {};}
    if (action==='folder') return {path:await desktop('folder')};
    if (action==='choose') return {path:await desktop('model')};
    if (action==='shortcut') {await desktop('shortcut',appRoot);return {};}
    if (action==='open') {
      if (body.id && !Object.hasOwn(catalog,body.id)) throw fail('未知文件。');
      const file=body.id && (await scan()).rows[body.id].path;
      const dir=file?dirname(file):root;
      if (!existsSync(dir)) mkdirSync(dir,{recursive:true});
      await desktop('open',dir);
      return {};
    }
    if (writing || checking?.status==='running') throw fail('正在检查或写入，请完成后再试。',409);
    writing=true;
    try {
      if (action==='start' || action==='media') {
        if (busy() || transfers.busy()) throw fail('请等待创作和下载队列结束。');
        if (action==='start') {await startEngine(appRoot,resolve(appRoot,'config.json')); resetInfo();return {};}
        await installMedia(config,dataRoot);
        health=null;
        return ensureHealth();
      }
      if (action==='share') {
        const extra=shareModels(dataRoot,body.path);health=null;return {extra};
      }
      const {rows}=await scan();
      if (action==='verify') {
        if (transfers.busy()) throw fail('请等待下载完成。');
        const items=Object.values(rows).filter(r=>r.stamp && (!body.id || r.id===body.id));
        if (!items.length) throw fail('没有可校验的本地文件。');
        void verify(items);
        return {checking};
      }
      if (action==='download') {
        if (!Array.isArray(body.ids) || !body.ids.length || body.ids.some(id=>typeof id!=='string' || !Object.hasOwn(rows,id))) throw fail('请选择有效的文件。');
        const ids=body.ids.filter(id=>rows[id].status==='missing');
        if (!ids.length) throw fail('没有缺失文件，请重新检测或先处理冲突。');
        if (ids.includes('h3-ref') && !config.enableRef2VA) throw fail('实验功能未启用。');
        transfers.enqueue(ids,body.source || 'auto',body.token);
        return {tasks:transfers.list()};
      }
      const row=Object.hasOwn(rows,body.id) && rows[body.id];
      if (!row) throw fail('请选择清单中的文件。');
      if (transfers.busy()) throw fail('请等待当前下载完成。');
      const target=resolve(root,row.file);
      if (action==='import') {
        if (row.status!=='missing') throw fail('已有同名文件，请先核对原件。');
        const digest=await importWeight(row,body.path,target);
        transfers.record(row.id,target,digest);
        if (transfers.list().some(t=>t.id===row.id && t.status!=='complete')) transfers.control(row.id,'cancel');
        return {};
      }
      if (action==='isolate') {
        if (busy() || row.status!=='conflict' || row.path!==target || body.stamp!==row.stamp ||
            lstatSync(target).isSymbolicLink() || relative(realpathSync(root),realpathSync(target))!==relative(root,target))
          throw fail('文件已变化、来自共享目录或仍在使用。请打开文件位置手动核对。');
        const backup=target+'.'+Date.now()+'.aigc-incomplete';
        renameSync(target,backup);
        resetInfo();
        return {backup};
      }
      throw fail('无效的管理操作。');
    } finally { writing=false; }
  }
  async function handle(req,res,url) {
    const match=/^\/api\/manager\/([a-z]+)$/.exec(url.pathname);
    if (!match) return false;
    checkOrigin(req);
    res.setHeader('X-Frame-Options','DENY');
    if (req.method==='GET' && match[1]==='status') send(res,200,{tasks:transfers.list(),checking});
    else if (req.method==='GET' && match[1]==='scan') send(res,200,await scan(url.searchParams.has('refresh')));
    else if (req.method==='POST') send(res,200,await write(match[1],JSON.parse((await readBody(req,16384)).toString('utf8'))));
    else throw fail('请求无效。',404);
    return true;
  }
  function invalidFile(id,path) {
    const stat=statSync(path,{throwIfNoEntry:false});
    if (!stat?.isFile()) return false;
    const record=transfers.verified[id];
    const digest=record?.stamp===pathStamp(path,stat)?record.digest:null;
    return !matches(catalog[id],stat.size,digest);
  }
  return {handle,scan,close:transfers.close,
    async upscalePath(){
      const item=scanPaths(config,(await ensureHealth()).folders,{esr:catalog.esr}).esr?.[0];
      if (item && invalidFile('esr',item.path)) throw fail('Real-ESRGAN 文件校验不通过，请检查模型管理中心。');
      return item?.path;
    },
    blocked(graph) {
      const invalid=[];
      for (const [id,entry] of Object.entries(catalog)) {
        for (const node of Object.values(graph)) for (const [key,value] of Object.entries(node.inputs)) {
          if (!key.endsWith('_name') || typeof value!=='string' || basename(value).toLowerCase()!==basename(entry.file).toLowerCase()) continue;
          const path=resolve(root,dirname(entry.file),value);
          const saved=transfers.verified[id]?.stamp.split('|')[0];
          if (invalidFile(id,path) || (!existsSync(path) && saved && invalidFile(id,saved)))
            invalid.push('模型校验失败，请打开模型管理中心处理 '+value);
        }
      }
      return invalid;
    }
  };
}
