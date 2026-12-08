#!/usr/bin/env python3
"""
dlna_player_shuffle.py — `ShuffleMixin`: the renderer queue's half of fair
shuffle (2026-12-08). The rules are in `dlna_shuffle`.

Two jobs, both needed on the RENDERER path because the Naim keeps playing
after the PWA is closed:

  * `_note_play` — every track that ends is judged once (`play_outcome`)
    and recorded: a play (> 20 s heard) or a skip (⏭ before that). Called
    from `_log_track_end`, the one place every end passes through, so the
    played seconds are the same number the END log line shows. Audiobooks
    and radio streams are never counted.
  * `_maybe_refill` — a queue started with a shuffle `source` appends the
    next batch when the track that starts leaves only
    `BATCH - REFILL_AT` (2) tracks to play, i.e. once 18 of 20 have played.
    Called after a successful Play, before the next URI is queued, so the
    gapless SetNext always has a track to point at.

The DB is read at call time (`from dlna_library import DB`) like the
monitor's position saves, so importing the player opens nothing.
"""
from __future__ import annotations

import logging

import dlna_shuffle

log = logging.getLogger("dlna.player")


class ShuffleMixin:
    """See module docstring. Mixed into `RendererQueue`; relies on its
    `_lock`, `_tracks`, `_index`, `_is_book` and `_shuffle` fields."""

    def _note_play(self, track: dict, played_sec: float, reason: str):
        if self._is_book or track.get("is_stream"):
            return
        outcome = dlna_shuffle.play_outcome(played_sec, reason)
        url = track.get("url") or ""
        if not outcome or not url:
            return
        try:
            from dlna_library import DB
            DB.record_play(url, outcome)
        except Exception as e:                                # noqa: BLE001
            log.warning(f"RendererQueue: could not record {outcome} of "
                        f"{track.get('title', '?')!r}: {e}")

    def _maybe_refill(self):
        with self._lock:
            source = self._shuffle
            idx = self._index
            tracks = list(self._tracks)
        left = dlna_shuffle.BATCH - dlna_shuffle.REFILL_AT
        if not source or idx < len(tracks) - left:
            return
        queued = tracks[idx:]
        try:
            from dlna_library import DB
            batch = DB.shuffle_batch(
                source, [t.get("url", "") for t in queued],
                tracks[-1].get("artist", "") if tracks else "")
        except Exception as e:                                # noqa: BLE001
            log.warning(f"RendererQueue 🔀 next batch failed: {e}")
            return
        if not batch:
            log.info(f"RendererQueue 🔀 no next batch ({source['kind']} "
                     f"is gone or empty) — the queue ends after this one")
            return
        with self._lock:
            if self._shuffle is not source:   # a new queue started meanwhile
                return
            self._tracks.extend(batch)
            total = len(self._tracks)
        log.info(f"RendererQueue 🔀 BATCH +{len(batch)} from "
                 f"{source['kind']} → {total} queued")
