import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import {
  loadProfiles,
  matchProfile,
  publicProfile
} from '../profiles.mjs';
import {
  transformRequest,
  handleMessages,
  recentRewrites
} from '../pipeline.mjs';
import { createThinkTagSplitter } from '../hooks/think-tags.mjs';
import { forgetReceipts, rememberReceipts } from '../tools/stopped-receipts.mjs';

const profiles = loadProfiles(
  fileURLToPath(new URL('../profiles/', import.meta.url))
);
const generic = profiles.find((profile) => profile.id === 'generic');
const qwen = profiles.find((profile) => profile.id === 'qwen3.6');

function customized(change) {
  const profile = structuredClone(qwen);
  change(profile);
  return profile;
}

function freezeDeep(value) {
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) freezeDeep(item);
    Object.freeze(value);
  }
  return value;
}

test('档案加载与公开字段', () => {
  assert.ok(generic);
  assert.ok(qwen);
  assert.equal(generic.request.maxTokensDefault, 4096);
  assert.equal(qwen.capabilities.contextLength, 262144);

  const visible = publicProfile(qwen);
  assert.deepEqual(Object.keys(visible).sort(), ['capabilities', 'id']);
  assert.deepEqual(visible.capabilities, qwen.capabilities);

  visible.capabilities.tools = false;
  assert.equal(qwen.capabilities.tools, true);
});

test('matchProfile：路径、大小写、首个命中和回退', () => {
  assert.equal(
    matchProfile(profiles, 'D:\\models\\QWEN3.6-35B-A3B.gguf'),
    qwen
  );
  assert.equal(
    matchProfile(profiles, '/opt/models/Qwen3.6-35B.gguf'),
    qwen
  );
  assert.equal(matchProfile(profiles, 'QwEn3.6.gguf'), qwen);
  assert.equal(matchProfile(profiles, '/qwen3.6/other.gguf'), generic);
  assert.equal(matchProfile(profiles, 'other.gguf'), generic);
  assert.equal(matchProfile(profiles, ''), generic);
  assert.equal(matchProfile(profiles, null), generic);
  assert.equal(matchProfile(profiles, undefined), generic);

  const first = { ...qwen, id: 'first', match: ['QWEN'] };
  assert.equal(
    matchProfile([generic, first, qwen], 'qwen3.6.gguf'),
    first
  );
});

test('matchProfile：DeepSeek 官方 flash 能看图，pro 和中转站模型名走只收文字的档案', () => {
  const flash = matchProfile(profiles, 'deepseek-flash');
  assert.equal(flash.id, 'deepseek-flash');
  assert.equal(flash.capabilities.vision, true);
  for (const name of ['deepseek-v4-pro', 'deepseek-v4.1-flash-1017']) {
    const profile = matchProfile(profiles, name);
    assert.equal(profile.id, 'deepseek', name);
    assert.equal(profile.capabilities.vision, false, name);
  }
  // 两个档案只差 id、匹配词、看图和身份词
  const plain = matchProfile(profiles, 'deepseek-v4-pro');
  const strip = ({ id, match, systemPreamble, capabilities: { vision, ...capabilities }, ...rest }) => ({ capabilities, ...rest });
  assert.deepEqual(strip(flash), strip(plain));
  assert.equal(plain.capabilities.contextLength, 1048576);
});

test('transformRequest：清理字段、角色与工具，且不修改入参', () => {
  const input = freezeDeep({
    model: 'local',
    x_workbench: { search: false },
    x_other: 'private',
    safety_check: true,
    title: true,
    tools: [
      { type: 'deepseek_search', name: 'search' },
      { type: 'deepseek_other' },
      { name: 'weather', input_schema: { type: 'object' } }
    ],
    messages: [
      { role: 'latest_reminder', content: '旧信息', x_old: true },
      { role: 'system', content: '遗留角色' },
      { role: 'user', content: '问题', x_local: 1 },
      {
        role: 'assistant',
        content: [{ type: 'text', text: '回答' }],
        x_private: { value: 1 }
      }
    ]
  });
  const before = structuredClone(input);
  const output = transformRequest(input, qwen);

  assert.deepEqual(input, before);
  assert.equal(output.max_tokens, 8192);
  assert.equal(Object.hasOwn(output, 'x_workbench'), false);
  assert.equal(Object.hasOwn(output, 'x_other'), false);
  assert.equal(Object.hasOwn(output, 'safety_check'), false);
  assert.equal(Object.hasOwn(output, 'title'), false);
  assert.deepEqual(output.tools, [
    { name: 'weather', input_schema: { type: 'object' } }
  ]);
  assert.deepEqual(output.messages.map((message) => message.role), [
    'user',
    'assistant'
  ]);
  for (const message of output.messages) {
    assert.equal(
      Object.keys(message).some((key) => key.startsWith('x_')),
      false
    );
  }

  const noTools = transformRequest({
    tools: [{ type: 'deepseek_search' }],
    messages: []
  }, generic);
  assert.equal(Object.hasOwn(noTools, 'tools'), false);
  assert.equal(noTools.max_tokens, 4096);

  assert.equal(
    transformRequest({ messages: [], max_tokens: 123 }, qwen).max_tokens,
    123
  );
});

