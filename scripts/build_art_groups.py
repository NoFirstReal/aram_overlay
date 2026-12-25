#!/usr/bin/env python3
"""
Groups Mayhem augment icons by *visual* identity, not by URL.

Riot ships the same emblem art under several different file paths (the KIWI Mayhem
set and the CHERRY Arena set each carry their own copies, re-encoded with
negligible pixel differences). Grouping by identical URLs therefore leaves
families of visually identical icons as separate templates: they match at the
same score on screen and the "lowest id wins" tie-break then picks an arbitrary,
often wrong, augment.

This script downloads every unique Large icon once (cache in ART_CACHE, default
~/.cache/aram_overlay_art_groups), composites each RGBA icon on black, resizes
to 32x32 grayscale and unions icons whose mean absolute difference is <=
THRESHOLD (pixel-identical emblem art re-encodes land at MAD ~= 0, while
different emblems score >= 2.6, so the default 1.0 sits safely in the gap).

Usage:  python3 scripts/build_art_groups.py         (from the repo root)
Env:    ART_CACHE   cache directory for downloaded icons
        ART_THRESH  mean-absolute-difference threshold for grouping (default 1.0)
"""

import hashlib
import json
import os
import re
import sys
import urllib.request
from pathlib import Path

try:
    from PIL import Image
except ImportError:
    sys.exit('Pillow is required (python3 -m pip install Pillow)')

ROOT = Path(__file__).resolve().parent.parent
CATALOG = ROOT / 'src/shared/data/augments.generated.ts'
OUT = ROOT / 'src/shared/data/augment_art_groups.generated.ts'
CACHE = Path(os.environ.get('ART_CACHE', Path.home() / '.cache' / 'aram_overlay_art_groups'))
THRESH = float(os.environ.get('ART_THRESH', '1.0'))
UA = 'aram-overlay/1.0 (+art-grouping)'


def entries():
    """Split the pretty-printed catalog into entry objects and pull id + iconLarge."""
    text = CATALOG.read_text(encoding='utf-8')
    chunks = re.split(r'\n  \{\n', text)
    out = []
    for chunk in chunks[1:]:
        end = chunk.find('\n  }')
        block = chunk[:end if end != -1 else len(chunk)]
        mid = re.search(r'"id": (\d+)', block)
        mn = re.search(r'"name": "((?:[^"\\]|\\.)*)"', block)
        murl = re.search(r'"iconLarge": "([^"]+)"', block)
        if not mid or not murl:
            continue
        out.append({
            'id': int(mid.group(1)),
            'name': json.loads('"' + mn.group(1) + '"') if mn else str(mid.group(1)),
            'iconLarge': murl.group(1),
        })
    return out


import numpy as np


def icon_vector(path: Path):
    """32x32 grayscale, alpha composited on black, flattened."""
    img = Image.open(path)
    img.load()
    if img.mode != 'RGBA':
        img = img.convert('RGBA')
    bg = Image.new('RGBA', img.size, (0, 0, 0, 255))
    bg.alpha_composite(img)
    g = bg.convert('L').resize((32, 32), Image.LANCZOS)
    return np.asarray(g, dtype=np.float32).ravel()


def main():
    rows = entries()
    if not rows:
        sys.exit('no augment entries found in the catalog')
    urls = sorted({r['iconLarge'] for r in rows})
    CACHE.mkdir(parents=True, exist_ok=True)

    url_path = {}
    for i, url in enumerate(urls):
        name = hashlib.sha1(url.encode()).hexdigest() + '.png'
        dest = CACHE / name
        if not dest.exists() or dest.stat().st_size < 100:
            req = urllib.request.Request(url, headers={'User-Agent': UA})
            try:
                with urllib.request.urlopen(req, timeout=30) as res:
                    data = res.read()
            except Exception as e:
                print(f'WARN: {url} not downloadable ({e}); skipped', file=sys.stderr)
                continue
            if data[:4] != b'\x89PNG':
                print(f'WARN: {url} is not a PNG; skipped', file=sys.stderr)
                continue
            dest.write_bytes(data)
        url_path[url] = dest
        if (i + 1) % 50 == 0:
            print(f'fetched {i + 1}/{len(urls)}')

    url_vec = {}
    for url, p in sorted(url_path.items()):
        try:
            url_vec[url] = icon_vector(p)
        except Exception as e:
            print(f'WARN: {url} undecodable ({e}); skipped', file=sys.stderr)
    print(f'processed {len(url_vec)} icons')

    # union-find over urls
    parent = {u: u for u in url_vec}

    def find(u):
        while parent[u] != u:
            parent[u] = parent[parent[u]]
            u = parent[u]
        return u

    def union(a, b):
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[ra] = rb

    us = sorted(url_vec)
    X = np.stack([url_vec[u] for u in us])
    for i in range(len(us)):
        d = np.abs(X[i] - X[i + 1:]).mean(axis=1)
        for j, v in enumerate(d):
            if v <= THRESH:
                union(us[i], us[i + 1 + j])

    by_root = {}
    for u in us:
        by_root.setdefault(find(u), []).append(u)

    entries_by_url = {}
    for r in rows:
        entries_by_url.setdefault(r['iconLarge'], []).append(r)

    groups = []
    singles = 0
    for members_urls in by_root.values():
        ids = sorted({r['id'] for u in members_urls for r in entries_by_url.get(u, [])})
        if len(ids) >= 2:
            groups.append(ids)
        else:
            singles += 1
    groups.sort(key=lambda g: g[0])

    out = [
        '/**',
        ' * Generated by scripts/build_art_groups.py — do not edit by hand.',
        ' *',
        ' * Art groups: augments whose Large emblem is the same artwork, byte-identical or not.',
        ' * Riot re-encodes the same emblem per asset path (KIWI vs CHERRY), so the catalog',
        ' * groups by URL alone would leave visually identical icons as separate templates.',
        ' * Each group lists augment ids (sorted, lowest first); the first id is the template key.',
        ' */',
        'export const ART_GROUPS: { rep: number; members: number[] }[] = [',
    ]
    for g in groups:
        out.append(f'  {{ rep: {g[0]}, members: [{", ".join(str(i) for i in g)}] }},')
    out.append('];')
    out.append('')
    OUT.write_text('\n'.join(out), encoding='utf-8')

    print(f'{len(groups)} shared-art groups ({sum(len(g) for g in groups)} augments), {singles} singletons')
    largest = sorted(groups, key=len, reverse=True)[:6]
    for g in largest:
        names = [r['name'] for r in rows if r['id'] in g]
        print(f'  {len(g)}-way: {", ".join(names)}')


if __name__ == '__main__':
    main()
