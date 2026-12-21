"""Package proxy code loaded with the WSL runner, using only the Python standard library."""

from contextlib import contextmanager
import ipaddress
import re
import socket
import ssl
import threading

PACKAGE_SOCKET = "/run/workbench-packages.sock"
HOSTNAME = re.compile(r"(?=.{1,253}\Z)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?")
NON_PUBLIC = tuple(ipaddress.ip_network(value) for value in (
    "168.63.129.16/32", "192.0.0.0/24", "192.88.99.0/24", "2001::/23", "2002::/16",
))
GLOBAL_V6 = ipaddress.ip_network("2000::/3")
FAKE_IP = ipaddress.ip_network("198.18.0.0/15")

# Shared by the root-side proxy and the private loopback forwarder.
TUNNEL = """import select,socket,threading,time
def relay(left,right):
    peers={left:right,right:left}
    while peers:
        ready,_,_=select.select(list(peers),[],[],60)
        if not ready:
            return
        for source in ready:
            target=peers[source]
            data=source.recv(65536)
            if data:
                target.sendall(data)
            else:
                del peers[source]
                target.shutdown(socket.SHUT_WR)

def serve(listener,handle,stopped):
    slots=threading.BoundedSemaphore(16)
    def worker(conn):
        try:
            with conn:
                conn.settimeout(5)
                handle(conn)
        except OSError:
            pass
        finally:
            slots.release()
    listener.settimeout(.2)
    while not stopped.is_set():
        try:
            conn,_=listener.accept()
        except TimeoutError:
            continue
        except OSError:
            return
        if slots.acquire(blocking=False):
            threading.Thread(target=worker,args=(conn,),daemon=True).start()
        else:
            conn.close()
"""
exec(TUNNEL)

BRIDGE = TUNNEL + f"""
def bridge(client):
    with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as upstream:
        upstream.settimeout(5)
        upstream.connect({PACKAGE_SOCKET!r})
        relay(client,upstream)

def protect_bridge():
    import ctypes
    libc=ctypes.CDLL(None,use_errno=True)
    # Inherited by the forked bridge, so the command cannot ptrace it to recover AF_UNIX access.
    if libc.prctl(4,0,0,0,0)!=0: # PR_SET_DUMPABLE
        raise OSError(ctypes.get_errno(),"prctl")

def restrict_unix():
    import ctypes as c
    import errno
    class Compare(c.Structure):
        _fields_=[("arg",c.c_uint),("op",c.c_int),("a",c.c_uint64),("b",c.c_uint64)]
    seccomp=c.CDLL("libseccomp.so.2")
    seccomp.seccomp_init.argtypes=[c.c_uint32]
    seccomp.seccomp_init.restype=c.c_void_p
    seccomp.seccomp_syscall_resolve_name.argtypes=[c.c_char_p]
    seccomp.seccomp_rule_add_array.argtypes=[c.c_void_p,c.c_uint32,c.c_int,c.c_uint,c.POINTER(Compare)]
    seccomp.seccomp_load.argtypes=[c.c_void_p]
    seccomp.seccomp_release.argtypes=[c.c_void_p]
    context=seccomp.seccomp_init(0x7fff0000) # SCMP_ACT_ALLOW
    if not context:
        raise OSError(errno.ENOMEM, "seccomp_init")
    try:
        compare=Compare(0,4,socket.AF_UNIX,0) # SCMP_CMP_EQ on socket(domain, ...)
        call=seccomp.seccomp_syscall_resolve_name(b"socket")
        deny=0x00050000 | errno.EAFNOSUPPORT # SCMP_ACT_ERRNO
        result=seccomp.seccomp_rule_add_array(context,deny,call,1,c.byref(compare))
        if result==0:
            result=seccomp.seccomp_load(context)
        if result<0:
            raise OSError(-result, "seccomp")
    finally:
        seccomp.seccomp_release(context)
"""


def public_ip(address, local):
    ip = ipaddress.ip_address(address)
    return (ip.is_global and not (ip.is_multicast or ip.is_reserved or ip in local)
            and (ip.version == 4 or ip in GLOBAL_V6)
            and not any(ip in net for net in NON_PUBLIC))


def package_ip(address, local, fake_ip):
    ip = ipaddress.ip_address(address)
    if ip in FAKE_IP:
        return fake_ip and ip not in local
    return public_ip(address, local)


def resolve_package_host(host):
    try:
        return socket.getaddrinfo(host + ".", 443, type=socket.SOCK_STREAM, proto=socket.IPPROTO_TCP)
    except OSError:
        return []


