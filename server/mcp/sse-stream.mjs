import { McpLocalError } from './jsonrpc.mjs';

const MAX_BYTES = 16 * 1024 * 1024;

export function abortError(signal) {
  return signal.reason instanceof McpLocalError ? signal.reason : new McpLocalError('已取消', 'cancelled');
}

/** 逐事件处理，兼容分段的 UTF-8、CRLF、多行 data 和保活注释。 */
export async function* readSse(response, signal, longLived) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let total = 0;
  let eventBytes = 0;
  let event = '';
  let data = [];
  let splitCrlf = false;
  const cancel = () => reader.cancel().catch(() => {});
  signal.addEventListener('abort', cancel, { once: true });
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (!longLived && total > MAX_BYTES) throw new McpLocalError('回复超过 16 MB', 'protocol');
      buffer += decoder.decode(value, { stream: true });
      if (splitCrlf && buffer.length) {
        if (buffer.startsWith('\n')) buffer = buffer.slice(1);
        splitCrlf = false;
      }
      let index;
      let start = 0;
      const eol = /\r\n|\r|\n/g;
      while ((index = eol.exec(buffer)) !== null) {
        splitCrlf = index.index === buffer.length - 1 && index[0] === '\r';
        const line = buffer.slice(start, index.index);
        start = eol.lastIndex;
        eventBytes += Buffer.byteLength(line) + index[0].length;
        if (eventBytes > MAX_BYTES) throw new McpLocalError('SSE 事件超过 16 MB', 'protocol');
        if (!line) {
          if (data.length) yield { event: event || 'message', data: data.join('\n') };
          event = '';
          data = [];
          eventBytes = 0;
        } else if (!line.startsWith(':')) {
          const colon = line.indexOf(':');
          const field = colon < 0 ? line : line.slice(0, colon);
          const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
          if (field === 'data') data.push(value);
          if (field === 'event') event = value;
        }
      }
      buffer = buffer.slice(start);
      if (eventBytes + Buffer.byteLength(buffer) > MAX_BYTES) throw new McpLocalError('SSE 事件超过 16 MB', 'protocol');
    }
    if (signal.aborted) throw abortError(signal);
    if (!longLived && data.length) yield { event: event || 'message', data: data.join('\n') };
  } finally {
    signal.removeEventListener('abort', cancel);
    void cancel();
  }
}
