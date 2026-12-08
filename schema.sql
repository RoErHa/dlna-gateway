CREATE TABLE tracks (
                    id          INTEGER PRIMARY KEY AUTOINCREMENT,
                    udn         TEXT NOT NULL,
                    obj_id      TEXT,
                    url         TEXT NOT NULL,
                    title       TEXT,
                    artist      TEXT,
                    album       TEXT,
                    duration    TEXT,
                    art         TEXT,
                    mime        TEXT,
                    genre       TEXT DEFAULT '',
                    file_path   TEXT DEFAULT '',
                    bit_depth   INTEGER,
                    sample_rate INTEGER,
                    year        INTEGER,    -- file-tag year (DIDL-Lite dc:date)
                    album_key   TEXT DEFAULT '',
                    -- Credits, read from the file tags (2026-09-20).
                    -- Deliberately NOT in the UNIQUE below: they
                    -- describe who WROTE the song, so two rows that
                    -- differ only by composer are a retag of one file,
                    -- not two tracks.
                    composer    TEXT DEFAULT '',
                    lyricist    TEXT DEFAULT '',
                    UNIQUE(udn, artist, album, title, album_key, bit_depth, sample_rate)
                );
CREATE TABLE sqlite_sequence(name,seq);
CREATE TABLE index_meta (
                    udn        TEXT PRIMARY KEY,
                    indexed_at TEXT
                );
CREATE TABLE localfs_files (
                    path         TEXT PRIMARY KEY,
                    mtime        REAL    NOT NULL,
                    size         INTEGER NOT NULL,
                    track_id     TEXT    NOT NULL,
                    last_scanned INTEGER NOT NULL
                );
CREATE VIRTUAL TABLE tracks_fts USING fts5(
                    title, artist, album,
                    content=tracks, content_rowid=id,
                    tokenize='unicode61 remove_diacritics 1'
                )
/* tracks_fts(title,artist,album) */;
CREATE TABLE 'tracks_fts_data'(id INTEGER PRIMARY KEY, block BLOB);
CREATE TABLE 'tracks_fts_idx'(segid, term, pgno, PRIMARY KEY(segid, term)) WITHOUT ROWID;
CREATE TABLE 'tracks_fts_docsize'(id INTEGER PRIMARY KEY, sz BLOB);
CREATE TABLE 'tracks_fts_config'(k PRIMARY KEY, v) WITHOUT ROWID;
CREATE TRIGGER tracks_ai
                    AFTER INSERT ON tracks BEGIN
                        INSERT INTO tracks_fts(rowid, title, artist, album)
                        VALUES (new.id, new.title, new.artist, new.album);
                    END;
CREATE TRIGGER tracks_ad
                    AFTER DELETE ON tracks BEGIN
                        INSERT INTO tracks_fts(tracks_fts, rowid, title, artist, album)
                        VALUES ('delete', old.id, old.title, old.artist, old.album);
                    END;
CREATE TABLE metadata_overrides (
                    url       TEXT PRIMARY KEY,
                    artist    TEXT,
                    album     TEXT,
                    title     TEXT,
                    genre     TEXT,
                    year      INTEGER,   -- original release year (MusicBrainz)
                    updated_at TEXT DEFAULT (datetime('now'))
                , source TEXT NOT NULL DEFAULT 'manual');
CREATE TABLE album_art (
                    artist     TEXT NOT NULL,
                    album      TEXT NOT NULL,
                    art_url    TEXT NOT NULL,
                    source     TEXT DEFAULT 'sibling',
                    updated_at TEXT DEFAULT (datetime('now')),
                    PRIMARY KEY (artist, album)
                );
CREATE TABLE play_counts (
                    url         TEXT PRIMARY KEY,
                    count       INTEGER NOT NULL DEFAULT 0,
                    last_played INTEGER
                );
CREATE TABLE library_generation (
                    udn        TEXT PRIMARY KEY,
                    generation INTEGER NOT NULL,
                    changed_at INTEGER NOT NULL
                );
CREATE TABLE shuffle_dealt (
                    source   TEXT NOT NULL,
                    pool     TEXT NOT NULL,
                    url      TEXT NOT NULL,
                    round    INTEGER NOT NULL,
                    dealt_at INTEGER NOT NULL,
                    PRIMARY KEY (source, pool, url, round)
                );
CREATE TABLE lyrics (
                    url        TEXT PRIMARY KEY,
                    plain      TEXT,
                    synced     TEXT,
                    source     TEXT NOT NULL,
                    fetched_at INTEGER NOT NULL
                );
CREATE TABLE album_favourites (
                    artist     TEXT NOT NULL,
                    album      TEXT NOT NULL,
                    album_key  TEXT NOT NULL DEFAULT '',
                    added_at   INTEGER NOT NULL,
                    PRIMARY KEY (artist, album, album_key)
                );
CREATE TABLE playback_positions (
                    album_key    TEXT PRIMARY KEY,
                    url          TEXT NOT NULL,
                    position_sec REAL NOT NULL,
                    duration_sec REAL,
                    finished     INTEGER NOT NULL DEFAULT 0,
                    updated_at   INTEGER NOT NULL
                );
CREATE TABLE book_meta (
                    album_key  TEXT PRIMARY KEY,
                    author     TEXT,
                    title      TEXT,
                    series     TEXT,
                    series_seq REAL,
                    source     TEXT NOT NULL,
                    fetched_at INTEGER NOT NULL
                );
