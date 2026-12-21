// 两种连接共用的资源和提示模板样例。

export const TEXT_URI = 'test://资源/问候';
export const BLOB_URI = 'test://blob';
export const LONG_URI = 'test://long';

const TEXT = { uri: TEXT_URI, mimeType: 'text/plain', text: '  你好，资源！\n' };
const BLOB = { uri: BLOB_URI, mimeType: 'application/octet-stream', blob: 'QUJDRA==' };

export function fakeContent(method, params) {
  switch (method) {
    case 'resources/list':
      return params.cursor === 'resources-2'
        ? { resources: [{ name: '附件', uri: BLOB_URI, mimeType: BLOB.mimeType, size: 4 }] }
        : { resources: [
          { name: '问候', title: 7, uri: TEXT_URI, mimeType: TEXT.mimeType, description: '示例文本' },
          { name: '没有地址', uri: 0 }
        ], nextCursor: 'resources-2' };
    case 'resources/templates/list':
      return { resourceTemplates: [{ name: '按编号取资源', title: '示例资源', uriTemplate: 'test://items/{id}' }] };
    case 'resources/read':
      if (params.uri === TEXT_URI) return { contents: [TEXT, { uri: TEXT_URI, text: 7 }, null] };
      if (params.uri === BLOB_URI) return { contents: [BLOB] };
      if (params.uri === LONG_URI) return { contents: [{ uri: LONG_URI, text: '字'.repeat(45_000) }] };
      if (params.uri === 'test://ask') return { resultType: 'input_required' };
      return { contents: [] };
    case 'prompts/list':
      return { prompts: [
        { name: 'greet', title: '问候', description: '按名字问候', arguments: [
          { name: 'who', description: '称呼', required: true },
          { name: 'tone', required: false },
          { name: 7, required: true }
        ] },
        { name: 'example' },
        { name: 7 }
      ] };
    case 'prompts/get':
      if (params.name === 'ask') return { resultType: 'input_required' };
      if (params.name === 'greet') {
        return { description: '问候', messages: [{ role: 'user', content: { type: 'text', text: `请问候${params.arguments?.who}。` } }] };
      }
      return { messages: [
        { role: 'user', content: { type: 'resource', resource: TEXT } },
        { role: 'user', content: { type: 'resource', resource: BLOB } },
        { role: 'user', content: { type: 'resource_link', uri: TEXT_URI, name: '问候' } },
        { role: 'assistant', content: { type: 'text', text: '你好！' } },
        { role: 'system', content: { type: 'text', text: '应丢弃' } },
        { role: 'user', content: { type: 'text', text: 7 } }
      ] };
    default:
      return null;
  }
}
