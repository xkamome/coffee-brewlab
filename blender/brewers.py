# 咖啡沖煮模擬館：器具 3D 模型（黏土／低多邊形風）
# 全部以程式建模，輸出 ① models/brewers.glb（網頁 three.js 用）② img/gear/<draw>.webp（圖鑑靜態圖）③ blender/sheet.png（總覽檢查圖）
#   blender -b --factory-startup -P blender/brewers.py -- --export --render --sheet
#   參數：--only cone,chemex  只處理指定器具；--pct 100  圖鑑圖解析度百分比
#
# 慣例：建模單位為公分，寫入頂點時乘 S 轉成公尺。Blender Z 向上（glTF 匯出時轉成 Y 向上）。
# 每個器具是一個根空物件 B_<draw>，子物件以自訂屬性標記用途（匯出成 glTF extras）：
#   role=fill   會依沖煮狀態裁切高度的填充體（液體、粉層）；key、profile（[[r, y], ...] 公尺，內輪廓）
#   role=anchor 定位點（drip 滴落點、kettle 手沖壺擺放點）
#   role=glass / role=flame / role=crust  網頁端特殊材質或動畫
#   role=shell  不透明的外殼（濾杯、濾紙、金屬壺身），網頁端的「剖面」會切開正面讓粉層露出來
#   role=part   會動的零件（壓桿、壓力錶指針…），是一個空物件，key 是名稱，子物件跟著動
import bpy, bmesh, json, math, os, sys

ARGS = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
arg = lambda k, d=None: ARGS[ARGS.index('--' + k) + 1] if '--' + k in ARGS else d
flag = lambda k: '--' + k in ARGS
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
ONLY = [x for x in (arg('only', '') or '').split(',') if x]
PCT = int(arg('pct', '100'))
S = 0.01
SEG = 40

# ───────── 色票（黏土粉彩） ─────────
PAL = {
    'ceramic':  ((0.93, 0.62, 0.55), 0.62, 0.0),   # 珊瑚粉陶瓷（V60）
    'cream':    ((0.96, 0.92, 0.84), 0.70, 0.0),
    'mint':     ((0.62, 0.82, 0.74), 0.65, 0.0),   # 手沖壺
    'mint_dk':  ((0.36, 0.55, 0.50), 0.65, 0.0),
    'wood':     ((0.72, 0.48, 0.30), 0.75, 0.0),
    'wood_lt':  ((0.86, 0.68, 0.48), 0.80, 0.0),
    'leather':  ((0.45, 0.28, 0.18), 0.70, 0.0),
    'metal':    ((0.70, 0.72, 0.76), 0.40, 0.6),
    'metal_dk': ((0.38, 0.40, 0.44), 0.45, 0.6),
    'paper':    ((0.93, 0.89, 0.80), 0.90, 0.0),
    'cloth':    ((0.92, 0.88, 0.80), 0.95, 0.0),
    'ground':   ((0.42, 0.26, 0.16), 0.95, 0.0),
    'liquid':   ((0.45, 0.24, 0.11), 0.25, 0.0),
    'water':    ((0.56, 0.78, 0.88), 0.20, 0.0),
    'glass':    ((0.86, 0.95, 0.96), 0.08, 0.0),
    'flame':    ((1.00, 0.62, 0.22), 0.50, 0.0),
    'counter':  ((0.74, 0.55, 0.40), 0.85, 0.0),
    'rubber':   ((0.30, 0.30, 0.32), 0.80, 0.0),
    'steel':    ((0.82, 0.84, 0.86), 0.30, 0.75),
    'copper':   ((0.80, 0.46, 0.28), 0.34, 0.75),
    'teal':     ((0.33, 0.55, 0.58), 0.60, 0.0),   # 義式機外殼
    'amber':    ((0.62, 0.46, 0.32), 0.55, 0.0),   # 聰明濾杯
    'milk':     ((0.95, 0.90, 0.80), 0.55, 0.0),
    'foam':     ((0.76, 0.58, 0.40), 0.85, 0.0),
    'sand':     ((0.80, 0.68, 0.50), 0.95, 0.0),
    'dial':     ((0.97, 0.96, 0.92), 0.60, 0.0),
    'red':      ((0.80, 0.24, 0.18), 0.55, 0.0),
}
ALPHA = {'glass': 0.22, 'liquid': 0.9, 'water': 0.75}

srgb2lin = lambda c: c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4

def material(name):
    if name in bpy.data.materials:
        return bpy.data.materials[name]
    col, rough, metal = PAL[name]
    col = tuple(srgb2lin(c) for c in col)  # 色票是 sRGB，Blender 節點吃線性值
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    b = m.node_tree.nodes.get('Principled BSDF')
    b.inputs['Base Color'].default_value = (*col, 1)
    b.inputs['Roughness'].default_value = rough
    b.inputs['Metallic'].default_value = metal
    if name in ALPHA:
        b.inputs['Alpha'].default_value = ALPHA[name]
        try: m.surface_render_method = 'BLENDED'
        except Exception: pass
    if name == 'glass':
        b.inputs['IOR'].default_value = 1.2
    if name == 'flame':
        b.inputs['Emission Color'].default_value = (*col, 1)
        b.inputs['Emission Strength'].default_value = 6.0
    m.diffuse_color = (*col, ALPHA.get(name, 1))
    return m

# ───────── 幾何工具 ─────────
def chaikin(pts, it=2, keep_ends=True):
    """把折線圓角化（黏土感）；端點固定。"""
    for _ in range(it):
        out = [pts[0]] if keep_ends else []
        for a, b in zip(pts, pts[1:]):
            out += [(0.75 * a[0] + 0.25 * b[0], 0.75 * a[1] + 0.25 * b[1]), (0.25 * a[0] + 0.75 * b[0], 0.25 * a[1] + 0.75 * b[1])]
        if keep_ends: out.append(pts[-1])
        pts = out
    return pts

def link(obj, parent):
    bpy.context.scene.collection.objects.link(obj)
    if parent: obj.parent = parent
    return obj

def mesh_obj(name, verts, faces, mat, parent, smooth=True):
    me = bpy.data.meshes.new(name)
    me.from_pydata([(x * S, y * S, z * S) for x, y, z in verts], [], faces)
    me.validate()
    if smooth: me.shade_smooth()
    me.materials.append(material(mat))
    return link(bpy.data.objects.new(name, me), parent)

def lathe(name, prof, mat, parent, seg=SEG, round_=2, closed=False, smooth=True, mod=None, rot=0.0):
    """繞 Z 軸旋轉輪廓 [(r, z), ...]（公分）。r=0 的端點收成極點；closed=True 時首尾相接（中空管壁）。
    mod(角度, z) 回傳半徑倍率，用來做摺痕與波浪；rot 是起始角（多邊形壺身對齊用）。"""
    if round_: prof = chaikin(prof, round_, keep_ends=not closed)
    verts, faces, rings = [], [], []
    for r, z in prof:
        if r <= 1e-6:
            verts.append((0, 0, z)); rings.append([len(verts) - 1] * seg)
        else:
            idx = []
            for i in range(seg):
                a = 2 * math.pi * i / seg + rot
                q = r * mod(a, z) if mod else r
                verts.append((q * math.cos(a), q * math.sin(a), z)); idx.append(len(verts) - 1)
            rings.append(idx)
    pairs = list(zip(rings, rings[1:])) + ([(rings[-1], rings[0])] if closed else [])
    for A, B in pairs:
        for i in range(seg):
            j = (i + 1) % seg
            q = [A[i], A[j], B[j], B[i]]
            q = [v for k, v in enumerate(q) if v not in q[:k]]
            if len(q) >= 3: faces.append(q)
    return mesh_obj(name, verts, faces, mat, parent, smooth)

