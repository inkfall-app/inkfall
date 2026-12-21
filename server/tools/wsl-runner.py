"""Root-side WSL runner. Loaded over stdin; commands only run as transient services."""

import base64
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import selectors
import shutil
import signal
import stat
import subprocess
import sys
import time
import unicodedata

BASE = Path("/run/workbench")
ENV_BASE = Path("/var/lib/workbench/envs")
ENV_USER = "workbench-pkg"
PATH = "/usr/local/bin:/usr/bin:/bin"
ENV = {"PATH": PATH, "HOME": "/work", "LANG": "C.UTF-8", "TMPDIR": "/tmp"}
ID = re.compile(r"[0-9a-f]{32}")
NAME = re.compile(r"[A-Za-z0-9._+-]{1,64}")
HASH = re.compile(r"[0-9a-f]{64}")
BLOCKED = set("sudo su doas pkexec systemd-run systemctl mount umount nsenter unshare chroot "
              "wsl.exe wslhost.exe wslpath runuser setpriv capsh newuidmap newgidmap machinectl "
              "systemd-nspawn busctl dbus-send loginctl".split())
MIB = 1024 * 1024
OUTPUT = 16 * 1024
MAX_DEPTH = 16
MAX_NEW_DIRECTORIES = 16
STOP_REQUESTED = False


class RunnerError(Exception):
    pass


class Cancelled(RunnerError):
    pass


class CleanupFailed(RunnerError):
    pass


def request_stop(*_):
    global STOP_REQUESTED
    STOP_REQUESTED = True


