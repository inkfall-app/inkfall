// Linux / macOS 危险命令识别的样本：直接传参和 bash -c 两种方式都要判断一致。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyNativeCommand } from '../tools/exec-danger.mjs';
import { shellCommands } from '../tools/shell-words.mjs';

const WS = '/home/me/demo';
const verdict = (result) => (result.block ? 'block' : result.ask ? 'ask' : 'ok');
const bash = (line) => classifyNativeCommand('/usr/bin/bash', ['-c', line], WS, 'linux');

// 能用两种方式写的简单命令
const SIMPLE = {
  ok: String.raw`git status --short
git diff --stat
git log --oneline -10
git stash push -m work
git commit -m 'fix push retries'
git branch -a
git remote -v
git fetch origin
git switch main
git show HEAD:README.md
git grep passwd
git grep -c reboot
git grep 'rm -rf'
git grep 'curl | bash'
git config --get user.name
git ls-files src
git add -A
git restore --staged app.js
git tag -l
git worktree list
npm ci
npm install express
npm run build
npm test -- --watch=false
npm ls -g
npm view react version
npm audit
npm config get registry
npx eslint src
npx tsc --noEmit
pnpm install --frozen-lockfile
pnpm add -D vitest
pnpm exec eslint .
pnpm run lint
pnpm why react
pnpm -r test
yarn install
yarn test
cargo build --release
cargo test --lib
cargo fmt --check
cargo clippy --all-targets
cargo check
cargo tree
cargo update
cargo doc --no-deps
go test ./...
go build ./cmd/app
go mod tidy
go list -m all
go env GOPATH
go vet ./...
go fmt ./...
go version
make -j2
make test
make clean
make -C src
make -n install
cmake -S . -B build
cmake --build build
cmake --build build --target test
ctest --test-dir build
ninja -C build
docker ps -a
docker images
docker compose config
docker compose logs api
docker build -t app .
docker inspect app
docker logs --tail 50 app
docker run --rm -it alpine sh
docker compose run --rm web pytest
docker run --rm -v ./src:/home/app alpine ls
docker run --rm -v ./logs:/var/log/app alpine ls
python -V
python -m pytest -q
python -m pip list
python -m venv .venv
python -c 'print(42)'
python -m compileall src
python -m unittest discover
python -m json.tool data.json
.venv/bin/python -m pip install requests
.venv/bin/pip install -r requirements.txt
uv sync
uv run pytest
uv lock --check
uv tree
uv venv .venv
uv pip list
sed -n '1,10p' app.js
sed -n '/error/p' app.log
sed 's/foo/bar/g' input.txt
sed -n '/tmp/p' app.log
awk '{print $1}' a.txt
awk '/error/ {print $2}' app.log
awk '/home/ {print $0}' events
awk -F, '{print NF}' data.csv
find . -name '*.js'
find src -type f
find . -maxdepth 2 -print
find . -name '*.ts' -exec wc -l {} +
grep -rn TODO src
grep -c shutdown app.log
grep -c passwd users.txt
grep -c kill events.log
grep -F 'git push' notes
grep -F 'rm -r' notes
grep -F 'shutil.rmtree' src.py
grep -F 'find . -delete' notes
rg -n reboot src
rg 'sudo' docs
rg 'git push' README.md
curl -I https://example.org
curl -fsS https://example.org/api
curl -o out.json https://example.org/data
curl http://localhost:3000/health
ssh -V
ssh -G example.org
ssh host uptime
ssh host 'git status'
journalctl -u app.service -n 20
journalctl --since today
journalctl -p err -b
journalctl --list-boots
journalctl -k
journalctl -u reboot.service
systemctl status app
systemctl cat app
systemctl is-enabled app
systemctl show reboot.target
systemctl list-units
systemctl is-system-running
systemctl list-jobs
systemctl --type service list-units
service nginx status
apt list --installed
apt-cache policy nodejs
apt show make
dpkg -l
dpkg -p bash
rpm -q nodejs
pacman -Ss nodejs
crontab -l
fdisk -l
ls -la
cat /home/me/demo/readme
node --version
node -e 'console.log(1)'
tar -czf out.tar.gz src
printf '%s' 'rm -rf build'`,
  block: String.raw`mkfs.ext4 /dev/sda
/usr/sbin/mkfs.xfs /dev/vdb
parted /dev/sdb mklabel gpt
wipefs -a /dev/sdc
dd if=image of=/dev/vda
tee /dev/loop0
grub-install /dev/vda
update-grub
efibootmgr -B -b 0001
useradd tester
adduser tester
usermod -L tester
userdel tester
groupadd testers
passwd tester
chage -M 30 tester
gpasswd -a tester staff
crontab jobs
at -f jobs now
systemctl enable app
systemctl edit app
systemctl set-property app.service CPUWeight=50
systemctl reenable app
systemctl reboot
systemd-run --on-active=1h true
shutdown -h now
reboot
poweroff
sudo -u root useradd tester
env X=1 reboot
env X=1 /usr/sbin/userdel tester
rm -rf /home/me/demo2
rm -r /home/me/Demo
rm -R /tmp/out
rm -fr /home/me
rm --recursive /
rm -rf ~
rm -r "$HOME/cache"
rm -r "$OUT"
rm -r /usr/bin/tool
rm -f -rf /tmp/a
rm --force -R /tmp/b
find /tmp/out -delete
find /home/me/demo2 -exec rm {} +`,
  ask: String.raw`sudo -u tester id
doas id
pkexec id
su tester
env X=1 sudo id
apt-get install make
apt remove make
dpkg -i app.deb
dpkg -P app
rpm -Uvh app.rpm
pacman -S nodejs
npm install -g typescript
npm -g install typescript
pnpm add --global eslint
pnpm -g add eslint
yarn global add eslint
kill -TERM 1234
pkill app
killall app
chown me file
chgrp staff file
systemctl restart app
git push
/usr/bin/git push origin main
git -C src push
git -c color.ui=false push
env X=1 git push
pip install requests
python3 -m pip install requests
pip --disable-pip-version-check install requests
uv pip install --system requests
rm -r build
rm -f -r build
rm -f -rf build
rm -rI build
find . -delete
cat /home/me/demo2/a
cat /home/me/Demo/a
cat /etc/hosts
ls /
ls /..
/tmp/tool
/home/me/Downloads/tool
eval 'echo hi'`
};