test('transformRequest：三种思考开关的开与关', () => {
  for (const toggle of ['chat_template_kwargs', 'anthropic', 'none']) {
    for (const enabled of [true, false]) {
      const profile = customized((value) => {
        value.thinking.toggle = toggle;
      });
      const output = transformRequest({
        messages: [],
        thinking: {
          type: enabled ? 'enabled' : 'disabled',
          budget_tokens: 1
        },
        chat_template_kwargs: {
          other_option: 'keep',
          enable_thinking: !enabled
        }
      }, profile);

      if (toggle !== 'none' && enabled) {
        assert.deepEqual(output.thinking, {
          type: 'enabled',
          budget_tokens: 4096
        });
      } else {
        assert.equal(Object.hasOwn(output, 'thinking'), false);
      }

      assert.equal(output.chat_template_kwargs.other_option, 'keep');
      assert.equal(
        output.chat_template_kwargs.enable_thinking,
        toggle === 'chat_template_kwargs' ? enabled : !enabled
      );
    }
  }

  const missing = transformRequest({ messages: [] }, qwen);
  assert.equal(missing.chat_template_kwargs.enable_thinking, false);
  assert.equal(Object.hasOwn(missing, 'thinking'), false);
});

test('transformRequest：字符串 reminder 只使用最后一条 user', () => {
  const output = transformRequest({
    messages: [
      { role: 'user', content: '旧问题', x_reminder: '旧日期' },
      { role: 'assistant', content: '旧回答' },
      {
        role: 'user',
        content: '新问题',
        x_reminder: '2026-11-16,星期一,,Web,中文'
      },
      { role: 'assistant', content: '续写前缀' }
    ]
  }, qwen);

  assert.equal(output.messages[0].content, '旧问题');
  assert.equal(
    output.messages[2].content,
    '【当前信息】2026-11-16,星期一,,Web,中文\n\n新问题'
  );
  for (const message of output.messages) {
    assert.equal(Object.hasOwn(message, 'x_reminder'), false);
  }
});

test('transformRequest：块数组 reminder 与缺失 reminder', () => {
  const input = {
    messages: [
      { role: 'user', content: '旧问题', x_reminder: '旧信息' },
      {
        role: 'user',
        content: [{ type: 'text', text: '新问题' }],
        x_reminder: '新信息'
      }
    ]
  };
  const output = transformRequest(input, qwen);

  assert.deepEqual(output.messages[1].content, [
    { type: 'text', text: '【当前信息】新信息' },
    { type: 'text', text: '新问题' }
  ]);
  assert.deepEqual(input.messages[1].content, [
    { type: 'text', text: '新问题' }
  ]);

  const missing = transformRequest({
    messages: [
      { role: 'user', content: '旧问题', x_reminder: '不能沿用' },
      { role: 'user', content: '新问题' }
    ]
  }, qwen);
  assert.equal(missing.messages[1].content, '新问题');

  const disabled = customized((profile) => {
    profile.request.reminder = 'none';
  });
  assert.equal(
    transformRequest(input, disabled).messages[0].content,
    '旧问题'
  );
  assert.deepEqual(
    transformRequest(input, disabled).messages[1].content,
    [{ type: 'text', text: '新问题' }]
  );
});

test('transformRequest：systemPreamble 支持字符串和块数组', () => {
  const profile = customized((value) => {
    value.systemPreamble = '固定前置说明';
  });

  assert.equal(
    transformRequest({ messages: [], system: '用户说明' }, profile).system,
    '固定前置说明\n\n用户说明'
  );
  assert.equal(
    transformRequest({ messages: [] }, profile).system,
    '固定前置说明'
  );
  assert.equal(
    transformRequest({ messages: [], system: '' }, profile).system,
    '固定前置说明'
  );
  assert.deepEqual(
    transformRequest({
      messages: [],
      system: [{ type: 'text', text: '用户说明' }]
    }, profile).system,
    [
      { type: 'text', text: '固定前置说明' },
      { type: 'text', text: '用户说明' }
    ]
  );
});

