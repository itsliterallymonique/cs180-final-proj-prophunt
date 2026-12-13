# server.py: serves this folder and turns an uploaded video into a scan, so the viewer can take
# a .mov directly. Browsers can't run Object Capture, so the upload is handed to ./scan here.
# Run: python3 server.py, then open http://localhost:8000/viewer.html (python3 server.py 8010: 8010 and 8011 instead)
# /map/... is the project's map/ folder (the maps the game plays on), next to this one.
# Props are imported with POST /prop?name=<name>&ext=ply (the file as the body), each into props/<name>/, and maps
# with POST /map?name=<name>&ext=spz&size=9, into map/exports/splats/<name>/ (the viewer finds their floor and edges).
# characters.json, props.json and maps.json list the scans, props and maps to pick from; they're files (see write_lists()), so a
# static host (Vercel) can serve the game too. /api/signal is the mailbox for games browser to browser (p2p.mjs).
# Only scanning needs a Mac: elsewhere this is just the relay, for anyone running their own.
# /ws relays the game between everyone playing (see relay()). Port 8001 serves the game and nothing else, for
# friends: `tailscale funnel 8001` gives it a public https URL.
import base64
import functools
import hashlib
import http.server
import itertools
import json
import pathlib
import posixpath
import re
import struct
import subprocess
import sys
import threading
import time
import urllib.parse
import uuid

ROOT = pathlib.Path(__file__).resolve().parent
MAX_UPLOAD = 2 << 30  # 2 GB
VIDEO_EXTS = {"mov", "mp4", "m4v"}
SPLAT_EXTS = {"ply", "spz", "splat", "ksplat"}  # the Gaussian splat files the viewer's Spark loads
# What can be imported: where each goes, its settings file, and the settings (with how each is kept in range).
# A prop (a splat, or a .glb model): up (quarter turns about x that stand it upright), height (metres; 0 keeps the
# file's own size).
# A map: size (how many test rooms of floor it has).
IMPORTS = {
    "prop": (ROOT / "props", "prop.json", {"up": lambda v: int(v) % 4, "height": lambda v: min(50.0, max(0.0, float(v)))}),  # max() drops NaN
    "map": (ROOT.parent / "map" / "exports" / "splats", "map.json", {"size": lambda v: min(30.0, max(1.0, float(v)))}),
}

# Everyone connected to /ws, oldest first. The oldest is the host: its browser runs the round.
peers, peers_lock, ids = {}, threading.Lock(), itertools.count(1)
# /api/signal's mailbox: key -> (value, when it goes). Local port only.
mail, mail_lock, MAIL_KEY = {}, threading.Lock(), re.compile(r"[\w:-]{1,64}")


def write_lists():
    """characters.json: every scan in scans/ (its first mesh); props.json and maps.json: every prop and map imported.
    Each is named after its folder. Written at start and after every change."""
    first = {}
    for obj in sorted((ROOT / "scans").glob("*/obj/*.obj")):
        first.setdefault(obj.parent.parent.name, obj)
    (ROOT / "characters.json").write_text(json.dumps([{"name": name, "obj": obj.relative_to(ROOT).as_posix()}
                                                      for name, obj in sorted(first.items(), key=lambda kv: kv[0].lower())]))
    for kind, (where, settings, _) in IMPORTS.items():
        (ROOT / f"{kind}s.json").write_text(json.dumps([{**json.loads(f.read_text()), "name": f.parent.name}
                                                        for f in sorted(where.glob(f"*/{settings}"), key=lambda f: f.parent.name.lower())]))


def ws_send(peer, message):
    data = json.dumps(message).encode()
    n = len(data)
    head = struct.pack("!BB", 0x81, n) if n < 126 else struct.pack("!BBH", 0x81, 126, n) if n < 1 << 16 else struct.pack("!BBQ", 0x81, 127, n)
    with peer.send_lock:  # several relay threads write to the same socket
        peer.wfile.write(head + data)


