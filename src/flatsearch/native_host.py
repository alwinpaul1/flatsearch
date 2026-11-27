import json
import os
import socket
import struct
import sys
import threading
import uuid

from .config import ensure_state_dir

SOCKET_NAME = "bridge.sock"
MAX_FROM_BROWSER = 1024 * 1024
MAX_REQUEST_BYTES = 64 * 1024
REPLY_TIMEOUT_SECONDS = 90
CLIENT_TIMEOUT_SECONDS = 10
SOL_LOCAL = 0
LOCAL_PEERCRED = 1
XUCRED_BYTES = 76
UCRED_BYTES = 12


def read_native(stream) -> dict | None:
    header = stream.read(4)
    if len(header) < 4:
        return None
    size = struct.unpack("<I", header)[0]
    if size > MAX_FROM_BROWSER:
        return None
    data = stream.read(size)
    if len(data) < size:
        return None
    try:
        message = json.loads(data)
    except ValueError:
        return {}
    return message if isinstance(message, dict) else {}


def write_native(stream, message: dict) -> None:
    data = json.dumps(message, separators=(",", ":")).encode()
    stream.write(struct.pack("<I", len(data)) + data)
    stream.flush()


def peer_uid(connection: socket.socket) -> int | None:
    try:
        if sys.platform == "darwin":
            return struct.unpack_from("II", connection.getsockopt(SOL_LOCAL, LOCAL_PEERCRED, XUCRED_BYTES))[1]
        if hasattr(socket, "SO_PEERCRED"):
            return struct.unpack("3i", connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, UCRED_BYTES))[1]
    except OSError:
        return None
    return None


class Relay:
    def __init__(self, out, timeout: float = REPLY_TIMEOUT_SECONDS):
        self.out = out
        self.timeout = timeout
        self.lock = threading.Lock()
        self.waiting: dict[str, dict] = {}

    def ask(self, op: str, args: dict) -> dict:
        slot = {"event": threading.Event(), "reply": None}
        request_id = uuid.uuid4().hex
        with self.lock:
            self.waiting[request_id] = slot
            write_native(self.out, {"id": request_id, "op": op, "args": args})
        answered = slot["event"].wait(self.timeout)
        with self.lock:
            self.waiting.pop(request_id, None)
        if not answered:
            return {"ok": False, "error": {"kind": "timeout", "message": "the browser extension did not answer in time"}}
        return slot["reply"]

    def deliver(self, message: dict) -> None:
        with self.lock:
            slot = self.waiting.get(str(message.get("id", "")))
        if slot is None:
            return
        slot["reply"] = {"ok": message.get("ok") is True, "result": message.get("result"), "error": message.get("error")}
        slot["event"].set()


def refuse(message: str) -> dict:
    return {"ok": False, "error": {"kind": "refused", "message": message}}


def serve_client(connection: socket.socket, relay: Relay) -> None:
    with connection:
        connection.settimeout(CLIENT_TIMEOUT_SECONDS)
        if peer_uid(connection) != os.getuid():
            return
        data = b""
        try:
            while b"\n" not in data and len(data) <= MAX_REQUEST_BYTES:
                chunk = connection.recv(65536)
                if not chunk:
                    break
                data += chunk
            line = data.split(b"\n", 1)[0]
            try:
                request = json.loads(line) if len(line) <= MAX_REQUEST_BYTES else None
            except ValueError:
                request = None
            if not isinstance(request, dict) or not isinstance(request.get("op"), str) or not isinstance(request.get("args"), dict):
                reply = refuse("malformed request")
            else:
                reply = relay.ask(request["op"], request["args"])
            connection.settimeout(None)
            connection.sendall(json.dumps(reply, separators=(",", ":")).encode() + b"\n")
        except OSError:
            return


def listen(path) -> socket.socket:
    if path.exists() or path.is_symlink():
        path.unlink()
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    previous = os.umask(0o177)
    try:
        server.bind(str(path))
    finally:
        os.umask(previous)
    os.chmod(path, 0o600)
    server.listen(8)
    return server


def accept_loop(server: socket.socket, relay: Relay) -> None:
    while True:
        try:
            connection, _ = server.accept()
        except OSError:
            return
        threading.Thread(target=serve_client, args=(connection, relay), daemon=True).start()


def main() -> None:
    path = ensure_state_dir() / SOCKET_NAME
    os.chmod(path.parent, 0o700)
    relay = Relay(sys.stdout.buffer)
    server = listen(path)
    inode = path.stat().st_ino
    threading.Thread(target=accept_loop, args=(server, relay), daemon=True).start()
    try:
        while True:
            message = read_native(sys.stdin.buffer)
            if message is None:
                break
            relay.deliver(message)
    finally:
        server.close()
        try:
            if path.stat().st_ino == inode:
                path.unlink()
        except OSError:
            pass


if __name__ == "__main__":
    main()
