import { createHash } from 'node:crypto';
import { createReadStream, lstatSync, statSync, mkdirSync, unlinkSync, linkSync, copyFileSync, constants, existsSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { catalog, readSaved, jsonSave, pathStamp } from './model-inventory.mjs';
import { fail, freeBytes } from './setup-system.mjs';

export async function sha256(path,signal,onBytes = () => {}) {
  const hash = createHash('sha256');
  for await (const data of createReadStream(path,{signal, highWaterMark: 1024 * 1024})) {
    hash.update(data);
    onBytes(data.length);
  }
  return hash.digest('hex');
}
export function downloadSource(file, preferred = 'auto') {
  if (file.github) return 'github';
  return preferred === 'hf' || !file.ms ? 'hf' : 'ms';
}
function partialSize(path) {
  const s = lstatSync(path,{throwIfNoEntry:false});
  if (!s) return 0;
  if (!s.isFile() || s.nlink !== 1) throw fail('临时文件不是独立普通文件，请检查模型目录。');
  return s.size;
}
function removePartial(path) {
  partialSize(path);
  try { unlinkSync(path); } catch (err) { if (err.code !== 'ENOENT') throw err; }
}
export function promote(path, target) {
  // Neither operation replaces a file created by another program during transfer.
  try { linkSync(path,target); }
  catch (err) {
    if (err.code === 'EEXIST') throw fail('目标文件已存在，已保留原件，请重新检测。');
    copyFileSync(path,target,constants.COPYFILE_EXCL);
  }
  unlinkSync(path);
}
async function request(url, headers, signal, fetchImpl) {
  for (let hop=0; hop<=6; hop++) {
    const address = new URL(url);
    if (address.protocol !== 'https:' || address.username || address.password) throw fail('下载源必须使用 HTTPS。');
    if (address.origin !== 'https://huggingface.co') delete headers.Authorization;
    const r = await fetchImpl(address,{signal,headers:{...headers},redirect:'manual'});
    if (![301,302,303,307,308].includes(r.status)) return r;
    await r.body?.cancel();
    const location = r.headers.get('location');
    if (!location) break;
    url = new URL(location,address).href;
  }
  throw fail('下载地址跳转异常，请更换来源或手动导入。');
}
export async function transfer({file, target, source, token, signal, report = () => {}, fetchImpl = fetch, wait = delay}) {
  if (!file[source] || !['ms','hf','github'].includes(source)) throw fail('未登记的下载源。');
  const part = target + '.part';
  mkdirSync(dirname(target),{recursive:true});
  if (existsSync(target)) throw fail('已存在同名文件，请重新检测。');
  let attempt=0;
  while (true) {
    signal.throwIfAborted();
    const initial = partialSize(part);
    let pos = initial;
    if (pos > file.bytes) throw fail('临时文件大小异常，请取消任务后重试。');
    report('downloading',pos,attempt);
    if (pos === file.bytes) break;
    const space = freeBytes(dirname(target));
    if (space !== null && space < file.bytes-pos) throw fail('目标磁盘空间不足，请腾出空间后继续。');
    const timeout = new AbortController();
    let timer;
    const touch = () => { clearTimeout(timer); timer=setTimeout(()=>timeout.abort(),90000); };
    const combined = AbortSignal.any([signal,timeout.signal]);
    let response;
    try {
      touch();
      const headers = {'Accept-Encoding':'identity'};
      // Bound GitHub release requests so a long transfer can resume after each part.
      if (source==='github') headers.Range = 'bytes=' + pos + '-' + Math.min(file.bytes-1,pos+16*1024*1024-1);
      else if (pos) headers.Range = 'bytes=' + pos + '-';
      if (source === 'hf' && file.approval && token) headers.Authorization='Bearer ' + token;
      response = await request(file[source],headers,combined,fetchImpl);
      if ([401,403].includes(response.status)) throw fail('此来源需要授权，请前往官方页面申请，或使用已授权的本地文件。',403);
      if (![200,206].includes(response.status)) {
        if ([408,429].includes(response.status) || response.status >= 500) throw Error('retry');
        throw fail('下载源返回 HTTP ' + response.status + '，请更换来源或手动导入。');
      }
      if (!response.body || /text\/html|application\/json/i.test(response.headers.get('content-type') || ''))
        throw fail('下载源返回了页面，请核实访问权限。');
      const length = response.headers.get('content-length');
      let end=file.bytes;
      if (response.status === 206) {
        const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') || '');
        if (!range || Number(range[1]) !== pos || Number(range[3]) !== file.bytes ||
            Number(range[2]) >= file.bytes || Number(range[2]) < pos ||
            (length && Number(range[2]) + 1 - pos !== Number(length))) throw fail('服务器返回的续传范围不匹配，已保留进度。');
        end=Number(range[2])+1;
      } else {
        if (length && Number(length) !== file.bytes) throw fail('下载文件大小与清单不符，已停止。');
        pos=0; // This server ignored Range. Truncate only our partial file, never append a full response.
      }
      if (partialSize(part) !== initial) throw fail('临时文件已被其他程序修改。');
      const handle = await open(part, existsSync(part) ? 'r+' : 'wx');
      try {
        const s=await handle.stat();
        if (!s.isFile() || s.nlink!==1 || s.size!==initial || lstatSync(part).isSymbolicLink()) throw fail('临时文件类型异常。');
        if (!pos) await handle.truncate(0);
        for await (const bytes of response.body) {
          combined.throwIfAborted();
          touch();
          if (pos+bytes.length>end) throw fail('下载数据超出预期范围。');
          let done=0;
          while (done<bytes.length) {
            const {bytesWritten} = await handle.write(bytes,done,bytes.length-done,pos);
            if (!bytesWritten) throw fail('写入失败，请检查目标磁盘。');
            done+=bytesWritten;pos+=bytesWritten;
          }
          report('downloading',pos,attempt);
        }
      } finally { await handle.close(); }
      if (pos!==end) throw Error('short response');
      if (pos===file.bytes) break;
      attempt=0;
    } catch (err) {
      signal.throwIfAborted();
      if (err.status) throw err;
      if (['ENOSPC','EPERM','EACCES','EROFS'].includes(err.code)) throw fail('无法写入，请检查磁盘空间和目录权限。');
      if (pos>initial && response?.status===206) attempt=0;
      if (attempt===3) throw fail('网络连接中断，已保留进度。请检查网络后继续或切换来源。');
      report('retry',pos,attempt+1);
      await wait(1500*2**attempt,null,{signal});
      attempt++;
    } finally {
      clearTimeout(timer);
      await response?.body?.cancel().catch(()=>{});
    }
  }
  signal.throwIfAborted();
  report('checking',file.bytes);
  const stamp = pathStamp(part,statSync(part));
  const digest = await sha256(part,signal);
  if (partialSize(part)!==file.bytes || pathStamp(part,statSync(part))!==stamp) throw fail('临时文件已被其他程序修改。');
  if (digest !== file.sha256) {
    removePartial(part);
    throw fail('SHA-256 校验失败，未启用文件。请重新下载或更换来源。');
  }
  signal.throwIfAborted();
  promote(part,target);
  return digest;
}

const running = ['downloading','retry','checking','queued'];
export function createTransfers({root,dataRoot,files=catalog,fetchImpl,wait,changed=()=>{}}) {
  const statePath=resolve(dataRoot,'model-transfers.json');
  const verifiedPath=resolve(dataRoot,'model-checksums.json');
  const verified=readSaved(verifiedPath,{});
  const tasks=new Map();
  const target=id=>resolve(root,files[id].file);
  const save=()=>jsonSave(statePath,[...tasks.values()].map(({id,status,source,error})=>({id,status,source,error})));
  const tokens = new Map();
  function record(id,path,digest) {
    verified[id]={stamp:pathStamp(path,statSync(path)),digest};
    jsonSave(verifiedPath,verified);
    changed();
  }
  let active=null,closed=false;
  for (const row of readSaved(statePath,[])) {
    if (!Object.hasOwn(files,row.id) || !['hf','ms','github'].includes(row.source)) continue;
    const {id,source,error}=row;
    const status=running.includes(row.status) ? 'paused' : row.status;
    const f=files[id];
    if (status==='complete' && !existsSync(target(id))) continue;
    const bytes=status==='complete'?f.bytes:statSync(target(id)+'.part',{throwIfNoEntry:false})?.size || 0;
    tasks.set(id,{id,source,status,error,bytes,total:f.bytes});
  }
  async function next() {
    if (closed || active) return;
    const task=[...tasks.values()].find(t=>t.status==='queued');
    if (!task) return;
    const {id,source}=task;
    const controller=new AbortController();
    active={task,controller};
    let sampledAt=0,sampledBytes=0;
    try {
      const hash=await transfer({file:files[id],source,target:target(id),token:tokens.get(id),signal:controller.signal,
        fetchImpl,wait,report(status,bytes,attempt) {
          const now=Date.now();
          if (now-sampledAt>=750) {
            task.speed=sampledAt ? Math.max(0,Math.round((bytes-sampledBytes)*1000/(now-sampledAt))) : 0;
            sampledAt=now;sampledBytes=bytes;
          }
          Object.assign(task,{status,bytes,attempt});
        }});
      task.status='complete';
      record(id,target(id),hash);
    } catch (err) {
      if (controller.signal.aborted) task.status=controller.signal.reason;
      else {
        task.status=err.status===403?'authorization':'failed';
        task.error=err.status?err.message:'传输失败，请检查本机目录和网络。';
        task.bytes=statSync(target(id)+'.part',{throwIfNoEntry:false})?.size||0;
      }
    } finally {
      if (task.status==='cancelled') {
        try { removePartial(target(id)+'.part');tasks.delete(id); }
        catch { task.status='failed';task.error='无法清除临时文件，请检查目录权限。'; }
      }
      tokens.delete(id);
      active=null;
      save();void next();
    }
  }
  function enqueue(ids,preferred,token) {
    if (!Array.isArray(ids) || !ids.length || ids.some(id=>typeof id!=='string'||!Object.hasOwn(files,id))) throw fail('请选择清单中的模型。');
    if (!['auto','hf','ms'].includes(preferred)) throw fail('下载来源无效。');
    if (token && (typeof token!=='string' || !/^hf_[A-Za-z0-9_-]{10,240}$/.test(token))) throw fail('请填写有效的 Hugging Face 只读令牌。');
    const pending=[];
    let total=0;
    for (const id of new Set(ids)) {
      if (running.includes(tasks.get(id)?.status) || existsSync(target(id))) continue;
      const f=files[id],source=downloadSource(f,preferred);
      const bytes=partialSize(target(id)+'.part');
      const needsAuth=source==='hf' && f.approval && !token;
      pending.push({id,source,bytes,total:f.bytes,status:needsAuth?'authorization':'queued',
        error:needsAuth?'请先申请访问并填写只读令牌，或手动导入。':''});
      total+=Math.max(0,f.bytes-bytes);
    }
    for (const t of tasks.values()) if (running.includes(t.status)) total+=Math.max(0,t.total-t.bytes);
    const free=freeBytes(root);
    if (free===null || free < total) throw fail('所选模型所需空间超过可用空间，请更换磁盘或减少选择。');
    for (const t of pending) {
      tasks.set(t.id,t);
      if (token && files[t.id].approval && t.source==='hf') tokens.set(t.id,token);
    }
    save();void next();
  }
  function control(id,action) {
    const t=tasks.get(id);
    if (!t || !['pause','cancel'].includes(action) || t.status==='complete') throw fail('该下载任务不可操作。');
    if (active?.task===t) { active.controller.abort(action==='cancel'?'cancelled':'paused');return; }
    if (action==='cancel') { removePartial(target(id)+'.part');tasks.delete(id); }
    else t.status='paused';
    tokens.delete(id);save();
  }
  return { verified,record,enqueue,control,
    list:()=>[...tasks.values()].map(t=>({...t})),
    busy:()=>!!active,
    clearCompleted(){for (const [id,t] of tasks) if (t.status==='complete') tasks.delete(id);save();},
    close(){closed=true;tokens.clear();active?.controller.abort('paused');}
  };
}
