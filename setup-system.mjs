import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, statfsSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { homedir, totalmem, release } from 'node:os';
import { fileURLToPath } from 'node:url';

const app = dirname(fileURLToPath(import.meta.url));
const runFile = promisify(execFile);
export const GiB = 1024 ** 3;
export const fail = (message, status = 400) => Object.assign(Error(message), { status });
const psArgs = ['-NoLogo','-NoProfile','-NonInteractive','-STA','-ExecutionPolicy','Bypass','-File'];
const powershell = () => join(process.env.SystemRoot || 'C:\\Windows','System32/WindowsPowerShell/v1.0/powershell.exe');
async function run(command, args, timeout = 15000) {
  const { stdout } = await runFile(command, args, { windowsHide: true, timeout,
    env: { ...process.env, PYTHONIOENCODING:'utf-8' }, maxBuffer: 1024 * 1024 });
  return stdout.trim().replace(/^\uFEFF/, '');
}
export async function desktop(action, path) {
  if (process.platform !== 'win32') throw fail('此操作需要 Windows 桌面。');
  try {
    return await run(powershell(), [...psArgs, join(app, 'scripts/desktop.ps1'), '-Action', action,
      ...(path ? ['-Path', path] : [])], /^(model|folder)$/.test(action) ? 300000 : 18000);
  } catch {
    throw fail(({ shortcut:'无法创建快捷方式，请检查桌面是否有同名快捷方式。', open:'无法打开位置，请复制路径到文件资源管理器。' })[action] || '系统对话框没有响应，可以手动填写路径。');
  }
}
export function localPath(value) {
  if (typeof value !== 'string') throw fail('请选择本机绝对路径。');
  const name = value.trim().replace(/^"(.*)"$/, '$1');
  if (!isAbsolute(name) || /[\x00-\x1f"<>|*?]/.test(name) || /^[/\\]{2}/.test(name) ||
    (process.platform === 'win32' && !/^[a-z]:[/\\][^:]*$/i.test(name))) throw fail('仅支持本地磁盘的完整路径。');
  return resolve(name);
}
export function freeBytes(path) {
  let dir = resolve(path);
  while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
  try {
    const s = statfsSync(dir);
    return s.bavail * s.bsize;
  } catch { return null; }
}
export function pythonFor(config) {
  return config.pythonPath || resolve(config.comfyRoot, '../python_embeded/python.exe');
}
export function findPortable(path) {
  const base = localPath(path);
  for (const name of ['', 'ComfyUI', 'ComfyUI_windows_portable/ComfyUI']) {
    const root = resolve(base, name);
    if (statSync(join(root,'main.py'), {throwIfNoEntry:false})?.isFile()
      && statSync(pythonFor({comfyRoot:root}), {throwIfNoEntry:false})?.isFile()) return root;
  }
  return null;
}
export function recommendation(mib) {
  if (!mib) return { tier: '未检测到显存', plan: '', advice: '检查 NVIDIA 驱动，或手动连接可用的本机引擎。' };
  const gb = Math.round(mib / 1024);
  const [plan, advice] = gb < 4 ? ['', '建议先查看环境，暂缓下载视频模型。']
    : gb < 8 ? ['light','先用小图预览，再快速放大。视频可能超出显存。']
    : gb < 12 ? ['drama','建议 576 × 1024 试图，再快速放大到 2K。视频先试 3 秒。']
    : gb < 16 ? ['detail','可尝试更高的预览尺寸，再逐步增加参考图。']
    : gb < 24 ? ['cinema','可尝试多参考和分块精修，视频先用短片确认。']
    : ['cinema','可尝试原生高清和更多参考图，长视频仍需试跑。'];
  return { tier:gb + ' GB 显存', plan, advice };
}
export async function hardware(appRoot = app) {
  const [inventory, gpuText] = await Promise.all([
    desktop('detect').then(JSON.parse).catch(() => ({})),
    run('nvidia-smi', ['--query-gpu=name,memory.total,driver_version,compute_cap', '--format=csv,noheader,nounits'], 8000)
      .catch(()=>run('nvidia-smi',['--query-gpu=name,memory.total,driver_version','--format=csv,noheader,nounits'],8000)).catch(() => '')
  ]);
  const gpus = gpuText.split(/\r?\n/).filter(Boolean).map(row => {
    const [name, memory, driver, compute] = row.split(/,\s*/);
    return { name, mib: Number(memory) || 0, driver, compute: Number(compute) || 0 };
  });
  const drives = inventory.drives || [];
  const parents = [dirname(appRoot), appRoot, homedir(), ...drives.map(d => d.name)];
  const candidates = new Set(inventory.roots || []);
  for (const base of parents) for (const suffix of ['','AI','ComfyUI-NVIDIA','ComfyUI-Intel/ComfyUI-NVIDIA'])
    candidates.add(resolve(base, suffix));
  const roots = new Set();
  for (const path of candidates) {
    try { const root = findPortable(path); if (root) roots.add(root); } catch { /* Inaccessible drive. */ }
  }
  return { system:inventory.system || (process.platform + ' ' + release()), arch:process.arch,
    windows:process.platform === 'win32' && process.arch === 'x64', node:process.version, memory:totalmem(),
    gpus, drives, recommendation:recommendation(gpus[0]?.mib), roots:[...roots],
    location:resolve(appRoot,'runtime'), free:freeBytes(appRoot) };
}
export async function pythonHealth(config, dataRoot) {
  const python = pythonFor(config);
  const extra = join(dataRoot, 'extra-model-paths.yaml');
  if (existsSync(python)) {
    try {
      return JSON.parse(await run(python, ['-s',join(app,'scripts/check-env.py'),config.comfyRoot,extra], 30000));
    } catch { /* Display an actionable warning, including when the interpreter could not start. */ }
  }
  return { missing:[], warnings:['未能检查 Python，请检查解释器路径和媒体依赖。'], folders:{} };
}
export async function installMedia(config, dataRoot) {
  const health = await pythonHealth(config, dataRoot);
  if (!health.python) throw fail(health.warnings[0]);
  if (health.missing.length) {
    try {
      await run(pythonFor(config), ['-s','-m','pip','install','--disable-pip-version-check','--no-input',
        '--only-binary=:all:','--no-deps', ...health.missing], 600000);
    } catch { throw fail('补齐媒体组件失败，请检查网络，或用当前 Python 安装 requirements-media.txt。'); }
    const after = await pythonHealth(config, dataRoot);
    if (!after.python || after.missing.length) throw fail('媒体组件仍无法加载，请检查 Python 版本与依赖。');
    return after;
  }
  return health;
}
export function startEngine(appRoot, configPath) {
  // A persistent Python child can inherit PowerShell's pipes. Wait for the launcher exit, not pipe EOF.
  return new Promise((resolve,reject)=>{
    const child=spawn(powershell(),[...psArgs, join(appRoot,'scripts/start-comfy.ps1'),'-StudioRoot',appRoot,'-ConfigPath',configPath],
      {windowsHide:true,stdio:'ignore',timeout:220000});
    const failed=()=>reject(fail('ComfyUI 启动失败，请检查驱动、已有后台和 data/comfy-error.log。'));
    child.once('error',failed);
    child.once('exit',code=>code===0?resolve():failed());
  });
}
export function checkOrigin(req) {
  const host = req.headers.host;
  if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host) || !req.url.startsWith('/') || req.url.startsWith('//') ||
    (req.headers.origin && req.headers.origin !== 'http://' + host) ||
    (req.headers['sec-fetch-site'] && !['none','same-origin'].includes(req.headers['sec-fetch-site']))) throw fail('只允许在本机工作台中操作。',403);
  if (req.method === 'POST' && (req.headers['content-type']?.split(';')[0] !== 'application/json' ||
      req.headers['x-aigc-local'] !== '1')) throw fail('请通过本机工作台发起操作。',403);
}