test('transformRequest：sampling 补默认值并保留入参', () => {
  const profile = customized((value) => {
    value.sampling = {
      temperature: 0.6,
      top_p: 0.9,
      top_k: 20
    };
  });

  const output = transformRequest({
    messages: [],
    temperature: 0,
    top_p: 0.5
  }, profile);

  assert.equal(output.temperature, 0);
  assert.equal(output.top_p, 0.5);
  assert.equal(output.top_k, 20);
});

test('transformRequest：strip 删除历史思考并保留最后 assistant', () => {
  const input = {
    messages: [
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '旧思考', signature: 's' },
          { type: 'redacted_thinking', data: 'old' },
          { type: 'text', text: '旧正文' },
          { type: 'tool_use', id: 't1', name: 'clock', input: {} }
        ]
      },
      { role: 'user', content: '继续' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '只有思考', signature: '' },
          { type: 'redacted_thinking', data: 'old' }
        ]
      },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '续写思考', signature: '' },
          { type: 'redacted_thinking', data: 'prefix' }
        ]
      },
      { role: 'user', content: '最后一条 user' }
    ]
  };
  const output = transformRequest(input, qwen);

  assert.deepEqual(output.messages[0].content, [
    { type: 'text', text: '旧正文' },
    { type: 'tool_use', id: 't1', name: 'clock', input: {} }
  ]);
  // 后面还跟着 user 的 assistant 都算历史：只剩思考的两条被删空、整条移除
  assert.equal(output.messages.length, input.messages.length - 2);
  assert.deepEqual(output.messages.map((m) => m.role), ['assistant', 'user', 'user']);
  assert.equal(output.messages[2].content, '最后一条 user');
  assert.deepEqual(input.messages[2].content, [
    { type: 'thinking', thinking: '只有思考', signature: '' },
    { type: 'redacted_thinking', data: 'old' }
  ]);

  const keep = customized((profile) => {
    profile.thinking.history = 'keep';
  });
  assert.deepEqual(
    transformRequest(input, keep).messages,
    input.messages
  );
});

function sourceEvents(chunks, index = 0) {
  return [
    {
      type: 'message_start',
      message: { id: '1', model: 'm' }
    },
    {
      type: 'content_block_start',
      index,
      content_block: { type: 'text', text: '' }
    },
    ...chunks.map((text) => ({
      type: 'content_block_delta',
      index,
      delta: { type: 'text_delta', text }
    })),
    { type: 'content_block_stop', index },
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null }
    },
    { type: 'message_stop' }
  ];
}

function splitEvents(events) {
  const splitter = createThinkTagSplitter();
  return [
    ...events.flatMap((event) => splitter.push(event)),
    ...splitter.end()
  ];
}

function collectBlocks(events) {
  const blocks = [];
  const byIndex = new Map();
  const open = new Set();

  for (const event of events) {
    if (event.type === 'content_block_start') {
      assert.equal(open.has(event.index), false);
      assert.equal(event.index, blocks.length);

      const block = {
        type: event.content_block.type,
        text: event.content_block.text ??
          event.content_block.thinking ??
          ''
      };
      blocks.push(block);
      byIndex.set(event.index, block);
      open.add(event.index);
    } else if (event.type === 'content_block_delta') {
      assert.equal(open.has(event.index), true);
      const block = byIndex.get(event.index);
      block.text += event.delta.text ?? event.delta.thinking ?? '';
    } else if (event.type === 'content_block_stop') {
      assert.equal(open.delete(event.index), true);
    }
  }

  assert.equal(open.size, 0);
  return blocks.map((block) =>
    `${block.type}:${JSON.stringify(block.text)}`
  );
}