def tube(name, path, rad, mat, parent, seg=14, round_=2):
    """沿 3D 折線掃出圓管（把手、鵝頸、支架）。"""
    if round_:
        for _ in range(round_):
            out = [path[0]]
            for a, b in zip(path, path[1:]):
                out += [tuple(0.75 * p + 0.25 * q for p, q in zip(a, b)), tuple(0.25 * p + 0.75 * q for p, q in zip(a, b))]
            out.append(path[-1]); path = out
    import mathutils
    V = [mathutils.Vector(p) for p in path]
    verts, faces = [], []
    prev_n = None
    for k, p in enumerate(V):
        t = (V[min(k + 1, len(V) - 1)] - V[max(k - 1, 0)]).normalized()
        n = (prev_n - t * prev_n.dot(t)).normalized() if prev_n else t.orthogonal().normalized()
        prev_n = n
        b = t.cross(n)
        for i in range(seg):
            a = 2 * math.pi * i / seg
            verts.append(tuple(p + rad * (math.cos(a) * n + math.sin(a) * b)))
    for k in range(len(V) - 1):
        for i in range(seg):
            j = (i + 1) % seg
            faces.append([k * seg + i, k * seg + j, (k + 1) * seg + j, (k + 1) * seg + i])
    # 端蓋
    for k in (0, len(V) - 1):
        verts.append(tuple(V[k])); c = len(verts) - 1
        for i in range(seg):
            j = (i + 1) % seg
            faces.append([c, k * seg + j, k * seg + i] if k == 0 else [c, k * seg + i, k * seg + j])
    return mesh_obj(name, verts, faces, mat, parent)

def sphere(name, c, r, mat, parent, seg=24):
    prof = [(r * math.sin(math.pi * i / 12), -r * math.cos(math.pi * i / 12)) for i in range(13)]
    o = lathe(name, prof, mat, parent, seg=seg, round_=0)
    o.location = tuple(x * S for x in c)
    return o

def box(name, c, size, mat, parent, bevel=0.3, seg=2):
    """圓角方塊：c 是中心、size 是長寬高（公分）。"""
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1.0)
    for v in bm.verts: v.co = [v.co[i] * size[i] for i in range(3)]
    if bevel: bmesh.ops.bevel(bm, geom=list(bm.edges), offset=bevel, segments=seg, profile=0.5, affect='EDGES')
    bm.verts.ensure_lookup_table()
    verts = [tuple(v.co[i] + c[i] for i in range(3)) for v in bm.verts]
    faces = [[v.index for v in f.verts] for f in bm.faces]
    bm.free()
    return mesh_obj(name, verts, faces, mat, parent, smooth=False)

def shell(*objs):
    for o in objs: o['role'] = 'shell'
    return objs[0]

def pleat(n, amp, z0, z1):
    """n 道摺痕，越靠近杯口越深。"""
    return lambda a, z: 1 + amp * max(0.0, min(1.0, (z - z0) / (z1 - z0))) * (2 * abs(((a * n / (2 * math.pi)) % 1) * 2 - 1) - 1)

def empty(name, loc, parent, **props):
    e = bpy.data.objects.new(name, None)
    e.empty_display_size = 0.02
    e.location = tuple(x * S for x in loc)
    for k, v in props.items(): e[k] = v
    return link(e, parent)

def root(name):
    return empty(name, (0, 0, 0), None)

def interp(prof, z):
    for (r0, z0), (r1, z1) in zip(prof, prof[1:]):
        if z0 <= z <= z1:
            return r0 + (r1 - r0) * (z - z0) / max(1e-9, z1 - z0)
    return prof[-1][0] if z > prof[-1][1] else prof[0][0]

def fill(name, key, inner, mat, parent, inset=0.12):
    """填充體：內輪廓（z 遞增，[(r, z)]）往內縮一點、封底封頂成實心。網頁端用裁切平面控制高度。"""
    prof = [(max(0.0, r - inset), z) for r, z in inner]
    solid = [(0, prof[0][1])] + prof + [(0, prof[-1][1])]
    o = lathe(name, solid, mat, parent, round_=0)
    o['role'] = 'fill'; o['key'] = key
    o['profile'] = json.dumps([[round(r * S, 5), round(z * S, 5)] for r, z in prof])
    return o

def cut(prof, z):
    """把內輪廓截到高度 z（圖鑑靜態圖用）。"""
    out = [p for p in prof if p[1] < z]
    return out + [(interp(prof, z), z)]

# ───────── 共用道具 ─────────
def counter():
    R = root('P_counter')
    lathe('counter_top', [(0, -1.8), (15, -1.8), (15.5, -0.9), (15, 0), (0, 0)], 'counter', R, seg=56)
    return R

def kettle():
    """細口手沖壺：原點在壺底中心，鵝頸朝 -X。"""
    R = root('P_kettle')
    lathe('kettle_body', [(0, 0), (5.4, 0), (6.0, 2.5), (5.9, 7), (4.6, 10.5), (3.2, 11.2), (0, 11.2)], 'mint', R)
    lathe('kettle_lid', [(0, 11.0), (3.4, 11.0), (3.0, 11.9), (0, 12.1)], 'cream', R)
    sphere('kettle_knob', (0, 0, 12.6), 0.9, 'mint_dk', R)
    tube('kettle_neck', [(-4.6, 0, 2.2), (-7.5, 0, 3.5), (-10.5, 0, 9.0), (-12.2, 0, 11.6), (-13.8, 0, 11.0), (-14.6, 0, 10.0)], 0.55, 'mint', R)
    tube('kettle_handle', [(5.6, 0, 9.6), (9.0, 0, 9.4), (9.6, 0, 5.5), (8.4, 0, 2.2), (5.8, 0, 1.8)], 0.75, 'wood', R)
    empty('kettle_tip', (-14.7, 0, 9.8), R, role='anchor', key='tip')
    return R

def server(R, z0=0, scale=1.0):
    """玻璃分享壺（Hario 風），回傳 (內輪廓, 壺口高度)。"""
    s = scale
    outer = [(0, z0), (4.6 * s, z0), (5.6 * s, z0 + 2.5 * s), (5.7 * s, z0 + 6 * s), (4.9 * s, z0 + 10 * s), (4.6 * s, z0 + 11.5 * s)]
    inner = [(4.25 * s, z0 + 0.55), (5.25 * s, z0 + 2.7 * s), (5.35 * s, z0 + 6 * s), (4.55 * s, z0 + 10 * s), (4.25 * s, z0 + 11.4 * s)]
    g = lathe('srv_glass', outer + list(reversed(inner)) + [(0, z0 + 0.55)], 'glass', R)
    g['role'] = 'glass'
    tube('srv_handle', [(-5.4 * s, 0, z0 + 9.5 * s), (-8.4 * s, 0, z0 + 9 * s), (-8.6 * s, 0, z0 + 5 * s), (-5.6 * s, 0, z0 + 3.5 * s)], 0.55, 'glass', R)['role'] = 'glass'
    return [(0.0, z0 + 0.55)] + inner, z0 + 11.5 * s

# ───────── 器具 ─────────
def build_cone(static=False):
    R = root('B_cone')
    cup_in, top = server(R)
    fill('cone_cup', 'cup', [(r, z) for r, z in cup_in[1:] if z <= top - 2], 'liquid', R)
    z0 = top
    # V60：底盤＋圓錐杯身＋側把手
    lathe('cone_plate', [(1.4, z0), (5.6, z0), (5.9, z0 + 0.35), (5.6, z0 + 0.7), (1.4, z0 + 0.7)], 'ceramic', R, closed=True, round_=1)
    outer = [(1.6, z0 + 0.4), (6.1, z0 + 8.6), (6.5, z0 + 9.0)]
    inner = [(6.1, z0 + 9.1), (5.7, z0 + 8.6), (1.0, z0 + 0.9)]
    shell(lathe('cone_body', outer + inner, 'ceramic', R, closed=True))
    lathe('cone_foot', [(1.2, z0 + 0.1), (2.7, z0 + 0.1), (2.5, z0 + 1.9), (1.2, z0 + 1.9)], 'ceramic', R, closed=True, round_=1)
    tube('cone_handle', [(-5.2, 0, z0 + 7.0), (-8.4, 0, z0 + 6.6), (-8.6, 0, z0 + 3.6), (-5.0, 0, z0 + 2.2), (-2.9, 0, z0 + 2.4)], 0.75, 'ceramic', R)
    # 濾紙（略高出杯緣）＋粉層＋液體
    pin = [(0.9, z0 + 1.0), (5.55, z0 + 8.9), (5.9, z0 + 9.6)]
    shell(lathe('cone_paper', [(0.6, z0 + 0.95)] + pin[1:] + [(5.75, z0 + 9.6), (5.4, z0 + 8.95), (0.45, z0 + 1.1)], 'paper', R, closed=True, round_=1))
    cone_in = [(0.7, z0 + 1.15), (5.35, z0 + 9.0)]
    fill('cone_bed', 'bed', cone_in, 'ground', R, inset=0.05)
    fill('cone_liq', 'up', cone_in, 'liquid', R, inset=0.1)
    empty('cone_drip', (0, 0, z0 + 0.2), R, role='anchor', key='drip')
    empty('cone_kettle', (17.0, 0, z0 + 13.5), R, role='anchor', key='kettle')
    return R

