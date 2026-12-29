// Local ComfyUI API graphs. Every path shares one final SaveImage node.
const qwenVL = 'qwen3vl_8b_int8_convrot.safetensors';
const fluxVAE = 'flux2-vae.safetensors';
const models = {
  flux3: ['flux3-image-klein-int8-convrot.safetensors', 'qwen3vl_4b_int8_convrot.safetensors', 'flux3', fluxVAE],
  ideogram46: ['ideogram_4.6_int8_convrot.safetensors', qwenVL, 'ideogram4', fluxVAE],
  qwen21: ['qwen_image_2.1_turbo_int8_convrot.safetensors', qwenVL, 'qwen_image', 'qwen_image_2.1_vae_bf16.safetensors']
};
const generate = { section: 'image', images: 0, maxImages: 10, flexible: true, defaultPrompt: '' };
const refine = { section: 'image', images: 1, upscale: true, defaultPrompt: '' };
export const imageTemplates = [
  { ...generate, id: 'flux3', name: 'FLUX 3 Image Klein · 多图写实', steps: 16, expand: true, description: '写实人物、服装和场景合成。建议先预览，再精修到 2K。' },
  { ...generate, id: 'qwen21', name: 'Qwen-Image 2.1 Turbo · 中文编辑', steps: 8, description: '中文编辑，单图居中裁至输出比例。模型限非商业研究或评估，商用需另行授权。' },
  { ...generate, id: 'ideogram46', name: 'Ideogram 4.6 Dev · 局部修改', steps: 12, expand: true, description: '单图编辑可保留未变化区域。多图时按编号说明参考用途。' },
  { ...refine, id: 'kandinsky', name: 'Kandinsky ImageSR 2.0 · 细节精修', steps: 1, description: '分块补充纹理并校正色彩。细节可能变化，人物建议用低强度。' },
  { ...refine, id: 'realesrgan', name: 'Real-ESRGAN · 快速放大', steps: 1, description: '使用本机 2 倍模型放大后按比例缩放到目标长边。' }
];

export function upscaleSize({ width, height }, edge) {
  if (![2048, 4096].includes(edge)) throw Error('精修长边请选择 2K 或 4K。');
  const scale = edge / Math.max(width, height);
  const w = Math.round(width * scale), h = Math.round(height * scale);
  if (Math.min(w, h) < 64) throw Error('图片过窄，请先裁剪后再精修。');
  if (scale < 1) throw Error('原图长边已超过该尺寸，请选择更高一档或直接使用原图。');
  return { size: w + 'x' + h, scale: Math.min(4, scale) };
}

function resize(image, width, height, crop = 'disabled', upscale_method = 'lanczos') {
  return { image, width, height, crop, upscale_method };
}
function enhance(add, method, original, width, height, scale, creativity) {
  if (method === 'realesrgan') {
    const upscale_model = add('UpscaleModelLoader', { model_name: 'RealESRGAN_x2plus.pth' });
    const image = add('ImageUpscaleWithModel', { upscale_model, image: original });
    return add('ImageScale', resize(image, width, height));
  }
  // Align tiles for the VAE, then restore the exact requested aspect at the end.
  const w = Math.ceil(width / 16) * 16, h = Math.ceil(height / 16) * 16;
  const image = add('ImageScale', resize(original, w, h, 'disabled', 'bicubic'));
  const pixels = add('SplitImageToTileList', { image, tile_width: 1024, tile_height: 1024, overlap: 256 });
  const vae = add('VAELoader', { vae_name: 'ae.safetensors' });
  const latent_image = add('VAEEncode', { pixels, vae });
  const model = add('UNETLoader', { unet_name: 'Kandinsky-ImageSR-2.0-INT8-ConvRot.safetensors', weight_dtype: 'default' });
  const guider = add('BasicGuider', { model, conditioning: add('ConditioningEmpty') });
  const sigmas = add('KandinskyImageSRScheduler', { scale, creativity });
  const samples = add('SamplerCustomAdvanced', { noise: add('DisableNoise'), guider, sampler: add('KSamplerSelect', { sampler_name: 'euler' }), sigmas, latent_image });
  const image_list = add('VAEDecode', { samples, vae });
  const image_target = add('ImageMergeTileList', { image_list, final_width: w, final_height: h, overlap: 256 });
  const result = add('ColorTransfer', { image_target, image_ref: original, method: 'wavelet', source_stats: 'per_frame', strength: 1 });
  return w === width && h === height ? result : add('ImageScale', resize(result, width, height));
}

