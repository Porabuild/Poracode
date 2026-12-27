"""Short-lived loopback certificates. Never modifies a system trust store."""
import contextlib
import os
import http.server
import threading
from urllib.parse import urlsplit
from pathlib import Path
import shutil
import subprocess as sp
import tempfile


def issue(folder, crl_url=None):
    folder.mkdir(exist_ok=True, mode=0o700)
    openssl = os.environ.get("OPENSSL") or shutil.which("openssl")
    if not openssl:
        raise RuntimeError("supply OPENSSL or point MCP_FIXTURE_PKI at an ephemeral tls_fixture.py output")

    def run(*args):
        process = sp.run([openssl, *args], cwd=folder, capture_output=True, timeout=30)
        if process.returncode:
            raise RuntimeError(process.stderr[-300:].decode(errors="replace"))

    if not crl_url:
        raise ValueError("specify a loopback revocation list URL")
    endpoint = urlsplit(crl_url)
    if endpoint.scheme != "http" or endpoint.hostname != "127.0.0.1" or not endpoint.port:
        raise ValueError("CRL server must be local")
    (folder / "crl.port").write_text(str(endpoint.port))
    distribution = "crlDistributionPoints=URI:" + crl_url
    run("req", "-newkey", "rsa:2048", "-nodes", "-x509", "-days", "2",
        "-subj", "/CN=Ephemeral MCP Test Root", "-addext", "basicConstraints=critical,CA:TRUE",
        "-addext", "keyUsage=critical,keyCertSign,cRLSign", "-addext", distribution, "-keyout", "ca.key", "-out", "ca.pem")
    for name, san in (("local", "IP:127.0.0.1"), ("mismatch", "DNS:wrong.invalid"),
                      ("revoked", "IP:127.0.0.1")):
        (folder / "extensions").write_text(
            "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\n"
            "extendedKeyUsage=serverAuth\nsubjectAltName=" + san + "\n" + distribution + "\n")
        run("req", "-new", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=Test Endpoint",
            "-keyout", name + ".key", "-out", name + ".csr")
        run("x509", "-req", "-in", name + ".csr", "-CA", "ca.pem", "-CAkey", "ca.key",
            "-days", "1", "-CAcreateserial", "-extfile", "extensions", "-out", name + ".pem")
    # Schannel checks revocation for private roots too. Supply an actual
    # signed CRL without adding trust or disabling any verification flags.
    (folder / "index").write_text("")
    (folder / "issuer.cnf").write_text(
        "[ca]\ndefault_ca=issuer\n[issuer]\ndatabase=index\ncertificate=ca.pem\n"
        "private_key=ca.key\ndefault_md=sha256\ndefault_crl_days=1\n")
    run("ca", "-batch", "-config", "issuer.cnf", "-revoke", "revoked.pem")
    run("ca", "-batch", "-config", "issuer.cnf", "-gencrl", "-out", "revocation.pem")
    run("crl", "-in", "revocation.pem", "-outform", "DER", "-out", "revocation.crl")
    for name in ("extensions", "ca.key", "ca.srl", "local.csr", "mismatch.csr",
                 "revoked.csr", "index", "index.attr", "index.old", "issuer.cnf", "revocation.pem"):
        (folder / name).unlink(missing_ok=True)


@contextlib.contextmanager
def certificates():
    with contextlib.ExitStack() as stack:
        supplied = os.environ.get("MCP_FIXTURE_PKI")
        pki = Path(supplied or stack.enter_context(tempfile.TemporaryDirectory(prefix="bh-test-pki-"))).resolve()

        class DistributionPoint(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                data = (pki / "revocation.crl").read_bytes()
                self.send_response(200)
                self.send_header("Content-Type", "application/pkix-crl")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        port = int((pki / "crl.port").read_text()) if supplied else 0
        httpd = stack.enter_context(http.server.HTTPServer(("127.0.0.1", port), DistributionPoint))
        if not supplied:
            issue(pki, f"http://127.0.0.1:{httpd.server_port}/revocation.crl")
        thread = threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.02})
        thread.start()
        try:
            yield pki
        finally:
            httpd.shutdown()
            thread.join(timeout=3)
            if thread.is_alive():
                raise RuntimeError("CRL fixture did not shut down")


if __name__ == "__main__":
    import sys
    directory = Path(sys.argv[1]).resolve()
    directory.mkdir(mode=0o700)
    issue(directory, sys.argv[2] if len(sys.argv) > 2 else "http://127.0.0.1:46218/revocation.crl")