def build_chemex(static=False):
    R = root('B_chemex')
    W = 10.5  # 腰部高度
    outer = [(0, 0), (6.2, 0), (6.7, 1.2), (6.4, 4.5), (2.4, W - 0.5), (2.1, W + 0.5), (6.9, W + 12.5), (7.2, W + 13.1)]
    inner = [(6.8, W + 13.2), (6.6, W + 12.6), (1.7, W + 0.55), (2.0, W - 0.5), (6.05, 4.5), (6.3, 1.2), (5.8, 0.5), (0, 0.5)]
    lathe('chemex_glass', outer + inner, 'glass', R)['role'] = 'glass'
    # 木頭腰箍＋皮繩＋木珠
    lathe('chemex_collar', [(4.1, W - 2.6), (2.55, W - 0.5), (2.25, W + 0.5), (3.17, W + 2.8), (3.9, W + 2.8), (3.0, W + 0.5), (3.3, W - 0.5), (4.8, W - 2.6)], 'wood', R, closed=True)
    lathe('chemex_tie', [(3.25, W - 0.75), (3.75, W - 0.6), (3.75, W - 0.25), (3.25, W - 0.15)], 'leather', R, closed=True, round_=1)
    sphere('chemex_bead', (0, -4.0, W - 1.4), 0.75, 'wood_lt', R)
    tube('chemex_cord', [(0, -3.6, W - 0.4), (0.4, -4.1, W - 0.9), (0, -4.1, W - 2.6)], 0.16, 'leather', R, seg=8)
    # 厚濾紙（高出杯口）
    shell(lathe('chemex_paper', [(1.5, W + 0.8), (6.4, W + 12.4), (6.6, W + 14.4), (6.35, W + 14.4), (6.2, W + 12.5), (1.25, W + 1.0)], 'paper', R, closed=True, round_=1))
    funnel = [(1.3, W + 1.2), (6.05, W + 12.5)]
    fill('chemex_bed', 'bed', funnel, 'ground', R, inset=0.05)
    fill('chemex_liq', 'up', funnel, 'liquid', R, inset=0.1)
    fill('chemex_cup', 'cup', [(5.8, 0.5), (6.3, 1.2), (6.05, 4.5), (3.4, W - 2.6)], 'liquid', R)
    empty('chemex_drip', (0, 0, W + 0.4), R, role='anchor', key='drip')
    empty('chemex_kettle', (17.0, 0, W + 18.0), R, role='anchor', key='kettle')
    return R

def build_siphon(static=False):
    R = root('B_siphon')
    # 底座＋酒精燈＋火焰
    lathe('sy_base', [(0, 0), (7.5, 0), (7.8, 0.6), (7.4, 1.3), (0, 1.3)], 'metal_dk', R)
    lathe('sy_lamp', [(0, 1.3), (3.2, 1.3), (3.6, 2.6), (3.0, 4.2), (1.0, 4.6), (0, 4.6)], 'glass', R)['role'] = 'glass'
    lathe('sy_lamp_fuel', [(0, 1.5), (2.9, 1.5), (3.2, 2.6), (2.9, 3.1), (0, 3.1)], 'water', R)
    lathe('sy_wick', [(0, 4.4), (0.7, 4.4), (0.7, 5.3), (0, 5.4)], 'metal', R)
    f = lathe('sy_flame', [(0, 5.3), (0.8, 5.55), (0.95, 6.1), (0.5, 6.8), (0, 7.4)], 'flame', R, seg=20)
    f['role'] = 'flame'
    # 支架：直桿＋夾環
    tube('sy_rod', [(-7.0, 0, 1.0), (-7.0, 0, 32)], 0.45, 'metal', R, round_=0)
    C, Rg = 13.0, 5.6
    U = C + Rg + 1.2
    lathe('sy_clamp', [(4.7, U + 6.6), (5.2, U + 6.6), (5.2, U + 7.6), (4.7, U + 7.6)], 'metal', R, closed=True, round_=1)
    tube('sy_arm', [(-7.0, 0, U + 7.1), (-5.1, 0, U + 7.1)], 0.4, 'metal', R, round_=0)
    lathe('sy_ring', [(5.6, C - 0.35), (6.2, C - 0.35), (6.2, C + 0.35), (5.6, C + 0.35)], 'metal', R, closed=True, round_=1)
    tube('sy_ring_arm', [(-7.0, 0, C), (-6.1, 0, C)], 0.35, 'metal', R, round_=0)
    # 下壺（球）
    gl = [(Rg * math.sin(math.pi * i / 16), C - Rg * math.cos(math.pi * i / 16)) for i in range(0, 15)]
    glo = gl + [(1.7, C + Rg + 0.6), (1.8, C + Rg + 2.4)]
    gli = [(1.4, C + Rg + 2.4), (1.35, C + Rg + 0.6)] + [(max(0.0, r - 0.35), z + (0.35 if i == 0 else 0)) for i, (r, z) in reversed(list(enumerate(gl)))][:-1] + [(0, C - Rg + 0.35)]
    lathe('sy_lower', glo + gli, 'glass', R, round_=1)['role'] = 'glass'
    Ri = Rg - 0.45
    zs = [C - Ri + 0.05 + (2 * Ri * 0.93) * i / 15 for i in range(16)]
    fill('sy_low', 'low', [(math.sqrt(max(0.0, Ri * Ri - (z - C) ** 2)), z) for z in zs], 'water', R, inset=0.0)
    # 上座：長管＋碗身＋膠圈
    up_out = [(0.55, C - Rg + 1.6), (0.55, U + 1.0), (1.3, U + 1.6), (4.2, U + 4.0), (4.6, U + 6.0), (4.6, U + 13.5), (4.85, U + 14.0)]
    up_in = [(4.3, U + 14.0), (4.25, U + 13.5), (4.25, U + 6.0), (3.85, U + 4.1), (1.1, U + 1.95), (0.35, U + 1.2), (0.35, C - Rg + 1.6)]
    lathe('sy_upper', up_out + up_in, 'glass', R, closed=True, round_=1)['role'] = 'glass'
    lathe('sy_gasket', [(0.6, C + Rg + 0.3), (1.35, C + Rg + 0.3), (1.35, C + Rg + 1.6), (0.6, C + Rg + 1.6)], 'rubber', R, closed=True, round_=1)
    lathe('sy_filter', [(0, U + 2.25), (1.4, U + 2.25), (1.4, U + 2.55), (0, U + 2.55)], 'cloth', R, round_=1)
    fill('sy_up', 'up', [(1.2, U + 2.6), (3.85, U + 4.4), (4.1, U + 6.0), (4.1, U + 13.0)], 'liquid', R, inset=0.0)
    cr = lathe('sy_crust', [(0, 0), (1, 0), (1, 1.0), (0, 1.0)], 'ground', R, round_=0)
    cr['role'] = 'crust'
    return R

