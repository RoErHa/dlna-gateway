#!/usr/bin/env python3
"""
tests/test_library_changes.py — telling clients the library changed
(2026-12-08, docs/gateway-note-library-events.md, rAudio RA-96).

  * the generation goes up by ONE per scan that changed tracks, and not at
    all for a scan that changed nothing — a forced rebuild included;
  * it survives clear(udn), and a scan from another process (a second
    LibraryDB on the same file) bumps it too;
  * `LibraryChanges.check()` turns each increase into one `library` event;
  * new files are found by themselves: the watcher's events collapse into
    one rescan once they settle (`AutoScan`), with a real FSEvents watcher
    on a temp folder;
  * `/api/index/status` and `/api/servers` carry the number.
"""
import os
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

PROJECT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if PROJECT not in sys.path:
    sys.path.insert(0, PROJECT)

import api_browse
import dlna_asgi_state
import dlna_providers.localfs as lfs
from dlna_library import LibraryDB
from dlna_generation_check import LibraryChanges
from dlna_localfs_autoscan import AutoScan, run_scan, scan_lock
from dlna_providers.localfs import LocalFsProvider
from tests.test_playlist_editing import _request


def _tags(path):
    tag = path.with_suffix(".tag")
    title = tag.read_text() if tag.exists() else path.stem
    return {"title": title, "artist": path.parent.name, "album": "A",
            "duration": "0:03:00", "mime": "audio/flac"}


class _Lib(unittest.TestCase):
    def setUp(self):
        fd, self.path = tempfile.mkstemp(suffix=".db")
        os.close(fd)
        self.db = LibraryDB(db_file=self.path)
        self._tmp = tempfile.TemporaryDirectory(prefix="libchg-")
        self.root = Path(self._tmp.name).resolve()
        self.p = LocalFsProvider(self.db, self.root)
        for target, name, kw in ((lfs, "_require_mutagen", {}),
                                 (lfs, "_read_tags", {"side_effect": _tags}),
                                 (lfs, "_extract_art_hash", {"return_value": None})):
            patcher = mock.patch.object(target, name, **kw)
            patcher.start()
            self.addCleanup(patcher.stop)

    def tearDown(self):
        self._tmp.cleanup()
        for suffix in ("", "-wal", "-shm"):
            if os.path.exists(self.path + suffix):
                os.unlink(self.path + suffix)

    def write(self, rel, title=None):
        f = self.root / rel
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_bytes(b"\0" * 16)
        if title:
            f.with_suffix(".tag").write_text(title)
        return f

    def gen(self):
        return self.db.library_state(self.p.udn)["generation"]


class TestGeneration(_Lib):
    def test_a_library_never_scanned_is_zero(self):
        self.assertEqual(self.db.library_state(self.p.udn),
                         {"db_tracks": 0, "generation": 0, "changed_at": None})
        self.assertEqual(self.db.library_state("")["generation"], 0)

    def test_one_per_scan_that_changed_tracks(self):
        self.write("X/a.flac")
        self.write("X/b.flac")
        self.p.rescan()
        self.assertEqual(self.gen(), 1)
        self.assertTrue(self.db.library_state(self.p.udn)["changed_at"])
        self.p.rescan()                               # nothing moved
        self.assertEqual(self.gen(), 1)
        self.write("Y/c.flac")                        # an album added
        self.p.rescan()
        self.assertEqual(self.gen(), 2)
        (self.root / "Y/c.flac").unlink()             # …and removed
        self.p.rescan()
        self.assertEqual(self.gen(), 3)

    def test_a_retag_counts_and_a_touch_does_not(self):
        f = self.write("X/a.flac")
        self.p.rescan()
        os.utime(f, (time.time() + 5, time.time() + 5))   # mtime only
        self.p.rescan()
        self.assertEqual(self.gen(), 1)
        self.write("X/a.flac", title="New title")
        os.utime(f, (time.time() + 10, time.time() + 10))
        self.p.rescan()
        self.assertEqual(self.gen(), 2)

    def test_a_forced_rebuild_of_an_untouched_library_leaves_it(self):
        self.write("X/a.flac")
        self.p.rescan()
        self.p.rescan(force=True)
        self.assertEqual(self.gen(), 1)

    def test_it_survives_clear(self):
        self.write("X/a.flac")
        self.p.rescan()
        self.db.clear(self.p.udn)
        self.assertEqual(self.gen(), 1)

    def test_a_scan_from_another_process_bumps_it(self):
        """tools/localfs_scan.py opens its own LibraryDB on the same file."""
        self.write("X/a.flac")
        other = LibraryDB(db_file=self.path)
        LocalFsProvider(other, self.root).rescan()
        self.assertEqual(self.gen(), 1)

    def test_the_upnp_crawl_bumps_it(self):
        self.db.bump_generation_now("uuid:minim")
        self.assertEqual(self.db.generations()["uuid:minim"][0], 1)


