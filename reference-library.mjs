import { existsSync, statSync, readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync, realpathSync, linkSync } from 'node:fs';
import { resolve, dirname, extname, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { inspectImage } from './external-frames.mjs';

const fault = (message, status = 400) => Object.assign(Error(message), { status });
export function createReferenceLibrary({ config, dataRoot, appRoot }) {
  const output = resolve(config.comfyRoot, 'output'), root = resolve(output, 'AIGC项目/公共素材库/参考图库');
  const manifest = resolve(dataRoot, 'reference-library.json'), downloading = new Map();
  let stamp = '', cached = [];
  function records() {
    if (!existsSync(manifest)) return [];
    const stat = statSync(manifest), key = stat.mtimeMs + ':' + stat.size;
    if (key !== stamp) { cached = JSON.parse(readFileSync(manifest, 'utf8')).records || []; stamp = key; }
    return cached;
  }
  function filePath(file) {
    const path = resolve(output, file || '');
    if (!/\.(png|jpe?g|webp)$/i.test(path) || !path.startsWith(root + sep)) throw fault('参考图片路径无效。', 404);
    return path;
  }
  function pathFor(record, realRoot) {
    const path = filePath(record.file);
    if (!existsSync(path) || !realpathSync.native(path).startsWith((realRoot || realpathSync.native(root)) + sep)) throw fault('参考图已删除或移动，请重新导入。', 404);
    const stat = statSync(path);
    if (!stat.isFile() || !stat.size || stat.size > 20 * 1024 * 1024) throw fault('参考图片无效。');
    return path;
  }
  function list() {
    if (!existsSync(root)) return [];
    const realRoot = realpathSync.native(root);
    return records().flatMap(record => {
      try { pathFor(record, realRoot); } catch { return []; }
      const { file, originalFile, ...item } = record;
      return [{ ...item, originalReady: !record.previewOnly, url: '/api/composer/library/' + encodeURIComponent(record.id) + '/image?v=' + encodeURIComponent(record.sha256 || '') }];
    });
  }
  async function ensureOriginal(id) {
    if (downloading.has(id)) return downloading.get(id);
    const work = (async () => {
      const record = records().find(r => r.id === id);
      if (!record) throw fault('参考图不存在。', 404);
      const preview = pathFor(record);
      if (!record.previewOnly) return record;
      let url;
      try { url = new URL(record.originalUrl); } catch { throw fault('原图地址无效。'); }
      if (url.protocol !== 'https:' || url.hostname !== 'ai-portrait-gallery.pages.dev' || url.port || url.username || url.password || url.search || url.hash || !/^\/img\/full\/[a-zA-Z0-9_-]+\.(png|jpe?g|webp)$/.test(url.pathname)) throw fault('该原图来源未授权自动下载，请手动导入。');
      const destination = filePath(record.originalFile);
      if (destination === preview) throw fault('原图路径不能与预览缓存相同。');
      if (extname(destination).toLowerCase() !== extname(url.pathname).toLowerCase()) throw fault('原图格式配置不一致。');
      mkdirSync(dirname(destination), { recursive: true });
      if (!realpathSync(dirname(destination)).startsWith(realpathSync(root) + sep)) throw fault('原图目录无效。');
      let info;
      if (existsSync(destination)) {
        if (!realpathSync(destination).startsWith(realpathSync(root) + sep)) throw fault('原图路径无效。');
        info = inspectImage(config, appRoot, destination);
      }
      else {
        let response;
        try { response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(90000) }); } catch { throw fault('高清原图暂时无法下载，请检查网络或稍后重试。', 503); }
        if (!response.ok) throw fault('高清原图下载失败：' + response.status, 502);
        const chunks = []; let bytes = 0;
        try { for await (const chunk of response.body) { bytes += chunk.length; if (bytes > 20 * 1024 * 1024) throw fault('高清原图超过 20MB，请手动导入。', 413); chunks.push(chunk); } }
        catch (error) { if (error.status) throw error; throw fault('高清原图下载中断，请稍后重试。', 503); }
        const temporary = destination + '.' + randomUUID() + '.download' + extname(destination);
        try {
          writeFileSync(temporary, Buffer.concat(chunks), { flag: 'wx' });
          info = inspectImage(config, appRoot, temporary);
          linkSync(temporary, destination);
        } finally { if (existsSync(temporary)) unlinkSync(temporary); }
      }
      const current = JSON.parse(readFileSync(manifest, 'utf8'));
      const item = current.records.find(r => r.id === id);
      if (!item || item.file !== record.file) throw fault('参考图库已经变化，请重新选择。', 409);
      Object.assign(item, { file: record.originalFile, previewOnly: false, sha256: info.sha256, bytes: info.bytes, width: info.width, height: info.height, originalCachedAt: new Date().toISOString() });
      const next = manifest + '.' + randomUUID() + '.tmp';
      try { writeFileSync(next, JSON.stringify(current, null, 2)); renameSync(next, manifest); } finally { if (existsSync(next)) unlinkSync(next); }
      stamp = '';
      if (preview !== destination && !current.records.some(r => r.id !== id && r.file === record.file) && existsSync(preview)) unlinkSync(preview);
      return item;
    })();
    downloading.set(id, work);
    try { return await work; } finally { downloading.delete(id); }
  }
  return { records, path: pathFor, list, ensureOriginal };
}
