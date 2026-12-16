"""
Training data for a flow-matching texture-inpainting model, from Google Scanned Objects.

  1. Downloads GSO models (CC BY 4.0, (c) Google LLC) from Gazebo Fuel, keeping only
     each model's OBJ (for its UV layout) and its texture PNG.
  2. Cuts square patches only from real texture (inside UV islands, never the empty
     atlas space between them), at a few scales, skipping flat single-colour patches.
  3. Saves them as one uint8 array: patches.npy  (N, size, size, 3), RGB.
  4. Provides random holes (make_hole_mask) and a PyTorch Dataset that returns
     augmented (patch, mask) pairs for training.

Colab:
  !python prepare_gso_patches.py --out /content/drive/MyDrive/gso_patches --max-models 300
  !python prepare_gso_patches.py --out /content/drive/MyDrive/gso_patches --preview   # sample grid

Already have GSO zips (or unzipped folders)? Skip the download:
  !python prepare_gso_patches.py --out ... --source /path/to/gso_models
"""
import argparse
import io
import json
import os
import zipfile
from concurrent.futures import ThreadPoolExecutor

import cv2
import numpy as np

FUEL_SERVERS = ["https://fuel.gazebosim.org", "https://fuel.ignitionrobotics.org"]
OWNER = "GoogleResearch"


# ---------------------------------------------------------------- download --
def list_models(max_models):
    import requests
    for base in FUEL_SERVERS:
        names, page = [], 1
        try:
            while len(names) < max_models:
                r = requests.get(f"{base}/1.0/{OWNER}/models", params={"page": page, "per_page": 100}, timeout=30)
                if r.status_code != 200:
                    break
                batch = [m["name"] for m in r.json()]
                if not batch:
                    break
                names += batch
                page += 1
        except Exception as e:                       # network / JSON problems: try the next server
            print(f"  {base}: {e}")
        if names:
            return base, names[:max_models]
    raise SystemExit("Could not list GSO models from Gazebo Fuel. Download the models yourself "
                     "and pass the folder with --source.")


def fetch_zip(base, name, cache_dir):
    import requests
    path = os.path.join(cache_dir, f"{name}.zip")
    if os.path.exists(path) and os.path.getsize(path) > 0:
        return path
    r = requests.get(f"{base}/1.0/{OWNER}/models/{name}.zip", timeout=120)
    r.raise_for_status()
    # keep only what we need (OBJ + texture) to save disk space
    keep = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(r.content)) as zin, zipfile.ZipFile(keep, "w") as zout:
        for n in zin.namelist():
            if n.lower().endswith((".obj", ".png", ".jpg")):
                zout.writestr(n, zin.read(n))
    with open(path, "wb") as f:
        f.write(keep.getvalue())
    return path


# ------------------------------------------------------------ OBJ + texture --
def parse_obj_uv_faces(text):
    """UV triangles from an OBJ: returns (uv array (M,2), faces (K,3) indexing uv)."""
    vts, faces = [], []
    for line in text.splitlines():
        if line.startswith("vt "):
            p = line.split()
            vts.append((float(p[1]), float(p[2])))
        elif line.startswith("f "):
            idx = []
            for tok in line.split()[1:]:
                parts = tok.split("/")
                if len(parts) < 2 or not parts[1]:
                    idx = []
                    break
                t = int(parts[1])
                idx.append(t - 1 if t > 0 else len(vts) + t)
            for i in range(1, len(idx) - 1):          # fan-triangulate polygons
                faces.append((idx[0], idx[i], idx[i + 1]))
    return np.array(vts, np.float64).reshape(-1, 2), np.array(faces, np.int64).reshape(-1, 3)


def island_mask(uv, faces, w, h):
    """255 where some triangle uses the texture."""
    m = np.zeros((h, w), np.uint8)
    if len(faces) == 0:
        return m
    px = np.stack([uv[:, 0] % 1.0 * w, (1 - uv[:, 1] % 1.0) * h], 1)
    tris = np.round(px[faces] * 4).astype(np.int32)
    cv2.fillPoly(m, list(tris), 255, lineType=cv2.LINE_8, shift=2)
    return m