const thinkCases = [
  [
    '正常',
    ['<think>\n想一想', '</think>\n\n答案'],
    ['thinking:"想一想"', 'text:"答案"']
  ],
  [
    '换行落在下一片',
    ['<think>a</think>', '\n\n', 'b\n\nc'],
    ['thinking:"a"', 'text:"b\\n\\nc"']
  ],
  [
    '标签拆片',
    ['<thi', 'nk>想', '</th', 'ink>', '答'],
    ['thinking:"想"', 'text:"答"']
  ],
  [
    '思考里提到 tool_call',
    ['<think>标签通常是 `<tool_call>` 或', '类似</think>好的'],
    ['thinking:"标签通常是 `<tool_call>` 或类似"', 'text:"好的"']
  ],
  [
    '空思考',
    ['<think>\n\n</think>\n\n你好！'],
    ['text:"你好！"']
  ],
  [
    '没有思考标签',
    ['你好', '！'],
    ['text:"你好！"']
  ],
  [
    '前导空白',
    ['\n', '<think>a</think>b'],
    ['thinking:"a"', 'text:"b"']
  ],
  [
    '思考没结束就断',
    ['<think>想到一半'],
    ['thinking:"想到一半"']
  ],
  [
    '正文像标签开头',
    ['<', 'b>粗</b>'],
    ['text:"<b>粗</b>"']
  ]
];

for (const [name, chunks, expected] of thinkCases) {
  test(`think-tags：${name}`, () => {
    assert.deepEqual(
      collectBlocks(splitEvents(sourceEvents(chunks))),
      expected
    );
  });
}

test('think-tags：非 text 块保持字段并重新编号', () => {
  const textEvents = sourceEvents(['<think>想</think>答'], 7)
    .filter((event) => event.type.startsWith('content_block_'));

  const passthrough = [
    {
      type: 'content_block_start',
      index: 15,
      content_block: {
        type: 'tool_use',
        id: 'tool-1',
        name: 'weather',
        input: {}
      }
    },
    {
      type: 'content_block_delta',
      index: 15,
      delta: {
        type: 'input_json_delta',
        partial_json: '{"city":"上海"}'
      }
    },
    { type: 'content_block_stop', index: 15 },
    {
      type: 'content_block_start',
      index: 25,
      content_block: {
        type: 'thinking',
        thinking: '',
        signature: ''
      }
    },
    {
      type: 'content_block_delta',
      index: 25,
      delta: { type: 'thinking_delta', thinking: '原生思考' }
    },
    {
      type: 'content_block_delta',
      index: 25,
      delta: { type: 'signature_delta', signature: 'signature' }
    },
    { type: 'content_block_stop', index: 25 }
  ];

  const output = splitEvents([...textEvents, ...passthrough]);
  const actualPassthrough = output.filter((event) => event.index >= 2);

  assert.deepEqual(
    actualPassthrough,
    passthrough.map((event) => ({
      ...event,
      index: event.index === 15 ? 2 : 3
    }))
  );
  collectBlocks(output);
});

test('think-tags：初始文本、正文中的标签和 EOF 收尾', () => {
  const output = splitEvents([
    {
      type: 'content_block_start',
      index: 9,
      content_block: {
        type: 'text',
        text: ' \n普通正文 <think>保持原样</think>'
      }
    },
    { type: 'content_block_stop', index: 9 }
  ]);
  assert.deepEqual(collectBlocks(output), [
    'text:"普通正文 <think>保持原样</think>"'
  ]);

  const splitter = createThinkTagSplitter();
  const first = splitter.push({
    type: 'content_block_start',
    index: 3,
    content_block: { type: 'text', text: '<thi' }
  });
  assert.deepEqual(first, []);
  assert.deepEqual(collectBlocks(splitter.end()), ['text:"<thi"']);
  assert.deepEqual(splitter.end(), []);
});

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}

function close(server) {
  if (!server.listening) return Promise.resolve();

  server.closeAllConnections();
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function post(port, body, headers = {}) {
  const payload = Buffer.from(
    typeof body === 'string' ? body : JSON.stringify(body),
    'utf8'
  );

  return new Promise((resolve, reject) => {
    const request = http.request({
      hostname: '127.0.0.1',
      port,
      method: 'POST',
      path: '/llm/anthropic/v1/messages',
      agent: false,
      headers: {
        'content-type': 'application/json',
        'content-length': payload.length,
        ...headers
      }
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('error', reject);
      response.on('aborted', () => reject(new Error('测试响应中断')));
      response.on('end', () => {
        resolve({
          status: response.statusCode,
          headers: response.headers,
          body: Buffer.concat(chunks).toString('utf8')
        });
      });
    });

    request.on('error', reject);
    request.setTimeout(5000, () => {
      request.destroy(new Error('测试请求超时'));
    });
    request.end(payload);
  });
}

function parseSse(body) {
  return body
    .split(/\r?\n\r?\n/)
    .filter((frame) => frame.trim() !== '')
    .map((frame) => {
      const lines = frame.split(/\r?\n/);
      const event = lines
        .find((line) => line.startsWith('event:'))
        ?.slice('event:'.length)
        .trim();
      const data = lines
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice('data:'.length).trimStart())
        .join('\n');

      if (!data) return null;

      const parsed = JSON.parse(data);
      assert.equal(event, parsed.type);
      return parsed;
    })
    .filter(Boolean);
}

