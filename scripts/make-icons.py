"""アプリのアイコン（public/icon.svg と同じ図柄）を PNG で書き出す。

  python3 scripts/make-icons.py

PIL（Pillow）が必要。図柄を変えたら public/icon.svg も同じように直す。
"""
from pathlib import Path

from PIL import Image, ImageDraw

BG = (11, 11, 15)
YELLOW = (255, 212, 0)
WHITE = (255, 255, 255)
OUT = Path(__file__).resolve().parent.parent / 'public'


def draw(size: int) -> Image.Image:
    # 512 の座標で描いた図柄を、大きく描いてから縮めて縁をなめらかにする
    s = 8 * size / 512
    img = Image.new('RGB', (round(512 * s), round(512 * s)), BG)
    d = ImageDraw.Draw(img)
    k = lambda *v: [round(x * s) for x in v]  # noqa: E731
    d.rounded_rectangle(k(110, 110, 300, 402), radius=round(20 * s), fill=YELLOW)
    for i, y in enumerate((160, 207, 254, 301, 348)):
        right = 230 if i == 4 else 270
        d.rounded_rectangle(k(140, y, right, y + 20), radius=round(10 * s), fill=BG)
    for r in (70, 125):
        d.arc(k(300 - r, 256 - r, 300 + r, 256 + r), start=-45, end=45, fill=WHITE, width=round(28 * s))
    return img.resize((size, size), Image.LANCZOS)


for name, size in (('icon-192.png', 192), ('icon-512.png', 512), ('apple-touch-icon.png', 180)):
    draw(size).save(OUT / name, optimize=True)
    print('wrote', OUT / name)
