"""Fixed render rig + checks for Crew Blender work. Run: blender -b file.blend --python review.py -- <outdir>
Writes <outdir>/contact.png (4 facings big, same 4 at game size) and report.json (pass/fails/warns).
Also imported by live.py, which calls review(outdir) and shot(path, facing, size)."""
import bpy, bmesh, json, math, os, sys
import numpy as np
from mathutils import Vector

HERE = os.path.dirname(os.path.abspath(__file__))
RULES = json.load(open(os.path.join(HERE, "rules.json")))
AZ = {"sw": -45, "se": 45, "ne": 135, "nw": -135}  # pivot rotation: camera sits at that corner
TILT = math.radians(54.7356)  # true iso, x/y axes at 30 degrees


def lin(h):  # "#rrggbb" -> linear rgb
    c = [int(h[i:i + 2], 16) / 255 for i in (1, 3, 5)]
    return [x / 12.92 if x <= 0.04045 else ((x + 0.055) / 1.055) ** 2.4 for x in c]


def meshes():
    return [o for o in bpy.context.scene.objects if o.type == "MESH" and not o.hide_render and not o.name.startswith("_rig")]


def bounds(objs):
    pts = [o.matrix_world @ Vector(c) for o in objs for c in o.bound_box]
    lo = Vector((min(p.x for p in pts), min(p.y for p in pts), min(p.z for p in pts)))
    hi = Vector((max(p.x for p in pts), max(p.y for p in pts), max(p.z for p in pts)))
    return lo, hi


def rig(objs):
    """Build (or rebuild) the standard camera and lights; returns pivot empty and camera."""
    for o in [o for o in bpy.data.objects if o.name.startswith("_rig")]:
        bpy.data.objects.remove(o, do_unlink=True)
    sc = bpy.context.scene
    lo, hi = bounds(objs)
    c = (lo + hi) / 2
    r = (hi - lo).length / 2
    pivot = bpy.data.objects.new("_rig_pivot", None)
    pivot.location = c
    sc.collection.objects.link(pivot)

    def child(name, data, loc, rot):
        o = bpy.data.objects.new(name, data)
        sc.collection.objects.link(o)
        o.parent = pivot
        o.location, o.rotation_euler = loc, rot
        return o

    cam = bpy.data.cameras.new("_rig_cam")
    cam.type, cam.ortho_scale, cam.clip_end = "ORTHO", r * 2.2, r * 20
    d = r * 6
    cam_o = child("_rig_cam", cam, (0, -d * math.sin(TILT), d * math.cos(TILT)), (TILT, 0, 0))
    sc.camera = cam_o
    pal = {}
    try:
        pal = json.load(open(RULES["palette"]))["light"]
    except Exception:
        pass
    for name, col, power, rx, rz in (("_rig_key", pal.get("key", "#fff2e0"), 3.0, 50, -35),
                                     ("_rig_fill", pal.get("fill", "#a6c7ff"), 1.0, 60, 60)):
        ld = bpy.data.lights.new(name, "SUN")
        ld.color, ld.energy = lin(col), power
        child(name, ld, (0, 0, r * 4), (math.radians(rx), 0, math.radians(rz)))
    w = sc.world or bpy.data.worlds.new("World")
    sc.world = w
    w.use_nodes = True
    bg = w.node_tree.nodes.get("Background")
    bg.inputs[0].default_value = lin(pal.get("world", "#5a667f")) + [1]
    bg.inputs[1].default_value = 0.6
    try:  # soft shadows + ambient occlusion + bounce make hard-surface parts read as solid, not flat
        ev = sc.eevee
        ev.use_raytracing, ev.use_shadows, ev.taa_render_samples = True, True, 48
    except Exception:
        pass
    sc.render.film_transparent = True
    sc.view_settings.view_transform = "Standard"
    sc.render.image_settings.file_format = "PNG"
    sc.render.image_settings.color_mode = "RGBA"
    return pivot


def render(pivot, facing, size, path):
    sc = bpy.context.scene
    pivot.rotation_euler = (0, 0, math.radians(AZ[facing]))
    sc.render.resolution_x = sc.render.resolution_y = size
    sc.render.resolution_percentage = 100
    sc.render.filepath = path
    try:
        sc.render.engine = "BLENDER_EEVEE_NEXT"
        bpy.ops.render.render(write_still=True)
    except Exception:
        sc.render.engine = "CYCLES"
        sc.cycles.samples = 16
        bpy.ops.render.render(write_still=True)
    return path


