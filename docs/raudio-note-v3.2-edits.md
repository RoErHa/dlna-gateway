# rAudio note: editing tags and the 📂 Loose list (for V3.2, RA-98)

From the gateway session, for rAudio's V3.2 planning. Written 2026-12-08
against gateway `f332d81` (2.6.0 + two commits), after the PWA version had
been used for real on the owner's own library. **Nothing on the gateway
needs to change for this**: every endpoint below is live. The exact
contract (bodies, replies, refusal codes) is
[`gateway-contract-edits.md`](gateway-contract-edits.md); this note is the
client side: what to build, how the PWA does it, and what to watch out for.

## Where it came from

rAudio's note `gateway-note-edits.md` (the Del Amitri file that was
in no album after a fix) led to three gateway changes, built and deployed
on 2026-12-08:

1. **An edit is a library change.** A save that changes a value bumps the
   library's generation; rAudio's RA-96 pill already follows that.
2. **Root-level files are albums.** A file with no folder gets its album from
   its tags, with an opaque `~loose:…` `album_key`. 5 music files and 11
   audiobooks that had been in no album list on any surface are now listed.
3. **`POST /api/edit_track` became a contract.** Fixed refusal codes, and a
   reply that carries the new row and the generation.

Then the owner asked for a way to pick out the root-level files whose tags
look wrong. That became the **📂 Loose list**, tried in the PWA first, "and
if it works, rAudio follows in V3.2". It works: the same evening the owner
went through it on the live gateway, and Music went from 3 files to check
to 0, Audiobooks from 8 to 1, through 14 saves.

## What V3.2 can build

Two pieces. The first is RA-98 as planned; the second is optional.

### 1. The edit form (RA-98)

Title, artist, album, genre and year, on any track.

- **Fill it from the row, plus `/api/track_meta?url=` for the year.**
  Show `year_original`, else `year`, else blank. Track rows carry no year
  the form can trust.
- **Send only what the person changed**, plus `url`. Leave a field out to
  keep it. Never send `""`: the gateway refuses it (400 `bad_request`),
  because a blank cannot be stored as an override. `year: null` clears the
  year override, so the file's own year shows again.
- **Nothing changed → don't post.** The PWA closes the form. A post that
  changes nothing is harmless (`changed: false`, no bump), but it is a
  round trip for nothing.
- **After a 200, use the reply, not your own copy.** `track` is the row as
  it is now (title, artist, album, genre, `album_key`). If `album_key`
  differs from the album the person came from, the track has moved:
  for a root-level file an artist or album edit gives it a NEW loose key.
  Reopen `track.album_key` to show the result, rather than reloading an
  album that no longer holds the track.
- **Your own edit is not "Library updated".** The reply's `generation` is
  the library's number after the edit. Record it as the generation your
  lists are at (and drop any cached browse responses). The `library` event
  that follows within 30 s is then not newer, and the pill stays away. The
  PWA does exactly this (`_libGen` in `static/app.js`): without it, the
  pill rose over the list the person was working in, after every save.
- **Refusals:** 400 `bad_request` is a client bug (show `error`). 404
  `track_not_found` means the file went while the form was open: close
  the form and reload the list. 500 `error`: show `error` and keep the form
  open, so nothing typed is lost.
- **Audiobooks, optional:** the PWA's form also has a language picker for
  a chapter of a folder book (`GET`/`POST /api/book_language`, documented
  in docs/AUDIOBOOKS.md). Not part of RA-98; it only matters if rAudio
  shows the 🌐 view.

### 2. The 📂 Loose list (optional, tried in the PWA)

`GET /api/loose_files?udn=` → every root-level file of one library, the
doubtful ones first, with `to_check` (how many look wrong).

What the PWA does, and what proved right in use:

- **An entry point with the count.** In the PWA it is a letter-bar button,
  in front of ⭐: `📂 3`, or a bare `📂` once nothing is left to check. Ask
  for the count once per library when the screen appears, and again after
  a save or a `library` event. The list is small (16 files on this
  library), so one request is the whole thing: there is no paging.