def package_dns_problem(hosts, local):
    blocked = saw_fake_ip = False
    for host in hosts:
        addresses = [addr[0] for _, _, _, _, addr in resolve_package_host(host)]
        if not addresses:
            continue
        if all(package_ip(address, local, False) for address in addresses):
            return None
        blocked = True
        saw_fake_ip |= any(ipaddress.ip_address(address) in FAKE_IP for address in addresses)
    if saw_fake_ip:
        return ("WSL2 软件源未获得可用的公网 DNS 结果，检测到 198.18.0.0/15 且 exec.packageFakeIp 已关闭。"
                "如果 WSL 正使用 fake-IP TUN，可启用该设置后重新检测。")
    if blocked:
        return "WSL2 软件源未获得可用的公网 DNS 结果，请检查 WSL 的 DNS 设置后重新检测。"
    return None


def host_addresses():
    ip = shutil.which("ip", path="/usr/sbin:/usr/bin:/sbin:/bin")
    if not ip:
        raise RunnerError("WSL 发行版缺少 ip，无法核对软件源连接的本机地址")
    local = set()
    for entry in json.loads(system([ip, "-j", "address", "show"]).stdout):
        for address in entry.get("addr_info", []):
            local.add(ipaddress.ip_address(address["local"]))
    for family in ("-4", "-6"):
        for route in json.loads(system([ip, "-j", family, "route", "show", "default"]).stdout):
            if gateway := route.get("gateway"):
                local.add(ipaddress.ip_address(gateway))
    return local


def connect_request(client):
    request = bytearray()
    deadline = time.monotonic() + 5
    while len(request) < 8192 and time.monotonic() < deadline:
        chunk = client.recv(8192 - len(request))
        if not chunk:
            return None
        request.extend(chunk)
        if b"\r\n\r\n" in request:
            break
    if not request.endswith(b"\r\n\r\n") or request.count(b"\r\n\r\n") != 1:
        return None
    match = re.fullmatch(rb"CONNECT ([A-Za-z0-9.-]+):443 HTTP/1\.[01]", request.split(b"\r\n", 1)[0])
    return match[1].decode("ascii").lower() if match else None


def tls_hello(client, host):
    # Let OpenSSL parse bounded TLS records and extract SNI. No certificates or TLS keys are used here.
    accepted = False

    def name_matches(_socket, name, _context):
        nonlocal accepted
        accepted = name is not None and name.lower() == host
        return ssl.ALERT_DESCRIPTION_UNRECOGNIZED_NAME

    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.set_servername_callback(name_matches)
    incoming, outgoing = ssl.MemoryBIO(), ssl.MemoryBIO()
    parser = context.wrap_bio(incoming, outgoing, server_side=True)
    hello = bytearray()
    deadline = time.monotonic() + 5
    while len(hello) < 65536 and time.monotonic() < deadline:
        chunk = client.recv(min(16384, 65536 - len(hello)))
        if not chunk:
            break
        hello.extend(chunk)
        incoming.write(chunk)
        try:
            parser.do_handshake()
        except ssl.SSLWantReadError:
            continue
        except ssl.SSLError:
            return hello if accepted else None
        break
    return None


def package_connection(client, hosts, local, stopped, fake_ip):
    host = connect_request(client)
    if not host or not HOSTNAME.fullmatch(host) or host not in hosts:
        client.sendall(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
        return
    addresses = resolve_package_host(host)
    # Apply the fake-IP exception only to DNS answers for the allowlisted hostname above.
    # Reject the whole answer if any address is blocked, and connect without resolving again.
    if not addresses or any(not package_ip(addr[0], local, fake_ip) for _, _, _, _, addr in addresses):
        client.sendall(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
        return
    client.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
    hello = tls_hello(client, host)
    if not hello:
        return
    deadline = time.monotonic() + 8
    for family, kind, proto, _, addr in addresses:
        remaining = deadline - time.monotonic()
        if stopped.is_set() or remaining <= 0:
            return
        with socket.socket(family, kind, proto) as upstream:
            upstream.settimeout(min(remaining, 2))
            try:
                upstream.connect(addr)
            except OSError:
                continue
            upstream.settimeout(5)
            upstream.sendall(hello)
            relay(client, upstream)
            return


@contextmanager
def package_proxy(directory, hosts, local, fake_ip):
    stopped = threading.Event()
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
        path = directory / "packages.sock"
        listener.bind(str(path))
        path.chmod(0o666)
        listener.listen(16)
        worker = threading.Thread(target=serve, args=(
            listener, lambda client: package_connection(client, hosts, local, stopped, fake_ip), stopped,
        ), daemon=True)
        worker.start()
        try:
            yield path
        finally:
            stopped.set()
            worker.join(timeout=1)
            path.unlink()
