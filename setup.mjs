import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, copyFileSync, renameSync, unlinkSync,
  constants, accessSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { desktop, fail, findPortable, freeBytes, GiB, hardware, installMedia, localPath, pythonHealth, startEngine, checkOrigin } from './setup-system.mjs';
import { transfer, sha256 } from './model-transfer.mjs';
import { jsonSave, readSaved } from './model-inventory.mjs';

export const runtime = {
  seven:{ name:'7zr.exe',bytes:600064,sha256:'e80db2dad715a6c5adabe292d31ed54e11f4e9b99ca349827b50573b175891bc',
    github:'https://github.com/ip7z/7zip/releases/download/26.06/7zr.exe' },
  standard:{ name:'ComfyUI_windows_portable_nvidia.7z',bytes:1970315900,sha256:'ee186ed7678eba4ce4afde6c1d4c0ff8eff708043fa7bf926c2bdb28e7b59f1d',
    github:'https://github.com/Comfy-Org/ComfyUI/releases/download/v0.50.0/ComfyUI_windows_portable_nvidia.7z' },
  legacy:{ name:'ComfyUI_windows_portable_nvidia_cu126.7z',bytes:1861634192,sha256:'13708eed38230bd4da56f689d46dea0e9308dcf487381baff997553f46b5d309',
    github:'https://github.com/Comfy-Org/ComfyUI/releases/download/v0.50.0/ComfyUI_windows_portable_nvidia_cu126.7z' }
};
export function engineChoice(machine) {
  if (!machine.windows || !machine.gpus.length) throw fail('自动安装需要 Windows x64 及 NVIDIA 显卡。请先检查驱动，或选用已有便携环境。');
  const gpu=machine.gpus[0], driver=parseInt(gpu.driver);
  if (!Number.isFinite(driver) || driver<560 || (gpu.compute>=10 && driver<580)) throw fail('请先更新 NVIDIA 显卡驱动，再重新检测。');
  return (gpu.compute && gpu.compute<7.5) || driver<580 ? runtime.legacy : runtime.standard;
}
export function initCatalog(appRoot) {
  const path=join(appRoot,'library/catalog.json');
  if (!existsSync(path)) copyFileSync(join(appRoot,'library/catalog.example.json'),path,constants.COPYFILE_EXCL);
}
export function writeConfig(appRoot,config) {
  const file=join(appRoot,'config.json');
  if (existsSync(file)) throw fail('配置已存在，请重新打开工作台，不会覆盖原文件。');
  initCatalog(appRoot);
  writeFileSync(file,JSON.stringify(config,null,2)+'\n',{flag:'wx'});
}
export async function unpack(parent,archiver,archive) {
  const dest=join(parent,'ComfyUI_windows_portable');
  if (existsSync(dest)) throw fail('安装目录已经存在，请选择复用或更换安装位置。');
  const base=realpathSync(parent);
  const stage=mkdtempSync(join(base,'.aigc-extract-'));
  try {
    await promisify(execFile)(archiver,['x',archive,'-o'+stage,'-y','-aoa','-bso0','-bsp0'],
      {windowsHide:true,timeout:1800000});
    const root=findPortable(join(stage,'ComfyUI_windows_portable'));
    if (!root || dirname(root) !== join(stage,'ComfyUI_windows_portable')) throw fail('解压后未找到便携版入口。');
    if (existsSync(dest)) throw fail('安装目录已被使用，原件已保留。');
    renameSync(dirname(root),dest);
    return join(dest,'ComfyUI');
  } catch (err) {
    if (err.status) throw err;
    throw fail('解压未完成，请检查空间、目录权限与路径长度，再点重试。');
  } finally {
    if (dirname(stage)===base && realpathSync(stage)===stage) rmSync(stage,{recursive:true,force:true,maxRetries:3});
  }
}
export async function installEngine(parent,machine,signal,update) {
  const archive=engineChoice(machine);
  if (existsSync(join(parent,'ComfyUI_windows_portable'))) throw fail('此目录已有 ComfyUI，请选择复用或更换位置。');
  if (parent.length > 92) throw fail('安装路径过长，建议选择磁盘下的短目录。');
  if ((freeBytes(parent) ?? 0) < 14 * GiB) throw fail('安装和解压引擎至少预留 14 GiB，请更换磁盘。');
  const cache=join(parent,'.aigc-setup');
  mkdirSync(cache,{recursive:true});
  if (realpathSync(cache)!==join(realpathSync(parent),'.aigc-setup')) throw fail('安装缓存目录异常。');
  for (const file of [runtime.seven,archive]) {
    const target = join(cache,file.name);
    if (existsSync(target)) {
      update({phase:'verify',message:'核对已有安装文件 ' + file.name});
      if (await sha256(target,signal)!==file.sha256) throw fail('安装文件校验失败，已保留原件。请检查 '+target);
      continue;
    }
    await transfer({file,target,signal,source:'github',report:(state,bytes,attempt)=>
      update({phase:'download',bytes,total:file.bytes,message:({checking:'正在校验 ',retry:'网络中断，重试 '+attempt+' · ',downloading:'正在下载 '})[state]+file.name})});
  }
  signal.throwIfAborted();
  update({phase:'extract',message:'正在解压 ComfyUI 和 Python，请保持工作台运行。'});
  const root=await unpack(parent,join(cache,runtime.seven.name),join(cache,archive.name));
  for (const file of [runtime.seven,archive]) { try { unlinkSync(join(cache,file.name)); } catch { /* In-use cache is harmless. */ } }
  return root;
}
export function createSetup({appRoot,activate,send,readBody,detect=hardware,boot=startEngine,install=installEngine,inspect=pythonHealth}) {
  const dataRoot=join(appRoot,'data');
  mkdirSync(dataRoot,{recursive:true});
  let step={phase:'idle'},controller,machine,ready=false;
  const update=info=>{step=info;};
  async function initialize(body,signal) {
    const path=localPath(body.path);
    const fresh=body.mode==='new';
    if (!['new','existing'].includes(body.mode)) throw fail('请先选择安装方式。');
    if (existsSync(join(appRoot,'config.json'))) throw fail('已有配置，请重新启动。');
    if (existsSync(join(dataRoot,'state.json'))) throw fail('发现工作台历史数据。请恢复原 config.json，避免将历史项目关联到其他目录。');
    const root=fresh ? await install(path,machine || await detect(appRoot),signal,update) : findPortable(path);
    if (!root) throw fail('未找到便携版，请选择包含 ComfyUI 和 python_embeded 的目录或其 ComfyUI 子目录。');
    const config=JSON.parse(readFileSync(join(appRoot,'config.example.json'),'utf8'));
    config.comfyRoot=root;
    const pending=join(dataRoot,'setup-pending.json');
    jsonSave(pending,config);
    try {
      for (const folder of ['models','output']) {
        const full=join(root,folder);
        mkdirSync(full,{recursive:true});
        accessSync(full,constants.W_OK);
      }
      update({phase:'python',message:'正在检查 Python 和媒体组件…',root});
      const health=await inspect(config,dataRoot);
      if (!health.python) throw fail('无法启动便携版 Python，请检查选中的环境。');
      const warnings=[];
      if (health.missing.length) {
        if (fresh || body.media===true) {
          update({phase:'python',message:'正在补齐媒体组件 '+health.missing.join('、'),root});
          try { await installMedia(config,dataRoot); } catch(err) { warnings.push(err.message); }
        } else warnings.push('缺少 '+health.missing.join('、')+'，可在环境与设置中补齐。');
      }
      update({phase:'engine',message:'等待 ComfyUI 启动，通常需要几十秒…',root});
      await boot(appRoot,pending);
      const engine=readSaved(join(dataRoot,'comfy-server.json'),{});
      if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(engine.URL) || engine.Status!=='Ready') throw fail('未收到引擎就绪信号。');
      config.comfyUrl=engine.URL;
      writeConfig(appRoot,config);
      if (body.shortcut===true) {
        try { await desktop('shortcut',appRoot); } catch (err) {warnings.push(err.message);}
      }
      const url=await activate(config);
      ready=true;
      update({phase:'done',message:'运行环境已就绪',url,root,warnings});
    } finally { if (existsSync(pending)) unlinkSync(pending); }
  }
  const server=http.createServer(async(req,res)=>{
    try {
      checkOrigin(req);
      const {pathname}=new URL(req.url,'http://'+req.headers.host);
      if (req.method==='GET') {
        if (pathname==='/api/identity') return send(res,200,{pid:process.pid,setup:true});
        if (pathname==='/api/setup/status') return send(res,200,step);
        if (pathname==='/api/setup/detect') {
          machine=await detect(appRoot);
          let engine=null,warning='';
          try {engine=engineChoice(machine);} catch(error) {warning=error.message;}
          return send(res,200,{...machine,engine,warning});
        }
        const files={'/':'setup.html','/setup.js':'setup.js','/manager.css':'manager.css','/icon.svg':'icon.svg'};
        if (Object.hasOwn(files,pathname)) {
          const type=({'/':'text/html','/setup.js':'text/javascript','/manager.css':'text/css','/icon.svg':'image/svg+xml'})[pathname];
          res.writeHead(200,{'Content-Type':type+'; charset=utf-8','Cache-Control':'no-store','X-Frame-Options':'DENY',
            'Content-Security-Policy':"default-src 'self'; frame-ancestors 'none'; base-uri 'none'"});
          return res.end(readFileSync(join(appRoot,'public',files[pathname])));
        }
      }
      if (req.method==='POST' && !ready) {
        if (pathname==='/api/setup/folder') return send(res,200,{path:await desktop('folder')});
        if (pathname==='/api/setup/pause' && step.phase==='download' && controller) {controller.abort();return send(res,200,{});}
        if (pathname==='/api/setup/start') {
          const body=JSON.parse((await readBody(req,8192)).toString('utf8'));
          if (ready || controller) throw fail('已有安装任务。',409);
          controller=new AbortController();
          update({phase:'starting',message:'正在检查安装位置…'});
          initialize(body,controller.signal).catch(err=>{
            update({phase:'error',root:step.root,message:controller.signal.aborted?'下载已暂停。选择相同位置继续即可。':
              err.status?err.message:'配置失败，请检查路径、写入权限以及磁盘空间。'});
          }).finally(()=>{controller=null;});
          return send(res,202,{});
        }
      }
      throw fail('安装入口不存在。',404);
    } catch(err) {send(res,err.status||400,{error:err.status?err.message:'无法完成此操作，请重试。'});}
  });
  server.on('close',()=>controller?.abort());
  return server;
}