def mug(R, name, x, y, r, h, mat='cream', z0=0.0, key='cup', handle=True):
    """小杯子（內部有填充體 key）；y 往前是負的。"""
    G = empty(name + '_at', (x, y, z0), R)
    lathe(name, [(0, 0), (r * 0.72, 0), (r * 0.95, h * 0.25), (r, h), (r - 0.35, h), (r * 0.95 - 0.35, h * 0.28), (r * 0.7, 0.5), (0, 0.5)], mat, G, round_=1)
    if handle: tube(name + '_h', [(r * 0.95, 0, h * 0.82), (r + 1.7, 0, h * 0.78), (r + 1.7, 0, h * 0.32), (r * 0.93, 0, h * 0.28)], 0.38, mat, G, seg=10)
    fill(name + '_fill', key, [(r * 0.7, 0.52), (r * 0.95 - 0.35, h * 0.28), (r - 0.38, h - 0.4)], 'liquid', G, inset=0.02)
    return G

def build_origami(static=False):
    R = root('B_origami')
    cup_in, top = server(R)
    fill('og_cup', 'cup', [(r, z) for r, z in cup_in[1:] if z <= top - 2], 'liquid', R)
    z0 = top
    # 木環底座＋20 道摺痕的瓷杯
    lathe('og_ring', [(2.7, z0), (5.7, z0), (5.9, z0 + 0.4), (5.7, z0 + 0.8), (2.7, z0 + 0.8)], 'wood_lt', R, closed=True, round_=1)
    pl = pleat(20, 0.075, z0 + 0.8, z0 + 7)
    outer = [(1.5, z0 + 0.3), (2.9, z0 + 1.6), (4.4, z0 + 4.6), (6.5, z0 + 8.9)]
    inner = [(6.15, z0 + 9.0), (4.05, z0 + 4.7), (2.5, z0 + 1.8), (1.0, z0 + 0.7)]
    shell(lathe('og_body', outer + inner, 'mint', R, closed=True, round_=0, seg=120, mod=pl))
    shell(lathe('og_paper', [(0.6, z0 + 0.95), (5.35, z0 + 8.9), (5.7, z0 + 9.6), (5.55, z0 + 9.6), (5.2, z0 + 8.95), (0.45, z0 + 1.1)], 'paper', R, closed=True, round_=0))
    cone_in = [(0.7, z0 + 1.15), (5.15, z0 + 9.0)]
    fill('og_bed', 'bed', cone_in, 'ground', R, inset=0.05)
    fill('og_liq', 'up', cone_in, 'liquid', R, inset=0.1)
    empty('og_drip', (0, 0, z0 + 0.2), R, role='anchor', key='drip')
    empty('og_kettle', (17.0, 0, z0 + 13.5), R, role='anchor', key='kettle')
    return R

def build_flat(static=False):
    R = root('B_flat')
    cup_in, top = server(R)
    fill('fl_cup', 'cup', [(r, z) for r, z in cup_in[1:] if z <= top - 2], 'liquid', R)
    z0 = top
    # 平底不鏽鋼濾杯＋波浪濾紙
    lathe('fl_plate', [(1.0, z0), (5.6, z0), (5.8, z0 + 0.3), (5.6, z0 + 0.6), (1.0, z0 + 0.6)], 'steel', R, closed=True, round_=1)
    shell(lathe('fl_body', [(0.8, z0 + 0.5), (3.1, z0 + 0.5), (3.5, z0 + 1.1), (5.7, z0 + 6.9), (6.2, z0 + 7.0), (6.2, z0 + 7.3), (5.5, z0 + 7.25), (3.25, z0 + 1.3), (2.9, z0 + 0.85), (0.8, z0 + 0.85)], 'steel', R, closed=True, round_=1))
    tube('fl_handle', [(-5.0, 0, z0 + 6.2), (-8.2, 0, z0 + 6.0), (-8.5, 0, z0 + 3.2), (-5.4, 0, z0 + 2.2), (-3.7, 0, z0 + 2.2)], 0.55, 'rubber', R)
    wave = pleat(24, 0.055, z0 + 0.9, z0 + 3.5)
    shell(lathe('fl_paper', [(0.05, z0 + 0.9), (2.8, z0 + 0.9), (3.1, z0 + 1.3), (5.2, z0 + 7.0), (5.5, z0 + 8.0), (5.38, z0 + 8.0), (5.05, z0 + 7.0), (2.95, z0 + 1.35), (2.7, z0 + 1.02), (0.05, z0 + 1.02)], 'paper', R, closed=True, round_=0, seg=144, mod=wave))
    inn = [(2.65, z0 + 1.05), (2.88, z0 + 1.4), (4.85, z0 + 7.0)]
    fill('fl_bed', 'bed', inn, 'ground', R, inset=0.02)
    fill('fl_liq', 'up', inn, 'liquid', R, inset=0.07)
    empty('fl_drip', (0, 0, z0 + 0.2), R, role='anchor', key='drip')
    empty('fl_kettle', (17.0, 0, z0 + 12.0), R, role='anchor', key='kettle')
    return R

def build_clever(static=False):
    R = root('B_clever')
    cup_in, top = server(R)
    fill('cv_cup', 'cup', [(r, z) for r, z in cup_in[1:] if z <= top - 2], 'liquid', R)
    z0 = top
    lathe('cv_foot', [(1.6, z0), (5.4, z0), (5.6, z0 + 0.5), (4.6, z0 + 1.1), (3.2, z0 + 1.5), (1.6, z0 + 1.5)], 'amber', R, closed=True, round_=1)
    v = empty('cv_valve', (0, 0, z0 + 0.55), R, role='part', key='valve')
    lathe('cv_valve_disc', [(0, -0.35), (1.3, -0.35), (1.5, 0), (1.3, 0.35), (0, 0.35)], 'red', v, round_=1)
    shell(lathe('cv_body', [(1.2, z0 + 1.2), (2.9, z0 + 1.4), (6.5, z0 + 9.8), (7.0, z0 + 10.0), (7.0, z0 + 10.4), (6.2, z0 + 10.3), (2.6, z0 + 1.8), (1.2, z0 + 1.6)], 'amber', R, closed=True, round_=1))
    tube('cv_handle', [(-5.6, 0, z0 + 8.2), (-9.2, 0, z0 + 8.0), (-9.4, 0, z0 + 4.2), (-6.0, 0, z0 + 3.4), (-3.8, 0, z0 + 3.6)], 0.7, 'amber', R)
    shell(lathe('cv_paper', [(0.1, z0 + 1.65), (2.35, z0 + 1.75), (5.95, z0 + 10.1), (6.15, z0 + 10.9), (6.0, z0 + 10.9), (5.8, z0 + 10.15), (2.22, z0 + 1.9), (0.1, z0 + 1.8)], 'paper', R, closed=True, round_=1))
    inn = [(2.15, z0 + 1.9), (5.6, z0 + 9.9)]
    fill('cv_bed', 'bed', inn, 'ground', R, inset=0.02)
    fill('cv_liq', 'up', inn, 'liquid', R, inset=0.07)
    empty('cv_drip', (0, 0, z0 + 0.2), R, role='anchor', key='drip')
    empty('cv_kettle', (17.0, 0, z0 + 14.5), R, role='anchor', key='kettle')
    return R