def load_model(source):
    """(texture RGB uint8, island mask) from a GSO zip or an unzipped model folder."""
    if str(source).lower().endswith(".zip"):
        with zipfile.ZipFile(source) as z:
            names = z.namelist()
            obj = next((n for n in names if n.lower().endswith(".obj")), None)
            tex = next((n for n in names if "texture" in n.lower() and n.lower().endswith((".png", ".jpg"))),
                       next((n for n in names if n.lower().endswith((".png", ".jpg"))), None))
            if not obj or not tex:
                return None
            obj_text = z.read(obj).decode("utf-8", "ignore")
            img = cv2.imdecode(np.frombuffer(z.read(tex), np.uint8), cv2.IMREAD_COLOR)
    else:
        objs, texs = [], []
        for root, _, files in os.walk(source):
            for f in files:
                p = os.path.join(root, f)
                if f.lower().endswith(".obj"):
                    objs.append(p)
                elif f.lower().endswith((".png", ".jpg")):
                    texs.append(p)
        if not objs or not texs:
            return None
        tex = next((t for t in texs if "texture" in os.path.basename(t).lower()), texs[0])
        obj_text = open(objs[0], encoding="utf-8", errors="ignore").read()
        img = cv2.imread(tex, cv2.IMREAD_COLOR)
    if img is None:
        return None
    uv, faces = parse_obj_uv_faces(obj_text)
    h, w = img.shape[:2]
    return img[..., ::-1].copy(), island_mask(uv, faces, w, h)