function slots(refs, prefix, first) {
  return Object.fromEntries(refs.map((ref, i) => ['images.' + prefix + (i + first), ref]));
}
function expandedText(add, modelId, input, clip, model, refs, width, height) {
  if (!input.expand) return input.prompt;
  const images = slots(refs, 'image', 1);
  if (modelId === 'ideogram46') {
    const [lora] = add('LoraLoader', { model, clip, lora_name: 'qwen3vl_8b_ideogram_4.6_magic_prompt_lora_bf16.safetensors', strength_model: 0, strength_clip: 1 });
    return add('Ideogram46MagicPrompt', { clip: [lora, 1], prompt: input.prompt, seed: input.seed, width, height, max_length: 1024, temperature: 0.7, top_k: 20, top_p: 0.8, ...images });
  }
  const encoder = add('CLIPLoader', { clip_name: 'qwen3.5_9b_flux3_prompt_upsampler_w4a8.safetensors', type: 'flux3', device: 'default' });
  const system_prompt = add('PrimitiveStringMultiline', { value: 'Write only a concise, coherent English image caption for the requested scene or edit. Keep the exact subject count, identities, outfits, spatial relationships, framing and edit scope. Preserve literal quoted text in the original language. Reference the supplied images in order as <ref_image_0>, <ref_image_1> etc. Do not add other subjects or panels.' });
  return add('TextGenerateV2', { clip: encoder, prompt: input.prompt, max_length: 512, sampling_mode: 'off', thinking: false, use_default_template: true, mtp: 'off', system_prompt, ...images });
}
function generateImage(add, modelId, input, targetWidth, targetHeight) {
  // Match the reference and generation grids, including the 720 and 432 presets.
  const align = modelId === 'flux3' ? 16 : 32;
  const width = Math.ceil(targetWidth / align) * align, height = Math.ceil(targetHeight / align) * align;
  const [unet_name, clip_name, type, vae_name] = models[modelId];
  const model = add('UNETLoader', { unet_name, weight_dtype: 'default' });
  const clip = add('CLIPLoader', { clip_name, type, device: 'default' });
  const vae = add('VAELoader', { vae_name });
  const qwen = modelId === 'qwen21', single = input.images.length === 1;
  const refs = input.images.map(image => {
    const source = add('LoadImage', { image });
    if (single && (qwen || input.snapback)) return add('ImageScale', resize(source, width, height, 'center'));
    const megapixels = single ? 1 : input.images.length <= 3 ? 0.5 : 0.25;
    return add('ImageScaleToTotalPixels', { image: source, upscale_method: 'lanczos', megapixels, resolution_steps: 32 });
  });
  let positive, negative;
  if (qwen) {
    positive = add('TextEncodeQwenImage21', { clip, vae, prompt: input.prompt, negative_prompt: '', resolution: 0, ...slots(refs, 'image_', 1) });
    negative = [positive[0], 1];
  } else {
    const text = expandedText(add, modelId, input, clip, model, refs, width, height);
    positive = add('CLIPTextEncode', { clip, text });
    if (modelId === 'flux3') negative = add('ConditioningZeroOut', { conditioning: positive });
    if (refs.length) {
      positive = add('ReferenceMultiLatent', { positive, ...(negative ? { negative } : {}), vae, resolution: 'keep resolution', ...slots(refs, 'image', 0) });
      if (negative) negative = [positive[0], 1];
    }
  }
  // Single-image Qwen edits share the exact latent grid with the reference.
  const latent_image = qwen && single ? [positive[0], 2]
    : add(qwen ? 'EmptyLatentImage' : 'EmptyFlux2LatentImage', { width, height, batch_size: 1 });
  let samples;
  if (modelId === 'flux3') {
    samples = add('KSampler', { model, positive, negative, latent_image, seed: input.seed, steps: 16, cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1 });
  } else {
    const guider = qwen
      ? add('CFGGuider', { model: add('QwenImage21Cache', { model, device: 'auto', dtype: 'int8' }), positive, negative, cfg: 1 })
      : add('BasicGuider', { model, conditioning: positive });
    const sigmas = qwen
      ? add('ManualSigmas', { sigmas: '1.0, 0.978453, 0.95418, 0.926626, 0.89508, 0.845148, 0.704534, 0.414568, 0' })
      : add('Ideogram4Scheduler', { steps: 12, width, height, mu: 1.25, std: 2.25, alpha: 0.25 });
    const noise = add('RandomNoise', { noise_seed: input.seed });
    const sampler = add('KSamplerSelect', { sampler_name: 'euler' });
    samples = add('SamplerCustomAdvanced', { noise, guider, sampler, sigmas, latent_image });
  }
  let image = width * height > 1024 ** 2
    ? add('VAEDecodeTiled', { samples, vae, tile_size: 512, overlap: 64, temporal_size: 64, temporal_overlap: 8 })
    : add('VAEDecode', { samples, vae });
  if (qwen) image = add('SplitImageWithAlpha', { image });
  if (input.snapback) image = add('Ideogram46Snapback', { image, reference: refs[0], change_threshold: 15, blur: 8, feather: 60, shade_match: true });
  return width === targetWidth && height === targetHeight
    ? image : add('ImageScale', resize(image, targetWidth, targetHeight, 'center'));
}

// Insert a low-memory finish into an existing Z-Image or FLUX.2 graph without saving the draft.
export function finishLegacyImage(graph, input) {
  const save = Object.values(graph).find(n => n.class_type === 'SaveImage');
  let next = 1;
  const add = (class_type, inputs = {}) => {
    const id = 'finish_' + next++;
    graph[id] = { class_type, inputs };
    return [id, 0];
  };
  const [width, height] = input.size.split('x').map(Number);
  save.inputs.images = enhance(add, input.finish, save.inputs.images, width, height, 2, 2);
}

export function compileImageGraph(input, jobId) {
  const graph = {};
  let next = 1;
  const add = (class_type, inputs = {}) => {
    const id = String(next++);
    graph[id] = { class_type, inputs };
    return [id, 0];
  };
  const modelId = input.composition?.model || input.template;
  const [width, height] = input.size.split('x').map(Number);
  const finish = input.finish && input.finish !== 'native';
  let images;
  if (Object.hasOwn(models, modelId)) {
    images = generateImage(add, modelId, input, finish ? width / 2 : width, finish ? height / 2 : height);
    if (finish) images = enhance(add, input.finish, images, width, height, 2, 2);
  } else {
    images = enhance(add, modelId, add('LoadImage', { image: input.images[0] }), width, height, input.scale, input.creativity);
  }
  add('SaveImage', { images, filename_prefix: input.storagePrefix || 'aigc-studio/' + jobId });
  return graph;
}