CREATE TABLE book_language (
                    album_key  TEXT PRIMARY KEY,
                    language   TEXT NOT NULL,
                    source     TEXT NOT NULL,
                    updated_at INTEGER NOT NULL
                );
CREATE TABLE radio_favourites (
                    station_uuid TEXT PRIMARY KEY,
                    name         TEXT NOT NULL,
                    stream_url   TEXT NOT NULL,
                    homepage     TEXT,
                    favicon      TEXT,
                    codec        TEXT,
                    bitrate      INTEGER,
                    country      TEXT,
                    tags         TEXT,
                    added_at     INTEGER NOT NULL,
                    sort_order   INTEGER NOT NULL DEFAULT 0
                );
CREATE TABLE playlists (
                    id         TEXT PRIMARY KEY,
                    name       TEXT NOT NULL,
                    created_at TEXT DEFAULT (datetime('now')),
                    sort_order INTEGER DEFAULT 0
                );
CREATE TABLE playlist_tracks (
                    id         INTEGER PRIMARY KEY AUTOINCREMENT,
                    pl_id      TEXT NOT NULL
                               REFERENCES playlists(id) ON DELETE CASCADE,
                    url        TEXT NOT NULL,
                    title      TEXT,
                    artist     TEXT,
                    album      TEXT,
                    duration   TEXT,
                    art        TEXT,
                    added_at   TEXT DEFAULT (datetime('now')),
                    position   INTEGER,
                    UNIQUE(pl_id, url)
                );
CREATE TABLE device_roles (
                    udn         TEXT PRIMARY KEY,
                    name        TEXT,
                    location    TEXT,
                    host        TEXT,
                    is_server   INTEGER NOT NULL DEFAULT 0,
                    is_renderer INTEGER NOT NULL DEFAULT 0,
                    first_seen  TEXT DEFAULT (datetime('now')),
                    last_seen   TEXT DEFAULT (datetime('now'))
                );
CREATE TABLE artist_meta (
                    artist_key TEXT PRIMARY KEY,
                    artist     TEXT NOT NULL,
                    mbid       TEXT,
                    source     TEXT NOT NULL,
                    fetched_at INTEGER NOT NULL
                , mb_type TEXT, gender TEXT, born TEXT, died TEXT, birth_place TEXT, country TEXT, genres TEXT, disambiguation TEXT, bio TEXT, bio_url TEXT, image_url TEXT, notable TEXT, top_tracks TEXT, meta_fetched_at INTEGER);
CREATE TABLE artist_members (
                    artist_key  TEXT NOT NULL,
                    member_name TEXT NOT NULL,
                    member_mbid TEXT,
                    instruments TEXT NOT NULL DEFAULT '',
                    begin_date  TEXT NOT NULL DEFAULT '',
                    end_date    TEXT NOT NULL DEFAULT '',
                    updated_at  INTEGER NOT NULL,
                    PRIMARY KEY (artist_key, member_name, begin_date)
                );
CREATE TABLE track_credits (
                    url        TEXT PRIMARY KEY,
                    composer   TEXT,
                    lyricist   TEXT,
                    work_mbid  TEXT,
                    source     TEXT NOT NULL,
                    fetched_at INTEGER NOT NULL
                );
CREATE TABLE videos (
                    id            TEXT PRIMARY KEY,
                    udn           TEXT NOT NULL,
                    url           TEXT NOT NULL,
                    title         TEXT NOT NULL,
                    file_path     TEXT NOT NULL,
                    folder        TEXT DEFAULT '',
                    duration      REAL,
                    width         INTEGER,
                    height        INTEGER,
                    vcodec        TEXT,
                    acodec        TEXT,
                    container     TEXT,
                    mime          TEXT,
                    size          INTEGER,
                    mtime         REAL,
                    created       TEXT,
                    location      TEXT,
                    location_name TEXT,
                    country       TEXT,
                    poster        TEXT,
                    added_at      INTEGER NOT NULL
                );
CREATE TABLE geocode_cache (
                    lat_key    REAL NOT NULL,
                    lon_key    REAL NOT NULL,
                    place      TEXT,
                    country    TEXT,
                    fetched_at INTEGER NOT NULL,
                    PRIMARY KEY (lat_key, lon_key)
                );
CREATE TABLE video_location_overrides (
                    video_id      TEXT PRIMARY KEY,
                    location_name TEXT,
                    country       TEXT,
                    source        TEXT NOT NULL,
                    updated_at    INTEGER NOT NULL
                );
CREATE TABLE video_people (
                    video_id   TEXT NOT NULL,
                    person     TEXT NOT NULL,
                    person_id  TEXT NOT NULL DEFAULT '',
                    updated_at INTEGER NOT NULL,
                    PRIMARY KEY (video_id, person)
                );
CREATE UNIQUE INDEX idx_tracks_udn_url ON tracks(udn, url);
CREATE TRIGGER tracks_au
                AFTER UPDATE OF title, artist, album ON tracks BEGIN
                    INSERT INTO tracks_fts(tracks_fts, rowid, title, artist, album)
                    VALUES ('delete', old.id, old.title, old.artist, old.album);
                    INSERT INTO tracks_fts(rowid, title, artist, album)
                    VALUES (new.id, new.title, new.artist, new.album);
                END;
CREATE INDEX idx_tracks_udn_album_key ON tracks(udn, album_key, artist, album);
