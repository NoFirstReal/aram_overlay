/**
 * User-configured screen regions the screen scanner should not look at. Third-party overlays draw their own
 * tier-labelled icons over the game; matching those produces phantom augments. One rule per line:
 *   x y w h          (screen pixels, e.g. "1712 96 207 983")
 *   # comment        lines starting with # are ignored, as are empty lines
 * Values out of range are clamped; a rule with zero or negative size is dropped.
 */
export interface ExcludeRegionPx { x: number; y: number; width: number; height: number }

export function parseExcludeAreas(text: string | undefined | null): ExcludeRegionPx[] {
  const out: ExcludeRegionPx[] = [];
  for (const rawLine of (text ?? '').split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/[\s,;:]+/).filter(Boolean).map(Number);
    if (parts.length !== 4 || parts.some(n => !Number.isFinite(n))) continue;
    const [x, y, width, height] = parts as [number, number, number, number];
    if (width <= 0 || height <= 0) continue;
    out.push({ x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) });
  }
  return out;
}

/** Pixel rects -> the fractional form the matcher uses (x/w/y/h as 0..1 of the image). */
export function toFractionRects(rects: ExcludeRegionPx[], screenW: number, screenH: number): { fx: number; fy: number; fw: number; fh: number }[] {
  if (screenW <= 0 || screenH <= 0) return [];
  return rects.map(r => ({
    fx: clamp01(r.x / screenW),
    fy: clamp01(r.y / screenH),
    fw: clamp01(r.width / screenW),
    fh: clamp01(r.height / screenH),
  }));
}

const clamp01 = (n: number): number => Math.min(1, Math.max(0, n));