# ------------------------------------------------------------------ patches --
def cut_patches(img, islands, size, per_texture, scales, rng, min_std=4.0):
    """Random square patches lying fully inside texture islands."""
    out = []
    for s in scales:
        im = img if s == 1 else cv2.resize(img, None, fx=s, fy=s, interpolation=cv2.INTER_AREA)
        isl = islands if s == 1 else cv2.resize(islands, (im.shape[1], im.shape[0]), interpolation=cv2.INTER_NEAREST)
        if min(im.shape[:2]) < size:
            continue
        # a top-left corner is valid if the whole size x size square is inside an island
        inside = cv2.erode((isl > 0).astype(np.uint8), np.ones((size, size), np.uint8),
                           anchor=(0, 0), borderType=cv2.BORDER_CONSTANT, borderValue=0)
        ys, xs = np.nonzero(inside[: im.shape[0] - size + 1, : im.shape[1] - size + 1])
        if len(ys) == 0:
            continue
        want = max(1, per_texture // len(scales))
        tries = 0
        while want > 0 and tries < want * 6:
            tries += 1
            k = rng.integers(len(ys))
            p = im[ys[k]:ys[k] + size, xs[k]:xs[k] + size]
            if p.reshape(-1, 3).std(0).mean() < min_std:      # skip flat single-colour patches
                continue
            out.append(p.copy())
            want -= 1
    return out


# -------------------------------------------------------------------- holes --
def make_hole_mask(size, rng, coverage=(0.1, 0.5)):
    """Random hole mask (uint8, 1 = hole) mixing three shapes seen in scans:
    smooth blotches, brush strokes and irregular noise patches."""
    target = rng.uniform(*coverage)
    m = np.zeros((size, size), np.uint8)
    for _ in range(40):
        if m.mean() >= target:
            break
        kind = rng.integers(3)
        if kind == 0:                                    # blotch: rotated ellipse
            c = tuple(int(v) for v in rng.integers(0, size, 2))
            ax = tuple(int(v) for v in rng.integers(size // 16, size // 4, 2))
            cv2.ellipse(m, c, ax, float(rng.uniform(0, 180)), 0, 360, 1, -1)
        elif kind == 1:                                  # brush stroke: thick random polyline
            pts = [rng.integers(0, size, 2)]
            for _ in range(rng.integers(2, 6)):
                step = rng.normal(0, size / 5, 2)
                pts.append(np.clip(pts[-1] + step, 0, size - 1))
            cv2.polylines(m, [np.array(pts, np.int32)], False, 1, int(rng.integers(size // 32 + 1, size // 10 + 2)))
        else:                                            # irregular patch: blurred noise threshold
            n = cv2.GaussianBlur(rng.random((size, size)).astype(np.float32), (0, 0), size / 12)
            m |= (n > np.quantile(n, 1 - rng.uniform(0.05, 0.25))).astype(np.uint8)
    # roughen the edges a little, like real unseen regions
    edge = cv2.GaussianBlur(rng.random((size, size)).astype(np.float32), (0, 0), 1.5)
    m = (cv2.GaussianBlur(m.astype(np.float32), (0, 0), 2) + 0.3 * (edge - 0.5) > 0.5).astype(np.uint8)
    return m


class PatchHoleDataset:
    """PyTorch dataset: (patch in [-1,1] as 3xHxW float, mask 1xHxW float, 1 = hole).
    Random flips, 90-degree turns, slight colour jitter, and a fresh hole every time."""
    def __init__(self, npy_path, coverage=(0.1, 0.5), seed=0):
        self.x = np.load(npy_path, mmap_mode="r")
        self.coverage = coverage
        self.seed = seed

    def __len__(self):
        return len(self.x)

    def __getitem__(self, i):
        import torch
        rng = np.random.default_rng((self.seed, i, int.from_bytes(os.urandom(4), "little")))
        p = np.asarray(self.x[i], np.float32) / 127.5 - 1.0
        if rng.random() < 0.5:
            p = p[:, ::-1]
        p = np.rot90(p, int(rng.integers(4)))
        p = np.clip(p * rng.uniform(0.9, 1.1) + rng.uniform(-0.05, 0.05, 3), -1, 1).astype(np.float32)
        m = make_hole_mask(p.shape[0], rng, self.coverage)
        return (torch.from_numpy(np.ascontiguousarray(p.transpose(2, 0, 1))),
                torch.from_numpy(m[None].astype(np.float32)))


def save_preview(npy_path, out_png, n=8, seed=0):
    """Grid: real patch / patch with hole (grey) / mask, for n random patches."""
    x = np.load(npy_path, mmap_mode="r")
    rng = np.random.default_rng(seed)
    rows = []
    for i in rng.choice(len(x), min(n, len(x)), replace=False):
        p = np.asarray(x[i])
        m = make_hole_mask(p.shape[0], rng)
        holed = p.copy(); holed[m > 0] = 128
        rows.append(np.hstack([p, holed, np.repeat(m[..., None] * 255, 3, 2)]))
    cv2.imwrite(out_png, np.vstack(rows)[..., ::-1])


# -------------------------------------------------------------------- main --
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True, help="folder for patches.npy (put it on Drive)")
    ap.add_argument("--source", help="folder of GSO .zip files or unzipped model folders (skips download)")
    ap.add_argument("--cache", default="/content/gso_zips", help="where downloaded zips are kept")
    ap.add_argument("--max-models", type=int, default=300)
    ap.add_argument("--size", type=int, default=128, help="patch size in pixels")
    ap.add_argument("--per-texture", type=int, default=200, help="patches per model texture")
    ap.add_argument("--scales", default="1,0.5", help="texture scales to cut from (detail + context)")
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--preview", action="store_true", help="only write preview.png from existing patches")
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    npy = os.path.join(a.out, "patches.npy")

    if a.preview:
        save_preview(npy, os.path.join(a.out, "preview.png"))
        print(f"Saved {os.path.join(a.out, 'preview.png')}")
        return

    if a.source:
        sources = sorted(os.path.join(a.source, f) for f in os.listdir(a.source))[: a.max_models]
    else:
        os.makedirs(a.cache, exist_ok=True)
        base, names = list_models(a.max_models)
        print(f"Downloading {len(names)} GSO models from {base} ...", flush=True)
        sources, failed = [], 0
        with ThreadPoolExecutor(a.workers) as ex:
            for k, fut in enumerate([ex.submit(fetch_zip, base, n, a.cache) for n in names]):
                try:
                    sources.append(fut.result())
                except Exception:
                    failed += 1
                if (k + 1) % 50 == 0:
                    print(f"  {k + 1}/{len(names)}", flush=True)
        print(f"Downloaded {len(sources)} ({failed} failed)")

    rng = np.random.default_rng(a.seed)
    scales = [float(s) for s in a.scales.split(",")]
    patches, used = [], 0
    for k, src in enumerate(sources):
        try:
            loaded = load_model(src)
        except Exception as e:
            print(f"  skip {os.path.basename(src)}: {e}")
            continue
        if loaded is None:
            continue
        img, isl = loaded
        got = cut_patches(img, isl, a.size, a.per_texture, scales, rng)
        if got:
            patches += got
            used += 1
        if (k + 1) % 50 == 0:
            print(f"  cut patches from {k + 1}/{len(sources)} models: {len(patches):,} so far", flush=True)

    if not patches:
        raise SystemExit("No patches cut: check that the models contain an OBJ and a texture.")
    arr = np.stack(patches)
    rng.shuffle(arr)
    np.save(npy, arr)
    json.dump({"patches": len(arr), "size": a.size, "models_used": used, "scales": scales,
               "source": "Google Scanned Objects, CC BY 4.0, (c) Google LLC"},
              open(os.path.join(a.out, "info.json"), "w"), indent=1)
    save_preview(npy, os.path.join(a.out, "preview.png"))
    print(f"Saved {len(arr):,} patches from {used} models -> {npy} ({arr.nbytes / 1e9:.2f} GB)")
    print(f"Preview: {os.path.join(a.out, 'preview.png')}")


if __name__ == "__main__":
    main()
