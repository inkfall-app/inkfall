import test from 'node:test';
import assert from 'node:assert/strict';
import { checkTopUpUrl, detectTopUp, knownTopUp } from '../top-up.mjs';

test('充值页：官方几家按主机名直给，中转站和仿冒域名不给', () => {
  assert.deepEqual(knownTopUp('https://api.deepseek.com/v1'), { name: 'DeepSeek', url: 'https://platform.deepseek.com/top_up' });
  assert.equal(knownTopUp('https://openrouter.ai/api/v1').url, 'https://openrouter.ai/settings/credits');
  assert.equal(knownTopUp('https://API.OpenAI.com/v1').url, 'https://platform.openai.com/settings/organization/billing/overview');
  assert.equal(knownTopUp('https://relay.example.com/v1'), null);
  assert.equal(knownTopUp('https://evil-deepseek.com/v1'), null);
  assert.equal(knownTopUp('not a url'), null);
});

test('充值页：用户填的地址只收 http(s)，不带账号密码', () => {
  assert.equal(checkTopUpUrl(' https://relay.example.com/topup '), 'https://relay.example.com/topup');
  assert.equal(checkTopUpUrl(''), '');
  assert.throws(() => checkTopUpUrl('javascript:alert(1)'), /http/);
  assert.throws(() => checkTopUpUrl('https://user:pass@relay.example.com/'), /账号/);
  assert.throws(() => checkTopUpUrl('relay.example.com'), /http/);
  assert.throws(() => checkTopUpUrl(`https://a.com/${'x'.repeat(600)}`), /太长/);
});

const reply = (body, init = {}) => async (url, options) => {
  reply.calls.push({ url: String(url), options });
  return new Response(typeof body === 'string' ? body : JSON.stringify(body),
    { status: init.status ?? 200, headers: { 'content-type': 'application/json' } });
};
reply.calls = [];

test('自动识别：one-api 站长设了充值链接就用它，没设就用 /topup', async () => {
  reply.calls = [];
  const custom = reply({ success: true, message: '', data: { system_name: 'X', top_up_link: 'https://shop.example.com/buy', chat_link: '' } });
  assert.equal(await detectTopUp('https://relay.example.com/v1', custom), 'https://shop.example.com/buy');
  const call = reply.calls[0];
  assert.equal(call.url, 'https://relay.example.com/api/status');
  assert.equal(call.options.redirect, 'error');
  assert.equal(JSON.stringify(call.options.headers ?? {}).toLowerCase().includes('authorization'), false, '不带密钥');
  const plain = reply({ success: true, data: { system_name: 'X', top_up_link: '' } });
  assert.equal(await detectTopUp('https://relay.example.com/v1', plain), 'https://relay.example.com/topup');
  const unsafe = reply({ success: true, data: { top_up_link: 'javascript:alert(1)' } });
  assert.equal(await detectTopUp('https://relay.example.com/v1', unsafe), 'https://relay.example.com/topup');
});

test('自动识别：new-api 用 /wallet；不是这两种程序、出错、本机地址都不猜', async () => {
  const newApi = reply({ success: true, data: { system_name: 'New API', quota_display_type: 'USD', self_use_mode_enabled: false } });
  assert.equal(await detectTopUp('https://relay.example.com/v1', newApi), 'https://relay.example.com/wallet');
  assert.equal(await detectTopUp('https://relay.example.com/v1', reply('<html>spa</html>')), null);
  assert.equal(await detectTopUp('https://relay.example.com/v1', reply({ success: false, data: {} })), null);
  assert.equal(await detectTopUp('https://relay.example.com/v1', reply({ success: true, data: {} })), null);
  assert.equal(await detectTopUp('https://relay.example.com/v1', reply({ error: 'x' }, { status: 404 })), null);
  assert.equal(await detectTopUp('https://relay.example.com/v1', async () => { throw new Error('down'); }), null);
  reply.calls = [];
  assert.equal(await detectTopUp('http://127.0.0.1:11434/v1', reply({ success: true, data: { top_up_link: '' } })), null);
  assert.equal(reply.calls.length, 0, '本机地址不发请求');
});
