const $=q=>document.querySelector(q);
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const size=n=>n==null?'未知':n>=1024**3?(n/1024**3).toFixed(2)+' GiB':n>=1048576?(n/1048576).toFixed(1)+' MiB':Math.ceil(n/1024)+' KiB';
const name=row=>row.file.split('/').at(-1);
const selected=new Set();
const qs=new URLSearchParams(location.search);
const welcome=qs.has('welcome');
const states={verified:'校验通过',present:'已有 · 未深度校验',missing:'缺失',external:'引擎已识别',ambiguous:'多份同名文件',conflict:'版本不符'};
const phases={queued:'排队中',downloading:'下载中',paused:'已暂停',checking:'正在校验',retry:'等待重试',complete:'校验通过',failed:'下载失败',authorization:'待授权'};
const origins={hf:'Hugging Face',ms:'魔搭',github:'GitHub'};
const plans=[
  ['light','轻量图片',['flux3','realesrgan']],['detail','高清图片',['flux3','kandinsky']],
  ['video','只做视频',['h3-fast']],['drama','短剧创作',['flux3','realesrgan','h3-fast']],
  ['cinema','高清短剧',['flux3','kandinsky','h3-fast']],['full','完整组合',null]
];
let data,tab='models',filter='all',last='',manualId,loading=false,trialJob,retryId;
async function api(url,body) {
  const r=await fetch(url,body?{method:'POST',headers:{'Content-Type':'application/json','X-AIGC-Local':'1'},body:JSON.stringify(body)}:{});
  const result=await r.json();
  if(!r.ok)throw Error(result.error||'操作失败');
  return result;
}
const post=(action,body={})=>api('/api/manager/'+action,body);
function notice(message='',error=false) {
  const n=$('#notice');n.hidden=!message;n.className=error?'warning':'info';n.textContent=message;
  if(error && n.getBoundingClientRect().top<0)n.scrollIntoView({block:'center'});
}
function show(value) {
  if(!['models','downloads','environment','ready'].includes(value))value='models';
  tab=value;
  for (const el of document.querySelectorAll('main > section')) el.hidden=el.id!==tab;
  for (const el of document.querySelectorAll('nav button')) el.classList.toggle('active',el.dataset.tab===tab);
  document.querySelectorAll('.steps li').forEach((el,i)=>el.classList.toggle('active',i===(tab==='ready'?3:2)));
  if (data && value==='ready') renderReady();
  window.scrollTo(0,0);
}
function planIds(ids) {
  return ids || data.packs.filter(p=>p.id!=='h3-reference').map(p=>p.id);
}
function files(ids) {
  return [...new Set(data.packs.filter(p=>ids.includes(p.id)).flatMap(p=>p.files))].map(id=>data.rows[id]);
}
const task=id=>data.tasks.find(t=>t.id===id);
const pending=t=>t && ['queued','downloading','retry','checking'].includes(t.status);
const missing=rows=>rows.filter(r=>r.status==='missing' && !pending(task(r.id)));
const remaining=row=>{
  const t=task(row.id);
  return t && t.status!=='complete'?Math.max(0,row.bytes-t.bytes):row.bytes;
};
const chosenRows=()=>retryId?[data.rows[retryId]]:files([...selected]);
const sum=rows=>rows.reduce((n,r)=>n+remaining(r),0);
const source=row=>row.github?'github':$('#source').value==='hf'||!row.ms?'hf':'ms';
const link=(url,label)=>'<a class="external" href="'+esc(url)+'" target="_blank" rel="noopener noreferrer">'+esc(label)+' ↗</a>';
const action=(key,id,text)=>'<button data-action="'+key+'" data-id="'+esc(id)+'">'+esc(text)+'</button>';
function selection() {
  const rows=chosenRows(), needed=missing(rows),bytes=sum(needed);
  const reserved=data.tasks.filter(pending).reduce((n,t)=>n+Math.max(0,t.total-t.bytes),0);
  const short=data.free===null || bytes+reserved>data.free;
  const restricted=needed.filter(r=>source(r)==='hf'&&r.approval);
  const gated=[...new Set(restricted.map(r=>r.approval))];
  $('#auth').hidden=!gated.length;
  if(!gated.length)$('#token').value='';
  $('#auth-links').innerHTML='以下模型需要授权　'+gated.map(url=>link(url,url.split('/').at(-1))).join('　');
  $('#total').textContent=retryId?'仅重试 '+name(rows[0])+' · '+size(bytes):selected.size?'已选 '+selected.size+' 项 · 需下载 '+needed.length+' 个文件，共 '+size(bytes):'尚未选择功能';
  $('#authorize').hidden=!restricted.length;
  $('#authorize').textContent=restricted.length+' 个文件需要授权';
  $('#capacity').textContent=(short?'磁盘空间不足或不可读　':'')+'可用 '+size(data.free)+' · 已有或排队中 '+rows.filter(r=>['verified','present','external'].includes(r.status)||pending(task(r.id))).length+' 个'+(rows.some(r=>['conflict','ambiguous'].includes(r.status))?' · 请核对冲突文件':'');
  $('#download').disabled=short||!needed.length||loading;
  $('#selection').innerHTML=needed.map(row=>'<li>'+esc(name(row))+' · '+origins[source(row)]+' · '+size(remaining(row))+(restricted.includes(row)?' · 需要授权':'')+'</li>').join('')||'<li>没有待下载文件</li>';
  for (const el of document.querySelectorAll('[data-pack]')) el.checked=selected.has(el.dataset.pack);
  for (const el of document.querySelectorAll('[data-plan]')) {
    const ids=planIds(plans.find(p=>p[0]===el.dataset.plan)[2]);
    el.setAttribute('aria-pressed',String(ids.length===selected.size&&ids.every(id=>selected.has(id))));
  }
}
function rowMarkup(r) {
  const filename=esc(name(r)), canRepair=r.status==='conflict'&&r.stamp;
  return '<div class="component"><strong>'+filename+'</strong><small>'+esc(r.file.split('/')[0])+' · '+size(r.bytes)+' · '+states[r.status]+'</small>'+
    '<div class="buttons">'+(r.status==='missing'?action('manual',r.id,'手动导入'):'')+
    (r.stamp?action('verify',r.id,'校验'):'')+action('open',r.id,'打开位置')+(canRepair?action('isolate',r.id,'保留旧版并修复'):'')+'</div></div>';
}
function renderPacks() {
  const opened=new Set([...document.querySelectorAll('details[open]')].map(d=>d.id));
  $('#presets').innerHTML=plans.map(([id,title,ids])=>{
    const n=missing(files(planIds(ids)));
    return '<button data-plan="'+id+'"><strong>'+title+(id===data.machine.recommendation.plan?' <em>推荐</em>':'')+'</strong><small>'+(n.length?'需下载 '+size(sum(n)):'无缺失文件')+'</small></button>';
  }).join('');
  const visible=data.packs.filter(pack=>{
    if(pack.id==='h3-reference' && pack.issues.some(x=>x.includes('实验选项')))return false;
    const kind=pack.id.endsWith('-expand')||pack.id==='h3-reference'?'extras':pack.id.startsWith('h3-')?'video':'image';
    return filter==='all'||filter===kind;
  });
  $('#packs').innerHTML=visible.map(p=>{
    const state=p.ready?'工作流就绪':p.conflicts.length?'需核对文件':p.missing.length?'缺少 '+p.missing.length+' 项':data.connected?'检查节点':'引擎离线';
    const n=missing(files([p.id]));
    const issues=p.issues.filter(s=>!p.missing.some(id=>s.includes(name(data.rows[id]))));
    return '<article id="pack-'+p.id+'"><label><input type="checkbox" data-pack="'+p.id+'"><span><strong>'+esc(p.title)+'</strong><small>'+esc(p.model)+'</small></span><span class="tag '+(p.ready?'good':'')+'">'+state+'</span></label>'+
      '<p>'+esc(p.summary)+'</p><div class="row"><b>'+(n.length?'需下载 '+size(sum(n)):p.missing.length?'下载队列中':p.files.length+' 个组件')+'</b>'+link(p.link,p.license)+'</div>'+
      '<details id="details-'+p.id+'" '+(opened.has('details-'+p.id)?'open':'')+'><summary>组件明细与检查结果</summary>'+
      (issues.length?'<aside class="warning">'+issues.map(esc).join('<br>')+'<br>请核对 ComfyUI 版本和节点，下载权重无法补齐节点。</aside>':'')+
      p.files.map(id=>rowMarkup(data.rows[id])).join('')+'</details></article>';
  }).join('');
  $('#installed').textContent=data.packs.filter(p=>p.ready).length+' 项工作流就绪';
  selection();
}
function tasks() {
  const values=data.tasks;
  $('#count').textContent=values.filter(t=>t.status!=='complete').length||'';
  const box=$('#tasks');
  if(!values.length)box.innerHTML='<div class="panel">还没有下载任务。请选择你要使用的功能。</div>';
  else {
    for(const item of box.querySelectorAll(':scope > div')) if (!values.some(t=>t.id===item.dataset.task))item.remove();
    for (const t of values) {
      const r=data.rows[t.id];
      let el=box.querySelector('[data-task="'+t.id+'"]');
      if(!el) {el=document.createElement('div');el.className='panel';el.dataset.task=t.id;box.append(el);}
      if (el.dataset.phase!==t.status) {
        el.dataset.phase=t.status;
        el.innerHTML='<div class="row"><strong>'+esc(name(r))+'</strong><span class="tag">'+phases[t.status]+'</span></div><progress></progress><small></small><div class="buttons">'+
          (pending(t)?action('pause',r.id,'暂停'):t.status!=='complete'?action('resume',r.id,t.status==='authorization'?'前往授权':'继续')+(r.ms&&r.hf?action('source',r.id,'更换来源'):''):'')+
          (t.status==='complete'?'':action('cancel',r.id,'取消'))+action('open',r.id,'打开目录')+'</div>';
      }
      el.querySelector('progress').value=t.bytes/t.total;
      const speed=t.speed&&t.status==='downloading'?' · '+size(t.speed)+'/s · 约剩 '+Math.ceil((t.total-t.bytes)/t.speed/60)+' 分钟':'';
      el.querySelector('small').textContent=origins[t.source]+' · '+size(t.bytes)+' / '+size(t.total)+' · '+Math.floor(t.bytes/t.total*100)+'%'+speed+(t.error?' · '+t.error:'');
    }
  }
  const c=data.checking;
  $('#check').textContent=!c?'':c.status==='done'?'检查完成，'+c.count+' 个文件，需核对 '+c.errors.length+' 个。':'校验中 '+c.count+' / '+c.total+'　'+esc(name(data.rows[c.id]))+'　'+size(c.bytes);
}
function environment() {
  const m=data.machine,h=data.health,g=m.gpus[0];
  const values=[['系统',m.system+' · '+m.arch],['显卡',g?g.name+' · '+g.driver:'未检测到 NVIDIA 驱动'],['内存',size(m.memory)],
    ['Node.js',m.node],['Python',h.python||'待检查'],['媒体依赖',h.missing.length?h.missing.join('、')+' 缺失':h.python?'已通过导入检查':'未知'],
    ['视频精修依赖',h.upscale?'已发现 torch 与 spandrel':'需要 torch 与 spandrel'],['引擎',data.engine+' · '+(data.connected?'已连接':'未连接')],
    ['ComfyUI',data.comfyRoot],['模型目录',data.root],['磁盘剩余',size(data.free)]];
  $('#environment-list').innerHTML=values.map(([k,v])=>'<div class="stat"><span>'+k+'</span><strong>'+esc(v)+'</strong></div>').join('')+
    '<aside>'+esc(m.recommendation.advice)+' '+h.warnings.map(esc).join(' ')+'</aside><div class="buttons">'+
    (!data.connected?action('start','','启动引擎'):'')+(h.missing.length?action('media','','补齐媒体依赖'):'')+
    action('open','','打开模型目录')+action('shortcut','','创建桌面快捷方式')+'</div>';
  $('#shared').innerHTML=[...new Set([...data.extra,...Object.values(h.folders).flat()])].map(p=>'<small>'+esc(p)+'</small>').join('');
}
function renderReady() {
  $('#summary').innerHTML=data.packs.filter(p=>p.id!=='h3-reference').map(p=>'<div class="stat"><span>'+esc(p.title)+'</span><strong>'+ (p.ready?'✓ 就绪':p.missing.length?'待安装':'待检查')+'</strong></div>').join('');
  const choices=data.packs.filter(p=>p.ready&&!p.id.endsWith('-expand')&&p.id!=='h3-reference');
  const old=$('#trial').value;
  $('#trial').replaceChildren(...choices.map(p=>new Option(p.model,p.id)));
  if(choices.some(p=>p.id===old))$('#trial').value=old;
  setTrial();
}
function setTrial() {
  const value=$('#trial').value,video=value.startsWith('h3-');
  const upscale=['realesrgan','kandinsky'].includes(value);
  $('#test-file').hidden=!(video||upscale||value==='flux2');
  $('#test').disabled=!$('#trial').value||!!trialJob;
  $('#test').textContent=!$('#trial').value?'需安装可独立试跑的模型':video?'生成 3 秒测试视频':upscale?'放大至 2K':value==='flux2'?'测试单图编辑':'生成测试图片';
}
async function trial() {
  const model=$('#trial').value,video=model.startsWith('h3-');
  const template=model==='flux2'?'flux-edit':model;
  $('#test').disabled=true;
  try {
    const images=[];
    if(!$('#test-file').hidden) {
      const file=$('#frame').files[0];
      if(!file||file.size>20*1024*1024)throw Error('请选择一张 20 MB 以内的 PNG、JPG 或 WebP 图片。');
      const r=await fetch('/api/uploads',{method:'POST',body:file,headers:{'Content-Type':file.type}});
      const upload=await r.json();if(!r.ok)throw Error(upload.error);
      images.push(upload.id);
    }
    const job=await api('/api/jobs',{template,images,seed:42,size:'512x512',prompt:video?'Static camera. Subtle natural motion.':model==='flux2'?'保留原图主体和构图，将光线调整为温暖的傍晚光。':'柔和的窗边光线，木桌上一只白色陶杯，静物摄影。',
      ...(video?{video:{frames:73,profile:'draft',sound:'mute',aspect:'source'}}:{})});
    trialJob=job.id;
    $('#trial-result').textContent='任务已提交。你可以进入工作台，在「我的作品」查看。';
  }catch(e){$('#trial-result').textContent=e.message;}finally{setTrial();}
}
const signature=()=>JSON.stringify([data.tasks.map(t=>[t.id,t.status]),data.checking?.status]);
async function scan(refresh=false) {
  if(loading)return;
  loading=true;$('#refresh').disabled=true;
  try {
    data=await api('/api/manager/scan'+(refresh?'?refresh=1':''));
    $('#hardware').textContent=data.machine.recommendation.tier+'　·　'+data.machine.recommendation.advice;
    last=signature();
    renderPacks();environment();tasks();if(tab==='ready')renderReady();
  } finally {loading=false;$('#refresh').disabled=false;if(data)selection();}
}
function choosePlan(ids,fileId) {
  retryId=fileId;
  selected.clear();
  for (const id of ids)selected.add(id);
  selection();
}
async function download(ids) {
  const token=$('#auth').hidden?'':$('#token').value.trim();
  $('#token').value='';
  await post('download',{ids,source:$('#source').value,token});
  retryId=undefined;
  show('downloads');await scan();
}
async function perform(key,id) {
  if (key==='manual') {
    $('#token').value='';
    manualId=id;$('#file-hint').textContent=name(data.rows[id])+' · '+size(data.rows[id].bytes);
    $('#file-path').value='';$('#manual-error').textContent='';$('#manual').showModal();return;
  }
  if(key==='source'||key==='resume'&&(task(id).status==='authorization'||data.rows[id].approval&&task(id).source==='hf')) {
    if (key==='resume' && task(id).source==='hf') $('#source').value='hf';
    choosePlan([],id);show('models');$('#selection').hidden=false;$('#sources').scrollIntoView({block:'center'});
    if(!$('#auth').hidden)$('#token').focus();return;
  }
  if(key==='resume') {
    await post('download',{ids:[id],source:task(id).source==='github'?'auto':task(id).source});
  } else if(key==='verify') {
    await post('verify',{id});show('environment');
  } else if(key==='isolate') {
    if(!confirm('会将当前同名文件改名保留。原模型暂时停用，仍会占用磁盘。继续后可重新选择下载。'))return;
    const {backup}=await post('isolate',{id,stamp:data.rows[id].stamp});
    notice('原件保存在 '+backup+'。可勾选对应功能下载正确版本。');
  } else {
    if(key==='cancel'&&!confirm('取消该任务并移除未完成的下载？'))return;
    if(key==='media'&&!confirm('允许在当前 ComfyUI Python 中补装缺失的媒体依赖？'))return;
    await post(key,{id});
    if(key==='shortcut')notice('已创建桌面快捷方式。');
    if(key==='open'||key==='shortcut')return;
  }
  await scan(['media','start'].includes(key));
}
async function click(e) {
  const el=e.target.closest('button');if(!el||el.disabled)return;
  const {action:key,id,tab:next,plan,filter:kind}=el.dataset;
  const original=el.textContent;
  if(next) {show(next);return;}
  if(!data && el.id!=='refresh')return;
  notice();
  if(plan) {choosePlan(planIds(plans.find(p=>p[0]===plan)[2]));return;}
  if(kind) {
    filter=kind;
    document.querySelectorAll('[data-filter]').forEach(b=>b.classList.toggle('active',b===el));
    renderPacks();return;
  }
  if(el.id==='none'){choosePlan([]);return;}
  if(el.id==='authorize'){$('#auth').scrollIntoView({block:'center'});$('#token').focus();return;}
  if(el.id==='download-list'){$('#selection').hidden=!$('#selection').hidden;return;}
  if(el.id==='close'){$('#manual').close();return;}
  if(el.id==='test')return trial();
  el.disabled=true;
  const progress=setTimeout(()=>{el.textContent='处理中…';},300);
  try {
    if(key) await perform(key,id);
    else if(el.id==='refresh') {await scan(true);notice('已重新检测模型与工作流。');}
    else if(el.id==='download') await download(missing(chosenRows()).map(r=>r.id));
    else if(el.id==='clear'){await post('clear');await scan();}
    else if(el.id==='skip'||el.id==='finish'){await scan();show('ready');}
    else if(el.id==='choose'||el.id==='browse') {
      const {path}=await post(el.id==='choose'?'choose':'folder');if(path)$(el.id==='choose'?'#file-path':'#shared-path').value=path;
    } else if(el.id==='import') {
      await post('import',{id:manualId,path:$('#file-path').value});$('#manual').close();await scan();notice('模型已校验并导入。');
    } else if(el.id==='share') {
      await post('share',{path:$('#shared-path').value});$('#shared-path').value='';await scan(true);notice('已添加共享路径。请在队列空闲时关闭 ComfyUI，然后双击启动工作台。');
    }
  } catch(e) {
    if($('#manual').open)$('#manual-error').textContent=e.message;
    else notice(e.message,true);
  } finally { clearTimeout(progress);el.textContent=original;el.disabled=false;if(data)selection(); }
}
$('#source').onchange=()=>selection();
$('#trial').onchange=setTrial;
$('#packs').onchange=e=>{const id=e.target.dataset.pack;if(id){retryId=undefined;if(e.target.checked)selected.add(id);else selected.delete(id);selection();}};
document.addEventListener('click',click);
$('.steps').hidden=$('#skip').hidden=!welcome;
if(welcome)$('#return').textContent='直接进入工作台　↗';
show(qs.get('tab'));
try {
  await scan();
  const id=qs.get('feature'), pack=data.packs.find(p=>p.id===id||p.variants.includes(id));
  if(pack && id) {
    choosePlan([pack.id]);
    const details=$('#details-'+pack.id);
    if(details){details.open=true;details.scrollIntoView({block:'center'});}
  }
} catch(e) {notice(e.message,true);}
let polling=false;
setInterval(async()=>{
  if(polling||!data||loading)return;
  polling=true;
  try {
    if(trialJob) {
      const job=(await api('/api/jobs')).find(j=>j.id===trialJob);
      if(!job||['success','failed','cancelled'].includes(job.status)) {
        $('#trial-result').textContent=job?.status==='success'?'试生成完成，结果已保存到「我的作品」。':job?.error||'任务已停止。';
        trialJob=null;setTrial();
      }
    }
    const status=await api('/api/manager/status');
    data.tasks=status.tasks;data.checking=status.checking;
    tasks();
    if(signature()!==last)await scan();
  }catch(e){notice(e.message,true);}finally{polling=false;}
},1500);