def build_press(static=False):
    R = root('B_press')
    r = 4.8
    lathe('pr_glass', [(0, 0.9), (r - 0.4, 0.9), (r, 1.4), (r, 17.4), (r + 0.25, 17.9), (r - 0.1, 17.9), (r - 0.28, 17.3), (r - 0.28, 1.6), (r - 0.6, 1.2), (0, 1.2)], 'glass', R, round_=1)['role'] = 'glass'
    # 金屬框：底盤、上下箍、四根直條、把手
    lathe('pr_base', [(0, 0), (r + 0.5, 0), (r + 0.6, 0.4), (r + 0.5, 0.85), (0, 0.85)], 'steel', R, round_=1)
    for i, z in enumerate((2.2, 14.6)):
        lathe('pr_hoop%d' % i, [(r + 0.05, z), (r + 0.32, z), (r + 0.32, z + 0.7), (r + 0.05, z + 0.7)], 'steel', R, closed=True, round_=0)
    for i in range(4):
        a = math.radians(45 + 90 * i); c, d = math.cos(a) * (r + 0.25), math.sin(a) * (r + 0.25)
        tube('pr_bar%d' % i, [(c, d, 0.5), (c, d, 15.2)], 0.22, 'steel', R, seg=8, round_=0)
    tube('pr_handle', [(r + 0.2, 0, 14.9), (r + 4.0, 0, 14.6), (r + 4.3, 0, 8.5), (r + 3.4, 0, 3.2), (r + 0.2, 0, 2.6)], 0.62, 'rubber', R)
    # 壓桿：原點在濾網中心
    P = empty('pr_plunger', (0, 0, 15), R, role='part', key='plunger')
    lathe('pr_mesh', [(0, -0.25), (r - 0.5, -0.25), (r - 0.34, 0.05), (r - 0.5, 0.35), (0, 0.35)], 'steel', P, round_=1)
    tube('pr_coil', [((r - 0.45) * math.cos(t * math.pi / 12), (r - 0.45) * math.sin(t * math.pi / 12), 0.4) for t in range(25)], 0.14, 'metal', P, seg=6, round_=0)
    tube('pr_rod', [(0, 0, 0.3), (0, 0, 19.5)], 0.24, 'steel', P, seg=10, round_=0)
    sphere('pr_knob', (0, 0, 20.2), 1.0, 'rubber', P)
    L = empty('pr_lid', (0, 0, 17.95), R, role='part', key='lid')
    lathe('pr_lid_top', [(0.35, 0), (r + 0.35, 0), (r + 0.45, 0.35), (r + 0.1, 0.9), (2.2, 1.5), (0.35, 1.6)], 'steel', L, closed=True, round_=1)
    inn = [(r - 0.65, 1.25), (r - 0.32, 1.7), (r - 0.32, 17.0)]
    fill('pr_bed', 'bed', inn, 'ground', R, inset=0.0)
    fill('pr_brew', 'brew', inn, 'liquid', R, inset=0.03)
    mug(R, 'pr_mug', -9.6, -4.2, 3.7, 7.6, 'ceramic')
    empty('pr_kettle', (17.0, 0, 20.5), R, role='anchor', key='kettle')
    return R

def build_aero(static=False):
    R = root('B_aero')
    G = mug(R, 'ae_mug', 0, 0, 4.3, 9.0, 'ceramic')
    r, z0 = 3.0, 9.2
    lathe('ae_flange', [(r - 0.1, z0 + 0.6), (5.6, z0 + 0.6), (5.7, z0 + 0.85), (5.6, z0 + 1.1), (r - 0.1, z0 + 1.1)], 'rubber', R, seg=6, closed=True, round_=0, smooth=False)
    lathe('ae_cap', [(0, z0 - 0.5), (r + 0.1, z0 - 0.5), (r + 0.35, z0), (r + 0.35, z0 + 0.6), (r + 0.05, z0 + 0.6), (r + 0.05, z0), (0, z0 - 0.1)], 'rubber', R, round_=1)
    lathe('ae_chamber', [(r + 0.2, z0), (r + 0.2, z0 + 13.0), (r + 0.55, z0 + 13.4), (r - 0.02, z0 + 13.4), (r - 0.05, z0)], 'glass', R, closed=True, round_=0)['role'] = 'glass'
    for i in range(1, 5):
        lathe('ae_mark%d' % i, [(r + 0.21, z0 + i * 2.6), (r + 0.26, z0 + i * 2.6), (r + 0.26, z0 + i * 2.6 + 0.12), (r + 0.21, z0 + i * 2.6 + 0.12)], 'dial', R, closed=True, round_=0)
    P = empty('ae_plunger', (0, 0, z0 + 12), R, role='part', key='plunger')
    lathe('ae_seal', [(0, 0), (r - 0.6, 0), (r - 0.08, 0.35), (r - 0.08, 1.1), (r - 0.4, 1.5), (0, 1.5)], 'rubber', P, round_=1)
    lathe('ae_tube', [(r - 0.45, 1.3), (r - 0.45, 13.2), (r - 0.75, 13.2), (r - 0.75, 1.3)], 'glass', P, closed=True, round_=0)['role'] = 'glass'
    lathe('ae_top', [(0, 13.0), (r + 0.4, 13.0), (r + 0.55, 13.35), (r + 0.4, 13.7), (0, 13.7)], 'metal_dk', P, round_=1)
    inn = [(r - 0.1, z0 + 0.05), (r - 0.1, z0 + 12.6)]
    fill('ae_bed', 'bed', inn, 'ground', R, inset=0.0)
    fill('ae_brew', 'brew', inn, 'liquid', R, inset=0.03)
    empty('ae_drip', (0, 0, z0 - 0.5), R, role='anchor', key='drip')
    empty('ae_kettle', (17.0, 0, z0 + 15.5), R, role='anchor', key='kettle')
    return R

def build_jar(static=False):
    R = root('B_jar')
    r = 5.8
    lathe('jr_glass', [(0, 0), (r - 0.6, 0), (r, 0.7), (r, 15.0), (r - 1.0, 17.0), (r - 1.0, 18.6), (r - 1.3, 18.6), (r - 1.3, 16.9), (r - 0.3, 14.9), (r - 0.3, 0.9), (r - 0.8, 0.45), (0, 0.45)], 'glass', R)['role'] = 'glass'
    lathe('jr_lid', [(0, 18.2), (r - 0.75, 18.2), (r - 0.6, 18.6), (r - 0.6, 19.8), (r - 0.9, 20.2), (0, 20.2)], 'wood_lt', R, round_=1)
    lathe('jr_band', [(r - 1.0, 17.1), (r - 0.75, 17.1), (r - 0.75, 17.9), (r - 1.0, 17.9)], 'metal', R, closed=True, round_=0)
    inn = [(r - 0.8, 0.5), (r - 0.34, 1.0), (r - 0.34, 14.8), (r - 1.3, 16.8)]
    fill('jr_bed', 'bed', inn, 'ground', R, inset=0.0)
    fill('jr_brew', 'brew', inn, 'liquid', R, inset=0.03)
    return R