function frame(event, newline = '\n') {
  return `event: ${event.type}${newline}` +
    `data: ${JSON.stringify(event)}${newline}${newline}`;
}

test('HTTP 管线：假模型、错误透传与改写记录', async (t) => {
  const received = [];
  const errorBody =
    '{ "type": "error", "error": { "message": "模型拒绝请求" } }\n';

  const upstream = http.createServer((req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});

    void (async () => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));

      received.push({
        path: req.url,
        method: req.method,
        headers: { ...req.headers },
        body
      });

      if (body.model === 'return-error') {
        res.writeHead(400, {
          'content-type': 'application/json; charset=utf-8',
          'content-length': Buffer.byteLength(errorBody),
          'x-test-upstream': 'preserved'
        });
        res.end(errorBody);
        return;
      }

      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'private'
      });
      res.socket?.setNoDelay(true);
      res.flushHeaders();

      const events = sourceEvents([
        '<thi',
        'nk>想',
        '一想</th',
        'ink>\n\n答',
        '案'
      ], 8);
      const wire = Buffer.from(
        ': 注释应忽略\r\n\r\n' +
        events.map((event) => frame(event, '\r\n')).join(''),
        'utf8'
      );
      const chinese = wire.indexOf(Buffer.from('想', 'utf8'));
      assert.notEqual(chinese, -1);

      // 将同一个中文字符的 UTF-8 字节分到不同写入中。
      const parts = [
        wire.subarray(0, chinese + 1),
        wire.subarray(chinese + 1, chinese + 2),
        wire.subarray(chinese + 2)
      ];

      for (const part of parts) {
        if (res.destroyed) return;
        res.write(part);
        await delay(5);
      }
      res.end();
    })().catch((error) => res.destroy(error));
  });

  let route = 'direct';
  const config = {
    llama: { host: '127.0.0.1', port: 0 }
  };

  const frontend = http.createServer((req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});

    void handleMessages(req, res, {
      config,
      profile: (bodyModel) => matchProfile(profiles, bodyModel),
      route
    }).catch((error) => res.destroy(error));
  });

  t.after(async () => {
    await close(frontend);
    await close(upstream);
  });

  config.llama.port = await listen(upstream);
  const port = await listen(frontend);

  await t.test('SSE 思考切分、中文解码和请求改写', async () => {
    const response = await post(port, {
      model: 'QWEN3.6-test.gguf',
      stream: true,
      thinking: { type: 'enabled' },
      x_workbench: { search: false },
      messages: [{
        role: 'user',
        content: '问题',
        x_reminder: '当前日期',
        x_private: '不应转发'
      }]
    }, {
      'x-api-key': 'test-only-key',
      authorization: 'Bearer test-only-token'
    });

    assert.equal(response.status, 200);
    assert.equal(
      response.headers['content-type'],
      'text/event-stream; charset=utf-8'
    );
    assert.equal(response.headers['cache-control'], 'no-cache');
    assert.equal(response.headers['x-accel-buffering'], 'no');

    const events = parseSse(response.body);
    assert.deepEqual(events.map((event) => event.type), [
      'message_start',
      'content_block_start',
      'content_block_delta',
      'content_block_delta',
      'content_block_stop',
      'content_block_start',
      'content_block_delta',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop'
    ]);
    assert.deepEqual(collectBlocks(events), [
      'thinking:"想一想"',
      'text:"答案"'
    ]);
    assert.equal(response.body.includes('\uFFFD'), false);

    const request = received.at(-1);
    assert.equal(request.path, '/v1/messages');
    assert.equal(request.method, 'POST');
    assert.equal(request.headers['x-api-key'], undefined);
    assert.equal(request.headers.authorization, undefined);
    assert.equal(request.headers['content-type'], 'application/json');
    assert.equal(
      Number(request.headers['content-length']),
      Buffer.byteLength(JSON.stringify(request.body))
    );
    assert.deepEqual(request.body.chat_template_kwargs, {
      enable_thinking: true
    });
    assert.deepEqual(request.body.thinking, {
      type: 'enabled',
      budget_tokens: 4096
    });
    assert.equal(request.body.max_tokens, 8192);
    assert.equal(
      request.body.messages[0].content,
      '【当前信息】当前日期\n\n问题'
    );
    assert.equal(
      Object.keys(request.body).some((key) => key.startsWith('x_')),
      false
    );
    assert.equal(
      Object.keys(request.body.messages[0])
        .some((key) => key.startsWith('x_')),
      false
    );

    const item = recentRewrites().at(-1);
    assert.equal(item.profile, 'qwen3.6');
    assert.equal(item.route, 'direct');
    assert.equal(Number.isNaN(Date.parse(item.ts)), false);
    assert.equal(item.before.messages[0].x_reminder, '当前日期');
    assert.match(request.body.system, /【环境】[\s\S]*本会话外部资料编号/u);
    assert.equal(item.after.system, qwen.systemPreamble);
    assert.deepEqual(item.after, { ...request.body, system: qwen.systemPreamble });
  });

  await t.test('上游 400 JSON 状态和原始 body 透传', async () => {
    const response = await post(port, {
      model: 'return-error',
      messages: [{ role: 'user', content: '问题' }]
    });

    assert.equal(response.status, 400);
    assert.equal(response.body, errorBody);
    assert.equal(response.headers['x-test-upstream'], 'preserved');
    assert.equal(
      response.headers['content-type'],
      'application/json; charset=utf-8'
    );
    assert.equal(received.at(-1).body.max_tokens, 4096);
  });

  await t.test('native SSE 不改写响应字节', async () => {
    const response = await post(port, {
      model: 'unmatched-model',
      messages: [{ role: 'user', content: '问题' }]
    });

    const expected = ': 注释应忽略\r\n\r\n' +
      sourceEvents([
        '<thi',
        'nk>想',
        '一想</th',
        'ink>\n\n答',
        '案'
      ], 8).map((event) => frame(event, '\r\n')).join('');

    assert.equal(response.status, 200);
    assert.equal(response.body, expected);
  });

  await t.test('无效 JSON 和非对象 body 返回 Anthropic 错误', async () => {
    const beforeCount = received.length;

    for (const body of ['{broken', 'null', '[]']) {
      const response = await post(port, body);
      assert.equal(response.status, 400);
      const error = JSON.parse(response.body);
      assert.equal(error.type, 'error');
      assert.equal(error.error.type, 'invalid_request_error');
      assert.equal(typeof error.error.message, 'string');
    }

    assert.equal(received.length, beforeCount);
  });

  await t.test('改写记录仅保留最近 20 条、截断字符串且返回副本', async () => {
    route = 'direct';
    const limit = 200 * 1024;
    const longText = 'a'.repeat(limit + 1);

    for (let index = 0; index < 21; index++) {
      const response = await post(port, {
        model: 'qwen3.6',
        messages: [{
          role: 'user',
          content: index === 20 ? longText : `request-${index}`
        }]
      });
      assert.equal(response.status, 200);
    }

    const items = recentRewrites();
    assert.equal(items.length, 20);
    assert.equal(items[0].before.messages[0].content, 'request-1');
    assert.equal(
      items.at(-1).before.messages[0].content,
      'a'.repeat(limit) + '…[截断]'
    );
    assert.equal(
      items.at(-1).after.messages[0].content,
      'a'.repeat(limit) + '…[截断]'
    );
    assert.ok(JSON.stringify(received.at(-1).body).includes(longText));

    items[0].before.messages[0].content = 'changed';
    items[0].after.messages.length = 0;
    items.length = 0;

    const fresh = recentRewrites();
    assert.equal(fresh.length, 20);
    assert.equal(fresh[0].before.messages[0].content, 'request-1');
    assert.equal(fresh[0].after.messages.length, 1);
  });
});

