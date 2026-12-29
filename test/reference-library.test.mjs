import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync, unlinkSync, symlinkSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { createReferenceLibrary } from '../reference-library.mjs';
const python = process.env.AIGC_TEST_PYTHON || '';
const native = { skip: existsSync(python) ? false : 'Set AIGC_TEST_PYTHON to Python with Pillow for actual image decode checks.' };
function fixture(t) {
  const root = mkdtempSync(resolve(tmpdir(), 'aigc-reference-cache-')), dataRoot = resolve(root, 'data'), comfyRoot = resolve(root, 'engine');
  const folder = 'AIGC项目/公共素材库/参考图库/测试', dir = resolve(comfyRoot, 'output', folder);
  mkdirSync(dir, { recursive: true }); mkdirSync(dataRoot);
  const record = { id: 'portrait-test', name: 'Test portrait', role: 'person', file: folder + '/preview.png', originalFile: folder + '/original.png', originalUrl: 'https://ai-portrait-gallery.pages.dev/img/full/portrait-test.png', previewOnly: true };
  const manifest = resolve(dataRoot, 'reference-library.json');
  writeFileSync(manifest, JSON.stringify({ version: 2, records: [record] }));
  writeFileSync(resolve(dir, 'preview.png'), Buffer.from('preview placeholder'));
  const library = createReferenceLibrary({ config: { comfyRoot, pythonPath: python }, dataRoot, appRoot: resolve(import.meta.dirname, '..') });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { library, root, dataRoot, comfyRoot, dir, record, manifest };
}
test('large library records expose preview readiness and invalidate the index cache after an external edit', t => {
  const f = fixture(t);
  assert.equal(f.library.list()[0].originalReady, false);
  const data = JSON.parse(readFileSync(f.manifest)); data.records[0].collection = '新增分类';
  writeFileSync(f.manifest, JSON.stringify(data));
  assert.equal(f.library.records()[0].collection, '新增分类');
  unlinkSync(resolve(f.dir, 'preview.png'));
  assert.deepEqual(f.library.list(), []);
});
test('concurrent selections fetch a high-resolution original once, decode it and replace the preview without retaining copies', native, async t => {
  const f = fixture(t), png = resolve(f.root, 'source.png');
  const previewUrl = f.library.list()[0].url;
  execFileSync(python, ['-c', 'from PIL import Image; import sys; Image.new("RGB",(80,120),(30,60,90)).save(sys.argv[1])', png], { windowsHide: true });
  const bytes = readFileSync(png); let calls = 0;
  t.mock.method(globalThis, 'fetch', async url => { assert.equal(String(url), f.record.originalUrl); calls++; await new Promise(ok => setTimeout(ok, 20)); return new Response(bytes, { headers: { 'Content-Type': 'image/png' } }); });
  const [first, second] = await Promise.all([f.library.ensureOriginal(f.record.id), f.library.ensureOriginal(f.record.id)]);
  assert.equal(calls, 1); assert.equal(first.sha256, second.sha256); assert.equal(first.width, 80); assert.equal(first.height, 120);
  assert.equal(first.previewOnly, false); assert.ok(first.sha256); assert.deepEqual(readdirSync(f.dir), ['original.png']);
  assert.notEqual(f.library.list()[0].url, previewUrl, 'decoded browser previews must not mask the newly selected full-size original');
  const saved = JSON.parse(readFileSync(f.manifest)); assert.equal(saved.records[0].file, f.record.originalFile);
  await f.library.ensureOriginal(f.record.id); assert.equal(calls, 1);
});
test('failed downloads retain the working preview and do not alter the manifest', async t => {
  const f = fixture(t), before = readFileSync(f.manifest, 'utf8');
  t.mock.method(globalThis, 'fetch', async () => { throw Error('offline'); });
  await assert.rejects(f.library.ensureOriginal(f.record.id), /暂时无法下载/);
  assert.equal(readFileSync(f.manifest, 'utf8'), before); assert.deepEqual(readdirSync(f.dir), ['preview.png']);
});
test('unapproved origins and escaping destination paths are rejected before a network request', async t => {
  const f = fixture(t); let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; throw Error('unexpected request'); });
  writeFileSync(f.manifest, JSON.stringify({ records: [{ ...f.record, originalUrl: 'https://example.org/image.png' }] }));
  await assert.rejects(f.library.ensureOriginal(f.record.id), /来源未授权/);
  writeFileSync(f.manifest, JSON.stringify({ records: [{ ...f.record, originalFile: '../../../outside.png' }] }));
  await assert.rejects(f.library.ensureOriginal(f.record.id), /路径无效/); assert.equal(calls, 0);
});
test('invalid image bytes leave neither an original nor a partial image', native, async t => {
  const f = fixture(t);
  t.mock.method(globalThis, 'fetch', async () => new Response('not an image'));
  await assert.rejects(f.library.ensureOriginal(f.record.id));
  assert.deepEqual(readdirSync(f.dir), ['preview.png']); assert.equal(f.library.records()[0].previewOnly, true);
});
test('deleting a preview does not silently recreate it from the internet', async t => {
  const f = fixture(t); unlinkSync(resolve(f.dir, 'preview.png')); let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; });
  await assert.rejects(f.library.ensureOriginal(f.record.id), /已删除或移动/); assert.equal(calls, 0);
});

test('library browsing and selection reject a directory junction outside the canonical root', async t => {
  const f = fixture(t), outside = resolve(f.root, 'outside');
  mkdirSync(outside); writeFileSync(resolve(outside, 'preview.png'), 'outside image');
  symlinkSync(outside, resolve(f.dir, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  const record = { ...f.record, file: f.record.file.replace('preview.png', 'escape/preview.png') };
  writeFileSync(f.manifest, JSON.stringify({ records: [record] }));
  assert.deepEqual(f.library.list(), []);
  await assert.rejects(f.library.ensureOriginal(record.id), /已删除或移动/);
});
