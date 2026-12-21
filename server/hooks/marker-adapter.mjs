import { createThinkTagSplitter } from './think-tags.mjs';

export function createProfileThinkTagSplitter(tags) {
  const splitter = createThinkTagSplitter();
  if (!tags) return splitter;

  const { open, close } = tags;
  const markers = [open, close];
  const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(markers.map(escape).join('|'), 'g');
  let pending = '';
  let index;
  // 只有在思考段里遇到的结束标记才换成 </think>；没开就收的结束标记丢掉，不让它变成正文里的字面 </think>
  let thinking = false;

  function rewrite(text) {
    const input = pending + text;
    let tailStart = 0;
    const output = input.replace(pattern, (marker, offset) => {
      tailStart = offset + marker.length;
      if (marker === open) {
        thinking = true;
        return '<think>';
      }
      if (!thinking) return '';
      thinking = false;
      return '</think>';
    });
    const tail = input.slice(tailStart);
    const limit = Math.min(tail.length, Math.max(open.length, close.length) - 1);
    let keep = limit;
    while (keep > 0 && !markers.some((marker) => marker.startsWith(tail.slice(-keep)))) {
      keep--;
    }
    pending = keep ? tail.slice(-keep) : '';
    return output.slice(0, output.length - keep);
  }

  function flush() {
    if (!pending) return [];
    const text = pending;
    pending = '';
    return splitter.push({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } });
  }

  return {
    push(event) {
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
        index = event.index;
        const text = rewrite(event.delta.text);
        return text ? splitter.push({ ...event, delta: { ...event.delta, text } }) : [];
      }

      const events = event.type === 'ping' ? [] : flush();
      if (event.type === 'content_block_start' && event.content_block.type === 'text') {
        index = event.index;
        event = { ...event, content_block: { ...event.content_block, text: rewrite(event.content_block.text) } };
      }
      return [...events, ...splitter.push(event)];
    },
    end() {
      return [...flush(), ...splitter.end()];
    }
  };
}
