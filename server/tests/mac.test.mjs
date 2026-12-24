// macOS 专有的命令、从程序坞打开时的 PATH。命令识别不分系统，在哪台机器上都能跑。
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loginPath, mergePath, parseLoginPath } from '../../desktop/login-path.mjs';
import { classifyNativeCommand } from '../tools/exec-danger.mjs';

const WS = '/Users/me/demo';
const verdict = (line) => {
  const result = classifyNativeCommand('/bin/sh', ['-c', line], WS, 'darwin');
  return result.block ? 'deny' : result.ask ? 'ask' : 'ok';
};

const CASES = {
  ok: String.raw`diskutil list
diskutil info disk0
diskutil apfs list
launchctl list
launchctl print system
csrutil status
spctl --status
spctl -a -v Demo.app
fdesetup status
pmset -g batt
defaults read com.apple.dock
networksetup -getinfo Wi-Fi
scutil --get ComputerName
tmutil status
security list-keychains
softwareupdate --list
softwareupdate -l
dscl . -read /Groups/admin
sw_vers
open index.html
pbcopy < notes.txt
osascript -e 'display notification "done"'
xcodebuild -list
grep -rn diskutil src`,
  ask: String.raw`defaults write com.apple.dock autohide -bool true
defaults delete com.apple.dock
osascript -e 'tell application "Finder" to activate'
osascript clean.scpt
osascript -e 'do shell script "ls" with administrator privileges'
security find-generic-password -w -s demo
security dump-keychain
installer -pkg demo.pkg -target CurrentUserHomeDirectory
softwareupdate -ia
networksetup -setdnsservers Wi-Fi 1.1.1.1
systemsetup -setremotelogin on
tccutil reset All
pmset -a sleep 0
launchctl kickstart -k gui/501/demo
diskutil unmount disk2
brew install jq
mas install 123
cat /Users/me/other/a.txt`,
  deny: String.raw`diskutil eraseDisk APFS X disk2
diskutil apfs deleteVolume disk3s1
diskutil apfs deleteContainer disk3
diskutil secureErase 0 disk2
diskutil zeroDisk disk2
diskutil partitionDisk disk2 1 APFS X 100%
newfs_apfs disk2s1
asr restore --source a.dmg --target /dev/disk2
dd if=a.img of=/dev/rdisk2
csrutil disable
csrutil authenticated-root disable
spctl --master-disable
spctl --global-disable
fdesetup disable
nvram -c
bless --mount /Volumes/X
tmutil delete -d /Volumes/B -t 2026-01-01
tmutil disable
tmutil deletelocalsnapshots /
launchctl load demo.plist
launchctl bootstrap gui/501 demo.plist
launchctl reboot
cp demo.plist ~/Library/LaunchAgents/
cp demo.plist /Library/LaunchDaemons/
cp demo.plist /library/launchdaemons/
echo x > /private/etc/sudoers
sysadminctl -addUser x
dscl . -create /Users/x
dseditgroup -o edit -a me -t user admin
pmset schedule shutdown "01/01/27 10:00:00"
pmset sleepnow
osascript -e 'tell application "System Events" to shut down'
osascript -e 'tell app "Finder" to restart'
osascript -e 'do shell script "rm -rf ~/Documents"'
osascript -e 'do shell script "diskutil eraseDisk APFS X disk2"'
rm -rf /Applications/Demo.app
rm -rf ~/Library
sudo shutdown -h now`
};

test('macOS 命令识别', () => {
  for (const [want, lines] of Object.entries(CASES)) {
    for (const line of lines.split('\n')) assert.equal(verdict(line), want, line);
  }
});

test('登录 PATH：只认标记中间的内容，合并时去重并保留顺序', () => {
  assert.deepEqual(parseLoginPath('欢迎\n__INKFALL_PATH__/a:/b:rel:/c d__INKFALL_PATH__\nbye'), ['/a', '/b', '/c d']);
  assert.deepEqual(parseLoginPath('没有标记'), []);
  assert.equal(mergePath(['/a', '/b'], ['/b', '', '/c']), '/a:/b:/c');
});

test('登录 PATH：配置文件报错、卡住、shell 不存在时都有结果', { skip: process.platform === 'win32' }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'inkfall-path-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const make = (name, body) => {
    const file = join(root, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
    return file;
  };
  const good = make('good', 'echo hi; PATH=/my/bin:$PATH; export PATH; /bin/sh -c "$2"; exit 3');
  assert.match(await loginPath('/usr/bin', { shell: good }), /^\/my\/bin:.*\/opt\/homebrew\/bin/);
  const started = Date.now();
  assert.equal(await loginPath('/usr/bin', { shell: make('stuck', 'exec sleep 30'), timeout: 300 }), '/usr/bin:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin');
  assert.ok(Date.now() - started < 5000);
  assert.match(await loginPath('/usr/bin', { shell: join(root, 'missing') }), /^\/usr\/bin:/);
});
