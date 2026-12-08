#!/usr/bin/env python3
"""
Lightweight cross-POSIX PTY worker for RemoDeck's built-in interactive terminal.
Communicates over stdin/stdout using NDJSON messages with base64-encoded binary I/O.
"""

import argparse
import base64
import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import subprocess
import sys
import termios


def set_winsize(fd: int, cols: int, rows: int) -> None:
    safe_rows = max(4, min(500, int(rows or 24)))
    safe_cols = max(10, min(500, int(cols or 80)))
    winsize = struct.pack("HHHH", safe_rows, safe_cols, 0, 0)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, winsize)


def emit(payload: dict) -> None:
    line = json.dumps(payload, separators=(",", ":"), ensure_ascii=True) + "\n"
    sys.stdout.write(line)
    sys.stdout.flush()


ALLOWED_SIGNALS = {"SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT", "SIGWINCH", "SIGTSTP", "SIGCONT"}


def terminate_process_group(pgid: int, proc: subprocess.Popen) -> None:
    if proc.poll() is not None:
        return
    for sig in (signal.SIGHUP, signal.SIGTERM):
        try:
            os.killpg(pgid, sig)
        except ProcessLookupError:
            return
        except OSError:
            pass
        try:
            proc.wait(timeout=0.2)
            return
        except subprocess.TimeoutExpired:
            continue
    try:
        os.killpg(pgid, signal.SIGKILL)
    except OSError:
        try:
            proc.kill()
        except OSError:
            pass
    try:
        proc.wait(timeout=0.2)
    except Exception:
        pass


