const $=id=>document.getElementById(id);
// Escapes QUOTES as well as angle brackets. It used to do only & < >, which
// is fine for text nodes but unsafe the moment the result lands inside a
// quoted attribute — and it does (e.g. <option value="${esc(s.udn)}">, where
// the UDN comes straight from a discovered device's XML). Escaping both
// quote characters makes esc() correct in BOTH positions, so the next person
// to interpolate it into an attribute cannot get it wrong.
const esc=s=>String(s||"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;");
const enc=s=>encodeURIComponent(s||"");

// ── CSP: no inline handlers (2026-11-04, dlna_asgi_headers.py) ──────────
// The Content-Security-Policy says `script-src 'self'`, which forbids
// onclick="…" / onerror="…" attributes as surely as an injected <script> —
// that is the point: an escaping slip in some innerHTML can no longer run
// code. So markup DECLARES what it wants and these listeners do it:
//   data-act="name" [data-arg="x"] [data-stop]  → ACTIONS[name](x) on click
//   data-change="name"                          → ACTIONS[name](el.value)
//   <img data-onerr="hide">                     → hidden when it fails
//   <img data-onerr-text="💿">                  → replaced by that text
// ACTIONS is an allowlist of arrow wrappers, resolved at CALL time — a
// direct reference here to a const declared further down would throw (TDZ)
// and kill every line below it. Add a new action here, never an onclick.
const ACTIONS={
  showTab:a=>showTab(a), mobileTab:a=>mobileTab(a),
  setBrowseMode:a=>setBrowseMode(a), drillBack:()=>drillBack(),
  reindex:()=>reindex(), showPlaylists:()=>showPlaylists(),
  libRefresh:()=>libRefresh(),
  newPlaylist:()=>newPlaylist(), startRadio:()=>startRadio(),
  selectSource:v=>selectSource(v),
  openNowPlaying:()=>{ mobileTab("nowplaying"); $("bnav-nowplaying").classList.add("active"); },
  miniPause:()=>control({action:"pause"}), miniNext:()=>control({action:"next"}),
  retryBrowse:id=>{ _browseRetries=0; browse(id); },
  playPlaylist:id=>playPlaylist(id), deletePlaylist:id=>deletePlaylist(id),
};
function _runAction(name, arg, el, e){
  const fn=Object.prototype.hasOwnProperty.call(ACTIONS,name)?ACTIONS[name]:null;
  if(!fn){ console.warn("no such action:", name); return; }
  fn(arg, el, e);
}
document.addEventListener("click",e=>{
  const el=e.target.closest?.("[data-act]");
  if(!el) return;
  // data-stop: what event.stopPropagation() did inline — the mini-player's
  // buttons must not also open the now-playing panel they sit on.
  if(el.hasAttribute("data-stop")) e.stopImmediatePropagation();
  _runAction(el.dataset.act, el.dataset.arg, el, e);
});
document.addEventListener("change",e=>{
  const el=e.target.closest?.("[data-change]");
  if(el) _runAction(el.dataset.change, el.value, el, e);
});
// `error` does not bubble, so it is caught on the way DOWN (capture).
document.addEventListener("error",e=>{
  const img=e.target;
  if(!(img instanceof HTMLImageElement)) return;
  if(img.dataset.onerr==="hide") img.style.display="none";
  else if(img.dataset.onerrText!==undefined && img.parentElement)
    img.parentElement.textContent=img.dataset.onerrText;
},true);
// Every track/album art URL is routed through the gateway's /art proxy so
// it's always same-origin as the PWA. Without this, an HTTPS-served PWA
// loading raw http://media-server/...cover.jpg may be blocked as mixed
// content on some mobile browsers (iOS Safari PWA standalone is the
// strictest) — the thumbnail and the now-playing art then load
// inconsistently depending on whether the browser's cache has a prior
// successful fetch. Same-origin via /art removes that whole class.
// Named sizes, snapped to the gateway's shared 96/256/512/1024 bucket ladder
// (api_playback._ART_SIZE_BUCKETS). Fixed rather than devicePixelRatio-derived
// on purpose: every device then asks for the SAME few URLs, so a bucket is
// scaled once, cached on disk once, and shared — a dpr-derived size would
// fragment the cache per device for no visible gain.
//   THUMB  256 — 36px list rows, 44px mini-player, station logos (crisp at 3x)
//   COVER  512 — album grid cards (130–180px, crisp at 3x)
//   FULL  1024 — now-playing panel AND the MediaSession lock-screen artwork
// FULL is deliberately not 0/original: iOS never displays lock-screen art
// above ~600px, so 1024 is generous, and it keeps the now-playing panel and
// the lock screen on ONE url — one fetch, one cache entry, per track.
const ART_THUMB=256, ART_COVER=512, ART_FULL=1024;
const artUrl=(raw,size=0)=>raw
  ? `/art?url=${encodeURIComponent(raw)}${size?`&size=${size}`:""}` : "";
const fmtSec=s=>{if(s==null||isNaN(s))return"0:00";s=Math.max(0,Math.floor(s));const h=Math.floor(s/3600),m=Math.floor((s%3600)/60),sc=s%60,p=n=>String(n).padStart(2,"0");return h?`${h}:${p(m)}:${p(sc)}`:`${m}:${p(sc)}`;};
const fmtDur=d=>{if(!d)return"";const p=d.split(":").map(Number);return p.length===3?fmtSec(p[0]*3600+p[1]*60+p[2]):d;};
async function api(url,opts){try{return await fetch(url,opts);}catch{return null;}}
function toast(msg,ms=2400){const t=$("toast");t.textContent=msg;t.classList.add("show");setTimeout(()=>t.classList.remove("show"),ms);}

// ── Loading spinner, with a watchdog ──────────────────────────────
// `.spinner` is an infinite CSS rotation. Every loader here follows the
// pattern "show spinner → fetch → `if(!r) return;`", so ANY failed fetch
// (dropped tailnet, gateway restart) used to leave that rotation running
// at display refresh rate for as long as the app stayed open — a silent
// GPU wake every frame, and no feedback for the user either. The watchdog
// swaps the spinner for a static message if the fetch never replaces it.
// The replacement keeps the `spinner-wrap` class so the existing
// "clear the spinner before appending" checks still find and remove it.
let _SPINNER_TIMEOUT_MS = 15000;   // `let` so the frontend tests can shrink it
const _spinnerTimers = new WeakMap();
function showSpinner(el){
  if(!el) return;
  clearTimeout(_spinnerTimers.get(el));
  // Every view load starts here, so this is the one place that reliably
  // resets the album cover-grid layout. Renderers that want the grid set
  // it back on (renderAlbumRows); everything else is a list by default.
  el.classList.remove("grid");
  el.innerHTML = '<div class="spinner-wrap"><div class="spinner"></div></div>';
  _spinnerTimers.set(el, setTimeout(()=>{
    if(!el.querySelector(".spinner")) return;    // content arrived — done
    el.innerHTML = '<div class="spinner-wrap" style="color:var(--ink-dim);'
                 + 'font-size:12px;text-align:center">⚠ Couldn\'t load — try again</div>';
  }, _SPINNER_TIMEOUT_MS));
}

// Fisher-Yates shuffle — cryptographically seeded, truly uniform distribution.
// .sort(()=>Math.random()-0.5) is biased and produces near-identical sequences.
function shuffle(arr){
  const a=[...arr];
  // Use crypto.getRandomValues for better entropy when available
  const rnd = (typeof crypto!=="undefined" && crypto.getRandomValues)
    ? (n)=>{ const buf=new Uint32Array(1); crypto.getRandomValues(buf); return buf[0]/0x100000000*n|0; }
    : (n)=>Math.random()*n|0;
  for(let i=a.length-1;i>0;i--){
    const j=rnd(i+1);
    [a[i],a[j]]=[a[j],a[i]];
  }
  return a;
}

let servers={},curServer=null,navStack=[{id:"0",title:"Root"}],curItemId=null,ps={state:"stopped"};
let seeking=false,seekTarget=0;
let curTab="browse";
let playlists=[],curPlId=null;
// Album favourites: cached list (null = stale, refetch on next view).

// Internet radio ("📡 Stations"): favourites cache (null = stale), the
// cap, and the station currently playing — when non-null the
// now-playing panel is in its radio variant.
let radioFavCache=null, radioFavLimit=25, currentRadioStation=null;
let _radioSearchTimer=null, _radioActiveTag="", _icyPollTimer=null;

// ── Browser audio queue ───────────────────────────────────────────
const browserAudio=document.getElementById("browser-audio");
let browserQueue=[],browserIdx=0;
let npTrack = null;   // track object currently shown in now-playing panel

function setNpTrack(t){
  npTrack = t || null;
  const panel = $("np-actions");
  if(npTrack && npTrack.url){
    panel.style.display = "flex";
    _renderNpMeta(npTrack.url);
  } else {
    panel.style.display = "none";
    $("np-year").textContent = "";
    $("np-credits").textContent = "";
  }
}

// Songwriting credits line. Rendered from the SAME /api/track_meta
// response as the year above — the panel already makes that request
// per track, so the credits cost no extra round-trip.
//
// Phrasing rules, both driven by real data:
//   * composer == lyricist is COMMON (MusicBrainz returns Freddie
//     Mercury as both for Bohemian Rhapsody). Printing the name twice
//     reads as a bug, so that collapses to one "Written by".
//   * a composer alone IS the songwriter, so it reads "Written by"
//     too; only a genuine split names the two roles separately.
// textContent, never innerHTML: this is file-tag text.
function _creditsLine(composer, lyricist){
  const c = (composer || "").trim(), l = (lyricist || "").trim();
  if(c && l && c !== l) return `Music ${c} · Words ${l}`;
  if(c) return `Written by ${c}`;
  if(l) return `Words ${l}`;
  return "";
}

// Fetch and render the year line under album in the now-playing panel.
// Display rule: when both years are present, use MIN(file, mb) — the
// earlier one is most likely the "original recording" year, since
// AcoustID sometimes fingerprints to a later anniversary-edition
// recording on MusicBrainz (its first-release-date is then the
// reissue date, not the original). If the file year is meaningfully
// later than the earlier year, annotate as "1987 (remastered)" —
// typical sign of a remaster reissue you own. Same MIN logic as the
// decade browse (LibraryDB._EFFECTIVE_YEAR).
let _npYearReqUrl = null;
async function _renderNpMeta(url){
  if(!url){ $("np-year").textContent = ""; $("np-credits").textContent = ""; return; }
  // Guard against races where successive setNpTrack() calls fire in
  // close order — only the most-recent URL gets to write the field.
  _npYearReqUrl = url;
  $("np-year").textContent = "";  // clear instantly
  $("np-credits").textContent = "";
  try{
    const r = await fetch(`/api/track_meta?url=${enc(url)}`);
    if(!r.ok) return;
    const m = await r.json();
    if(_npYearReqUrl !== url) return;   // a newer fetch superseded us
    const origYear = m.year_original;
    const fileYear = m.year;
    let display = "";
    if(origYear && fileYear){
      const earlier = Math.min(origYear, fileYear);
      display = String(earlier);
      if(fileYear - earlier >= 3){
        display += " (remastered)";
      }
    } else if(origYear){
      display = String(origYear);
    } else if(fileYear){
      display = String(fileYear);
    }
    $("np-year").textContent = display;
    $("np-credits").textContent = _creditsLine(m.composer, m.lyricist);
    // Stash the year for the ℹ️ panel's line-up lookup. PLAYER_play
    // doesn't carry a year onto npTrack, and this response already has
    // one — so the panel costs no extra request.
    // year_original (the MusicBrainz first-release year) is preferred
    // over the file's edition year on purpose: a 2011 remaster of a
    // 1975 album must resolve the 1975 line-up, not today's.
    if(npTrack && npTrack.url === url) npTrack.year = m.year_original || m.year;
  }catch(e){ /* best effort — silently fail */ }
}
// Persist shuffle preference across reloads
let shuffleEnabled=(()=>{const v=localStorage.getItem("dlna_shuffle");return v===null?true:v==="1";})();

browserAudio.addEventListener("ended",()=>{
  _abSavePosition("ended");   // audiobook: persist end-of-chapter (no-op for music)
  _stallWatchdogStop();
  if(browserIdx<browserQueue.length-1){browserIdx++;_browserPlayIdx(browserIdx);}
  else{activeDevice="browser";} // playlist done
});

// ── Stall watchdog — the "it just stopped mid-playlist" fix ────────
//
// The queue only ever advanced on `ended` or `error`. An <audio> element has
// a third resting state that fires NEITHER: buffer starved, no more bytes
// coming, not an error from its point of view. It reached that state in the
// wild on 2026-08-25 — the last byte of a track was delivered at 10:22:32,
// then no further request, no error report, and the queue sat dead for six
// minutes until the track was restarted by hand. The gateway log for that
// track shows what starved it: eleven concurrent Range requests for one file
// against a relay that had already dumped the whole remainder into memory
// (see _MAX_SLICE in dlna_asgi_media.py). That relay bug is fixed, but the
// player must not depend on the network being well-behaved: any stall that
// nothing reports still has to un-wedge the queue.
//
// So: while we believe we are playing, watch currentTime. If it has not moved
// for _STALL_GRACE_MS, nudge the element back to life once (re-seek to where
// it stopped — this re-issues the Range request), and if that does not take
// either, treat the track as unplayable and advance. Progress resets both
// counters, so a slow network that eventually delivers is never penalised.
const _STALL_POLL_MS  = 2000;
const _STALL_GRACE_MS = 12000;   // > any normal rebuffer over the tailnet
let _stallTimer=null, _stallPos=-1, _stallSince=0, _stallNudged=false;

function _stallWatchdogStop(){
  if(_stallTimer){clearInterval(_stallTimer);_stallTimer=null;}
  _stallPos=-1;_stallSince=0;_stallNudged=false;
}

function _stallWatchdogStart(){
  _stallWatchdogStop();
  _stallTimer=setInterval(_stallCheck,_STALL_POLL_MS);
}

function _stallCheck(){
  // Only meaningful while browser output is the active device and the element
  // believes it is playing. A user pause is not a stall.
  if(activeDevice!=="browser"||browserAudio.paused||browserAudio.ended){
    _stallPos=-1;_stallSince=0;_stallNudged=false;return;
  }
  const pos=browserAudio.currentTime||0;
  if(_stallPos<0||pos>_stallPos+0.05){        // real progress
    _stallPos=pos;_stallSince=Date.now();_stallNudged=false;return;
  }
  if(!_stallSince){_stallSince=Date.now();return;}
  if(Date.now()-_stallSince<_STALL_GRACE_MS) return;

  const t=browserQueue[browserIdx];
  if(!_stallNudged){
    // One recovery attempt: re-seek to where it died. On a media element
    // whose fetch was dropped this re-issues the range request and playback
    // resumes without the user noticing.
    _stallNudged=true;_stallSince=Date.now();
    _reportClientError({kind:"audio_stall",phase:"nudge",
      position:pos,title:t?.title||"",artist:t?.artist||"",
      ready_state:browserAudio.readyState,
      network_state:browserAudio.networkState,
      buffered_end:(browserAudio.buffered.length
        ?browserAudio.buffered.end(browserAudio.buffered.length-1):0),
      ua:navigator.userAgent.slice(0,120)});
    try{ browserAudio.currentTime=Math.max(0,pos-0.5); }catch(e){}
    _playBrowserAudio("stall_nudge");
    return;
  }
  // The nudge did not take. Do not leave the queue wedged.
  _reportClientError({kind:"audio_stall",phase:"give_up",
    position:pos,title:t?.title||"",artist:t?.artist||"",
    queue_len:browserQueue.length,
    ready_state:browserAudio.readyState,
    network_state:browserAudio.networkState,
    ua:navigator.userAgent.slice(0,120)});
  _stallWatchdogStop();
  if(browserIdx<browserQueue.length-1){
    toast(`⚠ "${t?.title||'Track'}" stalled — skipping`);
    browserIdx++;_browserPlayIdx(browserIdx);
  }else{
    toast(`⚠ "${t?.title||'Track'}" stalled`);
    $("btn-pp").textContent="▶ Play";$("mini-pp").textContent="▶";
  }
}

browserAudio.addEventListener("playing",()=>_stallWatchdogStart());
browserAudio.addEventListener("pause",  ()=>_stallWatchdogStop());
browserAudio.addEventListener("emptied",()=>_stallWatchdogStop());

// ── Audiobook resume positions (P2) ───────────────────────────────
// Active only when the current browser queue came from the audiobooks
// source (curServer.kind === "audiobooks" at queue time — set via
// playTracklist's opts.book, never inferred from the playing track, so
// a music playlist can't trigger position writes). One row per book
// (album_key) on the server; saves are fire-and-forget.
let browserQueueIsBook=false;
const _AB_SAVE_MS=20000;
let _abLastSave=0;
const _AB_FINISH_TAIL_SEC=60;   // last chapter, final minute → finished

// A file's resume slot. The server decides it (`book_key`, see
// dlna_book_key.py): the book's folder, or ONE book of a folder that holds
// several (the Poirot folder is 27 books). A root-level single-file book
// has album_key='' and keys by its URL so those don't share one row.
function _abBookKey(t){ return t.book_key||t.album_key||t.url; }

function _abSavePosition(ev){
  if(!browserQueueIsBook) return;
  const t=browserQueue[browserIdx];
  if(!t||!t.url) return;
  const key=_abBookKey(t);
  const dur=browserAudio.duration;
  const pos=browserAudio.currentTime||0;
  if(!dur||isNaN(dur)) return;
  // The last file of THIS book — in a folder of several books the queue
  // runs on into the next one, which is a different bookmark.
  const isLast=!browserQueue.slice(browserIdx+1).some(x=>_abBookKey(x)===key);
  const finished=isLast&&(dur-pos)<=_AB_FINISH_TAIL_SEC;
  const body=JSON.stringify({album_key:key,url:t.url,
    position_sec:pos,duration_sec:dur,finished});
  _abLastSave=Date.now();
  if(ev==="hide"&&navigator.sendBeacon){
    // Tab hidden / phone locked mid-listen — beacon survives the freeze.
    navigator.sendBeacon("/api/position",new Blob([body],{type:"application/json"}));
    return;
  }
  fetch("/api/position",{method:"POST",
    headers:{"Content-Type":"application/json"},body}).catch(()=>{});
}
browserAudio.addEventListener("timeupdate",()=>{
  if(!browserQueueIsBook) return;
  if(Date.now()-_abLastSave<_AB_SAVE_MS) return;
  _abSavePosition("tick");
});
browserAudio.addEventListener("pause",()=>{
  if(browserQueueIsBook&&browserAudio.currentTime>0) _abSavePosition("pause");
});
document.addEventListener("visibilitychange",()=>{
  if(document.visibilityState==="hidden"&&browserQueueIsBook&&!browserAudio.paused){
    _abSavePosition("hide");
  }
});

// ── Audiobook metadata overlay (OpenLibrary) ──────────────────────
// album_key → {author, title, series, series_seq} from /api/book_meta_all,
// fetched once per switch onto the audiobooks source. Display-layer only.
let abMeta=null, _abMetaLoading=null;
function _loadAbMeta(){
  if(curServer?.kind!=="audiobooks"){abMeta=null;return Promise.resolve();}
  if(abMeta) return Promise.resolve();
  if(_abMetaLoading) return _abMetaLoading;
  _abMetaLoading=(async()=>{
    try{
      const r=await api("/api/book_meta_all");
      if(r){abMeta=(await r.json()).books||{};}
    }catch(e){/* rows just render un-annotated */}
    finally{_abMetaLoading=null;}
  })();
  return _abMetaLoading;
}
function _abSeriesOf(albumKey){
  const m=abMeta&&albumKey?abMeta[albumKey]:null;
  if(!m||!m.series) return null;
  const n=m.series_seq;
  return `${m.series}${n!=null?` #${n%1===0?n:n.toFixed(1)}`:""}`;
}

// Playback speed (audiobooks, browser output only — narration pace, not
// a music feature; the Naim has no UPnP rate control). Persisted.
let _abRate=(()=>{const v=parseFloat(localStorage.getItem("dlna_ab_rate"));
  return (v>=0.5&&v<=3)?v:1;})();
function _abApplyRate(){
  const on=browserQueueIsBook;
  browserAudio.defaultPlaybackRate=on?_abRate:1;
  browserAudio.playbackRate=on?_abRate:1;
  const sel=$("ab-rate");
  if(sel){sel.style.display=on?"":"none";sel.value=String(_abRate);}
  // The time slider is drag/tap-seekable ONLY for audiobook queues.
  const st=$("seek-track");
  if(st) st.classList.toggle("seekable", on);
  // Chapter picker + sleep timer are book-mode-only controls.
  if(!on){
    const ch=$("ab-chapters");if(ch)ch.style.display="none";
    if(typeof _abSleepArm==="function")_abSleepArm(0);
  }
  const sl=$("ab-sleep");if(sl){sl.style.display=on?"":"none";if(!on)sl.value="0";}
}
(()=>{const sel=$("ab-rate");
  if(sel)sel.addEventListener("change",()=>{
    _abRate=parseFloat(sel.value)||1;
    localStorage.setItem("dlna_ab_rate",String(_abRate));
    if(browserQueueIsBook){browserAudio.playbackRate=_abRate;}
  });})();

// ── Chapter picker (single-file m4b, book mode, browser output) ───
// Populated per chapter-file from /api/chapters; empty result hides it.
async function _abLoadChapters(track){
  const sel=$("ab-chapters");
  if(!sel) return;
  sel.style.display="none";sel.innerHTML="";
  if(!browserQueueIsBook||!track?.url) return;
  try{
    const r=await api(`/api/chapters?url=${enc(track.url)}`);
    if(!r) return;
    const chapters=(await r.json()).chapters||[];
    if(!chapters.length) return;
    sel.innerHTML=`<option value="">📑 ${chapters.length} chapters</option>`
      + chapters.map(c=>`<option value="${c.start}">${esc(c.title)} · ${fmtSec(c.start)}</option>`).join("");
    sel.style.display="";
  }catch(e){/* no picker */}
}
(()=>{const sel=$("ab-chapters");
  if(sel)sel.addEventListener("change",()=>{
    const v=parseFloat(sel.value);
    if(!isNaN(v)&&browserQueueIsBook){try{browserAudio.currentTime=v;}catch(e){}}
  });})();

// ── Sleep timer (book mode) — pause + save after N minutes ────────
let _abSleepTimer=null;
function _abSleepArm(minutes){
  if(_abSleepTimer){clearTimeout(_abSleepTimer);_abSleepTimer=null;}
  if(!(minutes>0)) return;
  _abSleepTimer=setTimeout(()=>{
    _abSleepTimer=null;
    if(!browserAudio.paused){
      _pauseBrowserAudio();   // pause listener saves the position
      $("btn-pp").textContent="▶ Play";$("mini-pp").textContent="▶";
      toast("😴 Sleep timer — paused");
    }
    const sel=$("ab-sleep");if(sel)sel.value="0";
  }, minutes*60*1000);
}
(()=>{const sel=$("ab-sleep");
  if(sel)sel.addEventListener("change",()=>{
    const m=parseFloat(sel.value)||0;
    _abSleepArm(m);
    if(m>0) toast(`😴 Pausing in ${m} min`);
  });})();
// ── <audio> error handling ───────────────────────────────────────
// MediaError.code mapping:
//   1 MEDIA_ERR_ABORTED        — user/script aborted (not our concern, ignore)
//   2 MEDIA_ERR_NETWORK        — transient network failure — retry ONCE before skipping
//   3 MEDIA_ERR_DECODE         — decode failure mid-stream — retry ONCE (bad chunk can heal)
//   4 MEDIA_ERR_SRC_NOT_SUPPORTED — genuinely unsupported format — skip immediately
//
// Prior to this refactor every "error" event treated the track as unsupported
// and skipped, causing false-positive skips whenever the network hiccupped or
// an upstream Range returned garbage. Discriminating by code fixes that.
//
// Tracks a per-URL retry counter so a persistently-broken track can't loop.
const _audioRetryCount = new Map();   // src URL → retry count
const _MEDIA_ERR = {1:"aborted", 2:"network", 3:"decode", 4:"unsupported"};

