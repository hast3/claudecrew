"""Live Blender: keeps a scene open and runs Python sent by tools/blender.js.
Run: blender -b [file.blend] --python live.py -- <statefile>
Localhost only, random token. Code runs in one shared namespace, so work carries over between calls."""
import bpy, json, os, secrets, socket, sys, io, traceback, contextlib

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import review

state = sys.argv[sys.argv.index("--") + 1]
token = secrets.token_hex(16)
srv = socket.socket()
srv.bind(("127.0.0.1", 0))
srv.listen(1)
json.dump({"port": srv.getsockname()[1], "token": token, "pid": os.getpid()}, open(state, "w"))
import kit
ns = {"bpy": bpy, "shot": review.shot, "review": review.review, "kit": kit,
      **{k: getattr(kit, k) for k in ("pal", "mat", "box", "cyl", "pipe", "glow", "vent", "bolts", "polish", "join_all")}}

while True:
    conn, _ = srv.accept()
    try:
        req = json.loads(conn.makefile("r").readline())
        if req.get("token") != token:
            res = {"ok": False, "error": "bad token"}
        elif req.get("stop"):
            conn.sendall(b'{"ok":true}\n')
            os.remove(state)
            break
        else:
            buf = io.StringIO()
            ns.pop("result", None)
            try:
                with contextlib.redirect_stdout(buf):
                    exec(req["code"], ns)
                res = {"ok": True, "out": buf.getvalue(), "result": repr(ns.get("result"))}
            except Exception:
                res = {"ok": False, "out": buf.getvalue(), "error": traceback.format_exc()}
        conn.sendall((json.dumps(res) + "\n").encode())
    except Exception:
        pass
    finally:
        conn.close()