def build_espresso(static=False):
    R = root('B_espresso')
    # 機身：後背、沖煮頭、滴水盤（正面朝 -Y）
    box('es_back', (0, 9.0, 13.0), (22, 7, 26), 'teal', R, bevel=1.0, seg=3)
    box('es_head', (0, 2.2, 22.5), (22, 11, 7), 'teal', R, bevel=1.0, seg=3)
    box('es_trim', (0, -3.35, 20.2), (18, 0.3, 0.7), 'wood_lt', R, bevel=0.1)
    box('es_tray', (0, 0.6, 0.9), (22, 12, 1.8), 'metal_dk', R, bevel=0.4)
    for i in range(7): box('es_slat%d' % i, (-7.5 + 2.5 * i, 0.2, 1.85), (1.6, 9.0, 0.2), 'steel', R, bevel=0)
    lathe('es_group', [(0, 17.0), (4.0, 17.0), (4.2, 17.4), (4.2, 19.4), (0, 19.4)], 'steel', R, round_=1)
    # 壓力錶
    G = empty('es_gauge', (7.2, -3.35, 22.8), R); G.rotation_euler = (math.radians(90), 0, 0)
    lathe('es_gauge_rim', [(0, 0), (2.3, 0), (2.3, 0.6), (2.0, 0.6), (2.0, 0.35), (0, 0.35)], 'steel', G, round_=0)
    lathe('es_gauge_face', [(0, 0.36), (1.98, 0.36), (1.98, 0.38), (0, 0.38)], 'dial', G, round_=0)
    for i in range(7):
        a = math.radians(210 - 40 * i)
        tube('es_tick%d' % i, [(1.45 * math.cos(a), 1.45 * math.sin(a), 0.42), (1.8 * math.cos(a), 1.8 * math.sin(a), 0.42)], 0.06, 'rubber', G, seg=5, round_=0)
    N = empty('es_needle', (0, 0, 0.5), G, role='part', key='needle')
    tube('es_needle_m', [(-0.35, 0, 0), (1.5, 0, 0)], 0.1, 'red', N, seg=6, round_=0)
    # 旋鈕
    for i, x in enumerate((-7.6, -4.4)):
        K = empty('es_knob%d' % i, (x, -3.35, 22.8), R); K.rotation_euler = (math.radians(90), 0, 0)
        lathe('es_knob_m%d' % i, [(0, 0), (1.1, 0), (1.0, 0.8), (0, 0.8)], 'wood_lt' if i else 'cream', K, round_=1)
    # 沖煮把手（剖面會露出粉餅）
    shell(lathe('es_basket', [(0, 13.3), (1.4, 13.3), (3.3, 13.9), (3.55, 14.4), (3.55, 16.9), (3.0, 16.9), (3.0, 14.5), (0, 14.4)], 'steel', R, round_=0))
    lathe('es_pf_ring', [(3.0, 16.45), (3.95, 16.45), (3.95, 17.0), (3.0, 17.0)], 'steel', R, closed=True, round_=0)
    tube('es_pf_neck', [(3.3, 0, 15.6), (6.2, 0, 15.4)], 0.55, 'steel', R, round_=0)
    tube('es_pf_handle', [(6.0, 0, 15.4), (9.0, 0, 15.2), (15.0, 0, 14.6)], 1.15, 'wood', R)
    lathe('es_spout', [(0, 12.2), (0.55, 12.2), (0.75, 13.4), (0, 13.4)], 'steel', R, round_=0)
    fill('es_bed', 'bed', [(2.95, 14.45), (2.95, 16.9)], 'ground', R, inset=0.0)
    # 玻璃杯
    r, h, z0 = 3.1, 7.0, 1.95
    lathe('es_glass', [(0, z0), (r - 0.7, z0), (r - 0.4, z0 + 0.5), (r, z0 + h), (r - 0.22, z0 + h), (r - 0.62, z0 + 0.8), (0, z0 + 0.6)], 'glass', R, round_=1)['role'] = 'glass'
    fill('es_cup', 'cup', [(r - 0.8, z0 + 0.7), (r - 0.26, z0 + h - 0.5)], 'liquid', R, inset=0.0)
    f = lathe('es_crema', [(0, 0), (1, 0), (1, 1.0), (0, 1.0)], 'foam', R, round_=0); f['role'] = 'foam'
    empty('es_drip', (0, 0, 12.2), R, role='anchor', key='drip')
    return R

def build_moka(static=False):
    R = root('B_moka')
    oct_ = dict(seg=8, smooth=False, round_=0, rot=math.pi / 8)
    # 瓦斯爐架＋火焰
    lathe('mk_burner', [(0, 0), (3.6, 0), (3.8, 0.5), (2.6, 1.0), (0, 1.0)], 'metal_dk', R, round_=1)
    for i in range(4):
        a = math.radians(45 + 90 * i)
        tube('mk_grate%d' % i, [(6.8 * math.cos(a), 6.8 * math.sin(a), 0), (6.8 * math.cos(a), 6.8 * math.sin(a), 2.5), (2.4 * math.cos(a), 2.4 * math.sin(a), 2.5)], 0.32, 'metal_dk', R, seg=8, round_=1)
    for i in range(8):
        a = math.radians(45 * i)
        f = lathe('mk_flame%d' % i, [(0, 0), (0.42, 0.25), (0.36, 0.8), (0, 1.7)], 'flame', R, seg=10, round_=1)
        f.location = (2.5 * math.cos(a) * S, 2.5 * math.sin(a) * S, 0.9 * S); f['role'] = 'flame'
    z = 2.8
    shell(lathe('mk_boiler', [(0, z), (5.0, z), (5.1, z + 0.4), (4.1, z + 6.4), (4.1, z + 7.0), (3.75, z + 7.0), (3.75, z + 6.4), (4.7, z + 0.7), (0, z + 0.5)], 'metal', R, **oct_))
    fill('mk_low', 'low', [(4.25, z + 0.55), (3.45, z + 6.0)], 'water', R, inset=0.0)
    # 粉槽（漏斗）
    shell(lathe('mk_funnel', [(0.55, z + 1.2), (0.55, z + 3.7), (2.9, z + 4.1), (2.9, z + 6.95), (2.75, z + 6.95), (2.75, z + 4.25), (0.4, z + 3.85), (0.4, z + 1.2)], 'steel', R, closed=True, round_=0))
    fill('mk_bed', 'bed', [(2.7, z + 4.3), (2.7, z + 6.9)], 'ground', R, inset=0.0)
    lathe('mk_ring', [(3.0, z + 7.0), (4.5, z + 7.0), (4.6, z + 7.3), (4.6, z + 8.0), (4.4, z + 8.3), (3.0, z + 8.3)], 'metal_dk', R, closed=True, round_=1)
    # 上壺
    shell(lathe('mk_top', [(0, z + 8.3), (3.9, z + 8.3), (3.8, z + 9.0), (4.7, z + 15.4), (4.4, z + 15.4), (3.5, z + 9.2), (0, z + 8.8)], 'metal', R, **oct_))
    lathe('mk_column', [(0.35, z + 8.7), (0.95, z + 8.7), (0.6, z + 13.4), (0.35, z + 13.4)], 'steel', R, closed=True, round_=0)
    tube('mk_spout', [(-3.9, 0, z + 13.8), (-5.0, 0, z + 14.9), (-5.7, 0, z + 15.5)], 0.6, 'metal', R, seg=10)
    fill('mk_cup', 'cup', [(3.2, z + 8.9), (4.0, z + 14.8)], 'liquid', R, inset=0.0)
    tube('mk_handle', [(4.3, 0, z + 14.6), (7.4, 0, z + 14.9), (8.2, 0, z + 13.4), (7.8, 0, z + 8.6)], 0.75, 'rubber', R)
    # 打開的上蓋
    L = empty('mk_lid', (4.4, 0, z + 15.5), R); L.rotation_euler = (0, math.radians(68), 0)
    lathe('mk_lid_m', [(0, 0.9), (0.6, 0.9), (4.7, 0.1), (4.7, -0.15), (0, 0.5)], 'metal', L, **oct_).location = (-4.6 * S, 0, 0)
    sphere('mk_lid_knob', (-4.6, 0, 1.5), 0.75, 'rubber', L)
    empty('mk_drip', (0, 0, z + 13.4), R, role='anchor', key='drip')
    return R

def build_cezve(static=False):
    R = root('B_cezve')
    # 熱沙盤
    lathe('cz_tray', [(0, 0), (9.6, 0), (10.0, 0.5), (10.0, 2.8), (9.6, 2.8), (9.4, 0.7), (0, 0.6)], 'copper', R, seg=56, round_=1)
    lathe('cz_sand', [(0, 0.6), (9.4, 0.6), (9.4, 2.1), (7.5, 2.3), (5.6, 2.15), (0, 2.1)], 'sand', R, seg=56, round_=1)
    z = 1.7
    shell(lathe('cz_pot', [(0, z), (3.9, z), (4.6, z + 0.9), (4.5, z + 2.6), (2.95, z + 6.0), (2.9, z + 6.8), (3.7, z + 8.3), (3.5, z + 8.35), (2.65, z + 6.9), (2.7, z + 5.9), (4.2, z + 2.6), (4.3, z + 1.1), (3.7, z + 0.35), (0, z + 0.35)], 'copper', R))
    tube('cz_handle', [(3.0, 1.4, z + 7.0), (6.5, 3.2, z + 8.4), (15.5, 7.8, z + 10.6)], 0.62, 'wood', R)
    fill('cz_brew', 'brew', [(3.6, z + 0.4), (4.22, z + 1.1), (4.12, z + 2.6), (2.62, z + 5.9), (2.58, z + 6.9), (3.3, z + 8.1)], 'liquid', R, inset=0.0)
    f = lathe('cz_foam', [(0, 0), (1, 0), (1, 0.75), (0.8, 0.95), (0, 1.0)], 'foam', R, round_=1); f['role'] = 'foam'
    mug(R, 'cz_mug', -13.6, -3.0, 2.9, 4.6, 'cream')
    return R

