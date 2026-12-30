import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { transfer, createTransfers, downloadSource } from '../model-transfer.mjs';

const payload = '0123456789';
const digest = createHash('sha256').update(payload).digest('hex');
const file = {file:'sample.test',bytes:payload.length,sha256:digest,
  hf:'https://huggingface.co/example/blob',ms:'https://modelscope.cn/example/blob'};
const wait = async()=>{};
function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'studio-transfer-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const target=join(root,file.file);
  return {root,target,part:target+'.part',file,signal:new AbortController().signal,source:'hf',wait};
}
function range(start, end=9) {
  return new Response(payload.slice(start,end+1),{status:206,headers:{
    'Content-Range':'bytes '+start+'-'+end+'/10','Content-Length':String(end-start+1)}});
}
async function until(check) {
  for(let i=0;i<200;i++) { if (check()) return; await delay(10); }
  assert.fail('download did not reach expected state');
}
test('known source preference falls back only to registered providers',()=>{
  assert.equal(downloadSource(file),'ms');
  assert.equal(downloadSource(file,'hf'),'hf');
  assert.equal(downloadSource({hf:file.hf},'ms'),'hf');
  assert.equal(downloadSource({github:'https://github.com/owner/repo'},'ms'),'github');
});
test('resume, retry and checksum use the exact remaining range',async t=>{
  const setup=fixture(t), starts=[], events=[];
  writeFileSync(setup.part,'0123');
  const hash=await transfer({...setup, report:s=>events.push(s),fetchImpl:async(url,opts)=>{
    starts.push(opts.headers.Range);
    if (starts.length===1) return new Response('',{status:503});
    if (starts.length===2) return range(4,6);
    return range(7);
  }});
  assert.equal(hash,digest);
  assert.deepEqual(starts,['bytes=4-','bytes=4-','bytes=7-']);
  assert.equal(events.at(-1),'checking');
  assert.equal(readFileSync(setup.target,'utf8'),payload);
  assert.ok(!existsSync(setup.part));
});
test('short successful ranges do not consume the retry budget for a large download',async t=>{
  const setup=fixture(t), requests=[];
  await transfer({...setup,file:{...file,github:'https://github.com/example/release'},source:'github',
    fetchImpl:async(url,{headers})=>{
      requests.push(headers.Range);
      const start=Number(headers.Range.match(/^bytes=(\d+)-/)[1]);
      if(requests.length===3)return new Response(null,{status:503});
      return range(start,start+1);
    }});
  assert.deepEqual(requests,['bytes=0-9','bytes=2-9','bytes=4-9','bytes=4-9','bytes=6-9','bytes=8-9']);
  assert.equal(readFileSync(setup.target,'utf8'),payload);
});
test('GitHub requests stop at the next 16 MiB boundary and reject extra response bytes',async t=>{
  const setup=fixture(t);
  writeFileSync(setup.part,'01');
  let requested;
  await assert.rejects(transfer({...setup,file:{...file,bytes:20000000,github:'https://github.com/example/release'},source:'github',
    fetchImpl:async(url,{headers})=>{
      requested=headers.Range;
      return new Response('2345',{status:206,headers:{'Content-Range':'bytes 2-4/20000000'}});
    }}),/超出预期范围/);
  assert.equal(requested,'bytes=2-16777217');
  assert.equal(readFileSync(setup.part,'utf8'),'01');
});
test('repeated service failures exhaust retries without looping or publishing a file',async t=>{
  const setup=fixture(t);
  let requests=0;
  await assert.rejects(transfer({...setup,fetchImpl:async()=>{
    requests++;
    return new Response(null,{status:503});
  }}),/网络连接中断/);
  assert.equal(requests,4);
  assert.ok(!existsSync(setup.target));
});
test('a server ignoring Range restarts without appending duplicate bytes',async t=>{
  const setup=fixture(t);
  writeFileSync(setup.part,'stale');
  await transfer({...setup,fetchImpl:async()=>new Response(payload)});
  assert.equal(readFileSync(setup.target,'utf8'),payload);
});
test('a complete verified partial needs no network',async t=>{
  const setup=fixture(t);
  writeFileSync(setup.part,payload);
  await transfer({...setup,fetchImpl:()=>assert.fail('unexpected download')});
  assert.equal(readFileSync(setup.target,'utf8'),payload);
});
test('auth is supplied only to the original gated host, never to the redirected CDN',async t=>{
  const setup=fixture(t),requests=[];
  const token='hf_'+'a'.repeat(16);
  await transfer({...setup,file:{...file,approval:file.hf},token,fetchImpl:async(url,options)=>{
    requests.push(options);
    if(requests.length===1)return Response.redirect('https://cdn.example.org/entry');
    return new Response(payload);
  }});
  assert.equal(requests[0].redirect,'manual');
  assert.equal(requests[0].headers.Authorization,'Bearer '+token);
  assert.equal(requests[1].headers.Authorization,undefined);
});
test('malformed ranges, HTML, insecure redirects, permission failures and exhaustion preserve progress',async t=>{
  const setup=fixture(t);
  for (const [reply,pattern] of [
    [()=>range(2),/范围/],
    [()=>new Response('bad',{headers:{'content-type':'text/html'}}),/页面/],
    [()=>Response.redirect('http://example.org/a'),/HTTPS/],
    [()=>new Response(null,{status:403}),/授权/],
    [()=>new Response(null,{status:404}),/404/],
    [()=>new Response('bad',{headers:{'content-length':'3'}}),/大小/],
    [()=>{throw Error('disconnected')},/网络连接中断/]
  ]) {
    writeFileSync(setup.part,'01x');
    await assert.rejects(transfer({...setup,fetchImpl:reply}),pattern);
    assert.equal(readFileSync(setup.part,'utf8'),'01x');
    assert.ok(!existsSync(setup.target));
  }
});
test('invalid digest never reaches the model directory under a valid filename',async t=>{
  const setup=fixture(t);
  await assert.rejects(transfer({...setup,fetchImpl:()=>new Response('012345678x')}),/SHA-256/);
  assert.ok(!existsSync(setup.part)&&!existsSync(setup.target));
});
test('does not overwrite pre-existing or concurrently created originals or write through a hardlink',async t=>{
  const setup=fixture(t);
  const original=join(setup.root,'user.test');
  writeFileSync(original,'original');linkSync(original,setup.part);
  await assert.rejects(transfer({...setup,fetchImpl:()=>new Response(payload)}),/普通文件/);
  assert.equal(readFileSync(original,'utf8'),'original');
  rmSync(setup.part);
  await assert.rejects(transfer({...setup,fetchImpl:()=>{
    writeFileSync(setup.target,'preserve');
    return new Response(payload);
  }}),/已存在/);
  await assert.rejects(transfer({...setup,fetchImpl:()=>new Response(payload)}),/同名/);
  assert.equal(readFileSync(setup.target,'utf8'),'preserve');
});
test('queue deduplicates, runs sequentially, skips existing files and persists no secrets',async t=>{
  const {root}=fixture(t);
  const files={a:{...file,approval:file.hf},b:{...file,file:'b.test'},c:{...file,file:'exists.test'}};
  writeFileSync(join(root,files.c.file),'preserve');
  const token='hf_'+'b'.repeat(16);
  const calls=[];
  const transfers=createTransfers({root,dataRoot:root,files,wait,fetchImpl:async(url,{headers})=>{
    calls.push(headers.Authorization);
    await delay(25);
    return new Response(payload);
  }});
  assert.throws(()=>transfers.enqueue(['__proto__'],'auto'),/清单/);
  assert.throws(()=>transfers.enqueue(['a'],'https://other.example'),/来源/);
  assert.throws(()=>transfers.enqueue(['a'],'hf','bad'),/令牌/);
  transfers.enqueue(['a'],'hf');
  assert.equal(transfers.list()[0].status,'authorization');
  transfers.enqueue(['a','a','b','c'],'hf',token);
  transfers.enqueue(['b'],'hf',token);
  const stateFile=join(root,'model-transfers.json');
  assert.deepEqual(transfers.list().map(t=>t.status),['downloading','queued']);
  assert.ok(!readFileSync(stateFile,'utf8').includes(token));
  assert.ok(!JSON.stringify(transfers.list()).includes(token));
  await until(()=>!transfers.busy());
  assert.deepEqual(calls,['Bearer '+token,undefined]);
  assert.equal(transfers.verified.b.digest,digest);
  assert.deepEqual(transfers.list().map(t=>t.status),['complete','complete']);
  assert.equal(readFileSync(join(root,files.c.file),'utf8'),'preserve');
  transfers.clearCompleted();
  assert.deepEqual(transfers.list(),[]);
  transfers.close();
});
test('pause, restart and cancel never auto-download, including after abrupt termination',async t=>{
  const {root,part}=fixture(t);
  const files={file};
  writeFileSync(part,'0123');
  writeFileSync(join(root,'model-transfers.json'),JSON.stringify([{id:'file',source:'hf',status:'downloading'}]));
  const queue=createTransfers({root,dataRoot:root,files,wait,fetchImpl:async(url,{signal})=>{
    await delay(3000,null,{signal});
    return new Response(payload);
  }});
  assert.equal(queue.list()[0].status,'paused');
  assert.equal(queue.list()[0].bytes,4);
  queue.enqueue(['file'],'hf');
  queue.control('file','pause');
  await until(()=>!queue.busy());
  assert.equal(queue.list()[0].status,'paused');
  assert.equal(readFileSync(part,'utf8'),'0123');
  queue.enqueue(['file'],'hf');
  queue.control('file','cancel');
  await until(()=>!queue.busy());
  assert.deepEqual(queue.list(),[]);
  assert.ok(!existsSync(part));
  queue.close();
});
