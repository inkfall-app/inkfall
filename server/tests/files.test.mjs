import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { SessionStore } from '../sessions/store.mjs';
import { UNSUPPORTED_MESSAGE, UploadStore, handleFilesApi, isFilesPath, isPlainText, sniffImageType } from '../files.mjs';

const PATH = '/llm/anthropic/v1/files';
// 1 × 1 像素的透明 PNG。
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=', 'base64');

async function withServer(run, options) {
  const sessionStore = new SessionStore(':memory:');
  const store = new UploadStore(sessionStore.db);
  const server = http.createServer((req, res) => {
    const path = req.url.split('?', 1)[0];
    if (isFilesPath(path)) void handleFilesApi(req, res, path, store, options);
    else { res.writeHead(404); res.end(); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port + PATH;
  try {
    await run(url, store);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    sessionStore.close();
  }
}

function postFile(url, bytes = PNG, filename = 'shot.png', mime = 'text/plain') {
  const form = new FormData();
  form.append('purpose', 'assistants');
  form.append('file', new Blob([bytes], { type: mime }), filename);
  return fetch(url, { method: 'POST', body: form });
}

async function assertError(response, status, type) {
  assert.equal(response.status, status);
  assert.match(response.headers.get('content-type'), /^application\/json/);
  const body = await response.json();
  assert.equal(body.type, 'error');
  assert.equal(body.error.type, type);
  assert.ok(body.error.message.length > 0);
  return body.error.message;
}

test('按文件头区分 JPEG、PNG、GIF、WebP 和其他文件', () => {
  assert.equal(sniffImageType(Buffer.from('ffd8ff', 'hex')), 'image/jpeg');
  assert.equal(sniffImageType(PNG), 'image/png');
  assert.equal(sniffImageType(Buffer.from('GIF87a')), 'image/gif');
  assert.equal(sniffImageType(Buffer.from('GIF89a')), 'image/gif');
  assert.equal(sniffImageType(Buffer.from('524946460100000057454250', 'hex')), 'image/webp');
  assert.equal(sniffImageType(Buffer.from('RIFF0000WAVE')), null);
  assert.equal(sniffImageType(PNG.subarray(0, 7)), null);
  assert.equal(sniffImageType(Buffer.from('text/plain')), null);
});

test('Files API 只匹配上传路径和单段文件编号', () => {
  assert.equal(isFilesPath(PATH), true);
  assert.equal(isFilesPath(PATH + '/file_x'), true);
  assert.equal(isFilesPath(PATH + '/'), false);
  assert.equal(isFilesPath(PATH + '/file_x/extra'), false);
  assert.equal(isFilesPath(PATH + '-other'), false);
});

test('上传 PNG 以后可以读元数据和原始字节，删除后返回 404', () => withServer(async (url, store) => {
  const uploaded = await postFile(url, PNG, '  截\u0001图.png  ');
  assert.equal(uploaded.status, 200);
  const file = await uploaded.json();
  assert.match(file.id, /^file_[a-f0-9]{24}$/);
  assert.deepEqual(file, {
    id: file.id,
    type: 'file',
    filename: '截图.png',
    mime_type: 'image/png',
    size_bytes: PNG.length,
    created_at: new Date(file.created_at).toISOString()
  });
  assert.deepEqual(store.load(file.id), { ...file, data: PNG });

  const encodedId = '%66' + file.id.slice(1);
  const metadata = await fetch(url + '/' + encodedId);
  assert.equal(metadata.status, 200);
  assert.deepEqual(await metadata.json(), file);

  const fileUrl = url + '/' + file.id;
  const deleted = await fetch(fileUrl, { method: 'DELETE' });
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), { id: file.id, type: 'file_deleted' });
  await assertError(await fetch(fileUrl), 404, 'not_found_error');
  await assertError(await fetch(fileUrl, { method: 'DELETE' }), 404, 'not_found_error');
  assert.equal(store.load(file.id), null);
}));

test('文件名最长 255 字，清理后为空时用 image', () => withServer(async (url) => {
  const longName = 'a'.repeat(255);
  const long = await postFile(url, PNG, longName + 'b');
  assert.equal(long.status, 200);
  assert.equal((await long.json()).filename, longName);
  const empty = await postFile(url, PNG, ' \u0001 ');
  assert.equal(empty.status, 200);
  assert.equal((await empty.json()).filename, 'image');
}));

test('字节不是图片时返回 415，即使客户端声明为 PNG', () => withServer(async (url) => {
  // 二进制但不是图片（纯文本现在会被当成文本文件收下）
  const response = await postFile(url, Buffer.from([0x00, 0x01, 0x02, 0x03]), 'fake.png', 'image/png');
  assert.equal(await assertError(response, 415, 'invalid_request_error'), UNSUPPORTED_MESSAGE);
}));

test('multipart 缺少文件字段或字段是字符串时返回 400', () => withServer(async (url) => {
  const form = new FormData();
  form.append('purpose', 'assistants');
  await assertError(await fetch(url, { method: 'POST', body: form }), 400, 'invalid_request_error');
  form.append('file', 'shot.png');
  await assertError(await fetch(url, { method: 'POST', body: form }), 400, 'invalid_request_error');
}));

test('请求类型错误或 multipart 无法解析时返回 400', () => withServer(async (url) => {
  await assertError(await fetch(url, { method: 'POST', body: 'text' }), 400, 'invalid_request_error');
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'multipart/form-data' },
    body: 'text'
  });
  await assertError(response, 400, 'invalid_request_error');
}));

