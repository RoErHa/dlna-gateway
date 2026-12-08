#!/usr/bin/env python3
"""
dlna_asgi_loose.py — the 📂 Loose view: root-level files to check.

  GET /api/loose_files?udn=U → {files: [...], to_check: N}

Each file: `url, title, artist, album, genre`, its loose `album_key`
(dlna_loose_album), `hints` [{code, text}] and `suggestion` {field:
value} (dlna_loose_hints) — the doubtful ones first. `to_check` counts
the files with at least one hint. Saving goes through the existing
`POST /api/edit_track`; nothing here writes.

The checks are decided HERE, not in a client, so the PWA (2026-12-08,
Mac only) and rAudio (V3.2, if it follows) give the same answers. Not on
the Service Worker's CACHEABLE_API allowlist: after a save the list must
be the new one. Its own module because `dlna_asgi_browse.py` sits at its
line budget. Contract: docs/gateway-contract-edits.md.
"""
from __future__ import annotations

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

import dlna_asgi_state as _st

router = APIRouter()


@router.get("/api/loose_files", include_in_schema=False)
async def loose_files_route(request: Request):
    udn = request.query_params.get("udn", "")
    if not udn:
        return JSONResponse({"ok": False, "code": "bad_request",
                             "error": "missing udn"}, status_code=400)
    files = await run_in_threadpool(_st.DB.loose_files, udn)
    return JSONResponse({"files": files,
                         "to_check": sum(1 for f in files if f["hints"])})
