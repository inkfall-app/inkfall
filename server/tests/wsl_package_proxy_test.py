import importlib.util
import ipaddress
from pathlib import Path
import socket
import threading
import unittest
from unittest.mock import ANY, Mock, patch

PROXY = Path(__file__).resolve().parents[1] / "tools" / "wsl-package-proxy.py"
spec = importlib.util.spec_from_file_location("wsl_package_proxy", PROXY)
proxy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proxy)
FAKE_ADDRESS = "198.18.0.86"


def dns_answers(*addresses):
    return [(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", (address, 443)) for address in addresses]


class PackageProxyTest(unittest.TestCase):
    def connect(self, host, *, fake_ip, answers, local=(), hosts=("pypi.org",)):
        client = Mock()
        client.recv.return_value = f"CONNECT {host}:443 HTTP/1.1\r\n\r\n".encode("ascii")
        with (patch.object(proxy.socket, "getaddrinfo", return_value=answers) as resolve,
              patch.object(proxy, "tls_hello", return_value=None) as tls):
            proxy.package_connection(client, hosts, set(local), threading.Event(), fake_ip)
        client.sendall.assert_called_once()
        status = client.sendall.call_args.args[0].split()[1]
        return status, resolve, tls

    def test_allowlisted_fake_ip_requires_enabled_setting(self):
        for fake_ip, expected in ((True, b"200"), (False, b"502")):
            with self.subTest(fake_ip=fake_ip):
                status, resolve, tls = self.connect("pypi.org", fake_ip=fake_ip, answers=dns_answers(FAKE_ADDRESS))
                self.assertEqual(status, expected)
                resolve.assert_called_once_with("pypi.org.", 443, type=socket.SOCK_STREAM, proto=socket.IPPROTO_TCP)
                if fake_ip:
                    tls.assert_called_once_with(ANY, "pypi.org")
                else:
                    tls.assert_not_called()

    def test_unlisted_name_and_literal_are_rejected_before_dns(self):
        for host in ("example.com", FAKE_ADDRESS):
            with self.subTest(host=host):
                status, resolve, tls = self.connect(host, fake_ip=True, answers=dns_answers(FAKE_ADDRESS),
                                                    hosts=("pypi.org", FAKE_ADDRESS))
                self.assertEqual(status, b"403")
                resolve.assert_not_called()
                tls.assert_not_called()

    def test_fake_ip_does_not_override_local_or_mixed_answers(self):
        cases = (
            (dns_answers(FAKE_ADDRESS), (ipaddress.ip_address(FAKE_ADDRESS),)),
            (dns_answers(FAKE_ADDRESS, "169.254.169.254"), ()),
        )
        for answers, local in cases:
            with self.subTest(answers=answers, local=local):
                status, _, tls = self.connect("pypi.org", fake_ip=True, answers=answers, local=local)
                self.assertEqual(status, b"502")
                tls.assert_not_called()

    def test_dns_diagnostic_distinguishes_fake_ip_and_other_private_addresses(self):
        with patch.object(proxy, "resolve_package_host", return_value=dns_answers(FAKE_ADDRESS)):
            self.assertIn("exec.packageFakeIp", proxy.package_dns_problem(["pypi.org"], set()))
        with patch.object(proxy, "resolve_package_host", return_value=dns_answers("127.0.0.1")):
            self.assertIn("公网 DNS", proxy.package_dns_problem(["pypi.org"], set()))
        with patch.object(proxy, "resolve_package_host", side_effect=[dns_answers(FAKE_ADDRESS), dns_answers("1.1.1.1")]):
            self.assertIsNone(proxy.package_dns_problem(["pypi.org", "files.pythonhosted.org"], set()))


if __name__ == "__main__":
    unittest.main()
