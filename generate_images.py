# /// script
# requires-python = ">=3.11,<3.12"
# dependencies = ["bpy==4.5.4", "cadquery-ocp-novtk==7.8.1.1.post1", "numpy==1.26.4", "requests>=2.32"]
# ///
"""Render the App Store images with Blender Cycles. Run with uv run generate_images.py.

Based on the GPL-3.0 Open AIR Valve assembly and Mini V1.5 board by
Flamingo-tech (https://github.com/Flamingo-tech/Open-AIR). This scene poses
the damper, adds silkscreen and streamlines, and supplies studio materials
and lighting. Only the three RGB renders ship with the Homey app.
"""

from hashlib import sha256
from math import radians
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import quote

import bpy
import requests
from mathutils import Matrix, Vector
from OCP.BRepMesh import BRepMesh_IncrementalMesh
from OCP.Message import Message_ProgressRange
from OCP.RWGltf import RWGltf_CafWriter
from OCP.STEPCAFControl import STEPCAFControl_Reader
from OCP.TCollection import TCollection_AsciiString, TCollection_ExtendedString
from OCP.TColStd import TColStd_IndexedDataMapOfStringString
from OCP.TDF import TDF_LabelSequence
from OCP.TDocStd import TDocStd_Document
from OCP.XCAFDoc import XCAFDoc_DocumentTool

REVISION = "998875787f24a073d48488c6fc73786dcc02a282"
MODELS = {
    "valve": (
        "Open AIR Valve/Hardware/Complete Assembly/Open AIR Valve Complete Assembly_A.step",
        "54183c540de1046163f0d70570389ddff2f7374a940b6a148368ad15d7d1b201",
    ),
    "mini": (
        "Open AIR Mini/Hardware/Open AIR Mini V1.5/Open_AIR_Mini_V1.5_STEP.step",
        "f02436dec75481535918480f13857620385c70b688dbb182248c0965cc66cb7f",
    ),
}


def convert(model, directory):
    path, digest = MODELS[model]
    url = f"https://raw.githubusercontent.com/Flamingo-tech/Open-AIR/{REVISION}/{quote(path)}"
    response = requests.get(url, timeout=60)
    response.raise_for_status()
    if sha256(response.content).hexdigest() != digest:
        raise ValueError(f"Unexpected CAD data for {model}")
    step = directory / (model + ".step")
    glb = directory / (model + ".glb")
    step.write_bytes(response.content)
    doc = TDocStd_Document(TCollection_ExtendedString("BinXCAF"))
    reader = STEPCAFControl_Reader()
    reader.ReadFile(str(step))
    if not reader.Transfer(doc):
        raise ValueError(f"Could not import {model}")
    shapes = XCAFDoc_DocumentTool.ShapeTool_s(doc.Main())
    labels = TDF_LabelSequence()
    shapes.GetFreeShapes(labels)
    for i in range(labels.Length()):
        shape = shapes.GetShape_s(labels.Value(i + 1))
        BRepMesh_IncrementalMesh(shape, 0.025, False, 0.1, True)
    writer = RWGltf_CafWriter(TCollection_AsciiString(str(glb)), True)
    if not writer.Perform(doc, TColStd_IndexedDataMapOfStringString(), Message_ProgressRange()):
        raise ValueError(f"Could not export {model}")
    return glb


bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.engine = "CYCLES"
scene.cycles.samples = 64
scene.cycles.use_denoising = True
scene.cycles.max_bounces = 5
scene.render.threads_mode = "FIXED"
scene.render.threads = 8
scene.view_settings.view_transform = "AgX"
scene.view_settings.look = "AgX - Medium High Contrast"
scene.render.image_settings.file_format = "PNG"
scene.render.image_settings.color_mode = "RGB"
scene.render.resolution_percentage = 100


def material(name, rgb, metal=0.0, rough=0.37):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    p = mat.node_tree.nodes.get("Principled BSDF")
    p.inputs["Base Color"].default_value = (*rgb, 1)
    p.inputs["Metallic"].default_value = metal
    p.inputs["Roughness"].default_value = rough
    return mat


def rot(axis, angle):
    return Matrix.Rotation(radians(angle), 4, axis)


def pos(*v):
    return Matrix.Translation(Vector(v))


