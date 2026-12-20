"""
The SPQR logo in four versions, cut from the owner's original (design/spqr-logo-original.png):

  full        falcon, SPQR plaque and laurel   only large, on the website (hero)
  no laurel   falcon and plaque                every small use: top bar, footer, badges, social card
  head        the falcon's head                site icons: favicons, phone home screen
  falcon      the falcon alone                 master only; the owner wants it almost never used

How it is cut: the laurel is a separate shape from the falcon and plaque (connected parts of the alpha mask),
so dropping it is exact. The falcon stands on the plaque: everything from the plaque's top edge down is
dropped, except the claws, which are kept where they cross the plaque's border. The head is cut with a curve
through the neck, and the cut is outlined in the logo's own dark red so it reads as drawn, not cropped.

  python -I design/make_logos.py            (from the repository root; needs Pillow, NumPy, SciPy)
"""
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "design" / "spqr-logo-original.png"
PARCHMENT = (244, 238, 226, 255)

# Measured on the original (1536 x 1024): the plaque's top edge, and the claw tips below it.
PLAQUE_TOP = 527
CLAW_BOTTOM = 562
FEET_X = [(664, 790), (796, 932)]


def load():
    im = np.array(Image.open(SRC).convert("RGBA"))
    a = im[:, :, 3]
    lab, _ = ndimage.label(a > 40, structure=np.ones((3, 3)))
    sizes = np.bincount(lab.ravel())
    sizes[0] = 0
    body = int(lab[650, 770])  # the plaque's centre belongs to the falcon-and-plaque part
    assert body and sizes[body] > 200_000, "unexpected original"
    # Each faint edge pixel goes with the nearest solid part; specks far from any part are dropped.
    dist, (iy, ix) = ndimage.distance_transform_edt(lab == 0, return_indices=True)
    owner = lab[iy, ix]
    keep_body = (owner == body) & (dist <= 3)
    return im, keep_body


def claws(im, body):
    """The claws below the plaque's top edge: gold strokes that reach below the plaque's gold line, and a thin
    outline round them."""
    r, g, a = im[:, :, 0].astype(int), im[:, :, 1].astype(int), im[:, :, 3]
    gold = (a > 40) & (r > 180) & (g > 120)
    window = np.zeros_like(body)
    for x0, x1 in FEET_X:
        window[PLAQUE_TOP:CLAW_BOTTOM, x0:x1] = True
    # Columns where gold shows below the plaque's gold line (rows 548+) are claw columns.
    tips = gold[548:CLAW_BOTTOM].any(axis=0)
    tips = ndimage.binary_dilation(tips, iterations=4)
    claw = gold & window & tips[None, :]
    claw = ndimage.binary_dilation(claw, iterations=3) & body & window
    return claw


def bezier(p0, c, p1, n=48):
    t = np.linspace(0, 1, n)
    return list(zip((1 - t) ** 2 * p0[0] + 2 * (1 - t) * t * c[0] + t * t * p1[0], (1 - t) ** 2 * p0[1] + 2 * (1 - t) * t * c[1] + t * t * p1[1]))


def head(im, body):
    """The head and the top of the neck, cut with a curve from the back of the head to the front of the chest;
    the cut is outlined (11 px, like the logo's strokes) in the logo's dark red."""
    h, w = body.shape
    cut = bezier((744, 168), (790, 266), (945, 258))
    poly = [(735, 30), (975, 30), (975, 258)] + cut[::-1] + [(735, 168)]
    m = Image.new("L", (w, h), 0)
    ImageDraw.Draw(m).polygon(poly, fill=255)
    inside = (np.array(m) > 127) & body
    solid = (im[:, :, 3] > 40) & body
    r, g, b = (im[:, :, i].astype(int) for i in range(3))
    red = solid & (r > 90) & (r < 170) & (g < 40) & (b < 40)
    colour = np.median(im[red][:, :3], axis=0).astype(np.uint8)
    band = inside & solid & ndimage.binary_dilation(solid & ~inside, iterations=11)
    out = im.copy()
    out[band, :3] = colour
    out[band, 3] = 255
    return out, inside


def crop(im, mask, pad=8):
    out = im.copy()
    # Near-invisible pixels (the plaque edge's faintest fringe) would only widen the crop.
    out[:, :, 3] = np.where(mask & (im[:, :, 3] >= 12), im[:, :, 3], 0)
    ys, xs = np.where(out[:, :, 3] > 0)
    box = (max(xs.min() - pad, 0), max(ys.min() - pad, 0), xs.max() + pad + 1, ys.max() + pad + 1)
    return Image.fromarray(out).crop(box)


def scaled(img, height=None, width=None):
    """Resize with premultiplied alpha (no dark fringe at the edges)."""
    w, h = img.size
    if height:
        size = (max(1, round(w * height / h)), height)
    else:
        size = (width, max(1, round(h * width / w)))
    return img.convert("RGBa").resize(size, Image.LANCZOS).convert("RGBA")


def on_square(img, side, fill=None, margin=0.08):
    inner = round(side * (1 - 2 * margin))
    w, h = img.size
    s = scaled(img, height=inner) if h >= w else scaled(img, width=inner)
    canvas = Image.new("RGBA", (side, side), fill or (0, 0, 0, 0))
    canvas.alpha_composite(s, ((side - s.width) // 2, (side - s.height) // 2))
    return canvas


def save(img, path, palette=True):
    path.parent.mkdir(parents=True, exist_ok=True)
    out = img.quantize(colors=256, method=Image.FASTOCTREE) if palette else img
    out.save(path, optimize=True)
    print(f"{path.relative_to(ROOT)}  {img.size[0]}x{img.size[1]}  {path.stat().st_size // 1024} KB")


def main():
    im, body = load()
    no_laurel = crop(im, body)
    ys = np.arange(im.shape[0])[:, None]
    falcon_mask = (body & (ys < PLAQUE_TOP)) | claws(im, body)
    falcon = crop(im, falcon_mask)

    head_im, head_mask = head(im, body)
    head_only = crop(head_im, head_mask)

    # Masters, full resolution.
    save(no_laurel, ROOT / "design" / "spqr-logo-no-laurel.png", palette=False)
    save(falcon, ROOT / "design" / "spqr-falcon.png", palette=False)
    save(head_only, ROOT / "design" / "spqr-head.png", palette=False)

    # Website: top bar (44 px tall) and footer (73 px tall), both falcon and plaque, drawn at 2x or more.
    save(scaled(no_laurel, height=146), ROOT / "site" / "brand" / "spqr-logo-no-laurel-small.png")
    # Site icons: the head. Browser tabs on transparent; phone home screen on parchment (iOS wants it opaque).
    save(on_square(head_only, 32, margin=0.0), ROOT / "site" / "brand" / "favicon-32.png", palette=False)
    save(on_square(head_only, 64, margin=0.02), ROOT / "site" / "brand" / "favicon-64.png", palette=False)
    save(on_square(head_only, 180, fill=PARCHMENT, margin=0.12).convert("RGB"), ROOT / "site" / "brand" / "apple-touch-icon.png", palette=False)
    # Exporter: badges (34 px tall, ~3x) and the social card (156 px tall, 2x), both falcon and plaque.
    save(scaled(no_laurel, height=102), ROOT / "config" / "brand-logo-small.png")
    save(scaled(no_laurel, height=312), ROOT / "config" / "brand-logo.png")


if __name__ == "__main__":
    main()
