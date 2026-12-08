#!/usr/bin/env python3
"""
tests/test_loose_hints.py — what looks wrong about a loose file's tags,
and the fix the words decide (dlna_loose_hints), plus the
`/api/loose_files` list built on it (2026-12-08).

The cases are the root-level files of the reference library on the day
this shipped: 16 files, 11 flagged, 9 with a suggestion. Each refusal is
a test too — a suggestion that guesses is worse than none, because the
person trusts the button.

Run standalone:
    python3 -m unittest tests.test_loose_hints -v
"""
import asyncio
import json
import os
import sys
import tempfile
import unittest
from unittest.mock import patch

PROJECT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if PROJECT not in sys.path:
    sys.path.insert(0, PROJECT)

from dlna_library import LibraryDB
from dlna_loose_album import loose_key
from dlna_loose_hints import check

KNOWN = {"del amitri", "mongdoubtdave", "herman kleinhans"}


def _codes(r):
    return [h["code"] for h in r["hints"]]


class TestTheRealFiles(unittest.TestCase):

    def test_soundcloud_upload_with_a_known_artist(self):
        r = check("MongDoubtDave",
                  "MongDoubtDave: Del Amitri, Nothing Ever Happens via SoundCloud.com",
                  "Del Amitri, Nothing Ever Happens", KNOWN)
        self.assertEqual(_codes(r), ["artist_in_title", "download_label"])
        self.assertEqual(r["suggestion"], {"artist": "Del Amitri",
                                           "title": "Nothing Ever Happens",
                                           "album": "Nothing Ever Happens"})

    def test_soundcloud_upload_artist_dash_title(self):
        """Bløf is not in the library: the label is the evidence that the
        artist tag is the uploader, so a SPACED dash may split."""
        r = check("Thom Ummels",
                  "Thom Ummels: Bløf - Zoutelande (live) via SoundCloud.com",
                  "Bløf - Zoutelande (live)", KNOWN)
        self.assertEqual(r["suggestion"], {"artist": "Bløf",
                                           "title": "Zoutelande (live)",
                                           "album": "Zoutelande (live)"})

    def test_soundcloud_label_only(self):
        t = "Casa Noble Lisboa 9 :  Mar De Tranquilidade ((música em romântica))"
        r = check("Octupone", f"Octupone: {t} via SoundCloud.com", t, KNOWN)
        self.assertEqual(_codes(r), ["download_label"])
        self.assertEqual(r["suggestion"], {"album": t})
        self.assertIn("via SoundCloud.com", r["hints"][0]["text"])

    def test_number_in_front(self):
        r = check("Cixin Liu", "02 - The Dark Forest", "02 - The Dark Forest")
        self.assertEqual(_codes(r), ["number_prefix"])
        self.assertEqual(r["suggestion"], {"title": "The Dark Forest",
                                           "album": "The Dark Forest"})

    def test_blurb_after_the_colon(self):
        r = check("V. E. Schwab", "Bury Our Bones in the Midnight Soil",
                  "Bury Our Bones in the Midnight Soil: From the Sunday Times "
                  "bestselling author of The Invisible Life of Addie LaRue")
        self.assertEqual(r["suggestion"],
                         {"title": "Bury Our Bones in the Midnight Soil"})

    def test_placeholder_artist_with_a_name_in_the_album(self):
        r = check("Audio Books", "Paul Scheele", "Ten Minute Deep Relaxation Break")
        self.assertEqual(_codes(r), ["placeholder_artist"])
        self.assertEqual(r["suggestion"], {"artist": "Paul Scheele",
                                           "album": "Ten Minute Deep Relaxation Break"})

    def test_placeholder_artist_without_evidence_gets_no_guess(self):
        r = check("Audio Book", "", "Guided Meditation")
        self.assertEqual(_codes(r), ["placeholder_artist"])
        self.assertEqual(r["suggestion"], {})

    def test_good_files_are_quiet(self):
        for a, al, t in [("Del Amitri", "Morkelfan", "Tell her this"),
                         ("Herman Kleinhans", "Tydlose Treffers", "Amsterdam"),
                         ("Aldous Huxley", "The Devils of Loudun", "The Devils of Loudun"),
                         ("DK", "The Science Book", "The Science Book")]:
            with self.subTest(title=t):
                self.assertEqual(check(a, al, t, KNOWN),
                                 {"hints": [], "suggestion": {}})


