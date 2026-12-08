import os, sys, math, random
from PIL import Image, ImageDraw, ImageFont, ImageFilter
B = os.path.expanduser("~/Developer/GitHub/auricle-release/branding")
sys.path.insert(0, B)
import make_backgrounds as mb

def wave(n, seed, decay=0.9):
    r = random.Random(seed); out = []
    for i in range(n):
        t = i / n
        if t < 0.18: out.append(r.uniform(-0.015, 0.015)); continue
        u = t - 0.18
        env = math.exp(-u * 9 * decay) * min(1, u * 120)
        s = 0.62 * math.sin(2 * math.pi * 11 * u) + 0.38 * math.sin(2 * math.pi * 27 * u + 0.7)
        out.append(env * (s + r.uniform(-0.28, 0.28)))
    return out

def render(W, H, out, signal="#ff5a3c", deep="#4a2a8c"):
    S = 2; w, h = W * S, H * S
    img = mb.mesh(w, h, mb.hexrgb(signal), mb.hexrgb(deep), "audio-aligner").convert("RGBA")
    pad = int(min(w, h) * 0.09)
    # mark
    _, mark = mb.inno_small("aligner", signal, deep, 55, 55)
    mh = int(h * 0.085); mark = mark.resize((int(mark.width * mh / mark.height), mh), Image.LANCZOS)
    img.alpha_composite(mark, (pad, pad))
    fm = ImageFont.truetype(mb.MONO, int(h * 0.032))
    d = ImageDraw.Draw(img)
    tag = "FREE LUNA ADD ON"
    d.text((w - pad - fm.getlength(tag), pad + (mh - fm.size) // 2), tag, font=fm, fill=(255, 255, 255, 210))
    # waveforms band
    top, bot = pad + mh + int(h * 0.07), int(h * 0.60); mid = (top + bot) // 2; amp = (bot - top) * 0.46
    x0, x1 = pad, w - pad
    lay = Image.new("RGBA", (w, h), (0, 0, 0, 0)); ld = ImageDraw.Draw(lay)
    # panel
    ld.rounded_rectangle([x0, top - int(h*0.02), x1, bot + int(h*0.02)], radius=int(h*0.025), fill=(8, 9, 11, 150), outline=(255, 255, 255, 40), width=2)
    # grid
    for k in range(1, 12):
        gx = x0 + (x1 - x0) * k / 12
        ld.line([(gx, top), (gx, bot)], fill=(255, 255, 255, 18), width=2)
    ld.line([(x0 + 20, mid), (x1 - 20, mid)], fill=(255, 255, 255, 30), width=2)
    n = 900; inner0, inner1 = x0 + 30, x1 - 30
    ref = wave(n, 3); trk = wave(n, 7, 1.15)
    def pts(v, shift=0.0, scale=1.0):
        return [(inner0 + (inner1 - inner0) * (i / (n - 1) + shift), mid - v[i] * amp * scale) for i in range(n)
                if 0 <= i / (n - 1) + shift <= 1]
    ghost = pts(trk, 0.09, -0.8)  # before: late and flipped
    ld.line(ghost, fill=(255, 90, 70, 70), width=4, joint="curve")
    ld.line(pts(ref, 0, 1.0), fill=(235, 238, 240, 215), width=5, joint="curve")
    ld.line(pts(trk, 0, 0.85), fill=(255, 75, 75, 255), width=5, joint="curve")
    ax = inner0 + (inner1 - inner0) * 0.18
    ld.line([(ax, top), (ax, bot)], fill=(255, 255, 255, 120), width=3)
    # arrow from ghost attack to attack
    gx = inner0 + (inner1 - inner0) * 0.27; ay = top + int((bot-top)*0.08)
    ld.line([(gx, ay), (ax + 18, ay)], fill=(255, 255, 255, 170), width=4)
    ld.polygon([(ax + 6, ay), (ax + 30, ay - 12), (ax + 30, ay + 12)], fill=(255, 255, 255, 170))
    glow = lay.filter(ImageFilter.GaussianBlur(10)); img.alpha_composite(glow); img.alpha_composite(lay)
    # type
    d = ImageDraw.Draw(img)
    name = "Audio Aligner"; size = int(h * 0.17)
    while ImageFont.truetype(mb.GROTESK, size).getlength(name) > w - 2 * pad: size -= 2
    fn = ImageFont.truetype(mb.GROTESK, size)
    ft = ImageFont.truetype(mb.MONO, int(h * 0.042))
    ky = h - pad - ft.size; ny = ky - int(size * 1.22)
    d.text((pad, ny), name, font=fn, fill=(255, 255, 255))
    d.text((pad, ky), "PHASE & TIME ALIGNMENT", font=ft, fill=(242, 242, 240))
    img.convert("RGB").resize((W, H), Image.LANCZOS).save(out)

if __name__ == "__main__":
    render(1600, 1200, os.path.join(sys.argv[1], "thumbnail.png"))
