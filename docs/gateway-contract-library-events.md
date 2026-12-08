# Gateway contract: tell clients when the library changed (rAudio V3.1, RA-96)

Started as rAudio's note `gateway-note-library-events.md` (read against gateway
2.5.0, 2026-12-08); this is that note answered, as built. rAudio never changes the
gateway (D-76). **Implemented 2026-12-08** on top of 2.5.0. Covered by
`tests/test_library_changes.py` (23) and `tests/frontend/test_library_updated.py` (8),
including a real FSEvents watcher on a temp folder. Not yet measured on the live
gateway: that comes after the deploy.

| Asked | Built | Where |
|---|---|---|
| A. a generation per library, in the database | yes, as suggested | `library_generation`, `dlna_library_generation.py` |
| B. on `/api/index/status?udn=` | yes | `generation`, `changed_at` |
| B. (optional) on `/api/servers` | yes | `generation` on every row |
| C. a `library` event | yes | `/api/events` |
| Q1. new files appear by themselves? | **yes** | the FSEvents watcher is on, 60 s debounce |
| Q2. a 30 s in-process check? | **yes** | it catches `tools/localfs_scan.py` in another process |

## What rAudio wants to do

New or removed albums should show up in rAudio's lists without restarting the app.
rAudio never moves a list under your finger: a list that's off screen reloads
quietly, and a list that's on screen shows a "Library updated · Refresh" pill. To
do that, rAudio needs to know **that** the library changed, both while it's on
screen and after the phone has slept through the change.

## The generation

`library_generation(udn TEXT PRIMARY KEY, generation INTEGER NOT NULL,
changed_at INTEGER NOT NULL)`, `changed_at` from SQLite's clock (as `last_played`).

- It goes **up by 1 per scan that changed tracks**: a file added, a file removed, or
  a file retagged so its row differs. A scan that changed nothing leaves it alone —
  **also a forced rebuild of an untouched library**, and a file whose date changed
  but whose tags did not.
- Written in the scan's **last write**, together with the cache rows that make the
  scan's changes permanent. The track upsert just before it is its own write; if the
  gateway died between the two, the next scan re-reads those files, so a change can
  show one scan late but is never lost without a bump.
- A UPnP crawl (MinimServer, if one is indexed) replaces the whole index, so it
  always counts as a change.
- A scan from **another process** (`tools/localfs_scan.py`) writes the same table, so
  it bumps too.
- Survives restarts and `clear(udn)`.
- It only goes up. Compare with `>`: a library is stale when the number is higher
  than the one its lists were loaded at.

## Where to read it

`GET /api/index/status?udn=X` now adds:

```json
{"status": "idle", …, "db_tracks": 27408, "generation": 7, "changed_at": 1765201234}
```

A library never changed since this shipped, an unknown udn, or no `udn` at all:
`"generation": 0, "changed_at": null`. Everything else in the reply is unchanged.

`GET /api/servers`: every row now carries `"generation": <int>` (0 the same way).
rAudio loads that on every library load anyway, so one request answers both.

Note the starting point: **every library starts at 0 on the deploy**, and goes to 1
at the first scan that changes something. A client that remembered nothing treats
whatever it first reads as its baseline.

## The event

On the existing `/api/events` stream:

```
event: library
data: {"type": "library", "udn": "<udn>", "generation": 8}
```

- At most one per change, never per album: a scan bumps the number once.
- After a scan in the gateway's own process, it is sent **at once**.
- After a scan in another process, it is sent at the next check, within
  `LIBRARY_CHECK_SEC` (30 s).
- The first check after a gateway start only takes the baseline: a change made while
  the gateway was down is not announced. It is on `/api/index/status` and
  `/api/servers`, which is why rAudio's point 3 below matters.
- A missed event is never repeated. A `library` event for a library rAudio doesn't
  show (the video library has no generation; another udn) can be ignored.

## New files appear by themselves (question 1)

Yes. The music and audiobook roots are watched (FSEvents, via `watchdog`). When files
under a root have been quiet for **60 s** (`LOCALFS_AUTOSCAN_DELAY_SEC`; `0` turns it
off), the gateway runs one incremental rescan, which only re-reads files whose date or
size moved. Copying an album fires hundreds of file events, and they become one scan.
That scan ends with the check, so the event follows about 60 s after the last file
lands, plus the scan itself (a walk of the tree, seconds).

Only audio files wake it: a new `folder.jpg` alone doesn't. Scans of one root never
overlap (boot, the watcher and a rebuild from the PWA share a lock). A drive that
disappears makes the next rescan fail and log, and nothing is removed.

## What rAudio will do with it (unchanged from the note)

1. At each library load, remember the generation of the music and audiobook
   libraries (from `/api/servers`).
2. While on screen, listen to `/api/events`. A `library` event for a library whose
   generation is higher than the remembered one marks the lists stale.
3. When coming back to the front, and every 5 minutes while on screen as a safety
   net for a lost event stream, ask `/api/index/status?udn=` and compare.
4. Stale lists follow the rule above: quiet reload off screen, a pill on screen.

The PWA does the same since this change: it drops its cached browse responses (so
every list opened afterwards is fresh) and shows a "Library updated · Refresh" bar
over the list on screen.

## Refusals and limits

- An unknown udn in `/api/index/status` keeps its old behaviour; the generation is 0.
- No GET writes anything; there is no new POST.
- The generation says THAT a library changed, not WHAT changed. Reload the lists.

## How to check it (curl, over Tailscale)

```
curl -s https://<host>.<tailnet>.ts.net:8443/api/index/status?udn=<udn>   # generation, changed_at
curl -sN https://<host>.<tailnet>.ts.net:8443/api/events                  # then add or remove an album
```

Expected: about a minute after the last file of an album lands (or at once after a
rebuild that changed tracks), the generation is up by 1 and one `library` event has
arrived. A rebuild that changed nothing sends nothing.