def load(path):
    im = bpy.data.images.load(path)
    im.colorspace_settings.name = "Non-Color"  # keep the PNG's own values, no conversion
    a = np.array(im.pixels[:], dtype=np.float32).reshape(im.size[1], im.size[0], 4)
    bpy.data.images.remove(im)
    return a[::-1]  # top row first


def shot(path, facing="se", size=512):
    objs = meshes()
    return render(rig(objs), facing, int(size), path)


def mesh_stats(objs):
    dg = bpy.context.evaluated_depsgraph_get()
    tris = bad = 0
    for o in objs:
        me = o.evaluated_get(dg).to_mesh()
        tris += sum(len(p.vertices) - 2 for p in me.polygons)
        bm = bmesh.new()
        bm.from_mesh(me)
        bad += sum(1 for e in bm.edges if not e.is_manifold)
        bm.free()
        o.evaluated_get(dg).to_mesh_clear()
    return tris, bad


def review(outdir, game=None, sheet=None):
    game, sheet = game or RULES["game_size"], sheet or RULES["sheet_size"]
    os.makedirs(outdir, exist_ok=True)
    objs = meshes()
    fails, warns, per = [], [], {}
    if not objs:
        fails.append("no visible meshes in the scene")
        rep = {"pass": False, "fails": fails, "warns": warns}
        json.dump(rep, open(os.path.join(outdir, "report.json"), "w"), indent=1)
        return rep
    tris, bad = mesh_stats(objs)
    lo, hi = bounds(objs)
    if tris > RULES["tris_max"]:
        fails.append(f"{tris} triangles, over the {RULES['tris_max']} limit")
    if bad:
        warns.append(f"{bad} open or non-manifold edges (fine for thin plates, check for holes)")
    if abs(lo.z) > 0.02 * max((hi - lo).z, 0.01):
        warns.append(f"model bottom is at z={lo.z:.3f}, not on the ground (z=0)")
    pivot = rig(objs)
    big, small = [], []
    for f in RULES["facings"]:
        bp = render(pivot, f, sheet, os.path.join(outdir, f"{f}_big.png"))
        sp = render(pivot, f, game, os.path.join(outdir, f"{f}_game.png"))
        b, s = load(bp), load(sp)
        big.append(b)
        small.append(s)
        al = s[..., 3] > 0.05
        cover = float(al.mean())
        edge = bool(al[0].any() or al[-1].any() or al[:, 0].any() or al[:, -1].any())
        per[f] = {"cover": round(cover, 3), "touches_edge": edge}
        if cover < RULES["min_cover"]:
            fails.append(f"{f}: almost empty at game size ({cover:.1%} of the frame)")
        if cover > RULES["max_cover"] or edge:
            fails.append(f"{f}: model is clipped by the frame edge")
        os.remove(bp)
        os.remove(sp)
    covers = [v["cover"] for v in per.values()]
    if min(covers) > 0 and max(covers) / min(covers) > 2.5:
        warns.append("facings differ a lot in size: check each one is the same model, same scale")
    # contact sheet: top row = big, bottom row = game size (nearest-neighbour x2 so you see real pixels)
    bg = np.array([0.45, 0.47, 0.5, 1.0], dtype=np.float32)

    def flat(a):
        al = a[..., 3:4]
        return np.concatenate([a[..., :3] * al + bg[:3] * (1 - al), np.ones_like(al)], axis=2)
    top = np.concatenate([flat(a) for a in big], axis=1)
    sm = [np.kron(flat(a), np.ones((sheet // game, sheet // game, 1), np.float32)) for a in small]
    bottom = np.concatenate(sm, axis=1)
    sheet_img = np.concatenate([top, bottom], axis=0)[::-1]
    im = bpy.data.images.new("_contact", sheet_img.shape[1], sheet_img.shape[0], alpha=False)
    im.colorspace_settings.name = "Non-Color"
    im.pixels = sheet_img.ravel()
    im.filepath_raw = os.path.join(outdir, "contact.png")
    im.file_format = "PNG"
    im.save()
    bpy.data.images.remove(im)
    rep = {"pass": not fails, "fails": fails, "warns": warns, "triangles": tris, "facings": per,
           "contact_sheet": os.path.join(outdir, "contact.png"),
           "next": "Open contact.png and look at it yourself before handing back. Top row = 4 facings, bottom row = game size."}
    json.dump(rep, open(os.path.join(outdir, "report.json"), "w"), indent=1)
    return rep


if __name__ == "__main__":
    out = sys.argv[sys.argv.index("--") + 1]
    r = review(out)
    print("REVIEW", "PASS" if r["pass"] else "FAIL", json.dumps(r["fails"]))
