"""Run from a separate checkout: python run.py --st ../SillyTavern"""

import argparse
import contextlib
import http.client
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import time
import webbrowser
from pathlib import Path

from localrp.profiles import HOST, MODES, ROOT, make_home, provision
from localrp.service import Backend, serve


@contextlib.contextmanager
def single_instance(base):
    # Avoid two independent mode gates for the same profile, even on different ports.
    with (base / "instance.lock").open("a+b") as f:
        if sys.platform == "win32":
            import msvcrt

            f.seek(0)
            msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl

            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


@contextlib.contextmanager
def server(st, backend, mode, port):
    env = {
        **os.environ,
        "LOCALRP_TOKEN": backend.token,
        "LOCALRP_MODE": mode,
        "LOCALRP_STATE": str(backend.path),
        "LOCALRP_PORT": str(backend.port),
    }
    args = [
        "node",
        "--import",
        (ROOT / "localrp/bootstrap.mjs").as_uri(),
        "server.js",
        "--port",
        str(port),
        "--dataRoot",
        str(backend.base / "data" / mode),
        "--configPath",
        str(backend.base / (mode + ".yaml")),
        "--autorun",
        "false",
    ]
    proc = subprocess.Popen(args, cwd=st, env=env, stdin=subprocess.DEVNULL)
    try:
        end = time.monotonic() + 150
        while time.monotonic() < end:
            if proc.poll() is not None:
                raise RuntimeError(f"{mode} 酒馆启动失败，请检查上方日志。")
            conn = http.client.HTTPConnection(HOST, port, timeout=2)
            try:
                conn.request("GET", "/localrp/live")
                reply = conn.getresponse()
                if reply.status != 200:
                    raise RuntimeError("启动未检测到模式隔离服务。")
                data = json.loads(reply.read())
                if data.get("epoch") != backend.epoch or data.get("mode") != mode:
                    raise RuntimeError("实例状态不一致。")
                break
            except (OSError, http.client.HTTPException):
                time.sleep(0.25)
            finally:
                conn.close()
        else:
            raise TimeoutError("酒馆启动超时。")
        yield proc
    finally:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=8)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--st", type=Path, default=ROOT.parent / "SillyTavern", help="Clean SillyTavern directory"
    )
    parser.add_argument(
        "--home",
        type=Path,
        default=Path.home() / ".sillytavern-localrp",
        help="Separate private storage",
    )
    parser.add_argument(
        "--port", type=int, default=18900, help="First of three consecutive loopback ports"
    )
    parser.add_argument("--init", action="store_true", help="Create settings and exit")
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()
    base = args.home.expanduser().resolve()
    st = args.st.expanduser().resolve()
    if not 1024 <= args.port <= 65533:
        parser.error("端口范围为 1024 到 65533")
    if os.name != "nt":
        os.umask(0o077)
    make_home(base, st)
    print(f"LocalRP 数据目录  {base}", flush=True)
    if args.init:
        return
    if not (st / "server.js").is_file():
        parser.error("请用 --st 指定 SillyTavern 目录。")
    if not shutil.which("node") or not (st / "node_modules/express").is_dir():
        parser.error("请先安装 Node.js 并在酒馆目录运行 npm ci --omit=dev。")
    if int(subprocess.check_output(["node", "-p", "process.versions.node.split('.')[0]"])) < 24:
        parser.error("需要 Node.js 24 或更新版本。")
    if json.loads((st / "package.json").read_text("utf-8-sig"))["version"] != "1.20.2":
        parser.error("当前版本仅验证 SillyTavern 1.20.2，请使用 README 中的版本。")
    if "LOCALRP_MODE" in (st / "src/server-main.js").read_text("utf-8-sig"):
        parser.error("需要未经 LocalRP 修改的原版 SillyTavern。")
    with single_instance(base), contextlib.ExitStack() as stack:
        for port in range(args.port, args.port + 3):
            with socket.socket() as s:
                if os.name == "nt":
                    s.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
                else:
                    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                s.bind((HOST, port))
        provision(st, base)
        backend = Backend(base, args.port)
        stack.enter_context(serve(backend))
        procs = [
            stack.enter_context(server(st, backend, mode, args.port + i))
            for i, mode in enumerate(MODES)
        ]
        url = f"http://{HOST}:{args.port}/"
        print(f"LocalRP 就绪  {url}  ·  Ctrl+C 退出", flush=True)
        if not args.no_browser:
            webbrowser.open(url)
        while not backend.stop.wait(0.5):
            if any(p.poll() is not None for p in procs):
                raise RuntimeError("某一实例已退出，另一实例也将关闭。")


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    try:
        main()
    except KeyboardInterrupt:
        pass
    except (OSError, ValueError, RuntimeError) as e:
        sys.exit(f"LocalRP 未启动或已停止。{e}")
