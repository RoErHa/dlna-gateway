#!/usr/bin/env python3
"""
dlna_loose_hints.py — does a loose file's tagging look wrong, and is
there a fix the words themselves decide?

A loose file (a file in the root of a library, `dlna_loose_album`) gets
its album from its tags alone, so a bad tag shows as a bad album. These
are the five checks behind the PWA's 📂 Loose view (2026-12-08), each
built from the root-level files of the reference library:

  download_label     album "MongDoubtDave: … via SoundCloud.com"
  artist_in_title    title "Del Amitri, Nothing Ever Happens" /
                     "Bløf - Zoutelande (live)"
  number_prefix      title "02 - The Dark Forest"
  blurb              title "Bury Our Bones…: From the Sunday Times…"
  placeholder_artist artist "Audio Book(s)", "Unknown", blank

A SUGGESTION is offered only where the words decide it, and it is never
applied by the gateway — a person presses Save. Refusals that matter:

* "A, B" in a title names an artist only when A is an artist the library
  already holds: a comma is far too common in titles to split on sight.
  "A - B" (spaced dash) also counts when the album is a download label,
  because then the artist tag is the uploader, not the performer.
* A placeholder artist is swapped for the album only when the album is a
  plausible name (`is_a_performer_name`) and differs from the title —
  "Audio Books / Paul Scheele / Ten Minute…" yes, "Audio Book / '' /
  Guided Meditation" no: nothing says who it is.
* A bare "-" never splits ("Hypnosis & Relaxation-Deep Sl",
  "Jean-Marc"); only a spaced one does.

Pure: no I/O. Shared by `/api/loose_files` and its tests.
"""
from __future__ import annotations

import re

from dlna_artist_infer import is_a_performer_name

_LABEL = re.compile(r"^(?P<up>[^:]+):\s*(?P<body>.+?)\s+via\s+"
                    r"(?P<site>[\w.-]+\.(?:com|net|org|io|fm))\s*$", re.I)
_NUMBER = re.compile(r"^\s*(?P<n>\d{1,3})\s*[-.–]\s+(?P<rest>\S.*)$")
_PLACEHOLDERS = {"audio book", "audio books", "audiobook", "audiobooks",
                 "audio-book", "unknown", "unknown artist", "unknown author",
                 "author", "narrator", "track", "artist"}

TEXT = {
    "download_label": "The album is a download label (“via {site}”).",
    "artist_in_title": "The title starts with an artist (“{artist}”).",
    "number_prefix": "A number in front of the title (“{n} - ”).",
    "blurb": "The title carries a blurb after the colon.",
    "placeholder_artist": "“{artist}” is not a name.",
    "no_artist": "There is no artist.",
}


def _cf(s: str) -> str:
    return (s or "").strip().casefold()


def _split_artist(title: str, known: set, label: bool):
    """(artist, rest) when the title opens with an artist, else None."""
    for sep in (" - ", " – ", ", "):
        if sep not in title:
            continue
        a, rest = (p.strip() for p in title.split(sep, 1))
        if not a or not rest or a.isdigit():
            continue
        if _cf(a) in known or (label and sep != ", "):
            return a, rest
    return None


def check(artist: str, album: str, title: str, known_artists=()) -> dict:
    """{hints: [{code, text}], suggestion: {field: value}} for one loose
    file. `known_artists` = the library's artists, casefolded. The
    suggestion holds only fields it would CHANGE, never a blank."""
    orig = {"artist": artist or "", "album": album or "", "title": title or ""}
    w = dict(orig)
    known = set(known_artists)
    hints = []

    def hint(code, **kw):
        hints.append({"code": code, "text": TEXT[code].format(**kw)})

    m = _NUMBER.match(w["title"])
    if m:
        hint("number_prefix", n=m["n"])
        w["title"] = m["rest"].strip()
        am = _NUMBER.match(w["album"])
        if am and am["n"] == m["n"]:
            w["album"] = am["rest"].strip()

    if (w["album"] and _cf(w["title"]).startswith(_cf(w["album"]) + ":")
            and len(w["title"]) - len(w["album"]) >= 15):
        hint("blurb")
        w["title"] = w["album"]

    a = w["artist"].strip()
    if not a:
        hint("no_artist")
    elif _cf(a) in _PLACEHOLDERS or not is_a_performer_name(a, allow_numeric=True):
        hint("placeholder_artist", artist=a)
        if (w["album"] and _cf(w["album"]) != _cf(w["title"])
                and not any(c.isdigit() for c in w["album"])
                and is_a_performer_name(w["album"])):
            w["artist"], w["album"] = w["album"], w["title"]

    label = _LABEL.match(w["album"])
    split = _split_artist(w["title"], known - {_cf(w["artist"])}, bool(label))
    if split:
        hint("artist_in_title", artist=split[0])
        w["artist"], w["title"] = split
    if label:
        hint("download_label", site=label["site"])
        body = label["body"].strip()
        # The label usually repeats the title: then the album is the
        # (cleaned) title, a single — not the label's copy of it.
        w["album"] = w["title"] if _cf(body) == _cf(orig["title"]) else body

    suggestion = {k: v for k, v in w.items() if v and v != orig[k]}
    return {"hints": hints, "suggestion": suggestion}
