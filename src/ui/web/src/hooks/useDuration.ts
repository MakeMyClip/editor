import { useEffect, useState } from 'react';
import { clipUrl, type PlayableClip } from '../lib/playable-clips.js';

// Module-level cache: durations don't change once we measured them (ops
// are append-only, output files are immutable). Survives across remounts
// but resets when the page reloads — that's fine; the server also caches.
const cache = new Map<string, number>();

/**
 * Reads `/api/duration/:opId` lazily for Timeline cards' scrub slider.
 * Returns `null` while loading or on failure (caller hides the slider).
 */
export function useDuration(clip: PlayableClip): number | null {
  const url = clipUrl('duration', clip);
  const [value, setValue] = useState<number | null>(() => cache.get(url) ?? null);

  useEffect(() => {
    const cached = cache.get(url);
    if (cached !== undefined) {
      setValue(cached);
      return;
    }
    let cancelled = false;
    fetch(url)
      .then((r) => (r.ok ? (r.json() as Promise<{ durationSec: number }>) : null))
      .then((d) => {
        if (cancelled || !d) return;
        cache.set(url, d.durationSec);
        setValue(d.durationSec);
      })
      .catch(() => {
        // Silent fail — the card just renders without a slider.
      });
    return () => {
      cancelled = true;
    };
  }, [url]);

  return value;
}
