import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, existsSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createStorage } from '../storage.mjs';

function fixture(t, projectStorage = true, reveal) {
  const temp = mkdtempSync(resolve(tmpdir(), 'studio-folder-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const output = resolve(temp, 'output');
  mkdirSync(output);
  const job = { id: 'aa-11', status: 'running', section: 'image', createdAt: '2026-01-02T00:05:00Z', outputs: [] };
  const calls = [];
  const state = { jobs: [job], projects: [], uploads: {}, assets: [] };
  const storage = createStorage({ comfyRoot: temp, projectStorage }, state, resolve(temp, 'data'), reveal || (async path => {
    calls.push(path);
    return { focused: true, selected: path.endsWith('.mp4') };
  }));
  function plan(prefix, type = 'SaveImage') {
    job.workflowSnapshot = { graph: { 2: { class_type: type, inputs: { filename_prefix: prefix } } } };
  }
  async function open(id = job.id, expected = 200) {
    let result;
    const ok = await storage.handle({ method: 'POST' }, {}, new URL('http://localhost/api/jobs/' + id + '/folder'), (_, status, data) => {
      assert.equal(status, expected);
      result = data;
    });
    assert.equal(ok, true);
    return result;
  }
  return { temp, output, calls, state, storage, job, open, plan };
}

test('a pending image opens its saved workflow destination even across midnight', async t => {
  const h = fixture(t);
  const dir = 'AIGC项目/独立创作/2026-01-01/图片';
  h.plan(dir + '/' + h.job.id);
  const folder = resolve(h.output, dir);
  assert.equal(existsSync(folder), false);
  for (const status of ['submitting', 'queued', 'running', 'recovering']) {
    h.job.status = status;
    const result = await h.open();
    assert.equal(result.path, folder);
    assert.equal(result.file, undefined);
    assert.equal(existsSync(folder), true);
    assert.equal(h.calls.at(-1), folder);
  }
  assert.deepEqual(h.job.outputs, []);
});

test('a project video opens the shot folder, then selects the real final file over temp and planned paths', async t => {
  const h = fixture(t);
  const shot = { id: 'f2', title: '街角' }, project = { id: 'bf', name: '短片', shots: [shot] };
  h.state.projects.push(project);
  Object.assign(h.job, { section: 'video', projectId: project.id, shotId: shot.id });
  h.plan(h.storage.prefix(h.job, h.job.id, 'video'), 'SaveVideo');
  assert.equal((await h.open()).path, resolve(h.storage.shotFolder(project, shot), '视频'));
  const subfolder = 'AIGC项目/已有 目录', filename = '成品 [1].mp4';
  const path = resolve(h.output, subfolder);
  mkdirSync(path, { recursive: true });
  writeFileSync(resolve(path, filename), 'test');
  h.job.status = 'success';
  h.job.outputs = [{ type: 'temp', kind: 'image', filename: 'preview.png' }, { type: 'output', kind: 'video', subfolder, filename }];
  const result = await h.open();
  assert.equal(result.path, path);
  assert.equal(result.file, resolve(path, filename));
  assert.equal(h.calls.at(-1), result.file);
  assert.equal(result.selected, true);
});

test('a background Explorer window or a launch error offers an explicit fallback', async t => {
  const h = fixture(t, true, async () => ({ focused: false, reused: true }));
  const result = await h.open();
  assert.match(result.message, /任务栏/);
  assert.equal(result.reused, true);
  const f = fixture(t, true, async () => { throw Error('打开文件位置失败'); });
  const failed = await f.open(f.job.id, 500);
  assert.match(failed.error, /复制路径/);
  assert.ok(existsSync(failed.path));
});

test('an active video refinement uses its final managed destination without a graph', async t => {
  const h = fixture(t);
  Object.assign(h.job, { section: 'video', template: 'video-upscale' });
  const folder = (await h.open()).path;
  assert.equal(folder, resolve(h.storage.root, '独立创作', '2026-01-02', '视频'));
  assert.equal(existsSync(folder), true);
});

test('standard output folder still works when project organization is disabled', async t => {
  const h = fixture(t, false);
  h.plan('aigc-studio/' + h.job.id);
  assert.equal((await h.open()).path, resolve(h.output, 'aigc-studio'));
});

test('unknown, failed, cancelled, removed or missing works never open or recreate paths', async t => {
  const h = fixture(t);
  await assert.rejects(h.open('dead'), { status: 404 });
  for (const status of ['failed', 'cancelled', 'success']) {
    h.job.status = status;
    await assert.rejects(h.open(), { status: 404 });
  }
  h.job.outputs = [{ kind: 'image', type: 'output', filename: 'lost.png', subfolder: 'known' }];
  mkdirSync(resolve(h.output, 'known'));
  await assert.rejects(h.open(), /移走|移动|丢失|删除/);
  h.job.deletedAt = '2026-01-02';
  writeFileSync(resolve(h.output, 'known/lost.png'), 'test');
  await assert.rejects(h.open(), { status: 404 });
  assert.deepEqual(h.calls, []);
});

test('workflow destinations cannot escape the output root through traversal or directory links', async t => {
  const h = fixture(t);
  const outside = resolve(h.temp, 'elsewhere');
  mkdirSync(outside);
  mkdirSync(h.storage.root);
  symlinkSync(outside, resolve(h.storage.root, 'link'), 'junction');
  for (const base of ['AIGC项目/../../elsewhere', 'AIGC项目/link']) {
    h.plan(base + '/new/' + h.job.id);
    await assert.rejects(h.open(), { status: 400 });
    assert.equal(existsSync(resolve(outside, 'new')), false);
  }
  assert.deepEqual(h.calls, []);
});
