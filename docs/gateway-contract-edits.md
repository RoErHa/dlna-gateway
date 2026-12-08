# Gateway contract: track edits, loose files, album counts (rAudio V3.1 / V3.2, RA-98)

Started as rAudio's note `gateway-note-edits.md` (read against gateway 2.6.0,
2026-12-08); this is that note answered, as built. rAudio never changes the gateway
(D-76). **Implemented 2026-12-08** on top of 2.6.0. Covered by
`tests/test_loose_albums.py` (40) and, for the 📂 list below, `tests/test_loose_hints.py`
(18) and `tests/frontend/test_loose_files.py` (8). Deployed the same day and used for real:
14 edits through the 📂 list took Music from 3 files to check to 0 and Audiobooks from
8 to 1. What rAudio would build on it in V3.2: [`raudio-note-v3.2-edits.md`](raudio-note-v3.2-edits.md).

| Asked | Built | Where |
|---|---|---|
| A. a manual edit is a library change | yes | `edit_track_meta` bumps `library_generation` in the same write |
| A. tools that write metadata bump once per run | yes, the six metadata tools | `bump_for_urls`, `tools/generation_bump.py` |
| B. album counts agree with album lists | yes — by a THIRD way, see below | `artist_album_count`, `dlna_loose_album.py` |
| C1. `edit_track` is the contract | yes, with fixed refusal codes now | below |
| C2. the reply carries the new row | yes, the row and the generation | below |
| C3. may a client clear a field? | **no** — set only; `year: null` still clears the year | below |

## A. An edit is a library change

`POST /api/edit_track` that **changes** at least one value (title, artist, album,
genre or year) adds 1 to the `library_generation` of every library holding the url,
inside the same write. Saving the form with nothing changed bumps nothing. The 30 s
check turns that into the one `{"type":"library","udn","generation"}` event rAudio
already follows (RA-96). **No rAudio change.**

The tools that change track metadata outside a scan bump once per run per library,
after their own writes: `improve_song_years`, `correct_year_drift`,
`relink_orphan_overrides`, `relink_overrides_to_localfs`, `post_beets_reindex`
(dropping AcoustID overrides) and `audit_override_mismatches`. Art filling
(`fill_localfs_album_art`, the in-process art fetcher) does not: a cover is not
metadata, and a list reload for every cover found would be noise.

## B. Root-level files are albums now: "no folder → the tags decide"

The cause was not the count. On a LocalFs library an album is a **folder**; a file
straight in the root of the music or audiobook folder has none (`album_key = ''`),
and every album list dropped those rows. The tags still counted the album NAME on
the artist row. Measured on 2026-12-08: 5 music files and **11 audiobooks** were in
no album list on any surface (PWA, Naim, CarPlay), only findable as a track in
search.

Neither suggested fix closed that: (1) would fix the number but leave the files
unreachable; (2) with an empty key would match `(artist, album)` across the whole
library and pull in a folder album of the same name, and rAudio refuses to favourite
or open an album with an empty key (`FavouritesModel.swift:53`, `BooksModel.swift:46`).

What was built instead: **a root-level file's album is its tags** — `(artist,
album)`, the rule every non-LocalFs source already uses; a blank album tag falls back
to the file's title (a single-file book, a loose single).

- Album rows (`all_albums`, `artist_albums`, `browse_letter`, genres, decades,
  search, the 🌐 language view, favourites) list them, with
  `"album_key": "~loose:<n>:<artist>/<album>"`. **Treat it as opaque**, as today:
  pass it back to `album_tracks` / favourites unchanged. It opens exactly that file
  or files — never a folder album that shares the name.
- Artist **plus** album, so two root files tagged "Greatest Hits" by different
  artists stay two albums.
- An artist row's `album_count` now counts what `artist_albums` lists (folders and
  loose albums holding their tracks, appearances included), on `/api/artists`,
  `browse_letter?mode=artists` and search. Search's artist rows count the artist's
  whole library, not just the tracks that matched.
- **Track rows keep `album_key: ""`** for a root-level file. A book's resume slot
  comes from a track's key (`Track.bookKey` falls back to the url), and a root-level
  book has always resumed by its url — that stays. Two consequences: search's
  "open album" (`SearchView.swift:157`) still has no key for such a track, and
  `GoToViews` still finds no folder. Open it from the artist's page instead.
- `GET /api/position?album_key=<loose key>` answers with the file's url-keyed
  bookmark, and `/api/positions` gives a root-level book `folder: <loose key>`, so
  rAudio's Continue (`BooksModel` → `folderQuery`) opens it.
- **The key follows the tags.** It is computed when a list is read, never stored, so
  an edit shows at once. The flip side: editing a loose file's artist or album gives
  its album a NEW key. A favourite (or a 🌐 language set by hand) saved under the old
  key no longer matches that album. The edit's `library` event tells rAudio to
  reload; a stale favourite shows with 0 tracks, the same as a deleted folder.

Subsonic (Amperfy) follows since 2.7.1: a root-level file's song objects (`albumId`,
`parent`, `coverArt`) carry the same loose id as its album row, and cover art for a
loose album id is the file's own (`tests/test_subsonic_loose.py`). Not rAudio's
surface.

## C. `POST /api/edit_track`

Body (JSON):

```json
{"url": "<track url>", "title": "…", "artist": "…", "album": "…", "genre": "…", "year": 1985}
```

- `url` is required. Every other field is optional: **leave a field out** to keep
  it. A string field that is present must be a non-empty string; it is trimmed.
- `year`: an integer 1900–2100 sets the original-release year; `null` clears that
  override (the file's own year shows again).
- **No clearing of a text field (C3).** `""` is refused. In `metadata_overrides`
  NULL means "no override", so a blank could not be stored: the row would show
  empty until the next scan put the file's tag back. A field you want gone is
  better fixed by setting the right value.

Reply 200:

```json
{"ok": true, "changed": true, "generation": 8,
 "track": {"url": "…", "title": "Tell her this", "artist": "Del Amitri",
           "album": "Morkelfan", "genre": "Pop",
           "album_key": "~loose:10:Del Amitri/Morkelfan"}}
