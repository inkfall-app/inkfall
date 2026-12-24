import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseArgs, serviceLayout, unitQuote, unitText } from '../service.mjs';

test('单元文件里的特殊字符要转义', () => {
  assert.equal(unitQuote('/a b/100%/x"y\\z'), '"/a b/100%%/x\\"y\\\\z"');
  assert.equal(unitQuote('/a/$HOME', { exec: true }), '"/a/$$HOME"');
  assert.equal(unitQuote('/a/$HOME'), '"/a/$HOME"');
  assert.throws(() => unitQuote('/a\nExecStart=/bin/x'), /控制字符/);
});

test('命令行参数', () => {
  assert.deepEqual(parseArgs(['install']), { command: 'install' });
  assert.deepEqual(parseArgs(['install', '--port', '9000']), { command: 'install', port: 9000 });
  for (const argv of [[], ['start'], ['install', '--port'], ['install', '--port', '80'], ['install', '--port', 'x'],
    ['install', '--host', '0.0.0.0'], ['uninstall', '--port', '9000']]) {
    assert.throws(() => parseArgs(argv), undefined, argv.join(' '));
  }
});

test('安装版和桌面版用同一个数据目录；源码运行沿用默认位置', () => {
  const at = (packaged) => serviceLayout({ execPath: '/opt/Inkfall/inkfall', packaged, dir: '/opt/Inkfall/resources/server', configHome: '/home/me/.config' });
  const slash = (text) => text.replaceAll('\\', '/');
  const packaged = at(true);
  assert.equal(slash(packaged.env.WORKBENCH_DATA_DIR), '/home/me/.config/model-workbench-desktop/data');
  assert.equal(slash(packaged.env.WORKBENCH_WEB_DIR), '/opt/Inkfall/resources/web');
  assert.equal(packaged.env.ELECTRON_RUN_AS_NODE, '1');
  assert.deepEqual(at(false).env, {});
});

test('服务文件：开机启动，出错重启，停止时不留子进程', () => {
  const text = unitText({ command: ['/usr/bin/node', '/srv/my app/index.mjs'], env: { WORKBENCH_PORT: '8093' } });
  assert.match(text, /^ExecStart="\/usr\/bin\/node" "\/srv\/my app\/index\.mjs"$/m);
  assert.match(text, /^Environment="WORKBENCH_PORT=8093"$/m);
  assert.match(text, /^WantedBy=default\.target$/m);
  assert.match(text, /^Restart=on-failure$/m);
  assert.match(text, /^KillMode=mixed$/m);
});