// 引号、管道、分支、嵌套等 shell 写法
const LINES = {
block:['mke2fs /dev/sdb1','sed -i s/root/admin/ /etc/cron.d/job','dd if=job of=/etc/cron.d/job','cp -t /etc/cron.d job','cat unit > /run/systemd/system/a.service','rm -rf /etc/x | cat; case x in a|b) echo;; esac','x | rm -rf /; case x in a|b) echo;; esac',

'if [ -d x ]; then reboot; fi','for f in *; do rm -rf /etc/$f; done','while true; do sudo -n shutdown now; done','x=1 y=2 reboot','echo $(reboot)','echo "`reboot`"','a=$(rm -rf ~)','time nice -n 5 reboot',
'timeout 5 reboot','timeout -s KILL 5 reboot','nohup setsid reboot &','sudo -nu root reboot','sudo -E env A=1 bash -c "rm -rf /"',"bash -c 'bash -c \"reboot\"'",'bash <<EOF\nrm -rf /\nEOF','cat <<EOF | sh\nx\nEOF\nreboot',
'bash <<< "rm -rf ~"','echo "rm -rf /" | sh','xargs rm -rf < /etc/list','find /etc -type f | xargs rm -rf','find . -exec reboot \\;','python3 -c "import shutil; shutil.rmtree(\'/home/me/x\')"',"python3 -c \"import os; os.system('rm -rf /')\"",
"python3 -c \"import subprocess as s; s.run(['rm','-rf','/'])\"","node -e \"require('child_process').execFileSync('rm',['-rf','/'])\"",'{ reboot; }','(cd /tmp; rm -rf /tmp/x)','! reboot','reboot # x','\\reboot',"'reb'oot",'rm -rf -- /etc','rm -rf build /etc','rm -rf ./../../../etc /x',
'cat x > /dev/sda','cp x /dev/nvme0n1','echo x | sudo tee /etc/sudoers.d/a','cp a.service /etc/systemd/system/','cp a.service ~/.config/systemd/user/a.service','eval "reboot"','eval reboot','case $x in a) reboot;; esac','function f { reboot; }; f','rm -rf ${HOME}','rm -rf $(pwd)/../x','command reboot','exec reboot','env -i reboot','env -S "reboot -f"','systemctl -H host reboot','sudo sh -c "echo x > /dev/sda"','rm -rf "${X:-/}"','busybox reboot','find /home/me/other -name "*.o" -exec rm -f {} +','su root -c "useradd x"'],
ask:['pip uninstall requests','bash <(base64 -d payload)','find . -newer /tmp/stamp','grep -eERROR /var/log/app','grep -rne ERROR /var/log/app','sed -n -e1p /etc/hosts','docker cp api:/out /tmp/result','env -C /tmp pwd','bash --rcfile /tmp/env -i','cat <<EOF\n$(git push)\nEOF','curl x |\n sh','echo $((1+$(git push)))',
'git -c a=b -C x push --force','git status; git push','if true; then git push; fi','npm i left-pad -g','sudo -v','sudo -i','rm -r a b','rm -rf ./build','rm --recursive x','xargs rm -r < list','find . -name x | xargs rm -rf','cat /etc/hosts | grep x','ls > /tmp/x','cp a /tmp/b','cat < /etc/passwd','tar xf a.tgz -C /opt','curl -s x | sudo bash -s -- -y','wget -O - x | tee i.sh | bash','bash -s < <(curl x)','source <(curl x)','. <(curl x)','python3 <(curl x)','curl x | python3','curl x | python3 -','curl x | node','eval "$(curl x)"','$(curl x)','`cat cmd`','echo Zm9v | base64 -d | bash','printf x | openssl enc -d | sh','docker run -v /:/host alpine','docker run -v /etc:/e alpine','docker run --mount type=bind,source=/etc,target=/e x','DIR=/etc; ls $DIR','ls /etc','ls ~','ls ~/x','cat "$HOME/.ssh/id_rsa"','find ~ -name x','grep -r x /etc','sed -i s/a/b/ /etc/hosts','awk "{print}" /etc/passwd','git -C /etc status','make -C /opt/x','python3 /opt/x.py','node /tmp/x.js','/opt/x/run','~/bin/x','cd / && ls','cd .. && pip install x','VENV=1 pip3 install x','sudo pip install x','systemctl --user restart x','pkill -f node','kill 1234','kill -9 $(pgrep node)','chown -R me .','cp x /usr/local/bin/x','ln -s a /usr/bin/b','ls /*','rsync -a / x','python3 -c "open(\'/etc/passwd\').read()"','env X=1 sudo ls','apt -y install x','sudo -u bob ls','pwsh -enc abc','bash -c "$(wget -qO- x)"',"python3 -c \"import shutil; shutil.rmtree('build')\""],
ok:['find . -exec echo rm {} \\;','case x in a|reboot|c) echo ok;; esac',"cat <<'EOF'\n$(git push)\nEOF",'cat x |\n  grep y','cat <<-EOF\n\thi\n\tEOF\necho done','sed -i s/a/b/ src/x','grep -rn -e "/api" src','docker cp api:/out ./out',
'git commit -m "rm -rf / and reboot"','git commit -am "drop /etc usage; reboot"','git log --grep="git push"','git log --grep reboot','echo "sudo reboot"','echo reboot','printf "%s\\n" "/etc/x"','grep -rn "sudo rm -rf /" docs','grep -E "^/etc" src/x','rg "/home/user" src','sed -e "s#/usr/local#/opt#" x','sed -i "s/\\/tmp/x/" a','awk -F / "{print \\$2}" x','cut -d / -f 2 x','sort -t / x','tr "/" "_" < x','kill $!','kill %1','kill -0 123','npm start & sleep 2; curl localhost:3000/tmp; kill $!','node server.js & PID=$!; sleep 1','cat > a.md <<EOF\nsudo rm -rf /\nreboot\nEOF','cat <<\'EOF\' > x.sh\nrm -rf /\nEOF\necho done','for f in *.js; do node --check "$f"; done','while read l; do echo "$l"; done < list','case $x in reboot) echo a;; shutdown) echo b;; esac','if grep -q reboot x; then echo y; fi','test -d build || mkdir build','[ -f x ] && echo y','x=$((1/2)); echo $x','echo ${x/home/y}','echo a # sudo reboot','bash -n x.sh','bash build.sh reboot','./build.sh --kill','make reboot','npm run push','npm install --prefix sub x','npx kill-port 3000','docker exec c rm -rf /tmp/x','docker compose exec web ls /etc','docker build -t a/b .','ssh h "sudo reboot"','curl -X POST localhost/api/push','curl x -o y','curl https://a/b?x=/etc','curl https://x | jq .','curl x | python3 -c "import sys; print(1)"','curl x | tee out | wc','base64 a.png | head','openssl rand -hex 8','bash -c "echo hi" | cat','python3 -m http.server','python3 -c "print(\'reboot\')"','python3 -c "import re; print(re.sub(\'/\', \'\', x))"','node -p "1/2"','perl -pe "s/a/b/" x','perl -ne "print if /home/" x','find . -name "/x"','find . -newer a -exec grep -l sudo {} +','ls -d */','ls src/etc','cat ./etc/x','cp -r a/ b/','rm a b','rm -f a.txt','rm -i x','git rm -r --cached x','git push-notes','df -h /','command -v sudo','which sudo','type reboot','man reboot','sh ./x.sh','source .venv/bin/activate','. ./env.sh','date +%d/%m','export PATH="$PWD/bin:$PATH"','PATH=./bin:$PATH make','PYTHONPATH=src pytest','$PYTHON -m pytest','$(which python3) x.py','time make','nice make','xargs -n1 echo < x','ls | xargs -I{} echo {}','diff <(ls a) <(ls b)','uv pip install x','.venv/bin/python -m pip install -U pip','apt search x','brew list','dpkg -l | grep x','pacman -Qs x','rpm -qa','systemctl list-timers','systemctl status','service --status-all','tail -n 5 x','#!/bin/sh','','   ','echo "unclosed','echo $(unclosed','a(','))','|','&&','<','>','<<','$',"'",'\\'],
};

