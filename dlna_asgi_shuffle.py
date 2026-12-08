#!/usr/bin/env python3
"""
dlna_asgi_shuffle.py — fair shuffle over HTTP (2026-12-08).

  POST /api/shuffle_batch {source, exclude?, after_artist?}
       → {ok: true, tracks: [...]}            the next batch, ready to play
  POST /api/played {url, outcome: "play"|"skip"}
       → {ok: true}                           what the browser player heard

`source` is `{kind: "playlist", id}`, `{kind: "genre", udn, genre}` or
`{kind: "decade", udn, decade}` — never an album. `exclude` lists the URLs
still queued from the batch playing now, so the next one does not repeat
them; `after_artist` is the artist of the last queued track, so the seam
between two batches is spread like the inside of one. The rules are in
`dlna_shuffle`; the Naim's queue asks `DB.shuffle_batch` directly
(`dlna_player_shuffle`), so the browser and the renderer get one rule.

`/api/shuffle_batch` is a POST although it changes nothing: the exclude list is an
array of URLs, too long and too awkward for a query string. `/api/played`
is a write, so a POST as every write must be (Security posture 13).

Refusals carry a fixed `code` and are never a 500, like the playlist
editing endpoints: `bad_request`, `bad_source`, `not_found`.
"""
from __future__ import annotations

import logging

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

import dlna_asgi_state as _st
import dlna_shuffle

log = logging.getLogger("dlna.shuffle")

router = APIRouter()

_MAX_URL = 4096
_MAX_EXCLUDE = 200


_WHY = {"bad_request": "expected a JSON object with the documented fields",
        "bad_source": "source must be a playlist, a genre or a decade",
        "not_found": "that playlist does not exist"}


def _refuse(code: str, status: int = 400) -> JSONResponse:
    return JSONResponse({"ok": False, "code": code, "error": _WHY[code]},
                        status_code=status)


async def _body(request: Request):
    try:
        body = await request.json()
    except ValueError:
        return None
    return body if isinstance(body, dict) else None


@router.post("/api/shuffle_batch", include_in_schema=False)
async def shuffle_batch_route(request: Request):
    body = await _body(request)
    if body is None:
        return _refuse("bad_request")
    source = dlna_shuffle.parse_source(body.get("source"))
    if source is None:
        return _refuse("bad_source")
    exclude = body.get("exclude") or []
    if not isinstance(exclude, list):
        return _refuse("bad_request")
    exclude = [u for u in exclude[:_MAX_EXCLUDE]
               if isinstance(u, str) and len(u) <= _MAX_URL]
    after = body.get("after_artist")
    after = after if isinstance(after, str) else ""
    tracks = await run_in_threadpool(
        _st.DB.shuffle_batch, source, exclude, after)
    if tracks is None:
        return _refuse("not_found", 404)
    log.info(f"shuffle 🔀 batch {len(tracks)} from {source['kind']} "
             f"(excluding {len(exclude)})")
    return JSONResponse({"ok": True, "tracks": tracks})


@router.post("/api/played", include_in_schema=False)
async def played_route(request: Request):
    body = await _body(request)
    if body is None:
        return _refuse("bad_request")
    url, outcome = body.get("url"), body.get("outcome")
    if not isinstance(url, str) or not url.startswith(("http://", "https://")) \
            or len(url) > _MAX_URL or outcome not in ("play", "skip"):
        return _refuse("bad_request")
    await run_in_threadpool(_st.DB.record_play, url, outcome)
    return JSONResponse({"ok": True})