test('transformRequest：strip 只在对话以 assistant 结尾（续写前缀）时保留它的思考', () => {
  const input = {
    messages: [
      { role: 'user', content: '问题' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '续写中的思考', signature: '' },
          { type: 'text', text: '半句' }
        ]
      }
    ]
  };
  const output = transformRequest(input, qwen);
  assert.deepEqual(output.messages[1].content.map((b) => b.type), ['thinking', 'text']);
});

test('本地模型路由：有工具走 localTools（拿到改写后的请求），没工具照旧走 Anthropic 端点', async (t) => {
  let upstreamHits = 0;
  const upstream = http.createServer((req, res) => {
    upstreamHits++;
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ via: 'anthropic' }));
    });
  });
  const config = { llama: { host: '127.0.0.1', port: 0 } };
  let withTools = true;
  const seen = [];
  const frontend = http.createServer((req, res) => {
    void handleMessages(req, res, {
      config,
      profile: qwen,
      route: 'direct',
      memoryContext: (route) => (route === 'direct' ? '【常驻记忆】用户是学生' : ''),
      localTools: async (body, request, response, matched, meta) => {
        seen.push({ body, profile: matched.id, meta });
        if (!withTools) return false;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ via: 'tools' }));
        return true;
      }
    }).catch((error) => res.destroy(error));
  });
  t.after(async () => {
    await close(frontend);
    await close(upstream);
  });
  config.llama.port = await listen(upstream);
  const port = await listen(frontend);
  const request = {
    thinking: { type: 'enabled' },
    messages: [{ role: 'user', content: '列一下目录' }],
    x_workbench: { session: 'session-1' }
  };

  const first = await post(port, request);
  assert.equal(JSON.parse(first.body).via, 'tools');
  assert.equal(upstreamHits, 0);
  assert.equal(seen[0].profile, 'qwen3.6');
  // 交给工具循环的是按档案改写后的请求：思考开关已换成 chat_template_kwargs
  assert.deepEqual(seen[0].body.chat_template_kwargs, { enable_thinking: true });
  // 对话编号单独交给工具（搜聊天记录要排除它），改写后的请求里不再有扩展字段
  assert.equal(seen[0].meta.sessionId, 'session-1');
  assert.equal(seen[0].meta.readOnly, false);
  // 没带界面语言时按中文
  assert.equal(seen[0].meta.locale, 'zh-CN');
  // 常驻记忆拼在 system 末尾（在档案的自我介绍之后）
  assert.match(seen[0].body.system, /\n\n【常驻记忆】用户是学生$/);
  assert.equal(Object.hasOwn(seen[0].body, 'x_workbench'), false);

  // 界面语言只认 en-US，别的值都按中文
  await post(port, { ...request, x_workbench: { session: 'session-1', locale: 'en-US' } });
  assert.equal(seen[1].meta.locale, 'en-US');
  await post(port, { ...request, x_workbench: { session: 'session-1', locale: 'fr' } });
  assert.equal(seen[2].meta.locale, 'zh-CN');
  // 上一轮被停止时没送到页面的工具回执，在进工具循环前补回；别的会话拿不到
  rememberReceipts('session-1', [{ type: 'tool_result', tool_use_id: 'lost', content: '其实做完了', is_error: false }]);
  const stopped = [{ role: 'user', content: '问' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'lost', name: 'list_dir', input: {} }] }, { role: 'user', content: '接着做' }];
  await post(port, { ...request, messages: stopped });
  assert.match(JSON.stringify(seen.at(-1).body.messages), /其实做完了/);
  await post(port, { ...request, messages: stopped, x_workbench: { session: 'session-2' } });
  assert.doesNotMatch(JSON.stringify(seen.at(-1).body.messages), /其实做完了/);
  forgetReceipts('session-1');

  withTools = false;
  const second = await post(port, request);
  assert.equal(JSON.parse(second.body).via, 'anthropic');
  assert.equal(upstreamHits, 1);
});