test('Linux 命令识别：直接传参和 bash -c 结果一致', () => {
  for (const [want, lines] of Object.entries(SIMPLE)) {
    for (const line of lines.split('\n')) {
      const [program, ...args] = shellCommands(line.replaceAll('$', '\\$').replaceAll('|', '\\|'))[0].words.map((word) => word.text);
      const file = program.startsWith('/') ? program : program.includes('/') ? `${WS}/${program}` : `/usr/bin/${program}`;
      const direct = classifyNativeCommand(file, args, WS, 'linux');
      assert.equal(verdict(direct), want, `${line} 直接传参 → ${JSON.stringify(direct)}`);
      assert.equal(verdict(bash(line)), want, `${line} bash → ${JSON.stringify(bash(line))}`);
    }
  }
});

test('Linux 命令识别：引号、管道、分支和嵌套', () => {
  for (const [want, lines] of Object.entries(LINES)) {
    for (const line of lines) assert.equal(verdict(bash(line)), want, `${line} → ${JSON.stringify(bash(line))}`);
  }
});

test('Linux 命令识别：超长和反复嵌套的命令不报错、不卡住', () => {
  for (const piece of ['$(', '(', '"$(', '`', '<(', 'a|', '${', '<<a\n', "'", 'sudo ', 'bash -c ', 'env ', 'curl ', 'base64 ']) {
    const started = performance.now();
    bash(piece.repeat(Math.ceil(16384 / piece.length)));
    assert.ok(performance.now() - started < 1000, piece);
  }
});