def build_phin(static=False):
    R = root('B_phin')
    r, h = 3.9, 10.0
    lathe('ph_glass', [(0, 0), (r - 0.5, 0), (r - 0.2, 0.5), (r, h), (r - 0.28, h), (r - 0.46, 0.9), (0, 0.7)], 'glass', R, round_=1)['role'] = 'glass'
    inn = [(r - 0.52, 0.85), (r - 0.32, h - 0.6)]
    fill('ph_milk', 'milk', inn, 'milk', R, inset=0.0)
    fill('ph_cup', 'cup', inn, 'liquid', R, inset=0.0)
    z = h + 0.05
    lathe('ph_plate', [(0.6, z), (5.2, z), (5.4, z + 0.25), (5.3, z + 0.5), (0.6, z + 0.35)], 'steel', R, closed=True, round_=1)
    shell(lathe('ph_body', [(0, z + 0.3), (3.3, z + 0.3), (3.35, z + 5.9), (3.7, z + 6.2), (3.7, z + 6.4), (3.1, z + 6.2), (3.1, z + 0.6), (0, z + 0.55)], 'steel', R, round_=0))
    tube('ph_ear', [(3.3, 0, z + 5.0), (5.2, 0, z + 4.8), (5.2, 0, z + 3.0), (3.3, 0, z + 2.8)], 0.3, 'steel', R, seg=10)
    chm = [(3.05, z + 0.6), (3.05, z + 6.0)]
    fill('ph_bed', 'bed', chm, 'ground', R, inset=0.0)
    fill('ph_liq', 'up', chm, 'liquid', R, inset=0.04)
    P = empty('ph_press', (0, 0, z + 3), R, role='part', key='plunger')
    lathe('ph_press_disc', [(0, 0), (2.85, 0), (2.95, 0.15), (2.85, 0.3), (0, 0.3)], 'steel', P, round_=0)
    tube('ph_press_rod', [(0, 0, 0.2), (0, 0, 2.0)], 0.22, 'steel', P, seg=8, round_=0)
    sphere('ph_press_knob', (0, 0, 2.2), 0.42, 'steel', P, seg=14)
    empty('ph_drip', (0, 0, z), R, role='anchor', key='drip')
    empty('ph_kettle', (17.0, 0, z + 9.5), R, role='anchor', key='kettle')
    return R

def build_tower(static=False):
    R = root('B_tower')
    lathe('tw_base', [(0, 0), (9.0, 0), (9.2, 0.5), (9.0, 1.2), (0, 1.2)], 'wood', R, round_=1)
    for i, x in enumerate((-7.4, 7.4)): tube('tw_post%d' % i, [(x, 0, 1.0), (x, 0, 40)], 0.6, 'wood', R, round_=0)
    for nm, z, ri in (('hi', 31.0, 2.6), ('mid', 20.0, 2.75)):
        box('tw_bar_l' + nm, (-(7.4 + ri) / 2, 0, z), (7.4 - ri + 0.5, 1.6, 0.8), 'wood_lt', R, bevel=0.15)
        box('tw_bar_r' + nm, ((7.4 + ri) / 2, 0, z), (7.4 - ri + 0.5, 1.6, 0.8), 'wood_lt', R, bevel=0.15)
        lathe('tw_ring' + nm, [(ri, z - 0.4), (ri + 0.8, z - 0.4), (ri + 0.8, z + 0.4), (ri, z + 0.4)], 'wood_lt', R, closed=True, round_=1)
    box('tw_top', (0, 0, 40.2), (16.6, 2.0, 1.0), 'wood', R, bevel=0.25)
    # 上壺（冰水）
    C, Rg = 34.6, 4.3
    zs = [C - Rg + 0.02 + 2 * Rg * 0.93 * i / 14 for i in range(15)]
    ball = lambda q: [(math.sqrt(max(0.0, q * q - (z - C) ** 2)), z) for z in zs if abs(z - C) < q]
    lathe('tw_globe', [(0.35, C - Rg - 1.8), (0.5, C - Rg - 0.2)] + ball(Rg)[1:] + list(reversed(ball(Rg - 0.25))) + [(0.2, C - Rg - 1.8)], 'glass', R, closed=True, round_=0)['role'] = 'glass'
    fill('tw_low', 'low', ball(Rg - 0.3), 'water', R, inset=0.0)
    lathe('tw_valve', [(0, 27.6), (0.35, 27.6), (0.6, 28.0), (0.6, 28.9), (0, 28.9)], 'metal', R, round_=1)
    tube('tw_valve_h', [(0, 0, 28.5), (1.8, 0, 28.5)], 0.22, 'metal', R, seg=8, round_=0)
    # 粉杯
    r = 2.7
    lathe('tw_dripper', [(0.4, 17.6), (0.7, 18.6), (r, 19.4), (r, 26.6), (r - 0.22, 26.6), (r - 0.22, 19.6), (0.45, 18.8), (0.2, 17.6)], 'glass', R, closed=True, round_=0)['role'] = 'glass'
    lathe('tw_filter', [(0, 19.55), (r - 0.25, 19.55), (r - 0.25, 19.8), (0, 19.8)], 'cloth', R, round_=0)
    inn = [(r - 0.26, 19.8), (r - 0.26, 26.3)]
    fill('tw_bed', 'bed', inn, 'ground', R, inset=0.0)
    fill('tw_liq', 'up', inn, 'liquid', R, inset=0.03)
    # 螺旋冷卻管
    n = 90
    tube('tw_coil', [(0, 0, 17.6)] + [(1.7 * math.cos(t * 0.35) * min(1, t / 6), 1.7 * math.sin(t * 0.35) * min(1, t / 6), 17.2 - 6.0 * t / n) for t in range(n)] + [(0.4, 0, 11.0), (0, 0, 10.6)], 0.24, 'glass', R, seg=8, round_=0)['role'] = 'glass'
    cup_in, top = server(R, 1.2, 0.72)
    fill('tw_cup', 'cup', [(r_, z_) for r_, z_ in cup_in[1:] if z_ <= top - 1], 'liquid', R)
    empty('tw_drip', (0, 0, 10.6), R, role='anchor', key='drip')
    empty('tw_drip0', (0, 0, 27.6), R, role='anchor', key='drip0')
    return R

BUILD = {'cone': build_cone, 'origami': build_origami, 'flat': build_flat, 'chemex': build_chemex, 'clever': build_clever,
         'press': build_press, 'aero': build_aero, 'siphon': build_siphon, 'jar': build_jar, 'espresso': build_espresso,
         'moka': build_moka, 'cezve': build_cezve, 'phin': build_phin, 'tower': build_tower}

# 圖鑑靜態圖的狀態（和 draw.js staticState 對應）：各填充體的高度比例
STATIC = {
    'cone':   {'cup': 0.55, 'bed': 0.42, 'up': 0.62},
    'origami': {'cup': 0.5, 'bed': 0.42, 'up': 0.62},
    'flat':   {'cup': 0.5, 'bed': 0.36, 'up': 0.6},
    'chemex': {'cup': 0.55, 'bed': 0.36, 'up': 0.6},
    'clever': {'cup': 0.4, 'bed': 0.3, 'up': 0.7},
    'press':  {'brew': 0.6, 'bed': 0.16, 'cup': 0.7},
    'aero':   {'brew': 0.55, 'bed': 0.13, 'cup': 0.3},
    'siphon': {'up': 0.85, 'low': 0.12},
    'jar':    {'brew': 0.75, 'bed': 0.18},
    'espresso': {'cup': 0.45, 'bed': 0.8},
    'moka':   {'low': 0.4, 'bed': 0.95, 'cup': 0.5},
    'cezve':  {'brew': 0.7, 'cup': 0.75},
    'phin':   {'milk': 0.2, 'cup': 0.55, 'bed': 0.4, 'up': 0.6},
    'tower':  {'low': 0.6, 'bed': 0.55, 'up': 0.2, 'cup': 0.45},
}

