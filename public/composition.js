export const referenceRoles = [
  { id: 'person', name: '人物 A', hint: '五官、发型与身份；未指定服装时沿用本图服装' },
  { id: 'personB', name: '人物 B', hint: '第二位人物的身份；未指定 B 服装时沿用本图服装' },
  { id: 'outfit', name: '人物 A 的服装', hint: '只参考服装，不继承模特的脸和体型' },
  { id: 'outfitB', name: '人物 B 的服装', hint: '只作用于人物 B；不继承模特的脸、体型或背景' },
  { id: 'pose', name: '姿势／构图', hint: '动作、机位、人物占比与遮挡；不继承其人物外观' },
  { id: 'scene', name: '场景', hint: '环境、材质、光照；按当前景别呈现局部' }
];
export const compositionStyles = {
  reference: '跟随参考图',
  realistic: '自然写实',
  film: '电影胶片',
  studio: '摄影棚角色定稿',
  illustration: '插画',
  render: '3D 角色'
};
export const compositionSizes = ['768x1024', '1024x768', '1024x1024', '720x1280', '1280x720', '576x1024', '1024x576', '1152x2048', '2048x1152', '1536x2048', '2048x1536', '2048x2048'];
export const compositionModels = {
  flux3: 'FLUX 3 Image Klein · 写实参考',
  flux2: 'FLUX.2 Klein 4B · 快速',
  qwen21: 'Qwen-Image 2.1 Turbo · 中文',
  ideogram46: 'Ideogram 4.6 Dev · 编辑'
};
export const finishOptions = { kandinsky: '省显存 · Kandinsky 精修到 2K', realesrgan: '快速 · Real-ESRGAN 放大到 2K', native: '原生 2K · 显存占用高' };
export function normalizeFinish(size, value = 'native') {
  if (!Object.hasOwn(finishOptions, value) || (value !== 'native' && !size.includes('2048'))) throw Error('请选择对应的 2K 输出方式。');
  return value;
}
export function sizeLabel(size) {
  const [w, h] = size.split('x').map(Number);
  const ratio = w === h ? '方形' : w * 16 === 9 * h ? '竖版 9:16' : w * 9 === 16 * h ? '横版 16:9' : w < h ? '竖版 3:4' : '横版 4:3';
  return (Math.max(w, h) === 2048 ? '2K · ' : Math.min(w, h) === 576 ? '预览 · ' : '') + ratio + ' · ' + w + ' × ' + h;
}
export function imageStage(job) {
  if (job?.section !== 'image' || job.status !== 'running') return '';
  const graph = job.workflowSnapshot?.graph, node = graph?.[job.node];
  if (!node) return '';
  if (node.class_type === 'SamplerCustomAdvanced') {
    return graph[node.inputs.sigmas?.[0]]?.class_type === 'KandinskyImageSRScheduler' ? '分块精修' : '生成画面';
  }
  return ({
    TextGenerateV2: '本机扩写提示词', Ideogram46MagicPrompt: '本机扩写提示词',
    TextEncodeQwenImage21: '处理提示词和参考图', CLIPTextEncode: '处理提示词', ReferenceMultiLatent: '处理参考图',
    KSampler: '生成画面', VAEDecode: '解码画面', VAEDecodeTiled: '分块解码画面',
    SplitImageToTileList: '准备精修分块', ImageMergeTileList: '合并精修分块', ColorTransfer: '校正色彩',
    ImageUpscaleWithModel: '放大画面', SaveImage: '保存图片'
  })[node.class_type] || '';
}
export function outputHint(size, finish) {
  if (!size.includes('2048')) return '8GB 显存建议先确认构图。满意后可以直接精修这张图。';
  if (finish === 'native') return '直接按所选 2K 尺寸采样，8GB 显存可能不足，耗时较长。';
  const draft = size.split('x').map(n => Number(n) / 2).join(' × ');
  return '先生成 ' + draft + '，再放大到 ' + size.replace('x', ' × ') + '。只保存最终图。';
}
const styleText = {
  reference: '统一参考图的画风、材质和光照，保持完整连贯的单幅画面。',
  realistic: '自然写实摄影，真实皮肤与布料质感，合理人体比例，自然光影，克制的表情，不使用过度磨皮。',
  film: '写实电影镜头，自然肤色，柔和光影层次，轻微胶片颗粒，统一色温，避免过度锐化。',
  studio: '摄影棚角色定稿照，简洁背景，均匀柔光，脸部清晰；人物数量遵循所选人物，不制作多视图排版。',
  illustration: '统一的精细插画风格，清晰的轮廓和色彩层次，人物与环境画风协调。',
  render: '统一的 3D 角色渲染风格，连贯的材质、体积与光影，合理身体比例。'
};
export function normalizeComposition(value = {}) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.references)) throw Error('请选择人物和参考图片。');
  const seen = new Set();
  const references = value.references.map(ref => {
    if (!ref || !referenceRoles.some(role => role.id === ref.role) || seen.has(ref.role)) throw Error('参考用途无效或重复，请重新选择。');
    seen.add(ref.role);
    if (typeof ref.uploadId !== 'string' || !/^[a-f0-9-]{36}$/.test(ref.uploadId)) throw Error('参考图片编号无效，请重新选择。');
    return { role: ref.role, uploadId: ref.uploadId, name: String(ref.name || referenceRoles.find(r => r.id === ref.role).name).slice(0, 80) };
  }).sort((a, b) => referenceRoles.findIndex(r => r.id === a.role) - referenceRoles.findIndex(r => r.id === b.role));
  if (!references.some(ref => ref.role === 'person')) throw Error('请先选择人物 A。');
  if (seen.has('outfitB') && !seen.has('personB')) throw Error('请先选择人物 B，再指定人物 B 的服装。');
  if (references.length < 2 || references.length > 6) throw Error('请选择人物，并至少添加一张姿势、服装、场景或人物 B 参考，合计最多 6 张。');
  const imageRoles = new Map();
  for (const ref of references) {
    const previous = imageRoles.get(ref.uploadId);
    if (previous && [previous, ref.role].sort().join(',') !== 'outfit,outfitB') throw Error('同一张图仅可在 A、B 的服装槽共用，其他用途请使用不同参考。');
    imageRoles.set(ref.uploadId, ref.role);
  }
  const description = String(value.description || '').trim();
  if (description.length > 2000) throw Error('补充描述最多 2000 字。');
  const mapping = String(value.mapping || '').trim();
  if (mapping.length > 300) throw Error('人物对应说明最多 300 字。');
  if (seen.has('personB') && !mapping) throw Error('双人合成请填写人物 A、B 的站位或对应关系。');
  const style = value.style || 'realistic', size = value.size || '768x1024';
  if (!Object.hasOwn(compositionStyles, style)) throw Error('请选择提供的画风。');
  if (!compositionSizes.includes(size)) throw Error('请选择提供的合成尺寸。');
  const seed = value.seed === '' || value.seed == null ? '' : Number(value.seed);
  if (seed !== '' && (!Number.isSafeInteger(seed) || seed < 0)) throw Error('种子必须是非负安全整数。');
  const model = value.model ?? 'flux2';
  if (!Object.hasOwn(compositionModels, model)) throw Error('请选择可用的合成模型。');
  const finish = normalizeFinish(size, value.finish);
  if (value.expand && !['flux3', 'ideogram46'].includes(model)) throw Error('该合成模型不支持本地扩写。');
  return { references, description, mapping, style, size, seed, model, finish, ...(value.expand === true ? { expand: true } : {}) };
}
export function composeReferencePrompt(input) {
  const c = normalizeComposition(input), has = role => c.references.some(ref => ref.role === role);
  const lines = ['依据下列参考分工，生成一幅完整的单幅画面。'];
  for (const [index, ref] of c.references.entries()) {
    const roles = {
      person: `人物 A 的脸型、五官、肤色和发型${has('outfit') ? '；服装由人物 A 的专门服装参考决定' : '，并沿用其服装'}。`,
      personB: `人物 B 的脸型、五官、肤色和发型${has('outfitB') ? '；服装由人物 B 的专门服装参考决定' : '，并沿用其服装'}；与人物 A 保持独立，不混合身份。`,
      outfit: '仅提供人物 A 的服装款式、颜色、面料和配饰，不继承服装图中模特的身份、体型或背景。',
      outfitB: '仅提供人物 B 的服装款式、颜色、面料和配饰，不继承服装图中模特的身份、体型或背景。',
      pose: '仅提供姿态、身体朝向、机位、景别、人物画面占比与遮挡关系，不继承参考人物的脸、服装或灰色白模外观。',
      scene: '仅提供环境结构、材质、色彩、道具与光照；根据当前机位和景别呈现对应局部，不强行展示全景。'
    };
    const marker = c.model === 'flux3' ? '<ref_image_' + index + '> ' : '';
    lines.push(marker + `图${index + 1}：${roles[ref.role]} 参考名称：${ref.name}。`);
  }
  lines.push(has('personB') ? `画面中仅有两位不同人物。对应关系：${c.mapping}。两人的身份、体型和各自服装分别归属，不互换、不混合。` : '画面中仅有人物 A 一位人物。');
  lines.push('每位人物设定板中的多个视角属于同一个人，服装参考中的模特不计入人物数量，不复制为多个人物。');
  lines.push(`输出画幅 ${c.size.replace('x', '×')}。保持合理的头身比、肢体长度与空间尺度；调整取景和留白，不机械拉伸人物。`);
  lines.push(styleText[c.style]);
  if (c.description) lines.push('本次画面要求：' + c.description);
  lines.push('仅生成一幅图，不制作参考拼图、多视图排版，不添加字幕或水印。');
  return lines.join('\n');
}