- **Rows:** title, then `artist · album`, then the hints' `text` in amber
  for a doubtful file. The doubtful ones come first; the gateway has already
  sorted them. Open the edit form on a tap.
- **In the form, a hint box above the fields:**
  - where the file is (`📂 Loose file 2 of 16 — no folder, so its album is
    its tags.`), so the person knows why these tags matter;
  - the hints' `text`, joined;
  - **"Use suggestion"** only when `suggestion` is not empty. It FILLS the
    fields and saves nothing. The person reads it and presses Save. Never
    apply a suggestion without that press: the gateway refuses to guess,
    and a client must not turn a suggestion into a decision either.
  - with hints but an empty `suggestion`: say so ("No suggestion — the
    words don't say what it should be") and let the person type. On this
    library that is the "Audio Book" files: nothing in the tags names the
    author.
- **"Save & next ▸"** beside Save. It saves, reads the list again (a fixed
  file loses its hints and drops down), and opens the first doubtful file
  AFTER the one just saved, in the order the person saw. If there is none
  after it, it takes the first doubtful file from the top. When none are
  left, it closes the form and says so (the PWA: "✓ All loose files
  checked"). This is what made 14 saves a few minutes' work.
- **Hint codes are fixed** (`download_label`, `artist_in_title`,
  `number_prefix`, `blurb`, `placeholder_artist`, `no_artist`). `text` is
  English, written for people. Use the code if rAudio wants an icon or its
  own wording; never parse `text`.
- **Root-level files only, one at a time, no multi-select.** The owner's
  call, and it held in use: each file needs its own reading.
- **Where it shows: the owner chose Mac only for the PWA** ("tag clean-up
  is desk work"). The PWA hides it on iPhone and iPad (an iPad also reports
  a Mac platform, so touch points tell them apart). In rAudio that would be
  the macOS build only (`#if os(macOS)`). That is rAudio's decision; this
  is what was tried.

## Things that will bite

- **A loose `album_key` changes when its artist or album changes.** It is
  computed from the tags on every read, never stored. A favourite saved
  under the old key then shows 0 tracks, like a deleted folder. Accepted
  on the gateway side: the edit's `library` event is the signal to reload.
  Don't cache loose keys across an edit.
- **Track rows of a root-level file still have `album_key: ""`.** Only
  album rows carry the loose key, and the edit reply's `track.album_key`.
  So search's "open album" still has no key for such a track; the
  artist's page lists its album. A root-level book still resumes by its
  url (`Track.bookKey` falls back to the url), and `/api/positions` gives it
  `folder: <loose key>` so Continue can open it.
- **The 📂 list is not on the Service Worker's cache list, and must not be
  cached by rAudio either**: after a save it has to be the new list.
- **Subsonic (Amperfy) is behind:** its song `albumId` for a root-level
  file is still the old `(artist, album)` id. Not rAudio's surface; noted so
  a mismatch seen in Amperfy isn't read as a rAudio bug.

## How to check it (curl, over Tailscale)

```
H=https://<host>.<tailnet>.ts.net:8443
curl -s "$H/api/loose_files?udn=<udn>"                      # to_check N, doubtful first
curl -s -X POST -H 'Content-Type: application/json' \
     -d '{"url":"<url>","title":"<fixed title>"}' "$H/api/edit_track"
                                                            # changed:true, generation G, track.album_key
curl -s "$H/api/loose_files?udn=<udn>"                      # that file: hints [] → to_check N-1
curl -s "$H/api/index/status?udn=<udn>"                     # generation G
curl -s -X POST -H 'Content-Type: application/json' \
     -d '{"url":"<url>","title":""}' "$H/api/edit_track"    # 400 bad_request
```

Test data: the PWA's checks are pinned in the gateway's
`tests/test_loose_hints.py` (the 16 real root-level files of the day, and
each refusal), and the PWA flow in `tests/frontend/test_loose_files.py`.
Those two files are the best guide to which suggestions rAudio will see.
