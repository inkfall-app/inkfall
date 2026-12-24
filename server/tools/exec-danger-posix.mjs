// Linux / macOS 上的危险命令识别。先拆成一条条命令，再按程序和参数判断，所以搜索 "reboot" 和真的 reboot 分得开。
// 变量里装的命令、别名、脚本文件里的内容看不到；兜底仍是审批、读外部资料后先问一次和撤销。

import { existsSync } from 'node:fs';
import { posix } from 'node:path';
import { shellCommands, TooDeep } from './shell-words.mjs';

const set = (text) => new Set(text.split(' '));
const R = {
  delete: '递归删除',
  wipe: '递归删除磁盘根目录、工作区以外或用变量拼出的路径',
  disk: '磁盘分区或格式化',
  device: '直接写磁盘设备',
  boot: '修改启动配置',
  account: '修改系统账户',
  schedule: '创建或修改计划任务',
  service: '创建或修改系统服务',
  power: '关机或重启',
  systemFile: '改写系统的服务、计划任务或账户文件',
  admin: '请求管理员权限',
  packages: '全局安装或卸载软件',
  push: 'git push（会把提交发到远程仓库）',
  kill: '结束进程（可能结束工作台本身）',
  control: '操作系统服务',
  owner: '修改文件所有权或权限',
  text: '执行拼出来的命令文本',
  encoded: '执行编码后的命令',
  download: '下载后直接执行',
  protection: '关闭系统保护或改启动安全设置',
  settings: '修改系统设置',
  backup: '删除或关闭系统备份',
  secret: '读取或修改钥匙串里的密码',
  script: '用 AppleScript 操作别的程序或系统',
  pip: 'pip 可能装到全局 Python（不在工作区的虚拟环境里）',
  deep: '命令套得太深，看不清要做什么'
};

const SHELLS = set('sh bash zsh dash ksh ash fish');
const DISK = set('gpt asr pdisk mke2fs mkntfs mkdosfs wipefs fdisk sfdisk cfdisk gdisk sgdisk parted mkswap blkdiscard');
const BOOT = set('bless grub-install grub2-install grub-mkconfig grub2-mkconfig update-grub efibootmgr nvram');
const ACCOUNT = set('useradd adduser usermod userdel deluser groupadd groupmod groupdel addgroup delgroup passwd chpasswd gpasswd chage visudo vipw vigr sysadminctl dseditgroup');
const POWER = set('shutdown reboot poweroff halt telinit');
const OWNER = set('chown chgrp setfacl chattr setcap');
const DOWNLOAD = set('curl wget aria2c');
const DECODE = set('base64 base32 xxd openssl uudecode');
const LOCATE = set('which command type dirname realpath readlink pwd brew git npm');

// 包着另一条命令的程序。value：后面跟一个值的选项；skip：命令前还有几个固定参数。
const WRAPPERS = {
  sudo: { value: set('-u --user -g --group -h --host -p --prompt -C --close-from -T --command-timeout -U --other-user -R --chroot -D --chdir -r --role -t --type'), admin: true },
  doas: { value: set('-u -C'), admin: true },
  pkexec: { value: set('--user'), admin: true },
  env: { value: set('-u --unset -C --chdir') },
  nohup: {}, setsid: {}, builtin: {}, busybox: {}, command: {},
  exec: { value: set('-a') },
  nice: { value: set('-n --adjustment') },
  ionice: { value: set('-c --class -n --classdata') },
  time: { value: set('-f --format -o --output') },
  timeout: { value: set('-s --signal -k --kill-after'), skip: 1 },
  stdbuf: { value: set('-i --input -o --output -e --error') },
  flock: { value: set('-w --timeout -E'), skip: 1 },
  watch: { value: set('-n --interval') },
  xargs: { value: set('-n --max-args -I -P --max-procs -L --max-lines -d --delimiter -s --max-chars -a --arg-file -E'), xargs: true }
};

