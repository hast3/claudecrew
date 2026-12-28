"""Parts kit + polish for Crew Blender work. In live Blender these are already in scope: pal(), mat(), box(), cyl(), vent(), bolts(), glow(), pipe(), polish().
Palette comes from rules.json (Beyondaways/art/palette.json). Every part gets a palette material, so models match the game's colours."""
import bpy, bmesh, json, math, os
from mathutils import Vector
import review

_P = {}


def pal(path):  # "steel.mid" -> "#64605c"
    if not _P:
        _P.update(json.load(open(review.RULES["palette"])))
    a, b = path.split(".")
    return _P[a][b]


def mat(path, metal=None, rough=None, glow_strength=0):
    """Palette material by "group.key"; glow.* keys emit light. Reused if it already exists."""
    m = bpy.data.materials.get(path)
    if m:
        return m
    m = bpy.data.materials.new(path)
    m.use_nodes = True
    b = m.node_tree.nodes["Principled BSDF"]
    c = review.lin(pal(path)) + [1]
    b.inputs["Base Color"].default_value = c
    isglow = path.startswith("glow.")
    if isglow:
        b.inputs["Emission Color"].default_value = c
        b.inputs["Emission Strength"].default_value = glow_strength or 4.0
    b.inputs["Metallic"].default_value = metal if metal is not None else (0.3 if path.startswith(("steel", "copper")) else 0.05)  # low: the rig has no reflections, full metal renders black
    b.inputs["Roughness"].default_value = rough if rough is not None else (0.5 if path.startswith(("steel", "copper")) else 0.65)
    return m


def _put(o, material, name, loc, rot=(0, 0, 0)):
    o.name = name
    o.location, o.rotation_euler = loc, rot
    o.data.materials.append(mat(material) if isinstance(material, str) else material)
    return o


def box(name, size, loc, material="shell.mid", rot=(0, 0, 0)):
    """size = (x, y, z) full size; loc = centre."""
    bpy.ops.mesh.primitive_cube_add(size=1)
    o = bpy.context.object
    o.scale = size
    bpy.ops.object.transform_apply(scale=True)
    return _put(o, material, name, loc, rot)


def cyl(name, radius, depth, loc, material="steel.mid", rot=(0, 0, 0), verts=32):
    bpy.ops.mesh.primitive_cylinder_add(radius=radius, depth=depth, vertices=verts)
    return _put(bpy.context.object, material, name, loc, rot)


def pipe(name, p0, p1, radius=0.05, material="steel.mid"):
    """Straight pipe between two points (place elbows with cyl/sphere yourself)."""
    a, b = Vector(p0), Vector(p1)
    d = b - a
    o = cyl(name, radius, d.length, (a + b) / 2, material, verts=16)
    o.rotation_euler = d.to_track_quat("Z", "Y").to_euler()
    return o


def glow(name, size, loc, material="glow.amber_lamp", strength=4.0, rot=(0, 0, 0)):
    """Emissive strip or lamp; Glint can tint it later."""
    return box(name, size, loc, mat(material, glow_strength=strength), rot)


def vent(name, width, height, loc, slots=6, material="steel.dark", rot=(0, 0, 0)):
    """Recessed look-alike: a dark plate with raised slat bars (loc is the plate centre on its face; face points -Y)."""
    objs = [box(name + "_plate", (width, 0.02, height), loc, "steel.void", rot)]
    for i in range(slots):
        z = (i + 0.5) / slots * height * 0.8 - height * 0.4
        objs.append(box(f"{name}_slat{i}", (width * 0.85, 0.03, height / slots * 0.4), (loc[0], loc[1] - 0.02, loc[2] + z), material, rot))
    return objs


def bolts(name, points, radius=0.025, material="steel.light", rot=(math.pi / 2, 0, 0)):
    """One bolt head per point (hex, low) so panel corners and seams read at game size."""
    return [cyl(f"{name}{i}", radius, radius * 0.8, p, material, rot, verts=6) for i, p in enumerate(points)]


def polish(objs=None, bevel=0.012, angle=40):
    """Bevel every hard edge (catches light = the 'light lip'), smooth shade by angle, weighted normals. Relative to model size.
    Call once per object after building; skips the _rig_* helpers."""
    objs = objs or review.meshes()
    lo, hi = review.bounds(objs)
    w = max((hi - lo).length, 0.01) * bevel
    for o in objs:
        if any(m.type == "BEVEL" for m in o.modifiers):
            continue
        m = o.modifiers.new("polish_bevel", "BEVEL")
        m.width, m.segments, m.limit_method = min(w, min(o.dimensions) * 0.3), 2, "ANGLE"
        m.angle_limit = math.radians(angle)
        m.harden_normals = True
        wn = o.modifiers.new("polish_normals", "WEIGHTED_NORMAL")
        wn.keep_sharp = True
        bpy.context.view_layer.objects.active = o
        o.select_set(True)
        try:
            bpy.ops.object.shade_auto_smooth(angle=math.radians(angle))  # Blender 4.1+
        except Exception:
            bpy.ops.object.shade_smooth()
        o.select_set(False)
    return len(objs)


def audit(tris_max=20000):
    """Self-check after a build: returns a list of problems ([] = clean). Run before review."""
    objs = review.meshes()
    bad = []
    if not objs:
        return ["no meshes"]
    boxes = []
    tris = 0
    for o in objs:
        if any(abs(s - 1) > 1e-4 for s in o.scale):
            bad.append(f"{o.name}: scale not applied {tuple(round(s, 3) for s in o.scale)}")
        if not o.data.materials or not any(o.data.materials):
            bad.append(f"{o.name}: no material")
        me = o.evaluated_get(bpy.context.evaluated_depsgraph_get()).to_mesh()
        tris += sum(len(p.vertices) - 2 for p in me.polygons)
        bm = bmesh.new()
        bm.from_mesh(me)
        if bm.faces and bm.calc_volume(signed=True) < 0:
            bad.append(f"{o.name}: normals face inward")
        bm.free()
        mw = o.matrix_world
        cs = [mw @ Vector(c) for c in o.bound_box]
        boxes.append((o, Vector(map(min, zip(*cs))), Vector(map(max, zip(*cs)))))
    for o, lo, hi in boxes:  # floating = touches no other part (box test, 1 mm slack)
        if len(boxes) > 1 and not any(
            p is not o and all(lo[i] <= phi[i] + 1e-3 and hi[i] >= plo[i] - 1e-3 for i in range(3)) for p, plo, phi in boxes
        ):
            bad.append(f"{o.name}: floating, touches no other part")
    if tris > tris_max:
        bad.append(f"{tris} triangles (max {tris_max})")
    return bad


def join_all(name="model"):
    """Join every visible mesh with its modifiers kept as-is (apply polish first if you want one object)."""
    objs = review.meshes()
    bpy.ops.object.select_all(action="DESELECT")
    for o in objs:
        o.select_set(True)
    bpy.context.view_layer.objects.active = objs[0]
    bpy.ops.object.join()
    bpy.context.object.name = name
    return bpy.context.object