class TestRefusals(unittest.TestCase):

    def test_a_bare_dash_never_splits(self):
        self.assertEqual(check("Someone", "", "Hypnosis & Relaxation-Deep Sl",
                               {"hypnosis & relaxation"})["hints"], [])

    def test_a_comma_needs_a_known_artist(self):
        self.assertEqual(check("Nina Simone", "", "Here Comes the Sun, Live",
                               KNOWN)["hints"], [])

    def test_a_spaced_dash_needs_a_known_artist_without_a_label(self):
        self.assertEqual(check("Queen", "", "Bohemian Rhapsody - Remastered",
                               KNOWN)["hints"], [])
        r = check("Uploader", "", "Del Amitri - Tell her this", KNOWN)
        self.assertEqual(r["suggestion"], {"artist": "Del Amitri",
                                           "title": "Tell her this"})

    def test_the_own_artist_is_not_another_artist(self):
        self.assertEqual(check("Del Amitri", "", "Del Amitri, Live", KNOWN)["hints"], [])

    def test_a_number_is_not_an_artist(self):
        self.assertEqual(_codes(check("X", "", "99 - Luftballons", {"99"})),
                         ["number_prefix"])
        self.assertEqual(check("Nena", "", "99 Luftballons")["hints"], [])

    def test_never_suggests_a_blank(self):
        r = check("", "", "Only a title")
        self.assertEqual(_codes(r), ["no_artist"])
        self.assertNotIn("", r["suggestion"].values())

    def test_numeric_bands_are_names(self):
        self.assertEqual(check("112", "Room 112", "Cupid")["hints"], [])


class TestTheList(unittest.TestCase):

    def setUp(self):
        fd, self.path = tempfile.mkstemp(suffix=".db")
        os.close(fd)
        self.db = LibraryDB(db_file=self.path)
        rows = [("a", "", "Del Amitri", "Morkelfan", "Tell her this"),
                ("b", "", "Cixin Liu", "02 - The Dark Forest", "02 - The Dark Forest"),
                ("c", "", "Audio Book", "", "Guided Meditation"),
                ("d", "Folder/Album", "Del Amitri", "Waking Hours", "Kiss This")]
        self.db.upsert_tracks("uuid:localfs-t", [
            {"id": i, "url": f"http://h/{i}", "title": t, "artist": a,
             "album": al, "album_key": k, "file_path": f"/m/{i}.flac"}
            for i, k, a, al, t in rows])

    def tearDown(self):
        os.unlink(self.path)

    def test_only_root_files_doubtful_first(self):
        files = self.db.loose_files("uuid:localfs-t")
        self.assertEqual([f["title"] for f in files],
                         ["02 - The Dark Forest", "Guided Meditation", "Tell her this"])
        self.assertEqual(files[2]["album_key"],
                         loose_key("Del Amitri", "Morkelfan", "Tell her this"))

    def _route(self, query):
        import dlna_asgi_loose
        import dlna_asgi_state
        from starlette.requests import Request
        req = Request({"type": "http", "method": "GET", "path": "/api/loose_files",
                       "query_string": query.encode(), "headers": []})
        with patch.object(dlna_asgi_state, "DB", self.db):
            resp = asyncio.run(dlna_asgi_loose.loose_files_route(req))
        return resp.status_code, json.loads(resp.body)

    def test_the_route_counts_what_to_check(self):
        status, body = self._route("udn=uuid:localfs-t")
        self.assertEqual(status, 200)
        self.assertEqual(body["to_check"], 2)
        self.assertEqual(len(body["files"]), 3)
        self.assertEqual(body["files"][0]["suggestion"],
                         {"title": "The Dark Forest", "album": "The Dark Forest"})

    def test_the_route_needs_a_udn(self):
        status, body = self._route("")
        self.assertEqual((status, body["code"]), (400, "bad_request"))


if __name__ == "__main__":
    unittest.main()