const SYSTEMCTL_VALUE = set('-t --type -H --host -M --machine -n --lines -o --output -p --property -P --state -s --signal --root --what --kill-whom');
const SYSTEMCTL_READ = set('status is-active is-enabled is-failed is-system-running show cat help get-default show-environment');
const SYSTEMCTL_CONFIG = set('enable disable reenable preset preset-all mask unmask edit link revert set-default isolate set-property add-wants add-requires');
const SYSTEMCTL_POWER = set('reboot poweroff halt suspend hibernate hybrid-sleep suspend-then-hibernate kexec soft-reboot');
const LAUNCHCTL = set('load unload bootstrap bootout enable disable submit remove');
const LAUNCHCTL_READ = set('list print print-cache print-disabled blame dumpstate examine help hostinfo limit managername managerpid manageruid procinfo resolveport variant version getenv');
const DISKUTIL_READ = set('list info information activity listfilesystems verifyvolume verifydisk verifypermissions');
const TMUTIL_CHANGE = /^(?:delete|disable|remove|thin|setdestination|deletelocalsnapshots|restore|associatedisk|inheritbackup|addexclusion)/;
const PACKAGERS = set('mas apt apt-get aptitude dnf yum zypper apk snap flatpak brew port');
const PACKAGE_CHANGE = set('install remove purge uninstall upgrade dist-upgrade full-upgrade autoremove erase add del reinstall in rm');
const NODE_CHANGE = set('i install add update up upgrade uninstall remove rm un');
const GIT_VALUE = set('-C -c --git-dir --work-tree --namespace --exec-path --super-prefix --config-env');
const PIP_VALUE = set('--proxy --python --log --cache-dir --cert --client-cert --timeout --retries --exists-action --trusted-host');

// 第一个参数是搜索词或脚本、不是路径的程序。value：后面跟值的选项；pattern：值本身就是搜索词的选项。
const GREP = { value: set('-A -B -C -m -d -D --max-count --color'), pattern: set('-e --regexp'), file: set('-f --file') };
const PATTERN_FIRST = {
  grep: GREP, egrep: GREP, fgrep: GREP, zgrep: GREP,
  rg: { value: set('-A -B -C -m -g -t -T -M -j -r -E --glob --type --replace'), pattern: GREP.pattern, file: GREP.file },
  ag: { value: set('-A -B -C -m -G') }, ack: { value: set('-A -B -C -m') },
  sed: { value: set('-l'), pattern: set('-e --expression'), file: set('-f --file') },
  awk: { value: set('-F -v'), file: set('-f') },
  jq: { value: set('--indent --tab'), file: set('-f --from-file') }
};
PATTERN_FIRST.gawk = PATTERN_FIRST.mawk = PATTERN_FIRST.nawk = PATTERN_FIRST.awk;
PATTERN_FIRST.yq = PATTERN_FIRST.jq;
// 参数是文字、不是路径的程序
const TEXT_ONLY = set('echo printf tr cut expr seq basename dirname kill ssh');
// 只看磁盘概况，参数写 / 很平常
const SHOWS_ROOT = set('df findmnt mountpoint lsblk');
const CONTAINERS = set('docker podman nerdctl');
const COPIES = set('cp mv ln install rsync');

