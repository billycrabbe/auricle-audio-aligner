import os, sys, math, random
from PIL import Image, ImageDraw, ImageFont, ImageFilter
sys.path.insert(0, os.path.expanduser("~/Developer/GitHub/auricle-release/branding"))
import make_backgrounds as mb
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from make_thumbnail import wave

def icon(N, out, signal="#ff5a3c", deep="#4a2a8c"):
    S = 2; w = h = N * S
    img = mb.mesh(w, h, mb.hexrgb(signal), mb.hexrgb(deep), "audio-aligner-icon").convert("RGBA")
    # soften the black lower half a little for an icon
    lay = Image.new("RGBA", (w, h), (0, 0, 0, 0)); ld = ImageDraw.Draw(lay)
    mid = int(h * 0.50); amp = h * 0.27
    x0, x1 = int(w * 0.10), int(w * 0.90)
    n = 620; ref = wave(1000, 3)[:n]; trk = wave(1000, 7, 1.15)[:n]
    def pts(v, shift=0.0, scale=1.0):
        return [(x0 + (x1 - x0) * (i / (n - 1) + shift), mid - v[i] * amp * scale) for i in range(n)
                if 0 <= i / (n - 1) + shift <= 1]
    ld.line([(x0, mid), (x1, mid)], fill=(255, 255, 255, 40), width=4)
    ax = x0 + (x1 - x0) * (180 / (n - 1))
    ld.line([(ax, mid - amp * 1.1), (ax, mid + amp * 1.05)], fill=(255, 255, 255, 120), width=6)
    ld.line(pts(trk, 0.13, -0.8), fill=(255, 110, 90, 80), width=9, joint="curve")
    ld.line(pts(ref, 0, 1.0), fill=(240, 242, 244, 230), width=11, joint="curve")
    ld.line(pts(trk, 0, 0.85), fill=(255, 70, 70, 255), width=11, joint="curve")
    img.alpha_composite(lay.filter(ImageFilter.GaussianBlur(14))); img.alpha_composite(lay)
    # mark, bottom left
    _, mark = mb.inno_small("aligner", signal, deep, 55, 55)
    mh = int(h * 0.10); mark = mark.resize((int(mark.width * mh / mark.height), mh), Image.LANCZOS)
    pad = int(w * 0.10)
    img.alpha_composite(mark, (pad, h - pad - mh))
    img.convert("RGB").resize((N, N), Image.LANCZOS).save(out)

icon(1024, sys.argv[1])