test('multipart 请求体未超限但文件超限时返回 413', () => withServer(async (url) => {
  await assertError(await postFile(url), 413, 'request_too_large');
}, { maxBytes: PNG.length - 1 }));

test('分块上传的请求体到达上限后，无需等客户端结束即可返回 413', () => withServer(async (url) => {
  const response = await new Promise((resolve, reject) => {
    const req = http.request(url, {
      method: 'POST',
      headers: {
        'content-type': 'multipart/form-data; boundary=upload',
        'transfer-encoding': 'chunked'
      }
    }, resolve);
    req.on('error', reject);
    req.setTimeout(3000, () => req.destroy(new Error('未收到超限响应')));
    req.write(Buffer.alloc(1024 * 1024 + PNG.length + 1));
  });
  assert.equal(response.statusCode, 413);
  assert.equal(response.headers.connection, 'close');
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  assert.deepEqual(JSON.parse(Buffer.concat(chunks)), {
    type: 'error',
    error: { type: 'request_too_large', message: '上传请求体过大' }
  });
}, { maxBytes: PNG.length }));

test('不支持的方法返回 405，编号编码有误时返回 404', () => withServer(async (url) => {
  const collection = await fetch(url, { method: 'GET' });
  assert.equal(collection.headers.get('allow'), 'POST');
  await assertError(collection, 405, 'invalid_request_error');
  const item = await fetch(url + '/file_x', { method: 'PUT' });
  assert.equal(item.headers.get('allow'), 'GET, DELETE');
  await assertError(item, 405, 'invalid_request_error');
  await assertError(await fetch(url + '/%zz'), 404, 'not_found_error');
}));

test('清理：删对话时它引用的图片跟着删（别的对话还在用的留着）；定期清理只删超过宽限期、没人引用的', () => {
  const sessionStore = new SessionStore(':memory:');
  const store = new UploadStore(sessionStore.db);
  try {
    const shared = store.save({ filename: 'a.png', mime: 'image/png', data: PNG });
    const own = store.save({ filename: 'b.png', mime: 'image/png', data: PNG });
    const draft = store.save({ filename: 'c.png', mime: 'image/png', data: PNG });
    const session = (id, ids) => ({
      id, title: id, createdAt: 1, updatedAt: 1,
      messages: [
        { role: 'user', content: '看图', files: ids.map((serverId, i) => ({ id: `${id}-local-${i}`, serverId, name: 'x.png', isImage: true })) },
        { role: 'assistant', content: '好', files: [{ serverId: draft.id }] }, // 只认用户消息
        { role: 'user', content: '没附件' }
      ]
    });
    sessionStore.saveSession(session('s1', [shared.id, own.id]));
    sessionStore.saveSession(session('s2', [shared.id, null]));

    assert.deepEqual(store.referencedBy('s1').sort(), [shared.id, own.id].sort());
    const ids = store.referencedBy('s1');
    sessionStore.deleteSession('s1');
    assert.equal(store.forget(ids), 1);
    assert.equal(store.get(own.id), null);
    assert.ok(store.get(shared.id), '另一个对话还在用');

    // 草稿里的图（没有对话引用）：宽限期内不删，过了才删；被引用的永远不删
    assert.equal(store.sweep(), 0);
    assert.equal(store.sweep({ now: Date.now() + 25 * 60 * 60 * 1000 }), 1);
    assert.equal(store.get(draft.id), null);
    assert.ok(store.get(shared.id));
  } finally {
    sessionStore.close();
  }
});

test('纯文本文件按内容收下（扩展名不管），二进制文件 415；文本超过 5 MB 是 413', () => withServer(async (url, store) => {
  assert.equal(isPlainText(Buffer.from('print("你好")\n')), true);
  assert.equal(isPlainText(Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0x01])), false); // 带 NUL
  assert.equal(isPlainText(Buffer.from([0xc3, 0x28])), false); // 不是合法 UTF-8
  assert.equal(isPlainText(Buffer.alloc(0)), false);

  const code = await postFile(url, Buffer.from('const a = 1;\n'), 'a.weird-ext', 'application/octet-stream');
  assert.equal(code.status, 200);
  const file = await code.json();
  assert.equal(file.mime_type, 'text/plain');
  assert.equal(store.load(file.id).data.toString(), 'const a = 1;\n');

  const docx = await postFile(url, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]), 'a.docx');
  assert.match(await assertError(docx, 415, 'invalid_request_error'), /PDF、Word、Excel、PPT 还不支持/);
  const big = await postFile(url, Buffer.alloc(5 * 1024 * 1024 + 1, 0x61), 'big.txt');
  assert.equal(await assertError(big, 413, 'request_too_large'), '文本文件最大 5 MB');
}));
