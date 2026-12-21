const THINK_OPEN = '<think>';
const THINK_CLOSE = '</think>';

export function createThinkTagSplitter() {
  let next = 0;
  let open = null;
  let mode = 'none';
  let pending = '';
  let passthrough = false;
  let ended = false;

  function* closeBlock() {
    if (open) {
      yield {
        type: 'content_block_stop',
        index: open.index
      };
      open = null;
    }
  }

  function* openBlock(type) {
    if (open?.type === type) return;

    yield* closeBlock();
    open = { type, index: next++ };

    yield {
      type: 'content_block_start',
      index: open.index,
      content_block: type === 'thinking'
        ? { type: 'thinking', thinking: '', signature: '' }
        : { type: 'text', text: '' }
    };
  }

  function* emit(type, text) {
    // 新块尚未产出内容时，持续丢弃开头空白。
    if (open?.type !== type) {
      text = text.replace(/^\s+/, '');
    }
    if (!text) return;

    yield* openBlock(type);
    yield {
      type: 'content_block_delta',
      index: open.index,
      delta: type === 'thinking'
        ? { type: 'thinking_delta', thinking: text }
        : { type: 'text_delta', text }
    };
  }

  function holdBack(text, tag) {
    for (let n = Math.min(tag.length - 1, text.length); n > 0; n--) {
      if (tag.startsWith(text.slice(-n))) return n;
    }
    return 0;
  }

  function* feed(text, final) {
    pending += text;

    for (;;) {
      if (mode === 'detect') {
        const trimmed = pending.trimStart();

        if (trimmed.startsWith(THINK_OPEN)) {
          pending = trimmed.slice(THINK_OPEN.length);
          mode = 'think';
          continue;
        }

        if (!final && THINK_OPEN.startsWith(trimmed)) return;

        mode = 'text';
        continue;
      }

      if (mode === 'think') {
        const end = pending.indexOf(THINK_CLOSE);

        if (end !== -1) {
          yield* emit('thinking', pending.slice(0, end));
          pending = pending
            .slice(end + THINK_CLOSE.length)
            .replace(/^\s+/, '');
          mode = 'text';
          continue;
        }

        const keep = final ? 0 : holdBack(pending, THINK_CLOSE);
        yield* emit('thinking', pending.slice(0, pending.length - keep));
        pending = pending.slice(pending.length - keep);
        return;
      }

      yield* emit('text', pending);
      pending = '';
      return;
    }
  }

  function* transform(event) {
    switch (event.type) {
      case 'content_block_start':
        if (event.content_block.type === 'text') {
          mode = 'detect';
          pending = '';
          yield* feed(event.content_block.text, false);
        } else {
          mode = 'none';
          yield* closeBlock();

          const index = next++;
          yield { ...event, index };

          open = {
            type: event.content_block.type === 'thinking'
              ? 'thinking'
              : 'text',
            index
          };
          passthrough = true;
        }
        break;

      case 'content_block_delta':
        if (passthrough) {
          yield { ...event, index: open?.index ?? event.index };
        } else if (event.delta.type === 'text_delta') {
          yield* feed(event.delta.text, false);
        }
        break;

      case 'content_block_stop':
        if (passthrough) {
          passthrough = false;
          yield* closeBlock();
        } else {
          yield* feed('', true);
          mode = 'none';
          yield* closeBlock();
        }
        break;

      default:
        yield* feed('', true);
        yield event;
    }
  }

  return {
    push(event) {
      if (ended) return [];
      return [...transform(event)];
    },

    end() {
      if (ended) return [];
      ended = true;

      const events = [];
      if (!passthrough) {
        events.push(...feed('', true));
      }
      events.push(...closeBlock());

      pending = '';
      mode = 'none';
      passthrough = false;
      return events;
    }
  };
}