class TestChecks(unittest.TestCase):
    def setUp(self):
        self.gens, self.sent = {}, []
        self.c = LibraryChanges(read=lambda: dict(self.gens),
                                publish=self.sent.append)

    def test_the_first_check_is_only_a_baseline(self):
        self.gens = {"u1": (4, 1)}
        self.assertEqual(self.c.check(), [])
        self.assertEqual(self.sent, [])

    def test_one_event_per_increase(self):
        self.gens = {"u1": (4, 1)}
        self.c.check()
        self.gens = {"u1": (5, 2), "u2": (1, 2)}
        self.c.check()
        self.c.check()                                 # nothing new
        self.assertEqual(self.sent, [
            {"type": "library", "udn": "u1", "generation": 5},
            {"type": "library", "udn": "u2", "generation": 1}])

    def test_a_failing_read_is_logged_not_raised(self):
        c = LibraryChanges(read=mock.Mock(side_effect=OSError("locked")),
                           publish=self.sent.append)
        with self.assertLogs("dlna.library", "WARNING"):
            self.assertEqual(c.check(), [])

    def test_concurrent_checks_announce_once(self):
        self.gens = {"u1": (1, 1)}
        self.c.check()
        self.gens = {"u1": (2, 2)}
        ts = [threading.Thread(target=self.c.check) for _ in range(8)]
        for t in ts:
            t.start()
        for t in ts:
            t.join()
        self.assertEqual(len(self.sent), 1)

    def test_start_takes_the_baseline_before_any_scan(self):
        self.gens = {"u1": (3, 1)}
        self.c.start(interval=0)
        self.gens = {"u1": (4, 2)}
        self.c.check()
        self.assertEqual(self.sent[0]["generation"], 4)


class TestRunScan(_Lib):
    def test_it_announces_what_it_changed(self):
        self.write("X/a.flac")
        checks = mock.Mock()
        with mock.patch("dlna_generation_check.CHANGES", checks):
            stats = run_scan(self.p)
        self.assertEqual(stats["new"], 1)
        checks.check.assert_called_once()

    def test_scans_of_one_root_never_overlap(self):
        self.write("X/a.flac")
        held = scan_lock(self.p.udn)
        held.acquire()
        done = threading.Event()

        def scan():
            with mock.patch("dlna_generation_check.CHANGES"):
                run_scan(self.p)
            done.set()
        threading.Thread(target=scan, daemon=True).start()
        self.assertFalse(done.wait(0.3))
        held.release()
        self.assertTrue(done.wait(5))


