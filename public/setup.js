const $=q=>document.querySelector(q);
const gib=n=>(n/1024**3).toFixed(1)+' GiB';
let machine,mode,timer;
const paths={};
async function api(name,body) {
  const res=await fetch('/api/setup/'+name,body?{method:'POST',headers:{'Content-Type':'application/json','X-AIGC-Local':'1'},body:JSON.stringify(body)}:{});
  const data=await res.json();
  if (!res.ok) throw Error(data.error);
  return data;
}
function error(e) {
  $('#error').hidden=!e;
  $('#error').textContent=e?.message==='Failed to fetch'?'连接中断，请重新双击启动我的 AIGC。':e?.message||'';
}
function page(id) {
  error(null);
  for (const section of document.querySelectorAll('section')) section.hidden=section.id!==id;
  document.querySelectorAll('.steps li').forEach((el,i)=>el.classList.toggle('active',i===(id==='detect'?0:1)));
}
async function detect() {
  clearTimeout(timer);
  machine=null;
  page('detect');
  $('#next').disabled=$('#retry').disabled=true;
  const card=$('#hardware');
  card.textContent='正在检测硬件和已有的 ComfyUI…';
  try {
    machine=await api('detect');
    card.replaceChildren();
    const gpu=machine.gpus[0];
    for (const [label,value] of [
      ['系统',machine.system+' · '+machine.arch],['显卡',gpu?gpu.name+' · '+Math.round(gpu.mib/1024)+' GB':'未检测到 NVIDIA 显卡'],
      ['内存',Math.round(machine.memory/1024**3)+' GB'],['显卡驱动',gpu?.driver||'待检查'],
      ['可用空间',machine.drives.map(d=>d.name+' '+gib(d.free)).join('　')||gib(machine.free)],
      ['Node.js',machine.node],['ComfyUI',machine.roots.length?'找到 '+machine.roots.length+' 个便携环境':'未检测到，可选择安装或手动指定']
    ]) {
      const line=document.createElement('div');line.className='stat';
      const name=document.createElement('span');name.textContent=label;
      const content=document.createElement('strong');content.textContent=value;
      line.append(name,content);card.append(line);
    }
    const note=document.createElement('aside');note.textContent=machine.warning||machine.recommendation.advice;
    card.append(note);
    $('#found').replaceChildren(...machine.roots.map(root=>new Option(root,root)));
    paths.existing=machine.roots[0]||'';
    paths.new=machine.location;
    $('[value="new"]').disabled=!machine.engine;
    mode=null;selectMode(machine.roots.length||!machine.engine?'existing':'new');
    $('#next').disabled=false;
  } catch(e) {error(e);}
  finally {$('#retry').disabled=false;}
}
function selectMode(value) {
  if (mode) paths[mode]=$('#dir').value;
  const fresh=value==='new';
  mode=value;
  $('input[value="'+mode+'"]').checked=true;
  $('#dir').value=paths[mode];
  $('#found-row').hidden=fresh || !machine.roots.length;
  $('#media-row').hidden=fresh;
  $('#dirlabel').textContent=fresh?'安装到此文件夹下':'ComfyUI 所在文件夹';
  $('#guide').textContent=fresh?'将在选定位置新建 ComfyUI_windows_portable。请至少预留 14 GiB 用于下载和解压。':'可选择便携版根目录或其 ComfyUI 子目录。仅选择你信任的本机环境。';
  $('#details').textContent=fresh?'将下载 ComfyUI v0.50.0（约 '+gib(machine.engine.bytes)+'）与 7-Zip 解压工具。校验后解压，检查媒体组件并启动。':'检测到已运行的后台会直接复用。不会更新现有 ComfyUI、PyTorch 或显卡驱动。';
  $('#start').textContent=fresh?'下载并安装引擎　→':'连接并配置　→';
}
async function poll() {
  clearTimeout(timer);
  try {
    const s=await api('status');
    if (s.phase==='idle') return detect();
    page('progress');
    const done=s.phase==='done',problem=s.phase==='error';
    $('#phase').textContent=done?'本机环境准备好了':problem?'配置暂时停止':'正在配置本机环境';
    $('#message').textContent=[s.message,...(s.warnings||[])].join('\n');
    $('#size').textContent=s.total?gib(s.bytes)+' / '+gib(s.total)+' · '+Math.floor(s.bytes/s.total*100)+'%':s.root||'';
    const meter=$('#meter');
    meter.hidden=problem;
    if (s.total || done) meter.value=done?1:s.bytes/s.total;
    else meter.removeAttribute('value');
    $('#pause').hidden=s.phase!=='download';
    $('#recover').hidden=!problem;
    $('#continue').hidden=!done;
    if (done) {
      $('#continue').href=s.url+'/manager?welcome=1';
      if (!s.warnings?.length) location.replace($('#continue').href);
      return;
    }
    if (problem) {
      if (s.root) paths.existing=s.root;
      $('#recover').onclick=async()=>{if(!machine)await detect();if (s.root && machine){selectMode('existing');$('#dir').value=s.root;}if(machine)page('location');};
      return;
    }
    timer=setTimeout(poll,900);
  } catch(e) {error(e);timer=setTimeout(poll,3000);}
}
$('#next').onclick=()=>page('location');
$('#back').onclick=()=>page('detect');
$('#retry').onclick=detect;
$('#found').onchange=e=>{$('#dir').value=e.target.value;};
for (const radio of document.querySelectorAll('[name=mode]')) radio.onchange=()=>selectMode(radio.value);
$('#browse').onclick=async e=>{
  const button=e.currentTarget;button.disabled=true;
  try {const {path}=await api('folder',{});if(path)$('#dir').value=path;}
  catch(e){error(e);}finally{button.disabled=false;}
};
$('#start').onclick=async()=>{
  $('#start').disabled=true;
  try {
    await api('start',{mode,path:$('#dir').value,media:$('#media').checked,shortcut:$('#shortcut').checked});
    await poll();
  } catch(e) {error(e);} finally {$('#start').disabled=false;}
};
$('#pause').onclick=()=>api('pause',{}).catch(error);
void poll();