test('图片（设计 11）：本地和外部接口路由把文件引用换成编号说明并交出图片清单', async (t) => {
  const uploads = {
    get: (id) => (id === 'file_a' ? { id, type: 'file', filename: 'a.png', mime_type: 'image/png', size_bytes: 10, created_at: '' } : null),
    load: () => null
  };
  const seen = [];
  const handler = (route) => (body, request, response, matched, meta) => {
    seen.push({ route, body, meta });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{}');
    return true;
  };
  let route = 'direct';
  const frontend = http.createServer((req, res) => {
    void handleMessages(req, res, {
      config: { llama: { host: '127.0.0.1', port: 1 } },
      profile: qwen,
      route,
      uploads,
      localTools: handler('direct'),
      remote: handler('remote')
    }).catch((error) => res.destroy(error));
  });
  t.after(() => close(frontend));
  const port = await listen(frontend);
  const request = {
    messages: [{ role: 'user', content: [{ type: 'text', text: '这是什么' }, { type: 'image', source: { type: 'file', file_id: 'file_a' } }] }]
  };
  for (route of ['direct', 'remote']) await post(port, request);
  const [direct, remote] = seen;
  for (const item of [direct, remote]) {
    assert.deepEqual(item.meta.images, [{ id: 'file_a', filename: 'a.png', mime: 'image/png', size: 10 }]);
    const block = item.body.messages.at(-1).content.at(-1);
    assert.equal(block.type, 'text');
    assert.match(block.text, /编号 file_a（a\.png，10 B）/);
  }
});