```

- `changed`: false when every value was already so (nothing bumped).
- `generation`: the library's generation after the edit. If it is higher than the
  one rAudio's lists were loaded at, they are stale — no need to wait for the event.
- `track.album_key`: the album the track is in **now** — the folder, or the loose key
  (which an artist or album edit has just changed). Open that to show the result.
  `year` is not in `track`; read it with `/api/track_meta` if needed.

Refusals, like the playlist endpoints (`docs/gateway-contract-playlists.md`): JSON
with `ok: false`, a fixed `code` and an `error` for people.

| Status | `code` | When |
|---|---|---|
| 400 | `bad_request` | no `url`, a text field empty or not a string, a year that is not an integer or outside 1900–2100 |
| 404 | `track_not_found` | the url is not a track in the library (until now: 200 `ok: false`) |
| 500 | `error` | a bug; the log has it |

A body that is not a JSON object is a 400 **without** `code` (the shared parser,
as before). POST only, behind the request guard, like every write.

## What rAudio needs to change

- **V3.1: nothing.** The pill appears after an edit (A); the counts agree and the
  loose albums appear in lists rAudio already shows (B).
- **V3.2 (RA-98):** build the edit on the contract above. Send only the fields the
  person changed, never `""`. After a 200, use `track` (and `track.album_key` to
  reopen the album if it moved); treat 404 `track_not_found` as "gone, reload".
- Optional, not asked for: the 📂 list below, to pick the loose files out for
  clean-up. The PWA has it (on a Mac only); rAudio can follow in V3.2 once it has
  been tried there.

## D. `GET /api/loose_files?udn=` — the files to check (offered, not asked for)

Every root-level file of one library, **the doubtful ones first**, then by title:

```json
{"to_check": 11,
 "files": [{"url": "…", "title": "Del Amitri, Nothing Ever Happens",
            "artist": "MongDoubtDave",
            "album": "MongDoubtDave: Del Amitri, Nothing Ever Happens via SoundCloud.com",
            "genre": "", "album_key": "~loose:13:MongDoubtDave/…",
            "hints": [{"code": "artist_in_title", "text": "The title starts with an artist (“Del Amitri”)."},
                      {"code": "download_label", "text": "The album is a download label (“via SoundCloud.com”)."}],
            "suggestion": {"artist": "Del Amitri", "title": "Nothing Ever Happens",
                           "album": "Nothing Ever Happens"}}]}
```

- `to_check` = files with at least one hint. A file with no hints has `[]` and `{}`.
- `hints[].code` is fixed: `download_label`, `artist_in_title`, `number_prefix`,
  `blurb`, `placeholder_artist`, `no_artist`. `text` is for people (English).
- `suggestion` holds only the fields it would change, never a blank. It may be
  empty while there are hints: then the words do not say what it should be (two
  "Audio Book" files today) and a person has to type it.
- **Nothing is applied by the gateway.** Show the suggestion, let the person save
  it through `POST /api/edit_track` (above). The list is read again after a save:
  a fixed file loses its hints and drops down the list.
- The checks live in the gateway (`dlna_loose_hints.py`) so every client gives the
  same answers. Missing `udn` → 400 `bad_request`. Not cached by the PWA's
  Service Worker.

## How to check it (curl, over Tailscale)

```
curl -s "https://<host>.<tailnet>.ts.net:8443/api/index/status?udn=<udn>"            # generation N
curl -s -X POST -H 'Content-Type: application/json' \
     -d '{"url":"<url>","genre":"Pop"}' "https://<host>.<tailnet>.ts.net:8443/api/edit_track"
                                                                                       # changed:true, generation N+1
curl -s "https://<host>.<tailnet>.ts.net:8443/api/artist_albums?udn=<udn>&artist=Del%20Amitri"   # 2 rows
curl -s "https://<host>.<tailnet>.ts.net:8443/api/search?udn=<udn>&q=del%20amitri"     # artist album_count 2
```
