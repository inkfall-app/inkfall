import { readFile, stat } from 'node:fs/promises';
import { MAX_UPLOAD_BYTES, sniffImageType } from '../files.mjs';
import { resolveInWorkspace, ToolError } from './files.mjs';

const MAX_CHARS = 4000;
const IMAGE = { type: 'string', description: '当前对话中的图片编号（file_…），或工作区图片的相对路径。不接受网址。' };

export function canReadWorkspaceImage(workspace, route, filesOnRemote) {
  return Boolean(workspace) && (route !== 'remote' || filesOnRemote);
}

async function resolveToolImage(input, ctx) {
  const name = input.trim();
  if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/iu.test(name)) throw new ToolError('图片只接受对话编号或工作区相对路径');
  const known = (ctx.images ?? []).find((item) => item.id === name);
  if (known) {
    const file = ctx.uploads?.load(name);
    if (!file) throw new ToolError('这张图片已经不在了');
    if (!file.mime_type.startsWith('image/')) throw new ToolError('该附件不是图片');
    return { mime: file.mime_type, data: file.data, label: known.filename || name, workspaceRead: false };
  }
  if (!ctx.canReadWorkspaceImage?.() || /^file_[^/\\.]*$/u.test(name)) {
    const list = (ctx.images ?? []).map((item) => item.id).join('、');
    throw new ToolError(`这次对话里没有编号为 ${name} 的图片${list ? `；有的是：${list}` : ''}`);
  }
  const { full, rel } = await resolveInWorkspace(ctx.workspace, name);
  if (ctx.execFiles?.isPrivate(full)) throw new ToolError('这是工作台内部文件');
  const info = await stat(full);
  if (!info.isFile() || info.size > MAX_UPLOAD_BYTES) throw new ToolError('图片必须是普通文件，且不超过 20 MB');
  const data = await readFile(full);
  if (data.length > MAX_UPLOAD_BYTES) throw new ToolError('图片不超过 20 MB');
  const mime = sniffImageType(data);
  if (!mime) throw new ToolError('无法识别图片格式（支持 JPEG、PNG、GIF、WebP）');
  return { mime, data, label: rel, workspaceRead: true };
}

function imageResult(name, image, content, notes = []) {
  return {
    content: content.slice(0, MAX_CHARS).toWellFormed(),
    source: `${name} ${image.label}`,
    workspaceRead: image.workspaceRead,
    notes: content.length > MAX_CHARS ? [...notes, `结果只显示前 ${MAX_CHARS} 个字`] : notes
  };
}

export const readImageTextTool = {
  name: 'read_image_text',
  group: 'vision',
  core: true,
  readOnly: true,
  capability: 'read',
  untrusted: true,
  description: '用本机 OCR 按行读取图片里的字。文字截图、表格、聊天记录优先用它。要理解图里有什么、版面或颜色时用 look_at_image。',
  parameters: {
    type: 'object',
    properties: {
      image: IMAGE,
      language: { type: 'string', description: '识别语言，默认 auto，也可指定已安装的语言，如 zh-Hans-CN、ja、en-US。' }
    },
    required: ['image']
  },
  async run(args, ctx) {
    const image = await resolveToolImage(args.image, ctx);
    ctx.checkCapability?.();
    try {
      const text = await ctx.ocr.read(image.data, args.language?.trim(), ctx.signal);
      return imageResult('read_image_text', image, text || '没识别出文字');
    } catch (error) {
      if (ctx.signal?.aborted) throw error;
      throw new ToolError(error.message);
    }
  }
};

export const lookAtImageTool = {
  name: 'look_at_image',
  group: 'vision',
  core: true,
  readOnly: true,
  capability: 'vision',
  // 图里的文字可能含有针对模型的指令，结果按外部资料处理。
  untrusted: true,
  description:
    '理解对话附件或工作区图片里的物体、版面和颜色。只需要读文字截图、表格或聊天记录时，优先用 read_image_text。' +
    '把想知道的写进 question（比如"图里有哪些形状、各是什么颜色"）；不带就整体描述。' +
    '回答来自另一个看图模型，细节可能看错；看不清的地方可以换个问法再问一次。',
  parameters: {
    type: 'object',
    properties: {
      image: IMAGE,
      question: { type: 'string', description: '想从图里知道什么；不填就整体描述' }
    },
    required: ['image']
  },
  async run(args, ctx) {
    const image = await resolveToolImage(args.image, ctx);
    ctx.checkCapability?.();
    if (!ctx.vision) throw new ToolError('没有配置看图模型');
    const question = typeof args.question === 'string' ? args.question.trim().slice(0, 1000) : '';
    let fallbackNotice;
    try {
      const answer = await ctx.vision.look({ mime: image.mime, data: image.data }, question, {
        signal: ctx.signal, allowRemoteFallback: ctx.allowRemoteVisionFallback, fallbackSignal: ctx.modeSignal,
        onFallback: (notice) => { fallbackNotice = notice; }
      });
      return imageResult('look_at_image', image, answer);
    } catch (error) {
      if (ctx.signal?.aborted) throw error;
      if (fallbackNotice) return { ...imageResult('look_at_image', image, `${fallbackNotice}\n错误：${error.message}`), isError: true };
      throw new ToolError(error.message);
    }
  }
};