test('压缩请求（x_workbench.compact）：不带工具、记忆、插件钩子，路线照旧，不能和固定任务同时出现', async (t) => {
  const bodies = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ via: 'anthropic' }));
    });
  });
  const config = { llama: { host: '127.0.0.1', port: 0 } };
  let route = 'direct';
  const calls = { localTools: 0, selectTools: 0, hooks: 0, remote: [] };
  const frontend = http.createServer((req, res) => {
    void handleMessages(req, res, {
      config,
      profile: qwen,
      get route() { return route; },
      memoryContext: () => '【常驻记忆】用户是学生',
      plugins: { hooksEnabled: () => { calls.hooks++; return false; } },
      selectTools: async () => { calls.selectTools++; return undefined; },
      localTools: async () => { calls.localTools++; return false; },
      remote: async (body, request, response, matched, meta) => {
        calls.remote.push({ body, meta });
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ via: 'remote' }));
      }
    }).catch((error) => res.destroy(error));
  });
  t.after(async () => {
    await close(frontend);
    await close(upstream);
  });
  config.llama.port = await listen(upstream);
  const port = await listen(frontend);
  const request = {
    messages: [{ role: 'user', content: '总结下面的对话' }],
    tools: [{ name: 'read_file', input_schema: { type: 'object' } }],
    x_workbench: { session: 'session-1', compact: true }
  };

  // 本地路线：不进工具循环，不选工具，不触发钩子，请求里没有记忆和工具
  const direct = await post(port, request);
  assert.equal(JSON.parse(direct.body).via, 'anthropic');
  assert.deepEqual([calls.localTools, calls.selectTools, calls.hooks], [0, 0, 0]);
  assert.equal(bodies.length, 1);
  assert.equal(Object.hasOwn(bodies[0], 'tools'), false);
  assert.doesNotMatch(JSON.stringify(bodies[0].system ?? ''), /常驻记忆/);

  // 云端路线：照旧交给 remote，但不带工具集
  route = 'remote';
  const remote = await post(port, request);
  assert.equal(JSON.parse(remote.body).via, 'remote');
  assert.equal(calls.selectTools, 0);
  assert.equal(calls.remote[0].meta.toolset, undefined);
  assert.equal(calls.remote[0].meta.compact, true);
  assert.equal(Object.hasOwn(calls.remote[0].body, 'tools'), false);
  assert.doesNotMatch(JSON.stringify(calls.remote[0].body.system ?? ''), /常驻记忆/);

  // 和固定任务同时出现时拒绝
  route = 'direct';
  const both = await post(port, { ...request, x_workbench: { ...request.x_workbench, localTask: {} } });
  assert.equal(both.status, 400);
  assert.equal(bodies.length, 1);
});

test('x_outside_sources：压缩总结带的外部来源标记计入外部来源，不发给上游', async (t) => {
  const { OUTSIDE_MESSAGE_SOURCES } = await import('../tools/untrusted.mjs');
  const seen = [];
  const config = { llama: { host: '127.0.0.1', port: 9 } };
  const frontend = http.createServer((req, res) => {
    void handleMessages(req, res, {
      config, profile: qwen, route: 'direct',
      localTools: async (body, request, response) => {
        seen.push(body);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{}');
        return true;
      }
    }).catch((error) => res.destroy(error));
  });
  t.after(() => close(frontend));
  const port = await listen(frontend);
  await post(port, {
    messages: [
      { role: 'user', content: '【工作台记录】此前对话的总结：……', x_outside_sources: ['fetch_url https://example.test/a', 42] },
      { role: 'assistant', content: [{ type: 'text', text: '好的' }] },
      { role: 'user', content: '继续' }
    ],
    x_workbench: { session: 'session-1' }
  });
  const [body] = seen;
  const users = body.messages.filter((message) => message.role === 'user');
  assert.deepEqual(users[0][OUTSIDE_MESSAGE_SOURCES], ['fetch_url https://example.test/a']);
  assert.equal(users[1][OUTSIDE_MESSAGE_SOURCES], undefined);
  assert.doesNotMatch(JSON.stringify(body), /x_outside_sources/);
});