// 真实存在的顶层目录。别的 /xxx 只有这台机器上真有才算，免得把 /api/users 之类当成路径。
const TOP = /^\/(?:applications|bin|boot|dev|etc|home|lib|lib64|library|media|mnt|opt|private|proc|root|run|sbin|snap|srv|sys|system|tmp|users|usr|var|volumes)(?:\/|$)/i;
const HARMLESS = /^\/dev\/(?:null|zero|stdin|stdout|stderr|tty|u?random|fd\/\d+)$/;
const PROGRAM = /^\/(?:usr\/(?:local\/)?|opt\/homebrew\/)?s?bin\/[^/]+$/;
const DEVICE = /^\/dev\/(?:sd|hd|vd|xvd|nvme|mmcblk|r?disk|mapper\/|dm-|loop|md|zram|nbd|ram|sr)/;
const SYSTEM_FILE = /^(?:\/etc\/(?:systemd|cron|anacron|init|rc\.|sudoers|pam\.d|passwd|shadow|group|gshadow|fstab|ld\.so\.preload)|\/(?:run|(?:usr\/)?lib)\/systemd\/|\/var\/spool\/cron|\/Library\/(?:Launch|StartupItems|Preferences\/SystemConfiguration)|\/System\/|(?:~|\$HOME)\/(?:\.config\/systemd|Library\/Launch))/i;
// 代码里只看写在引号里的路径，/home/ 这样的正则不算
const CODE_PATH = /["'`]((?:\/|~\/|\$HOME)[^\s"'`|;,)&]*)/g;

const base = (text) => posix.basename(text).toLowerCase();
const literal = (text) => ({ text, leading: /^\$/.test(text) ? 'var' : null, nested: [] });
const names = (commands) => commands.flatMap((command) => command.words.map((word) => base(word.text)));

/** 去掉选项。返回 { operands, options }；value 里的选项连同后面的值一起去掉。 */
function split(args, value = new Set()) {
  const operands = [];
  const options = [];
  for (let i = 0; i < args.length; i++) {
    const { text } = args[i];
    if (text === '--') {
      operands.push(...args.slice(i + 1));
      break;
    }
    if (!/^-./.test(text)) {
      operands.push(args[i]);
      continue;
    }
    options.push(text);
    if (takesNext(text, value)) i++;
  }
  return { operands, options };
}

/** 这个选项要不要吃掉下一个词。-nu root 这样连写的也算；-uroot 的值已经写在一起，不算。 */
function takesNext(text, value) {
  if (value.has(text)) return true;
  if (!/^-[A-Za-z]{2,}$/.test(text)) return false;
  const at = [...text.slice(1)].findIndex((letter) => value.has(`-${letter}`));
  return at >= 0 && at === text.length - 2;
}

/** -eERROR：搜索词和选项写在一起。 */
function attachedTo(text, rule) {
  if (!rule.pattern || !/^-[A-Za-z]/.test(text)) return false;
  for (let i = 1; i < text.length - 1; i++) {
    if (rule.pattern.has(`-${text[i]}`)) return true;
    if (!/[A-Za-z]/.test(text[i]) || rule.value.has(`-${text[i]}`)) return false;
  }
  return false;
}

function language(name) {
  if (/^(?:python|pypy)[\d.]*$/.test(name)) return 'python';
  if (/^(?:node|nodejs|bun|deno)$/.test(name)) return 'node';
  return /^(?:perl|ruby|php)[\d.]*$/.test(name) ? 'perl' : null;
}

class Judge {
  constructor(workspace) {
    this.workspace = workspace;
    this.block = null;
    this.reasons = [];
    this.outside = [];
    this.pipedDelete = false; // xargs rm -r：删什么由前面的命令决定
    this.depth = 0;
  }

  deny(reason) { this.block ??= reason; }
  ask(reason) { if (!this.reasons.includes(reason)) this.reasons.push(reason); }

  inside(path) {
    if (!this.workspace) return false;
    const rel = posix.relative(this.workspace, posix.resolve('/', path));
    return rel === '' || (rel !== '..' && !rel.startsWith('../'));
  }

  shell(line) {
    if (++this.depth > 12) this.ask(R.deep);
    else {
      try {
        for (const command of shellCommands(line)) this.command(command);
      } catch (error) {
        if (!(error instanceof TooDeep)) throw error;
        this.ask(R.deep);
      }
    }
    this.depth--;
  }

  command({ words, redirects, upstream }) {
    for (const { op, word } of redirects) {
      if (!word || op.startsWith('<<') || /^(?:\d+|-)$/.test(word.text)) continue;
      this.path(word, op !== '<');
    }
    let start = 0;
    while (start < words.length && /^[A-Za-z_]\w*\+?=/.test(words[start].text)) start++;
    if (start === words.length) for (const word of words) this.path(word);
    else this.run(words.slice(start), { redirects, upstream });
  }

  /** file：最外层那条命令解析后的完整路径，它自己在哪由外面判断。 */
  run(words, ctx, file = null) {
    if (this.depth > 12) return this.ask(R.deep);
    this.depth++;
    this.judge(words, ctx, file);
    this.depth--;
  }

  judge(words, ctx, file) {
    const [head, ...args] = words;
    if (head.leading === 'sub') {
      const inner = names(head.nested);
      if (inner.some((name) => DOWNLOAD.has(name))) this.ask(R.download);
      else if (!head.nested.length || !LOCATE.has(inner[0])) this.ask(R.text);
      return;
    }
    const name = base(head.text);
    if (!file && !PROGRAM.test(head.text)) this.path(head);

    const wrapper = Object.hasOwn(WRAPPERS, name) ? WRAPPERS[name] : null;
    if (wrapper) return this.wrapped(name, wrapper, args, ctx);
    if (SHELLS.has(name)) return this.shellProgram(args, ctx);
    const kind = language(name);
    if (kind) this.interpreter(kind, args, ctx);
    this.program(name, args, ctx);
    this.pip(file ?? head.text, name, args);
    this.paths(name, args);
  }

  wrapped(name, { value = new Set(), skip = 0, admin, xargs }, args, ctx) {
    if (admin) this.ask(R.admin);
    let i = 0;
    for (; i < args.length && /^-./.test(args[i].text); i++) {
      const { text } = args[i];
      if (name === 'command' && /^-[vV]$/.test(text)) return;
      if (name === 'env' && /^(?:-S|--split-string)/.test(text)) {
        this.shell(text === '-S' || text === '--split-string' ? args[i + 1]?.text ?? '' : text.replace(/^(?:-S|--split-string=)/, ''));
        return;
      }
      if (text === '--') { i++; break; }
      if (takesNext(text, value)) {
        i++;
        if (/^(?:-C|-D|--chdir|-a|--arg-file)$/.test(text) && name !== 'exec' && args[i]) this.path(args[i]);
      } else if (/^--(?:chdir|arg-file)=/.test(text)) this.path(args[i]);
    }
    i += skip;
    if (name === 'env' || admin) while (i < args.length && /^[A-Za-z_]\w*=/.test(args[i].text)) i++;
    if (i < args.length) this.run(args.slice(i), xargs ? { ...ctx, xargs: true } : ctx);
  }

  shellProgram(args, ctx) {
    let command = false;
    for (let i = 0; i < args.length; i++) {
      const word = args[i];
      if (/^--(?:rcfile|init-file)$|^[-+][oO]$/.test(word.text)) {
        i++;
        if (word.text.startsWith('--') && args[i]) this.script(args[i]);
        continue;
      }
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(word.text)) { command = true; continue; }
      if (/^[-+]./.test(word.text) && word.leading !== 'proc') {
        if (word.text === '-s') return this.stdin(ctx);
        continue;
      }
      if (word.text === '-') continue;
      if (command) {
        if (names(word.nested).some((name) => DOWNLOAD.has(name)) && word.leading === 'sub') this.ask(R.download);
        else this.shell(word.text);
      } else this.script(word);
      for (const extra of args.slice(i + 1)) this.path(extra);
      return;
    }
    this.stdin(ctx);
  }

  /** 要运行的脚本文件；<(curl …) 就是下载后执行。 */
  script(word) {
    const inner = word.leading === 'proc' ? names(word.nested) : [];
    if (inner.some((name) => DOWNLOAD.has(name))) this.ask(R.download);
    else if (inner.some((name) => DECODE.has(name))) this.ask(R.encoded);
    else this.path(word);
  }

  /** 从标准输入读代码来运行。 */
  stdin({ upstream = [], redirects = [], }, isShell = true) {
    const before = names(upstream);
    if (before.some((name) => DOWNLOAD.has(name))) this.ask(R.download);
    if (before.some((name) => DECODE.has(name))) this.ask(R.encoded);
    for (const { op, word, body } of redirects) {
      if (word?.leading === 'proc') this.script(word);
      if (body && isShell) this.shell(body);
      if (op === '<<<' && word && isShell) this.shell(word.text);
    }
    const previous = upstream.at(-1);
    if (isShell && previous && /^(?:echo|printf)$/.test(base(previous.words[0]?.text ?? ''))) {
      this.shell(previous.words.slice(1).map((word) => word.text).filter((text) => !/^-[neE]+$/.test(text)).join(' '));
    }
  }

  interpreter(language, args, ctx) {
    const code = { python: /^-[A-Za-z]*c$/, node: /^(?:-e|-p|-pe|--eval|--print|eval)$/, perl: /^-[A-Za-z0-9]*[eEr]$/ }[language];
    for (let i = 0; i < args.length; i++) {
      const { text } = args[i];
      if (code.test(text)) return this.code(args[i + 1]?.text ?? '');
      if (/^--(?:eval|print)=/.test(text)) return this.code(text.slice(text.indexOf('=') + 1));
      if (language === 'python' && /^-[WX]$/.test(text)) i++;
      else if (/^(?:-m|-V|-v|-h|--version|--help)$/.test(text)) return;
      else if (text !== '-' && (!text.startsWith('-') || args[i].leading === 'proc')) return this.script(args[i]);
    }
    this.stdin(ctx, false);
  }

  /** 命令行里直接写的 Python、JS 等代码。 */
  code(code) {
    const paths = [...code.matchAll(CODE_PATH)].map((match) => match[1]);
    const before = this.outside.length;
    const removes = /\brmtree\b|\brm_rf?\b|\brm(?:Sync)?\([^)]*recursive/.test(code);
    for (const path of paths) if (path !== '/' || removes) this.path(literal(path));
    if (removes) {
      if (this.outside.length > before || paths.some((path) => /^(?:~|\$|\/$)/.test(path))) this.deny(R.wipe);
      this.ask(R.delete);
    }
    if (!/\b(?:system|popen|Popen|exec\w*|spawn\w*|subprocess|check_\w+)\b|`/.test(code)) return;
    const strings = (text) => [...text.matchAll(/(["'`])((?:\\.|(?!\1)[^\\])*)\1/g)].map((match) => match[2]);
    for (const text of strings(code)) this.shell(text);
    for (const [, program, list] of code.matchAll(/(?:["']([\w./-]+)["']\s*,\s*)?\[([^\][]*)\]/g)) {
      const argv = [...(program ? [program] : []), ...strings(list)];
      if (argv.length) this.run(argv.map(literal), {});
    }
  }

  program(name, args, ctx) {
    const texts = args.map((word) => word.text);
    const has = (...options) => texts.some((text) => options.includes(text));
    const { operands, options } = split(args);
    const first = operands[0]?.text;

    if (name === 'rm') {
      const { options: flags } = split(args);
      if (flags.some((text) => /^-[A-Za-z]*[rR]/.test(text) || /^--r/.test(text))) this.remove(operands, ctx);
    } else if (name === 'find') this.find(args, ctx);
    else if (/^(?:mkfs|newfs)/.test(name) || DISK.has(name)) {
      if (!has('-l', '--list')) this.deny(R.disk);
    } else if (name === 'diskutil') {
      const verb = (first ?? '').toLowerCase();
      const nested = /^(?:apfs|cs|corestorage|ar|appleraid)$/.test(verb);
      if (/^(?:erase|partition|reformat|secureerase|zerodisk|randomdisk|resize|split|merge|addpartition)/.test(verb)) this.deny(R.disk);
      else if (nested ? !/^(?:list|info|listusers|listcryptousers|listsnapshots|listvolumegroups)?$/i.test(operands[1]?.text ?? '') : verb && !DISKUTIL_READ.has(verb)) nested ? this.deny(R.disk) : this.ask(R.settings);
    } else if (name === 'dd') {
      for (const word of args) if (word.text.startsWith('of=')) this.path(literal(word.text.slice(3)), true);
      for (const text of texts) if (/^of=/.test(text) && /^\/dev\//.test(text.slice(3)) && !HARMLESS.test(text.slice(3))) this.deny(R.device);
    } else if (BOOT.has(name)) this.deny(R.boot);
    else if (ACCOUNT.has(name)) {
      if (!(name === 'passwd' && has('-S', '--status')) && !(name === 'chage' && has('-l', '--list'))) this.deny(R.account);
    } else if (name === 'crontab') {
      if (!has('-l')) this.deny(R.schedule);
    } else if (name === 'at' || name === 'batch') {
      if (!has('-l', '-c')) this.deny(R.schedule);
    } else if (name === 'systemd-run') {
      if (texts.some((text) => /^--(?:on-|timer)/.test(text))) this.deny(R.schedule);
      this.ask(R.control);
    } else if (POWER.has(name) || (name === 'init' && /^[06]$/.test(first ?? ''))) this.deny(R.power);
    else if (name === 'systemctl') {
      const sub = split(args, SYSTEMCTL_VALUE).operands[0]?.text;
      if (SYSTEMCTL_CONFIG.has(sub)) this.deny(R.service);
      else if (SYSTEMCTL_POWER.has(sub)) this.deny(R.power);
      else if (sub && !SYSTEMCTL_READ.has(sub) && !sub.startsWith('list-')) this.ask(R.control);
    } else if (name === 'launchctl') {
      if (LAUNCHCTL.has(first)) this.deny(R.service);
      else if (first === 'reboot') this.deny(R.power);
      else if (first && !LAUNCHCTL_READ.has(first)) this.ask(R.control);
    } else if (name === 'dscl') {
      if (!texts.some((text) => /^-?(?:read|readall|readpl|readpli|list|search|diff)$/i.test(text))) this.deny(R.account);
    } else if (name === 'csrutil' || name === 'spctl' || name === 'fdesetup') {
      if (!/^(?:-a|-v|--assess|--status|--verbose|status|authenticated-root|list|isactive|haspersonalrecoverykey|hasinstitutionalrecoverykey|supportsauthrestart|version)?$/.test(texts[0] ?? '')
        || (texts[0] === 'authenticated-root' && texts[1] !== 'status')) this.deny(R.protection);
    } else if (name === 'tccutil') this.ask(R.settings);
    else if (name === 'pmset') {
      if (texts.some((text) => /^(?:schedule|repeat|relative)$/.test(text))) this.deny(R.schedule);
      else if (texts.some((text) => /^(?:sleepnow|displaysleepnow)$/.test(text))) this.deny(R.power);
      else if (texts.length && !has('-g')) this.ask(R.settings);
    } else if (name === 'systemsetup' || name === 'networksetup' || name === 'scutil') {
      if (texts.some((text) => /^-{1,2}(?:set|remove|create|add|delete|switch|order|connect|import)/i.test(text)) || (name === 'scutil' && !texts.length)) this.ask(R.settings);
    } else if (name === 'defaults') {
      if (operands.some((word) => /^(?:write|delete|delete-all|rename|import)$/.test(word.text))) this.ask(R.settings);
    } else if (name === 'tmutil') {
      if (TMUTIL_CHANGE.test((first ?? '').toLowerCase())) this.deny(R.backup);
    } else if (name === 'security') {
      if (/^(?:find-.*password|dump-|export|delete-|add-|import|set-|unlock-|authorizationdb|trust-|remove-|create-)/.test(first ?? '')) this.ask(R.secret);
    } else if (name === 'installer') {
      if (texts.some((text) => /^-(?:pkg|package|target|tgt)$/.test(text))) this.ask(R.packages);
    } else if (name === 'softwareupdate') {
      if (texts.some((text) => /^(?:-[a-z]*[ir][a-z]*|--install|--install-rosetta|--fetch-full-installer|--schedule|--restart)$/.test(text))) this.ask(R.packages);
    } else if (name === 'osascript') {
      this.appleScript(args, ctx);
    } else if (name === 'service') {
      if (!has('--status-all') && operands[1]?.text !== 'status') this.ask(R.control);
    } else if (name === 'su') {
      this.ask(R.admin);
      const at = texts.findIndex((text) => text === '-c' || text === '--command');
      if (at >= 0 && args[at + 1]) this.shell(args[at + 1].text);
    } else if (PACKAGERS.has(name)) {
      if (PACKAGE_CHANGE.has(split(args, set('-o -t -c')).operands[0]?.text)) this.ask(R.packages);
    } else if (name === 'dpkg') {
      if (has('-i', '-r', '-P', '--install', '--remove', '--purge', '--unpack', '--configure')) this.ask(R.packages);
    } else if (name === 'rpm') {
      if (options.some((text) => /^-(?![A-Za-z]*[qVK])[A-Za-z]*[iUeF]/.test(text) || /^--(?:install|upgrade|erase|freshen|reinstall)$/.test(text))) this.ask(R.packages);
    } else if (/^(?:pacman|yay|paru)$/.test(name)) {
      if (options.some((text) => /^-(?:S(?!.*[silgp])|R(?!.*p)|U)/.test(text) || /^--(?:sync|remove|upgrade)$/.test(text))) this.ask(R.packages);
    } else if (/^(?:npm|pnpm|bun)$/.test(name)) {
      const sub = split(args, set('--prefix -C --dir --filter -F -w --workspace')).operands[0]?.text;
      if (NODE_CHANGE.has(sub) && has('-g', '--global', '--global=true', '--location=global')) this.ask(R.packages);
    } else if (name === 'yarn') {
      if (first === 'global' && NODE_CHANGE.has(operands[1]?.text)) this.ask(R.packages);
    } else if (name === 'git') {
      if (split(args, GIT_VALUE).operands[0]?.text === 'push') this.ask(R.push);
    } else if (/^(?:kill|pkill|killall)$/.test(name)) {
      // 只看有没有这个进程，或结束自己刚放到后台的那个，不问
      const own = operands.length > 0 && operands.every((word) => /^(?:\$!|%\d+)$/.test(word.text));
      if (!(name === 'kill' && (own || has('-l', '-L', '-0')))) this.ask(R.kill);
    } else if (OWNER.has(name)) this.ask(R.owner);
    else if (name === 'eval') {
      this.ask(names(args.flatMap((word) => word.nested)).some((item) => DOWNLOAD.has(item)) ? R.download : `${R.text}（eval）`);
      this.shell(texts.join(' '));
    } else if (name === 'source' || name === '.') {
      if (args[0]) this.script(args[0]);
    } else if (/^(?:pwsh|powershell)$/.test(name)) {
      if (texts.some((text) => /^-e(?:c|nc|ncodedcommand)?$/i.test(text))) this.ask(R.encoded);
      if (!operands.length) this.stdin(ctx, false);
    }
  }

  /** osascript：脚本里的关机、do shell script 按同样规则判断，其余操作别的程序的先问。 */
  appleScript(args, { redirects = [] } = {}) {
    const code = args.filter((word, i) => args[i - 1]?.text === '-e').map((word) => word.text);
    for (const { op, word, body } of redirects) {
      if (body) code.push(body);
      if (op === '<<<' && word) code.push(word.text);
    }
    for (const text of code) {
      if (/\b(?:shut\s*down|restart|log\s*out|sleep)\b/i.test(text) && /\btell\b/i.test(text)) this.deny(R.power);
      if (/doShellScript|do\s+shell\s+script/i.test(text)) {
        for (const [, line] of text.matchAll(/(?:do\s+shell\s+script|doShellScript\s*\()\s*["']((?:\\.|[^"'\\])*)["']/gi)) this.shell(line.replace(/\\(.)/g, '$1'));
        if (/administrator\s+privileges|administratorPrivileges/i.test(text)) this.ask(R.admin);
      }
    }
    // 只弹个通知、算个数不问
    if (!code.length || code.some((text) => /\btell\b|do\s+shell\s+script|\bApplication\s*\(|\bObjC\b|\brun\s+script\b|\bload\s+script\b/i.test(text))) this.ask(R.script);
  }

  find(args, ctx) {
    let i = 0;
    while (i < args.length && /^-(?:[HLP]|O\d*|D)$/.test(args[i].text)) i += args[i].text === '-D' ? 2 : 1;
    const roots = [];
    for (; i < args.length && !/^(?:-.|[(!,])/.test(args[i].text); i++) roots.push(args[i]);
    let removes = false;
    for (; i < args.length; i++) {
      if (args[i].text === '-delete') removes = true;
      if (/^-(?:newer\w*|anewer|cnewer|samefile|fprint0?|fls|files0-from)$/.test(args[i].text) && args[i + 1]) this.path(args[i + 1], /^-f(?:print|ls)/.test(args[i].text));
      if (!/^-(?:exec|execdir|ok|okdir)$/.test(args[i].text)) continue;
      const rest = args.slice(i + 1);
      const end = rest.findIndex((word) => word.text === ';' || word.text === '+');
      const command = end < 0 ? rest : rest.slice(0, end);
      const runs = base(command[0]?.text ?? '');
      if (runs === 'rm' || ((SHELLS.has(runs) || Object.hasOwn(WRAPPERS, runs)) && command.some((word) => base(word.text) === 'rm'))) removes = true;
      if (command.length) this.run(command, {});
      i += command.length;
    }
    if (removes) this.remove(roots, ctx);
    for (const root of roots) this.path(root);
  }

  remove(targets, { xargs = false } = {}) {
    if (xargs) this.pipedDelete = true;
    for (const { text, leading } of targets) {
      if (leading || text.startsWith('~') || (text.startsWith('/') && !this.inside(text))) this.deny(R.wipe);
    }
    this.ask(R.delete);
  }

  pip(file, name, args) {
    let rest = null;
    let global = false;
    if (/^pip[\d.]*$/.test(name)) rest = args;
    else if (/^(?:python|pypy)[\d.]*$/.test(name)) {
      const at = args.findIndex((word) => word.text === '-m');
      if (at >= 0 && args[at + 1]?.text === 'pip') rest = args.slice(at + 2);
    } else if (name === 'uv' && args[0]?.text === 'pip' && args.some((word) => word.text === '--system')) {
      rest = args.slice(1);
      global = true;
    }
    if (!rest || split(rest, PIP_VALUE).operands[0]?.text.match(/^(?:un)?install$/) == null) return;
    const known = file.startsWith('/') ? this.inside(file)
      : file.includes('/') && !/^[~$]/.test(file) && !file.split('/').includes('..');
    if (global || !known) this.ask(R.pip);
  }

  /** 参数里的路径。 */
  paths(name, args) {
    if (TEXT_ONLY.has(name) || name === 'find') return;
    if (CONTAINERS.has(name)) {
      // 容器里的路径不算；挂进去的、复制出来的本机目录算
      const at = args.findIndex((word) => word.text === 'cp');
      if (at === 0 || (at === 1 && args[0].text === 'container')) for (const word of args.slice(at + 1)) if (word.text.startsWith('/')) this.path(word, true);
      args.forEach((word, i) => {
        const mount = /^(?:-v|--volume)$/.test(word.text) ? args[i + 1]?.text : /^--volume=(.*)/.exec(word.text)?.[1];
        const source = mount?.split(':')[0] ?? /(?:^|[=,])(?:source|src)=([^,]*)/.exec(word.text)?.[1];
        if (source) this.path(literal(source));
      });
      return;
    }
    let rest = args;
    let rule = Object.hasOwn(PATTERN_FIRST, name) ? PATTERN_FIRST[name] : null;
    if (name === 'git') {
      const sub = split(args, GIT_VALUE).operands[0];
      const at = args.indexOf(sub);
      if (sub?.text === 'grep') {
        for (const word of args.slice(0, at)) this.path(word);
        rest = args.slice(at + 1);
        rule = GREP;
      } else rest = args.filter((word, i) => !/^(?:-[a-z]*m|--message|--grep|--author|-S|-G)$/.test(args[i - 1]?.text ?? ''));
    }
    if (/^(?:python|pypy|node|nodejs|bun|deno|perl|ruby|php)[\d.]*$/.test(name)) {
      rest = args.filter((word, i) => !/^(?:-[A-Za-z0-9]*[ceEpr]|--eval|--print)$/.test(args[i - 1]?.text ?? ''));
    }
    let pattern = !rule;
    const copies = COPIES.has(name);
    const operands = copies ? split(rest).operands : [];
    const into = copies ? rest.findIndex((word) => /^(?:-t|--target-directory)$/.test(word.text)) + 1 : 0; // cp -t 目录 文件
    const edits = (rule === PATTERN_FIRST.sed || language(name) === 'perl') && rest.some((word) => /^(?:-[A-Za-z]*i|--in-place)/.test(word.text));
    for (let i = 0; i < rest.length; i++) {
      const word = rest[i];
      const { text } = word;
      if (rule && /^-./.test(text)) {
        const attached = attachedTo(text, rule);
        if (attached) pattern = true;
        else if (rule.pattern && takesNext(text, rule.pattern)) { pattern = true; i++; }
        else if (rule.file?.has(text)) pattern = true;
        else if (takesNext(text, rule.value)) i++;
        else if (/^--(?:regexp|expression)=/.test(text)) pattern = true;
        continue;
      }
      if (!pattern) { pattern = true; continue; }
      if (text === '/' && (SHOWS_ROOT.has(name) || /^-[dFtsi]$/.test(rest[i - 1]?.text ?? ''))) continue;
      this.path(word, name === 'tee' || edits || (copies && (into ? i === into : word === operands.at(-1) || text.startsWith('--target-directory='))) || /^(?:touch|truncate|chmod|mkdir)$/.test(name));
    }
  }

  /** 看一个词是不是工作区外的路径。writes：要往里写。 */
  path(word, writes = false) {
    const { text } = word;
    const values = [text];
    const assigned = /^\w*PATH=/.test(text) ? null : /^[-\w]+=(.+)$/s.exec(text); // PATH=/usr/local/bin:$PATH 很平常
    if (assigned) values.push(...assigned[1].split(':'));
    else if (/^-[A-Za-z][/~]/.test(text) && !/^-[IL]/.test(text)) values.push(text.slice(2));
    else if (/^\/[^\s:]*:\//.test(text)) values.push(...text.split(':'));
    for (const value of values) {
      if (/^(?:~(?:[/\w]|$)|\$HOME(?:\/|$))/.test(value)) {
        if (writes && SYSTEM_FILE.test(value)) this.deny(R.systemFile);
        this.outside.push(value);
        continue;
      }
      if (!value.startsWith('/') || value.startsWith('//')) continue;
      const path = posix.normalize(value).replace(/(.)\/+$/, '$1');
      if (HARMLESS.test(path) || this.inside(path)) continue;
      if (writes && DEVICE.test(path)) this.deny(R.device);
      // macOS 的 /etc、/var 是指向 /private 的链接
      if (writes && SYSTEM_FILE.test(path.replace(/^\/private(?=\/(?:etc|var)\/)/, ''))) this.deny(R.systemFile);
      if (!writes && PROGRAM.test(path)) continue;
      const root = path === '/' || /^\/[*?[]/.test(path);
      if (root || TOP.test(path) || (process.platform !== 'win32' && existsSync(`/${path.split('/')[1]}`))) this.outside.push(value);
    }
  }

  result() {
    const outside = [...new Set(this.outside)];
    if (this.pipedDelete && outside.length) this.deny(R.wipe);
    if (this.block) return { block: this.block };
    if (outside.length) this.ask(`参数里有工作区以外的路径：${outside.slice(0, 3).join('、')}`);
    return this.reasons.length ? { ask: this.reasons } : {};
  }
}

/** file 是解析后的完整程序路径。返回值同 classifyNativeCommand。 */
export function classifyPosixCommand(file, args, workspace) {
  const judge = new Judge(workspace);
  judge.run([literal(file), ...args.map(literal)], {}, file);
  // 工作区自己放在临时目录时，工作区里的程序（比如 .venv 里的 python）不算。
  if (!judge.inside(file) && /\/(?:temp|tmp|downloads)\//i.test(file)) judge.ask('运行临时目录或下载目录里的程序');
  return judge.result();
}
