#!/usr/bin/env python3
r"""Reproducible subset of the bundled Source Han Serif SC variable WOFF2.

Rebuild from the full upstream face, never from the shipped subset:

    # cmd.exe redirects raw bytes (a PowerShell ">" may re-encode them).
    cmd /c "git cat-file blob 229a23c:src/renderer/assets/fonts/SourceHanSerifSC-VF.otf.woff2 > %TEMP%\SourceHanSerifSC-VF.full.woff2"

    # tested with Python 3.11.9, fontTools 4.63.0, brotli 1.2.0:
    py -m pip install "fonttools==4.63.0" "brotli==1.2.0"
    python scripts/subset-font.py --input "$env:TEMP/SourceHanSerifSC-VF.full.woff2"
    python scripts/subset-font.py --check

Pinned full face: 21,600,376 bytes, sha256 1cc80e78...c504. Covers the required
ASCII/Latin/CJK/symbol ranges, all 6,763 GB2312 Han and every non-ASCII character
in UTF-8 files under src/. U+21BB (↻) is absent upstream (fallback); other gaps abort.
"""

import argparse
import functools
import os
import tempfile
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont, woff2

ROOT = Path(__file__).resolve().parents[1]
SHIPPED = ROOT / "src/renderer/assets/fonts/SourceHanSerifSC-VF.otf.woff2"
SOURCE = ROOT / "src"
RANGES = ((0x20, 0x7E), (0xA0, 0x17F), (0x2000, 0x206F), (0x20A0, 0x20CF), (0x2100, 0x22FF),
          (0x2500, 0x26FF), (0x3000, 0x303F), (0xFF00, 0xFFEF))