def load_part(glb, transform, case, disc, board):
    bpy.ops.import_scene.gltf(filepath=str(glb))
    for o in list(bpy.context.selected_objects):
        if o.type != "MESH":
            continue
        mw = o.matrix_world.copy()
        o.parent = None
        if o.name.startswith("Valve Disc"):
            # Darken the recessed lettering at the engraving depth in the pinned STEP.
            o.data.materials.append(case)
            for poly in o.data.polygons:
                if any(
                    abs((mw @ o.data.vertices[i].co).y + 0.020229) < 0.000001 for i in poly.vertices
                ):
                    poly.material_index = 1
            mw = pos(0, -0.0172, 0) @ rot("Z", -36) @ pos(0, 0.0172, 0) @ mw
            o.data.materials[0] = disc
        if o.name.startswith("=>"):
            o.data.materials[0] = case
        if o.name in ["Board:1", "599"]:
            o.data.materials[0] = board
        # glTF uses metres. Our scene uses centimetres.
        o.matrix_world = transform @ Matrix.Scale(100, 4) @ mw
        for mat in o.data.materials:
            if not mat or mat.name[:4] != "mat_":
                continue
            p = mat.node_tree.nodes.get("Principled BSDF")
            col = p.inputs["Base Color"].default_value
            p.inputs["Metallic"].default_value = (
                0.63 if 0.23 < col[0] < 0.8 and max(col[:3]) - min(col[:3]) < 0.19 else 0.03
            )
            p.inputs["Roughness"].default_value = 0.23
    bpy.ops.object.select_all(action="DESELECT")


def light(name, location, target, rgb, power, size):
    data = bpy.data.lights.new(name, type="AREA")
    data.energy = power
    data.shape = "DISK"
    data.size = size
    data.color = rgb
    o = bpy.data.objects.new(name, data)
    scene.collection.objects.link(o)
    o.location = location
    o.rotation_euler = (Vector(target) - Vector(location)).to_track_quat("-Z", "Y").to_euler()


def silkscreen(mini):
    ink = material("silkscreen", (0.87, 0.86, 0.75), 0, 0.6)
    gold = material("plated pads", (0.95, 0.60, 0.14), 0.74, 0.29)
    for x, z, label, size in [
        (10.14, 6, "Open AIR Mini", 0.255),
        (10.14, 5.74, "V1.5", 0.15),
        (7.22, 2.38, "SENSOR 1", 0.132),
        (8.88, 2.38, "SENSOR 2", 0.132),
        (10.08, 1.67, "PROG    RESET", 0.13),
        (7.86, 3.18, "AC/DC  SENSE  ESP32  MOTOR", 0.112),
    ]:
        curve = bpy.data.curves.new("silk", "FONT")
        curve.body = label
        curve.align_x = "CENTER"
        curve.align_y = "CENTER"
        curve.size = size
        curve.materials.append(ink)
        label_obj = bpy.data.objects.new("PCB legend", curve)
        scene.collection.objects.link(label_obj)
        label_obj.matrix_world = mini @ pos(x, -0.008, z) @ rot("X", 90)
    for z in [6.0, 0.48]:
        bpy.ops.mesh.primitive_torus_add(
            major_radius=0.267, minor_radius=0.041, major_segments=64, minor_segments=10
        )
        obj = bpy.context.object
        obj.matrix_world = (
            mini @ pos(8.82, -0.006, z) @ rot("X", 90) @ Matrix.Diagonal((1, 1, 0.25, 1))
        )
        obj.data.materials.append(gold)


