import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ExecFiles } from '../tools/exec-files.mjs';
import { importWorkspace, runCommand } from '../tools/exec-command.mjs';
import { DEFAULT_IMPORT_EXCLUDE, ExecWsl, OUTPUT_BYTES } from '../tools/exec-wsl.mjs';

const enabled = process.env.WORKBENCH_TEST_WSL === '1';
const WSL = { distro: 'Ubuntu-24.04', wslExe: 'C:\\Windows\\System32\\wsl.exe' };
const execFileAsync = promisify(execFile);
const script = (...lines) => 'exec(' + JSON.stringify(lines.join('\n')) + ')';
const stdout = (result) => Buffer.from(result.stdout, 'base64').toString('utf8');
const stderr = (result) => Buffer.from(result.stderr, 'base64').toString('utf8');

async function rootPython(code, ...args) {
  const result = await execFileAsync(WSL.wslExe, ['-d', WSL.distro, '-u', 'root', '--exec',
    '/usr/bin/python3', '-I', '-c', code, ...args], { windowsHide: true, timeout: 10_000 });
  return result.stdout.trim();
}

const units = () => rootPython(script(
  'import subprocess',
  'subprocess.run(["/usr/bin/systemctl","list-units","--all","--no-legend","--plain","--no-pager","wb-run-*.service"],check=True)'
));

const gatewayAddress = async () => process.env.WORKBENCH_TEST_WSL_GATEWAY ?? await rootPython(script(
  'import socket',
  'from pathlib import Path',
  'routes=[line.split() for line in Path("/proc/net/route").read_text().splitlines()[1:]]',
  'default=next((r for r in routes if r[1]=="00000000" and r[2]!="00000000"),None)',
  'print(socket.inet_ntoa(bytes.fromhex(default[2])[::-1]) if default else "")'
));

const proxySockets = () => rootPython(script(
  'from pathlib import Path',
  'print("\\n".join(line for line in Path("/proc/net/unix").read_text().splitlines() if "/run/workbench/" in line and "/packages.sock" in line))'
));

async function assertClean() {
  assert.equal(await units(), '', 'transient systemd units remain');
  assert.equal(await proxySockets(), '', 'host package proxy sockets remain open');
  assert.equal(await rootPython(script(
    'from pathlib import Path',
    'root=Path("/run/workbench")',
    'print("\\n".join(sorted(p.name for p in root.iterdir())) if root.exists() else "")'
  )), '', 'WSL staging directories remain');
}