def main() -> int:
    parser = argparse.ArgumentParser(description="RemoDeck PTY NDJSON worker")
    parser.add_argument("--cwd", default=os.path.expanduser("~"))
    parser.add_argument("--cols", type=int, default=100)
    parser.add_argument("--rows", type=int, default=28)
    parser.add_argument("--shell", default="")
    parser.add_argument("--cmd-json", default="")
    parser.add_argument("--env-json", default="")
    args = parser.parse_args()

    cwd = os.path.abspath(os.path.expanduser(args.cwd or "~"))
    if not os.path.isdir(cwd):
        cwd = os.path.expanduser("~")

    cmd = []
    if args.cmd_json:
        parsed_cmd = json.loads(args.cmd_json)
        if not isinstance(parsed_cmd, list) or not parsed_cmd:
            raise ValueError("--cmd-json must be a non-empty JSON array")
        cmd = [str(item) for item in parsed_cmd]
    else:
        shell = args.shell or os.environ.get("SHELL") or "/bin/bash"
        if not os.path.exists(shell):
            shell = "/bin/sh"
        cmd = [shell, "-l"] if os.path.basename(shell) in ("zsh", "bash", "fish") else [shell]

    child_env = os.environ.copy()
    child_env["TERM"] = "xterm-256color"
    child_env["COLORTERM"] = "truecolor"
    child_env.setdefault("LANG", "en_US.UTF-8")
    if args.env_json:
        overrides = json.loads(args.env_json)
        if isinstance(overrides, dict):
            for k, v in overrides.items():
                key = str(k)
                if v is None:
                    child_env.pop(key, None)
                else:
                    child_env[key] = str(v)

    master_fd, slave_fd = pty.openpty()
    try:
        set_winsize(slave_fd, args.cols, args.rows)
    except Exception:
        pass

    def preexec() -> None:
        os.setsid()
        try:
            fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
        except Exception:
            pass

    try:
        proc = subprocess.Popen(
            cmd,
            cwd=cwd,
            env=child_env,
            stdin=slave_fd,
            stdout=slave_fd,
            stderr=slave_fd,
            preexec_fn=preexec,
            close_fds=True,
        )
    except Exception as exc:
        os.close(master_fd)
        os.close(slave_fd)
        emit({"type": "error", "message": str(exc)})
        emit({"type": "exit", "code": 1, "signal": None})
        return 1

    os.close(slave_fd)
    pgid = proc.pid

    flags = fcntl.fcntl(master_fd, fcntl.F_GETFL)
    fcntl.fcntl(master_fd, fcntl.F_SETFL, flags | os.O_NONBLOCK)

    emit({"type": "ready", "pid": proc.pid, "cols": args.cols, "rows": args.rows})

    stdin_fd = sys.stdin.fileno()
    stdin_buf = b""
    stdin_open = True
    pty_open = True
    should_quit = False

    def handle_stop_signal(_signum, _frame) -> None:
        nonlocal should_quit
        should_quit = True

    for stop_sig in (signal.SIGTERM, signal.SIGHUP):
        try:
            signal.signal(stop_sig, handle_stop_signal)
        except Exception:
            pass

    def handle_control(line: bytes) -> None:
        nonlocal should_quit
        text = line.decode("utf-8", errors="replace").strip()
        if not text:
            return
        try:
            msg = json.loads(text)
        except Exception:
            return
        mtype = msg.get("type")
        if mtype == "input":
            raw_b64 = msg.get("data") or ""
            if raw_b64:
                try:
                    data = base64.b64decode(raw_b64)
                except Exception:
                    return
                view = memoryview(data)
                written = 0
                retries = 0
                while written < len(view) and not should_quit and proc.poll() is None:
                    try:
                        n = os.write(master_fd, view[written:])
                        written += n
                        retries = 0
                    except BlockingIOError:
                        retries += 1
                        if retries >= 40:
                            break
                        select.select([], [master_fd], [], 0.05)
                    except OSError:
                        break
        elif mtype == "resize":
            cols = int(msg.get("cols") or args.cols)
            rows = int(msg.get("rows") or args.rows)
            try:
                set_winsize(master_fd, cols, rows)
                os.killpg(pgid, signal.SIGWINCH)
            except OSError:
                pass
        elif mtype == "signal":
            sig_name = str(msg.get("sig") or "SIGINT").upper()
            if sig_name not in ALLOWED_SIGNALS:
                return
            sig_val = getattr(signal, sig_name, None)
            if sig_val is None:
                return
            try:
                os.killpg(pgid, sig_val)
            except OSError:
                pass
        elif mtype == "close":
            should_quit = True

    try:
        while pty_open and not should_quit:
            watch_fds = [master_fd]
            if stdin_open:
                watch_fds.append(stdin_fd)
            try:
                readable, _, _ = select.select(watch_fds, [], [], 0.2)
            except InterruptedError:
                continue

            if master_fd in readable:
                while True:
                    try:
                        chunk = os.read(master_fd, 16384)
                        if not chunk:
                            pty_open = False
                            break
                        emit({
                            "type": "data",
                            "data": base64.b64encode(chunk).decode("ascii"),
                        })
                    except BlockingIOError:
                        break
                    except OSError as exc:
                        if exc.errno in (errno.EIO, errno.EBADF):
                            pty_open = False
                        break

            if stdin_open and stdin_fd in readable:
                try:
                    incoming = os.read(stdin_fd, 16384)
                except OSError:
                    incoming = b""
                if not incoming:
                    stdin_open = False
                    should_quit = True
                else:
                    stdin_buf += incoming
                    while b"\n" in stdin_buf:
                        line, stdin_buf = stdin_buf.split(b"\n", 1)
                        handle_control(line)

            if proc.poll() is not None and not pty_open:
                break
            if proc.poll() is not None:
                # Drain any remaining bytes buffered in master_fd after child exit.
                while True:
                    try:
                        chunk = os.read(master_fd, 16384)
                        if not chunk:
                            pty_open = False
                            break
                        emit({
                            "type": "data",
                            "data": base64.b64encode(chunk).decode("ascii"),
                        })
                    except (BlockingIOError, OSError):
                        pty_open = False
                        break
                break
    finally:
        terminate_process_group(pgid, proc)
        try:
            os.close(master_fd)
        except OSError:
            pass

    rc = proc.poll()
    exit_code = 0 if rc is None else (rc if rc >= 0 else 128 + abs(rc))
    sig_num = abs(rc) if (rc is not None and rc < 0) else None
    emit({"type": "exit", "code": exit_code, "signal": sig_num})
    return 0


if __name__ == "__main__":
    sys.exit(main())