class TestAutoScan(unittest.TestCase):
    def test_a_burst_of_changes_is_one_scan_after_they_settle(self):
        scans = []
        a = AutoScan(mock.Mock(), "Music", delay=0.3,
                     scan=lambda p: scans.append(time.monotonic()) or {})
        t0 = time.monotonic()
        for _ in range(50):
            a.poke()
            time.sleep(0.01)
        time.sleep(1.0)
        self.assertEqual(len(scans), 1)
        self.assertGreaterEqual(scans[0] - t0, 0.3 + 0.45)

    def test_a_change_during_a_scan_gets_a_scan_of_its_own(self):
        scans, gate = [], threading.Event()

        def slow(p):
            scans.append(1)
            gate.wait(2)
            return {}
        a = AutoScan(mock.Mock(), "Music", delay=0.05, scan=slow)
        a.poke()
        time.sleep(0.2)            # first scan running
        a.poke()
        gate.set()
        time.sleep(0.5)
        self.assertEqual(len(scans), 2)

    def test_off_when_the_delay_is_zero(self):
        prov = mock.Mock()
        self.assertFalse(AutoScan(prov, "Music", delay=0).start())
        prov.watch_changes.assert_not_called()

    def test_no_watchdog_is_not_an_error(self):
        prov = mock.Mock()
        prov.watch_changes.side_effect = NotImplementedError("no watchdog")
        self.assertFalse(AutoScan(prov, "Music", delay=60).start())

    def test_a_failing_scan_is_logged(self):
        a = AutoScan(mock.Mock(), "Music", delay=0.01,
                     scan=mock.Mock(side_effect=RuntimeError("not mounted")))
        with self.assertLogs("dlna.localfs", "WARNING"):
            a.poke()
            time.sleep(0.3)


class TestTheWatcherFindsNewFiles(_Lib):
    """A real FSEvents watcher on a temp folder: a file copied in is
    indexed without anyone pressing anything."""

    def test_a_new_file_is_indexed_by_itself(self):
        self.write("X/a.flac")
        self.p.rescan()
        auto = AutoScan(self.p, "Music", delay=0.5)
        with mock.patch("dlna_generation_check.CHANGES"):
            self.assertTrue(auto.start())
            try:
                time.sleep(0.5)              # FSEvents needs a moment
                self.write("Y/new.flac")
                deadline = time.time() + 15
                while time.time() < deadline and self.gen() < 2:
                    time.sleep(0.2)
            finally:
                self.p._fs_watcher.stop()
        self.assertEqual(self.gen(), 2)
        self.assertEqual(self.db.track_count(self.p.udn), 2)


class TestTheRoutes(_Lib):
    def setUp(self):
        super().setUp()
        for mod in (dlna_asgi_state, api_browse):
            p = mock.patch.object(mod, "DB", self.db)
            p.start()
            self.addCleanup(p.stop)

    def test_index_status_carries_the_generation(self):
        self.write("X/a.flac")
        self.p.rescan()
        status, body = _request("GET", "/api/index/status",
                                query=f"udn={self.p.udn}")
        self.assertEqual(status, 200)
        self.assertEqual((body["generation"], body["db_tracks"]), (1, 1))
        self.assertIsInstance(body["changed_at"], int)

    def test_an_unknown_udn_is_zero(self):
        _, body = _request("GET", "/api/index/status", query="udn=uuid:nope")
        self.assertEqual((body["generation"], body["changed_at"]), (0, None))

    def test_servers_carry_it(self):
        from dlna_registry import MediaServer
        self.write("X/a.flac")
        self.p.rescan()
        srv = MediaServer(udn=self.p.udn, name="Music", location="http://x",
                          control_url="http://x", base_url="http://x")
        reg = mock.Mock()
        reg.all.return_value = [srv]
        rend = mock.Mock()
        rend.get.return_value = None
        with mock.patch.object(api_browse, "SERVERS", reg), \
             mock.patch.object(api_browse, "RENDERERS", rend), \
             mock.patch.object(api_browse, "get_provider", return_value=None):
            rows = api_browse.servers_payload()
        self.assertEqual(rows[0]["generation"], 1)


if __name__ == "__main__":
    unittest.main()