# ───────── 場景 ─────────
def reset():
    bpy.ops.wm.read_factory_settings(use_empty=True)

def apply_static(R, draw):
    """把填充體換成截短的靜態版本（只給算圖用，不影響匯出）。"""
    st = STATIC[draw]
    surf = {}
    for o in descendants(R):
        if o.get('role') != 'fill': continue
        name, key, mat = o.name, o['key'], o.material_slots[0].material.name
        prof = [(r / S, z / S) for r, z in json.loads(o['profile'])]
        z0, z1 = prof[0][1], prof[-1][1]
        k = st.get(key, 0)
        if key == 'up' and 'bed' in st:  # 有粉層時，液面從粉層表面往上算
            z0 = z0 + (z1 - z0) * st['bed']
            k = k * 0.55
        z = z0 + (z1 - z0) * k
        if draw == 'phin' and key == 'cup': z0 = z0 + (z1 - z0) * st['milk']  # 咖啡疊在煉乳上面
        par = o.parent; bpy.data.objects.remove(o)
        if k <= 0: continue
        p = [q for q in cut(prof, z) if q[1] > z0 + 1e-3]
        p = [(interp(prof, z0), z0)] + p
        lathe(name + '_s', [(0, z0)] + p + [(0, z)], mat, par, round_=0)
        surf[key] = (z, interp(prof, z))
    for o in R.children:
        if o.get('role') == 'crust' and 'up' in surf:
            z, r = surf['up']
            o.location = (0, 0, (z - 0.9) * S); o.scale = (r, r, 1.0)
        if o.get('role') == 'foam':
            z, r = surf['cup' if draw == 'espresso' else 'brew']; h = 0.45 if draw == 'espresso' else 0.9
            o.location = (0, 0, (z - 0.05) * S); o.scale = (r, r, h)
        if o.get('role') == 'part':
            k = {('press', 'plunger'): 15.6, ('aero', 'plunger'): 16.6, ('phin', 'plunger'): 12.9}.get((draw, o['key']))
            if k: o.location = (0, 0, k * S)
            if o['key'] == 'needle': o.rotation_euler = (0, 0, math.radians(30))
    return R

def setup_render(pct):
    sc = bpy.context.scene
    sc.render.engine = 'BLENDER_EEVEE'
    sc.render.film_transparent = True
    sc.render.resolution_x = sc.render.resolution_y = 640
    sc.render.resolution_percentage = pct
    try: sc.eevee.taa_render_samples = 64
    except Exception: pass
    try: sc.view_settings.view_transform = 'Standard'
    except Exception: pass
    w = bpy.data.worlds.new('W'); sc.world = w
    w.use_nodes = True
    bg = w.node_tree.nodes['Background']
    bg.inputs['Color'].default_value = (0.95, 0.9, 0.84, 1); bg.inputs['Strength'].default_value = 0.45
    def light(name, kind, loc, rot, energy, size, col=(1, 0.96, 0.9)):
        L = bpy.data.lights.new(name, kind); L.energy = energy; L.color = col
        if kind == 'AREA': L.size = size
        o = bpy.data.objects.new(name, L); o.location = loc; o.rotation_euler = rot
        sc.collection.objects.link(o)
    light('key', 'AREA', (-0.45, -0.55, 0.75), (math.radians(45), 0, math.radians(-38)), 32, 0.6)
    light('fill', 'AREA', (0.6, -0.3, 0.35), (math.radians(70), 0, math.radians(60)), 14, 0.8, (0.9, 0.95, 1))
    light('rim', 'AREA', (0.1, 0.6, 0.6), (math.radians(-50), 0, math.radians(170)), 30, 0.4)
    cam = bpy.data.cameras.new('cam'); cam.lens = 70
    co = bpy.data.objects.new('cam', cam); sc.collection.objects.link(co); sc.camera = co
    return co

def frame_camera(co, objs, az=-32, el=24):
    import mathutils
    pts = []
    for o in objs:
        if o.type == 'MESH':
            pts += [o.matrix_world @ mathutils.Vector(c) for c in o.bound_box]
    lo = mathutils.Vector((min(p.x for p in pts), min(p.y for p in pts), min(p.z for p in pts)))
    hi = mathutils.Vector((max(p.x for p in pts), max(p.y for p in pts), max(p.z for p in pts)))
    c = (lo + hi) / 2
    rad = (hi - lo).length / 2
    d = rad / math.tan(math.atan(18 / co.data.lens) ) * 1.02
    a, e = math.radians(az), math.radians(el)
    co.location = c + mathutils.Vector((math.sin(a) * math.cos(e), -math.cos(a) * math.cos(e), math.sin(e))) * d
    co.rotation_euler = (c - co.location).to_track_quat('-Z', 'Y').to_euler()

def descendants(o):
    out = [o]
    for c in o.children: out += descendants(c)
    return out

def render_gallery(draws):
    out_dir = os.path.join(ROOT, 'img', 'gear'); os.makedirs(out_dir, exist_ok=True)
    files = []
    for d in draws:
        reset()
        co = setup_render(PCT)
        R = BUILD[d](static=True)
        apply_static(R, d)
        ct = counter(); ct.scale = (0.66, 0.66, 1)  # 圖鑑只放一塊小底座，不放手沖壺
        bpy.context.view_layer.update()
        frame_camera(co, descendants(R) + descendants(ct))
        sc = bpy.context.scene
        sc.render.image_settings.file_format = 'WEBP'
        sc.render.image_settings.color_mode = 'RGBA'
        sc.render.image_settings.quality = 82
        sc.render.filepath = os.path.join(out_dir, d + '.webp')
        bpy.ops.render.render(write_still=True)
        files.append(sc.render.filepath)
        print('RENDER', sc.render.filepath, os.path.getsize(sc.render.filepath))
    return files

def export_glb(draws):
    reset()
    counter(); kettle()
    for d in draws: BUILD[d]()
    path = os.path.join(ROOT, 'models', 'brewers.glb'); os.makedirs(os.path.dirname(path), exist_ok=True)
    bpy.ops.export_scene.gltf(filepath=path, export_format='GLB', export_extras=True, export_yup=True,
                              use_selection=False, export_cameras=False, export_lights=False, export_apply=True)
    print('EXPORT', path, os.path.getsize(path))
    bpy.ops.wm.save_as_mainfile(filepath=os.path.join(ROOT, 'blender', 'brewers.blend'))

def contact_sheet(files):
    """把圖鑑圖拼成一張總覽，方便檢查。"""
    import numpy as np
    imgs = [bpy.data.images.load(f) for f in files]
    w, h = imgs[0].size
    tiles = []
    for im in imgs:
        a = np.empty(w * h * 4, dtype=np.float32); im.pixels.foreach_get(a)
        a = a.reshape(h, w, 4)
        bg = np.array([0.86, 0.82, 0.76], dtype=np.float32)  # 鋪底色，透明處看得出邊界
        a[..., :3] = a[..., :3] * a[..., 3:4] + bg * (1 - a[..., 3:4]); a[..., 3] = 1
        tiles.append(a)
    px = np.concatenate(tiles, axis=1)
    sheet = bpy.data.images.new('sheet', w * len(imgs), h, alpha=True)
    sheet.pixels.foreach_set(px.ravel())
    sheet.filepath_raw = os.path.join(ROOT, 'blender', 'sheet.png'); sheet.file_format = 'PNG'; sheet.save()
    print('SHEET', sheet.filepath_raw)

if __name__ == '__main__':
    draws = ONLY or list(BUILD)
    files = []
    if flag('render'): files = render_gallery(draws)
    if flag('export'): export_glb(draws)
    if flag('sheet') and files: contact_sheet(files)
