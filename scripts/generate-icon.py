#!/usr/bin/env python3
"""Generate the application icon (build/icon.png + build/icon.ico).

Draws a document (an .rxdata save file, with data rows) and a ruby-red
gemstone on a dark slate tile. The 512x512 PNG is the master image:
electron-builder derives the smaller Linux icon sizes from it, and the
.ico/.icns are generated from it for Windows/macOS builds.

Requires Pillow:  pip install pillow
Usage:            python3 scripts/generate-icon.py
"""

from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

SS = 4  # supersampling factor: draw at 2048x2048, downscale to 512
SIZE = 512 * SS
OUT_DIR = Path(__file__).resolve().parent.parent / "build"


def s(v):
    """Scale a 512-space coordinate/value to supersampled space."""
    return v * SS


def rounded(draw, box, radius, **kwargs):
    draw.rounded_rectangle([s(box[0]), s(box[1]), s(box[2]), s(box[3])],
                           radius=s(radius), **kwargs)


def generate_master():
    img = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))

    # --- background tile: vertical gradient inside a rounded rect ---
    tile_top, tile_bottom = 30, 482
    mask = Image.new("L", (SIZE, SIZE), 0)
    md = ImageDraw.Draw(mask)
    rounded(md, (tile_top, tile_top, tile_bottom, tile_bottom), 98, fill=255)

    gradient = Image.new("RGBA", (SIZE, SIZE))
    gd = ImageDraw.Draw(gradient)
    top_rgb = (43, 57, 79)       # #2b394f
    bottom_rgb = (18, 25, 38)    # #121926
    for y in range(SIZE):
        t = y / SIZE
        gd.line([(0, y), (SIZE, y)],
                fill=tuple(round(a + (b - a) * t) for a, b in zip(top_rgb, bottom_rgb)) + (255,))
    img.paste(gradient, (0, 0), mask)
    draw = ImageDraw.Draw(img)
    rounded(draw, (tile_top, tile_top, tile_bottom, tile_bottom), 98,
            outline=(255, 255, 255, 46), width=s(2))

    # --- soft shadow under the document ---
    shadow = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    sd = ImageDraw.Draw(shadow)
    rounded(sd, (150, 84, 362, 432), 26, fill=(0, 0, 0, 110))
    shadow = shadow.filter(ImageFilter.GaussianBlur(s(10)))
    img.alpha_composite(shadow)
    draw = ImageDraw.Draw(img)

    # --- document ---
    rounded(draw, (150, 80, 362, 432), 26, fill=(238, 242, 247, 255))
    # folded top-right corner
    draw.polygon([(s(296), s(80)), (s(362), s(146)), (s(296), s(146))],
                 fill=(178, 195, 216, 255))
    draw.line([(s(296), s(146)), (s(362), s(146))], fill=(148, 166, 189, 255), width=s(3))
    draw.line([(s(296), s(80)), (s(296), s(146))], fill=(148, 166, 189, 255), width=s(3))

    # header bar on the document
    rounded(draw, (184, 116, 288, 134), 9, fill=(30, 41, 59, 255))

    # data rows: coloured marker dot + value bars of varying length
    rows = [
        (186, (225, 29, 72, 255), 306),    # ruby red
        (232, (59, 130, 246, 255), 330),   # blue
        (278, (245, 158, 11, 255), 282),   # amber
        (324, (34, 197, 94, 255), 314),    # green
    ]
    for y, dot_color, bar_right in rows:
        draw.ellipse([s(192), s(y), s(214), s(y + 22)], fill=dot_color)
        rounded(draw, (230, y + 3, bar_right, y + 19), 8, fill=(159, 176, 196, 255))

    # --- ruby gem overlapping the document's bottom-right corner ---
    gem_top_l, gem_top_r = (268, 302), (424, 302)
    gem_right, gem_left = (450, 358), (242, 358)
    gem_bottom = (346, 454)

    def pt(p):
        return (s(p[0]), s(p[1]))

    # pavilion (lower facets)
    draw.polygon([pt(gem_left), pt(gem_right), pt(gem_bottom)], fill=(185, 28, 28, 255))
    draw.polygon([pt(gem_left), pt((346, 358)), pt(gem_bottom)], fill=(220, 38, 38, 255))
    draw.polygon([pt((346, 358)), pt(gem_right), pt(gem_bottom)], fill=(153, 27, 27, 255))
    # crown (upper trapezoid) + highlight facet
    draw.polygon([pt(gem_top_l), pt(gem_top_r), pt(gem_right), pt(gem_left)],
                 fill=(220, 38, 38, 255))
    draw.polygon([pt(gem_top_l), pt(gem_top_r), pt((404, 344)), pt((288, 344))],
                 fill=(248, 113, 113, 255))
    draw.polygon([pt((308, 313)), pt((352, 313)), pt((346, 338)), pt((318, 338))],
                 fill=(254, 205, 211, 255))
    # facet lines + outline
    facet_lines = [
        [gem_top_l, gem_left], [gem_top_r, gem_right], [gem_left, gem_right],
        [gem_left, gem_bottom], [gem_right, gem_bottom],
        [(346, 358), gem_bottom],
        [gem_top_l, (346, 358)], [gem_top_r, (346, 358)],
    ]
    for line in facet_lines:
        draw.line([pt(line[0]), pt(line[1])], fill=(127, 29, 29, 255), width=s(4))
    outline = [gem_top_l, gem_top_r, gem_right, gem_bottom, gem_left]
    draw.line([pt(p) for p in outline] + [pt(gem_top_l)], fill=(127, 29, 29, 255), width=s(5), joint="curve")

    return img.resize((512, 512), Image.LANCZOS)


def main():
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    icon = generate_master()

    png_path = OUT_DIR / "icon.png"
    icon.save(png_path, optimize=True)
    print(f"wrote {png_path} ({icon.width}x{icon.height})")

    # Linux icon set: electron-builder installs each size into the matching
    # hicolor/<size>/apps/ folder of the AppImage.
    icons_dir = OUT_DIR / "icons"
    icons_dir.mkdir(parents=True, exist_ok=True)
    for size in (512, 256, 128, 64, 48, 32, 16):
        sized = icon.resize((size, size), Image.LANCZOS) if size != 512 else icon
        sized.save(icons_dir / f"{size}x{size}.png", optimize=True)
    print(f"wrote {icons_dir}/{{512,256,128,64,48,32,16}}x{{...}}.png")

    ico_path = OUT_DIR / "icon.ico"
    icon.save(ico_path, format="ICO",
              sizes=[(256, 256), (128, 128), (64, 64), (48, 48), (32, 32), (16, 16)])
    print(f"wrote {ico_path}")

    try:
        icns_path = OUT_DIR / "icon.icns"
        icon.save(icns_path, format="ICNS",
                  sizes=[(512, 512), (256, 256), (128, 128), (32, 32), (16, 16)])
        print(f"wrote {icns_path}")
    except Exception as exc:  # macOS icon is a bonus; never fail the script over it
        print(f"warning: could not write icon.icns ({exc})")


if __name__ == "__main__":
    main()