function fixture(t, backend) {
  const worktree = realpathSync(fileURLToPath(new URL('../..', import.meta.url)));
  const directory = mkdtempSync(join(worktree, 'wb-real-wsl-test-'));
  const root = join(directory, 'workspace');
  const dataDir = join(directory, 'data');
  mkdirSync(root);
  mkdirSync(dataDir);
  const execFiles = new ExecFiles({ dataDir });
  t.after(() => {
    execFiles.revoke();
    execFiles.journal.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    root, execFiles,
    async command(program, args = [], timeoutMs = 8000, signal, packages = false) {
      const copy = await importWorkspace(root, execFiles.protectedPaths, DEFAULT_IMPORT_EXCLUDE, () => {});
      const absolute = program.startsWith('./') ? '/work/' + program.slice(2) : await backend.resolve(program, signal, root, packages);
      assert.ok(absolute, program);
      return backend.run({ program: absolute, args, cwd: '.', timeoutMs, memoryMb: backend.memoryDefaultMb, packages },
        [...copy.files.values()], signal,
        [...copy.directories.keys()].filter((path) => path !== '.'), root);
    },
    python(code, timeoutMs, signal, packages) { return this.command('python3', ['-c', code], timeoutMs, signal, packages); },
    async approvedPython(code, options = {}) {
      const sessionId = 'real-wsl-memory-test';
      const execTurn = execFiles.beginTurn(sessionId, root, 'direct', execFiles.scope.signal);
      try {
        return await runCommand({ program: 'python3', args: ['-c', code], ...options }, {
          execFiles, execWsl: backend, execImportExclude: DEFAULT_IMPORT_EXCLUDE,
          execTurn, sessionId, route: 'direct', workspace: root, checkCapability() {},
          async approve({ command }) {
            assert.ok(command);
            return 'once';
          }
        });
      } finally {
        execTurn.dispose();
      }
    }
  };
}

function success(result) {
  assert.equal(result.status, 'exited', JSON.stringify(result));
  assert.equal(result.exitCode, 0, stderr(result));
}

test('real WSL2 and systemd isolation', { skip: !enabled || process.platform !== 'win32' }, async (suite) => {
  const backend = new ExecWsl(WSL);
  suite.after(async () => {
    await backend.dispose();
    await assertClean();
  });
  const status = await backend.probe();
  assert.equal(status.available, true, status.reason ?? '');

  const testCase = (name, fun) => suite.test(name, { timeout: 90_000 }, async (t) => {
    await fun(fixture(t, backend), t);
    await assertClean();
  });

  await testCase('runs Python, distinguishes a nonzero normal exit and a signal', async (f) => {
    const result = await f.python('print("hello")');
    success(result);
    assert.equal(stdout(result), 'hello\n');
    const nonzero = await f.python('raise SystemExit(17)');
    assert.equal(nonzero.status, 'exited');
    assert.equal(nonzero.exitCode, 17);
    const signalled = await f.python('import os,signal; os.kill(os.getpid(),signal.SIGTERM)');
    assert.equal(signalled.status, 'signalled');
    assert.equal(signalled.signal, 15);
  });

  await testCase('preserves literal argv bytes through systemd-run', async (f) => {
    const values = ['%h', '$HOME', ';', 'two words', '"double"', "'single'", '*', 'a\\b', '中文', ''];
    const result = await f.command('printf', ['%s\\n', ...values]);
    success(result);
    assert.deepEqual(Buffer.from(result.stdout, 'base64'), Buffer.from(values.join('\n') + '\n'));
  });

  await testCase('cannot reach external IP, host gateway or a Windows loopback listener', async (f, t) => {
    const gateway = await gatewayAddress();
    assert.match(gateway, /^(?:\d{1,3}\.){3}\d{1,3}$/, 'set WORKBENCH_TEST_WSL_GATEWAY to the Windows host IPv4 address when WSL has no NAT gateway');
    const listener = createServer((socket) => socket.end());
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    t.after(() => new Promise((resolve) => listener.close(resolve)));
    const port = listener.address().port;
    const result = await f.python(script(
      'import socket',
      `for address, port in [("1.1.1.1",443),(${JSON.stringify(gateway)},${port}),("127.0.0.1",${port})]:`,
      ' try:',
      '  with socket.socket(socket.AF_INET) as conn:',
      '   conn.settimeout(.7)',
      '   conn.connect((address,port))',
      ' except OSError:',
      '  continue',
      ' raise AssertionError(address)',
      'print("blocked")'
    ));
    success(result);
    assert.equal(stdout(result), 'blocked\n');
  });

  await testCase('pip installs from PyPI and a following offline command imports from read-only /env', async (f, t) => {
    assert.equal(status.packageProblem, null, status.packageProblem ?? '');
    assert.equal(status.packageTools.venv, true, 'install python3-venv in Ubuntu 24.04 and rerun the WSL test');
    assert.equal(status.packageTools.pip, true, 'pip must work in the probed venv');
    t.after(() => backend.environment(f.root, true));
    assert.equal((await backend.environment(f.root)).exists, false);
    const absent = await f.python('from pathlib import Path; assert not Path("/env").exists()');
    success(absent);
    const installed = await f.command('python3', ['-m', 'pip', 'install', '--disable-pip-version-check', '--retries', '0',
      'six==1.17.0'], 45_000, undefined, true);
    success(installed);
    const environment = await backend.environment(f.root);
    assert.equal(environment.exists, true);
    assert.ok(environment.sizeBytes > 0);
    const offline = await f.python(script(
      'import errno,os,six,socket',
      'from pathlib import Path',
      'assert six.__version__=="1.17.0" and six.__file__.startswith("/env/venv/")',
      'assert not {"HTTP_PROXY","HTTPS_PROXY","http_proxy","https_proxy"}.intersection(os.environ)',
      'assert not Path("/run/workbench-packages.sock").exists()',
      'assert os.statvfs("/env").f_flag & os.ST_RDONLY',
      'try:',
      ' Path("/env/offline-write").write_text("blocked")',
      'except OSError as error:',
      ' assert error.errno == errno.EROFS, error',
      'else:',
      ' raise AssertionError("writable /env")',
      'for family,address in [(socket.AF_INET,("1.1.1.1",443)),(socket.AF_UNIX,"/run/workbench-packages.sock")]:',
      ' try:',
      '  with socket.socket(family,socket.SOCK_STREAM) as conn:',
      '   conn.settimeout(.5)',
      '   conn.connect(address)',
      ' except OSError:',
      '  continue',
      ' raise AssertionError(address)',
      'print(six.__version__)'
    ));
    success(offline);
    assert.equal(stdout(offline).trim(), '1.17.0');
    const separate = fixture(t, backend);
    success(await separate.python('from pathlib import Path; assert not Path("/env").exists()'));
    assert.equal((await backend.environment(separate.root)).sizeBytes, 0);
  });

  await testCase('package commands reject other hosts, unproxied IP, port 80, external DNS and the Windows gateway', async (f, t) => {
    assert.equal(status.packageProblem, null, status.packageProblem ?? '');
    t.after(() => backend.environment(f.root, true));
    const gateway = await gatewayAddress();
    assert.match(gateway, /^(?:\d{1,3}\.){3}\d{1,3}$/, 'set WORKBENCH_TEST_WSL_GATEWAY when WSL has no NAT gateway');
    const packageIp = await rootPython('import socket; print(socket.gethostbyname("pypi.org"))');
    const result = await f.python(script(
      'import errno,os,socket,ssl',
      'from urllib.parse import urlsplit',
      'from pathlib import Path',
      'proxy=urlsplit(os.environ["HTTPS_PROXY"])',
      'assert proxy.hostname=="127.0.0.1" and os.environ["HTTP_PROXY"]==os.environ["https_proxy"]',
      'assert os.environ["PIP_INDEX_URL"]=="https://pypi.org/simple"',
      'assert os.environ["npm_config_registry"]=="https://registry.npmjs.org/"',
      'assert os.environ["npm_config_prefix"]=="/env/npm"',
      'assert not (os.statvfs("/env").f_flag & os.ST_RDONLY)',
      'assert Path("/run/workbench-packages.sock").is_socket()',
      'def blocked(action):',
      ' try:',
      '  action()',
      ' except OSError:',
      '  return',
      ' raise AssertionError("unexpected network access")',
      'blocked(lambda:socket.socket(socket.AF_UNIX).close())',
      'blocked(lambda:socket.socket(socket.AF_VSOCK).close())',
      `for request in ${JSON.stringify(['CONNECT example.com:443', 'CONNECT 1.1.1.1:443',
        `CONNECT ${packageIp}:443`, 'CONNECT pypi.org:80', 'GET http://pypi.org/'])}:`,
      ' with socket.create_connection((proxy.hostname,proxy.port),3) as conn:',
      '  conn.sendall((request+" HTTP/1.1\\r\\n\\r\\n").encode())',
      '  assert conn.makefile("rb").readline().startswith(b"HTTP/1.1 403"), request',
      'with socket.create_connection((proxy.hostname,proxy.port),5) as conn:',
      ' conn.sendall(b"CONNECT pypi.org:443 HTTP/1.1\\r\\n\\r\\n")',
      ' with conn.makefile("rb") as response:',
      '  status=response.readline()',
      '  assert status.startswith(b"HTTP/1.1 200"), status',
      '  assert response.readline()==b"\\r\\n"',
      ' blocked(lambda:ssl.create_default_context().wrap_socket(conn,server_hostname="example.com").close())',
      `for address,port in [("1.1.1.1",443),(${JSON.stringify(packageIp)},443),(${JSON.stringify(packageIp)},80),("1.1.1.1",53),(${JSON.stringify(gateway)},443)]:`,
      ' blocked(lambda:socket.create_connection((address,port),.6).close())',
      'def dns():',
      ' with socket.socket(socket.AF_INET,socket.SOCK_DGRAM) as conn:',
      '  conn.settimeout(.6)',
      '  conn.sendto(bytes.fromhex("4444010000010000000000000470797069036f72670000010001"),("1.1.1.1",53))',
      '  conn.recv(512)',
      'blocked(dns)',
      'print("blocked")'
    ), 30_000, undefined, true);
    success(result);
    assert.equal(stdout(result).trim(), 'blocked');
  });

  await suite.test('an over-limit workspace can run offline, and clearing allows installs again', { timeout: 90_000 }, async (t) => {
    const capped = new ExecWsl({ ...WSL, envMaxMb: 32 });
    const detection = await capped.probe();
    assert.equal(detection.available, true, detection.reason ?? '');
    assert.equal(detection.packageProblem, null, detection.packageProblem ?? '');
    const f = fixture(t, capped);
    t.after(async () => {
      await capped.environment(f.root, true);
      await capped.dispose();
    });
    const written = await f.approvedPython(script(
      'with open("/env/limit-test","wb") as file:',
      ' chunk=b"x"*1048576',
      ' for i in range(33): file.write(chunk)'
    ), { packages: true, timeout_ms: 20_000 });
    assert.equal(written.isError, true);
    assert.match(written.notes.join('\n'), /超过 32 MiB/u);
    const full = await capped.environment(f.root);
    assert.equal(full.overLimit, true);
    assert.ok(full.sizeBytes > full.maxMb * 1024 * 1024);
    await assert.rejects(f.approvedPython('raise AssertionError("must not start")', { packages: true }), /清空依赖环境/u);
    const offline = await f.approvedPython(script(
      'import os',
      'from pathlib import Path',
      'assert Path("/env/limit-test").is_file()',
      'assert os.statvfs("/env").f_flag & os.ST_RDONLY'
    ));
    assert.equal(offline.isError, false, offline.content);
    const cleared = await capped.environment(f.root, true);
    assert.equal(cleared.exists, false);
    assert.equal(cleared.sizeBytes, 0);
    assert.equal(cleared.overLimit, false);
    success(await f.python('from pathlib import Path; assert not Path("/env").exists()'));
    success(await f.python('print("fresh")', 20_000, undefined, true));
    await assertClean();
  });

  await testCase('package command timeout and cancellation reap the bridge and host proxy', async (f, t) => {
    assert.equal(status.packageProblem, null, status.packageProblem ?? '');
    t.after(() => backend.environment(f.root, true));
    success(await f.python('print("ready")', 20_000, undefined, true));
    const hold = script(
      'import os,socket,subprocess,time',
      'from urllib.parse import urlsplit',
      'proxy=urlsplit(os.environ["HTTPS_PROXY"])',
      'with socket.create_connection((proxy.hostname,proxy.port),3) as conn:',
      ' conn.sendall(b"CONNECT incomplete")',
      ' subprocess.Popen(["/usr/bin/sleep","60"],start_new_session=True)',
      ' print("started",flush=True)',
      ' time.sleep(60)'
    );
    const timedOut = await f.python(hold, 4000, undefined, true);
    assert.equal(timedOut.status, 'timeout', JSON.stringify(timedOut));
    assert.match(stdout(timedOut), /started/);
    await assertClean();
    const controller = new AbortController();
    const running = f.python(hold, 30_000, controller.signal, true);
    try {
      let alive = '';
      for (let attempt = 0; attempt < 10 && !alive; attempt++) {
        await delay(200);
        alive = await proxySockets();
      }
      assert.match(alive, /\/run\/workbench\/[0-9a-f]{32}\/packages\.sock/);
      assert.match(await units(), /wb-run-[0-9a-f]+\.service/);
    } finally {
      controller.abort();
      assert.equal((await running).status, 'cancelled');
    }
  });

  await testCase('host disks and WSL interop are unavailable, and /etc is read-only', async (f) => {
    copyFileSync('C:\\Windows\\System32\\whoami.exe', join(f.root, 'whoami.exe'));
    const result = await f.python(script(
      'from pathlib import Path',
      'for path in ["/mnt","/mnt/c","/mnt/d","/run/WSL"]:',
      ' try:',
      '  list(Path(path).iterdir())',
      ' except OSError:',
      '  continue',
      ' raise AssertionError(path)',
      'try:',
      ' Path("/etc/workbench-probe").write_text("should fail")',
      'except PermissionError:',
      ' pass',
      'except OSError as exc:',
      ' assert exc.errno==30,exc',
      'else:',
      ' raise AssertionError("writable /etc")',
      'print("blocked")'
    ));
    success(result);
    assert.equal(stdout(result), 'blocked\n');
    const windows = await f.command('./whoami.exe');
    assert.ok(windows.status === 'startup_failed' || (windows.status === 'exited' && windows.exitCode !== 0), JSON.stringify(windows));
  });

  await testCase('cgroup memory limit kills 1 GiB allocation', async (f) => {
    const result = await f.approvedPython('data=bytearray(1024*1024*1024); data[::4096]=bytes(1024*1024//4)',
      { memory_mb: 512, timeout_ms: 12_000 });
    assert.equal(result.commandLog.status, 'oom', result.content);
  });

  await testCase('cgroup reports a 4 GiB default and an approved 6 GiB memory limit', async (f) => {
    const code = script(
      'from pathlib import Path',
      'group=Path("/proc/self/cgroup").read_text().split(":",2)[2].strip()',
      'print(Path("/sys/fs/cgroup"+group+"/memory.max").read_text().strip())'
    );
    for (const [options, gib] of [[{}, 4], [{ memory_mb: 6144 }, 6]]) {
      const result = await f.approvedPython(code, options);
      assert.equal(result.isError, false, result.content);
      assert.match(result.content, new RegExp(`^stdout\\n${gib * 1024 ** 3}$`, 'm'));
    }
  });

  await testCase('cgroup forbids the 33rd concurrent task', async (f) => {
    const result = await f.python(script(
      'import errno,subprocess',
      'children=[]',
      'try:',
      ' for i in range(100):',
      '  try:',
      '   children.append(subprocess.Popen(["/usr/bin/sleep","20"]))',
      '  except OSError as e:',
      '   assert e.errno==errno.EAGAIN,e',
      '   break',
      ' print(len(children))',
      'finally:',
      ' for child in children:',
      '  child.kill()',
      ' for child in children:',
      '  child.wait()'
    ));
    success(result);
    assert.equal(Number(stdout(result)), 31);
  });

  await testCase('timeout kills the entire service and its descendants', async (f) => {
    const result = await f.python(
      'import subprocess,time; subprocess.Popen(["/usr/bin/sleep","60"],start_new_session=True); print("started",flush=True); time.sleep(60)',
      3000
    );
    assert.equal(result.status, 'timeout', JSON.stringify(result));
    assert.match(stdout(result), /started/);
  });

  await testCase('drains and truncates both streams', async (f) => {
    const result = await f.python('import os; os.write(1,b"A"*1048576); os.write(2,b"B"*1048576)');
    success(result);
    assert.equal(Buffer.from(result.stdout, 'base64').length, OUTPUT_BYTES);
    assert.equal(Buffer.from(result.stderr, 'base64').length, OUTPUT_BYTES);
    assert.equal(result.stdoutTruncated, true);
    assert.equal(result.stderrTruncated, true);
  });

  await testCase('aborting an active unit kills wsl.exe and reaps its descendants', async (f) => {
    const controller = new AbortController();
    const running = f.python(
      'import subprocess,time; subprocess.Popen(["/usr/bin/sleep","60"],start_new_session=True); time.sleep(60)',
      30_000, controller.signal
    );
    try {
      let active = '';
      for (let attempt = 0; attempt < 10 && !active; attempt++) {
        await delay(200);
        active = await units();
      }
      assert.match(active, /wb-run-[0-9a-f]+\.service/);
    } finally {
      controller.abort();
      assert.equal((await running).status, 'cancelled');
    }
  });

  await testCase('real additions, edits and nested directories go through import approval and round undo', async (f) => {
    writeFileSync(join(f.root, 'edit.txt'), 'old');
    writeFileSync(join(f.root, 'delete.txt'), 'keep on Windows');
    const sessionId = 'real-wsl-test';
    const execTurn = f.execFiles.beginTurn(sessionId, f.root, 'direct', f.execFiles.scope.signal);
    const approvals = [];
    const code = script(
      'from pathlib import Path',
      'Path("edit.txt").write_text("new")',
      'Path("added.txt").write_text("created")',
      'Path("new/sub").mkdir(parents=True)',
      'Path("new/sub/note.txt").write_text("nested")',
      'Path("empty").mkdir()',
      'Path("delete.txt").unlink()',
      'Path("binary.txt").write_bytes(bytes([0,255]))',
      'Path("link.txt").symlink_to("edit.txt")'
    );
    try {
      const result = await runCommand({ program: 'python3', args: ['-c', code] }, {
        execFiles: f.execFiles, execWsl: backend, execImportExclude: DEFAULT_IMPORT_EXCLUDE,
        execTurn, sessionId, route: 'direct', workspace: f.root, checkCapability() {},
        async approve(event) {
          approvals.push(event);
          assert.equal(readFileSync(join(f.root, 'edit.txt'), 'utf8'), 'old');
          assert.equal(existsSync(join(f.root, 'added.txt')), false);
          assert.equal(existsSync(join(f.root, 'new')), false);
          assert.equal(existsSync(join(f.root, 'empty')), false);
          return 'once';
        }
      });
      assert.equal(result.isError, false, result.content);
      assert.ok(approvals[0].command);
      assert.deepEqual(approvals[1].fileChanges.map(({ path }) => path).sort(), ['added.txt', 'edit.txt', 'new/sub/note.txt']);
      assert.deepEqual(approvals[1].directories, ['empty', 'new', 'new/sub']);
      assert.deepEqual(approvals[1].skipped.map(({ path }) => path).sort(), ['binary.txt', 'delete.txt', 'link.txt']);
      assert.equal(readFileSync(join(f.root, 'edit.txt'), 'utf8'), 'new');
      assert.equal(readFileSync(join(f.root, 'added.txt'), 'utf8'), 'created');
      assert.equal(readFileSync(join(f.root, 'delete.txt'), 'utf8'), 'keep on Windows');
      assert.equal(readFileSync(join(f.root, 'new', 'sub', 'note.txt'), 'utf8'), 'nested');
      assert.equal(existsSync(join(f.root, 'empty')), true);
    } finally {
      execTurn.dispose();
    }
    const preview = await f.execFiles.undo(execTurn.turn, sessionId, f.root);
    await f.execFiles.undo(execTurn.turn, sessionId, f.root, preview.confirm);
    assert.equal(readFileSync(join(f.root, 'edit.txt'), 'utf8'), 'old');
    assert.equal(existsSync(join(f.root, 'added.txt')), false);
    assert.equal(existsSync(join(f.root, 'new')), false);
    assert.equal(existsSync(join(f.root, 'empty')), false);
  });
});