def assemble(directory):
    case = material("shell", (0.016, 0.028, 0.034), 0, 0.32)
    disc = material("damper", (0.65, 0.77, 0.78), 0.18, 0.38)
    board = material("solder mask", (0.011, 0.018, 0.02), 0.12, 0.34)
    load_part(
        convert("valve", directory),
        pos(-6, 1.6, 0.02) @ rot("Z", 195) @ rot("Y", 7) @ rot("Y", 180) @ pos(0, 2.1, -0.46),
        case,
        disc,
        board,
    )
    mini = (
        pos(7.95, -4, -2.18)
        @ Matrix.Scale(1.055, 4)
        @ rot("Z", -23)
        @ rot("X", -17)
        @ rot("Y", 6)
        @ pos(-5.7, 0.3, -3.7)
    )
    load_part(convert("mini", directory), mini, case, disc, board)
    silkscreen(mini)
    bpy.ops.mesh.primitive_plane_add(size=200, location=(0, 0, -8))
    bpy.context.object.data.materials.append(material("studio", (0.011, 0.185, 0.115), 0, 0.58))
    scene.world = bpy.data.worlds.new("studio fill")
    scene.world.color = (0.34, 0.4, 0.49)
    light("key", (-12, -19, 23), (-3, 0, 0), (1, 0.96, 0.93), 12500, 14)
    light("edge", (7, 10, 16), (2, 0, 3), (0.48, 1, 0.85), 12500, 10)
    light("bounce", (18, -10, 5), (5, 0, 0), (0.62, 0.85, 1), 4200, 13)
    bpy.ops.object.camera_add(location=(0, -65, 22))
    camera = bpy.context.object
    camera.rotation_euler = (-camera.location).to_track_quat("-Z", "Y").to_euler()
    camera.data.type = "ORTHO"
    camera.data.ortho_scale = 34.5
    scene.camera = camera


def airflow():
    glow = material("air", (0.55, 1, 0.9))
    nodes = glow.node_tree.nodes
    links = glow.node_tree.links
    clear = nodes.new("ShaderNodeBsdfTransparent")
    shine = nodes.new("ShaderNodeEmission")
    shine.inputs[0].default_value = (0.49, 1, 0.82, 1)
    shine.inputs[1].default_value = 3.0
    mix = nodes.new("ShaderNodeMixShader")
    mix.inputs[0].default_value = 0.23
    links.new(clear.outputs[0], mix.inputs[1])
    links.new(shine.outputs[0], mix.inputs[2])
    links.new(mix.outputs[0], nodes.get("Material Output").inputs[0])
    for n in range(-4, 5):
        crv = bpy.data.curves.new("Breeze", "CURVE")
        crv.dimensions = "3D"
        crv.resolution_u = 32
        crv.bevel_depth = [0.024, 0.046, 0.017, 0.024, 0.064, 0.019, 0.016, 0.045, 0.02][n + 4]
        crv.bevel_resolution = 3
        crv.materials.append(glow)
        spline = crv.splines.new("BEZIER")
        pts = [
            (-20, 17, 7.8 + n * 0.54),
            (-10, 11, 5.6 + n * 0.38),
            (-3.9, 9, 0.85 + n * 0.24),
            (-2.01, 6.1, 0.71 + n * 0.226),
            (-1.67, 1.8, 0.74 + n * 0.226),
            (-1.27, -2, 0.79 + n * 0.23),
            (0.65, -5, 1.68 + n * 0.24),
            (6.1, -7, 4.96 + n * 0.36),
            (12.3, -9, 4.98 + n * 0.42),
            (19, -10, 8.85 + n * 0.6),
        ]
        spline.bezier_points.add(len(pts) - 1)
        for i, (pt, xyz) in enumerate(zip(spline.bezier_points, pts)):
            # Specify projected heights then run the curves through the open side of the damper.
            x, y, h = xyz
            pt.co = (x, y, (h - 0.32 * y) / 0.947)
            pt.handle_left_type = pt.handle_right_type = "AUTO"
            if 2 <= i <= 5:
                dx, dy, dh = [(0.9, -1, -0.16), (0.23, -1, 0), (0.1, -1, 0.012), (0.38, -1, 0.085)][
                    i - 2
                ]
                delta = Vector((dx, dy, (dh - 0.32 * dy) / 0.947))
                pt.handle_left_type = pt.handle_right_type = "FREE"
                pt.handle_left = pt.co - delta
                pt.handle_right = pt.co + delta
            pt.radius = [0.07, 0.6, 0.75, 1, 1, 1, 1.2, 1.16, 0.65, 0][i]
        obj = bpy.data.objects.new("Streamline", crv)
        obj.visible_shadow = False
        scene.collection.objects.link(obj)


if __name__ == "__main__":
    with TemporaryDirectory() as work:
        assemble(Path(work))
    airflow()
    for name, width in [("small", 250), ("large", 500), ("xlarge", 1000)]:
        scene.render.resolution_x = width
        scene.render.resolution_y = width * 7 // 10
        scene.render.filepath = str(
            Path(__file__).resolve().parent / "assets" / "images" / (name + ".png")
        )
        bpy.ops.render.render(write_still=True)