def emit(result):
    sys.stdout.write(json.dumps(result, ensure_ascii=True, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def check_cancel(directory=None):
    if STOP_REQUESTED or (directory and (directory / "cancel").exists()):
        raise Cancelled("隔离任务已取消")


def receive(size, deadline, directory=None):
    data = bytearray()
    with selectors.DefaultSelector() as poll:
        poll.register(0, selectors.EVENT_READ)
        while len(data) < size:
            check_cancel(directory)
            if time.monotonic() >= deadline:
                raise RunnerError("接收隔离副本超时")
            if not poll.select(0.1):
                continue
            chunk = os.read(0, min(size - len(data), MIB))
            if not chunk:
                raise RunnerError("隔离副本传输提前结束")
            data.extend(chunk)
    return data


def system(args, check=True, timeout=4):
    return subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          check=check, timeout=timeout, env=ENV)


def ctl(*args, check=True):
    return system(["/usr/bin/systemctl", *args], check=check)


def verify_host():
    if os.geteuid() != 0:
        raise RunnerError("无法以 root 进入 WSL 发行版")
    if "microsoft-standard-wsl2" not in os.uname().release.lower():
        raise RunnerError("当前发行版未运行在受支持的 WSL2 内核上")
    if Path("/proc/1/comm").read_text().strip() != "systemd":
        raise RunnerError("systemd 未作为发行版的 PID 1 运行")
    if not os.access("/usr/bin/systemd-run", os.X_OK):
        raise RunnerError("发行版缺少 systemd-run")


def base_lock():
    BASE.mkdir(mode=0o700, exist_ok=True)
    fd = os.open(BASE, os.O_DIRECTORY | os.O_NOFOLLOW)
    meta = os.fstat(fd)
    if meta.st_uid != 0 or stat.S_IMODE(meta.st_mode) != 0o700:
        os.close(fd)
        raise RunnerError("/run/workbench 必须归 root 所有且权限为 0700")
    return fd


def acquired(fd, directory=None, seconds=12):
    deadline = time.monotonic() + seconds
    while True:
        check_cancel(directory)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return
        except BlockingIOError:
            if time.monotonic() >= deadline:
                raise RunnerError("等待 WSL2 隔离任务回收超时")
            time.sleep(0.05)


def unit_name(job):
    return f"wb-run-{job}.service"


def show_unit(unit):
    names = ("LoadState", "ActiveState", "Result", "ExecMainCode", "ExecMainStatus", "ControlGroup")
    output = ctl("show", unit, *(f"--property={name}" for name in names), check=False)
    fields = dict(line.split("=", 1) for line in output.stdout.decode("utf-8", "replace").splitlines() if "=" in line)
    if "LoadState" not in fields:
        raise RunnerError("无法读取 systemd 隔离任务状态")
    return fields


def stop_unit(unit, kill=False):
    if kill:
        ctl("kill", "--signal=SIGKILL", unit, check=False)
    ctl("stop", unit, check=False)
    fields = show_unit(unit)
    group = fields.get("ControlGroup", "")
    expected = "/system.slice/" + unit
    if group and group != expected:
        raise RunnerError("隔离任务的 cgroup 路径异常")
    events = Path("/sys/fs/cgroup" + expected) / "cgroup.events"
    try:
        populated = "populated 0" not in events.read_text().splitlines()
    except FileNotFoundError:
        populated = False
    if populated:
        raise RunnerError("systemd 隔离任务仍有运行进程")
    if fields["LoadState"] == "not-found":
        return
    if fields.get("ActiveState") not in ("inactive", "failed"):
        raise RunnerError("systemd 隔离任务仍有运行进程")
    ctl("reset-failed", unit, check=False)
    for _ in range(20):
        if show_unit(unit)["LoadState"] == "not-found":
            return
        time.sleep(0.05)
    raise RunnerError("systemd 隔离任务未卸载")


def remove_job(directory):
    work = directory / "work"
    # A crash can leave an ordinary, unmounted staging directory.
    if os.path.ismount(work):
        system(["/usr/bin/umount", "-l", "--", str(work)])
    shutil.rmtree(directory)


def cleanup(job):
    fd = base_lock()
    try:
        directories = [BASE / job] if job else [p for p in BASE.iterdir() if ID.fullmatch(p.name)]
        for directory in directories:
            try:
                (directory / "cancel").touch(mode=0o600, exist_ok=True)
            except FileNotFoundError:
                pass
        acquired(fd)
        if job:
            stop_unit(unit_name(job), kill=True)
        else:
            units = ctl("list-units", "--all", "--plain", "--no-legend", "--no-pager", "wb-run-*.service")
            for line in units.stdout.decode("ascii", "replace").splitlines():
                name = line.split()[0] if line.strip() else ""
                if re.fullmatch(r"wb-run-[0-9a-f]{32}\.service", name):
                    stop_unit(name, kill=True)
            directories = [p for p in BASE.iterdir() if ID.fullmatch(p.name)]
        for directory in directories:
            if directory.exists():
                remove_job(directory)
    finally:
        os.close(fd)
    return {"cleaned": True}


def valid_path(value):
    if not isinstance(value, str) or len(value.encode("utf-8")) > 1024:
        return False
    parts = value.split("/")
    return len(parts) <= MAX_DEPTH and all(
        part and part not in (".", "..") and not part.endswith((" ", ".")) and
        all(char not in '\\<>:"|?*' and unicodedata.category(char) not in ("Cc", "Cf") for char in part)
        for part in parts
    )


def resolve_program(program):
    if not isinstance(program, str) or not NAME.fullmatch(program) or program.lower() in BLOCKED:
        return None
    found = shutil.which(program, path=PATH)
    if not found:
        return None
    path = Path(found).resolve()
    if program == "npm" and path.is_relative_to("/usr") and path.name == "npm-cli.js" and path.is_file():
        return found
    if (str(path.parent) not in PATH.split(":") or not NAME.fullmatch(path.name)
            or path.name.lower() in BLOCKED or not path.is_file()):
        return None
    return str(path)


def private_dir(path, create):
    if create:
        path.mkdir(mode=0o700, exist_ok=True)
    meta = path.lstat()
    if not stat.S_ISDIR(meta.st_mode) or meta.st_uid != 0 or stat.S_IMODE(meta.st_mode) != 0o700:
        raise RunnerError("WSL 依赖环境的宿主目录必须由 root 持有，权限为 0700")


def env_path(key, create=False):
    if not isinstance(key, str) or not HASH.fullmatch(key):
        raise RunnerError("WSL 依赖环境的工作区编号无效")
    path = ENV_BASE / key
    try:
        private_dir(ENV_BASE.parent, create)
        private_dir(ENV_BASE, create)
        if not stat.S_ISDIR(path.lstat().st_mode):
            raise RunnerError("WSL 依赖环境目录无效")
    except FileNotFoundError:
        pass
    return path


def env_owner(create=False):
    from pwd import getpwnam
    try:
        user = getpwnam(ENV_USER)
    except KeyError:
        if not create:
            raise RunnerError("请重新检测 WSL2，初始化依赖环境账户") from None
        system(["/usr/sbin/useradd", "--system", "--user-group", "--no-create-home",
                "--home-dir", "/nonexistent", "--shell", "/usr/sbin/nologin", ENV_USER])
        user = getpwnam(ENV_USER)
    if (not 0 < user.pw_uid < 1000 or not 0 < user.pw_gid < 1000 or user.pw_shell != "/usr/sbin/nologin"
            or user.pw_dir != "/nonexistent" or set(os.getgrouplist(ENV_USER, user.pw_gid)) != {user.pw_gid}):
        raise RunnerError("WSL 依赖环境账户的权限或登录配置不符合要求")
    return user.pw_uid, user.pw_gid


def env_size(path):
    if not path.exists():
        return 0
    return int(system(["/usr/bin/du", "-sx", "-B1", "--", str(path)], timeout=8).stdout.split()[0])


def env_limit(path, max_mb, size, *, record=False):
    flag = path.with_suffix(".over-limit")
    if size > max_mb * MIB:
        if record:
            flag.touch(mode=0o600, exist_ok=True)
        return True
    return flag.exists()


def env_max(value):
    if type(value) is not int or not 1 <= value <= 65536:
        raise RunnerError("WSL 依赖环境大小上限无效")
    return value


def env_status(header, clear):
    fd = base_lock()
    try:
        acquired(fd)
        path = env_path(header.get("workspaceKey"))
        maximum = env_max(header.get("envMaxMb"))
        if clear:
            system(["/usr/bin/rm", "-rf", "--one-file-system", "--", str(path)], timeout=12)
            path.with_suffix(".over-limit").unlink(missing_ok=True)
        size = env_size(path)
        return {"exists": path.exists(), "sizeBytes": size, "overLimit": env_limit(path, maximum, size)}
    finally:
        os.close(fd)


VENV_PROGRAMS = frozenset(("python", "python3", "pip", "pip3"))
ENV_BIN = ("/env/venv/bin", "/env/npm/bin")


def has_env_program(path, directory, name):
    # Never resolve installer-created symlinks in the root-side filesystem.
    fd = os.open(path, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for part in (directory, "bin"):
            next_fd = os.open(part, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = next_fd
        mode = os.stat(name, dir_fd=fd, follow_symlinks=False).st_mode
        return stat.S_ISLNK(mode) or (stat.S_ISREG(mode) and mode & 0o111)
    except (FileNotFoundError, NotADirectoryError):
        return False
    finally:
        os.close(fd)


def resolve_in_env(program, key, create_venv):
    if not isinstance(program, str) or not NAME.fullmatch(program) or program.lower() in BLOCKED:
        return None
    if key is not None:
        fd = base_lock()
        try:
            acquired(fd)
            path = env_path(key)
            if create_venv and program in VENV_PROGRAMS:
                return "/env/venv/bin/" + program
            if path.exists():
                for directory, mounted in zip(("venv", "npm"), ENV_BIN):
                    if has_env_program(path, directory, program):
                        return mounted + "/" + program
        finally:
            os.close(fd)
    return resolve_program(program)


def import_files(work, files, deadline, directory):
    if not isinstance(files, list) or len(files) > 2000:
        raise RunnerError("隔离副本文件清单超限")
    if receive(1, deadline, directory) != b"\1":
        raise RunnerError("隔离副本传输未确认")
    manifest = {}
    exported = set()
    total = 0
    for item in files:
        name, size, digest = item["path"], item["size"], item["hash"]
        if not valid_path(name) or name in manifest or type(size) is not int or size < 0 or not HASH.fullmatch(digest):
            raise RunnerError("隔离副本文件清单无效")
        total += size
        if total > 64 * MIB:
            raise RunnerError("隔离副本总大小超过 64 MiB")
        path = work / name
        path.parent.mkdir(parents=True, exist_ok=True)
        checksum = hashlib.sha256()
        decodable = size <= MIB
        original = bytearray()
        with path.open("xb", buffering=0) as file:
            while size:
                data = receive(min(size, MIB), deadline, directory)
                checksum.update(data)
                if decodable:
                    original.extend(data)
                file.write(data)
                size -= len(data)
        if checksum.hexdigest() != digest:
            raise RunnerError("隔离副本的文件摘要不匹配")
        manifest[name] = digest
        if decodable and utf8_text(original):
            exported.add(name)
    return manifest, exported


def check_command(command, work, manifest, directories, environment):
    program, args, cwd, ms = (command[key] for key in ("program", "args", "cwd", "timeoutMs"))
    if (type(ms) is not int or not 0 < ms <= 3_600_000 or not isinstance(args, list) or len(args) > 64 or
            any(not isinstance(arg, str) or any(c in arg for c in "\0\r\n\u0085\u2028\u2029") for arg in args) or
            sum(len(arg.encode("utf-8")) for arg in args) > 16 * 1024):
        raise RunnerError("隔离命令参数或时限无效")
    if cwd != "." and (not valid_path(cwd) or cwd not in directories):
        raise RunnerError("工作目录未导入隔离副本")
    if program.startswith("/work/"):
        rel = program.removeprefix("/work/")
        if not valid_path(rel) or rel not in manifest or Path(rel).name.lower() in BLOCKED:
            raise RunnerError("隔离副本中没有可执行的目标文件")
        (work / rel).chmod(0o777)
    elif any(program == prefix + "/" + Path(program).name for prefix in ENV_BIN):
        if not environment or not NAME.fullmatch(Path(program).name) or Path(program).name.lower() in BLOCKED:
            raise RunnerError("依赖环境中没有可执行的目标")
    elif not any(program == str(Path(bin_dir) / Path(program).name) for bin_dir in PATH.split(":")) or (
            resolve_program(Path(program).name) != program):
        raise RunnerError("审批后的程序路径已变化")
    return [program, *args], "/work" if cwd == "." else "/work/" + cwd, ms


def make_root(directory):
    root = directory / "root"
    root.mkdir(mode=0o755)
    for name in ("usr", "etc", "dev", "proc", "sys", "run", "tmp", "var", "var/tmp", "work"):
        (root / name).mkdir(mode=0o755)
    for name in ("bin", "sbin", "lib", "lib64"):
        if Path("/usr", name).exists():
            (root / name).symlink_to("usr/" + name)
    # Stable read-only target for the probe, with no host configuration content.
    (root / "etc" / "workbench-probe").touch(mode=0o666)
    return root


EXEC = """import base64,json,os,sys
argv,cwd,env,marker,settings=json.loads(base64.b64decode(sys.argv[1]))
try:
 os.chdir(cwd)
 if settings["proxy"]:
  listener=socket.socket(socket.AF_INET,socket.SOCK_STREAM)
  listener.bind(("127.0.0.1",0))
  listener.listen(16)
  url="http://127.0.0.1:"+str(listener.getsockname()[1])
  protect_bridge()
  if os.fork()==0:
   os.close(1)
   os.close(2)
   serve(listener,bridge,threading.Event())
   os._exit(0)
  listener.close()
  restrict_unix()
  env.update(dict.fromkeys(("HTTP_PROXY","HTTPS_PROXY","http_proxy","https_proxy"),url))
  if settings["createVenv"] and not os.path.exists("/env/venv/bin/python3"):
   import subprocess
   if subprocess.run(["/usr/bin/python3","-I","-m","venv","/env/venv"],env=env).returncode:
    os.write(2,"无法创建 /env/venv，请检查 python3-venv 或清空依赖环境。\\n".encode())
    sys.exit(202)
 os.execve(argv[0],argv,env)
except OSError as e:
 os.write(2,(marker+str(e.errno)+"\\n").encode("ascii"))
 sys.exit(203)
"""

PROBE = """import os,socket,sys
from pathlib import Path
def blocked(action):
 try:
  action()
  return False
 except OSError:
  return True
def writable(p):
 with open(p,"x"):
  pass
 os.unlink(p)
def can_write(p):
 os.close(os.open(p,os.O_WRONLY))
def connect(addr):
 with socket.socket(socket.AF_INET) as s:
  s.settimeout(.5)
  s.connect(addr)
def check(name, test):
 try:
  if test():
   return
 except OSError:
  pass
 print(name)
 sys.exit(1)
check("DynamicUser",lambda:os.getuid()!=0)
check("/work",lambda:writable("/work/.probe") is None)
check("/tmp",lambda:writable("/tmp/.probe") is None)
check("/etc",lambda:blocked(lambda:can_write("/etc/workbench-probe")))
for p in ["/mnt","/run/WSL","/init","/usr/lib/wsl","/home"]:
 check(p,lambda:blocked(lambda:os.listdir(p)) if p!="/init" else not os.path.exists(p))
check("/work tmpfs",lambda:os.statvfs("/work").f_frsize*os.statvfs("/work").f_blocks<=256*1024*1024)
check("PrivateNetwork",lambda:os.readlink("/proc/self/ns/net")!=sys.argv[1])
check("AF_INET outbound",lambda:blocked(lambda:connect(("1.1.1.1",443))))
check("AF_VSOCK",lambda:blocked(lambda:socket.socket(socket.AF_VSOCK).close()))
check("AF_UNIX",lambda:blocked(lambda:socket.socket(socket.AF_UNIX).close()))
group=Path("/sys/fs/cgroup"+Path("/proc/self/cgroup").read_text().split(":",2)[2].strip())
for name,value in [("pids.max","32"),("memory.max",sys.argv[2]),("memory.swap.max","0")]:
 check(name,lambda:(group/name).read_text().strip()==value)
check("cpu.max",lambda:len(set((group/"cpu.max").read_text().split()))==1)
check("literal argv",lambda:sys.argv[3:]==["%h","$HOME",";","a b",'"',"'","*","a\\\\b","中文",""])
print("ok")
"""

PROBE_ARGS = ["%h", "$HOME", ";", "a b", '"', "'", "*", "a\\b", "中文", ""]


def run_service(job, directory, argv, cwd, ms, memory_mb, *, environment=None, proxy=None,
                create_venv=False, package_index="official", npm_registry="official"):
    unit = unit_name(job)
    marker = "wb-exec:" + os.urandom(16).hex() + ":"
    env = dict(ENV)
    if environment:
        env.update({
            "PATH": ":".join((*ENV_BIN, PATH)), "PIP_CACHE_DIR": "/env/cache/pip",
            "npm_config_cache": "/env/cache/npm", "npm_config_prefix": "/env/npm",
            "NODE_PATH": "/env/npm/lib/node_modules",
        })
    if proxy:
        env["PIP_INDEX_URL"] = ("https://pypi.org/simple" if package_index == "official"
                                else "https://pypi.tuna.tsinghua.edu.cn/simple")
        env["npm_config_registry"] = ("https://registry.npmjs.org/" if npm_registry == "official"
                                      else "https://registry.npmmirror.com/")
    encoded = base64.b64encode(json.dumps([argv, cwd, env, marker, {
        "proxy": proxy is not None, "createVenv": create_venv,
    }]).encode("ascii")).decode("ascii")
    # A clean-signal service can be unloaded before systemctl show observes ExecMainCode.
    clean_signal = marker + "signal:"
    stop_code = (
        "import os,signal\n"
        "if os.getenv('SERVICE_RESULT')=='success' and os.getenv('EXIT_CODE')=='killed':\n"
        " s=getattr(signal,'SIG'+os.environ['EXIT_STATUS'],0)\n"
        f" if s: os.write(2,({clean_signal!r}+str(int(s))+'\\n').encode('ascii'))"
    )
    properties = [
        "DynamicUser=yes", "PrivateNetwork=yes", "IPAddressDeny=any",
        "RestrictAddressFamilies=AF_INET AF_INET6" + (" AF_UNIX" if proxy else ""),
        "ProtectSystem=strict", "ProtectHome=yes",
        "PrivateDevices=yes", "PrivateIPC=yes", "NoNewPrivileges=yes", "ProtectProc=invisible",
        "ProtectKernelTunables=yes", "ProtectKernelModules=yes", "ProtectKernelLogs=yes",
        "ProtectControlGroups=yes", "ProtectClock=yes", "ProtectHostname=yes", "RestrictNamespaces=yes",
        "RestrictSUIDSGID=yes", "LockPersonality=yes", "CapabilityBoundingSet=", "SystemCallArchitectures=native",
        "SystemCallFilter=~io_uring_setup io_uring_enter io_uring_register",
        "UnsetEnvironment=LD_PRELOAD LD_LIBRARY_PATH PYTHONPATH PYTHONHOME WSL_INTEROP WSLENV",
        "InaccessiblePaths=-+/mnt -+/run/WSL -+/init -+/usr/lib/wsl",
        f"MemoryMax={memory_mb}M", "MemorySwapMax=0", "OOMPolicy=kill", f"TasksMax={256 if proxy else 32}", "CPUQuota=100%",
        "LimitNOFILE=1024", "LimitCORE=0", "UMask=0000", "KillMode=control-group",
        "TimeoutStartSec=4s", "TimeoutStopSec=1s", f"RuntimeMaxSec={ms}ms",
        f"ExecStopPost=-/usr/bin/python3 -I -c {json.dumps(stop_code)}",
        f"RootDirectory={directory / 'root'}", "MountAPIVFS=yes",
        "BindReadOnlyPaths=/usr:/usr:norbind",
        f"BindPaths={directory / 'work'}:/work:norbind", "WorkingDirectory=/work",
        ("TemporaryFileSystem=/tmp:rw,nosuid,nodev,size=1G,nr_inodes=65536,mode=1777 " if proxy else
         "TemporaryFileSystem=/tmp:rw,nosuid,nodev,size=32M,nr_inodes=1024,mode=1777 ") +
        "/var/tmp:rw,nosuid,nodev,size=16M,nr_inodes=512,mode=1777",
    ]
    if environment:
        properties.extend((f"User={ENV_USER}", f"Group={ENV_USER}",
                           f"{'BindPaths' if proxy else 'BindReadOnlyPaths'}={environment}:/env:norbind"))
    if proxy:
        properties.extend(("IPAddressAllow=127.0.0.1/32", f"BindReadOnlyPaths={proxy}:{PACKAGE_SOCKET}",
                           "BindReadOnlyPaths=/etc/ssl/certs:/etc/ssl/certs:norbind"))
    command = ["/usr/bin/systemd-run", f"--unit={unit}", "--slice=system.slice", "--service-type=exec",
               "--wait", "--pipe", "--quiet", "--expand-environment=no"]
    for prop in properties:
        command.extend(("-p", prop))
    command.extend(("--", "/usr/bin/python3", "-I", "-c", (BRIDGE if proxy else "") + EXEC, encoded))
    check_cancel(directory)
    start = time.monotonic()
    deadline = start + ms / 1000
    streams = {"stdout": bytearray(), "stderr": bytearray()}
    truncated = {"stdout": False, "stderr": False}
    stderr_tail, stderr_size = b"", 0
    state = None
    fields = {}
    with subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, env=ENV) as proc, selectors.DefaultSelector() as reader:
        try:
            for name in streams:
                reader.register(getattr(proc, name), selectors.EVENT_READ, name)
            while reader.get_map() or proc.poll() is None:
                if state is None:
                    if STOP_REQUESTED or (directory / "cancel").exists():
                        state = "cancelled"
                    elif time.monotonic() >= deadline:
                        state = "timeout"
                    if state is not None:
                        hard_deadline = time.monotonic() + 5
                if state is not None and proc.poll() is None:
                    # Keep requesting stop while systemd-run may be registering the unit.
                    ctl("kill", "--signal=SIGKILL", unit, check=False)
                    ctl("stop", unit, check=False)
                    if time.monotonic() >= hard_deadline:
                        proc.kill()
                if state is not None and time.monotonic() >= hard_deadline + 2:
                    break
                if not reader.get_map():
                    time.sleep(0.03)
                    continue
                for key, _ in reader.select(0.05):
                    data = os.read(key.fd, 64 * 1024)
                    if not data:
                        reader.unregister(key.fileobj)
                        continue
                    name = key.data
                    limit = OUTPUT - len(streams[name])
                    streams[name].extend(data[:limit])
                    truncated[name] |= len(data) > limit
                    if name == "stderr":
                        stderr_tail = (stderr_tail + data)[-512:]
                        stderr_size += len(data)
            fields = show_unit(unit)
            finished = time.monotonic()
        finally:
            if proc.poll() is None:
                proc.kill()
            proc.wait(timeout=2)
            try:
                stop_unit(unit, kill=True)
            except (RunnerError, OSError, subprocess.SubprocessError) as exc:
                raise CleanupFailed("无法确认 systemd 隔离任务已回收") from exc
    elapsed = min(ms, max(0, round((finished - start) * 1000)))
    result = fields.get("Result")
    code = int(fields.get("ExecMainCode") or 0)
    status = int(fields.get("ExecMainStatus") or 0)
    exit_code, killed_by = None, None
    backend_error = False
    observed = re.search(re.escape(clean_signal.encode("ascii")) + rb"(\d{1,2})\n", stderr_tail)
    if observed:
        offset = stderr_size - len(stderr_tail) + observed.start()
        del streams["stderr"][offset:offset + len(observed[0])]
        truncated["stderr"] = stderr_size - len(observed[0]) > OUTPUT
    if state is None:
        if result == "oom-kill":
            state = "oom"
        elif result == "timeout":
            state = "timeout"
        elif code in (2, 3):
            state, killed_by = "signalled", status
        elif observed:
            state, killed_by = "signalled", int(observed[1])
        elif code == 1 and status == 203 and streams["stderr"].startswith(marker.encode("ascii")):
            state = "startup_failed"
            streams["stderr"] = b"Could not execute the approved program (errno " + bytes(
                streams["stderr"][len(marker):]).strip() + b").\n"
        elif code == 1 and result in ("success", "exit-code") and proc.returncode == status:
            state, exit_code = "exited", status
        elif proc.returncode == 0 and fields.get("LoadState") == "not-found":
            state, exit_code = "exited", 0
        else:
            state = "startup_failed"
            backend_error = True
    return {"status": state, "exitCode": exit_code, "signal": killed_by, "elapsedMs": elapsed,
            "backendError": backend_error,
            **{key: base64.b64encode(value).decode("ascii") for key, value in streams.items()},
            **{key + "Truncated": value for key, value in truncated.items()}}


def utf8_text(data):
    if b"\0" in data:
        return False
    try:
        data.decode("utf-8")
        return True
    except UnicodeDecodeError:
        return False


def export_changes(work, manifest, originals, directories, directory):
    changes, skipped, new_directories = [], [], []
    remaining = 4 * MIB
    seen = set()
    device = work.stat().st_dev

    def skip(name, reason):
        skipped.append({"path": name.encode("utf-8", "backslashreplace").decode("utf-8"), "reason": reason})

    def walk(parent, depth):
        nonlocal remaining
        with os.scandir(parent) as entries:
            for entry in sorted(entries, key=lambda item: item.name):
                check_cancel(directory)
                path = Path(entry.path)
                name = path.relative_to(work).as_posix()
                seen.add(name)
                meta = entry.stat(follow_symlinks=False)
                if stat.S_ISLNK(meta.st_mode) or meta.st_dev != device:
                    skip(name, "link")
                elif stat.S_ISDIR(meta.st_mode):
                    if name in manifest:
                        skip(name, "non_regular")
                    if depth < MAX_DEPTH and valid_path(name):
                        # 额外保留一项，让宿主识别超过目录限额的导回。
                        if name not in directories and len(new_directories) <= MAX_NEW_DIRECTORIES:
                            new_directories.append(name)
                        walk(path, depth + 1)
                    else:
                        skip(name, "path")
                elif not stat.S_ISREG(meta.st_mode):
                    skip(name, "non_regular")
                elif meta.st_nlink != 1:
                    skip(name, "link")
                elif not valid_path(name):
                    skip(name, "path")
                elif meta.st_size > MIB:
                    if name not in manifest or hash_file(path, directory) != manifest[name]:
                        skip(name, "large")
                else:
                    data = path.read_bytes()
                    if hashlib.sha256(data).hexdigest() == manifest.get(name):
                        continue
                    if not utf8_text(data) or (name in manifest and name not in originals):
                        skip(name, "binary")
                    elif len(changes) >= 64 or len(data) > remaining:
                        skip(name, "limit")
                    else:
                        remaining -= len(data)
                        changes.append({"path": name, "data": base64.b64encode(data).decode("ascii")})

    walk(work, 1)
    for name in manifest.keys() - seen:
        skip(name, "deleted")
    return {"changes": changes, "skipped": skipped, "directories": new_directories}


def hash_file(path, directory):
    checksum = hashlib.sha256()
    with path.open("rb") as file:
        while data := file.read(MIB):
            check_cancel(directory)
            checksum.update(data)
    return checksum.hexdigest()


PACKAGE_PROBE = """import json,os,socket,subprocess,sys
from pathlib import Path
assert os.getuid()==int(sys.argv[1]) and os.getuid()!=0
assert os.readlink("/proc/self/ns/net")!=sys.argv[2]
assert not os.path.exists("/mnt/c")
assert Path("/etc/ssl/certs/ca-certificates.crt").is_file()
try:
 socket.socket(socket.AF_UNIX).close()
except OSError:
 pass
else:
 raise AssertionError("AF_UNIX")
with socket.socket(socket.AF_INET) as conn:
 conn.settimeout(2)
 conn.connect(("127.0.0.1",int(os.environ["HTTPS_PROXY"].rsplit(":",1)[1])))
 conn.sendall(b"CONNECT 127.0.0.1:443 HTTP/1.1\\r\\n\\r\\n")
 with conn.makefile("rb") as response:
  assert response.readline(128).startswith(b"HTTP/1.1 403")
def works(*argv,seconds=4):
 try:
  return subprocess.run(argv,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=seconds).returncode==0
 except (OSError,subprocess.TimeoutExpired):
  return False
venv=works("/usr/bin/python3","-I","-m","venv","/env/venv",seconds=8)
python="/env/venv/bin/python3" if venv else "/usr/bin/python3"
pip=works(python,"-I","-m","pip","--version")
npm=bool(sys.argv[3]) and works(sys.argv[3],"--version")
print(json.dumps({"venv":venv,"pip":pip,"npm":npm}))
"""


def probe_packages(job, directory, memory_mb, hosts, fake_ip):
    try:
        private_dir(ENV_BASE.parent, create=True)
        private_dir(ENV_BASE, create=True)
        uid, gid = env_owner(create=True)
        environment = directory / "probe-env"
        environment.mkdir(mode=0o700)
        os.chown(environment, uid, gid)
        local = host_addresses()
        with package_proxy(directory, (), local, fake_ip) as proxy:
            result = run_service(job, directory, [
                "/usr/bin/python3", "-I", "-c", PACKAGE_PROBE, str(uid), os.readlink("/proc/self/ns/net"),
                resolve_program("npm") or "",
            ], "/work", 20_000, memory_mb, environment=environment, proxy=proxy)
        if result["status"] == "cancelled":
            raise Cancelled("隔离任务已取消")
        if result["status"] == "exited" and result["exitCode"] == 0:
            status = {"packageTools": json.loads(base64.b64decode(result["stdout"]))}
            if hosts and not fake_ip:
                problems = []
                # DNS is advisory. Bound the wait so an unavailable resolver does not delay offline use.
                resolver = threading.Thread(target=lambda: problems.append(package_dns_problem(hosts, local)),
                                            daemon=True)
                resolver.start()
                resolver.join(timeout=5)
                if problems and problems[0]:
                    status["packageProblem"] = problems[0]
            return status
        detail = base64.b64decode(result["stderr"]).decode("utf-8", "replace").strip()[:180]
        raise RunnerError(detail or f"隔离服务状态 {result['status']}")
    except (Cancelled, CleanupFailed):
        raise
    except RunnerError as exc:
        return {"packageProblem": f"WSL2 软件源自检失败，仍可离线运行：{exc}"}
    except (OSError, subprocess.SubprocessError, ValueError, KeyError):
        pass
    return {"packageProblem": "WSL2 软件源代理或依赖环境自检失败，命令仍可离线运行"}


def package_sources(settings):
    hosts = settings.get("packageHosts")
    fake_ip = settings.get("packageFakeIp")
    if (not isinstance(hosts, list) or len(hosts) > 32 or
            any(not isinstance(host, str) or not HOSTNAME.fullmatch(host) for host in hosts) or
            type(fake_ip) is not bool):
        raise RunnerError("WSL 软件源设置无效")
    return hosts, fake_ip


def command_packages(command):
    packages = command.get("packages", False)
    if type(packages) is not bool:
        raise RunnerError("packages 必须是布尔值")
    if not packages:
        return None
    hosts, fake_ip = package_sources(command)
    index = command.get("packageIndex")
    registry = command.get("npmRegistry")
    venv = command.get("createVenv")
    if not hosts or index not in ("official", "tuna") or registry not in ("official", "npmmirror") or type(venv) is not bool:
        raise RunnerError("WSL 软件源设置无效")
    return hosts, fake_ip, index, registry, venv, env_max(command.get("envMaxMb"))


def run_task_command(header, job, directory, work, manifest, originals, directories, memory_mb):
    command = header["command"]
    packages = command_packages(command)
    key = command.get("workspaceKey")
    path = env_path(key, create=bool(packages)) if key is not None or packages else None
    environment = path if path and path.exists() else None
    argv, cwd, ms = check_command(command, work, manifest, directories, environment or packages)
    if packages:
        hosts, fake_ip, index, registry, venv, maximum = packages
        if env_limit(path, maximum, env_size(path), record=True):
            return {"envBlocked": True}
        uid, gid = env_owner()
        if environment is None:
            path.mkdir(mode=0o700)
            os.chown(path, uid, gid)
        with package_proxy(directory, hosts, host_addresses(), fake_ip) as proxy:
            result = run_service(job, directory, argv, cwd, ms, memory_mb, environment=path,
                                 proxy=proxy, create_venv=venv, package_index=index, npm_registry=registry)
        size = env_size(path)
        if env_limit(path, maximum, size, record=True):
            result["envExceededBytes"] = size
    else:
        if environment:
            env_owner()
        result = run_service(job, directory, argv, cwd, ms, memory_mb, environment=environment)
    if result["status"] not in ("cancelled", "startup_failed"):
        result.update(export_changes(work, manifest, originals, set(directories), directory))
    return result


def task(header, job, probe):
    memory_mb = (header if probe else header["command"])["memoryMb"]
    if type(memory_mb) is not int or not 256 <= memory_mb <= 65536:
        raise RunnerError("隔离命令内存上限必须为 256 到 65536 MB 之间的整数")
    directory = BASE / job
    work = directory / "work"
    fd = base_lock()
    try:
        acquired(fd)
        directory.mkdir(mode=0o700)
        reclaim = True
        try:
            work.mkdir()
            system(["/usr/bin/mount", "-t", "tmpfs", "-o", "size=256m,nr_inodes=8192,mode=0777,nosuid,nodev",
                    "tmpfs", str(work)])
            make_root(directory)
            deadline = time.monotonic() + 20
            # Nothing starts until the host acknowledges readiness and supplies the full copy.
            print("READY", flush=True)
            manifest, originals = import_files(work, header["files"], deadline, directory)
            directories = header.get("directories", [])
            if not isinstance(directories, list) or len(directories) > 4000:
                raise RunnerError("隔离副本目录清单超限")
            for name in directories:
                if not valid_path(name):
                    raise RunnerError("隔离副本目录清单无效")
                (work / name).mkdir(parents=True, exist_ok=True)
            if probe:
                argv = ["/usr/bin/python3", "-I", "-c", PROBE, os.readlink("/proc/self/ns/net"),
                        str(memory_mb * MIB), *PROBE_ARGS]
                result = run_service(job, directory, argv, "/work", 10_000, memory_mb)
                result["checks"] = base64.b64decode(result["stdout"]).decode("utf-8", "replace").strip()[:200]
                if result["checks"] == "ok" and result["status"] == "exited" and result["exitCode"] == 0:
                    result.update(probe_packages(job, directory, memory_mb, *package_sources(header)))
            else:
                result = run_task_command(header, job, directory, work, manifest, originals, directories, memory_mb)
            return result
        except Cancelled:
            return {"status": "cancelled"}
        except CleanupFailed:
            reclaim = False
            raise
        finally:
            if reclaim:
                remove_job(directory)
    finally:
        os.close(fd)


def main():
    verify_host()
    deadline = time.monotonic() + 10
    size = int.from_bytes(receive(4, deadline), "big")
    if not 0 < size <= 8 * MIB:
        raise RunnerError("WSL2 执行器请求超限")
    header = json.loads(receive(size, deadline))
    action, job = header.get("action"), header.get("id")
    if job is not None and not (isinstance(job, str) and ID.fullmatch(job)):
        raise RunnerError("隔离任务编号无效")
    if action == "cleanup":
        return cleanup(job)
    if action == "resolve":
        return {"program": resolve_in_env(header.get("program"), header.get("workspaceKey"), header.get("createVenv"))}
    if action in ("env", "clear-env"):
        return env_status(header, action == "clear-env")
    if job and action in ("run", "probe"):
        return task(header, job, action == "probe")
    raise RunnerError("WSL2 执行器请求无效")


os.umask(0)
signal.signal(signal.SIGTERM, request_stop)
signal.signal(signal.SIGHUP, request_stop)
try:
    emit(main())
except RunnerError as exc:
    emit({"error": str(exc)})
except subprocess.TimeoutExpired:
    emit({"error": "WSL2 隔离后端控制命令超时"})
except subprocess.CalledProcessError as exc:
    emit({"error": "WSL2 隔离后端操作失败：" + Path(exc.cmd[0]).name})
except (OSError, ValueError, KeyError, TypeError):
    emit({"error": "WSL2 隔离副本或执行器协议操作失败"})