def ws_recv(peer):
    """The next text message, or None once the browser goes. ponytail: no fragmented frames (browsers don't
    split messages this small) and no pings (browsers don't send them)."""
    try:
        b1, b2 = peer.rfile.read(2)
        n = b2 & 127
        if n >= 126:
            n = int.from_bytes(peer.rfile.read(2 if n == 126 else 8), "big")
        if b1 & 15 == 8 or n > 1 << 20:  # close, or bigger than any game message
            return None
        mask, data = peer.rfile.read(4), peer.rfile.read(n)
        data = (int.from_bytes(data, "big") ^ int.from_bytes((mask * (n // 4 + 1))[:n], "big")).to_bytes(n, "big")  # unmasked, in C
        return data.decode() if b1 & 15 == 1 else ""
    except (ValueError, OSError, UnicodeDecodeError):
        return None


def broadcast(sender, message):
    with peers_lock:
        others = [p for id, p in peers.items() if id != sender and message.get("to", id) == id]  # "to": for one player only
    for peer in others:
        try:
            ws_send(peer, message)
        except OSError:
            pass  # it's leaving; its own thread says so


class Handler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        # Make the browser re-check files each load, so edits to viewer.html / rig.mjs show up on refresh.
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def translate_path(self, path):
        # The parent class resolves '..' first, so look at where the path ends up, not at how it starts.
        local = super().translate_path(path)
        return str(ROOT.parent) + local[len(str(ROOT)):] if local.startswith(str(ROOT / "map") + "/") else local

    def reply(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def relay(self):
        """A WebSocket: whatever one browser sends goes to all the others (or the one it's "to"), stamped with who
        sent it (so no one can speak for someone else). Each is told its id and the host's when it arrives, and
        everyone is told when one leaves, with the host's id (the next oldest, if the host left)."""
        key = self.headers.get("Sec-WebSocket-Key", "") + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
        self.wfile.write(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                          f"Sec-WebSocket-Accept: {base64.b64encode(hashlib.sha1(key.encode()).digest()).decode()}\r\n\r\n").encode())
        self.send_lock, self.close_connection = threading.Lock(), True
        with peers_lock:
            me = f"p{next(ids)}"
            peers[me] = self
            host = next(iter(peers))
        try:
            ws_send(self, {"type": "welcome", "id": me, "host": host})
            while (text := ws_recv(self)) is not None:
                try:
                    message = json.loads(text)
                except ValueError:
                    continue
                if isinstance(message, dict):
                    broadcast(me, {**message, "from": me})
        except OSError:
            pass
        finally:
            with peers_lock:
                del peers[me]
                host = next(iter(peers), None)
            broadcast(me, {"type": "leave", "from": me, "host": host})

    def do_GET(self):
        if self.path.partition("?")[0] == "/":  # keeping ?map= and ?room=
            self.path = "/viewer.html" + self.path[1:]
        path, _, query = self.path.partition("?")
        if path == "/ws" and self.headers.get("Upgrade", "").lower() == "websocket":
            return self.relay()
        if path == "/api/signal":
            return self.mailbox(urllib.parse.parse_qs(query).get("key", [""])[0])
        super().do_GET()

    def mailbox(self, key, value=None):
        """The mailbox players meet through to start a game browser to browser (p2p.mjs; on Vercel, api/signal.mjs):
        GET ?key= reads what was left under a key, POST ?key= leaves its body (JSON) there for 30 s."""
        if not MAIL_KEY.fullmatch(key):
            return self.reply(400, {"error": "bad key"})
        now = time.time()
        with mail_lock:
            for gone in [k for k, (_, until) in mail.items() if until < now]:
                del mail[gone]
            if value is not None:
                mail[key] = (value, now + 30)
                return self.reply(200, {})
            value = mail.get(key, (None, 0))[0]
        self.reply(404, {"error": "nothing there"}) if value is None else self.reply(200, value)

    def receive(self, to, size):
        """Write the request's body (size bytes) to the file `to`. False if the upload was cut off."""
        with open(to, "wb") as f:
            while size:
                chunk = self.rfile.read(min(size, 1 << 20))
                if not chunk:
                    return False
                f.write(chunk)
                size -= len(chunk)
        return True

    def imported(self, kind, q):
        """Import a prop or a map (IMPORTS), a splat file sent as the body (?ext= its type), as <its folder>/<name>/
        splat.<ext>; or, with no body, change one's settings. Either way its settings (?up=, ?size=...) go in its
        settings file."""
        where, settings_file, keep = IMPORTS[kind]
        name = re.sub(r"[^\w -]", "", q.get("name", [""])[0]).strip()[:40]  # so it can't leave its folder
        folder, size = where / name, int(self.headers.get("Content-Length") or 0)
        if size:
            ext, exts = q.get("ext", [""])[0].lower(), SPLAT_EXTS | {"glb"} if kind == "prop" else SPLAT_EXTS  # a prop may be a 3D model
            if not name or ext not in exts or size > MAX_UPLOAD:
                return self.reply(400, {"error": f"send a name and a .{', .'.join(sorted(exts))} file under 2 GB"})
            if folder.exists():
                folder = folder.with_name(f"{name}-{uuid.uuid4().hex[:4]}")
            folder.mkdir(parents=True)
            if not self.receive(folder / f"splat.{ext}", size):
                return self.reply(400, {"error": "upload cut off"})
            settings = {"file": f"splat.{ext}", **{key: {"size": 9}.get(key, 0) for key in keep}}
        elif name and (folder / settings_file).exists():
            settings = json.loads((folder / settings_file).read_text())
        else:
            return self.reply(404, {"error": f"no such {kind}"})
        try:
            for key, kept in keep.items():
                settings[key] = kept(q.get(key, [settings[key]])[0])
        except ValueError:
            return self.reply(400, {"error": "settings are numbers (up a whole one)"})
        (folder / settings_file).write_text(json.dumps(settings))
        write_lists()
        self.reply(200, {**settings, "name": folder.name})

    def do_POST(self):
        path, _, query = self.path.partition("?")
        q = urllib.parse.parse_qs(query)
        if path in ("/prop", "/map"):
            return self.imported(path[1:], q)
        if path == "/api/signal":
            size = int(self.headers.get("Content-Length") or 0)
            if size > 16384:
                return self.reply(413, {"error": "too big"})
            try:
                return self.mailbox(q.get("key", [""])[0], json.loads(self.rfile.read(size)))
            except ValueError:
                return self.reply(400, {"error": "send JSON"})
        if path != "/scan":
            return self.reply(404, {"error": "not found"})
        if not (ROOT / "scan").exists():
            return self.reply(501, {"error": "scanning needs a Mac (Apple's Object Capture)"})
        ext = q.get("ext", [""])[0].lower()
        size = int(self.headers.get("Content-Length") or 0)
        if ext not in VIDEO_EXTS or not 0 < size <= MAX_UPLOAD:
            return self.reply(400, {"error": "send a .mov/.mp4/.m4v under 2 GB"})

        # The folder is the character's name: letters, digits, spaces, _ and - only, so it can't leave scans/.
        name = re.sub(r"[^\w -]", "", q.get("name", [""])[0]).strip()[:40] or uuid.uuid4().hex[:8]
        job = ROOT / "scans" / name
        if job.exists():
            job = job.with_name(f"{name}-{uuid.uuid4().hex[:4]}")
        job.mkdir(parents=True)
        video = job / f"input.{ext}"
        if not self.receive(video, size):
            return self.reply(400, {"error": "upload cut off"})

        print(f"scanning {video} ...", flush=True)
        run = subprocess.run([str(ROOT / "scan"), str(video), str(job)], capture_output=True, text=True)
        objs = sorted((job / "obj").glob("*.obj"))
        if run.returncode or not objs:
            return self.reply(500, {"error": (run.stderr or run.stdout)[-500:] or "no mesh produced"})
        write_lists()
        self.reply(200, {"obj": objs[0].relative_to(ROOT).as_posix()})


class Public(Handler):
    """Port 8001, for the public URL: the game (page, code, animations, characters' meshes, props, maps) and the
    relay. Not scanning (it runs a program on this Mac), importing props, or the recordings people were scanned from."""
    GAME = re.compile(r"/(viewer\.html|menu_bg\.jpg|\w+\.mjs|characters\.json|props\.json|maps\.json|ws|anims/[\w.-]+\.fbx|scans/[^/]+/obj/[^/]+|props/[^/]+/splat\.\w+|map/exports/.+)")

    def do_GET(self):
        if self.path.partition("?")[0] == "/":  # keeping ?map= and ?room=
            self.path = "/viewer.html" + self.path[1:]
        if not self.GAME.fullmatch(posixpath.normpath(urllib.parse.unquote(self.path.partition("?")[0]))):
            return self.send_error(404)
        super().do_GET()

    def do_POST(self):
        self.send_error(404)

    do_HEAD = do_POST


if sys.platform == "darwin" and not (ROOT / "scan").exists():
    subprocess.run(["swiftc", "-O", str(ROOT / "scan.swift"), "-o", str(ROOT / "scan")], check=True)
write_lists()
# Both localhost only. Anyone who can reach 8000 can make the Mac run a scan, so only 8001 goes public.
port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000  # another port lets a second copy run beside yours
local = http.server.ThreadingHTTPServer(("127.0.0.1", port), functools.partial(Handler, directory=ROOT))
public = http.server.ThreadingHTTPServer(("127.0.0.1", port + 1), functools.partial(Public, directory=ROOT))
threading.Thread(target=public.serve_forever, daemon=True).start()
print(f"open http://localhost:{port}/viewer.html (friends: tailscale funnel {port + 1})", flush=True)
local.serve_forever()