SUFFIXES = {".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".css", ".html", ".json", ".md", ".txt", ".svg"}
DROP = ["DSIG", "EBDT", "EBLC", "EBSC", "PCLT", "LTSH", "VDMX", "Feat", "Glat", "Gloc", "Silf", "Sill"]
KEEP = ["BASE", "GDEF", "GPOS", "GSUB", "HVAR", "STAT", "avar", "cmap", "fvar", "glyf", "gvar", "head",
        "hhea", "hmtx", "loca", "maxp", "name", "OS/2", "post", "vhea", "vmtx"]
# ↻ (U+21BB) is missing from the upstream face; it is the only accepted gap and
# renders via the fallback stack. Every other gap is fatal.
KNOWN_ABSENT = {0x21BB: "U+21BB ↻ refresh icon: absent upstream, browser fallback"}
BROTLI_QUALITY = 9  # explicit deterministic WOFF2 compression (fontTools defaults to q11)
def require(ok: bool, message: str) -> None:
    if not ok:
        raise SystemExit(message)
def save_woff2(font: TTFont, path: Path, options: subset.Options) -> None:
    # fontTools hardcodes Brotli's default q11; pin a deterministic, faster level.
    original = woff2.brotli.compress
    woff2.brotli.compress = functools.partial(original, quality=BROTLI_QUALITY)
    try:
        subset.save_font(font, str(path), options)
    finally:
        woff2.brotli.compress = original
def gb2312() -> set[int]:
    chars: set[int] = set()
    pairs = (bytes((high, low)) for high in range(0xB0, 0xF8) for low in range(0xA1, 0xFF))
    for pair in pairs:
        try: chars.add(ord(pair.decode("gb2312")))
        except UnicodeDecodeError: pass
    return chars
def source_chars() -> dict[int, str]:
    found: dict[int, str] = {}
    for path in sorted(SOURCE.rglob("*")):
        if not path.is_file() or path.suffix.lower() not in SUFFIXES: continue
        rel = path.relative_to(ROOT).as_posix()
        try: text = path.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            print(f"note: skipping non-UTF-8 source file {rel}")
            continue
        for char in text:
            if ord(char) > 0x7F: found.setdefault(ord(char), rel)
    return found
def axes_of(font: TTFont) -> list[tuple[str, float, float, float]]:
    return [(a.axisTag, a.minValue, a.defaultValue, a.maxValue)
            for a in font["fvar"].axes] if "fvar" in font else []
def verify(path: Path, expected: set[int]) -> None:
    font = TTFont(str(path), recalcBBoxes=False, recalcTimestamp=False)
    axes, tables, cmap = axes_of(font), set(font.keys()), font.getBestCmap() or {}; font.close()
    require(path.read_bytes()[:4] == b"wOF2", f"{path}: missing wOF2 signature")
    require(axes == [("wght", 250.0, 250.0, 900.0)], f"{path}: wght axis changed: {axes}")
    require(all(tag in tables for tag in KEEP), f"{path}: required tables dropped")
    require(1_000_000 < path.stat().st_size < 8_000_000, f"{path}: size outside 1-8 MB")
    missing = [f"U+{code:04X}" for code in expected if code not in cmap]
    require(not missing, f"{path}: missing required glyphs: {missing[:12]}")
def build(args: argparse.Namespace) -> int:
    inp, out = Path(args.input).resolve(), Path(args.output).resolve()
    require(inp.is_file(), f"full input font not found: {inp}")
    require(inp != out, "input and output must differ; never subset the shipped asset in place")
    options = subset.Options()
    options.flavor, options.layout_features = "woff2", ["*"]
    options.name_IDs = options.name_languages = ["*"]
    options.name_legacy = options.notdef_glyph = options.notdef_outline = True
    options.recommended_glyphs = options.ignore_missing_unicodes = True
    options.legacy_cmap = options.symbol_cmap = options.hinting = True
    options.recalc_bounds = options.recalc_timestamp = False
    options.drop_tables = list(DROP)
    full = subset.load_font(str(inp), options)  # lazy; bbox/timestamp recalc stay off
    before = inp.stat().st_size
    try:
        cmap, glyphs = full.getBestCmap() or {}, len(full.getGlyphOrder())
        require(glyphs >= 30000, f"{inp} looks already subset ({glyphs} glyphs); "
                                  "pass the pinned full face (see module docstring)")
        require("fvar" in full, f"{inp}: not a variable font (fvar missing)")
        source, gb = source_chars(), gb2312()
        required = {code for start, end in RANGES for code in range(start, end + 1)} | gb | set(source)
        gaps = sorted(code for code in gb | set(source) if code not in cmap)
        unexpected = [code for code in gaps if code not in KNOWN_ABSENT]
        require(not unexpected, "required characters missing from upstream: "
                + ", ".join(f"U+{code:04X} ({source.get(code, 'GB2312')})" for code in unexpected))
        for code in gaps: print(f"known upstream gap: {KNOWN_ABSENT[code]}")
        available = sorted(code for code in required if code in cmap)
        subsetter = subset.Subsetter(options=options); subsetter.populate(unicodes=available)
        subsetter.subset(full)
        out.parent.mkdir(parents=True, exist_ok=True)
        fd, temp_name = tempfile.mkstemp(suffix=".woff2", dir=out.parent); os.close(fd)
        temp = Path(temp_name)
        try:
            save_woff2(full, temp, options)
            verify(temp, set(available))  # checks pass before the asset is replaced
            os.replace(temp, out)
        finally:
            temp.unlink(missing_ok=True)
    finally:
        full.close()
    after = out.stat().st_size
    print(f"input : {glyphs:,} glyphs, {before:,} bytes")
    print(f"output: {len(available):,}/{len(required):,} codepoints, {after:,} bytes "
          f"({100 * (1 - after / before):.1f}% smaller), wght 250-900 preserved")
    return 0
def check(args: argparse.Namespace) -> int:
    path = Path(args.output).resolve()
    require(path.is_file(), f"font not found: {path}")
    source, gb = source_chars(), gb2312()
    required = gb | set(source)
    verify(path, required - set(KNOWN_ABSENT))  # signature, axis, size, tables and coverage
    font = TTFont(str(path), recalcBBoxes=False, recalcTimestamp=False)
    cmap = font.getBestCmap() or {}; glyphs = len(font.getGlyphOrder()); font.close()
    missing = sorted(code for code in required if code not in cmap)
    print(f"{path}: {glyphs:,} glyphs, {path.stat().st_size:,} bytes; coverage "
          f"{len(required) - len(missing):,}/{len(required):,} GB2312+source characters")
    for code in missing:
        print(f"  {KNOWN_ABSENT.get(code, 'MISSING')} (U+{code:04X} {chr(code)}, "
              f"{source.get(code, 'GB2312')})")
    return 0
def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--input", help="pinned full (unsubset) variable WOFF2 to read")
    parser.add_argument("--output", default=str(SHIPPED), help="subset WOFF2 path")
    parser.add_argument("--check", action="store_true", help="verify the output font only")
    args = parser.parse_args()
    if args.check: return check(args)
    if not args.input: parser.error("--input is required to build; use --check to inspect --output")
    return build(args)


if __name__ == "__main__": raise SystemExit(main())