async function _reportClientError(payload){
  try{
    await fetch("/api/client_log",{method:"POST",
      headers:{"Content-Type":"application/json"},
      body:JSON.stringify(payload)});
  }catch(e){ /* best effort — don't recurse */ }
}

// ── Hold playback while its library's drive is missing ───────────
// After a reboot the gateway can be up before the music volume is
// unlocked. Every track then fails (the file server refuses a path
// outside the roots it has), and the skip-on-error rule below chewed
// through ten queued tracks in fifteen seconds (2026-11-18 13:15). A
// missing drive is not a bad track: hold on the track that failed, and
// carry on from it when the `libraries` SSE event says the drive is back.
let _libWaiting=new Set();   // labels of waiting libraries (last good answer)
let _libHold=null;           // {label, idx, at} while playback is held
let _libRows=[];             // the waiting entries from the last good /api/libraries
const LIB_RESUME_WINDOW_MS=15*60*1000;  // longer → load it, don't blast it

// Which library a queued track plays from. Only LocalFs files can be
// missing; a book queue is Audiobooks, anything else is Music (videos
// never go through this queue).
function _libraryOf(t){
  if(!t||!/\/localfs\/stream\//.test(t.url||"")) return "";
  return browserQueueIsBook?"Audiobooks":"Music";
}

function _libHoldPlayback(label, idx, t){
  _libHold={label, idx, at:Date.now()};
  _pauseBrowserAudio();
  $("btn-pp").textContent="▶ Play"; $("mini-pp").textContent="▶";
  toast(`⏸ ${label} library unavailable — paused on "${t?.title||'track'}". `+
        "Playback continues when the drive is back.");
  _reportClientError({kind:"library_hold", label, title:t?.title||"",
                      artist:t?.artist||"", queue_len:browserQueue.length});
  _renderLibraryBar();
}

// Called after every successful /api/libraries read.
function _libMaybeResume(){
  const h=_libHold;
  if(!h||_libWaiting.has(h.label)) return;
  _libHold=null;
  const t=browserQueue[h.idx];
  if(activeDevice!=="browser"||!t) return;   // the queue moved on meanwhile
  browserIdx=h.idx;
  if(Date.now()-h.at<=LIB_RESUME_WINDOW_MS){
    toast(`▶ ${h.label} library is back — resuming`);
    _browserPlayIdx(h.idx);
  }else{
    browserAudio.src=`/stream?url=${enc(t.url)}`;
    toast(`${h.label} library is back — press ▶ to continue`);
  }
}

// Leaves the current track alone (the stall watchdog and the advance are
// the caller's business) and moves on, or stops at the end of the queue.
function _skipUnplayable(t, why){
  if(browserQueue.length > 1){
    toast(`⚠ Skipping "${t?.title||'track'}" — ${why}`);
    setTimeout(()=>{
      if(browserIdx < browserQueue.length - 1){
        browserIdx++; _browserPlayIdx(browserIdx);
      } else {
        $("btn-pp").textContent="▶ Play"; $("mini-pp").textContent="▶";
      }
    }, 1500);
  } else {
    toast(`⚠ Can't play "${t?.title||'track'}" — ${why}`);
    $("btn-pp").textContent="▶ Play"; $("mini-pp").textContent="▶";
  }
}

browserAudio.addEventListener("error", e=>{
  if(activeDevice!=="browser") return;
  // No source set = we unloaded it on purpose (Stop). Nothing failed, and
  // reporting it put "Can't play … unsupported format" on the screen for
  // pressing Stop, with a blank-titled audio_error in the log (2026-11-08).
  if(!browserAudio.getAttribute("src")) return;
  _stallWatchdogStop();   // the error path owns the advance from here
  const err = browserAudio.error;
  const code = err ? err.code : 0;
  const codeName = _MEDIA_ERR[code] || `unknown(${code})`;
  const t = browserQueue[browserIdx];
  // Without the `#t=` a resume adds (_reloadAt): keyed WITH it, every retry
  // would carry a new position, count as a new source, and never run out.
  const src = (browserAudio.currentSrc || "").split("#")[0];
  const retries = _audioRetryCount.get(src) || 0;

  // Always surface the event to the gateway so we can see what's really happening.
  _reportClientError({
    kind:   "audio_error",
    code,           codeName,
    message:       err?.message || "",
    title:         t?.title  || "",
    artist:        t?.artist || "",
    src:           src.slice(0, 200),
    retries,
    queue_len:     browserQueue.length,
    ready_state:   browserAudio.readyState,
    network_state: browserAudio.networkState,
    user_agent:    navigator.userAgent.slice(0, 120),
  });

  // Code 1 (aborted): we told it to stop, or a new src was set. Ignore.
  if(code === 1) return;

  // Codes 2 (network) / 3 (decode): transient. Retry the same track once
  // before giving up.
  if((code === 2 || code === 3) && retries < 1 && src){
    _audioRetryCount.set(src, retries + 1);
    toast(`⟳ Retrying "${t?.title||'track'}" (${codeName})`);
    const pos = browserAudio.currentTime || 0;
    setTimeout(()=>{
      // Re-arm the same src (forces a fresh request) AT the position it
      // failed at: `src = src` alone restarted the track from 0:00, which is
      // what a network drop during a long phone call turned into.
      _reloadAt(pos);
      _playBrowserAudio("retry_"+codeName);
    }, 800);
    return;
  }

  // Reached here: code 4, or we've already retried once. Treat as unplayable.
  const why = code === 4 ? "unsupported format" : `${codeName} error`;
  const lib = _libraryOf(t);
  if(!lib){ _skipUnplayable(t, why); return; }
  // Ask the gateway NOW rather than trusting the bar: a PWA left open
  // across a reboot may not have heard the `libraries` event yet.
  const idx = browserIdx;
  refreshLibraries().then(()=>{
    if(browserIdx !== idx || browserQueue[idx] !== t) return;  // user moved on
    if(_libWaiting.has(lib)) _libHoldPlayback(lib, idx, t);
    else _skipUnplayable(t, why);
  });
});

// Clear the retry counter on a successful play-start
browserAudio.addEventListener("playing", ()=>{
  _audioRetryCount.clear();
});

// Single helper for every call to browserAudio.play() — surfaces the
// NotAllowedError that browsers throw when autoplay is blocked
// (first-play without a user gesture; backgrounded tab resume on iOS)
// instead of swallowing it silently. The old `.catch(()=>{})` form is
// what made "tapped play but nothing happened" invisible.
function _playBrowserAudio(reason){
  return browserAudio.play().catch(err=>{
    const name = err?.name || "Error";
    if(name === "NotAllowedError" || name === "AbortError"){
      // Update UI so the user can re-trigger manually.
      $("btn-pp").textContent="▶ Play"; $("mini-pp").textContent="▶";
      toast("⚠ Browser blocked playback — tap ▶ Play to start");
    } else {
      // Something unexpected. Don't swallow — log it.
      toast(`⚠ Playback error: ${name}`);
    }
    _reportClientError({
      kind:    "play_rejected",
      reason:  reason || "",
      err:     name,
      message: err?.message || "",
      ua:      navigator.userAgent.slice(0, 120),
    });
  });
}

// ── Resume after an interruption (phone call, Siri, another app) ──
//
// iOS pauses <audio> for a call and never resumes a web page on its own, so
// the ceiling is ONE tap: lock screen, CarPlay, AirPods, or ▶ in the app.
// That tap used to call play() on the element as iOS left it, and on iOS 26
// a home-screen web app answers that with a play() that RESOLVES — no error,
// nothing in gateway.log — and no sound (WebKit bug 295518, open since
// 2025-07). The workaround reported there, and what this does: assign the
// source again right before play(), at the position it stopped.
//
// Reload only when it can matter: the pause was not ours (an interruption),
// or it lasted longer than _RESUME_RELOAD_MS (the relay's connection may be
// gone too). A quick pause/resume by hand stays a plain play(), no rebuffer.
//
// Deliberately NOT done: resuming by itself when the app is reopened. A page
// cannot tell a call from AirPods being taken out — iOS pauses for both —
// so that would start the music on the phone's speaker.
const _RESUME_RELOAD_MS = 20000;
const _RESUME_CHECK_MS  = 4000;
let _pauseIsOurs=false;   // set by _pauseBrowserAudio, read by the pause event
let _pausedAt=0, _pausedPos=0, _pausedBySystem=false;

// Every pause our own code makes goes through here, so the pause event can
// tell it apart from one iOS made. pause() on a paused element fires no
// event, and a flag left set would then mislabel the NEXT interruption.
function _pauseBrowserAudio(){
  if(!browserAudio.paused) _pauseIsOurs=true;
  browserAudio.pause();
}

browserAudio.addEventListener("pause",()=>{
  if(browserAudio.ended){_pauseIsOurs=false;return;}
  _pausedAt=Date.now();
  _pausedPos=browserAudio.currentTime||0;
  _pausedBySystem=!_pauseIsOurs && !!browserAudio.getAttribute("src");
  _pauseIsOurs=false;
});
browserAudio.addEventListener("play",()=>{_pausedBySystem=false;_pausedAt=0;});

// Where the track last was while it PLAYED. iOS can reset the element while
// the page is frozen for a call — no pause event ever arrives, and the next
// play() starts the song from 0:00 (seen 2026-11-19). Recorded only while
// playing, so a reset to 0 under a frozen page cannot overwrite it.
let _lastPos=0, _lastPosSrc="";
browserAudio.addEventListener("timeupdate",()=>{
  if(browserAudio.paused) return;
  const t=browserAudio.currentTime||0;
  if(t<=0.5) return;
  _lastPos=t; _lastPosSrc=(browserAudio.getAttribute("src")||"").split("#")[0];
});

function _isStandalone(){
  try{
    return !!(navigator.standalone ||
              matchMedia("(display-mode: standalone)").matches);
  }catch(e){ return false; }
}

// Re-assign the current source at `pos` seconds. Live radio has no position:
// it rejoins the stream. Returns false when there is nothing to reload.
function _reloadAt(pos){
  const base=(browserAudio.getAttribute("src")||"").split("#")[0];
  if(!base) return false;
  const live=/\/radio_stream\?/.test(base);
  const p=live?0:Math.max(0,pos||0);
  // `#t=` starts the fetch at the position, so the first second of the
  // track is never heard; the seek on loadedmetadata covers an engine that
  // ignores the fragment.
  browserAudio.src = p>0.5 ? `${base}#t=${p.toFixed(1)}` : base;
  if(browserQueueIsBook){browserAudio.playbackRate=_abRate;}
  if(p>0.5){
    browserAudio.addEventListener("loadedmetadata",()=>{
      try{
        if(Math.abs((browserAudio.currentTime||0)-p)>1) browserAudio.currentTime=p;
      }catch(e){}
    },{once:true});
  }
  return true;
}

function _resumeBrowserAudio(reason){
  if(!browserAudio.getAttribute("src")) return _playBrowserAudio(reason);
  const pausedMs=_pausedAt?Date.now()-_pausedAt:0;
  // No pause event since the last play, yet we are asked to resume: iOS
  // stopped or reset the element while the page was frozen, so the event
  // never reached us. That is an interruption too (logged as by_system=true
  // with paused_ms=0).
  const unseen=!_pausedAt;
  const bySystem=_pausedBySystem||unseen;
  const reload=bySystem||pausedMs>_RESUME_RELOAD_MS;
  const base=(browserAudio.getAttribute("src")||"").split("#")[0];
  const cur=browserAudio.currentTime||0;
  // An element iOS reset reads ~0: fall back to where it last played.
  const pos=cur>0.5?cur:(_pausedAt&&_pausedPos>0.5?_pausedPos:(_lastPosSrc===base?_lastPos:0));
  const readyState=browserAudio.readyState, networkState=browserAudio.networkState;
  if(reload) _reloadAt(pos);
  // play() before anything else: it must run inside the tap's activation.
  const p=_playBrowserAudio(reason);
  _reportClientError({kind:"resume", reason, reload, by_system:bySystem,
    paused_ms:pausedMs, position:Math.round(pos),
    ready_state:readyState, network_state:networkState,
    visibility:document.visibilityState, standalone:_isStandalone(),
    ua:navigator.userAgent.slice(0,160)});
  _resumeCheck(reason, reload);
  return p;
}

// Did the resume actually PLAY? A resolved play() is not proof (295518).
// Count timeupdates that move currentTime for a few seconds and report the
// answer, so the next "it didn't resume" has a line in gateway.log.
function _resumeCheck(reason, reload){
  let last=-1, moves=0;
  const onTick=()=>{
    const t=browserAudio.currentTime||0;
    if(last>=0&&t>last+0.2) moves++;
    last=t;
  };
  browserAudio.addEventListener("timeupdate",onTick);
  setTimeout(()=>{
    browserAudio.removeEventListener("timeupdate",onTick);
    _reportClientError({kind:"resume_check", reason, reload,
      advanced:moves>=2, paused:browserAudio.paused,
      position:Math.round(browserAudio.currentTime||0),
      ready_state:browserAudio.readyState,
      network_state:browserAudio.networkState,
      visibility:document.visibilityState});
  }, _RESUME_CHECK_MS);
}

// ── MediaSession — lock screen / CarPlay controls + metadata ──
function _updateMediaSession(t, idx){
  if(!("mediaSession" in navigator)) return;
  // Artwork: proxy through gateway so iOS can load it (cross-origin art URLs fail on lock screen)
  const artSrc = t.art ? artUrl(t.art, ART_FULL) : null;
  const artwork = artSrc ? [{src: artSrc, sizes: "512x512", type: "image/jpeg"}] : [];
  navigator.mediaSession.metadata = new MediaMetadata({
    title:  t.title  || "Unknown track",
    artist: t.artist || "",
    album:  t.album  || "",
    artwork,
  });
  // Transport handlers — registered every track so iOS keeps them active
  navigator.mediaSession.setActionHandler("play", ()=>{
    _resumeBrowserAudio("mediasession_play");
    $("btn-pp").textContent="⏸ Pause";$("mini-pp").textContent="⏸";
  });
  navigator.mediaSession.setActionHandler("pause", ()=>{
    _pauseBrowserAudio();
    $("btn-pp").textContent="▶ Play";$("mini-pp").textContent="▶";
  });
  navigator.mediaSession.setActionHandler("previoustrack", ()=>{
    if(browserIdx>0){browserIdx--;_browserPlayIdx(browserIdx);}
    else{browserAudio.currentTime=0;}
  });
  navigator.mediaSession.setActionHandler("nexttrack", ()=>{
    if(browserIdx<browserQueue.length-1){_playRepSkip();browserIdx++;_browserPlayIdx(browserIdx);}
  });
  // Position state — enables lock screen / CarPlay scrubber
  const dur = browserAudio.duration;
  if(dur && !isNaN(dur) && dur > 0){
    try{
      navigator.mediaSession.setPositionState({
        duration:     dur,
        playbackRate: browserAudio.playbackRate || 1,
        position:     Math.min(browserAudio.currentTime, dur),
      });
    }catch(e){}
  }
}

// Keep position state in sync as playback progresses
browserAudio.addEventListener("timeupdate",()=>{
  if(!("mediaSession" in navigator)) return;
  const dur=browserAudio.duration;
  if(!dur||isNaN(dur)) return;
  try{
    navigator.mediaSession.setPositionState({
      duration:     dur,
      playbackRate: browserAudio.playbackRate,
      position:     Math.min(browserAudio.currentTime, dur),
    });
  }catch(e){}
});

function _browserPlayIdx(idx){
  const t=browserQueue[idx];if(!t)return;
  _libHold=null;   // any new play attempt supersedes a hold (a failure re-holds)
  _playRepStart(t);
  _shuffleMaybeRefill(idx);
  _stallWatchdogStop();
  _renderLibraryBar();
  browserAudio.src=`/stream?url=${enc(t.url)}`;
  // Loading a new src resets playbackRate to defaultPlaybackRate in some
  // engines — re-assert the audiobook speed per chapter.
  if(browserQueueIsBook){browserAudio.playbackRate=_abRate;}
  if(browserQueueIsBook){_abLoadChapters(t);}
  _playBrowserAudio("queue_advance");
  $("np-title").textContent=t.title||"";
  $("np-artist").textContent=t.artist||"";
  $("np-album").textContent=t.album||"";
  $("np-meta").textContent=`Track ${idx+1} of ${browserQueue.length}`;
  if(t.art){$("art").innerHTML=`<img src="${artUrl(t.art,ART_FULL)}" style="width:100%;height:100%;object-fit:cover;border-radius:12px" data-onerr-text="💿">`;}
  else{$("art").textContent="💿";}
  $("player").className="playing is-audio";
  $("btn-pp").textContent="⏸ Pause";
  $("hdr-status").textContent=t.title||"";
  setNpTrack(t);
  _updateMiniPlayer(t);
  // Update lock screen / CarPlay metadata
  // "playing" fires after iOS activates the audio session — the right moment for MediaSession
  browserAudio.addEventListener("playing",     ()=>_updateMediaSession(t,idx), {once:true});
  browserAudio.addEventListener("loadedmetadata", ()=>_updateMediaSession(t,idx), {once:true});
  _updateMediaSession(t, idx);  // also call immediately as a best-effort
}

// ── Fair shuffle + what was heard (2026-12-08) ────────────────────
// Playlists, genres and decades with 🔀 on play in BATCHES chosen by the
// gateway (dlna_shuffle: longest unplayed first, then fewest plays, ≤3
// favourites, no artist twice in a row). Once 18 of a batch have played
// the next batch is appended. The Naim's queue does the same on the
// gateway, so this half only runs for browser output.
let browserShuffleSrc=null;
let _shuffleRefilling=false;
const SHUFFLE_BATCH=20, SHUFFLE_REFILL_AT=18;

async function _fetchShuffleBatch(source, exclude, afterArtist){
  const r=await api("/api/shuffle_batch",{method:"POST",
    headers:{"Content-Type":"application/json"},
    body:JSON.stringify({source, exclude:exclude||[], after_artist:afterArtist||""})});
  if(!r||!r.ok) return null;
  const d=await r.json().catch(()=>null);
  return d&&d.ok&&Array.isArray(d.tracks)?d.tracks:null;
}

// Start a source in fair-shuffle mode. Returns false (the caller then plays
// the plain list) if the gateway could not build a batch.
async function playShuffled(source, title){
  const batch=await _fetchShuffleBatch(source, [], "");
  if(!batch||!batch.length) return false;
  await playTracklist(batch, title, "", {shuffle: source});
  return true;
}

function _shuffleMaybeRefill(idx){
  const src=browserShuffleSrc;
  if(!src||_shuffleRefilling) return;
  if(idx < browserQueue.length-(SHUFFLE_BATCH-SHUFFLE_REFILL_AT)) return;
  const queued=browserQueue.slice(idx);
  const last=browserQueue[browserQueue.length-1];
  _shuffleRefilling=true;
  _fetchShuffleBatch(src, queued.map(t=>t.url), last?.artist||"").then(batch=>{
    // A new queue may have started while we asked — never append to it.
    if(batch&&batch.length&&browserShuffleSrc===src) browserQueue.push(...batch);
  }).finally(()=>{_shuffleRefilling=false;});
}

// More than 20 s heard is a PLAY; ⏭ before that is a SKIP (not a play, but
// the track goes to the back of the line). Heard time is summed from
// timeupdate steps, so a seek or a stall does not count as listening.
// Reported at the 20 s mark, not at the end: iOS may kill the page first.
const PLAY_MIN_SEC=20;
let _playRep=null;   // {url, heard, lastT, done}
function _playRepStart(t){
  _playRep=(browserQueueIsBook||t.is_stream||!t.url)?null
    :{url:t.url, heard:0, lastT:0, done:false};
}
function _playRepSend(outcome){
  if(!_playRep||_playRep.done) return;
  _playRep.done=true;
  api("/api/played",{method:"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify({url:_playRep.url, outcome})});
}
function _playRepSkip(){ if(_playRep&&_playRep.heard<=PLAY_MIN_SEC) _playRepSend("skip"); }
browserAudio.addEventListener("timeupdate",()=>{
  const p=_playRep;
  if(!p||p.done||activeDevice!=="browser") return;
  const now=browserAudio.currentTime, d=now-p.lastT;
  p.lastT=now;
  if(d>0&&d<2.5) p.heard+=d;
  if(p.heard>PLAY_MIN_SEC) _playRepSend("play");
});

function _updateMiniPlayer(t){
  $("mini-title").textContent=t?.title||"Nothing playing";
  $("mini-artist").textContent=t?.artist||"";
  if(t?.art){$("mini-art").innerHTML=`<img src="${artUrl(t.art,ART_THUMB)}" style="width:100%;height:100%;object-fit:cover;border-radius:6px" data-onerr-text="🎵">`;}
  else{$("mini-art").textContent=t?"💿":"🎵";}
  // Pulse the now-playing nav icon when something is playing
  const icon=$("bnav-np-icon");
  if(icon) icon.textContent=t?"▶":"🎵";
}

// ── Mobile navigation ─────────────────────────────────────────────
const _mobileClasses=["m-browse","m-search","m-pl","m-fav","m-np"];
function mobileTab(tab){
  // Only applies on mobile (bottom nav visible)
  if(!$("bottom-nav").offsetParent&&$("bottom-nav").style.display==="none")return;
  document.body.classList.remove(..._mobileClasses);
  ["browse","search","playlists","favourites","nowplaying"].forEach(t=>
    $("bnav-"+t)?.classList.toggle("active",t===tab));
  // Show/hide back button on Now Playing
  const nb=$("np-back");if(nb)nb.style.display=tab==="nowplaying"?"":"none";
  // The phone header collapses search to a 🔍 button, so arriving at the
  // Search view from the bottom nav has to open the field — otherwise the
  // user lands on a search screen with nothing to type into. Leaving it
  // collapses again (without the recursion of toggleSearch's own tidy-up).
  const wrap=$("search-wrap");
  if(wrap){
    const wantOpen = tab==="search";
    wrap.classList.toggle("expanded", wantOpen);
    $("search-toggle")?.setAttribute("aria-expanded", wantOpen?"true":"false");
  }
  if(tab==="nowplaying"){document.body.classList.add("m-np");}
  else if(tab==="playlists"){document.body.classList.add("m-pl");showTab("playlists");}
  else if(tab==="favourites"){document.body.classList.add("m-fav");showTab("favourites");}
  else if(tab==="search"){document.body.classList.add("m-search");showTab("search");$("search-input").focus();}
  else{document.body.classList.add("m-browse");showTab("browse");}
}


// ── Tabs ──────────────────────────────────────────────────────────
// Tablet zone (768–1023px, e.g. an iPad upright). At that width the app
// runs TWO columns — browse beside the player — because three fixed
// columns left the player about 200px. The playlist pane is therefore not
// permanently on screen there, and reaches the workspace through a
// `t-*` body class instead, exactly like the phone's `m-*` classes.
// Above 1023px the pane is always visible and these do nothing; below 768
// the bottom nav owns navigation.
const _tabletClasses=["t-pl","t-fav"];
const _isTablet = () =>
  window.matchMedia("(min-width:768px) and (max-width:1023px)").matches
  && !window.matchMedia("(max-height:500px)").matches;   // not a landscape phone

function _applyTabletPane(tab){
  document.body.classList.remove(..._tabletClasses);
  if(!_isTablet()) return;
  if(tab==="playlists")      document.body.classList.add("t-pl");
  else if(tab==="favourites")document.body.classList.add("t-fav");
}

function showTab(tab){
  curTab=tab;
  // browse/search are the always-present tab-bar buttons; playlists and
  // favourites exist as tab-bar buttons only in the tablet zone, and as
  // #bnav-* buttons on the phone. Optional-chain so calling
  // showTab("playlists") can't crash on a layout where the button is absent.
  ["browse","search","playlists","favourites"].forEach(t=>{
    $("tab-"+t)?.classList.toggle("active",t===tab);
  });
  _applyTabletPane(tab);
  const isBrowse = tab==="browse";
  $("browse-modes").style.display = (isBrowse && !drillArtist && !drillAlbum) ? "" : "none";
  $("letter-bar").style.display   = (isBrowse && !drillArtist && !drillAlbum) ? "" : "none";
  if(tab==="browse"){
    // Entering Browse always returns to the ROOT (artist list + letter bar).
    // Without resetting the drill state, re-tapping Browse after drilling into
    // an album (e.g. on returning from Now Playing) left drillArtist/drillAlbum
    // set: loadBrowsePage hid the back button while letter-bar/browse-modes
    // stayed hidden too — no nav chrome at all, stuck on the album.
    if(curServer) { buildLetterBar(); exitDrillDown(true); }
  } else if(tab==="playlists"){
    loadPlaylists();
  } else if(tab==="favourites"){
    showFavourites();
  }
}

// ── Servers (source) ─────────────────────────────────────────────
// Multiple music servers can coexist (the in-process LocalFs
// libraries, a UPnP server, plus any future Plex/Jellyfin provider). The header
// carries a SRC dropdown (#source-sel) to switch the active source; the
// disc-dot still shows the active source's online status.
let renderers = {};   // udn → MediaRenderer
// ── Libraries that are configured but whose volume isn't mounted ──
// The gateway waits for such a root and wires it in the moment it
// appears (dlna_localfs_watch), so the only thing missing is telling
// the person which drive to plug in — the 2026-09-11 outage ran for
// seventeen hours behind one WARNING nobody was looking at.
// Rendered from /api/libraries (authoritative on load) and refreshed
// by the `libraries` SSE event (instant when a drive comes or goes).
// ── Library updated (2026-12-08) ─────────────────────────────────
// The gateway counts each scan that changed tracks (`generation` per
// library, on /api/servers and in `library` SSE events). A higher number
// than the one we loaded our lists at means they are stale. Rules, the
// same as rAudio's: a list is never reloaded under the person's finger.
// The cached browse responses are dropped at once, so every list opened
// from now on is fresh — that is the quiet reload for lists off screen;
// the root list ON screen gets the "Library updated · Refresh" bar.
let _libGen={};   // udn → generation our lists were loaded at
function _libraryChanged(udn, gen){
  if(typeof gen!=="number" || gen<=(_libGen[udn]??0)) return;
  _libGen[udn]=gen;
  _dropBrowseCache();
  delete _looseToCheck[udn];   // the 📂 count is asked again on the next bar
  if(!curServer || curServer.udn!==udn) return;
  const atRoot=!browseNavStack.length && !drillArtist && !drillAlbum;
  if(atRoot) _libUpdBar(true);
}
// Guarded: an old cached index.html (no #libupd-bar) must not break browse.
function _libUpdBar(show){
  const b=$("libupd-bar");
  if(b) b.style.display=show?"block":"none";
}
function _dropBrowseCache(){
  // The SW's stale-while-revalidate tier would otherwise answer the next
  // open with the old list first. Pages share CacheStorage with the SW.
  try{
    if(!("caches" in window)) return;
    caches.keys().then(ks=>ks.filter(k=>k.startsWith("dlna-gw-api"))
      .forEach(k=>caches.delete(k))).catch(()=>{});
  }catch(e){ /* no CacheStorage (private mode) — nothing cached either */ }
}
function libRefresh(){
  _libUpdBar(false);
  loadBrowsePage();
}

async function refreshLibraries(){
  const r=await api("/api/libraries");if(!r)return;
  let rows;
  try{ rows=await r.json(); }catch(e){ return; }
  _libRows=(rows||[]).filter(x=>x && x.state==="waiting");
  _libWaiting=new Set(_libRows.map(x=>x.label));
  _renderLibraryBar();
  _libMaybeResume();
}
function _renderLibraryBar(){
  const bar=$("library-bar"), msg=$("library-bar-msg");
  if(!bar||!msg) return;
  if(!_libRows.length){ bar.style.display="none"; return; }
  let html=_libRows.map(x=>esc(x.message||
      (x.label+" library unavailable — mount "+x.root+"."))).join("<br>");
  if(_libHold && _libWaiting.has(_libHold.label))
    html+="<br>⏸ Playback is paused and continues when the drive is back.";
  msg.innerHTML=html;
  bar.style.display="block";
}

async function refreshServers(){
  const r=await api("/api/servers");if(!r)return;
  const data=await r.json();
  servers={};data.forEach(s=>servers[s.udn]=s);
  // The generation is also how a change we slept through is noticed:
  // remember it on first sight, react when it is higher than remembered.
  data.forEach(s=>{
    if(typeof s.generation!=="number") return;
    if(_libGen[s.udn]===undefined) _libGen[s.udn]=s.generation;
    else _libraryChanged(s.udn, s.generation);
  });
  // Adopt the first known server on first sight; otherwise keep the
  // user's chosen source and just refresh its online flag etc.
  if(!curServer && data.length){
    curServer=data[0];
    if(curTab==="browse") showArtists();
  } else if(curServer && servers[curServer.udn]){
    curServer=servers[curServer.udn];   // refresh online flag etc.
  }
  _loadAbMeta();   // no-op unless the active source is audiobooks
  rebuildSourceSel(data);
  updateDiscStatus();
}

// Server status now lives entirely in the SRC dropdown (name + online
// state per option), so the standalone disc-dot/label was removed from
// the header. Kept as a guarded no-op so callers don't need to change
// and a future status indicator can slot back in here.
function updateDiscStatus(){
  const dot=$("disc-dot"),lbl=$("disc-label");
  if(!dot||!lbl) return;
  const s=curServer && servers[curServer.udn];
  if(!s){
    dot.className="disc-dot";
    lbl.textContent="Scanning…";
    return;
  }
  dot.className = s.online ? "disc-dot on" : "disc-dot";
  const status = s.online ? "online" : "offline";
  lbl.textContent=`${s.name} · ${status}${s.tracks?" · "+s.tracks.toLocaleString()+" tracks":""}`;
}

// Populate the SRC dropdown with every known music server.
function rebuildSourceSel(data){
  const sel=$("source-sel");
  if(!sel) return;
  if(!data.length){
    sel.innerHTML=`<option value="">Scanning…</option>`;
    return;
  }
  const html=data.map(s=>{
    const icon=s.udn.startsWith("uuid:localfs-")?"💾":"🗄";
    const dim=s.online?"":" (offline)";
    const cnt=s.tracks?` · ${s.tracks.toLocaleString()} tracks`:"";
    const acnt=s.albums?` · ${s.albums.toLocaleString()} albums`:"";
    return `<option value="${esc(s.udn)}">${icon} ${esc(s.name)}${cnt}${acnt}${dim}</option>`;
  }).join("");
  // The source list is identical on almost every refresh — reassigning
  // innerHTML anyway destroys and rebuilds the <option> nodes, forcing a
  // style/layout pass (and on iOS closing an open native picker) for no
  // change at all. Skip the write when nothing differs.
  if(sel.innerHTML!==html) sel.innerHTML=html;
  if(curServer) sel.value=curServer.udn;
}

// Switch the active library source from the SRC dropdown.
function selectSource(udn){
  const s=servers[udn];
  if(!s || (curServer && curServer.udn===udn)) return;
  curServer=s;
  abMeta=null;      // meta belongs to the previous source
  _loadAbMeta();
  updateDiscStatus();
  if(typeof kickPoll==="function") kickPoll("index");   // bar is per-source
  // Reset browse navigation and reload the new source's library.
  if(typeof exitDrillDown==="function") exitDrillDown(false);
  browseLetter="A"; browseOffset=0;
  if(curTab==="search"){
    const q=$("search-input").value.trim();
    if(q){ doSearch(q); return; }
  }
  showTab("browse");
  showArtists();
}

// ── Renderers (output) ────────────────────────────────────────────
async function refreshRenderers(){
  const r=await api("/api/renderers");if(!r)return;
  const data=await r.json();
  renderers={};data.forEach(rd=>renderers[rd.udn]=rd);
  rebuildOutputSel(data);
}

// ── Browse ────────────────────────────────────────────────────────
let browsing=false;
// ── Artists view (SQLite — default startup view) ──────────────────
// ── SQLite Browse system ─────────────────────────────────────────
let browseMode   = "artists";   // artists | albums | tracks
let browseLetter = "A";
let browseOffset = 0;
const BROWSE_LIMIT = 100;
// "⭐" (first) shows favourited albums; the rest are the A–Z initials.
const LETTERS = ["⭐","#","0","A","B","C","D","E","F","G","H","I","J","K","L","M",
                 "N","O","P","Q","R","S","T","U","V","W","X","Y","Z"];

// drill-down navigation stack
// Each entry: {type, label, fn}  where fn() re-renders that level
// Level 0 is always the letter/mode view (not pushed — it's the base)
// Level 1: artist albums   {type:'artist', artist, label}
// Level 2: album tracks    {type:'album',  artist, album, label}
let browseNavStack = [];
// Legacy aliases — kept so showTab() / showArtists() still work
let drillArtist = null;
let drillAlbum  = null;

function showArtists(){
  if(!curServer) return;
  exitDrillDown(false);
  $("browse-modes").style.display = "";
  $("letter-bar").style.display   = "";
  setBrowseMode("artists", false);
}

function setBrowseMode(mode, resetLetter=true){
  browseMode = mode;
  ["artists","albums","tracks","genres","decades"].forEach(m=>{
    $("bmode-"+m).classList.toggle("active", m===mode);
  });
  // Genres + decades use their own short lists — no letter picker.
  const hasLetters = mode !== "genres" && mode !== "decades";
  $("letter-bar").style.display = hasLetters ? "" : "none";
  if(!hasLetters){ buildLetterBar(); }  // still build for when switching back
  if(resetLetter){ browseLetter="A"; browseOffset=0; }
  buildLetterBar();
  loadBrowsePage();
}

function setLetter(l){
  browseLetter = l;
  browseOffset = 0;
  buildLetterBar();
  loadBrowsePage();
}

function buildLetterBar(){
  const bar = $("letter-bar");
  bar.innerHTML = "";
  // 📖 continue-listening shelf and 🌐 by-language — audiobooks source
  // only, in front of ⭐. 📂 loose files — on a Mac only, in front of ⭐.
  const letters = [
    ...(curServer?.kind==="audiobooks" ? ["📖", "🌐"] : []),
    ...(_looseEnabled() ? ["📂"] : []),
    ...LETTERS];
  letters.forEach(l=>{
    const b = document.createElement("button");
    b.className = "letter-btn" + (l===browseLetter?" active":"");
    b.textContent = l==="📂" ? _looseLabel() : l;
    if(l==="📂") b.title = "Loose files — root-level files whose tags may need fixing";
    b.onclick = ()=>setLetter(l);
    bar.appendChild(b);
  });
}

// ── 📂 Loose files (2026-12-08, Mac only) ─────────────────────────
// Files in the ROOT of a library have no folder, so their album is their
// tags (dlna_loose_album) — a bad tag shows as a bad album. The gateway
// lists them with what looks wrong and the fix the words decide
// (/api/loose_files, dlna_loose_hints); the doubtful ones come first.
// A suggestion only fills the form: a person presses Save. Mac only, by
// the owner's choice — tag clean-up is desk work. iPadOS also reports a
// Mac platform, so touch points tell the two apart.
function _looseEnabled(){
  const p = navigator.platform
         || (navigator.userAgentData && navigator.userAgentData.platform) || "";
  return /mac/i.test(p) && !(navigator.maxTouchPoints > 0);
}
let _looseToCheck = {};   // udn → how many still look wrong (undefined = not asked)
let _looseFiles = [];     // the list on screen, for Save & next
function _looseLabel(){
  const udn = curServer && curServer.udn;
  if(udn && _looseToCheck[udn]===undefined){
    _looseToCheck[udn] = null;          // asked; don't ask again per rebuild
    _loadLooseFiles(udn).then(()=>buildLetterBar());
  }
  const n = udn ? _looseToCheck[udn] : 0;
  return n ? `📂 ${n}` : "📂";
}
async function _loadLooseFiles(udn){
  const r = await api(`/api/loose_files?udn=${enc(udn)}`);
  if(!r) return null;
  const d = await r.json();
  _looseToCheck[udn] = d.to_check || 0;
  return d.files || [];
}
async function showLooseFiles(){
  if(!curServer) return;
  const files = await _loadLooseFiles(curServer.udn);
  if(browseLetter!=="📂") return;          // moved on while it loaded
  buildLetterBar();
  renderLooseFiles(files);
}
function renderLooseFiles(files){
  const list = $("item-list");
  list.classList.remove("grid");
  list.innerHTML = "";
  if(files===null){ list.innerHTML='<div class="msg">Could not load loose files.</div>'; return; }
  _looseFiles = files;
  const intro = document.createElement("div");
  intro.className = "loose-intro";
  intro.textContent = files.length
    ? "Files in the root of the library, with no folder. Their album is their tags — fix the tags and they file themselves. The ones that look wrong come first."
    : "No loose files: everything in this library sits in a folder.";
  list.appendChild(intro);
  files.forEach(f=>{
    const div = document.createElement("div");
    div.className = "row loose-row";
    div.dataset.url = f.url;
    const flagged = f.hints && f.hints.length;
    div.innerHTML = `<div class="row-icon">${flagged?"⚠️":"📄"}</div><div class="row-body">`
      + `<div class="row-title">${esc(f.title||"(no title)")}</div>`
      + `<div class="row-sub">${esc(f.artist||"—")} · ${esc(f.album||"no album")}</div>`
      + (flagged ? `<div class="loose-hint">${f.hints.map(h=>esc(h.text)).join(" ")}</div>` : "")
      + `</div>`;
    div.addEventListener("click", ()=>openEditModal(f, f));
    list.appendChild(div);
  });
}
// The edit form's 📂 part: where this file is in the list, what looks
// wrong, and (when the words decide one) "Use suggestion".
function _renderLooseBox(){
  const box = $("edit-loose"), next = $("edit-save-next");
  if(!box) return;                         // an old cached index.html
  const f = _editLoose;
  box.hidden = !f;
  if(next) next.hidden = !f;
  if(!f) return;
  const i = _looseFiles.findIndex(x=>x.url===f.url);
  $("edit-loose-pos").textContent =
    `📂 Loose file ${i+1} of ${_looseFiles.length} — no folder, so its album is its tags.`;
  const hints = (f.hints||[]).map(h=>h.text).join(" ");
  const sug = f.suggestion && Object.keys(f.suggestion).length;
  $("edit-hint").textContent = hints
    ? hints + (sug ? "" : " No suggestion — the words don't say what it should be.")
    : "Nothing looks wrong.";
  $("edit-suggest").hidden = !sug;
}
function _useLooseSuggestion(){
  const s = _editLoose && _editLoose.suggestion;
  if(!s) return;
  ["title","artist","album","genre"].forEach(k=>{ if(s[k]) $("edit-"+k).value = s[k]; });
}
// After a save from the 📂 view: re-read the list (the file may no longer
// look wrong) and open the next doubtful one after it, or close.
async function _looseAfterSave(goNext){
  const done = _editLoose && _editLoose.url;
  const before = _looseFiles.map(f=>f.url);
  const files = await _loadLooseFiles(curServer.udn);
  if(files===null) return;
  if(browseLetter==="📂") renderLooseFiles(files); else _looseFiles = files;
  buildLetterBar();
  if(!goNext) return;
  const after = before.slice(before.indexOf(done)+1);
  const next = files.find(f=>f.url!==done && f.hints.length && after.includes(f.url))
            || files.find(f=>f.url!==done && f.hints.length);
  if(next) openEditModal(next, next);
  else toast("✓ All loose files checked", 2600);
}

async function loadBrowsePage(){
  if(!curServer) return;
  _libUpdBar(false);   // whatever loads now is fresh
  showSpinner($("item-list"));
  $("browse-back").style.display        = "none";
  $("browse-section-hdr").style.display = "none";
  if($("browse-series")) $("browse-series").style.display = "none";
  $("browse-pager").classList.add("hidden");

  // Genres: load full list without letter filter
  if(browseMode === "genres"){
    const r = await api(`/api/genres?udn=${enc(curServer.udn)}`);
    if(!r){ $("item-list").innerHTML='<div class="msg">Could not load genres.</div>'; return; }
    const genres = await r.json();
    if(!genres.length){ $("item-list").innerHTML='<div class="msg">No genres in library.<br><small>Rebuild index to pick up genre tags.</small></div>'; return; }
    renderGenreList(genres);
    return;
  }

  // Decades: same shape as genres. Year comes from MB original year
  // (preferred) falling back to file-tag year; tracks with no year at
  // all are excluded server-side.
  if(browseMode === "decades"){
    const r = await api(`/api/decades?udn=${enc(curServer.udn)}`);
    if(!r){ $("item-list").innerHTML='<div class="msg">Could not load decades.</div>'; return; }
    const decades = await r.json();
    if(!decades.length){
      $("item-list").innerHTML='<div class="msg">No year metadata yet.<br><small>Run a rebuild-index (for file-tag year) and the AcoustID year backfill (for MusicBrainz original year).</small></div>';
      return;
    }
    renderDecadeList(decades);
    return;
  }

  // 📖 — continue-listening shelf (audiobooks source): every book with a
  // saved position, newest first, with chapter progress.
  if(browseLetter==="📖"){
    const r = await api("/api/positions");
    if(!r){ $("item-list").innerHTML='<div class="msg">Could not load positions.</div>'; return; }
    renderContinueListening(((await r.json()).positions)||[]);
    return;
  }

  // 📂 — loose files (Mac only): root-level files whose tags may need fixing.
  if(browseLetter==="📂"){ await showLooseFiles(); return; }

  // 🌐 — audiobooks by language (detected from titles; tag/manual win).
  if(browseLetter==="🌐"){
    const r = await api(`/api/book_languages?udn=${enc(curServer.udn)}`);
    if(!r){ $("item-list").innerHTML='<div class="msg">Could not load languages.</div>'; return; }
    renderLanguageList(((await r.json()).languages)||[]);
    return;
  }

  // ⭐ — favourited albums (the star at the front of the letter bar).
  // Replaces the removed right-column Favourite Albums view; folder-keyed.
  if(browseLetter==="⭐"){
    const r = await api("/api/album_favourites");
    if(!r){ $("item-list").innerHTML='<div class="msg">Could not load favourites.</div>'; return; }
    renderFavouriteAlbums(await r.json());
    return;
  }

  const url = `/api/browse_letter?udn=${enc(curServer.udn)}&mode=${browseMode}&letter=${enc(browseLetter)}&offset=${browseOffset}&limit=${BROWSE_LIMIT}`;
  const r = await api(url);
  if(!r){ $("item-list").innerHTML='<div class="msg">Could not load library.</div>'; return; }
  const data = await r.json();
  if(!data.items||!data.items.length){
    $("item-list").innerHTML = `<div class="msg">No ${browseMode} starting with "${browseLetter}"</div>`;
    return;
  }
  renderBrowseItems(data.items);
  updatePager(data.total, data.offset, data.limit);
}

// ── 📖 Continue listening (audiobooks shelf) ─────────────────────
// One row per in-progress book: cover, book title, chapter + offset,
// and a progress bar through the current chapter. Clicking opens the
// book (where the ▶ Resume button lives).
function renderContinueListening(positions){
  const list = $("item-list");
  list.innerHTML = "";
  const rows = positions.filter(p=>!p.finished);
  if(!rows.length){
    list.innerHTML='<div class="msg">Nothing in progress — play a book and it appears here.</div>';
    return;
  }
  rows.forEach(p=>{
    const div = document.createElement("div");
    div.className = "row";
    const artEl = p.art
      ? `<img class="row-art" src="${artUrl(p.art,ART_THUMB)}" loading="lazy" data-onerr="hide">`
      : `<div class="row-icon">📖</div>`;
    const pct = (p.duration_sec>0)
      ? Math.min(100, Math.round(p.position_sec/p.duration_sec*100)) : 0;
    const book = p.book || p.album_key || "(book)";
    const sub  = `${esc(p.chapter_title||"")} · ${fmtSec(p.position_sec)}`
               + (p.duration_sec?` / ${fmtSec(p.duration_sec)}`:"");
    div.innerHTML = `${artEl}<div class="row-body">`
      + `<div class="row-title">${esc(book)}</div>`
      + `<div class="row-sub">${sub}</div>`
      + `<div style="height:3px;background:var(--raised);border-radius:2px;margin-top:4px">`
      + `<div style="height:100%;width:${pct}%;background:var(--amber);border-radius:2px"></div></div>`
      + `</div>`;
    div.addEventListener("click", ()=>{
      if(p.book||p.author){
        showAlbumTracks(p.author||"", p.book||"", null, p.folder||p.album_key||"");
      }
    });
    list.appendChild(div);
  });
}

// ── 🌐 Audiobooks by language ─────────────────────────────────────
// A language's name in ITSELF ("Nederlands", "English"), from the
// browser's own CLDR data — same source the video country names use, so
// a new language needs no table here. '' is the books nothing could
// place: shown as Unknown, never folded into a guess.
function langName(code){
  if(!code) return "Unknown";
  try{
    const n=new Intl.DisplayNames([code],{type:"language"}).of(code);
    if(n && n.toLowerCase()!==code) return n.charAt(0).toUpperCase()+n.slice(1);
  }catch(e){ /* unknown code → fall through to the code itself */ }
  return code.toUpperCase();
}

function renderLanguageList(langs){
  const list = $("item-list");
  list.classList.remove("grid");
  list.innerHTML = "";
  if(!langs.length){
    list.innerHTML='<div class="msg">No books in this library.</div>';
    return;
  }
  langs.forEach(l=>{
    const div = document.createElement("div");
    div.className = "row lang-row";
    div.dataset.lang = l.language;
    div.innerHTML = `<div class="row-icon">${l.language?"🌐":"❔"}</div><div class="row-body"><div class="row-title">${esc(langName(l.language))}</div><div class="row-sub">${l.books} book${l.books!==1?"s":""}</div></div>`;
    div.addEventListener("click", ()=>showLanguageBooks(l));
    list.appendChild(div);
  });
}

function showLanguageBooks(lang){
  if(!curServer) return;
  browseNavStack.push({type:"root", label:"Languages"});
  _showLanguageBooksInner(lang);
}

async function _showLanguageBooksInner(lang){
  if(!curServer) return;
  showSpinner($("item-list"));
  _drillShowChrome(true);
  $("browse-pager").classList.add("hidden");
  $("browse-back-title").textContent = "Languages";
  $("browse-section-hdr").style.display = "";
  $("browse-section-title").textContent =
    `${langName(lang.language)} · ${lang.books} book${lang.books!==1?"s":""}`;
  // "Play all" across every book in a language is not a thing anyone
  // wants; _drillShowChrome brings it back for the next view.
  $("browse-play-all").style.display = "none";
  const r = await api(`/api/book_language_albums?udn=${enc(curServer.udn)}&language=${enc(lang.language)}`);
  if(!r){ $("item-list").innerHTML='<div class="msg">Could not load books.</div>'; return; }
  renderAlbumRows(((await r.json()).albums)||[], {
    sub: a=>{
      const ser=_abSeriesOf(a.album_key||"");
      return `${esc(a.artist)} · ${a.track_count} tracks${ser?` · 📚 ${esc(ser)}`:""}`;
    },
    onPlay: a=>playAlbumFromDB(_albumArtistArg(a), a.album, a.album_key||""),
    onOpen: a=>showAlbumTracks(_albumArtistArg(a), a.album, null, a.album_key||""),
  });
}

// ── Album cards ───────────────────────────────────────────────────
// Single renderer for every album-producing view: the Albums browse mode,
// the artist / genre / decade drill-downs, and the ⭐ favourites list.
// Those were five near-identical copies of the same markup, which is why
// they had drifted (different subtitle shapes, different Various-Artists
// handling). Now one place to change.
//
// The element keeps class `row` and the `.row-art` / `.row-body` /
// `.row-title` / `.row-sub` / `.row-actions > .icon-btn` structure the
// list layout uses — putting `grid` on #item-list is what turns the same
// markup into a cover card (see app.css). Keeping the markup identical is
// deliberate: every existing click handler, selector and test still
// applies, and list-vs-grid stays a pure presentation choice.
//
// opts.sub(a)      → subtitle text for one album (defaults to artist · N tracks)
// opts.onOpen(a)   → click on the card
// opts.onPlay(a)   → click on the ▶ button
// An album carries TWO dates and the server asserts neither: `year` is
// the edition (what this pressing says it is) and `year_original` the
// oldest recording on it. Showing only the original dated the three
// 40th-anniversary Piper discs 1967, the same as the original beside
// them; showing only the edition loses that a 2007 disc is a 1967
// record. So the edition leads and the original is named when it is
// meaningfully older — the same 3-year threshold the now-playing panel
// uses to say "(remastered)".
const REMASTER_GAP_YEARS = 3;
function albumYearLabel(year, original){
  if(!year) return original ? String(original) : "";
  return (original && year - original >= REMASTER_GAP_YEARS)
    ? `${year} · orig. ${original}` : String(year);
}

// An album's subtitle. The YEAR leads because it is the one fact that
// orders a catalogue, and 96% of this library's albums have one. Absent,
// the line simply starts with the artist rather than showing a gap —
// an undated album is only called out on an artist page, where its
// position in the career is the thing being claimed.
function albumYearSub(a, tail){
  const lab = albumYearLabel(a.year, a.year_original);
  return (lab ? esc(lab) + " · " : "") + tail;
}

function renderAlbumRows(albums, opts={}){
  const list = opts.into || $("item-list");
  if(!opts.into){ list.innerHTML = ""; }
  list.classList.add("grid");
  const sub = opts.sub || (a=>`${a.artist?esc(a.artist)+" · ":""}${a.track_count||0} tracks`);
  albums.forEach(a=>{
    const div = document.createElement("div");
    div.className = "row";
    // Art sizing lives in CSS (.row-art), not an inline style — an inline
    // width/height can't be overridden by the grid rules.
    const artEl = a.art
      ? `<img class="row-art" src="${artUrl(a.art,ART_COVER)}" alt="" loading="lazy" data-onerr="hide">`
      : `<div class="row-icon">💿</div>`;
    div.innerHTML = `${artEl}<div class="row-body">`
      + `<div class="row-title">${esc(a.album)}</div>`
      + `<div class="row-sub">${sub(a)}</div></div>`
      + `<div class="row-actions"><button class="icon-btn" title="Play album">▶</button></div>`;
    div.querySelector(".icon-btn").addEventListener("click", e=>{
      e.stopPropagation(); opts.onPlay?.(a);
    });
    div.addEventListener("click", ()=>opts.onOpen?.(a));
    list.appendChild(div);
  });
}

// "Various Artists" is a display name, not a real performer — album lookups
// key on an empty artist plus the folder (album_key) instead.
const _albumArtistArg = a => a.artist==="Various Artists" ? "" : a.artist;

function renderFavouriteAlbums(favs){
  const list = $("item-list");
  if(!favs.length){
    list.classList.remove("grid");
    list.innerHTML='<div class="msg">No favourite albums yet — open an album and tap the ☆ in its header.</div>';
    return;
  }
  renderAlbumRows(favs, {
    sub:    a=>`${esc(a.artist||"")}${a.track_count?` · ${a.track_count} tracks`:""}`,
    onPlay: a=>playAlbumFromDB(_albumArtistArg(a), a.album, a.album_key||""),
    onOpen: a=>showAlbumTracks(_albumArtistArg(a), a.album, null, a.album_key||""),
  });
}

function renderBrowseItems(items){
  const list = $("item-list");
  // Albums get the cover grid; artists and tracks stay lists — those are
  // text-first, and a cover adds nothing to a track row.
  if(browseMode==="albums"){
    renderAlbumRows(items, {
      sub: a=>{
        const ser=_abSeriesOf(a.album_key||"");
        return albumYearSub(a, `${esc(a.artist)} · ${a.track_count} tracks${ser?` · 📚 ${esc(ser)}`:""}`);
      },
      onPlay: a=>playAlbumFromDB(_albumArtistArg(a), a.album, a.album_key||""),
      onOpen: a=>showAlbumTracks(_albumArtistArg(a), a.album, null, a.album_key||""),
    });
    return;
  }
  list.classList.remove("grid");
  list.innerHTML = "";
  items.forEach(item=>{
    const div = document.createElement("div");
    div.className = "row";
    const artEl = item.art
      ? `<img class="row-art" src="${artUrl(item.art,ART_THUMB)}" alt="" loading="lazy" data-onerr="hide">`
      : `<div class="row-icon">${browseMode==="tracks"?"🎵":"👤"}</div>`;

    if(browseMode==="artists"){
      div.innerHTML = `${artEl}<div class="row-body"><div class="row-title">${esc(item.artist)}</div><div class="row-sub">${item.album_count} album${item.album_count!==1?"s":""} · ${item.track_count} tracks</div></div>`;
      div.addEventListener("click", ()=>showArtistAlbums(item));
    } else {
      // tracks
      const k = regItem(item);
      div.innerHTML = `${artEl}<div class="row-body"><div class="row-title">${esc(item.title)}</div><div class="row-sub">${esc([item.artist,item.album].filter(Boolean).join(" · "))}</div></div>${item.duration?`<div class="row-dur">${fmtDur(item.duration)}</div>`:""}<div class="row-actions"><button class="icon-btn" title="Add to Favourites" data-k="${k}" data-action="fav">⭐</button><button class="icon-btn" title="Add to playlist…" data-k="${k}" data-action="add">＋</button><button class="icon-btn" title="Edit metadata" data-k="${k}" data-action="edit">✏️</button><button class="icon-btn" data-k="${k}" data-action="play">▶</button></div>`;
      div.addEventListener("click", e=>{
        const btn=e.target.closest("[data-action]");
        if(btn){ e.stopPropagation(); const it=itemRegistry.get(Number(btn.dataset.k)); if(!it)return;
          if(btn.dataset.action==="fav") addToPlaylist("__favourites__",it);
          else if(btn.dataset.action==="add") showAddToPlaylistForItem(e,it);
          else if(btn.dataset.action==="edit") openEditModal(it);
          else startPlay(it, div); return; }
        startPlay(item, div);
      });
    }
    list.appendChild(div);
  });
}

function renderGenreList(genres){
  const list = $("item-list");
  list.innerHTML = "";
  genres.forEach(g=>{
    const div = document.createElement("div");
    div.className = "row";
    div.innerHTML = `<div class="row-icon">🎼</div><div class="row-body"><div class="row-title">${esc(g.genre)}</div><div class="row-sub">${g.album_count} album${g.album_count!==1?"s":""} · ${g.track_count} tracks</div></div>`;
    div.addEventListener("click", ()=>showGenreAlbums(g));
    list.appendChild(div);
  });
}

function renderDecadeList(decades){
  const list = $("item-list");
  list.innerHTML = "";
  decades.forEach(d=>{
    const div = document.createElement("div");
    div.className = "row";
    const label = `${d.decade}s`;
    div.innerHTML = `<div class="row-icon">📅</div><div class="row-body"><div class="row-title">${label}</div><div class="row-sub">${d.album_count} album${d.album_count!==1?"s":""} · ${d.track_count} tracks</div></div>`;
    div.addEventListener("click", ()=>showDecadeAlbums(d));
    list.appendChild(div);
  });
}

async function showDecadeAlbums(decadeItem){
  if(!curServer) return;
  browseNavStack.push({type:"root", label:"Decades"});
  _showDecadeAlbumsInner(decadeItem);
}

async function _showDecadeAlbumsInner(decadeItem){
  if(!curServer) return;
  showSpinner($("item-list"));
  _drillShowChrome(true);
  $("browse-pager").classList.add("hidden");
  $("browse-back-title").textContent = browseNavStack.length>0
    ? browseNavStack[browseNavStack.length-1].label : "Decades";
  $("browse-section-hdr").style.display = "";
  $("browse-section-title").textContent = `${decadeItem.decade}s · ${decadeItem.album_count} album${decadeItem.album_count!==1?"s":""}`;
  $("browse-play-all").onclick = async ()=>{
    if(shuffleEnabled && await playShuffled(
        {kind:"decade", udn:curServer.udn, decade:decadeItem.decade}, `${decadeItem.decade}s`)) return;
    const r=await api(`/api/decade_tracks?udn=${enc(curServer.udn)}&decade=${decadeItem.decade}`);
    if(!r)return; const data=await r.json();
    if(data.tracks && data.tracks.length) await playTracklist(data.tracks, `${decadeItem.decade}s`, "");
  };
  const r = await api(`/api/decade_albums?udn=${enc(curServer.udn)}&decade=${decadeItem.decade}`);
  if(!r){ $("item-list").innerHTML='<div class="msg">Could not load decade albums.</div>'; return; }
  const albums = await r.json();
  renderAlbumRows(albums, {
    sub:    a=>albumYearSub(a, `${esc(a.artist)} · ${a.track_count} tracks`),
    onPlay: a=>playAlbumFromDB(_albumArtistArg(a), a.album, a.album_key||""),
    onOpen: a=>showAlbumTracks(_albumArtistArg(a), a.album,
                               {artist:a.artist, album_count:null}, a.album_key||""),
  });
}

async function showGenreAlbums(genreItem){
  if(!curServer) return;
  browseNavStack.push({type:"root", label:"Genres"});
  _showGenreAlbumsInner(genreItem);
}

async function _showGenreAlbumsInner(genreItem){
  if(!curServer) return;
  showSpinner($("item-list"));
  _drillShowChrome(true);
  $("browse-pager").classList.add("hidden");
  $("browse-back-title").textContent = browseNavStack.length>0
    ? browseNavStack[browseNavStack.length-1].label : "Genres";
  $("browse-section-hdr").style.display = "";
  $("browse-section-title").textContent = `${genreItem.album_count} album${genreItem.album_count!==1?"s":""}`;
  $("browse-play-all").onclick = async ()=>{
    if(shuffleEnabled && await playShuffled(
        {kind:"genre", udn:curServer.udn, genre:genreItem.genre}, genreItem.genre)) return;
    const r=await api(`/api/genre_tracks?udn=${enc(curServer.udn)}&genre=${enc(genreItem.genre)}`);
    if(!r)return; const tracks=await r.json();
    if(tracks.length) await playTracklist(tracks, genreItem.genre, "");
  };
  const r = await api(`/api/genre_albums?udn=${enc(curServer.udn)}&genre=${enc(genreItem.genre)}`);
  if(!r){ $("item-list").innerHTML='<div class="msg">Could not load genre albums.</div>'; return; }
  const albums = await r.json();
  renderAlbumRows(albums, {
    sub:    a=>albumYearSub(a, `${esc(a.artist)} · ${a.track_count} tracks`),
    onPlay: a=>playAlbumFromDB(_albumArtistArg(a), a.album, a.album_key||""),
    onOpen: a=>showAlbumTracks(_albumArtistArg(a), a.album,
                               {artist:a.artist, album_count:null}, a.album_key||""),
  });
}

function updatePager(total, offset, limit){
  const pager = $("browse-pager");
  if(total<=limit){ pager.classList.add("hidden"); return; }
  pager.classList.remove("hidden");
  const from = offset+1, to = Math.min(offset+limit, total);
  $("pager-info").textContent = `${from}–${to} of ${total}`;
  $("pager-prev").disabled = offset===0;
  $("pager-next").disabled = offset+limit>=total;
  $("pager-prev").onclick = ()=>{ browseOffset=Math.max(0,offset-limit); loadBrowsePage(); };
  $("pager-next").onclick = ()=>{ browseOffset=offset+limit; loadBrowsePage(); };
}

// ── Drill-down: Artist → Albums ───────────────────────────────────
async function showArtistAlbums(artistItem){
  if(!curServer) return;
  // Push the root level onto the stack before drilling in
  // (only push if we're coming from the letter view, not from drillBack)
  if(browseNavStack.length===0 || browseNavStack[browseNavStack.length-1].type!=="artist"){
    browseNavStack.push({type:"root", label:`Artists ${browseLetter}`});
  }
  drillArtist = artistItem.artist;
  drillAlbum  = null;
  _showArtistAlbumsInner(artistItem);
}

async function _showArtistAlbumsInner(artistItem){
  if(!curServer) return;
  showSpinner($("item-list"));
  _drillShowChrome(true);
  $("browse-pager").classList.add("hidden");
  // Back label = one level up in the stack
  $("browse-back-title").textContent = browseNavStack.length>0
    ? browseNavStack[browseNavStack.length-1].label : "";
  $("browse-section-hdr").style.display = "";
  $("browse-section-title").textContent = `${artistItem.album_count||"?"} album${artistItem.album_count!==1?"s":""}`;
  // Play all by this artist — clean endpoint, dedup applied, ordered
  // by album then title.
  $("browse-play-all").onclick = async ()=>{
    const r=await api(`/api/artist_tracks?udn=${enc(curServer.udn)}&artist=${enc(artistItem.artist)}`);
    if(!r) return;
    const d = await r.json();
    const tracks = d.tracks || [];
    if(tracks.length) await playTracklist(tracks, artistItem.artist, artistItem.artist);
  };
  const r = await api(`/api/artist_albums?udn=${enc(curServer.udn)}&artist=${enc(artistItem.artist)}`);
  if(!r){ $("item-list").innerHTML='<div class="msg">Could not load albums.</div>'; return; }
  const albums = await r.json();
  // Their own records, then the compilations they merely appear on. The
  // backend decides which is which (`own`); a source that doesn't say
  // treats everything as theirs, so nothing is ever hidden by accident.
  let own = albums.filter(a=>a.own !== false);
  let app = albums.filter(a=>a.own === false);
  // Nothing to bury: an artist you only own via compilations would
  // otherwise get a page holding a single collapsed row, one extra tap
  // from their only music.
  if(!own.length){ own = app; app = []; }
  // Inside one artist the artist name is redundant on every card.
  const opts = {
    onPlay: a=>playAlbumFromDB(a.artist, a.album, a.album_key||""),
    onOpen: a=>showAlbumTracks(a.artist, a.album, artistItem, a.album_key||""),
  };
  const list = $("item-list");
  list.innerHTML = "";
  list.classList.add("grid");
  // The artist page is a CAREER: the server returns these oldest-first,
  // and the year is what makes that ordering legible — without it the
  // list just looks unsorted. An undated album says so rather than
  // showing a gap, since it is the reason it sits at the end.
  const albumSub = a => {
    const lab = albumYearLabel(a.year, a.year_original);
    return (lab ? esc(lab) : "year unknown")
      + ` · ${a.track_count} track${a.track_count!==1?"s":""}`;
  };
  renderAlbumRows(own, {...opts, into:list, sub:albumSub});

  if(app.length){
    // ALWAYS folded. The point of the split is that an artist's own page
    // opens on their records — an artist you own two albums by should not
    // have them outnumbered by six compilations they appear on once.
    const wrap = document.createElement("details");
    wrap.className = "appears-on";
    wrap.innerHTML = `<summary><span class="ao-label">Appears on `
      + `${app.length} compilation${app.length!==1?"s":""}</span>`
      + `<span class="ao-chev">⌄</span></summary>`
      + `<div class="ao-list grid"></div>`;
    list.appendChild(wrap);
    renderAlbumRows(app, {...opts,
      into: wrap.querySelector(".ao-list"),
      // "1 track of 67" says compilation before the title is read.
      // Appearances keep "1 track of 67" — that says compilation before
      // the title is read, and is more useful here than a year.
      sub: a=>{
        const lab = albumYearLabel(a.year, a.year_original);
        return (lab ? esc(lab) + " · " : "")
             + `${a.track_count} track${a.track_count!==1?"s":""}`
             + (a.folder_tracks
                ? ` <span class="ao-of">of ${a.folder_tracks}</span>` : "");
      },
    });
  }
}

// ── Drill-down: Album → Tracks ────────────────────────────────────
async function showAlbumTracks(artist, album, artistItem=null, albumKey=""){
  if(!curServer) return;
  // Push the artist-albums level so back returns there
  const backLabel = artistItem ? artistItem.artist : (drillArtist||album);
  const stackEntry = {
    type:"artist",
    artist: artistItem ? artistItem.artist : drillArtist,
    label: browseNavStack.length>0 ? browseNavStack[browseNavStack.length-1].label : `Artists ${browseLetter}`,
    albumCount: artistItem ? artistItem.album_count : null,
    artistItem: artistItem || {artist: drillArtist||artist, album_count: null}
  };
  browseNavStack.push(stackEntry);
  drillAlbum = album;
  showSpinner($("item-list"));
  _drillShowChrome(true);
  $("browse-pager").classList.add("hidden");
  // Back label = artist name (the level we're returning to)
  $("browse-back-title").textContent = backLabel;
  $("browse-section-hdr").style.display = "";
  // NOT esc(): textContent does not parse HTML, so escaping first renders the
  // entity literally — "Alder & Ash" showed as "Alder &amp; Ash" in the album
  // header while the track rows below it were correct. Assigning to
  // textContent is already injection-safe; esc() is for values interpolated
  // into innerHTML or an attribute. (Found in the README screenshots, 2026-08-21.)
  $("browse-section-title").textContent = artist || "Various Artists";
  $("browse-play-all").onclick = ()=>playAlbumFromDB(artist, album, albumKey);
  // Hide the star until the track count is known so single-track
  // "albums" (orphan metadata-less tracks) never expose it.
  _setAlbumFavStar(false, false);
  const rbtn = $("browse-resume");
  if(rbtn) rbtn.style.display = "none";
  $("browse-play-all").textContent = "▶ Play all";   // reset a book's "Resume · …" label
  if($("browse-series")) $("browse-series").style.display = "none";
  const kq = albumKey?`&album_key=${enc(albumKey)}`:"";
  const r = await api(`/api/album_tracks?udn=${enc(curServer.udn)}&artist=${enc(artist)}&album=${enc(album)}${kq}`);
  if(!r){ $("item-list").innerHTML='<div class="msg">Could not load tracks.</div>'; return; }
  const data = await r.json();
  const tracks = data.tracks||[];
  // The album's date, derived from the DATA we just fetched rather than
  // passed in by the caller, so it works from every entry point —
  // favourites, a genre, a decade, a search result — none of which hand
  // us an album row. MAX of the edition years and MIN of the effective
  // ones, which is what the album-level SQL does one row up.
  const _eds = tracks.map(t=>t.year_edition).filter(Boolean);
  const _yrs = tracks.map(t=>t.year).filter(Boolean);
  const _lab = albumYearLabel(_eds.length ? Math.max(..._eds) : null,
                              _yrs.length ? Math.min(..._yrs) : null);
  if(_lab){
    $("browse-section-title").textContent =
      (artist || "Various Artists") + "  ·  " + _lab;
  }
  renderListAppend({containers:[], items: tracks});
  if(tracks.length > 1){ _wireAlbumFavStar(artist, album, albumKey); }
  if(curServer?.kind==="audiobooks" && tracks.length){
    // Same fallback as the save path: a root-level single-file book has
    // album_key='' and keys its position by the file URL instead.
    _wireResumeButton(artist, album,
                      albumKey||tracks[0].album_key||tracks[0].url, tracks);
    _showBookMetaLine(albumKey||tracks[0].album_key||"");
  }
}

// ── Book header meta line (OpenLibrary overlay) ──────────────────
// "📚 Night's Dawn #1 · ✒️ Peter F. Hamilton" under the book header.
async function _showBookMetaLine(albumKey){
  const el=$("browse-series");
  if(!el) return;
  el.style.display="none";
  if(!albumKey) return;
  await _loadAbMeta();
  const m=abMeta&&abMeta[albumKey];
  if(!m) return;
  const parts=[];
  const ser=_abSeriesOf(albumKey);
  if(ser) parts.push(`📚 ${esc(ser)}`);
  if(m.author) parts.push(`✒️ ${esc(m.author)}`);
  if(m.title) parts.push(esc(m.title));
  if(!parts.length) return;
  el.innerHTML=parts.join(" · ");
  el.style.display="";
}

// ── Audiobook book-header buttons ─────────────────────────────────
// CONTINUE is the default: the PRIMARY button ("▶ Play all") already
// auto-resumes via playAlbumFromDB — here it gets relabelled to show
// WHERE it will resume ("▶ Resume · Ch 7 — 2:05:12"), and the
// secondary #browse-resume becomes the explicit "↻ Start over".
async function _wireResumeButton(artist, album, albumKey, tracks){
  const btn=$("browse-resume");
  if(!btn||!albumKey) return;
  try{
    const r=await api(`/api/position?album_key=${enc(albumKey)}`);
    if(!r) return;
    const pos=(await r.json()).position;
    if(!pos||pos.finished||!(pos.position_sec>1)) return;   // primary plays from start
    const idx=tracks.findIndex(t=>t.url===pos.url);
    const ch=idx>=0&&tracks.length>1?`Ch ${idx+1} — `:"";
    const pa=$("browse-play-all");
    if(pa) pa.textContent=`▶ Resume · ${ch}${fmtSec(pos.position_sec)}`;
    btn.textContent="↻ Start over";
    btn.title="Ignore the bookmark and play from the beginning";
    btn.style.display="";
    btn.onclick=()=>playTracklist(tracks.slice(), album, artist, {book:true});
  }catch(e){ /* primary still resumes via playAlbumFromDB */ }
}

function _resumeBook(artist, album, tracks, pos){
  if(pos.finished){
    playTracklist(tracks.slice(), album, artist, {book:true});
    return;
  }
  let idx=tracks.findIndex(t=>t.url===pos.url);
  let seekTo=pos.position_sec||0;
  if(idx<0){ idx=0; seekTo=0; }   // chapter file renamed/gone → book start
  // Renderer path (P3): start_at_sec rides the render_queue POST and the
  // gateway issues an AVTransport Seek once the chapter plays.
  playTracklist(tracks.slice(idx), album, artist, {book:true, startAt:seekTo});
  // Browser path: jump to the saved offset once the chapter's metadata loads.
  if($("output-sel").value==="browser" && seekTo>1){
    browserAudio.addEventListener("loadedmetadata",
      ()=>{try{browserAudio.currentTime=seekTo;}catch(e){}}, {once:true});
  }
}

// ── Album favourite star (album header) ──────────────────────────
function _setAlbumFavStar(visible, isFav){
  const btn = $("browse-fav-album");
  if(!btn) return;
  btn.style.display = visible ? "" : "none";
  btn.dataset.fav = isFav ? "1" : "0";
  btn.textContent = isFav ? "★" : "☆";
  btn.title = isFav ? "Remove from Favourite Albums" : "Add to Favourite Albums";
}

async function _wireAlbumFavStar(artist, album, albumKey=""){
  const btn = $("browse-fav-album");
  if(!btn) return;
  // album_key (LocalFs folder identity) is preferred so a compilation is
  // favourited as one album; falls back to (artist, album).
  const kq = albumKey?`&album_key=${enc(albumKey)}`:"";
  // Show empty by default, then upgrade to filled after the check
  // round-trip — UI is responsive even if the call is slow.
  _setAlbumFavStar(true, false);
  try {
    const r = await api(`/api/album_favourites/check?artist=${enc(artist)}&album=${enc(album)}${kq}`);
    if(!r) return;
    const j = await r.json();
    _setAlbumFavStar(true, !!j.is_favourite);
  } catch(e){ /* leave as ☆ */ }
  btn.onclick = async ()=>{
    const wasFav = btn.dataset.fav === "1";
    // Optimistic flip — feels snappy, reverts on failure.
    _setAlbumFavStar(true, !wasFav);
    const path = wasFav ? "/api/album_favourites/remove" : "/api/album_favourites/add";
    try {
      const r = await api(`${path}?artist=${enc(artist)}&album=${enc(album)}${kq}`,{method:"POST"});
      if(!r){ _setAlbumFavStar(true, wasFav); return; }
    } catch(e){ _setAlbumFavStar(true, wasFav); }
  };
}

// ── Browse navigation stack helpers ──────────────────────────────

function _drillShowChrome(hasBack){
  $("browse-play-all").style.display    = "";   // the 🌐 view hides it
  $("browse-back").style.display        = hasBack ? "" : "none";
  $("browse-modes").style.display       = hasBack ? "none" : "";
  $("letter-bar").style.display         = (hasBack || browseMode==="genres") ? "none" : "";
}

function _drillUpdateBackLabel(){
  if(browseNavStack.length===0){
    $("browse-back-title").textContent = "";
    return;
  }
  // Label on the back button = the level we are going BACK TO
  const prev = browseNavStack[browseNavStack.length-1];
  $("browse-back-title").textContent = prev.label;
}

// Go back one level in the navigation stack
function drillBack(){
  if(browseNavStack.length===0){
    // Already at root — reload letter view
    drillArtist=null; drillAlbum=null;
    _drillShowChrome(false);
    $("browse-section-hdr").style.display="none";
    if($("browse-series")) $("browse-series").style.display="none";
    loadBrowsePage();
    return;
  }
  const prev = browseNavStack.pop();
  drillAlbum = null;
  if(prev.type==="root"){
    drillArtist=null;
    $("browse-section-hdr").style.display="none";
    if($("browse-series")) $("browse-series").style.display="none";
    _drillShowChrome(false);
    loadBrowsePage();
  } else if(prev.type==="artist"){
    drillArtist=prev.artist;
    drillAlbum=null;
    // Re-render artist albums without pushing to stack again
    _showArtistAlbumsInner(prev);
  } else if(prev.type==="genre"){
    _showGenreAlbumsInner(prev);
  }
}

// Legacy alias — called by showArtists() and showTab()
function exitDrillDown(reload=true){
  browseNavStack=[];
  drillArtist=null; drillAlbum=null;
  $("browse-back").style.display        = "none";
  $("browse-section-hdr").style.display = "none";
  if($("browse-series")) $("browse-series").style.display = "none";
  _drillShowChrome(false);
  if(reload) loadBrowsePage();
}

let _browseRetryTimer=null;
let _browseRetries=0;
const _BROWSE_MAX_RETRIES=5;
async function browse(id){
  if(!curServer)return;
  if(browsing)return;  // drop if already in flight
  browsing=true;
  clearTimeout(_browseRetryTimer);
  showSpinner($("item-list"));
  try{
    const r=await api(`/api/browse?udn=${enc(curServer.udn)}&id=${enc(id)}`);
    if(!r){
      $("item-list").innerHTML='<div class="msg">Browse failed — check server connection.</div>';
      return;
    }
    const data=await r.json();
    if(data.error){
      if(_browseRetries<_BROWSE_MAX_RETRIES){
        _browseRetries++;
        const delay=_browseRetries*3000;
        $("item-list").innerHTML=`<div class="msg">Library loading… <span style="color:var(--ink-dim);font-size:11px">(attempt ${_browseRetries}/${_BROWSE_MAX_RETRIES})</span></div>`;
        _browseRetryTimer=setTimeout(()=>browse(id),delay);
      } else {
        // Give up — show error with manual retry button
        $("item-list").innerHTML=`<div class="msg">Browse unavailable.<br><span style="color:var(--ink-dim);font-size:11px">${esc(data.error)}</span><br><br><button class="btn" style="font-size:11px;padding:5px 12px" data-act="retryBrowse" data-arg="${esc(id)}">↺ Retry</button></div>`;
      }
      return;
    }
    _browseRetries=0;
    renderBreadcrumb();renderList(data);
  }finally{browsing=false;}
}

function renderBreadcrumb(){
  // breadcrumb element removed — no-op (kept for browse() compatibility)
}

// Item registry — avoids encoding items as JSON in onclick attributes
// which breaks on apostrophes and special characters in track titles.
const itemRegistry = new Map();
let itemRegSeq = 0;
function regItem(item){ const k=itemRegSeq++;itemRegistry.set(k,item);return k; }

function renderList(data,context="browse"){
  const list=$("item-list"),all=[...(data.containers||[]),...(data.items||[])];
  if(!all.length){list.innerHTML='<div class="msg">Empty folder</div>';return;}
  list.innerHTML="";
  all.forEach(item=>{
    const k = regItem(item);
    const div=document.createElement("div");
    const icon=item.type==="container"?"📁":item.type==="video"?"🎬":"🎵";
    const sub=[item.artist,item.album].filter(Boolean).join(" · ");
    div.className="row"+(curItemId===item.id?" active":"");
    const artEl=item.art
      ?`<img class="row-art" src="${artUrl(item.art,ART_THUMB)}" loading="lazy" data-onerr="hide">`
      :`<div class="row-icon">${icon}</div>`;

    const isItem = item.type !== "container";
    div.innerHTML=`${artEl}<div class="row-body"><div class="row-title">${esc(item.title)}</div>${sub?`<div class="row-sub">${esc(sub)}</div>`:""}</div>${item.duration?`<div class="row-dur">${fmtDur(item.duration)}</div>`:""}<div class="row-actions">${isItem?`<button class="icon-btn" title="Add to Favourites" data-k="${k}" data-action="fav">⭐</button><button class="icon-btn" title="Add to playlist…" data-k="${k}" data-action="add">＋</button>`:""}<button class="icon-btn" title="${isItem?"Play":"Play album"}" data-k="${k}" data-action="play">▶</button></div>`;

    div.addEventListener("click",e=>{
      const btn=e.target.closest("[data-action]");
      if(btn){
        e.stopPropagation();
        const it=itemRegistry.get(Number(btn.dataset.k));
        if(!it)return;
        if(btn.dataset.action==="fav") addToPlaylist("__favourites__",it);
        else if(btn.dataset.action==="add") showAddToPlaylistForItem(e,it);
        else if(btn.dataset.action==="play"){
          if(it.type==="container") playAlbum(it);
          else startPlay(it,div);
        }
        return;
      }
      if(item.type==="container"){navStack.push({id:item.id,title:item.title});browse(item.id);}
      else startPlay(item,div);
    });
    list.appendChild(div);
  });
}

// ── Search ────────────────────────────────────────────────────────
let searchTimer=null;
$("search-input").addEventListener("input",e=>{
  const q=e.target.value.trim();
  clearTimeout(searchTimer);
  if(!q){if(curTab==="search")$("item-list").innerHTML='<div class="msg">Type to search…</div>';return;}
  // Switch to search tab automatically
  if(curTab!=="search"){showTab("search");}
  searchTimer=setTimeout(()=>doSearch(q),400);
});
$("search-input").addEventListener("keydown",e=>{
  if(e.key==="Enter"){clearTimeout(searchTimer);doSearch(e.target.value.trim());}
});

// ── Phone header: tap-to-expand search ────────────────────────────
// The header used to wrap onto two rows because the search field always
// claimed a full row of its own. Collapsing it to a 🔍 button (CSS shows
// the button only below 768px) puts the whole header back on one line and
// returns ~44px to the list on every phone screen. Expanding drops the
// field onto a second row and focuses it; collapsing clears the query so
// the app doesn't sit in a search result with no visible search box.
function toggleSearch(force){
  const wrap=$("search-wrap"), btn=$("search-toggle");
  const open = force!==undefined ? force : !wrap.classList.contains("expanded");
  wrap.classList.toggle("expanded", open);
  btn?.setAttribute("aria-expanded", open ? "true" : "false");
  if(open){ $("search-input").focus(); }
  else{
    $("search-input").value="";
    clearTimeout(searchTimer);
    if(curTab==="search") mobileTab("browse");
  }
}
$("search-toggle")?.addEventListener("click", ()=>toggleSearch());

// Rotating an iPad moves it between the tablet and desktop zones, which
// changes whether the playlist pane is a tab or a permanent column — so
// the body class has to be re-evaluated, not just set once on tap.
window.addEventListener("resize", ()=>_applyTabletPane(curTab));

async function doSearch(q){
  if(!curServer||!q)return;
  showSpinner($("item-list"));
  const r=await api(`/api/search?udn=${enc(curServer.udn)}&q=${enc(q)}`);
  if(!r){$("item-list").innerHTML='<div class="msg">Search failed.</div>';return;}
  const data=await r.json();
  if(data.error){$("item-list").innerHTML=`<div class="msg">${esc(data.error)}</div>`;return;}

  const total=(data.tracks||[]).length+(data.albums||[]).length+(data.artists||[]).length;
  if(!total){$("item-list").innerHTML=`<div class="msg">No results for <b>${esc(q)}</b></div>`;return;}

  $("item-list").innerHTML="";

  // Artists section
  if((data.artists||[]).length){
    addSearchSection(`Artists (${data.artists.length})`);
    data.artists.forEach(a=>{
      const k=regItem({id:"artist:"+a.artist,title:a.artist,type:"container",art:a.art||""});
      const div=document.createElement("div");
      div.className="row";
      div.innerHTML=`${a.art?`<img class="row-art" src="${artUrl(a.art,ART_THUMB)}" loading="lazy" data-onerr="hide">`:
        `<div class="row-icon">👤</div>`}<div class="row-body"><div class="row-title">${esc(a.artist)}</div><div class="row-sub">${a.album_count} albums · ${a.track_count} tracks</div></div>`;
      div.addEventListener("click",()=>{ showTab('browse'); showArtistAlbums({artist:a.artist, album_count:a.album_count||0}); });
      $("item-list").appendChild(div);
    });
  }

  // Albums section
  if((data.albums||[]).length){
    addSearchSection(`Albums (${data.albums.length})`);
    data.albums.forEach(a=>{
      const pseudo={id:"album:"+a.artist+"/"+a.album,title:a.album,artist:a.artist,type:"album",art:a.art||""};
      const k=regItem(pseudo);
      const div=document.createElement("div");
      div.className="row";
      div.innerHTML=`${a.art?`<img class="row-art" src="${artUrl(a.art,ART_THUMB)}" loading="lazy" data-onerr="hide">`:
        `<div class="row-icon">💿</div>`}<div class="row-body"><div class="row-title">${esc(a.album)}</div><div class="row-sub">${esc(a.artist)} · ${a.track_count} tracks</div></div><div class="row-actions"><button class="icon-btn" data-k="${k}" data-action="fav">⭐</button><button class="icon-btn" data-k="${k}" data-action="play">▶</button></div>`;
      div.addEventListener("click",e=>{
        const btn=e.target.closest("[data-action]");
        if(btn){e.stopPropagation();const it=itemRegistry.get(Number(btn.dataset.k));if(!it)return;
          if(btn.dataset.action==="play") playAlbumFromDB(a.artist,a.album,a.album_key||"");
          else if(btn.dataset.action==="fav") addAlbumToPlaylist("__favourites__",a.artist,a.album);
          return;}
        // Row click → drill into tracks (same pattern as the artist's
        // album view). Jump to the browse tab first so the back button
        // and section header chrome are visible for the drill-down.
        // Pass an explicit artistItem so `back` from the track list
        // returns to THIS album's artist, not a stale drillArtist from
        // an earlier browse session.
        showTab('browse');
        showAlbumTracks(a.artist, a.album,
                        {artist: a.artist, album_count: null}, a.album_key||"");
      });
      $("item-list").appendChild(div);
    });
  }

  // Tracks section
  if((data.tracks||[]).length){
    addSearchSection(`Tracks (${data.tracks.length})`);
    renderListAppend({containers:[],items:data.tracks});
  }
}

function addSearchSection(label){
  const h=document.createElement("div");
  h.style.cssText="padding:6px 14px 4px;font-size:10px;color:var(--ink-dim);letter-spacing:.08em;text-transform:uppercase;border-bottom:1px solid var(--border)";
  h.textContent=label;
  $("item-list").appendChild(h);
}

async function playAlbumFromDB(artist,album,albumKey=""){
  if(!curServer)return;
  toast("Loading album…",3000);
  // album_key (folder identity) is preferred for LocalFs so a Various-
  // Artists compilation plays as one album; falls back to (artist,album).
  const kq=albumKey?`&album_key=${enc(albumKey)}`:"";
  const r=await api(`/api/album_tracks?udn=${enc(curServer.udn)}&artist=${enc(artist)}&album=${enc(album)}${kq}`);
  if(!r){toast("Failed to load album");return;}
  const data=await r.json();
  if(!data.tracks||!data.tracks.length){toast("No tracks found for this album");return;}
  const isBook=curServer?.kind==="audiobooks";
  if(isBook){
    // CONTINUE is the default for a book, on EVERY device and entry
    // point (header button, ▶ on a book row, …) — the bookmark lives
    // on the SERVER, per book, not per device. Start-over is the
    // explicit secondary action in the book header.
    const key=albumKey||data.tracks[0]?.album_key||data.tracks[0]?.url||"";
    try{
      const pr=key?await api(`/api/position?album_key=${enc(key)}`):null;
      const pos=pr?(await pr.json()).position:null;
      if(pos&&!pos.finished&&pos.position_sec>1){
        toast(`▶ Resuming · ${fmtSec(pos.position_sec)}`);
        _resumeBook(artist, album, data.tracks, pos);
        return;
      }
    }catch(e){/* fall through to play-from-start */}
  }
  await playTracklist(data.tracks, album, artist, {book:isBook});
}

// POST a queue to a UPnP renderer. Handles the server's 409 "renderer busy"
// response by prompting the user to take over an existing session.
// Returns true on success, false if user declined or request failed.
async function sendRenderQueue(udn, tracks, opts={}){
  const post=(force)=>api("/api/render_queue",{method:"POST",
    headers:{"Content-Type":"application/json"},
    body:JSON.stringify({udn, tracks, force,
      book: !!opts.book, start_at_sec: opts.startAt||0,
      ...(opts.shuffle?{shuffle: opts.shuffle}:{})})});
  let r=await post(false);
  if(!r){toast("Failed to reach renderer");return false;}
  if(r.status===409){
    const d=await r.json().catch(()=>({}));
    const bw=d.busy_with||{};
    const what=bw.title?`"${bw.title}"${bw.artist?" — "+bw.artist:""}`:"another session";
    const rname=renderers[udn]?.name||udn;
    if(!confirm(`${rname} is already playing ${what}.\n\nTake over and replace the current queue?`)){
      return false;
    }
    r=await post(true);
    if(!r){toast("Failed to reach renderer");return false;}
  }
  const d=await r.json().catch(()=>({}));
  if(d.error){toast("Error: "+d.error);return false;}
  // A renderer just went live — promote the state loop to its 1 Hz tier
  // now instead of waiting out an idle-tier tick (_upnpAlive is still
  // false at this point; kickPoll polls first, then sizes the delay).
  bumpPolling();
  return true;
}

// Central function: play a list of track objects via whatever output is selected
// opts.book=true → audiobook queue: never shuffled (chapter order is the
// content), and the browser path saves resume positions while it plays.
async function playTracklist(tracks, title, artist, opts={}){
  _exitRadioMode();   // a normal queue replaces any radio session
  // Apply shuffle before anything else so art/title reflect actual first track.
  // A fair-shuffle batch (opts.shuffle) arrives already ordered by the gateway.
  if(shuffleEnabled && !opts.book && !opts.shuffle) tracks=shuffle(tracks);
  const out=$("output-sel").value;
  const first=tracks[0];

  // Update now-playing panel
  $("np-title").textContent=title||first?.title||"";
  $("np-artist").textContent=artist||first?.artist||"";
  $("np-album").textContent=first?.album||"";
  $("np-meta").textContent=`${tracks.length} tracks`;
  setNpTrack(first||null);
  if(first?.art){$("art").innerHTML=`<img src="${artUrl(first.art,ART_FULL)}" style="width:100%;height:100%;object-fit:cover;border-radius:12px" data-onerr-text="💿">`;}
  else{$("art").textContent="💿";}
  $("player").className="playing is-audio";
  $("btn-pp").textContent="⏸ Pause";
  $("hdr-status").textContent=title||"";
  activeDevice=out;

  if(out==="browser"){
    browserQueue=tracks;browserIdx=0;
    browserQueueIsBook=!!opts.book;
    browserShuffleSrc=opts.shuffle||null;
    _abApplyRate();
    _browserPlayIdx(0);
    toast(opts.shuffle?`🔀 Shuffle — ${tracks.length} least-played tracks`
                      :`▶ Playing ${tracks.length} tracks in browser`);
  } else {
    // UPnP renderer — its queue adds the next batch itself (gateway side)
    browserQueueIsBook=false;browserShuffleSrc=null;
    _abApplyRate();
    const rendUdn=out.replace("upnp:","");
    if(!await sendRenderQueue(rendUdn, tracks,
        {book: !!opts.book, startAt: opts.startAt||0, shuffle: opts.shuffle})) return;
    const rname=renderers[rendUdn]?.name||rendUdn;
    toast(opts.shuffle?`🔀 Shuffle on ${rname} — ${tracks.length} least-played tracks`
                      :`▶ Playing ${tracks.length} tracks on ${rname}`);
  }
}

async function addAlbumToPlaylist(plId,artist,album){
  if(!curServer)return;
  const r=await api(`/api/album_tracks?udn=${enc(curServer.udn)}&artist=${enc(artist)}&album=${enc(album)}`);
  if(!r)return;
  const data=await r.json();
  if(!data.tracks)return;
  let added=0;
  for(const t of data.tracks){
    const params=new URLSearchParams({pl:plId,url:t.url,title:t.title||"",artist:t.artist||"",album:t.album||"",duration:t.duration||"",art:t.art||""});
    const res=await api("/api/playlist/add?"+params.toString(),{method:"POST"});
    if(res){const d=await res.json();if(d.ok&&!d.duplicate)added++;}
  }
  await loadPlaylists();
  const plName=playlists.find(p=>p.id===plId)?.name||plId;
  toast(`✓ Added ${added} tracks to ${plName}`);
}

function renderListAppend(data){
  const list=$("item-list"),all=[...(data.containers||[]),...(data.items||[])];
  // Clear spinner before appending — spinner is set by the caller before the fetch
  if(list.querySelector(".spinner-wrap")) list.innerHTML="";
  all.forEach(item=>{
    const k=regItem(item);
    const div=document.createElement("div");
    const icon=item.type==="container"?"📁":item.type==="video"?"🎬":"🎵";
    const sub=[item.artist,item.album].filter(Boolean).join(" · ");
    div.className="row"+(curItemId===item.id?" active":"");
    const artEl=item.art
      ?`<img class="row-art" src="${artUrl(item.art,ART_THUMB)}" loading="lazy" data-onerr="hide">`
      :`<div class="row-icon">${icon}</div>`;
    const isItem=item.type!=="container";
    div.innerHTML=`${artEl}<div class="row-body"><div class="row-title">${esc(item.title)}</div>${sub?`<div class="row-sub">${esc(sub)}</div>`:""}</div>${item.duration?`<div class="row-dur">${fmtDur(item.duration)}</div>`:""}<div class="row-actions">${isItem?`<button class="icon-btn" data-k="${k}" data-action="fav" title="Add to Favourites">⭐</button><button class="icon-btn" data-k="${k}" data-action="add" title="Add to playlist">＋</button><button class="icon-btn" data-k="${k}" data-action="edit" title="Edit metadata">✏️</button>`:""}<button class="icon-btn" data-k="${k}" data-action="play">▶</button></div>`;
    div.addEventListener("click",e=>{
      const btn=e.target.closest("[data-action]");
      if(btn){
        e.stopPropagation();
        const it=itemRegistry.get(Number(btn.dataset.k));
        if(!it)return;
        if(btn.dataset.action==="fav") addToPlaylist("__favourites__",it);
        else if(btn.dataset.action==="add") showAddToPlaylistForItem(e,it);
        else if(btn.dataset.action==="edit") openEditModal(it);
        else if(btn.dataset.action==="play") startPlay(it,div);
        return;
      }
      if(isItem) startPlay(item,div);
    });
    list.appendChild(div);
  });
}

// ── Playlists panel ───────────────────────────────────────────────
async function loadPlaylists(){
  const r=await api("/api/playlists");if(!r)return;
  playlists=await r.json();
}

async function showPlaylists(){
  await loadPlaylists();
  $("pl-panel-title").textContent="Playlists";
  $("pl-back-btn").style.display="none";
  $("pl-list").style.display="";
  $("pl-tracks").classList.remove("visible");
  $("pl-actions").innerHTML=`<button class="btn" style="font-size:11px;padding:5px 10px" data-act="newPlaylist">+ New playlist</button>`;
  const list=$("pl-list");
  list.innerHTML="";
  // NOTE: the "⭐ Favourite Albums" browse view was removed (2026-06-01) —
  // its (artist, album) entries didn't survive the LocalFs folder-album
  // migration. The ⭐ star on the album header still adds/removes
  // favourites (folder-keyed); they're exposed via UPnP/Subsonic.
  // Synthetic row: internet-radio stations ("📡 Stations").
  const favRadio=document.createElement("div");
  favRadio.id="radio-pl-item";
  favRadio.className="pl-item";
  favRadio.innerHTML=`<div class="pl-item-name">📡 Radio Stations</div><div class="pl-item-count">internet radio</div>`;
  favRadio.addEventListener("click",showRadioStations);
  list.appendChild(favRadio);
  // Synthetic row: videos ("📹 Videos") — the GWMovies library.
  const vidRow=document.createElement("div");
  vidRow.id="videos-pl-item";
  vidRow.className="pl-item";
  vidRow.innerHTML=`<div class="pl-item-name">📹 Videos</div><div class="pl-item-count">movies</div>`;
  vidRow.addEventListener("click",showVideos);
  list.appendChild(vidRow);
  if(!playlists.length){
    const msg=document.createElement("div");
    msg.className="msg";msg.style.padding="12px 20px 20px";
    msg.textContent="No playlists yet";
    list.appendChild(msg);
    return;
  }
  playlists.forEach(pl=>{
    const div=document.createElement("div");
    div.className="pl-item"+(curPlId===pl.id?" active":"");
    div.innerHTML=`<div class="pl-item-name">${esc(pl.name)}</div><div class="pl-item-count">${pl.count} tracks</div>`;
    div.addEventListener("click",()=>openPlaylist(pl.id));
    list.appendChild(div);
  });
}

// (The "⭐ Favourite Albums" right-column browse view + its drill-in
// were removed 2026-06-01 — their (artist, album) entries didn't survive
// the LocalFs folder-album migration. The ⭐ star on the album header
// still toggles favourites; UPnP/Subsonic still expose them.)

// ── Videos ("📹 Videos") ──────────────────────────────────────────
// Browse the GWMovies library + play in a <video> modal. Uses the SAME-ORIGIN
// /video/<id> (mixed-content-safe over HTTPS); the LG TV uses DLNA instead.
function _vidDur(sec){
  sec=parseInt(sec||0,10); if(!sec||sec<0) return "";
  const h=Math.floor(sec/3600), m=Math.floor(sec%3600/60), s=sec%60;
  return h?`${h}:${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")}`
          :`${m}:${String(s).padStart(2,"0")}`;
}

// Videos browse state (2026-07-06): filter box + date/location sort with
// group headers — the video equivalent of the audio letter-bar browse.
let _vidsAll=[], _vidSort="date", _vidQuery="";

// ISO code → full country name for the country SELECTION headers only
// (titles/filenames keep the code). Grouping/sorting still keys on the
// code, matching the DLNA tree's ordering.
function _ccName(cc){
  if(!cc) return "";
  try{
    const n=new Intl.DisplayNames(["en"],{type:"region"}).of(cc);
    return (n&&n!==cc)?n:cc;
  }catch{ return cc; }
}

function _setVidSortUI(){
  const on ="background:var(--raised);color:var(--ink);border:1px solid var(--border);"
           +"border-radius:6px;padding:4px 10px;font-size:12px;cursor:pointer;font-weight:600";
  const off="background:transparent;color:var(--ink-dim);border:1px solid var(--border);"
           +"border-radius:6px;padding:4px 10px;font-size:12px;cursor:pointer";
  const d=$("video-sort-date"), l=$("video-sort-loc"), p=$("video-sort-people");
  if(d) d.style.cssText=_vidSort==="date"?on:off;
  if(l) l.style.cssText=_vidSort==="loc"?on:off;
  // 👤 only lights up when the Immich people sync has tagged something
  const havePeople=(_vidsAll||[]).some(v=>(v.people||[]).length);
  if(p) p.style.cssText=(_vidSort==="people"?on:off)
                        +(havePeople?"":";display:none");
}

async function showVideos(){
  curPlId="__videos__";
  $("pl-panel-title").textContent="📹 Videos";
  $("pl-back-btn").style.display="";
  $("pl-list").style.display="none";
  $("pl-tracks").classList.add("visible");
  $("pl-actions").innerHTML="";
  $("pl-tracks").innerHTML=
    `<div id="video-controls" style="display:flex;gap:6px;padding:6px 6px 0;align-items:center">
       <input id="video-search" type="search" placeholder="🔍 Filter…"
              style="flex:1;min-width:0;background:var(--raised);color:var(--ink);
                     border:1px solid var(--border);border-radius:6px;padding:5px 8px;font-size:13px">
       <button id="video-sort-date">📅 Date</button>
       <button id="video-sort-loc">📍 Location</button>
       <button id="video-sort-people" style="display:none">👤 People</button>
     </div>
     <div id="video-list" style="padding:6px"></div>`;
  _vidSort="date"; _vidQuery="";
  $("video-search").addEventListener("input",e=>{
    _vidQuery=(e.target.value||"").trim().toLowerCase(); renderVideos();
  });
  $("video-sort-date").addEventListener("click",()=>{
    _vidSort="date"; _setVidSortUI(); renderVideos();
  });
  $("video-sort-loc").addEventListener("click",()=>{
    _vidSort="loc"; _setVidSortUI(); renderVideos();
  });
  $("video-sort-people").addEventListener("click",()=>{
    _vidSort="people"; _setVidSortUI(); renderVideos();
  });
  _setVidSortUI();
  let vids=[];
  const r=await api("/api/videos");
  if(r&&r.ok){ try{ vids=await r.json(); }catch{} }
  _vidsAll=vids||[];
  renderVideos();
}

function renderVideos(vidsArg){
  if(vidsArg) _vidsAll=vidsArg;
  const box=$("video-list"); if(!box) return;
  let vids=_vidsAll;
  if(_vidQuery){
    vids=vids.filter(v=>
      (v.title||"").toLowerCase().includes(_vidQuery)||
      (v.location_name||"").toLowerCase().includes(_vidQuery)||
      (v.folder||"").toLowerCase().includes(_vidQuery)||
      (v.people||[]).join(" ").toLowerCase().includes(_vidQuery));
  }
  _setVidSortUI();   // 👤 visibility depends on the loaded videos
  if(!vids||!vids.length){
    box.innerHTML=`<div class="msg" style="padding:16px">No videos found.</div>`;
    return;
  }
  // location mode (2026-07-06 v2): country_location_date_time order —
  // COUNTRY blocks (A-Z, "(no country)" then "(no location)" last),
  // location sub-blocks inside, newest-first within a location. A
  // country-only video (Plan A inferred country, no city) belongs in its
  // country block under a "(no city)" sub-header, sorted last there.
  const _cKey=v=>{
    if(!(v.location_name||"") && !(v.country||"")) return "￿￿"; // (no location) last
    if(!(v.location_name||"")) return v.country;   // country-only → its country
    return (v.country||"") || "￿";                 // (no country) 2nd-last
  };
  // people mode (Plan B): one entry PER (video, person) — a clip with two
  // people appears under both; person-less clips in "(no people)" last.
  let sorted=[...vids];
  if(_vidSort==="people"){
    const ex=[];
    vids.forEach(v=>{
      const ps=(v.people&&v.people.length)?v.people:[null];
      ps.forEach(p=>ex.push({...v,_pgroup:p}));
    });
    ex.sort((a,b)=>{
      if(a._pgroup!==b._pgroup){
        if(a._pgroup===null) return 1;
        if(b._pgroup===null) return -1;
        const c=a._pgroup.localeCompare(b._pgroup,undefined,{sensitivity:"base"});
        if(c) return c;
      }
      return (b.created||"").localeCompare(a.created||"");   // newest within
    });
    sorted=ex;
  } else if(_vidSort==="loc"){
    sorted.sort((a,b)=>{
      const ca=_cKey(a), cb=_cKey(b);
      if(ca!==cb) return ca<cb?-1:1;
      const al=(a.location_name||""), bl=(b.location_name||"");
      if(!al!==!bl) return al?-1:1;                // "(no city)" last in-country
      const c=al.localeCompare(bl,undefined,{sensitivity:"base"});
      if(c) return c;
      return (b.created||"").localeCompare(a.created||"");   // newest within
    });
  } else {
    sorted.sort((a,b)=>(b.created||"").localeCompare(a.created||""));
  }
  box.innerHTML="";
  let lastGroup=null, lastSub=null;
  sorted.forEach(v=>{
    let g, subHdr=null;
    if(_vidSort==="people"){
      g = v._pgroup===null ? "(no people)" : v._pgroup;
    } else if(_vidSort==="loc"){
      const hasLoc=!!(v.location_name||""), hasCc=!!(v.country||"");
      g = (!hasLoc&&!hasCc) ? "(no location)"
                            : (_ccName(v.country||"")||"(no country)");
      subHdr = hasLoc ? v.location_name : (hasCc ? "(no city)" : null);
    } else {
      g = (v.created||"").slice(0,7)||"(no date)";
    }
    if(g!==lastGroup){
      lastGroup=g; lastSub=null;
      const hdr=document.createElement("div");
      hdr.className="video-group";
      hdr.style.cssText="padding:12px 4px 4px;font-size:13px;font-weight:700;"
        +"color:var(--accent,#d90);border-bottom:1px solid var(--border)";
      hdr.textContent=g;
      box.appendChild(hdr);
    }
    if(subHdr!==null&&subHdr!==lastSub){
      lastSub=subHdr;
      const sh=document.createElement("div");
      sh.className="video-subgroup";
      sh.style.cssText="padding:8px 4px 2px 14px;font-size:12px;"
        +"font-weight:600;color:var(--ink-dim)";
      sh.textContent=subHdr;
      box.appendChild(sh);
    }
    const row=document.createElement("div");
    row.className="video-row"; row.dataset.id=v.id;
    row.style.cssText="display:flex;gap:10px;align-items:center;padding:8px;"
      +"border-bottom:1px solid var(--border);cursor:pointer";
    const thumb=v.posterUrl
      ? `<img src="${esc(v.posterUrl)}" loading="lazy" style="width:96px;height:54px;`
        +`object-fit:cover;background:#000;border-radius:4px;flex:none">`
      : `<div style="width:96px;height:54px;display:flex;align-items:center;`
        +`justify-content:center;background:var(--raised);border-radius:4px;flex:none">📹</div>`;
    const sub=[v.folder,_vidDur(v.duration),
               (v.width&&v.height?`${v.width}×${v.height}`:"")].filter(Boolean).join(" · ");
    row.innerHTML=`${thumb}<div style="min-width:0">`
      +`<div style="font-size:13px;color:var(--ink);overflow:hidden;`
      +`text-overflow:ellipsis;white-space:nowrap">${esc(v.title||"")}</div>`
      +`<div style="font-size:11px;color:var(--ink-dim)">${esc(sub)}</div></div>`;
    row.addEventListener("click",()=>playVideo(v));
    box.appendChild(row);
  });
}

let _curVid=null;
function playVideo(v){
  const modal=$("video-modal"), player=$("video-player");
  if(!modal||!player) return;
  _curVid=v;
  $("video-modal-title").textContent="📹 "+(v.title||"Video");
  player.dataset.triedTranscode="0";
  modal.classList.add("open");
  // Containers NO browser <video> supports → transcode immediately (canPlayType
  // is useless — Chromium says "maybe" even for MKV). For mp4/mov/webm, play
  // native first (Safari does HEVC; H.264 plays everywhere); the 'error' handler
  // below falls back to the (seekable) transcode for codecs it can't decode.
  const FORCE_TRANSCODE=["video/x-matroska","video/x-msvideo","video/mp2t"];
  if(FORCE_TRANSCODE.includes((v.mime||"").toLowerCase())){
    player.dataset.triedTranscode="1";
    playTranscoded(v);
  } else {
    _detachHls();
    player.dataset.mode="native";
    player.src=v.playUrl;
    player.play().catch(()=>{});
  }
}

// Seekable transcode via on-demand HLS: Safari plays the .m3u8 natively;
// Chrome/FF use hls.js (MSE). Each ~6s segment is transcoded on demand, so
// seeking just fetches that segment. Falls back to the progressive (non-
// seekable) /video_transcode stream if HLS is unavailable.
function playTranscoded(v){
  const player=$("video-player");
  _detachHls();
  if(v.hlsUrl && player.canPlayType("application/vnd.apple.mpegurl")){
    player.dataset.mode="native-hls";
    player.src=v.hlsUrl;
    player.play().catch(()=>{});
  } else if(v.hlsUrl && window.Hls && window.Hls.isSupported()){
    player.dataset.mode="hls";
    const hls=new Hls({enableWorker:true});
    player._hls=hls;
    hls.loadSource(v.hlsUrl);
    hls.attachMedia(player);
    hls.on(Hls.Events.MANIFEST_PARSED, ()=>player.play().catch(()=>{}));
  } else if(v.transcodeUrl){
    player.dataset.mode="progressive";   // plays, but not seekable
    player.src=v.transcodeUrl;
    player.play().catch(()=>{});
  }
}

function _detachHls(){
  const player=$("video-player");
  if(player && player._hls){ try{ player._hls.destroy(); }catch{} player._hls=null; }
}

function closeVideo(){
  const modal=$("video-modal"), player=$("video-player");
  _detachHls();
  if(player){ player.pause(); player.removeAttribute("src"); player.load(); }
  if(modal) modal.classList.remove("open");
}

// ── Internet radio ("📡 Stations") ───────────────────────────────
const RADIO_GENRES=["Prog","Prog-rock","Jazz","Pop","Rock","Classical"];

// Open the right-column radio view: search box + genre chips + list.
async function showRadioStations(){
  curPlId="__radio__";
  $("pl-panel-title").textContent="📡 Radio Stations";
  $("pl-back-btn").style.display="";
  $("pl-list").style.display="none";
  $("pl-tracks").classList.add("visible");
  $("pl-actions").innerHTML="";
  $("pl-tracks").innerHTML=`
    <div style="padding:8px 10px;display:flex;flex-direction:column;gap:6px;border-bottom:1px solid var(--border)">
      <div style="display:flex;align-items:center;gap:6px">
        <input id="radio-search" type="text" placeholder="🔍 Search stations…" autocomplete="off"
          style="flex:1;background:var(--raised);border:1px solid var(--border);color:var(--ink);font-family:var(--fm);font-size:12px;padding:6px 8px;border-radius:var(--r);outline:none">
        <span id="radio-cap" style="font-size:11px;color:var(--ink-dim);white-space:nowrap"></span>
      </div>
      <div id="radio-genre-chips" style="display:flex;flex-wrap:wrap;gap:4px"></div>
    </div>
    <div id="radio-list"></div>`;
  $("radio-search").addEventListener("input",e=>{
    clearTimeout(_radioSearchTimer);
    const q=e.target.value.trim();
    _radioSearchTimer=setTimeout(()=>radioSearch({q}),350);
  });
  renderGenreChips();
  await renderRadioFavourites();
}

function renderGenreChips(){
  const box=$("radio-genre-chips");
  if(!box) return;
  box.innerHTML="";
  RADIO_GENRES.forEach(g=>{
    const tag=g.toLowerCase();
    const chip=document.createElement("button");
    chip.className="radio-chip";
    chip.dataset.tag=tag;
    chip.dataset.active="0";
    chip.textContent=g;
    chip.style.cssText="font-size:11px;padding:3px 9px;border-radius:11px;cursor:pointer;"
      +"font-family:var(--fm);background:var(--raised);border:1px solid var(--border);color:var(--ink-dim)";
    chip.addEventListener("click",()=>{
      _radioActiveTag=(_radioActiveTag===tag)?"":tag;
      _markActiveChip();
      const inp=$("radio-search"); if(inp) inp.value="";
      if(_radioActiveTag) radioSearch({tag:_radioActiveTag});
      else renderRadioFavourites();
    });
    box.appendChild(chip);
  });
  _markActiveChip();
}

function _markActiveChip(){
  document.querySelectorAll(".radio-chip").forEach(c=>{
    const on=c.dataset.tag===_radioActiveTag;
    c.dataset.active=on?"1":"0";
    c.style.background=on?"var(--amber)":"var(--raised)";
    c.style.color=on?"#000":"var(--ink-dim)";
  });
}

// Search the radio-browser catalogue. q (name) and tag (genre chip)
// combine; with neither set, fall back to the favourites list.
async function radioSearch({q="",tag=""}={}){
  const inp=$("radio-search");
  q   = q   || (inp?inp.value.trim():"");
  tag = tag || _radioActiveTag;
  if(!q && !tag){ renderRadioFavourites(); return; }
  const list=$("radio-list");
  if(list) list.innerHTML='<div class="msg" style="padding:16px">Searching…</div>';
  const params=new URLSearchParams();
  if(q)   params.set("q",q);
  if(tag) params.set("tag",tag);
  const r=await api("/api/radio/search?"+params.toString());
  if(!r){ if(list) list.innerHTML='<div class="msg" style="padding:16px">Search failed.</div>'; return; }
  let stations=[];
  try{ stations=await r.json(); }catch(e){ stations=[]; }
  renderRadioResults(Array.isArray(stations)?stations:[]);
}

async function renderRadioFavourites(){
  const list=$("radio-list");
  if(!list) return;
  showSpinner(list);
  if(radioFavCache===null){
    const r=await api("/api/radio/favourites");
    if(!r){ list.innerHTML='<div class="msg" style="padding:16px">Could not load.</div>'; return; }
    const d=await r.json();
    radioFavCache=d.stations||[];
    if(typeof d.limit==="number") radioFavLimit=d.limit;
  }
  _updateRadioCap();
  list.innerHTML="";
  if(!radioFavCache.length){
    list.innerHTML='<div class="msg" style="padding:16px">No stations yet — search above to add one.</div>';
    return;
  }
  radioFavCache.forEach(st=>list.appendChild(_radioRow(st,true)));
}

function renderRadioResults(stations){
  const list=$("radio-list");
  if(!list) return;
  _updateRadioCap();
  list.innerHTML="";
  if(!stations.length){
    list.innerHTML='<div class="msg" style="padding:16px">No stations found.</div>';
    return;
  }
  stations.forEach(st=>list.appendChild(_radioRow(st,false)));
}

function _radioIsFav(uuid){
  return !!(radioFavCache||[]).find(s=>s.station_uuid===uuid);
}

function _updateRadioCap(){
  const cap=$("radio-cap");
  if(!cap) return;
  const n=(radioFavCache||[]).length;
  cap.textContent=`${n}/${radioFavLimit}`;
  cap.style.color=n>=radioFavLimit?"var(--amber)":"var(--ink-dim)";
}

// One station row. isFav rows carry a ✕ remove; search-result rows
// carry a ☆/★ favourite toggle. The genre tags lead the sub-line.
function _radioRow(st,isFav){
  const div=document.createElement("div");
  div.className="pl-track radio-row";
  div.dataset.uuid=st.station_uuid||"";
  const art=st.favicon
    ? `<img src="${artUrl(st.favicon,ART_THUMB)}" loading="lazy" style="width:32px;height:32px;object-fit:cover;border-radius:3px;flex-shrink:0" data-onerr="hide">`
    : `<div class="row-icon">📻</div>`;
  const genre=(st.tags||"").split(",").map(s=>s.trim()).filter(Boolean).slice(0,2).join(", ");
  const tech=[st.codec,st.bitrate?st.bitrate+"k":"",st.country].filter(Boolean).join(" ");
  const sub=[genre,tech].filter(Boolean).join(" · ");
  const fav=isFav || _radioIsFav(st.station_uuid);
  const ctrl=isFav
    ? `<button class="pl-remove radio-remove" title="Remove station">✕</button>`
    : `<button class="radio-star" data-fav="${fav?1:0}" title="${fav?"Favourited":"Add to favourites"}" style="background:none;border:none;color:var(--amber);font-size:16px;cursor:pointer;padding:0 4px">${fav?"★":"☆"}</button>`;
  div.innerHTML=`${art}<div class="pl-track-body"><div class="pl-track-title">${esc(st.name||"")}</div><div class="pl-track-sub">${esc(sub)}</div></div>${ctrl}`;
  div.querySelector(".pl-track-body").addEventListener("click",()=>playStation(st));
  const star=div.querySelector(".radio-star");
  if(star) star.addEventListener("click",e=>{e.stopPropagation();toggleRadioFav(st,star);});
  const rm=div.querySelector(".radio-remove");
  if(rm) rm.addEventListener("click",e=>{e.stopPropagation();removeRadioFav(st,div);});
  return div;
}

async function toggleRadioFav(st,star){
  if(star.dataset.fav==="1"){
    star.dataset.fav="0";star.textContent="☆";star.title="Add to favourites";
    await removeRadioFav(st,null);
    return;
  }
  // Optimistic flip to ★ — reverts on failure or a full-cap 409.
  star.dataset.fav="1";star.textContent="★";star.title="Favourited";
  const r=await api("/api/radio/favourites/add",{method:"POST",
    headers:{"Content-Type":"application/json"},body:JSON.stringify(st)});
  if(!r||r.status>=500){
    star.dataset.fav="0";star.textContent="☆";toast("Add failed");return;
  }
  if(r.status===409){
    star.dataset.fav="0";star.textContent="☆";
    toast(`Radio favourites full (${radioFavLimit}) — remove one first`);
    return;
  }
  if(Array.isArray(radioFavCache) && !_radioIsFav(st.station_uuid))
    radioFavCache.push(st);
  _updateRadioCap();
  toast(`📡 Added ${st.name}`);
}

async function removeRadioFav(st,rowEl){
  const r=await api("/api/radio/favourites/remove",{method:"POST",
    headers:{"Content-Type":"application/json"},
    body:JSON.stringify({station_uuid:st.station_uuid})});
  if(!r){ toast("Remove failed"); return; }
  if(Array.isArray(radioFavCache))
    radioFavCache=radioFavCache.filter(s=>s.station_uuid!==st.station_uuid);
  _updateRadioCap();
  if(rowEl) rowEl.remove();
  toast(`Removed ${st.name}`);
}

// Play an internet-radio station. Browser output → the /radio_stream
// ICY-de-interleaving proxy; UPnP output → an is_stream track posted
// to the renderer queue (which never auto-advances it).
async function playStation(st){
  currentRadioStation=st;
  const out=$("output-sel").value;
  activeDevice=out;
  $("np-title").textContent=st.name||"Radio";
  $("np-artist").textContent="";   // ICY metadata fills this
  $("np-album").textContent="";
  $("np-meta").textContent="";
  if(st.favicon){
    $("art").innerHTML=`<img src="${artUrl(st.favicon,ART_FULL)}" style="width:100%;height:100%;object-fit:cover;border-radius:12px" data-onerr-text="📻">`;
  } else { $("art").textContent="📻"; }
  $("player").className="playing is-audio is-radio";
  $("btn-pp").textContent="⏸ Pause";
  $("hdr-status").textContent=st.name||"";
  setNpTrack(null);          // hide track-level actions
  _applyRadioLayout(true);
  _updateMiniPlayer({title:st.name,artist:"📻 Radio",art:st.favicon||""});

  if(out==="browser"){
    browserQueue=[];browserIdx=0;browserQueueIsBook=false;_abApplyRate();
    browserAudio.src=`/radio_stream?url=${enc(st.stream_url)}`;
    _playBrowserAudio("radio_station");
    toast(`📡 ${st.name}`);
  } else {
    const rendUdn=out.replace("upnp:","");
    const track={url:st.stream_url,title:st.name,artist:"Radio",
                 album:"",art:st.favicon||"",duration:"",is_stream:true};
    if(await sendRenderQueue(rendUdn,[track]))
      toast(`📡 ${st.name} → ${renderers[rendUdn]?.name||rendUdn}`);
  }
  _startIcyPoll();
}

// Show/hide now-playing chrome for the radio variant. on=false
// restores the normal track layout (#np-actions stays governed by
// setNpTrack()).
function _applyRadioLayout(on){
  const sk=$("seek-section"); if(sk) sk.style.display=on?"none":"";
  const lv=$("np-live");      if(lv) lv.style.display=on?"":"none";
  $("btn-rew").style.display=on?"none":"";
  $("btn-fwd").style.display=on?"none":"";
  if(on) $("np-actions").style.display="none";
}

// Leave radio mode — called by every non-radio play path.
function _exitRadioMode(){
  if(!currentRadioStation && !_icyPollTimer) return;
  currentRadioStation=null;
  _stopIcyPoll();
  _applyRadioLayout(false);
}

function _startIcyPoll(){
  _stopIcyPoll();
  pollIcy();
  _icyPollTimer=setInterval(pollIcy,10000);
}
function _stopIcyPoll(){
  if(_icyPollTimer){ clearInterval(_icyPollTimer); _icyPollTimer=null; }
}
// Poll the current station's "now playing" text into #np-artist.
async function pollIcy(){
  if(!currentRadioStation) return;
  const out=$("output-sel").value;
  const url=(out==="browser")
    ? `/api/radio/nowplaying?stream=${enc(currentRadioStation.stream_url)}`
    : `/api/radio/nowplaying?udn=${enc(out.replace("upnp:",""))}`;
  const r=await api(url);
  if(!r) return;
  let d={};
  try{ d=await r.json(); }catch(e){ return; }
  if(d.title) $("np-artist").textContent=d.title;
}

// ⏮ / ⏭ in radio mode step through the favourites like presets.
async function radioPreset(dir){
  if(!radioFavCache || !radioFavCache.length){
    const r=await api("/api/radio/favourites");
    if(r){ const d=await r.json(); radioFavCache=d.stations||[]; }
  }
  const favs=radioFavCache||[];
  if(!favs.length){ toast("No favourite stations"); return; }
  let idx=favs.findIndex(s=>s.station_uuid===(currentRadioStation||{}).station_uuid);
  idx=((idx<0?0:idx)+dir+favs.length)%favs.length;
  playStation(favs[idx]);
}

async function openPlaylist(plId){
  curPlId=plId;
  const r=await api(`/api/playlist?id=${enc(plId)}`);if(!r)return;
  const pl=await r.json();
  $("pl-panel-title").textContent=pl.name;
  $("pl-back-btn").style.display="";
  $("pl-list").style.display="none";
  $("pl-tracks").classList.add("visible");

  const isFav=plId==="__favourites__";
  $("pl-actions").innerHTML=`
    <button class="btn" style="font-size:11px;padding:5px 10px" data-act="playPlaylist" data-arg="${esc(plId)}">▶ Play</button>
    ${!isFav?`<button class="btn" style="font-size:11px;padding:5px 10px;color:var(--red)" data-act="deletePlaylist" data-arg="${esc(plId)}">🗑 Delete</button>`:""}
  `;

  const tracks=$("pl-tracks");
  tracks.innerHTML="";
  if(!pl.tracks||!pl.tracks.length){tracks.innerHTML='<div class="msg" style="padding:20px">Empty playlist</div>';return;}
  pl.tracks.forEach(t=>{
    const div=document.createElement("div");
    div.className="pl-track";
    const k2=regItem(t);
    div.innerHTML=`${t.art?`<img src="${artUrl(t.art,ART_THUMB)}" loading="lazy" style="width:28px;height:28px;object-fit:cover;border-radius:3px;flex-shrink:0" data-onerr="hide">`:""}<div class="pl-track-body"><div class="pl-track-title">${esc(t.title)}</div><div class="pl-track-sub">${esc([t.artist,t.album].filter(Boolean).join(" · "))}</div></div><button class="pl-remove" title="Remove from playlist">✕</button>`;
    div.querySelector(".pl-track-body").addEventListener("click",()=>startPlayTrack(t));
    // Wire the remove button from JS — using inline onclick with JSON.stringify(url)
    // produced HTML like onclick="…removeFromPlaylist('pl-1',"http://…")" which
    // breaks the attribute parser on the embedded double-quote, so the click
    // silently did nothing.
    div.querySelector(".pl-remove").addEventListener("click",e=>{
      e.stopPropagation();
      removeFromPlaylist(plId, t.url);
    });
    tracks.appendChild(div);
  });
}

async function playPlaylist(plId){
  const r=await api(`/api/playlist?id=${enc(plId)}`);
  if(!r)return;
  const pl=await r.json();
  let tracks=pl.tracks||[];
  if(!tracks.length){toast("Playlist is empty");return;}
  if(shuffleEnabled && await playShuffled({kind:"playlist", id:plId}, pl.name)) return;
  await playTracklist(tracks, pl.name, "");
}

async function newPlaylist(){
  const name=prompt("Playlist name:");
  if(!name)return;
  const r=await api(`/api/playlist/create?name=${enc(name)}`,{method:"POST"});
  if(!r)return;
  await showPlaylists();
  toast(`Created: ${name}`);
}

async function deletePlaylist(plId){
  if(!confirm("Delete this playlist?"))return;
  await api(`/api/playlist/delete?id=${enc(plId)}`,{method:"POST"});
  curPlId=null;showPlaylists();toast("Playlist deleted");
}

async function removeFromPlaylist(plId,url){
  await api(`/api/playlist/remove?pl=${enc(plId)}&url=${enc(url)}`,{method:"POST"});
  openPlaylist(plId);
}

function showFavourites(){
  openPlaylist("__favourites__");
  $("pl-list").style.display="none";
  $("pl-tracks").classList.add("visible");
}

// ── Add-to-playlist dropdown ──────────────────────────────────────
let dropdownEl=null;
function hideDropdown(){if(dropdownEl){dropdownEl.remove();dropdownEl=null;}}
document.addEventListener("click",hideDropdown);

async function showAddToPlaylistForItem(event,item){
  hideDropdown();
  await loadPlaylists(); // always refresh before showing
  const custom=playlists.filter(p=>p.id!=="__favourites__");
  if(!custom.length){toast("No playlists yet — create one in the Playlists tab");return;}
  const el=document.createElement("div");
  el.className="pl-dropdown";
  el.style.top=(event.clientY+4)+"px";
  el.style.left=Math.min(event.clientX,window.innerWidth-200)+"px";
  custom.forEach(pl=>{
    const d=document.createElement("div");
    d.className="pl-dropdown-item";d.textContent=pl.name;
    d.addEventListener("click",e=>{e.stopPropagation();hideDropdown();addToPlaylist(pl.id,item);});
    el.appendChild(d);
  });
  document.body.appendChild(el);dropdownEl=el;
}

async function addToPlaylist(plId,item){
  if(!item||!item.url){toast("Error: no track URL");return;}
  const params=new URLSearchParams({
    pl: plId,
    url: item.url,
    title: item.title||"",
    artist: item.artist||"",
    album: item.album||"",
    duration: item.duration||"",
    art: item.art||""
  });
  const r=await api("/api/playlist/add?"+params.toString(),{method:"POST"});
  if(!r){toast("❌ Network error");return;}
  const data=await r.json();
  await loadPlaylists();
  if(data.ok===false && r.status===404){
    toast("❌ Playlist not found — try reloading");
  } else if(data.duplicate){
    toast("Already in playlist");
  } else {
    const plName=playlists.find(p=>p.id===plId)?.name||plId;
    toast(`✓ Added to ${plName}`);
  }
}

// ── Playback ──────────────────────────────────────────────────────
async function playAlbum(item){
  // Browse-pane album play — fetch track list via UPnP then route through output selector
  toast("Loading album…",3000);
  const r=await api(`/api/browse?udn=${enc(curServer.udn)}&id=${enc(item.id)}`);
  if(!r){toast("Failed to load album");return;}
  const data=await r.json();
  if(data.error){toast("Error: "+data.error);return;}
  const tracks=(data.items||[]).filter(t=>t.type!=="container");
  if(!tracks.length){toast("No tracks found in album");return;}
  await playTracklist(tracks, item.title, item.artist||"");
}

function startPlayTrack(item){
  PLAYER_play(item.url,item.title,item.art,item.type||"audio",item.artist||"",item.album||"");
}

async function startPlay(item,rowEl){
  curItemId=item.id;
  document.querySelectorAll(".row").forEach(r=>r.classList.remove("active"));
  if(rowEl)rowEl.classList.add("active");
  // Audiobooks: tapping a chapter starts THERE (resuming when the bookmark
  // sits in that chapter — see _playBookFromChapter) — but it
  // must still be a BOOK queue (auto-advance to later chapters, and
  // positions keep saving; the old single-track path silently produced
  // sessions that never bookmarked).
  if(curServer?.kind==="audiobooks" && (item.type||"audio")==="audio"){
    _playBookFromChapter(item);
    return;
  }
  PLAYER_play(item.url,item.title,item.art,item.type||"audio",item.artist||"",item.album||"");
}

async function _playBookFromChapter(item){
  const key=item.album_key||"";
  const kq=key?`&album_key=${enc(key)}`:"";
  const r=await api(`/api/album_tracks?udn=${enc(curServer.udn)}&artist=${enc(item.artist||"")}&album=${enc(item.album||"")}${kq}`);
  let tracks=r?((await r.json()).tracks||[]):[];
  let idx=tracks.findIndex(t=>t.url===item.url);
  if(idx<0){ tracks=[item]; idx=0; }   // defensive — play at least the tap
  // Tapping the file your bookmark is in RESUMES it — for every book, not
  // only in a folder of several (2026-11-09: the owner tapped the chapter
  // he had been listening to, and "start here" restarted it AND overwrote
  // the bookmark). "↻ Start over" in the book header is the explicit restart.
  const t=tracks[idx];
  {
    try{
      const pr=await api(`/api/position?album_key=${enc(_abBookKey(t))}`);
      const pos=pr?(await pr.json()).position:null;
      if(pos&&!pos.finished&&pos.url===t.url&&pos.position_sec>1){
        toast(`▶ Resuming · ${fmtSec(pos.position_sec)}`);
        _resumeBook(item.artist||"", item.album||"", tracks, pos);
        return;
      }
    }catch(e){/* fall through to start here */}
  }
  playTracklist(tracks.slice(idx), item.album||"", item.artist||"", {book:true});
}

async function PLAYER_play(url,title,art,mtype,artist,album){
  _exitRadioMode();   // a normal track replaces any radio session
  $("np-title").textContent=title||"";
  $("np-artist").textContent=artist||"";
  $("np-album").textContent=album||"";
  $("np-meta").textContent="";
  if(art){$("art").innerHTML=`<img src="${artUrl(art,ART_FULL)}" style="width:100%;height:100%;object-fit:cover;border-radius:12px" data-onerr-text="🎵">`;}
  else{$("art").textContent=mtype==="video"?"🎬":"🎵";}
  $("btn-pp").textContent="⏸ Pause";
  $("hdr-status").textContent=title||"";
  $("player").className="playing is-"+(mtype);
  setNpTrack({url,title,artist,album,art,mime:""});

  const out=$("output-sel").value;
  activeDevice=out;
  _updateMiniPlayer({title,artist,art});

  if(out==="browser"){
    browserQueue=[{url,title,artist,album,art,mime:""}];browserIdx=0;
    browserQueueIsBook=false;_abApplyRate();
    browserAudio.src=`/stream?url=${enc(url)}`;
    _playBrowserAudio("single_track_send");
    toast("▶ Streaming in browser…");
  } else {
    const rendUdn=out.replace("upnp:","");
    const ok=await sendRenderQueue(rendUdn,[{url,title,artist,art,mime:""}]);
    if(ok) toast(`▶ Sending to ${renderers[rendUdn]?.name||rendUdn}…`);
  }
}

// activeDevice tracks the current output: "browser" or "upnp:<udn>"
let activeDevice="browser";  // default — always available

// Sync activeDevice when user changes output selector
$("output-sel").addEventListener("change",()=>{activeDevice=$("output-sel").value;});

$("btn-pp").addEventListener("click",()=>control({action:"pause"}));
$("btn-stop").addEventListener("click",()=>{control({action:"stop"});resetPlayer();});
$("btn-rew").addEventListener("click",()=>control({action:"seek",value:-30}));
$("btn-fwd").addEventListener("click",()=>control({action:"seek",value:30}));
$("btn-prev").addEventListener("click",()=>{
  if(currentRadioStation) radioPreset(-1); else control({action:"prev"});
});
$("btn-next").addEventListener("click",()=>{
  if(currentRadioStation) radioPreset(1);  else control({action:"next"});
});
$("btn-shuffle").addEventListener("click",()=>{
  shuffleEnabled=!shuffleEnabled;
  localStorage.setItem("dlna_shuffle", shuffleEnabled?"1":"0");
  updateShuffleBtn();
  toast(shuffleEnabled?"🔀 Shuffle ON — next play will be random":"▶ Shuffle OFF — next play will be in order");
});
function updateShuffleBtn(){
  $("btn-shuffle").style.color=shuffleEnabled?"var(--amber)":"";
  $("btn-shuffle").style.borderColor=shuffleEnabled?"var(--amber)":"";
}
updateShuffleBtn();  // initialise visual state (ON by default)

// Play a shuffled grab-bag of tracks from the current server. Exposed on
// the global scope so both the desktop toolbar (#btn-radio) and the
// mobile bottom-nav (#bnav-radio) can call it directly.
async function startRadio(){
  if(!curServer){toast("No server selected");return;}
  toast("📻 Loading radio…", 3000);
  const r=await api(`/api/radio?udn=${enc(curServer.udn)}&limit=100`);
  if(!r){toast("Radio failed");return;}
  const d=await r.json();
  if(!d.tracks||!d.tracks.length){toast("No tracks in library");return;}
  // Radio always shuffles regardless of the shuffle toggle
  const tracks=shuffle(d.tracks);
  await playTracklist(tracks,"📻 Radio","");
  toast(`📻 Radio — ${tracks.length} random tracks`);
}
$("btn-radio").addEventListener("click", startRadio);

// ── Volume slider — RELATIVE TRIM (-5..+5 dB), default 0 ─────────
// Each slider step = 0.5 dB (range -10..+10 in slider units → -5..+5 dB).
// Default 0 means "no change" — tapping the slider can't blast the room.
//
// Slider drags fire `input` ~30+ times/sec, which used to flood the
// renderer's single-threaded SOAP server with SetVolume calls and
// produce audible stair-stepping. We update the on-screen label
// instantly (no perceived lag) but coalesce the actual control() call
// to the LAST value after the user pauses for ≥120 ms — so a drag
// produces one SetVolume, not thirty. Buttons fire immediately because
// each click is one event.
const _TRIM_DEBOUNCE_MS = 120;
let _trimDebounceTimer = null;
function _trimDbFromSlider(){ return parseInt($("vol").value, 10) / 2; }
function _formatTrim(db){ return (db >= 0 ? "+" : "") + db.toFixed(1) + " dB"; }
function _updateTrimLabel(){
  $("vol-label").textContent = _formatTrim(_trimDbFromSlider());
}
function _sendTrimNow(){
  control({action: "trim_db", value: _trimDbFromSlider()});
}
function _sendTrimDebounced(){
  _updateTrimLabel();
  clearTimeout(_trimDebounceTimer);
  _trimDebounceTimer = setTimeout(_sendTrimNow, _TRIM_DEBOUNCE_MS);
}
$("vol").addEventListener("input", _sendTrimDebounced);
// Pointerup / change fires when the user releases the slider — flush
// any pending debounced call so the final value lands without delay.
$("vol").addEventListener("change", () => {
  clearTimeout(_trimDebounceTimer); _sendTrimNow();
});
$("btn-vol-up").addEventListener("click", () => {
  const v = $("vol");
  v.value = Math.min(parseInt(v.max, 10), parseInt(v.value, 10) + 1);
  _updateTrimLabel(); _sendTrimNow();
});
$("btn-vol-down").addEventListener("click", () => {
  const v = $("vol");
  v.value = Math.max(parseInt(v.min, 10), parseInt(v.value, 10) - 1);
  _updateTrimLabel(); _sendTrimNow();
});
async function control(cmd){
  if(activeDevice==="browser"){
    // Handle browser audio locally — no server round-trip needed
    switch(cmd.action){
      case "pause":
        // Held for a missing drive: ▶ retries the held track (and holds
        // again, with the toast, if the drive is still not there).
        if(_libHold && browserAudio.paused){ _browserPlayIdx(_libHold.idx); break; }
        if(browserAudio.paused){
          $("btn-pp").textContent="⏸ Pause";$("mini-pp").textContent="⏸";
          _resumeBrowserAudio("user_pause_toggle");
        }else{_pauseBrowserAudio();$("btn-pp").textContent="▶ Play";$("mini-pp").textContent="▶";}
        break;
      case "stop":
        // removeAttribute, never src="": an empty src resolves to the page's
        // own URL, and every engine answers it with MediaError 4 (2026-11-08).
        _pauseBrowserAudio();browserAudio.removeAttribute("src");browserAudio.load();
        browserQueue=[];browserIdx=0;browserQueueIsBook=false;browserShuffleSrc=null;_playRep=null;_abApplyRate();
        $("btn-pp").textContent="▶ Play";$("mini-pp").textContent="▶";
        break;
      case "next":
        if(browserIdx<browserQueue.length-1){_playRepSkip();browserIdx++;_browserPlayIdx(browserIdx);}
        break;
      case "prev":
        if(browserIdx>0){browserIdx--;_browserPlayIdx(browserIdx);}
        else{browserAudio.currentTime=0;}
        break;
      case "seek":
        browserAudio.currentTime=Math.max(0,browserAudio.currentTime+(cmd.value||0));break;
      case "seek_abs":
        browserAudio.currentTime=Math.max(0,cmd.value||0);break;
      case "trim_db": {
        // Browser audio: linear gain = 10^(trim_db / 20), clamped to
        // [0, 1] (HTML5 audio.volume can't exceed 1, so positive trim
        // just means "no attenuation"). Phone master volume is the
        // user's real ceiling.
        const db = Number(cmd.value) || 0;
        browserAudio.volume = Math.max(0, Math.min(1, Math.pow(10, db / 20)));
        break;
      }
    }
    return;
  }
  const r=await api("/api/control",{method:"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify({...cmd,device:activeDevice})});
  if(r&&!r.ok){
    const d=await r.json().catch(()=>({}));
    toast(d.message||d.error||"The renderer refused");
  }
  // Transport commands change whether the renderer is live — re-read the
  // state at once so the loop lands in the right tier (and the UI updates
  // without waiting for an idle-tier tick).
  bumpPolling();
}

function resetPlayer(){
  _exitRadioMode();
  $("np-title").textContent="Nothing playing";$("np-artist").textContent="";$("np-album").textContent="";$("np-year").textContent="";$("np-credits").textContent="";
  $("np-meta").textContent="Browse or search your library";
  $("art").textContent="🎵";$("btn-pp").textContent="▶ Play";$("player").className="";
  $("seek-fill").style.width="0%";$("seek-thumb").style.left="0%";
  $("t-pos").textContent="0:00";$("t-dur").textContent="0:00";curItemId=null;
}

// ── Time slider — interactive for AUDIOBOOKS only ─────────────────
// Music (browser or Naim) keeps a display-only bar: scrubbing a song
// is an accident there, scrubbing a 40-minute chapter is the feature.
// Pointer events cover mouse AND touch (the old mouse-only handlers
// were dead on the iOS PWA); duration comes from the <audio> element
// (the old handlers read the stale renderer snapshot in browser mode).
const seekTrack=$("seek-track");
function _seekAllowed(){return browserQueueIsBook&&activeDevice==="browser";}
function _seekDur(){return _seekAllowed()?(isNaN(browserAudio.duration)?0:browserAudio.duration):(ps.duration||0);}
function pct(e){const r=seekTrack.getBoundingClientRect();return Math.max(0,Math.min(1,(e.clientX-r.left)/r.width));}
function applyPct(p){$("seek-fill").style.width=(p*100)+"%";$("seek-thumb").style.left=(p*100)+"%";$("t-pos").textContent=fmtSec(p*_seekDur());}
seekTrack.addEventListener("pointerdown",e=>{
  if(!_seekAllowed()||!_seekDur())return;
  seeking=true;seekTrack.classList.add("dragging");
  try{seekTrack.setPointerCapture(e.pointerId);}catch(err){}
  const p=pct(e);applyPct(p);seekTarget=p*_seekDur();
  e.preventDefault();
});
seekTrack.addEventListener("pointermove",e=>{
  if(!seeking)return;
  const p=pct(e);applyPct(p);seekTarget=p*_seekDur();
});
seekTrack.addEventListener("pointerup",()=>{
  if(!seeking)return;
  seeking=false;seekTrack.classList.remove("dragging");
  control({action:"seek_abs",value:seekTarget});
});
seekTrack.addEventListener("pointercancel",()=>{
  seeking=false;seekTrack.classList.remove("dragging");
});
// A completed seek is worth persisting immediately — resuming on the
// phone right after scrubbing on the desktop should land on the new spot.
browserAudio.addEventListener("seeked",()=>{
  if(browserQueueIsBook&&!seeking) _abSavePosition("seek");
});

async function pollState(){
  // Poll the right player depending on active output
  if(activeDevice==="browser"){
    // ── Browser <audio> state (no server poll needed) ─────────
    const paused=browserAudio.paused||browserAudio.ended;
    const pos=browserAudio.currentTime||0;
    const dur=isNaN(browserAudio.duration)?0:browserAudio.duration;
    $("sb-dot").className="sb-dot "+(paused?"paused":"playing");
    $("sb-state").textContent=paused?"paused":"playing";
    $("btn-pp").textContent=paused?"▶ Play":"⏸ Pause";
    if(!seeking&&dur>0){
      const p=(pos/dur)*100;
      $("seek-fill").style.width=p+"%";$("seek-thumb").style.left=p+"%";
      $("t-pos").textContent=fmtSec(pos);$("t-dur").textContent=fmtSec(dur);
    }
    const t=browserQueue[browserIdx];
    if(t) $("sb-uri").textContent=t.title||"—";
    if(dur>0) $("mini-progress").style.width=((pos/dur)*100)+"%";
    return;
  }
  // ── UPnP renderer state (per-renderer; pass UDN so we poll the
  // right queue when multiple renderers have active sessions) ──
  const udn=activeDevice.startsWith("upnp:")?activeDevice.slice(5):"";
  const url="/api/renderer_state"+(udn?"?udn="+encodeURIComponent(udn):"");
  const r=await api(url);if(!r)return;
  const ps=await r.json();
  // Drives the adaptive poll cadence: a live renderer earns the 1 Hz tier,
  // a stopped one drops back to the slow tier (this endpoint costs the
  // gateway two SOAP round-trips to the renderer per call).
  _upnpAlive=!!ps.alive;
  $("sb-dot").className="sb-dot "+(ps.state||"stopped");
  $("sb-state").textContent=ps.state||"stopped";
  $("sb-uri").textContent=ps.media_title||ps.title||"—";
  if(ps.alive){
    $("btn-pp").textContent=ps.paused?"▶ Play":"⏸ Pause";
    // In radio mode the station name + ICY title own the panel — don't
    // let the renderer snapshot clobber them.
    if(!currentRadioStation){
      if(ps.media_title||ps.title){
        $("np-title").textContent=ps.media_title||ps.title||"";
        $("hdr-status").textContent=ps.media_title||ps.title||"";
      }
      if(ps.artist) $("np-artist").textContent=ps.artist;
      if(ps.album)  $("np-album").textContent=ps.album;
      if(ps.queue_len>1)
        $("np-meta").textContent=`Track ${ps.queue_pos} of ${ps.queue_len}`;
      // The renderer advances on its own; npTrack must follow it, or
      // 📜 Lyrics, ℹ️ Artist, ✏️ Edit and ⭐ keep acting on the track the
      // queue STARTED with (playTracklist sets only the first one).
      // The cover follows on the same change, so a playlist doesn't keep
      // track 1's art (an album repaints the same cover — harmless).
      if(ps.uri && (!npTrack || npTrack.url!==ps.uri)){
        setNpTrack({url:ps.uri, title:ps.title||"", artist:ps.artist||"",
                    album:ps.album||"", art:ps.art||"", mime:""});
        if(ps.art){$("art").innerHTML=`<img src="${artUrl(ps.art,ART_FULL)}" style="width:100%;height:100%;object-fit:cover;border-radius:12px" data-onerr-text="💿">`;}
        else{$("art").textContent="💿";}
      }
    }
    if(!seeking&&ps.duration&&ps.position!=null){
      const p=(ps.position/ps.duration)*100;
      $("seek-fill").style.width=p+"%";$("seek-thumb").style.left=p+"%";
      $("t-pos").textContent=fmtSec(ps.position);$("t-dur").textContent=fmtSec(ps.duration);
    }
  } else {
    if($("player").classList.contains("playing")){
      $("player").classList.remove("playing");$("btn-pp").textContent="▶ Play";
    }
  }
}

async function pollIndex(){
  if(!curServer)return;
  const r=await api(`/api/index/status?udn=${enc(curServer.udn)}`);
  if(!r)return;
  const s=await r.json();
  // Only a running rebuild needs 2 s progress updates; idle/done/error is a
  // static line that SSE re-pushes on the next transition (see _POLL_MS).
  _idxRunning = s.status==="running";
  const bar=$("index-bar"),lbl=$("index-label"),pb=$("index-progress-bar");
  // Indexing takes priority — it's a foreground rebuild.
  if(s.status==="running"){
    bar.style.display="";
    const pct=s.total>0?Math.round((s.progress/s.total)*100):0;
    lbl.textContent=`Indexing… ${s.progress}/${s.total} albums · ${s.tracks} tracks`;
    pb.style.background="var(--amber)";pb.style.width=pct+"%";
    return;
  }
  if(s.status==="error"){
    bar.style.display="";
    lbl.textContent=`Index error: ${s.error}`;
    pb.style.background="var(--red)";pb.style.width="100%";
    return;
  }
  // Done, OR idle but a library exists (the LocalFs case: the UPnP-only
  // INDEXER never runs, so status stays 'idle' even though db_tracks>0).
  // Show the library line.
  if(s.status==="done" || (s.db_tracks||0)>0){
    bar.style.display="";
    lbl.textContent=`Library: ${(s.db_tracks||0).toLocaleString()} tracks indexed ✓`;
    pb.style.background="var(--amber)";pb.style.width="100%";
  }
}


async function reindex(){
  if(!curServer)return;
  if(!confirm("Rebuild the full library index? This takes a few minutes."))return;
  await api(`/api/index/rebuild?udn=${enc(curServer.udn)}`,{method:"POST"});
  toast("Rebuilding index…",3000);
}

// ── Polling — paused when tab hidden, throttled when idle ────────
// Timers live in the _timers map next to the _LOOPS table below.

// ── SSE (R2) — instant pushes on top of the polls ───────────────
// The 2.0 ASGI gateway pushes server-sent events on state/index/device
// changes (dlna_events). We treat them as an ACCELERATOR: an event just
// fires the same refresh the interval would, so updates feel instant.
// Polling stays as the fallback — if SSE never connects (stdlib server,
// older browser), nothing is lost. EventSource auto-reconnects on drop.
let _es=null, _sseUp=false;
function initEventSource(){
  if(_es) return;                                   // open once
  if(typeof EventSource==="undefined") return;      // unsupported → polling
  try{
    _es=new EventSource("/api/events");
    _es.onopen=()=>{ _sseUp=true; _rearmPolls(); };
    _es.addEventListener("state",   ()=>kickPoll("state"));
    _es.addEventListener("index",   ()=>kickPoll("index"));
    _es.addEventListener("devices", ()=>{refreshServers();refreshRenderers();});
    _es.addEventListener("libraries", ()=>{refreshLibraries();refreshServers();});
    // A scan changed a library (+1 generation): mark lists stale, refresh counts.
    _es.addEventListener("library", e=>{
      let d={}; try{ d=JSON.parse(e.data); }catch(err){ return; }
      _libraryChanged(d.udn, d.generation); refreshServers();
    });
    // Transient drop — EventSource retries on its own. Until it's back the
    // polls must carry the load again, so drop out of the SSE-backed tier.
    _es.onerror=()=>{ _sseUp=false; _rearmPolls(); };
  }catch(e){ /* SSE is optional; polling carries on */ }
}
function closeEventSource(){
  _sseUp=false;
  if(!_es) return;
  try{ _es.close(); }catch(e){}
  _es=null;
}

// ── Adaptive poll cadence (iOS battery) ─────────────────────────
// The four polls used to run at FIXED 1s/2s/8s/10s regardless of what the
// app was doing. An open-but-idle PWA therefore fired ~2,600 requests/hour
// — ~6,200/hr with a UPnP output selected, where every /api/renderer_state
// costs the gateway two SOAP round-trips to the renderer as well. At better
// than one request per second the iPhone's radio never reaches its low-power
// idle state, which is the "app is open but not playing and the battery still
// drains" report. Nothing about that traffic was useful: the library, the
// device list and the transport state are all STATIC while idle, and SSE
// already pushes every change that does happen.
//
// Cadence now follows what is actually going on:
//   • state      — 1s while audio is genuinely playing, 20s idle.
//   • index      — 2s while a rebuild runs, 60s otherwise.
//   • servers    — 8s until SSE connects, 60s once it's up.
//   • renderers  — 10s until SSE connects, 60s once it's up.
// The slow tiers are a safety net for a missed/dropped event, not the
// primary update path — an SSE push re-arms the affected loop immediately,
// so a state change is still reflected instantly. If SSE never connects
// (older browser, proxy that eats event-streams) every loop falls back to
// its original interval and behaviour is exactly as before.
let _pollingOn=false;
let _idxRunning=false;   // set by pollIndex from the server's status
let _upnpAlive=false;    // set by pollState from the renderer snapshot

// Is a player actually running right now? Only then is a 1 Hz state poll
// worth its radio wake-up. Browser output is answered locally (the <audio>
// element IS the state), so its fast tier costs no network at all — only
// the UPnP tier is a real request, and that one also costs the gateway two
// SOAP round-trips to the renderer.
function _playbackActive(){
  if(activeDevice==="browser")
    return !!(browserAudio.currentSrc && !browserAudio.paused && !browserAudio.ended);
  return _upnpAlive;
}

// `hot()` decides the tier for each loop; `fast` is the pre-existing
// interval, so a hot loop behaves exactly as it always did.
const _LOOPS = {
  state:     {fn:()=>pollState(),        fast: 1000, slow:20000, hot:()=>_playbackActive()},
  // `!curServer` keeps the loop hot through boot: the first pollIndex fires
  // before refreshServers has adopted a source and returns early, so without
  // it the index bar would wait a full slow tick to appear.
  index:     {fn:()=>pollIndex(),        fast: 2000, slow:60000, hot:()=>_idxRunning||!curServer},
  servers:   {fn:()=>{refreshServers();refreshLibraries();}, fast: 8000, slow:60000, hot:()=>!_sseUp},
  renderers: {fn:()=>refreshRenderers(), fast:10000, slow:60000, hot:()=>!_sseUp},
};
const _timers={};

function _armLoop(key){
  clearTimeout(_timers[key]);
  if(!_pollingOn) return;
  const L=_LOOPS[key];
  _timers[key]=setTimeout(()=>_runLoop(key), L.hot() ? L.fast : L.slow);
}

async function _runLoop(key){
  if(!_pollingOn) return;
  // A failed poll must never kill its own loop — that would silently
  // freeze the UI until the next visibility change.
  try{ await _LOOPS[key].fn(); }catch(e){}
  _armLoop(key);      // re-evaluate the tier AFTER the poll refreshed it
}

// Run a loop NOW and re-arm from the fresh result. Arming without polling
// first would size the delay off stale flags (e.g. _upnpAlive is still
// false the instant a queue is posted), so every "something changed"
// caller goes through here rather than _armLoop.
function kickPoll(key){
  if(!_pollingOn) return;
  clearTimeout(_timers[key]);
  _runLoop(key);
}
// Called from every path that starts or stops playback.
function bumpPolling(){ kickPoll("state"); }
// SSE connected/dropped — only the device loops key off _sseUp.
function _rearmPolls(){ _armLoop("servers"); _armLoop("renderers"); }

function startPolling(){
  stopPolling();
  _pollingOn=true;
  // Seed immediately so the UI is correct on first paint — the index bar
  // in particular must render now, not one slow tick from now.
  kickPoll("state"); kickPoll("index");
  _armLoop("servers"); _armLoop("renderers");
  initEventSource();
}
function stopPolling(){
  _pollingOn=false;
  Object.keys(_LOOPS).forEach(k=>clearTimeout(_timers[k]));
}

// Page Visibility API — stop polling when screen locks or tab goes background.
// Cuts iPhone radio wake-ups from ~3600/hr to zero while hidden.
// The SSE stream must close too: its server keepalive frames would
// otherwise keep the iPhone radio out of low-power state for an entire
// locked-screen listening session (SSE is a UI accelerator — worthless
// with the screen off). Same for the radio-mode ICY poll.
document.addEventListener("visibilitychange", ()=>{
  if(document.hidden){
    stopPolling();
    closeEventSource();
    _stopIcyPoll();
  } else {
    startPolling();               // seeds state+index, re-opens SSE
    refreshRenderers();
    if(currentRadioStation) _startIcyPoll();
  }
});

// ── Audio interruption recovery (phone calls, Siri, other apps) ──
// When iOS interrupts audio (call, Siri), it may resume a different
// audio session on end (podcast app, etc). Reassert our MediaSession
// when audio pauses unexpectedly so iOS knows we own the session.
//
// playbackState is driven off the <audio> element's own play/pause events
// (the single source of truth — so it's correct no matter what triggered the
// change: a tap, autoplay, a queue advance, or a phone-call interruption).
// A correct playbackState is what makes CarPlay / the lock screen show the
// right control and reliably deliver the PLAY command back to us — i.e. a
// dependable ONE-TAP resume after a call. (iOS forbids a backgrounded web
// page from resuming audio without that user gesture, so hands-free auto-
// resume isn't achievable here; keeping the state correct is.)
browserAudio.addEventListener("pause", ()=>{
  if("mediaSession" in navigator && !browserAudio.ended){
    navigator.mediaSession.playbackState="paused";
  }
  // `#player.playing.is-audio .art` is an 8 s infinite rotation. Nothing
  // used to take `playing` off in browser output (pollState only clears it
  // on the UPnP branch), so pausing left a full-size album cover spinning
  // at display refresh rate FOREVER — a compositor/GPU wake every frame for
  // as long as the app stayed open. That is the single biggest non-network
  // idle drain on iOS. Drive the class off the element's own play/pause
  // events, the same single-source-of-truth as MediaSession.playbackState.
  if(activeDevice==="browser") $("player").classList.remove("playing");
  bumpPolling();          // idle now → let the state loop drop to slow tier
  setTimeout(()=>{
    if(browserAudio.paused && activeDevice==="browser" &&
       browserQueue.length && !browserAudio.ended){
      const t=browserQueue[browserIdx];
      if(t) _updateMediaSession(t, browserIdx);
    }
  }, 800);
});

// Reassert on resume too — locks in our session after interruption ends
browserAudio.addEventListener("play", ()=>{
  if("mediaSession" in navigator) navigator.mediaSession.playbackState="playing";
  // Restore the vinyl spin the pause handler took off (see above).
  if(activeDevice==="browser") $("player").classList.add("playing");
  bumpPolling();          // playing again → 1 Hz seek-bar updates
  const t=browserQueue[browserIdx];
  if(t && activeDevice==="browser") _updateMediaSession(t, browserIdx);
});

// ── Init ──────────────────────────────────────────────────────────
// Version badge — lets a side-by-side 1.x / 2.0 instance be told apart.
// Defensive: any failure (older 1.x with no /api/version) just leaves it blank.
api("/api/version").then(async r=>{try{if(r&&r.ok){const j=await r.json();const el=$("app-version");if(el&&j&&j.version)el.textContent="v"+j.version;}}catch{}});
refreshServers();
// Before the first poll tick, not 8 s into it: if a drive is missing,
// that is the first thing a person needs to be told, not the last.
refreshLibraries();
refreshRenderers();
loadPlaylists().then(showPlaylists);
startPolling();

// Land on Browse. Until a nav button was tapped the body carried NO m-*
// class, and the phone stylesheet only hides a pane when one is present —
// so a fresh load stacked the whole playlist panel underneath the browse
// list, below the fold, for no reason. Deferred one tick so the bottom nav
// has been laid out (mobileTab no-ops while it is display:none, which is
// exactly how this stays desktop- and tablet-safe).
setTimeout(()=>mobileTab("browse"), 0);

// Rebuild the output selector with browser + UPnP renderers
function rebuildOutputSel(upnpData){
  const out=$("output-sel");
  const prev=out.value;
  let html=`<option value="browser">📱 Browser</option>`;
  if(upnpData){
    upnpData.forEach(rd=>{
      html+=`<option value="upnp:${esc(rd.udn)}">📡 ${esc(rd.name)}</option>`;
    });
  }
  if(out.innerHTML!==html) out.innerHTML=html;   // see rebuildSourceSel
  if(prev&&out.querySelector(`option[value="${prev}"]`)) out.value=prev;
  else out.value="browser";
  activeDevice=out.value;
}

// ── Edit metadata modal ───────────────────────────────────────────
let _editTrack = null;   // track object currently being edited
let _editLoose = null;   // the 📂 file being edited (hints, suggestion), else null

async function openEditModal(track, loose=null){
  if(!track || !track.url){ toast("No track to edit"); return; }
  _editTrack = track;
  _editLoose = loose;
  _renderLooseBox();
  $("edit-title").value  = track.title  || "";
  $("edit-artist").value = track.artist || "";
  $("edit-album").value  = track.album  || "";
  $("edit-genre").value  = track.genre  || "";
  // Year isn't carried on the track object — fetch the current
  // override from /api/track_meta. Prefill with the MB-original
  // year if present, else file-tag year, else blank. Cache the
  // prefill on the track so the save handler can tell whether the
  // user actually changed it.
  $("edit-year").value = "";
  track._editPrefillYear = null;
  try{
    const r = await fetch(`/api/track_meta?url=${enc(track.url)}`);
    if(r.ok){
      const m = await r.json();
      const y = m.year_original || m.year || null;
      $("edit-year").value = y ? String(y) : "";
      track._editPrefillYear = y;
    }
  }catch(e){ /* best effort prefill */ }
  await _prefillBookLanguage(track);
  $("edit-modal-sub").textContent =
    "Changes saved to library immediately. File tags written if path is known.";
  $("edit-modal").classList.add("open");
  // Focus title field
  setTimeout(()=>$("edit-title").focus(), 120);
}

// The book-language field. Shown only for a chapter of a folder book —
// the server decides that from the URL. "Auto" ('') hands the book back
// to detection; any other choice is stored as `manual`, which always
// wins. Guarded: an old cached index.html has no field (see bindClick).
const BOOK_LANGS = ["en","nl","de","fr","es","it"];

async function _prefillBookLanguage(track){
  const field = $("edit-lang-field"), sel = $("edit-lang");
  track._editPrefillLang = undefined;
  if(!field || !sel) return;
  field.hidden = true;
  let d = null;
  try{
    const r = await fetch(`/api/book_language?url=${enc(track.url)}`);
    if(r.ok) d = await r.json();
  }catch(e){ /* best effort: no field */ }
  if(!d || !d.book) return;
  const auto = d.source==="tag" ? `from tag: ${langName(d.language)}`
             : d.detected ? `detected: ${langName(d.detected)}`
             : "not detected";
  const codes = [...BOOK_LANGS];
  if(d.source==="manual" && !codes.includes(d.language)) codes.push(d.language);
  sel.innerHTML = `<option value="">Auto — ${esc(auto)}</option>` +
    codes.map(c=>`<option value="${esc(c)}">${esc(langName(c))}</option>`).join("");
  const cur = d.source==="manual" ? d.language : "";
  sel.value = cur;
  track._editPrefillLang = cur;
  field.hidden = false;
}

$("edit-cancel").addEventListener("click", ()=>$("edit-modal").classList.remove("open"));
$("edit-modal").addEventListener("click", e=>{
  if(e.target===$("edit-modal")) $("edit-modal").classList.remove("open");
});
// Save on Enter in any field
["edit-title","edit-artist","edit-album","edit-genre","edit-year"].forEach(id=>{
  $(id).addEventListener("keydown", e=>{ if(e.key==="Enter") $("edit-save").click(); });
});

$("edit-save").addEventListener("click", ()=>_saveEdit(false));
bindClick("edit-save-next", ()=>_saveEdit(true));
bindClick("edit-suggest", _useLooseSuggestion);

async function _saveEdit(goNext){
  if(!_editTrack) return;
  // Parse year — must be a 4-digit int in [1900, 2100] if present.
  const yearRaw = $("edit-year").value.trim();
  let yearVal = null;
  if(yearRaw){
    const n = parseInt(yearRaw, 10);
    if(!Number.isFinite(n) || n < 1900 || n > 2100){
      toast("Year must be between 1900 and 2100");
      return;
    }
    yearVal = n;
  }
  const body = {
    url:    _editTrack.url,
    title:  $("edit-title").value.trim()  || null,
    artist: $("edit-artist").value.trim() || null,
    album:  $("edit-album").value.trim()  || null,
    genre:  $("edit-genre").value.trim()  || null,
    year:   yearVal,
  };
  // Only send changed fields (only year is compared against the
  // form's prefilled value; everything else compares against the
  // in-memory track object).
  const changed = {};
  if(body.title  !== (_editTrack.title  ||null)) changed.title  = body.title;
  if(body.artist !== (_editTrack.artist ||null)) changed.artist = body.artist;
  if(body.album  !== (_editTrack.album  ||null)) changed.album  = body.album;
  if(body.genre  !== (_editTrack.genre  ||null)) changed.genre  = body.genre;
  // Year: send when the user typed a value different from the
  // prefilled one (or cleared a previously-set value).
  const prefilledYear = _editTrack._editPrefillYear ?? null;
  if(body.year !== prefilledYear) changed.year = body.year;
  const langSel = $("edit-lang");
  const langPrefill = _editTrack._editPrefillLang;
  const newLang = (langSel && langPrefill !== undefined) ? langSel.value : langPrefill;
  if(newLang !== langPrefill){
    const lr = await api("/api/book_language", {method:"POST",
      headers:{"Content-Type":"application/json"},
      body: JSON.stringify({url:_editTrack.url, language:newLang})});
    const ld = lr ? await lr.json() : {error:"save failed"};
    if(ld.error){ toast("Language: "+ld.error); return; }
    _editTrack._editPrefillLang = newLang;
  }
  if(!Object.keys(changed).length){
    $("edit-modal").classList.remove("open");
    if(newLang !== langPrefill) toast("✓ Language saved", 2400);
    if(_editLoose && goNext) await _looseAfterSave(true);
    return;
  }
  changed.url = _editTrack.url;
  const r = await api("/api/edit_track", {method:"POST",
    headers:{"Content-Type":"application/json"},
    body: JSON.stringify(changed)});
  if(!r){ toast("Save failed"); return; }
  const d = await r.json();
  if(d.error){ toast("Error: "+d.error); return; }
  // Our own edit: the lists we open next must be fresh, but the
  // "Library updated" bar is for changes made elsewhere — note the
  // generation the edit produced so its `library` event is not news.
  if(d.changed && curServer && typeof d.generation==="number"){
    _libGen[curServer.udn] = Math.max(_libGen[curServer.udn]??0, d.generation);
    _dropBrowseCache();
  }
  // Update in-memory track object so UI reflects change immediately
  Object.assign(_editTrack, changed);
  $("edit-modal").classList.remove("open");
  toast("✓ Saved to library", 2400);
  // Update now-playing panel if this is the current track
  if(npTrack && npTrack.url===_editTrack.url){
    Object.assign(npTrack, changed);
    if(changed.title)  $("np-title").textContent  = changed.title;
    if(changed.artist) $("np-artist").textContent = changed.artist;
    if(changed.album)  $("np-album").textContent  = changed.album;
    if("year" in changed) _renderNpMeta(npTrack.url);   // refetch + redraw
  }
  if(_editLoose) await _looseAfterSave(goNext);
}

// ── Now-playing ⭐ and ＋ buttons ─────────────────────────────────
$("np-btn-fav").addEventListener("click",()=>{
  if(!npTrack){toast("Nothing playing");return;}
  addToPlaylist("__favourites__", npTrack);
});
$("np-btn-edit").addEventListener("click",()=>{
  if(!npTrack){toast("Nothing playing");return;}
  openEditModal(npTrack);
});
$("np-btn-add").addEventListener("click",(e)=>{
  if(!npTrack){toast("Nothing playing");return;}
  showAddToPlaylistForItem(e, npTrack);
});

// ── Lyrics modal ──────────────────────────────────────────────────
// Bind a click handler that TOLERATES a missing element.
//
// `$("id").addEventListener(...)` at top level throws when the element
// isn't there, and because this file is one long script that kills
// every line below it — the app never initialises and the user sees
// the full chrome with no content. That is not hypothetical: it is
// what a half-updated Service Worker cache produces, an OLD
// index.html paired with a NEW app.js, and it happened on 2026-09-21
// the first time a button was added here.
//
// A missing button is a cosmetic loss; a dead app.js is the whole
// application. So new controls bind through this.
function bindClick(id, handler){
  const el = $(id);
  if(!el){ console.warn("bindClick: no #" + id + " in this document"); return false; }
  el.addEventListener("click", handler);
  return true;
}

// ── ℹ️ Artist panel ───────────────────────────────────────────────
// One /api/artist_info request; the server has already resolved the
// line-up for the track's year and labelled it, so nothing here
// decides anything — it renders.
//
// The two labels are NOT interchangeable: "credited on this recording"
// is what MusicBrainz says about this take, "line-up in 1975" is
// inferred from membership date ranges. Presenting a guess in a fact's
// voice is the thing dlna_artist_infer exists to avoid, so the tier
// comes from the server and is never derived here.
function _artistBlock(label, inner, tier){
  const t = tier ? ` <span class="tier ${tier==="credits"?"t-fact":"t-inf"}">`
                   + esc(tier==="credits"?"from credits":"inferred") + `</span>` : "";
  return `<div class="ab"><p class="ab-label">${esc(label)}${t}</p>${inner}</div>`;
}

function _renderArtist(d){
  const P = [];
  // A band has no date of birth — mb_type decides the labels.
  const isGroup = (d.mb_type || "").toLowerCase() === "group";
  const life = [];
  if(d.born) life.push(`<div class="ab-fact"><dt>${isGroup?"Formed":"Born"}</dt>`
      + `<dd>${esc(d.born)}${d.birth_place?" · "+esc(d.birth_place):""}</dd></div>`);
  if(d.died) life.push(`<div class="ab-fact"><dt>${isGroup?"Ended":"Died"}</dt>`
      + `<dd>${esc(d.died)}</dd></div>`);
  const chips = (d.genres||[]).map(g=>`<span class="chip">${esc(g)}</span>`).join("");
  if(life.length || chips){
    P.push(`<div class="ab-ident">`
      + (d.image_url ? `<img class="ab-photo" loading="lazy" src="${esc(artUrl(d.image_url, ART_THUMB))}" alt="">` : "")
      + `<div class="ab-facts"><dl>${life.join("")}</dl>`
      + (chips?`<div class="ab-chips">${chips}</div>`:"") + `</div></div>`);
  }
  // Bio and its link travel together: the text is CC BY-SA and the
  // link IS the attribution. The server never sends one without the
  // other, and this never renders one without the other.
  if(d.bio && d.bio_url){
    P.push(`<p class="ab-bio">${esc(d.bio)}`
      + `<span class="ab-attrib">From Wikipedia, `
      + `<a href="${esc(d.bio_url)}" target="_blank" rel="noopener">`
      + `${esc(d.artist)}</a> · CC BY-SA</span></p>`);
  }
  if((d.lineup||[]).length){
    const rows = d.lineup.map(m=>`<div class="ab-mem"><b>${esc(m.name)}</b>`
      + `<span>${esc(m.instruments||"")}</span></div>`).join("");
    const label = d.lineup_tier === "credits"
      ? "Credited on this recording"
      : "Line-up in " + (d.lineup_year || "");
    P.push(_artistBlock(label, `<div class="ab-lineup">${rows}</div>`, d.lineup_tier));
  }
  if((d.top_tracks||[]).length){
    P.push(_artistBlock("Best known for",
      `<ul class="ab-pills">` + d.top_tracks.map(t=>`<li>${esc(t)}</li>`).join("") + `</ul>`, ""));
  }
  if((d.also_in||[]).length){
    P.push(_artistBlock("Also played in",
      `<ul class="ab-pills">` + d.also_in.map(t=>`<li>${esc(t)}</li>`).join("") + `</ul>`, ""));
  }
  if(d.track_count){
    P.push(`<p class="ab-lib"><b>${d.track_count}</b> track`
      + (d.track_count===1?"":"s") + ` in your library</p>`);
  }
  return P.join("");
}

bindClick("np-btn-artist", async ()=>{
  if(!npTrack || !npTrack.artist){ toast("Nothing playing"); return; }
  const overlay = $("artist-modal"), body = $("artist-body");
  $("artist-modal-title").textContent = "ℹ️ " + npTrack.artist;
  $("artist-modal-sub").textContent = npTrack.title || "";
  body.innerHTML = '<p class="ab-lib">Loading…</p>';
  overlay.classList.add("open");
  let q = "/api/artist_info?artist=" + encodeURIComponent(npTrack.artist);
  if(npTrack.year) q += "&year=" + encodeURIComponent(npTrack.year);
  let r, d;
  try { r = await api(q); } catch(e){ r = null; }
  if(!r){ body.innerHTML = '<p class="ab-lib">Error contacting gateway.</p>'; return; }
  if(r.status === 404){
    body.innerHTML = '<p class="ab-lib">No information for this artist yet.</p>';
    return;
  }
  try { d = await r.json(); } catch(e){
    body.innerHTML = '<p class="ab-lib">Bad response.</p>'; return; }
  $("artist-modal-sub").textContent = d.disambiguation || npTrack.title || "";
  body.innerHTML = _renderArtist(d);
});
bindClick("artist-close", ()=> $("artist-modal").classList.remove("open"));

$("np-btn-lyrics").addEventListener("click", async ()=>{
  if(!npTrack || !npTrack.url){ toast("Nothing playing"); return; }
  const overlay = $("lyrics-modal");
  const body    = $("lyrics-body");
  const sub     = $("lyrics-modal-sub");
  sub.textContent = `${npTrack.title || ""}${npTrack.artist ? " — " + npTrack.artist : ""}`;
  body.textContent = "Loading…";
  overlay.classList.add("open");
  let r;
  try { r = await api("/api/lyrics?url=" + encodeURIComponent(npTrack.url)); }
  catch(e){ body.textContent = "Error contacting gateway."; return; }
  if(!r){ body.textContent = "Error contacting gateway."; return; }
  let d;
  try { d = await r.json(); } catch(e){ body.textContent = "Bad response."; return; }
  if(d.error && d.source !== "notfound"){
    body.textContent = "Could not fetch lyrics: " + d.error;
    return;
  }
  if(d.source === "notfound" || (!d.plain && !d.synced)){
    body.textContent = "No lyrics found for this track.";
    return;
  }
  // Prefer plain text for v1; if only synced (LRC) is available, strip
  // the [mm:ss.xx] timestamps for readable display.
  let text = d.plain;
  if(!text && d.synced){
    text = d.synced.replace(/\[\d+:\d+(?:\.\d+)?\]\s?/g, "");
  }
  body.textContent = text || "(empty)";
  body.scrollTop = 0;
});
$("lyrics-close").addEventListener("click", ()=>$("lyrics-modal").classList.remove("open"));
$("lyrics-modal").addEventListener("click", e=>{
  if(e.target===$("lyrics-modal")) $("lyrics-modal").classList.remove("open");
});
$("video-close").addEventListener("click", closeVideo);
$("video-modal").addEventListener("click", e=>{ if(e.target===$("video-modal")) closeVideo(); });
// Native playback failed (e.g. HEVC in Chrome/FF that canPlayType mis-claimed)
// → fall back once to the same-origin transcode stream (H.264/AAC).
$("video-player").addEventListener("error", ()=>{
  const p=$("video-player");
  if(_curVid && p.dataset.triedTranscode!=="1"){
    p.dataset.triedTranscode="1";
    playTranscoded(_curVid);
    toast("Converting for your browser…");
  }
});

// Initialise output selector on first load
rebuildOutputSel(null);

// ── Service Worker registration ──────────────────────────────────
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js')
    .then(reg => {
      setInterval(() => reg.update(), 30 * 60 * 1000);
    })
    .catch(err => console.warn('SW registration failed:', err));
}