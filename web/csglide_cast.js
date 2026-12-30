import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

/* Printed once when the file loads: tells you at a glance, in the F12
 * console, which build the browser is actually running (cache or not). */
const H3_STUDIO_UI_BUILD = "2026-11-11b - Save and Load: dialog first, writes cannot hang, never silent (issue 44)";
console.log(`[H3 Studio] UI build ${H3_STUDIO_UI_BUILD}`);

/* =========================================================================
 * H3 Studio — UI
 *
 * Two model families, one node. The accent colour IS the family indicator:
 *   blue  = fl2va  (first / last keyframes)
 *   green = ref2va (9 images, 3 videos, 3 audio)
 * Mismatched weights run fine and produce nonsense, so the node shouts which
 * family it is currently asking for.
 * ====================================================================== */

const NODE_ID = "CSGlideCastCS";

/* -- file dialogs -------------------------------------------------------
 * Chromium allows exactly one file picker per window and rejects the next
 * with NotAllowedError "File picker already active". The flag is supposed
 * to clear when the first one settles; under Comfy Desktop it has been seen
 * to stick, and from then on every dialog in the session throws - reported
 * as "after the first save you cannot save again without restarting
 * ComfyUI". Two guards, because we cannot fix Electron from here:
 *   - never ask for a second picker ourselves while one is open
 *   - treat the error as "no dialog available" rather than as a failed
 *     save, so the caller downloads the file instead. A save that lands in
 *     the downloads folder is a worse save. A save that throws is no save.
 */
let pickerBusy = false;

/* Issue 44 (Windows 11): once the modern dialog has failed - refused, or
 * thrown anything that is not the user pressing Cancel - it tends to keep
 * failing for the rest of the session. So the first failure switches H3
 * Studio to the classic routes until the page is reloaded: the browser's
 * plain file chooser for Load, a download plus a message for Save. */
let nativePickerBroken = false;

function markPickerBroken(e, what) {
  if (!nativePickerBroken) {
    console.warn(`[H3 Studio] the ${what} dialog failed, using the classic file `
               + "chooser and downloads for the rest of this session", e);
  }
  nativePickerBroken = true;
}

const canSavePicker = () => !!window.showSaveFilePicker && !nativePickerBroken;
const canOpenPicker = () => !!window.showOpenFilePicker && !nativePickerBroken;

/* A save that had to go to the downloads folder says so, every time: a save
 * that lands somewhere you did not choose, without a word, reads as no save.
 * The long explanation once per session, a one-liner after that. */
let downloadNoticeShown = false;
function downloadInstead(blob, suggested, what, reason) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = suggested;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  if (reason) {
    /* the dialog worked but the write did not - say exactly what failed */
    alert(`H3 Studio: ${reason}, so the ${what} was downloaded as \u201c${suggested}\u201d `
        + "to your usual downloads folder instead.");
  } else if (!downloadNoticeShown) {
    downloadNoticeShown = true;
    alert(`H3 Studio: the save dialog is not working in this browser session, so the ${what} `
        + `was downloaded as \u201c${suggested}\u201d to your usual downloads folder.\n\n`
        + "Until you reload the page, saves go there directly. To load it back, "
        + "click Load and pick it from the downloads folder.");
  } else {
    alert(`H3 Studio: ${what} saved to your downloads folder as \u201c${suggested}\u201d.`);
  }
}

async function withPicker(fn) {
  if (pickerBusy) {
    const e = new Error("a file dialog is already open");
    e.name = "NotAllowedError";
    throw e;
  }
  pickerBusy = true;
  try {
    return await fn();
  } finally {
    pickerBusy = false;
  }
}
/* -- writes and reads that cannot hang (issue 44) -----------------------
 * Chrome writes to a temporary file and only moves it into place on
 * close(), after a Safe Browsing / antivirus pass. With Defender's
 * Controlled Folder Access or a slow scan that close() can sit there for
 * good, and the toolbar was disabled for exactly as long as the wait. Every
 * write now has a time budget; past it the file is downloaded instead and
 * the toolbar comes back. */
function withTimeout(promise, ms, what) {
  let timer = 0;
  const gate = new Promise((_, rej) => {
    timer = setTimeout(() => {
      const e = new Error(`${what} did not finish in ${Math.round(ms / 1000)}s`);
      e.name = "TimeoutError";
      rej(e);
    }, ms);
  });
  return Promise.race([promise, gate]).finally(() => clearTimeout(timer));
}

/* 45s, plus time for the size at a slow 4 MB/s: a multi-GB pack on a hard
 * disk is allowed to take minutes, a 40 kB preset is not. */
const writeBudgetMs = (blob) => 45000 + Math.round((blob.size / (4 * 1048576)) * 1000);

async function writeHandle(handle, blob) {
  let w = null, dead = false;
  const job = (async () => {
    w = await handle.createWritable();
    if (dead) { try { await w.abort(); } catch (_) {} return; }
    await w.write(blob);
    await w.close();
  })();
  try {
    await withTimeout(job, writeBudgetMs(blob), `writing ${handle.name}`);
  } catch (e) {
    /* given up on: a write that wakes up later must not land a second copy
       next to the download */
    dead = true;
    if (w) { try { Promise.resolve(w.abort()).catch(() => {}); } catch (_) {} }
    throw e;
  }
}

/* Asked while the click is still fresh. A handle that came from Load is
 * read-only until the user agrees, and one from earlier can have lost its
 * permission. */
async function canWrite(handle) {
  try {
    if (!handle.queryPermission) return true;
    if ((await handle.queryPermission({ mode: "readwrite" })) === "granted") return true;
    return (await handle.requestPermission({ mode: "readwrite" })) === "granted";
  } catch (e) {
    return false;
  }
}

const whyText = (e) => (e && (e.message || e.name)) ? String(e.message || e.name) : "unknown error";

/* One read per picked file, shared by whoever needs it: Load looks inside
 * the file to tell a clip from a project, then hands the SAME file to the
 * loader, which used to read it all over again. One retry, because a file
 * the antivirus is still holding fails with NotReadableError and is fine a
 * moment later. */
const fileBytesCache = new WeakMap();
function fileBytes(file) {
  let job = fileBytesCache.get(file);
  if (!job) {
    job = (async () => {
      try { return await file.arrayBuffer(); }
      catch (e) {
        await new Promise((r) => setTimeout(r, 400));
        return await file.arrayBuffer();
      }
    })();
    fileBytesCache.set(file, job);
    job.catch(() => fileBytesCache.delete(file));
  }
  return job;
}
const fileText = async (file) => new TextDecoder().decode(await fileBytes(file));

const ASSET_SUBFOLDER = "cglide";
const FPS = 24;
const MAX_IMAGES = 9, MAX_VIDEOS = 3, MAX_AUDIOS = 3;

/* File-dialog filters. "video/*" alone is NOT enough: the browser builds that
 * filter from the OS MIME registry, and Windows registers .mkv as
 * video/x-matroska, which Chrome does not fold into video/*. The result is an
 * mkv that drag-drops into a slot perfectly but is greyed out in the picker --
 * and mkv is exactly what an H.265 render lands in. Extensions are listed
 * alongside the wildcard so both routes agree on what the slot accepts. */
const ACCEPT_VIDEO = "video/*,.mkv,.mp4,.m4v,.mov,.webm,.avi,.mpg,.mpeg,"
                   + ".ts,.mts,.m2ts,.wmv,.flv,.ogv,.3gp";
const ACCEPT_AUDIO = "audio/*,.wav,.mp3,.flac,.m4a,.aac,.ogg,.oga,.opus,"
                   + ".aif,.aiff,.wma";
const ACCEPT_IMAGE = "image/*,.png,.jpg,.jpeg,.webp,.avif,.bmp,.tif,.tiff";

/* Same problem read from the other end: a file the OS has no MIME type for
 * arrives with an empty type, so the MIME test alone cannot say what it is.
 * Used as a fallback by fileKind(). */
const EXT_KIND = {
  mkv: "video", mp4: "video", m4v: "video", mov: "video", webm: "video",
  avi: "video", mpg: "video", mpeg: "video", ts: "video", mts: "video",
  m2ts: "video", wmv: "video", flv: "video", ogv: "video", "3gp": "video",
  wav: "audio", mp3: "audio", flac: "audio", m4a: "audio", aac: "audio",
  ogg: "audio", oga: "audio", opus: "audio", aif: "audio", aiff: "audio",
  wma: "audio",
  png: "image", jpg: "image", jpeg: "image", webp: "image", avif: "image",
  bmp: "image", tif: "image", tiff: "image", gif: "image",
};

/* Ratio families. The first size in each ladder is the canvas H3's own
 * adapt_canvas() would pick; everything below it holds the same aspect on a
 * shorter edge, every axis a multiple of 32.
 *
 * `extra` holds hand-picked sizes the generated ladder never reaches, because
 * their short edge is not on SHORT_EDGES or their aspect sits slightly off the
 * family's. They are merged into the ladder and sorted by area with the rest.
 * All of them are multiples of 32 and stay under the area cap.
 *
 * `drop` removes a generated size an `extra` has made redundant - same short
 * edge, a few px apart on the long one, so the dropdown does not show a pair
 * that looks like the same option twice. */
const MAX_PIXELS = 768 * 1344;

const RATIOS = [
  /* 1344x576 / 896x384 are native 7:3 (2.333); 960x416 doubles to 1920x832 */
  { label: "21:9", w: 1536, h: 672, extra: [[1344, 576], [960, 416], [896, 384]], drop: [[1312, 576]] },
  /* 960x544 doubles to 1920x1088 - 1080 is not a multiple of 32, 1088 is */
  { label: "16:9", w: 1344, h: 768, extra: [[960, 544]] },
  { label: "3:2",  w: 1152, h: 768 },
  { label: "4:3",  w: 1024, h: 768 },
  { label: "1:1",  w: 768,  h: 768, extra: [[544, 544]] },
  { label: "3:4",  w: 768,  h: 1024 },
  { label: "2:3",  w: 768,  h: 1152 },
  /* mirror of the 16:9 extra */
  { label: "9:16", w: 768,  h: 1344, extra: [[544, 960]] },
];

const SHORT_EDGES = [768, 704, 640, 576, 512, 448, 384, 352, 320];

function sizeLadder(base) {
  const r = base.w / base.h;
  const seen = new Set(), out = [];
  for (const shortEdge of SHORT_EDGES) {
    let w, h;
    if (r >= 1) { h = shortEdge; w = Math.max(32, Math.round((shortEdge * r) / 32) * 32); }
    else { w = shortEdge; h = Math.max(32, Math.round((shortEdge / r) / 32) * 32); }
    if (w * h > MAX_PIXELS + 1) continue;
    const key = `${w}x${h}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ w, h });
  }
  for (const [w, h] of base.extra || []) {
    if (w % 32 || h % 32) continue;
    if (w * h > MAX_PIXELS + 1) continue;
    const key = `${w}x${h}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ w, h });
  }
  const dropped = new Set((base.drop || []).map(([w, h]) => `${w}x${h}`));
  /* never drop the family's own native canvas */
  dropped.delete(`${base.w}x${base.h}`);
  let kept = out.filter((z) => !dropped.has(`${z.w}x${z.h}`));
  kept.sort((a, b) => b.w * b.h - a.w * a.h);
  if (!kept.some((o) => o.w === base.w && o.h === base.h)) kept.unshift({ w: base.w, h: base.h });
  return kept;
}

RATIOS.forEach((r) => { r.sizes = sizeLadder(r); });

function findRatio(w, h) {
  for (const r of RATIOS) if (r.sizes.some((s) => s.w === w && s.h === h)) return r;
  return null;
}

/* Frame counts on the 17k+5 grid. Seconds shown are the real duration. */
const LENGTH_PRESETS = [56, 73, 107, 124, 158, 192, 226, 243, 294, 328, 362];

const ALL_TOKENS = [
  "@first", "@last",
  ...Array.from({ length: MAX_IMAGES }, (_, i) => `@image${i + 1}`),
  ...Array.from({ length: MAX_VIDEOS }, (_, i) => `@video${i + 1}`),
  ...Array.from({ length: MAX_VIDEOS }, (_, i) => `@videoaudio${i + 1}`),
  ...Array.from({ length: MAX_AUDIOS }, (_, i) => `@audio${i + 1}`),
];

const MIN_H_REF = 1252, MIN_H_FL = 1252;   // same floor in both modes, so the panel does not shift
/* v2 sizes the DOM widget from its content, so a shorter mode leaves a gap
 * above the panel. Pinning one content height keeps the top edge put. */
const CONTENT_MIN = 1140;
/* What the node needs on top of the panel: title bar and the socket rows the
   panel starts BELOW, plus the widget's bottom margin. Read live from the
   widget's y when it has one (see chromeH); this is only the fallback, and
   it is the value measured in ComfyUI 0.39 / frontend 1.55 - 12 output rows. */
const NODE_CHROME = 266;
/* The prompt's smallest height. It FILLS whatever the node has spare, so at
   the default node size it is much taller than this; this is only how far it
   gives way when the node is dragged shorter. */
const PROMPT_H_REF = 90, PROMPT_H_FL = 90;

const alignFrames = (n) => { n = Math.max(5, Math.round(n)); while (n % 17 !== 5) n++; return n; };
const fmtSecs = (s) => (Math.round(s * 100) / 100).toFixed(2) + "s";

/* ---------------------------------------------------------------- state */

function blankState() {
  const mk = (n) => Array.from({ length: n }, () => ({}));
  return {
    mode: "ref2va",
    width: 1344, height: 768,
    length: 243,
    ref_image_size: "match",
    ref_refine_scale: 2,
    /* UPSCALE TO: what width/height go out as in an upscale pass. 0 = not
       set, and the node falls back to the draft latent x refine multiplier. */
    up_width: 0, up_height: 0,
    pace: 2.5,          /* legacy: the speech-budget slider is gone, kept so old .h3.json still parses */
    prompt: "",
    /* "ref": the audio slots are references (<Audio j>), as always.
     * "timeline": they are PLACED - held in the clip's own soundtrack at a time
     * of their own, with H3 generating the sound in between. fl2va has no audio
     * references, so there the slots are always placed whatever this says. */
    audio_mode: "ref",
    slots: { first: {}, last: {}, images: mk(MAX_IMAGES), videos: mk(MAX_VIDEOS), audios: mk(MAX_AUDIOS) },
    /* CONTINUE FROM: the previous clip's tail, anchored at frame 0 of this one.
     * Deliberately NOT a reference slot - it takes no @token, never appears in
     * the presentation, and works in both modes. Continuing is orthogonal to
     * first/last vs omni, so it is a section rather than a third mode. */
    cont: {},
  };
}

/* Whitelisted parse. Anything not named here is dropped on reload — on purpose.
 * Adding a new stored field means adding it HERE too, or it vanishes silently. */
function parseInitial(raw) {
  const out = blankState();
  let d = {};
  try { d = typeof raw === "string" ? JSON.parse(raw || "{}") : (raw || {}); } catch (e) { d = {}; }
  if (!d || typeof d !== "object") d = {};

  if (d.mode === "fl2va") out.mode = "fl2va";
  if (Number.isFinite(+d.width)) out.width = +d.width;
  if (Number.isFinite(+d.height)) out.height = +d.height;
  if (Number.isFinite(+d.length)) out.length = alignFrames(+d.length);
  if (d.ref_image_size === "max") out.ref_image_size = "max";
  {
    const m = Number(d.ref_refine_scale);
    out.ref_refine_scale = Number.isFinite(m) ? Math.min(4, Math.max(1, m)) : 2;
  }
  {
    const uw = Math.round(+d.up_width || 0), uh = Math.round(+d.up_height || 0);
    if (uw >= 32 && uh >= 32) { out.up_width = Math.min(8192, uw); out.up_height = Math.min(8192, uh); }
  }
  if (Number.isFinite(+d.pace) && +d.pace > 0) out.pace = Math.min(4, Math.max(1, +d.pace));
  if (typeof d.prompt === "string") out.prompt = d.prompt;
  if (d.audio_mode === "timeline") out.audio_mode = "timeline";

  const s = (d.slots && typeof d.slots === "object") ? d.slots : {};
  const image = (o) => (o && o.file) ? { file: String(o.file) } : {};
  const timed = (o, withAudio, isVideo) => {
    if (!o || !o.file) return {};
    const r = { file: String(o.file) };
    if (Number.isFinite(+o.start)) r.start = +o.start;
    if (Number.isFinite(+o.end)) r.end = +o.end;
    if (Number.isFinite(+o.dur)) r.dur = +o.dur;
    if (withAudio && o.audio) r.audio = true;
    if (!isVideo && !withAudio) {
      /* Timeline placement of an audio slot: where it lands in the clip, and
         how hard it is held. Harmless on a reference slot - Python only reads
         them when the slot is placed. */
      if (Number.isFinite(+o.at)) r.at = Math.max(0, +o.at);
      if (Number.isFinite(+o.hold)) r.hold = Math.min(1, Math.max(0, +o.hold));
    }
    if (isVideo) {
      /* Look-carry keys. `carry` earns the injected job line in the prompt and
         is read by the Python whitelist; `spanNote`/`spanScore` are UI-only and
         are dropped there, kept so the amber note survives a reload the same
         way the chroma label does. */
      if (o.carry) r.carry = true;
      /* Marks the slot the continuation owns. UI-only — Python treats a seam
         reference as an ordinary video reference, which is the whole point of
         it. Kept so a reload still knows the slot is the chain's and not a
         hand-picked reference to be preserved. */
      if (o.seam) r.seam = true;
      /* A look carry Render put there by itself (cuts, or links with "on
         links"), as opposed to one loaded by hand with the "last render"
         button. UI-only, like `seam`: it is what lets the next run clear it. */
      if (o.runLook) r.runLook = true;
      if (o.spanNote) r.spanNote = String(o.spanNote);
      if (Number.isFinite(+o.spanScore)) r.spanScore = +o.spanScore;
    }
    return r;
  };

  out.slots.first = image(s.first);
  out.slots.last = image(s.last);
  for (let i = 0; i < MAX_IMAGES; i++) out.slots.images[i] = image((s.images || [])[i]);
  for (let i = 0; i < MAX_VIDEOS; i++) out.slots.videos[i] = timed((s.videos || [])[i], true, true);
  for (let i = 0; i < MAX_AUDIOS; i++) out.slots.audios[i] = timed((s.audios || [])[i], false);

  const c = (d.cont && typeof d.cont === "object") ? d.cont : {};
  if (c.file) {
    out.cont = { file: String(c.file) };
    if (Number.isFinite(+c.start)) out.cont.start = +c.start;
    if (Number.isFinite(+c.end)) out.cont.end = +c.end;
    if (Number.isFinite(+c.dur)) out.cont.dur = +c.dur;
    if (c.audio) out.cont.audio = true;
    /* Where the adopted clip was rendered - read by Python only to find the
       .h3latent Glide Video wrote beside it (latent hold). */
    if (c.origin && typeof c.origin === "object" && typeof c.origin.name === "string") {
      out.cont.origin = { name: String(c.origin.name),
                          subfolder: String(c.origin.subfolder || ""),
                          type: c.origin.type === "temp" ? "temp" : "output" };
    }
    /* UI-only, and dropped by the Python whitelist: what the guide's chroma is,
       so the 4:2:0 note survives a reload instead of vanishing until the file
       is re-adopted. */
    if (c.chroma) out.cont.chroma = String(c.chroma);
    if (c.codec) out.cont.codec = String(c.codec);
    /* Filled while the upscale pass was on: an upscale to join onto, not a
       draft guide. Holds WHEN it was filled, so the newer of this and the
       previous clip's recorded upscale wins. */
    if (Number(c.upJoin) > 0) out.cont.upJoin = Number(c.upJoin);
  }
  return out;
}

/* Same ordinal rules as the tokenizer: images, then videos (a soundtrack's
 * <Audio j> lands immediately before its <Video k>), then standalone audio.
 * Ordinals are 1-based per type and count only filled slots. */
function presentation(st) {
  const rows = [], tags = {};
  if (st.mode === "fl2va") {
    let i = 0;
    if (st.slots.first.file) { i++; tags["@first"] = `<Picture ${i}>`; rows.push({ tag: `<Picture ${i}>`, from: "first frame", kind: "image" }); }
    if (st.slots.last.file)  { i++; tags["@last"]  = `<Picture ${i}>`; rows.push({ tag: `<Picture ${i}>`, from: "last frame",  kind: "image" }); }
    return { rows, tags };
  }
  let i = 0, j = 0, k = 0;
  st.slots.images.forEach((s, n) => {
    if (!s.file) return; i++;
    tags[`@image${n + 1}`] = `<Picture ${i}>`;
    rows.push({ tag: `<Picture ${i}>`, from: `image ${n + 1}`, kind: "image", token: `@image${n + 1}` });
  });
  st.slots.videos.forEach((s, n) => {
    if (!s.file) return;
    if (s.audio) {
      j++; tags[`@videoaudio${n + 1}`] = `<Audio ${j}>`;
      rows.push({ tag: `<Audio ${j}>`, from: `video ${n + 1} sound`, kind: "audio", token: `@videoaudio${n + 1}` });
    }
    k++; tags[`@video${n + 1}`] = `<Video ${k}>`;
    rows.push({ tag: `<Video ${k}>`, from: `video ${n + 1}`, kind: "video", token: `@video${n + 1}` });
  });
  st.slots.audios.forEach((s, n) => {
    if (!s.file || audioPlaced(st)) return; j++;
    tags[`@audio${n + 1}`] = `<Audio ${j}>`;
    rows.push({ tag: `<Audio ${j}>`, from: `audio ${n + 1}`, kind: "audio", token: `@audio${n + 1}` });
  });
  return { rows, tags };
}

/* Whether the audio slots are on the timeline rather than references. */
function audioPlaced(st) {
  return st.mode === "fl2va" || st.audio_mode === "timeline";
}

/* Raw tags typed straight into the prompt, the way the official MiniMax guide
 * writes them. Python only transcribes @tokens, so these reach the encoder
 * untouched and name whatever the tokenizer numbered: filled slots only, in
 * type order. Matched loosely so a near-miss can be SHOWN -- but only the exact
 * <Picture N> / <Video N> / <Audio N> form counts, since that is the only form
 * the tokenizer is known to read (<picture0> arrives as plain prose). */
const RAW_TAG_RE = /<\s*(picture|video|audio)\s*(\d+)\s*>/gi;
function rawTagCanon(kind, n) {
  return `<${kind[0].toUpperCase()}${kind.slice(1).toLowerCase()} ${+n}>`;
}
/* exact: canonical tags present in the prompt. malformed: loose forms that
 * will not be read as tags at all. */
function rawTagsIn(prompt) {
  const exact = new Set(), malformed = [];
  let m;
  RAW_TAG_RE.lastIndex = 0;
  while ((m = RAW_TAG_RE.exec(prompt || "")) !== null) {
    const canon = rawTagCanon(m[1], m[2]);
    if (m[0] === canon && +m[2] >= 1) exact.add(canon);
    else if (!malformed.includes(m[0])) malformed.push(m[0]);
  }
  return { exact, malformed };
}

/* ---- prompt check ---------------------------------------------------
 * H3 always generates a soundtrack for the full duration, so whatever the
 * prompt leaves unsaid gets invented -- which is where mumbling comes from.
 * Counting words against a pace was the wrong measure: a well-paced line
 * still leaves seconds of unassigned audio at the end of the shot. What
 * actually stopped it in testing was structural, so this looks for the
 * structure: named fields, a speaker ID, mouths closed after the line, and
 * a soundscape that covers the whole clip.
 */

/* average delivery rate. Only an estimate of how long the written lines take
 * to say -- it is NOT a target to fill, which is what the old budget got
 * wrong. Coverage of the tail is handled by the soundscape row. */
const WORDS_PER_SEC = 2.5;

const FIELD_BODY  = /^[ \t]*(?:detailed_description|integrated_multimodal_description)[ \t]*:/im;
const FIELD_SOUND = /^[ \t]*overall_soundscape[ \t]*:/im;
const FIELD_MUSIC = /^[ \t]*non_diegetic_music[ \t]*:/im;

const DTAG_RE = /<d>\s*(?:\[[^\]]*\]\s*)?([^<]{1,400})<\/d>/gi;
const QUOTE_RE = /["\u201c]([^"\u201d]{1,400})["\u201d]/g;
/* a quote introduced like this is on-screen text, not speech */
const SCREEN_TEXT = /(read(?:s|ing)?|sign|banner|label|subtitle|caption|placard|logo|title card|neon|lettering|letters|text|marked|stencilled|stenciled|written)\W*$/i;
/* the official form is (S1); (S1,S2) covers simultaneous speech */
const SPEAKER_RE = /\(\s*S\d+\s*(?:,\s*S\d+\s*)*\)/;
/* mouths shut, stated positively -- H3 is CFG-distilled, so "no murmuring"
 * has nothing to push against and lands weakly */
const LIPS_RE = /lips?\s+(?:close|remain|stay|are\s+close)|close[sd]?\s+(?:his|her|their|the)\s+(?:lips|mouth)|mouths?\s+(?:closed|stay|remain)|(?:does|do)\s+not\s+speak\s+again|never\s+speaks?|says?\s+nothing\s+(?:more|further)|no\s+further\s+dialogue/i;
const SILENT_INTENT = /silen|wordless|mute|no speech|no dialogue|no words|no line|not speak|doesn't speak|says? nothing|saying nothing|without speaking|(?:neither|nobody|no one|no-one) speaks?|stays? quiet|remains? quiet|in silence|beat of quiet/i;

/* text of a named field, up to the next field header or the end of the prompt */
const ANY_FIELD = /^[ \t]*[a-z_]{4,}[ \t]*:/gm;
function fieldText(prompt, name) {
  const head = new RegExp("^[ \\t]*" + name + "[ \\t]*:", "im").exec(prompt);
  if (!head) return null;
  const from = head.index + head[0].length;
  let stop = prompt.length, m;
  ANY_FIELD.lastIndex = from;
  while ((m = ANY_FIELD.exec(prompt)) !== null) { stop = m.index; break; }
  return prompt.slice(from, stop).trim();
}

/* Shot markers, official format: "[Shot 2] At 00:03.500," -- Shot 1 carries no
 * timestamp and starts at zero. A shot runs until the next one starts, or to
 * the end of the clip. "At 3.5s," and "At 00:03," are tolerated too, since the
 * guide's MM:SS.mmm is not what people type by hand.
 *
 * The END of a shot is never stated, so it is always inferred. That is the
 * format's own rule, not a guess: shots are contiguous inside one generation. */
const SHOT_RE = /\[\s*shot\s*(\d+)\s*\]([^\n]{0,90})/gi;
const AT_MMSS = /\bat\s+(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?/i;
const AT_SECS = /\bat\s+(\d{1,3}(?:[.,]\d+)?)\s*s\b/i;

function parseShots(prompt, total) {
  const p = prompt || "";
  const marks = [];
  let m;
  SHOT_RE.lastIndex = 0;
  while ((m = SHOT_RE.exec(p)) !== null) {
    const tail = m[2] || "";
    const tailAt = m.index + (m[0].length - tail.length);
    const a = AT_MMSS.exec(tail), b = a ? null : AT_SECS.exec(tail);
    let at = null, tsFrom = null, tsTo = null;
    if (a) {
      at = (+a[1]) * 60 + (+a[2]) + (a[3] ? +("0." + a[3].padEnd(3, "0")) : 0);
      tsFrom = tailAt + a.index; tsTo = tsFrom + a[0].length;
    } else if (b) {
      at = +String(b[1]).replace(",", ".");
      tsFrom = tailAt + b.index; tsTo = tsFrom + b[0].length;
    }
    marks.push({ n: +m[1], at, tsFrom, tsTo, afterBracket: tailAt, idx: m.index });
  }
  if (!marks.length) return [];
  if (marks[0].at == null) marks[0].at = 0;

  return marks.map((s, i) => {
    const next = marks[i + 1];
    const end = (next && next.at != null) ? next.at : total;
    return {
      n: s.n,
      start: s.at,
      end: s.at == null ? null : Math.max(s.at, end),
      untimed: s.at == null,
      past: s.at != null && s.at >= total,
      /* character ranges, so the timeline can edit the prompt back */
      tsFrom: s.tsFrom, tsTo: s.tsTo, afterBracket: s.afterBracket,
      idx: s.idx, bodyFrom: s.tsTo != null ? s.tsTo : s.afterBracket,
      bodyTo: next ? next.idx : null,
    };
  });
}

function spokenLines(text) {
  const out = [];
  let m;
  DTAG_RE.lastIndex = 0;
  while ((m = DTAG_RE.exec(text)) !== null) out.push(m[1].trim());
  if (out.length) return out;          /* tagged prompt: quotes are screen text */
  QUOTE_RE.lastIndex = 0;
  while ((m = QUOTE_RE.exec(text)) !== null) {
    const before = text.slice(Math.max(0, m.index - 48), m.index);
    if (SCREEN_TEXT.test(before)) continue;
    out.push(m[1].trim());
  }
  return out;
}

function promptCheck(prompt, totalSeconds) {
  const p = prompt || "";
  const clip = Math.max(0, +totalSeconds || 0);
  const rows = [];
  if (!p.trim()) return rows;

  /* 1. named fields */
  const missing = [];
  if (!FIELD_SOUND.test(p)) missing.push("overall_soundscape");
  if (!FIELD_MUSIC.test(p)) missing.push("non_diegetic_music");
  if (!FIELD_BODY.test(p) && missing.length === 2) {
    rows.push({ label: "format", text: "free prose \u2014 use the named fields", state: "warn" });
  } else if (missing.length) {
    rows.push({ label: "format", text: "no " + missing.join(", "), state: "warn" });
  } else {
    rows.push({ label: "format", text: "fields ok", state: "ok" });
  }

  /* 2. dialogue and speaker id */
  const body = fieldText(p, "detailed_description")
            || fieldText(p, "integrated_multimodal_description")
            || p;
  const lines = spokenLines(body);
  if (!lines.length) {
    rows.push({ label: "dialogue", text: SILENT_INTENT.test(body) ? "silent by design" : "none", state: "ok" });
  } else if (!SPEAKER_RE.test(body)) {
    rows.push({ label: "dialogue", text: lines.length + " line \u00b7 no (S1)", state: "warn" });
  } else {
    rows.push({ label: "dialogue", text: lines.length + (lines.length > 1 ? " lines" : " line"), state: "ok" });
  }

  /* 3. mouths closed after the last line */
  if (lines.length) {
    rows.push(LIPS_RE.test(body)
      ? { label: "lips", text: "closed after the line", state: "ok" }
      : { label: "lips", text: "left open \u2014 close them", state: "warn" });
  }

  /* 4. how long the written lines take to say, at an average rate */
  if (lines.length) {
    const words = lines.join(" ").split(/\s+/).filter(Boolean).length;
    const spoken = words / WORDS_PER_SEC;
    const text = `~${spoken.toFixed(1)}s of ${clip.toFixed(1)}s`;
    rows.push(spoken > clip
      ? { label: "speech", text: text + " \u00b7 too long", state: "warn" }
      : { label: "speech", text, state: "ok" });
  }

  /* 5. soundscape covering the whole clip */
  const sound = fieldText(p, "overall_soundscape");
  if (sound === null) {
    rows.push({ label: "sound", text: "unassigned", state: "warn" });
  } else {
    const w = sound.split(/\s+/).filter(Boolean).length;
    rows.push(w < 8
      ? { label: "sound", text: w + "w \u00b7 thin", state: "warn" }
      : { label: "sound", text: w + "w", state: "ok" });
  }

  return rows;
}

/* ------------------------------------------------------------------ css */

const CSS = `
.gcast {
  --h3-bg:#191919; --h3-panel:#212121; --h3-raise:#2b2b2b; --h3-line:#3b3b3b;
  --h3-well:#131313;
  --h3-txt:#e3e3e3; --h3-dim:#979797; --h3-label:#787878;
  --h3-accent:#58d1ff; --h3-accent-dim:#58d1ff26;
  --gc-wave:#59c14f;
  font-family: ui-sans-serif, system-ui, "Segoe UI", sans-serif;
  color: var(--h3-txt); font-size: 12px; line-height: 1.35;
  position:relative;
  background: var(--h3-bg); border:1px solid var(--h3-line); border-radius:10px;
  padding:10px; display:flex; flex-direction:column; gap:9px;
  box-sizing:border-box; height:100%; overflow:auto;
}
.gcast[data-mode="fl2va"] { --h3-accent:#59c14f; --h3-accent-dim:#59c14f26; }

/* custom dropdown -------------------------------------------------- */
.gcast-select { all:unset; pointer-events:auto; cursor:pointer; box-sizing:border-box;
  display:flex; align-items:center; gap:8px; min-width:0;
  background:var(--h3-bg); color:var(--h3-txt); border:1px solid var(--h3-line);
  border-radius:5px; padding:4px 8px; font-size:11.5px; font-family:inherit; }
.gcast-select:hover { border-color:var(--h3-dim); }
.gcast-select:focus-visible { outline:2px solid var(--h3-accent); outline-offset:1px; }
.gcast-select .lbl { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.gcast-select .caret { margin-left:auto; color:var(--h3-dim); font-size:9px; }
.gcast-select[aria-disabled="true"] { opacity:.45; cursor:default; }

.gcast-menu {
  --h3-panel:#212121; --h3-raise:#2b2b2b; --h3-line:#3b3b3b; --h3-well:#131313;
  --h3-txt:#e3e3e3; --h3-dim:#979797; --h3-accent:#58d1ff;
  position:fixed; z-index:9100; box-sizing:border-box;
  font-family: ui-sans-serif, system-ui, "Segoe UI", sans-serif;
  background:var(--h3-panel); border:1px solid var(--h3-line); border-radius:11px;
  padding:7px; display:flex; flex-direction:column; gap:5px;
  max-height:60vh; overflow:auto; box-shadow:0 22px 60px #000d, 0 2px 10px #0009; }
.gcast-menu[data-mode="fl2va"] { --h3-accent:#59c14f; }
.gcast-menu button { all:unset; pointer-events:auto; cursor:pointer; box-sizing:border-box;
  display:flex; align-items:center; gap:10px; width:100%;
  background:var(--h3-raise); border:1px solid var(--h3-line); border-radius:8px;
  padding:9px 13px; font-size:12.5px; color:var(--h3-txt); white-space:nowrap; }
.gcast-menu button:hover { border-color:var(--h3-accent); }
.gcast-menu button[aria-selected="true"] { color:var(--h3-accent); border-color:var(--h3-accent); }
.gcast-menu button .note { margin-left:auto; color:var(--h3-dim); font-size:10.5px;
  font-family:ui-monospace,Consolas,monospace; }
.gcast-menu .grp { padding:3px 4px 1px; font-size:9.5px; letter-spacing:.13em;
  text-transform:uppercase; color:var(--h3-dim); }

/* clip colour palette ----------------------------------------------
 * Lives on document.body like .gcast-menu, so it carries its own copy of the
 * variables - it inherits nothing from the panel out there. */
.gcast-cpal {
  --h3-panel:#212121; --h3-raise:#2b2b2b; --h3-line:#3b3b3b;
  --h3-txt:#e3e3e3; --h3-dim:#979797; --h3-accent:#58d1ff;
  position:fixed; z-index:9100; box-sizing:border-box;
  font-family: ui-sans-serif, system-ui, "Segoe UI", sans-serif;
  background:var(--h3-panel); border:1px solid var(--h3-line); border-radius:10px;
  padding:7px; display:flex; flex-direction:column; gap:6px;
  box-shadow:0 22px 60px #000d, 0 2px 10px #0009; }
.gcast-cpal[data-mode="fl2va"] { --h3-accent:#59c14f; }
.gcast-cpal .sw { display:grid; grid-template-columns:repeat(6, 18px); gap:5px; }
.gcast-cpal .sw button { all:unset; pointer-events:auto; cursor:pointer;
  box-sizing:border-box; width:18px; height:18px; border-radius:5px;
  box-shadow:inset 0 0 0 1px #0006; transition:.12s; }
.gcast-cpal .sw button:hover { transform:scale(1.14); }
.gcast-cpal .sw button.on { box-shadow:inset 0 0 0 1px #0006, 0 0 0 2px var(--h3-txt); }
.gcast-cpal .auto { all:unset; pointer-events:auto; cursor:pointer; box-sizing:border-box;
  text-align:center; background:var(--h3-raise); border:1px solid var(--h3-line);
  border-radius:7px; padding:4px 0; font-size:10.5px; color:var(--h3-dim); }
.gcast-cpal .auto:hover { color:var(--h3-txt); border-color:var(--h3-accent); }
.gcast-cpal .auto.on { color:var(--h3-accent); border-color:var(--h3-accent); }
/* Takes: every render of the clip, pick the one the upscale pass uses */
.gcast-cpal .tk-h { font-size:9.5px; letter-spacing:.13em; text-transform:uppercase;
  color:var(--h3-dim); padding:3px 2px 0; border-top:1px solid var(--h3-line); margin-top:1px; }
.gcast-cpal .tk { display:flex; flex-direction:column; gap:2px; min-width:206px;
  max-height:220px; overflow-y:auto; }
.gcast-cpal .tk .msg { font-size:10.5px; color:var(--h3-dim); padding:3px 4px; }
.gcast-cpal .tk button { all:unset; pointer-events:auto; cursor:pointer; box-sizing:border-box;
  display:flex; align-items:center; gap:6px; padding:3px 6px; border-radius:6px;
  font-size:10.5px; color:var(--h3-txt); border:1px solid transparent;
  font-family:ui-monospace,Consolas,monospace; }
.gcast-cpal .tk button:hover { background:var(--h3-raise); border-color:var(--h3-line); }
.gcast-cpal .tk button.on { border-color:#FF9CF9; background:#FF9CF91a; }
.gcast-cpal .tk button.dis { cursor:default; opacity:.45; }
.gcast-cpal .tk button.dis:hover { background:none; border-color:transparent; }
/* an upscale take: pickable, but as the one the NEXT clip joins onto, not as
   a draft. Dimmed until it is the joined one. */
.gcast-cpal .tk button.upk:not(.on) { opacity:.6; }
.gcast-cpal .tk button.upk:not(.on):hover { opacity:1; }
.gcast-cpal .tk button.upk.on { border-color:#FFA931; }
.gcast-cpal .tk button.upk.on .dot { background:#FFA931; border-color:#FFA931; }
.gcast-cpal .tk button.upk.on .lt.up { color:#FFA931; }
/* a de-rope take (<clip>_derope): picked as the one the upscale pass starts
   from, never as the draft. Dimmed until it is that one. */
.gcast-cpal .tk button.derk:not(.on) { opacity:.6; }
.gcast-cpal .tk button.derk:not(.on):hover { opacity:1; }
.gcast-cpal .tk button.derk.on { border-color:#59d36a; }
.gcast-cpal .tk button.derk.on .dot { background:#59d36a; border-color:#59d36a; }
.gcast-cpal .tk .lt.der { width:auto; background:none; color:#59d36a; padding:0; text-align:left; }
/* hover preview of a completed take: a floating panel beside the palette,
   muted + looping. Its own var block, like .gcast-cpal, because it is a
   body-level element outside the node and can't inherit the studio's. */
.gcast-tkpv {
  --h3-panel:#212121; --h3-raise:#2b2b2b; --h3-line:#3b3b3b;
  --h3-txt:#e3e3e3; --h3-dim:#979797; --h3-accent:#58d1ff;
  --gc-wave:#59c14f;
  position:fixed; z-index:9100; box-sizing:border-box;
  font-family: ui-sans-serif, system-ui, "Segoe UI", sans-serif;
  color:var(--h3-txt); background:var(--h3-panel);
  border:1px solid var(--h3-line); border-radius:10px;
  padding:6px 6px 4px; box-shadow:0 22px 60px #000d, 0 2px 10px #0009; min-width:160px;
}
.gcast-tkpv[data-mode="fl2va"] { --h3-accent:#59c14f; }
.gcast-tkpv video, .gcast-tkpv img { display:block; width:auto; max-width:min(480px,46vw);
  max-height:52vh; border-radius:6px; background:#06222e; }
.gcast-tkpv .cap { max-width:min(480px,46vw); font-size:10px; color:var(--h3-dim);
  padding:5px 2px 0; font-family:ui-monospace,Consolas,monospace;
  white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
/* actions row: "Use this take" on the left, "Delete" on the right; a lone
   Delete keeps the right edge via its auto left margin */
.gcast-tkpv .act { display:flex; align-items:center; justify-content:space-between;
  gap:6px; margin:6px 2px 2px; }
.gcast-tkpv .pick { all:unset; pointer-events:auto; display:block;
  padding:4px 8px; border-radius:6px; font-size:10.5px; text-align:center;
  color:#091d21; background:var(--h3-accent); cursor:pointer; }
.gcast-tkpv .pick:hover { filter:brightness(1.15); }
.gcast-tkpv .del { all:unset; pointer-events:auto; display:block;
  padding:4px 8px; border-radius:6px; font-size:10.5px; text-align:center;
  color:#ffd0d0; background:#5a2126; border:1px solid #7a2e34; cursor:pointer; }
.gcast-tkpv .del:hover { background:#70262c; }
.gcast-tkpv .del.armed { color:#fff; background:#a63a42; border-color:#d16168; }
.gcast-tkpv .del:disabled { opacity:.55; cursor:default; }
.gcast-tkpv .pick, .gcast-tkpv .del { width:fit-content; margin:0; }
.gcast-tkpv .del { margin-left:auto; }
.gcast-cpal .tk .dot { width:7px; height:7px; border-radius:50%; flex:none;
  box-shadow:inset 0 0 0 1px var(--h3-line); }
.gcast-cpal .tk button.on .dot { background:#FF9CF9; box-shadow:none; }
.gcast-cpal .tk .res { min-width:72px; }
/* same reading as the band on the strip: full = the whole slot, tail = a
   small chunk at its end, with the word in pink beside it */
.gcast-cpal .tk .lt { position:relative; box-sizing:border-box; width:50px; flex:none;
  font-size:9.5px; line-height:15px; padding:0 4px; border-radius:3px; color:#1b1b1b;
  background:#FF9CF9; text-align:center; }
.gcast-cpal .tk .lt.tail { background:none; color:#FF9CF9; text-align:left; padding:0; }
.gcast-cpal .tk .lt.tail::after { content:""; position:absolute; right:0; top:0; bottom:0;
  width:9px; border-radius:3px; background:#FF9CF9; }
.gcast-cpal .tk .lt.up { width:auto; background:none; color:#FF9CF9; padding:0; text-align:left; }
.gcast-cpal .tk .lt.none { width:auto; background:none; color:var(--h3-dim); padding:0;
  text-align:left; }
.gcast-cpal .tk .when { margin-left:auto; color:var(--h3-dim); font-size:9.5px; }

.gcast-label { font-size:9.5px; letter-spacing:.13em; text-transform:uppercase;
  color:var(--h3-label); font-weight:600; }

/* mode bar ---------------------------------------------------------- */
.gcast-modebar { display:flex; align-items:center; gap:10px;
  background:linear-gradient(90deg, var(--h3-accent-dim), transparent 65%);
  border:1px solid var(--h3-line); border-left:3px solid var(--h3-accent);
  border-radius:8px; padding:0 10px;
  /* Same height as the timeline strip above it (41px each): a fixed height,
     not padding, so the two blocks match whatever the buttons' font does.
     align-items centres the switch inside it. */
  height:41px; box-sizing:border-box; }
/* Wordmark. A pseudo-element, so there is no node to hit-test and nothing
 * enters the flex flow -- the bar lays out exactly as it did without it.
 * Deliberately oversized and clipped top and bottom by the bar's own height:
 * that is what makes it read as a watermark rather than a label. */
.gcast-modebar { position:relative; overflow:hidden; }
.gcast-modebar::after { content:"H3 STUDIO"; position:absolute; left:50%; top:50%;
  transform:translate(-50%,-50%); pointer-events:none; user-select:none;
  font-family:"Bahnschrift","DIN Alternate","Oswald",Impact,
    ui-sans-serif,system-ui,sans-serif;
  font-size:46px; font-weight:800; letter-spacing:.18em; white-space:nowrap;
  /* Interlaced: the letters are cut into 2px scanlines with 2px gaps, like an
     old CRT field. Done as a striped fill clipped to the glyphs, so it stays
     a pseudo-element with nothing to hit-test. Half the ink is gone, so the
     opacity goes up to keep it as faint as the solid version was. */
  color:transparent;
  background:repeating-linear-gradient(180deg, #ffffff 0px, #ffffff 2px,
             transparent 2px, transparent 4px);
  -webkit-background-clip:text; background-clip:text;
  opacity:.1; }
.gcast-modebar > * { position:relative; z-index:1; }
/* UPSCALE MODE banner. Replaces the H3 STUDIO wordmark while the upscale pass
 * is ticked: that box turns this workflow into "refine saved latents", and
 * forgetting it in a draft workflow renders nothing new. Diagonal stripes
 * drifting behind, two glowing triangles and
 * the text flickering between WARNING! and UPSCALE MODE. A background layer:
 * the mode switch and the model hint stay on top and clickable. */
/* H3 STUDIO banner, the normal-mode twin of the UPSCALE MODE one: same
 * stripes, dots and glowing lettering, but in Glide Picture's teal and with
 * nothing moving. It replaces the old interlaced watermark. A background
 * layer like the upscale one: the mode switch and the model hint stay on top. */
/* Follows the mode accent, so it is the same blue as the Omni button (and the
   green of First / last in fl2va). Black at both ends, colour in the middle:
   the stripes, the grain and a hairline top and bottom all fade out sideways. */
.gcast-modebar:not(.upmode) { border-color:#000; border-left:1px solid #000;
  background:linear-gradient(90deg, #050505 0%,
    color-mix(in srgb, var(--h3-accent) 12%, #0a0a0a) 32%,
    color-mix(in srgb, var(--h3-accent) 20%, #0a0a0a) 50%,
    color-mix(in srgb, var(--h3-accent) 12%, #0a0a0a) 68%, #050505 100%); }
.gcast-modebar::after { display:none; }
.gcast-modebar > .gcast-idbanner { position:absolute; inset:0; z-index:0;
  pointer-events:none; overflow:hidden; }
.gcast-modebar.upmode > .gcast-idbanner { display:none; }
.gcast-idbanner .stripes, .gcast-idbanner .dots {
  -webkit-mask-image:linear-gradient(90deg, transparent 4%, #000 34%, #000 66%, transparent 96%);
  mask-image:linear-gradient(90deg, transparent 4%, #000 34%, #000 66%, transparent 96%); }
.gcast-idbanner .stripes { position:absolute; inset:0;
  background:repeating-linear-gradient(135deg,
    color-mix(in srgb, var(--h3-accent) 13%, transparent) 0px,
    color-mix(in srgb, var(--h3-accent) 13%, transparent) 10px,
    transparent 10px, transparent 20px); }
.gcast-idbanner .dots { position:absolute; inset:0; opacity:.28;
  background:radial-gradient(color-mix(in srgb, var(--h3-accent) 60%, #fff) .6px, transparent .9px) 0 0 / 4px 4px; }
.gcast-idbanner .hl { position:absolute; left:0; right:0; height:1px;
  background:linear-gradient(90deg, transparent 10%, var(--h3-accent) 50%, transparent 90%);
  opacity:.55; }
.gcast-idbanner .hl.t { top:0; } .gcast-idbanner .hl.b { bottom:0; opacity:.3; }
.gcast-idbanner .txt { position:absolute; left:50%; top:50%; transform:translate(-50%,-50%);
  white-space:nowrap;
  font-family:"Bahnschrift","DIN Alternate","Oswald",Impact,ui-sans-serif,system-ui,sans-serif;
  font-size:36px; font-weight:800; letter-spacing:.2em; text-transform:uppercase;
  /* all caps: trim the line box to the cap height, or the empty descender
     room pushes the letters above the bar's middle */
  line-height:1; text-box:trim-both cap alphabetic;
  color:color-mix(in srgb, var(--h3-accent) 70%, #fff);
  text-shadow:0 0 4px color-mix(in srgb, var(--h3-accent) 90%, transparent),
              0 0 14px color-mix(in srgb, var(--h3-accent) 55%, transparent),
              0 0 30px color-mix(in srgb, var(--h3-accent) 25%, transparent); }
/* a project name too long for the bar: two copies, scrolling in a loop */
.gcast-idbanner .txt.scroll { top:0; bottom:0; transform:translateX(-50%);
  display:flex; align-items:center; overflow:hidden; text-box:normal;
  -webkit-mask-image:linear-gradient(90deg, transparent, #000 24px, #000 calc(100% - 24px), transparent);
  mask-image:linear-gradient(90deg, transparent, #000 24px, #000 calc(100% - 24px), transparent); }
.gcast-idbanner .txt.scroll span { flex:none; padding-right:80px;
  text-box:trim-both cap alphabetic; animation:gcastIdScroll linear infinite; }
@keyframes gcastIdScroll { to { transform:translateX(-100%); } }
.gcast-modebar.upmode { border-left-color:#ffc233;
  background:linear-gradient(90deg, #3a2a10, #24190b 70%); }
.gcast-modebar.upmode::after { display:none; }
.gcast-modebar > .gcast-upbanner { position:absolute; inset:0; z-index:0; display:none;
  pointer-events:none; overflow:hidden; }
.gcast-modebar.upmode > .gcast-upbanner { display:block; }
.gcast-upbanner .stripes { position:absolute; inset:0;
  background:repeating-linear-gradient(135deg, rgba(255,194,51,.11) 0px, rgba(255,194,51,.11) 10px,
             rgba(0,0,0,0) 10px, rgba(0,0,0,0) 20px);
  background-size:28.284px 28.284px; animation:gcastUpStripes 1.6s linear infinite; }
.gcast-upbanner .dots { position:absolute; inset:0; opacity:.35;
  background:radial-gradient(rgba(255,210,110,.5) .6px, transparent .9px) 0 0 / 4px 4px; }
.gcast-upbanner .mid { position:absolute; left:50%; top:50%; transform:translate(-50%,-50%);
  display:flex; align-items:center; gap:14px; }
.gcast-upbanner .tri { width:24px; height:22px; color:#ffc233;
  filter:drop-shadow(0 0 3px rgba(255,190,40,.9)) drop-shadow(0 0 8px rgba(255,150,0,.5));
  animation:gcastUpGlow 1.1s ease-in-out infinite alternate; }
.gcast-upbanner .txt { position:relative; width:250px; height:33px; }
.gcast-upbanner .txt > div { position:absolute; inset:0; display:flex; flex-direction:column;
  align-items:center; justify-content:center; white-space:nowrap; opacity:0;
  font-family:"Bahnschrift","DIN Alternate","Oswald",Impact,ui-sans-serif,system-ui,sans-serif;
  color:#ffcf4a; text-shadow:0 0 5px rgba(255,180,40,.85), 0 0 14px rgba(255,140,0,.45); }
.gcast-upbanner .txt .a { font-size:21px; font-weight:800; letter-spacing:.16em;
  animation:gcastUpA 4.4s linear infinite; }
.gcast-upbanner .txt .b { animation:gcastUpB 4.4s linear infinite; }
.gcast-upbanner .txt .b b { font-size:15px; font-weight:800; letter-spacing:.2em; line-height:1.05; }
.gcast-upbanner .txt .b i { font-style:normal; font-size:8px; letter-spacing:.14em;
  text-transform:uppercase; opacity:.9; margin-top:2px; }
@keyframes gcastUpStripes { to { background-position:28.284px 0; } }
/* DE-ROPE MODE: the upscale banner's machinery, turned green. */
.gcast-modebar.upmode.dermode { border-left-color:#59d36a;
  background:linear-gradient(90deg, #12301a, #0b1f10 70%); }
.gcast-modebar.dermode > .gcast-upbanner { filter:hue-rotate(80deg) saturate(1.1); }
/* the Length card's de-rope line, under a hairline. The hairline and the row
   under it sit at the bottom of the card, and both cards' rows are the same
   height, so the Canvas and Length hairlines line up. */
.gcast-dersep { box-sizing:border-box; height:8px; margin:auto 0 6px; padding-top:7px; background:var(--h3-line) content-box; opacity:.8; }
.gcast-derrow { display:flex; align-items:center; gap:8px; min-height:30px; }
.gcast-label.der { color:#59d36a; white-space:nowrap; }
.gcast-label.der.gcast-chk { display:inline-flex; align-items:center; gap:5px; cursor:pointer;
  margin:0; font-size:inherit; }
.gcast-derrow .gcast-read { flex:1 1 auto; min-width:0; overflow:hidden;
  text-overflow:ellipsis; white-space:nowrap; }
@keyframes gcastUpGlow { from { opacity:.75; } to { opacity:1; } }
@keyframes gcastUpA { 0% { opacity:0; } 2% { opacity:.85; } 3% { opacity:.2; } 5%, 44% { opacity:1; }
  46% { opacity:.25; } 47% { opacity:.9; } 49%, 100% { opacity:0; } }
@keyframes gcastUpB { 0%, 50% { opacity:0; } 52% { opacity:.85; } 53% { opacity:.2; } 55%, 94% { opacity:1; }
  96% { opacity:.25; } 97% { opacity:.9; } 99%, 100% { opacity:0; } }
@media (prefers-reduced-motion: reduce) {
  .gcast-idbanner .txt.scroll span { animation:none; }
  .gcast-upbanner .stripes, .gcast-upbanner .tri { animation:none; }
  .gcast-upbanner .txt .a { animation:none; opacity:0; }
  .gcast-upbanner .txt .b { animation:none; opacity:1; } }
.gcast-seg { display:flex; background:var(--h3-bg); border:1px solid var(--h3-line);
  border-radius:7px; padding:2px; gap:2px; }
.gcast-seg button { all:unset; pointer-events:auto; cursor:pointer; padding:3px 13px; border-radius:5px;
  font-size:11.5px; font-weight:600; color:var(--h3-dim); transition:.13s; }
.gcast-seg button:hover { color:var(--h3-txt); }
.gcast-seg button[aria-pressed="true"] { background:var(--h3-accent); color:#101010; }
.gcast-seg button:focus-visible { outline:2px solid var(--h3-accent); outline-offset:1px; }
.gcast-need { margin-left:auto; font-family:ui-monospace,Consolas,monospace; font-size:10.5px;
  color:var(--h3-dim); }
.gcast-need b { color:var(--h3-accent); font-weight:600; }

/* settings row ------------------------------------------------------ */
.gcast-row { display:grid; grid-template-columns:1.15fr 1.15fr 1fr; gap:8px; }
.gcast-card { background:var(--h3-panel); border:1px solid var(--h3-line);
  border-radius:8px; padding:8px 9px; display:flex; flex-direction:column; gap:6px;
  box-shadow:0 2px 6px rgba(0,0,0,.45); }
.gcast-ctl { display:flex; align-items:center; gap:6px; }
/* Sits with the width and height inputs rather than under them: it is an
   action ON those two numbers, not a fourth setting. Ghost until there is a
   second clip to apply to. */
.gcast-btn.tiny { padding:4px 8px; font-size:10.5px; letter-spacing:.02em;
  color:var(--h3-dim); }
.gcast-btn.tiny[disabled] { opacity:.35; cursor:default; }
.gcast-btn.tiny[disabled]:hover { border-color:var(--h3-line); color:var(--h3-dim); }
.gcast-btn.tiny.done { border-color:#a97bff; color:#c9aeff; }
.gcast-chk.resall { font-size:10.5px; white-space:nowrap; }
/* UPSCALE TO: the target of the upscale pass, in the refine wire orange so it
   reads as belonging to the second pass, not the draft */
.gcast-label.up { color:#FFA931; white-space:nowrap; }
.gcast-label.up.gcast-chk { display:inline-flex; align-items:center; gap:5px; cursor:pointer;
  margin:0; font-size:inherit; }
/* the canvas card's last line: MP readout left, UPSCALE TO right, one row */
.gcast-cfoot { display:flex; align-items:center; gap:6px; min-height:30px; }
.gcast-cfoot .gcast-read:first-child { flex:1 1 auto; min-width:0; overflow:hidden;
  text-overflow:ellipsis; white-space:nowrap; }
.gcast-cfoot input[type="number"] { width:52px; }
.gcast-cfoot .gcast-select.on { border-color:#FFA931; color:#FFA931; }
.gcast-cfoot .gcast-select.on .caret { color:#FFA931; }
.gcast-read b.up { color:#FFA931; }
.gcast select, .gcast input[type="number"] {
  background:var(--h3-bg); color:var(--h3-txt); border:1px solid var(--h3-line);
  border-radius:5px; padding:4px 6px; font-size:11.5px; font-family:inherit; outline:none; }
.gcast select:focus-visible, .gcast input:focus-visible, .gcast textarea:focus-visible {
  border-color:var(--h3-accent); }
.gcast input[type="number"] { width:62px; }
.gcast-read { font-family:ui-monospace,Consolas,monospace; font-size:11px; color:var(--h3-dim); }
.gcast-read b { color:var(--h3-txt); font-weight:600; }
.gcast-toggle { display:flex; background:var(--h3-bg); border:1px solid var(--h3-line);
  border-radius:6px; padding:2px; gap:2px; }
/* One row: the toggle keeps its width, the multiplier takes the slack on the
   right. Same height as the toggle so the card does not grow. */
.gcast-refrow { display:flex; gap:6px; align-items:stretch; }
.gcast-refrow .gcast-toggle { flex:1 1 auto; min-width:0; }
.gcast-refmul { flex:0 0 46px; width:46px; text-align:center; padding:0 2px;
  border-radius:6px; border:1px solid var(--h3-line, #ffffff1f);
  background:var(--h3-field, #ffffff0a); color:inherit; font:inherit; }
.gcast-refmul.on { border-color:#45b1d5; color:#FFA931; }
.gcast-refrow .gcast-select { flex:0 0 auto; }
.gcast-refrow .gcast-select.on { border-color:#45b1d5; color:#FFA931; }
.gcast-refrow .gcast-select.on .caret { color:#FFA931; }
.gcast-refnote-mul { color:#FFA931; }
/* second line: the size the refine pass re-encodes the references at */
.gcast-refnote-res { margin-top:2px; }
.gcast-refnote-res b { color:#FFA931; font-weight:600; }
.gcast-refmul::-webkit-outer-spin-button,
.gcast-refmul::-webkit-inner-spin-button { -webkit-appearance:none; margin:0; }
.gcast-toggle button { all:unset; pointer-events:auto; cursor:pointer; padding:3px 9px; border-radius:4px;
  font-size:11px; color:var(--h3-dim); }
.gcast-toggle button[aria-pressed="true"] { background:var(--h3-raise); color:var(--h3-txt); }
/* max keeps references at up to 2048 short edge, which is ~4x the reference
   tokens of match riding every sampling step. Worth it for fine detail, a
   quiet way to lose a lot of VRAM otherwise -- so it reads as a warning. */
.gcast-toggle.warn button.max[aria-pressed="true"] { background:#8e3d38; color:#fff; }

/* slots ------------------------------------------------------------- */
.gcast-grid { display:grid; gap:7px; }
.gcast-grid.img { grid-template-columns:repeat(9, minmax(0,1fr)); }
.gcast-grid.fl  { grid-template-columns:repeat(2, minmax(0,1fr)); }
.gcast-grid.med { grid-template-columns:repeat(3, minmax(0,1fr)); }
/* One extra column so the continuation rides in the SAME row as the reference
   slots. It had a section of its own below them, and that cost a whole row of
   node height for one card. */
.gcast-grid.med4 { grid-template-columns:repeat(4, minmax(0,1fr)); }
.gcast-grid.fl3  { grid-template-columns:repeat(3, minmax(0,1fr)); }

.gcast-slot { position:relative; background:var(--h3-panel); border:1px solid var(--h3-line);
  border-radius:7px; overflow:hidden; cursor:pointer; transition:.13s;
  box-shadow:0 2px 6px rgba(0,0,0,.45); }
.gcast-slot:hover { border-color:var(--h3-dim); }
.gcast-slot.filled { border-color:var(--h3-accent); }
.gcast-slot.drop { border-color:var(--h3-accent); background:var(--h3-accent-dim); }
/* While a file is over the node, every slot that could take it lifts out of
   the background, so a near-miss is visible before the release rather than
   after. The slot actually under the pointer keeps the stronger .drop look. */
.gcast-armed { outline:1px dashed var(--h3-accent); outline-offset:-2px;
  background:var(--h3-accent-dim); }
.gcast-armed .gcast-empty { color:var(--h3-accent); opacity:1; }
.gcast-reject { border-color:#b4544f !important; background:rgba(180,84,79,.14) !important; }
/* Only the slot UNDER THE POINTER reads as the target. Arming every slot that
   could take the file lit up all nine images or all four video cards at once,
   which reads as everything-selected rather than as a hint. Neutralised per
   slot type, not by one blanket rule: gcast-armed lands on the THUMB for a
   video and on the card for an image, so a single background:transparent took
   the dark well with it. Each gets its own background back. Two classes beats
   the one-class gcast-armed rules above, and source order settles the rest. */
.gcast-thumb.gcast-armed { outline:none; background:var(--h3-well); }
.gcast-wav.gcast-armed   { outline:none; background:var(--h3-well); }
.gcast-slot.gcast-armed  { outline:none; background:var(--h3-panel); }
.gcast-armed .gcast-empty { color:#525252; opacity:.9; }
/* The hovered target. Media slots wire their drop on an INNER element - the
   thumb for video, the waveform for an empty audio - so the drop class lands
   there and the gcast-slot.drop rule never matched them. Without this the slot
   under the pointer showed nothing, which is why they all looked the same. */
.gcast-media.drop, .gcast-media .gcast-thumb.drop, .gcast-media .gcast-wav.drop {
  border-color:var(--h3-accent); background:var(--h3-accent-dim);
  box-shadow:inset 0 0 0 1px var(--h3-accent); }
/* reorder -----------------------------------------------------------
   Dragging a picture from one image slot onto another. Nothing here sets
   position, so it is free of the source-order rule that governs the
   positioned classes further down. */
.gcast-slot.filled { cursor:grab; }
.gcast-slot.gcast-src { opacity:.3; }
.gcast-slot.gcast-tgt { border-color:var(--h3-accent);
  box-shadow:inset 0 0 0 2px var(--h3-accent), 0 2px 6px rgba(0,0,0,.45); }
.gcast-slot.gcast-tgt .gcast-thumb { background:var(--h3-accent-dim); }
/* A picture is natively draggable: a press-and-move on the <img> starts an
   HTML5 drag that steals the pointer stream in the middle of our own. */
.gcast-thumb img { -webkit-user-drag:none; }
.gcast-slot { user-select:none; }
.gcast-thumb { width:100%; aspect-ratio:1/1; display:flex; align-items:center; justify-content:center;
  background:var(--h3-well); }
.gcast-grid.fl .gcast-thumb, .gcast-grid.fl3 .gcast-thumb { aspect-ratio:16/9; }
.gcast-thumb img, .gcast-thumb video { width:100%; height:100%; object-fit:cover; display:block; }
.gcast-empty { color:#525252; font-size:18px; font-weight:300; }
.gcast-cap { display:flex; align-items:center; gap:5px; padding:4px 6px;
  font-family:ui-monospace,Consolas,monospace; font-size:10px; color:var(--h3-dim); }
.gcast-slot.filled .gcast-cap { color:var(--h3-accent); }
.gcast-cap .n { opacity:.55; }
.gcast-cap .spacer { margin-left:auto; }
.gcast-last { all:unset; pointer-events:auto; cursor:pointer; padding:1px 6px; border-radius:4px;
  border:1px solid #4d3b22; color:#e8a758; font-size:9px; line-height:1.5;
  font-family:ui-monospace,Consolas,monospace; }
.gcast-last:hover { border-color:#ff9f43; color:#ff9f43; background:#ff9f4314; }
.gcast-last:focus-visible { outline:2px solid #ff9f43; outline-offset:1px; }
.gcast-last[disabled] { opacity:.45; cursor:default; }
.gcast-last.warn { border-color:#c8892f; color:#ffc069; }
.gcast-last.warn:hover { border-color:#ffc069; background:#ffc0691a; }
.gcast-chroma { position:absolute; left:5px; top:5px; z-index:3; pointer-events:auto;
  font-family:ui-monospace,Consolas,monospace; font-size:8px; line-height:1.5;
  padding:1px 5px; border-radius:3px; cursor:help; white-space:nowrap;
  background:#0b0b0bcc; border:1px solid #3f7d4f; color:#6fe08a; }
.gcast-chroma.weak { border-color:#b5502a; color:#ff8a5c; }
/* The span picker's verdict, sitting opposite the chroma chip so the two never
   collide: chroma is about the guide path, this is about the look-carry path. */
.gcast-spannote { position:absolute; right:5px; top:5px; z-index:3; pointer-events:auto;
                  font:600 9px/1.5 ui-monospace,monospace; letter-spacing:.02em;
                  padding:1px 5px; border-radius:3px; background:#171310;
                  border:1px solid #3a3a3a; color:#9a9a9a; }
.gcast-spannote.weak { border-color:#b5502a; color:#ff8a5c; }

/* The run overlay covers the panel on purpose: while a run owns the node,
   editing a clip that is about to be queued would silently change what gets
   rendered. Blocking input is simpler to reason about than disabling widgets
   one by one, and Stop is the only thing that stays live. */
.gcast.running { position:relative; }
.gcast-run { position:absolute; inset:0; z-index:60; display:flex;
  align-items:center; justify-content:center; background:#070707b8; }
/* No backdrop-filter here: inside a node the canvas zoom scales this layer,
   and Chrome then repeats the blurred backdrop as tiles - the whole studio
   drawn over and over in a grid while zooming during a Render. A slightly
   darker tint does the same job of pushing the panel back. */
.gcast-run { background:radial-gradient(ellipse at center, #000000a0 0%, #000000d0 100%); }
.gcast-run .card { display:flex; flex-direction:column; gap:8px; align-items:stretch;
  width:min(92%, 380px); box-sizing:border-box; padding:13px 16px 14px; border-radius:11px;
  background:linear-gradient(180deg, #222 0%, #151515 100%);
  border:1px solid color-mix(in srgb, var(--h3-accent) 45%, transparent);
  box-shadow:0 16px 38px #000c, 0 4px 10px #0008,
             0 0 28px color-mix(in srgb, var(--h3-accent) 22%, transparent),
             inset 0 1px 0 #ffffff10;
  animation:gcast-run-in .3s cubic-bezier(.2,.9,.3,1.2); }
@keyframes gcast-run-in { from { opacity:0; transform:translateY(6px) scale(.97); } }
.gcast-run .head { display:flex; align-items:center; gap:8px; }
.gcast-run .spin { width:12px; height:12px; flex:0 0 auto; border-radius:50%;
  border:2px solid color-mix(in srgb, var(--h3-accent) 25%, transparent);
  border-top-color:var(--h3-accent); animation:gcast-run-spin .8s linear infinite; }
.gcast-run.stopping .spin { border-top-color:#ffb020; animation-duration:1.6s; }
@keyframes gcast-run-spin { to { transform:rotate(360deg); } }
.gcast-run .ttl { font-size:13px; font-weight:700; color:var(--h3-accent); letter-spacing:.03em;
  text-shadow:0 0 12px color-mix(in srgb, var(--h3-accent) 45%, transparent); }
.gcast-run.stopping .ttl { color:#ffb020; text-shadow:0 0 12px #ffb02066; }
.gcast-run .tag { margin-left:auto; font-size:9px; font-weight:700; letter-spacing:.08em;
  text-transform:uppercase; color:var(--h3-accent); border-radius:999px; padding:1px 7px;
  border:1px solid color-mix(in srgb, var(--h3-accent) 45%, transparent); }
.gcast-run .tag.up { color:#ff9a2e; border-color:#ff9a2e73; }
.gcast-run .msg { font-family:ui-monospace,Consolas,monospace; font-size:12.5px; color:#ededed;
  white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.gcast-run .pips { display:flex; gap:4px; flex-wrap:wrap; }
.gcast-run .pip { flex:1 1 0; min-width:8px; max-width:46px; height:5px; border-radius:999px;
  background:#2c2c2c; box-shadow:inset 0 1px 2px #0009; }
.gcast-run .pip.done { background:var(--h3-accent); box-shadow:0 0 6px color-mix(in srgb, var(--h3-accent) 55%, transparent); }
.gcast-run .pip.cur { background:color-mix(in srgb, var(--h3-accent) 55%, #2c2c2c);
  animation:gcast-run-pip 1s ease-in-out infinite alternate; }
@keyframes gcast-run-pip { to { background:var(--h3-accent); } }
.gcast-run .track { position:relative; height:7px; border-radius:999px; overflow:hidden;
  background:#2b2b2b; box-shadow:inset 0 1px 2px #0009; }
.gcast-run .fill { position:absolute; left:0; top:0; bottom:0; width:0%; border-radius:999px;
  overflow:hidden; transition:width .2s linear;
  background:linear-gradient(90deg, color-mix(in srgb, var(--h3-accent) 70%, #000), var(--h3-accent));
  box-shadow:0 0 10px color-mix(in srgb, var(--h3-accent) 60%, transparent); }
.gcast-run .fill::after { content:""; position:absolute; top:0; bottom:0; left:-40%; width:40%;
  background:linear-gradient(90deg, transparent, #ffffff70, transparent);
  animation:gcast-run-sheen 1.3s ease-in-out infinite; }
@keyframes gcast-run-sheen { to { left:110%; } }
.gcast-run .track.wait .fill { width:28% !important; transition:none;
  animation:gcast-run-wait 1.1s ease-in-out infinite alternate; }
@keyframes gcast-run-wait { from { margin-left:0%; } to { margin-left:72%; } }
.gcast-run .row { display:flex; justify-content:space-between; gap:10px;
  font-size:10px; color:#8c8c8c; font-variant-numeric:tabular-nums; }
.gcast-run .row .node { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.gcast-run .row .pct { color:var(--h3-accent); font-weight:700; }
.gcast-run .sub { font-size:10px; color:var(--h3-dim); min-height:12px; }
.gcast-run .stats { display:grid; grid-template-columns:repeat(4, 1fr); gap:6px;
  border-top:1px solid #ffffff12; padding-top:8px; }
.gcast-run .stat { display:flex; flex-direction:column; align-items:center; gap:1px; }
.gcast-run .stat b { font-size:11.5px; color:#e6e6e6; font-weight:600;
  font-family:ui-monospace,Consolas,monospace; font-variant-numeric:tabular-nums; }
.gcast-run .stat span { font-size:9px; color:#777; text-transform:uppercase; letter-spacing:.06em; }
.gcast-run .last { font-size:10px; color:#777; text-align:center;
  white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.gcast-run .last b { color:#aaa; font-weight:500; }
.gcast-run .stopbtn { align-self:center; margin-top:2px; }
.gcast-shots-foot.run .lbl { color:var(--h3-accent); }
.gcast-runmode { background:#191919; color:#ccc; border:1px solid #333; border-radius:4px;
  font-size:10px; padding:2px 4px; font-family:inherit; }
.gcast-shots-foot.run .gcast-chk { font-size:10px; gap:4px; }
/* One box: the Scope on top, Render and Assemble side by side under it, so
   it reads as the setting of BOTH buttons and not just the one beside it. */
.gcast-scopebox { display:flex; flex-direction:column; gap:6px; width:100%;
  border:1px solid var(--h3-line); border-radius:7px; padding:7px 8px;
  background:#ffffff05; box-sizing:border-box; }
.gcast-scopebox .r1, .gcast-scopebox .r2 { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
.gcast-scopebox .both { color:var(--h3-dim); font-size:9.5px; font-style:italic; }
.gcast-scopebox .r2 .gcast-btn { flex:1 1 0; justify-content:center; padding:5px 8px; }
/* the upscale pass is a different workflow, not an extra: warn, in orange */
.gcast-chk.upwarn { color:#FFA931; }
.gcast-chk.upwarn .ico { display:inline-flex; color:#FFA931; }
/* ticked: orange text and an orange tick on a dark box, framed in orange -
   no filled block */
.gcast-chk.upwarn.on { color:#FFA931; }
.gcast-chk.upwarn.on .ico { color:#FFA931; }
.gcast-chk.upwarn input { appearance:none; -webkit-appearance:none; margin:0;
  width:13px; height:13px; flex:0 0 auto; border:1px solid #FFA931; border-radius:3px;
  background:#141414; display:inline-grid; place-content:center; cursor:pointer; }
.gcast-chk.upwarn input:checked::after { content:""; width:7px; height:4px; margin-top:-2px;
  border-left:2px solid #FFA931; border-bottom:2px solid #FFA931; transform:rotate(-45deg); }
.gcast-chk.upwarn.on input { border-color:#FFA931; }
.gcast-btn.run { border-color:var(--h3-accent); color:var(--h3-accent); }
.gcast-btn.run:hover:not([disabled]) { background:#ff9f4318; }
.gcast-btn.run { display:inline-flex; align-items:center; gap:5px; }
.gcast-btn.asm { display:inline-flex; align-items:center; gap:5px; }
.gcast-btn.asm .ico { flex:0 0 auto; pointer-events:none; }
.gcast-asmnote { font-family:ui-monospace,Consolas,monospace; font-size:10px; color:var(--h3-dim);
  padding:4px 2px 0; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.gcast-asmnote.err { color:#ff7a7a; }
.gcast-btn.run .ico { flex:0 0 auto; pointer-events:none; transition:transform .18s; }
.gcast-btn.run:hover:not([disabled]) .ico { transform:translate(1px,-1px); }
.gcast-x { all:unset; pointer-events:auto; cursor:pointer; margin-left:auto; color:var(--h3-dim); padding:0 3px;
  border-radius:3px; font-size:12px; line-height:1; }
.gcast-x:hover { color:#ff7a7a; background:#ff7a7a1a; }

/* media cards ------------------------------------------------------- */
.gcast-media { background:var(--h3-panel); border:1px solid var(--h3-line); border-radius:7px;
  padding:7px; display:flex; flex-direction:column; gap:6px; }
.gcast-media.filled { border-color:var(--h3-accent); }
/* Amber, not the accent: the continuation is not a reference, it is where this
   clip picks up from. Different job, different colour, so the eye never files
   it with the slots either side of it. */
.gcast-media.cont { background:#221c15; border-color:#4d3b22; }
.gcast-media.cont.filled { border-color:#ff9f43; }
.gcast-media.cont .gcast-cap { color:#e8a758; }
.gcast-media.cont .gcast-ico { color:#ff9f43; display:flex; flex:0 0 auto; }
.gcast-media.cont .gcast-chk { color:#e8a758; }
.gcast-media .gcast-thumb { aspect-ratio:16/9; border-radius:5px; overflow:hidden; cursor:pointer; }
/* An extra column makes every card narrower, and a 16/9 thumb then makes the
   whole row SHORTER - spare height goes to the prompt, so the prompt visibly
   grew. Squarer thumbs put the row back at the height it had with three cards,
   and nothing below it moves.
   Source order matters here: same specificity as the 16/9 rule above, so this
   has to come AFTER it or it never applies. */
.gcast-grid.med4 .gcast-thumb { aspect-ratio:16/9; }
.gcast-grid.fl3 .gcast-thumb { aspect-ratio:16/9; }
/* An EMPTY video card: the card itself, not the well. Its own grey at the
   top, grading down into near-black with a fine dot grid at the bottom, so
   the empty lower half reads as a surface rather than dead space. Filled
   cards and drop targets keep their plain background. */
.gcast-media.vid:not(.filled):not(.drop) {
  background:
    linear-gradient(180deg, var(--h3-panel) 0%, var(--h3-panel) 30%, transparent 100%),
    radial-gradient(rgba(255,255,255,.07) .7px, transparent 1.1px) 0 0 / 6px 6px,
    #0d0d0d; }
.gcast-media.vid.cont:not(.filled):not(.drop) {
  background:
    linear-gradient(180deg, #221c15 0%, #221c15 30%, transparent 100%),
    radial-gradient(rgba(255,190,120,.07) .7px, transparent 1.1px) 0 0 / 6px 6px,
    #0e0b08; }

/* project timeline ----------------------------------------------------
   The whole film across the top of the node: one block per clip, width in
   proportion to its real length - honestly, so the ruler above means what it
   says. A short clip really is a narrow block; zoom in to work with it.
   Colour comes from the clip's id rather than its position, so a block keeps
   its colour when the film is reordered and can be followed while dragging. */
.gcast-tl { display:flex; flex-direction:column; gap:2px; }
.gcast-tl.off { display:none; }
.gcast-tl .head { display:flex; align-items:flex-end; gap:5px; }
.gcast-tl .tools { display:flex; gap:3px; flex:0 0 auto; padding-bottom:1px; }
.gcast-tl .tools button { width:17px; height:15px; padding:0; display:grid;
  place-items:center; background:var(--h3-well); color:var(--h3-dim);
  border:1px solid var(--h3-line); border-radius:4px; cursor:pointer;
  transition:color .12s ease, border-color .12s ease; }
.gcast-tl .tools button:hover:not(:disabled) { color:var(--h3-txt); border-color:var(--h3-accent); }
.gcast-tl .tools button:disabled { opacity:.35; cursor:default; }
.gcast-tl .tools button.danger:hover:not(:disabled) { color:#ff8a8a; border-color:#ff8a8a; }
.gcast-tl .tools svg { width:9px; height:9px; fill:none; stroke:currentColor;
  stroke-width:1.7; stroke-linecap:round; stroke-linejoin:round; }
/* a block too narrow for a label shows none rather than a clipped one */
.gcast-tl .clip.tiny { padding:0 2px; }
.gcast-tl .clip.tiny .nm, .gcast-tl .clip.tiny .du { display:none; }
.gcast-tl .clip input { width:100%; box-sizing:border-box; font-size:10px;
  padding:1px 3px; border-radius:3px; border:1px solid var(--h3-accent);
  background:rgba(0,0,0,.6); color:#fff; outline:none; }
/* The ruler is a pan surface as well as a scale. Once the strip overflows
   there is no empty track left to grab -- every pixel of it is a block --
   so without this the only way to scroll a long film is the wheel. */
.gcast-tl .rule { position:relative; height:13px; overflow:hidden;
  touch-action:none; flex:1 1 auto; min-width:0; }
.gcast-tl .rule.pannable { cursor:grab; }
.gcast-tl .rule.panning { cursor:grabbing; }
.gcast-tl .rule .t { position:absolute; bottom:0; width:1px; height:3px;
  background:var(--h3-dim); opacity:.32; }
.gcast-tl .rule .t.maj { height:6px; opacity:.65; }
/* Latent band: which clips have a saved latent beside their draft render.
   ComfyUI's own LATENT colour. Full spans the clip, tail-only sits over the
   last 39 frames - the part latent hold actually uses. */
.gcast-tl .rule .lat { position:absolute; bottom:0; height:4px; border-radius:2px;
  background:#FF9CF9; pointer-events:none; }
.gcast-tl .rule .lat.tail { opacity:.8; }
/* the upscale's tail latent, stacked over the draft band */
.gcast-tl .rule .lat.up { bottom:5px; height:3px; background:#FFA931; }
.gcast-tl .rule .lat.up.none { background:none; border:1px dashed #FFA931; height:1px; opacity:.7; }
.gcast-tl .rule .latlbl { position:absolute; left:0; top:0; line-height:1;
  font-family:ui-monospace,Consolas,monospace; font-size:8px; color:#FF9CF9;
  pointer-events:none; }
.gcast-seg.lat button[aria-pressed="true"] { background:#FF9CF9; color:#101010; }
.gcast-seg.lat button:focus-visible { outline-color:#FF9CF9; }
.gcast-tl .rule .lbl { position:absolute; top:0; margin-left:3px; line-height:1;
  font-family:ui-monospace,Consolas,monospace; font-size:8px; color:var(--h3-dim);
  opacity:.75; }
.gcast-tl .view { position:relative; height:41px; overflow:hidden; border-radius:7px;
  background:var(--h3-well); box-shadow:inset 0 1px 3px rgba(0,0,0,.38);
  touch-action:none; }
.gcast-tl .view.pannable { cursor:grab; }
.gcast-tl .view.panning { cursor:grabbing; }
/* panned by left, not by transform: a transformed layer inside the canvas
   zoom is rasterised at one scale and composited at another, which is what
   put the prompt colouring a letter out. Nothing here has to line up with a
   caret, but the text would still soften for no gain. */
.gcast-tl .strip { position:absolute; top:0; bottom:0; }
.gcast-tl .clip { position:absolute; top:0; bottom:0; border-radius:6px;
  box-sizing:border-box; padding:0 7px 0 12px; overflow:hidden; cursor:pointer;
  display:flex; flex-direction:column; justify-content:center; gap:1px;
  /* A card, not a colour block: near-black body with the clip's colour as a
     solid edge down the left and a bloom off it. That replaces the old dark
     ramp, which existed because colours are keyed to clip IDENTITY, so two
     neighbours can draw the same colour and a shared edge between two flat
     fills is invisible. A hard colour bar at every block start says it louder.
     The bloom is a background stop rather than a shadow on the bar, because
     the block clips its own overflow for the label ellipsis. */
  background:linear-gradient(90deg, var(--cg, #ffffff1a) 0px, var(--cw, #ffffff0f) 24px,
             #ffffff00 66%), var(--h3-panel);
  box-shadow:inset 0 0 0 2px #ffffff17, 0 1px 3px rgba(0,0,0,.45);
  /* left is transitioned so the blocks SLIDE apart to open the gap while you
     drag. A 2px marker on top of six saturated colours was not readable, and
     a line tells you where it lands without showing you what it will look
     like. Repainting after the drop writes the same positions, so there is
     no jump when the real order takes over. */
  transition:left .15s cubic-bezier(.2,.7,.3,1), filter .12s ease, box-shadow .12s ease; }
.gcast-tl .clip::before { content:""; position:absolute; left:0; top:0; bottom:0;
  width:4px; border-radius:6px 0 0 6px; background:var(--c, #444); }
.gcast-tl .clip.nomove { transition:filter .12s ease, box-shadow .12s ease; }
.gcast-tl .clip .nm { font-size:12px; line-height:1.15; color:#fff; opacity:.96;
  text-shadow:0 1px 2px rgba(0,0,0,.55); white-space:nowrap; overflow:hidden;
  text-overflow:ellipsis; }
.gcast-tl .clip .du { font-family:ui-monospace,Consolas,monospace; font-size:9.5px;
  line-height:1; color:#fff; opacity:.66; text-shadow:0 1px 2px rgba(0,0,0,.55);
  white-space:nowrap; }
.gcast-tl .clip:hover { filter:brightness(1.18); }
/* Skipped clips stay legible but plainly out of the run: greyed and dropped
   back, never hidden and never a different height -- the timeline is how you
   read the shape of the project, and a block that changes size when you skip
   it makes the whole strip jump. Grey reads at any zoom, including blocks too
   narrow to carry the dot. */
.gcast-tl .clip.off { filter:grayscale(1); opacity:.45; }
.gcast-tl .clip.off:hover { filter:grayscale(1) brightness(1.3); opacity:.62; }
.gcast-tl .clip.off .nm { opacity:.8; }
/* The dot is the CONTROL, and it degrades where the state does not: below a
   readable width it would be a 6px target sitting on a draggable block, which
   is a mis-click waiting to happen. The block still shows its state; you just
   toggle it from the project list or with Alt-click. */
.gcast-tl .clip .sk { position:absolute; top:3px; right:4px; width:13px; height:13px;
  border:0; padding:0; border-radius:50%; background:#00000059; color:#fff;
  font-size:8px; line-height:13px; text-align:center; cursor:pointer;
  opacity:.5; transition:opacity .12s ease, background .12s ease; z-index:2; }
.gcast-tl .clip .sk:hover { opacity:1; background:#000000a6; }
.gcast-tl .clip.off .sk { opacity:.9; }
.gcast-tl .clip.hasdot { padding-right:21px; }
.gcast-tl .clip.on { box-shadow:inset 0 0 0 2px var(--h3-accent), 0 2px 7px rgba(0,0,0,.55);
  /* The selected clip carries its OWN colour harder rather than a glow - the
     strip clips overflow, so a glow would be cut flat top and bottom. Same
     hue as the edge, stronger at the bar and reaching right across the block. */
  background:linear-gradient(90deg, var(--cgs, #ffffff30) 0px, var(--cws, #ffffff1c) 38px,
             var(--cfs, #ffffff0c) 100%), var(--h3-panel); }
.gcast-tl .clip.on .nm { opacity:1; }
.gcast-tl .clip.lifted { opacity:.3; }
/* where the dragged clip would land */
.gcast-tl .drop { position:absolute; top:-1px; bottom:-1px; width:3px; margin-left:-1.5px;
  background:#fff; border-radius:2px;
  box-shadow:0 0 0 1px rgba(0,0,0,.55), 0 0 9px rgba(255,255,255,.75);
  pointer-events:none; z-index:3; }
/* Links. A linked pair is drawn as one run: no gap between the blocks, the
   touching corners squared off, and an accent rule along the bottom of every
   block in the run - readable at any zoom, including blocks too narrow for
   the button. The rule is an ::after because the block clips its own
   overflow and ::before is already the colour edge. */
.gcast-tl .clip.lp { border-top-left-radius:0; border-bottom-left-radius:0; }
.gcast-tl .clip.lp::before { border-radius:0; }
.gcast-tl .clip.ln { border-top-right-radius:0; border-bottom-right-radius:0; }
.gcast-tl .clip.lk::after { content:""; position:absolute; left:0; right:0; bottom:0;
  height:2px; opacity:.9; pointer-events:none;
  /* dashed, like a chain: 6px on, 4px off */
  /* the CONTINUE FROM orange: a link is that slot, seen from the timeline */
  background:repeating-linear-gradient(90deg, #ff9f43 0 6px, transparent 6px 10px); }
/* The control sits ON the seam, in the strip rather than in either block -
   both blocks clip their overflow, so a child of one could not straddle the
   edge. Invisible at rest when unlinked so it does not litter every boundary;
   the whole strip reveals them on hover. Linked ones stay lit. */
.gcast-tl .lnk { position:absolute; top:calc(50% - 8px); width:16px; height:16px;
  margin-left:-8px; padding:0; border:1px solid #ffffff38; border-radius:50%;
  background:#141414e6; color:#bdbdbd; display:grid; place-items:center;
  cursor:pointer; pointer-events:auto; z-index:4; opacity:0;
  transition:opacity .12s ease, border-color .12s ease, color .12s ease; }
.gcast-tl .lnk svg { width:10px; height:10px; fill:none; stroke:currentColor;
  stroke-width:1.5; stroke-linecap:round; }
.gcast-tl .view:hover .lnk { opacity:.6; }
.gcast-tl .lnk:hover { opacity:1; color:#fff; border-color:#ff9f43; }
.gcast-tl .lnk.on { opacity:1; background:#ff9f43; border-color:#ff9f43;
  color:#111; }
.gcast-tl .view:hover .lnk.on { opacity:1; }
/* Blocks slide during a drag and the seams move with them, so the controls
   would sit on boundaries that no longer exist. Gone until the drop repaints. */
.gcast-tl .strip.dragging .lnk { display:none; }
.gcast-tl .clip.virtual { cursor:default; }
.gcast-wav { width:100%; height:34px; background:var(--h3-well); border-radius:5px; cursor:pointer;
  display:flex; align-items:center; justify-content:center; color:#525252; font-size:11px; }

/* timeline audio ---------------------------------------------------- */
.gcast-audwrap { display:flex; flex-direction:column; gap:6px; }
.gcast-audhead { display:flex; align-items:center; gap:10px; min-height:20px; }
.gcast-seg.mini button { padding:1px 10px; font-size:10px; }
.gcast-audhead .gcast-need { font-size:9.5px; }
/* One tone per slot, so a card and its block on the lane pair up at a glance.
   None of them is the accent: the accent already means "this mode". */
.gcast-audwrap { --gc-l1:#ffb35c; --gc-l2:#ff7ab6; --gc-l3:#a97bff; }
.gcast-ldot { width:7px; height:7px; border-radius:50%; flex:0 0 auto; }
.gcast-ldot.l1 { background:var(--gc-l1); } .gcast-ldot.l2 { background:var(--gc-l2); }
.gcast-ldot.l3 { background:var(--gc-l3); }
.gcast-lane { position:relative; background:var(--h3-panel); border:1px solid var(--h3-line);
  border-radius:7px; padding:3px 6px 6px; user-select:none;
  display:flex; align-items:center; gap:7px; }
/* ruler + bed; the play button sits beside it, so nothing gets taller */
.gcast-lane .lbody { position:relative; flex:1 1 auto; min-width:0; }
.gcast-lane.drop { border-color:var(--h3-accent); background:var(--h3-accent-dim); }
.gcast-lplay { all:unset; box-sizing:border-box; flex:0 0 auto; width:24px; height:24px;
  border-radius:50%; display:flex; align-items:center; justify-content:center; cursor:pointer;
  color:var(--h3-accent); border:1px solid var(--h3-accent); background:var(--h3-accent-dim); }
.gcast-lplay:hover { background:color-mix(in srgb, var(--h3-accent) 30%, #1a1a1a); }
.gcast-lplay.busy { opacity:.55; cursor:progress; }
.gcast-lplay svg { display:block; }
/* the ruler is the scrub bar: click or drag anywhere on it */
.gcast-lane .ruler.scrub { cursor:ew-resize; }
.gcast-lane .ruler.scrub:hover { background:#ffffff08; border-radius:3px; }
.gcast-lane .lhead { position:absolute; top:0; bottom:0; width:0; border-left:2px solid #ff3b3b;
  margin-left:-1px; pointer-events:none; z-index:4; box-shadow:0 0 4px #ff3b3b88; }
.gcast-lane .lhead::before { content:""; position:absolute; top:0; left:-5px; border:4px solid transparent;
  border-top:6px solid #ff3b3b; border-bottom:0; }
.gcast-lane .lhead.idle { border-left-color:#ff3b3bb0; box-shadow:none; }
.gcast-lane .lhead.idle::before { border-top-color:#ff3b3bb0; }
.gcast-lane .ruler { position:relative; height:12px; }
.gcast-lane .tk { position:absolute; top:6px; bottom:0; border-left:1px solid #3a3a3a; }
.gcast-lane .tk span { position:absolute; top:-7px; left:3px; font:9px ui-monospace,Consolas,monospace;
  color:var(--h3-label); white-space:nowrap; }
.gcast-lane .bed { position:relative; height:26px; border-radius:5px; overflow:hidden;
  background:repeating-linear-gradient(135deg, #171717 0 6px, #1c1c1c 6px 12px); }
.gcast-lane .bed.withsong { height:34px; }
.gcast-lane .gap { position:absolute; top:0; bottom:0; display:flex; align-items:center; justify-content:center;
  font-size:9.5px; letter-spacing:.12em; text-transform:uppercase; color:#4a4a4a; pointer-events:none; }
.gcast-lane .song { position:absolute; left:0; right:0; bottom:0; height:9px; background:var(--h3-accent-dim);
  border-top:1px solid var(--h3-accent); color:var(--h3-accent); font:8.5px/9px ui-monospace,Consolas,monospace;
  padding-left:5px; white-space:nowrap; overflow:hidden; }
.gcast-lane .blk { position:absolute; top:2px; height:20px; border-radius:4px; cursor:grab;
  display:flex; align-items:center; gap:6px; padding:0 9px; box-sizing:border-box; overflow:hidden;
  background:color-mix(in srgb, var(--gc-tone) 26%, #1a1a1a); border:1px solid var(--gc-tone);
  color:#f0f0f0; font-size:10px; white-space:nowrap; touch-action:none; outline:none; }
.gcast-lane .blk.l1 { --gc-tone:var(--gc-l1); } .gcast-lane .blk.l2 { --gc-tone:var(--gc-l2); }
.gcast-lane .blk.l3 { --gc-tone:var(--gc-l3); }
.gcast-lane .blk:hover, .gcast-lane .blk:focus-visible { background:color-mix(in srgb, var(--gc-tone) 40%, #1a1a1a); }
.gcast-lane .blk.drag { cursor:grabbing; box-shadow:0 0 0 1px #fff4, 0 4px 14px #000a; z-index:3; }
/* held below 1: H3 may rework it, so the block reads lighter */
.gcast-lane .blk.soft { border-style:dashed; }
/* the trim runs past the clip's end and is cut there */
.gcast-lane .blk.cut { border-right:2px solid #e8a758; }
.gcast-lane .blk .lbl { overflow:hidden; text-overflow:ellipsis; min-width:0; flex:1 1 auto; }
.gcast-lane .blk .tip { font:9px ui-monospace,Consolas,monospace; color:#ffffffaa; flex:0 0 auto; }
.gcast-lane .blk .edge { position:absolute; top:0; bottom:0; width:7px; cursor:ew-resize; }
.gcast-lane .blk .edge.a { left:0; } .gcast-lane .blk .edge.b { right:0; }
.gcast-lane .blk .edge:hover { background:#ffffff22; }
.gcast-lane .bed.withsong .blk { top:2px; }
.gcast-place { display:grid; grid-template-columns:repeat(5, minmax(0,1fr)); gap:4px; margin-top:5px; }
.gcast-pf { display:flex; flex-direction:column; gap:1px; min-width:0; }
.gcast-pf span { font-size:8.5px; letter-spacing:.1em; text-transform:uppercase; color:var(--h3-label); }
.gcast-pf input { width:100%; box-sizing:border-box; background:var(--h3-well); color:var(--h3-txt);
  border:1px solid var(--h3-line); border-radius:4px; padding:2px 3px; font:10px ui-monospace,Consolas,monospace; }
.gcast-pf input:focus { outline:none; border-color:var(--h3-accent); }
.gcast-pread { grid-column:1 / -1; font:9.5px ui-monospace,Consolas,monospace; color:var(--h3-dim); }
.gcast-pread.warn { color:#e8a758; }

.gcast-trim { padding:2px 0 0; }
.gcast-track { position:relative; height:44px; cursor:pointer;
  background:var(--h3-well); border-radius:5px; overflow:hidden; }
.gcast-wave { position:absolute; inset:0; width:100%; height:100%; display:block; }
.gcast-wavlabel { position:absolute; inset:0; display:flex; align-items:flex-start;
  justify-content:center; padding-top:2px; font-size:10.5px; color:var(--h3-dim);
  pointer-events:none; text-shadow:0 1px 4px #000, 0 0 10px #000; letter-spacing:.02em; }
.gcast-wavlabel span { overflow:hidden; white-space:nowrap; text-overflow:ellipsis;
  max-width:100%; }
/* A truncated name scrolls on hover so the end can be read, then goes back.
   Only the truncated ones: a name that already fits has nothing to reveal and
   should not move under the cursor.

   Two layers, and it has to be two: the span clips and stays still, the <i>
   inside it moves. Translating the clipping box itself carries its own
   overflow window along with it, so the text slides and you read exactly the
   same characters - which is what the first attempt did.

   THE LABEL NEVER TAKES THE POINTER. It is inset:0 over the whole track and
   is appended AFTER the handles, so a pointer-events:auto on it sat on top
   of hA, hB and the slide target and killed every drag - but only on clips
   whose filename happened to overflow, which is why it looked intermittent.
   The reveal hangs off the TRACK's hover instead, and the OS tooltip moved
   onto the track with it. */
.gcast-wavlabel.long span i { display:inline-block; font-style:normal;
  transition:transform 2.2s linear; }
.gcast-track:hover .gcast-wavlabel.long span { text-overflow:clip; }
.gcast-track:hover .gcast-wavlabel.long span i { transform:translateX(var(--gc-slide, 0px)); }
/* Only when a corner chip is actually present \u2014 otherwise the name gets the
   full width, which most video slots have. */
.gcast-wavlabel.inset { padding-left:74px; padding-right:74px; }
.gcast-span { position:absolute; top:0; bottom:0; background:var(--gc-wave);
  opacity:.13; pointer-events:none; }
.gcast-track.slidable { cursor:grab; }
.gcast-track.sliding { cursor:grabbing; }
.gcast-track.sliding .gcast-span { opacity:.24; }
.gcast-used { position:absolute; top:0; bottom:0; border-right:1px dashed var(--h3-dim); }
.gcast-head { position:absolute; top:0; bottom:0; width:1px; background:#fff;
  opacity:.85; display:none; pointer-events:none; }
.gcast-play { all:unset; pointer-events:auto; cursor:pointer; width:22px; height:22px; border-radius:50%;
  display:flex; align-items:center; justify-content:center; flex:0 0 auto;
  border:1px solid var(--h3-line); color:var(--h3-dim); font-size:9px; }
.gcast-play:hover { border-color:var(--h3-accent); color:var(--h3-accent); }
.gcast-play:focus-visible { outline:2px solid var(--h3-accent); outline-offset:1px; }
.gcast-play.on { border-color:var(--h3-accent); color:var(--h3-accent); }
/* 11px was wider than a short span: at 22f on a 13s clip the selection is about
   20px, so the two handles covered it completely and there was no span left to
   grab -- every slide became a jump-to-pointer instead of a relative drag.
   Visible width halved to 6px. The grab area is padded back OUTWARD only, away
   from the selection, so the handle stays easy to hit without stealing the
   middle of the window back. */
.gcast-h { position:absolute; top:4px; width:6px; height:36px; margin-left:-3px; border-radius:3px;
  background:var(--gc-wave); cursor:ew-resize; box-shadow:0 0 0 1px #101010;
  touch-action:none; }
.gcast-h::after { content:""; position:absolute; top:-3px; bottom:-3px; }
.gcast-h.a::after { left:-5px; right:0; }
.gcast-h.b::after { left:0; right:-5px; }
.gcast-track { touch-action:none; }
.gcast-quick { display:flex; gap:4px; flex-wrap:wrap; }
.gcast-quick button { all:unset; pointer-events:auto; cursor:pointer; padding:2px 7px; border-radius:4px;
  border:1px solid var(--h3-line); font-family:ui-monospace,Consolas,monospace;
  font-size:10px; color:var(--h3-dim); }
.gcast-quick button:hover { border-color:var(--h3-accent); color:var(--h3-accent); }
.gcast-quick button:focus-visible { outline:2px solid var(--h3-accent); outline-offset:1px; }
.gcast-h:focus-visible { outline:2px solid #fff; outline-offset:1px; }
.gcast-times { display:flex; align-items:center; gap:7px; justify-content:space-between;
  font-family:ui-monospace,Consolas,monospace; font-size:10px; color:var(--h3-dim); }
.gcast-chk { display:flex; align-items:center; gap:5px; font-size:11px; color:var(--h3-dim);
  cursor:pointer; user-select:none; }
.gcast-chk input { accent-color:var(--h3-accent); margin:0; }

/* prompt ------------------------------------------------------------ */
/* pWrap is a positioned parent so the gutter can be placed against it.
   MUST be declared before .gcast-promptlayer: equal specificity, later wins,
   and the expanded layer has to stay absolute or its top/left/right/bottom
   read as offsets and shove the prompt out of the node. */
.gcast-pwrap { position:relative; }
.gcast-promptlayer {
  position:absolute; left:10px; right:10px; bottom:10px; z-index:40;
  background:var(--h3-panel); border:1px solid var(--h3-line); border-radius:10px;
  padding:9px 11px 11px; display:flex; flex-direction:column; gap:6px;
  box-shadow:0 20px 50px #000c, 0 2px 10px #0008;
}
.gcast-promptlayer textarea { flex:1 1 auto; min-height:0; }
/* fl2va has only two slots, so the prompt takes the leftover room */
.gcast-promptfill { flex:1 1 auto; min-height:0; }
.gcast-promptfill textarea { flex:1 1 auto; }
.gcast-phead { display:flex; align-items:center; gap:8px; }

/* shot timeline: one thin band across the node standing for the whole clip,
   split where the [Shot N] markers say. Reading a shot list as timestamps
   buried in prose is the slow way to notice that shot 3 starts after the
   clip has ended. */
/* the prompt's left margin, colour-matched to the timeline segments */
/* clip-path as well as overflow: the dots are moved by a compositor-driven
   transform below, and clip-path clips a transformed descendant reliably. */
.gcast-gutter { position:absolute; width:6px; overflow:hidden; clip-path:inset(0);
  pointer-events:none; z-index:1; }
.gcast-gutter .inner { position:absolute; left:0; right:0; top:0; bottom:0; }
.gcast-gutter .dot { position:absolute; left:0; width:6px; height:6px; border-radius:50%; }

/* Zero-lag scroll sync where the browser supports it.
   A JS scroll listener always runs a frame after the compositor has already
   moved the text, which is the visible lag. Binding the transform to the
   textarea's own scroll timeline moves the dots in the SAME frame. Falls back
   to repainting from scrollTop when unsupported. */
.gcast-pwrap { timeline-scope: --gcastPrompt; }
.gcast-pwrap > textarea { scroll-timeline-name: --gcastPrompt; scroll-timeline-axis: y; }
.gcast-gutter .inner.sdriven { animation: gcast-gutter-scroll linear both;
  animation-timeline: --gcastPrompt; }
@keyframes gcast-gutter-scroll {
  from { transform: translateY(0); }
  to   { transform: translateY(var(--gcast-scroll-max, 0px)); }
}
/* offscreen twin of the textarea, used only to measure where each marker lands */
.gcast-mirror { position:absolute; left:-99999px; top:0; visibility:hidden;
  pointer-events:none; }
.gcast-shotbar { display:flex; flex-direction:column; gap:2px; }
.gcast-shotbar .ruler { position:relative; height:11px; }
.gcast-shotbar .ruler .t { position:absolute; bottom:0; width:1px;
  background:var(--h3-dim); opacity:.4; }
.gcast-shotbar .ruler .t.maj { opacity:.75; }
.gcast-shotbar .ruler .lbl { position:absolute; top:0; margin-left:3px; line-height:1;
  font-family:ui-monospace,Consolas,monospace; font-size:8px; color:var(--h3-dim); }
.gcast-shotbar .band { position:relative; display:flex; height:22px; width:100%;
  border-radius:5px; background:var(--h3-well); gap:3px; }
/* Wide grab area, thin visible line. 17px is easy to catch on a busy strip,
   but what you SEE stays a 2px seam - a 17px marker would cover the very
   segment edge you are trying to place. */
.gcast-shotbar .bnd { position:absolute; top:0; bottom:0; width:17px;
  margin-left:-8px; cursor:col-resize; touch-action:none; z-index:3; }
.gcast-shotbar .bnd::after { content:""; position:absolute; left:7px; top:0; bottom:0;
  width:2px; border-radius:1px; background:#fff; opacity:0; transition:.12s; }
.gcast-shotbar .bnd:hover::after { opacity:.55; }
.gcast-shotbar .bnd.on::after { opacity:1; background:var(--h3-txt); }
/* Each shot is a card: near-black body, a solid colour edge down its left and
   a bloom off that edge. The 3px gaps between cards are what now reads as the
   boundary, so the drag seam is invisible at rest and only appears on hover -
   two lines saying the same thing was noise. --sc/--scw/--scg come in inline
   from paintSeg(). */
.gcast-shotbar .seg { position:relative; height:100%; min-width:0; overflow:hidden;
  display:flex; align-items:center; border-radius:6px;
  background:linear-gradient(90deg, var(--scg, #ffffff1a) 0px, var(--scw, #ffffff0f) 20px,
             #ffffff00 62%), var(--h3-panel);
  box-shadow:inset 0 0 0 2px #ffffff17, 0 1px 3px #00000059; }
/* The bloom is a background stop, not a shadow on this bar: the card clips its
   own overflow for the label ellipsis, so an outer box-shadow here would be cut
   off square instead of falling away. */
.gcast-shotbar .seg::before { content:""; position:absolute; left:0; top:0; bottom:0;
  width:4px; border-radius:6px 0 0 6px; background:var(--sc, transparent); }
.gcast-shotbar .seg.lead::before { display:none; }
/* White ink, with a soft shadow so it survives the lighter colours in the
   cycle (the ochre and the sand) as well as the blues. Left padding clears
   the colour edge and its bloom. */
.gcast-shotbar .seg .lab { min-width:0; padding:0 6px 0 11px; font-size:10px; line-height:1;
  color:#fff; opacity:.96; text-shadow:0 1px 2px rgba(0,0,0,.55);
  white-space:nowrap; overflow:hidden; text-overflow:ellipsis; pointer-events:none; }
/* Overlay, not a background layer - the body is a gradient now and a
   background-image would replace it. */
.gcast-shotbar .seg.past::after { content:""; position:absolute; inset:0;
  pointer-events:none; background:repeating-linear-gradient(
  45deg, #00000000 0 3px, #00000059 3px 6px); }
.gcast-shotbar .note { font-family:ui-monospace,Consolas,monospace; font-size:9.5px;
  color:var(--h3-dim); }
.gcast-shotbar .note.warn { color:#e0a35c; }
.gcast-pace { display:flex; align-items:center; gap:7px; }
.gcast-pace input[type="range"] { width:104px; accent-color:var(--h3-accent);
  pointer-events:auto; cursor:pointer; }
.gcast-ok { color:var(--gc-wave); }
.gcast-phead .spacer { margin-left:auto; }
.gcast-phead button { padding:2px 9px; font-size:10.5px; }
.gcast-chips { display:flex; flex-wrap:wrap; gap:5px; }
.gcast-chip { all:unset; pointer-events:auto; cursor:pointer; display:flex; align-items:center; gap:5px;
  background:var(--h3-raise); border:1px solid var(--h3-line); border-radius:20px;
  padding:2px 9px 2px 2px; font-family:ui-monospace,Consolas,monospace; font-size:10.5px;
  color:var(--h3-txt); transition:.13s; }
.gcast-chip:hover { border-color:var(--h3-accent); }
.gcast-chip.on { border-color:var(--h3-accent); background:var(--h3-accent-dim); }
.gcast-chip.on span:last-child { color:var(--h3-accent); }
.gcast-chip img, .gcast-chip video { width:18px; height:18px; border-radius:50%; object-fit:cover; }
.gcast-chip .glyph { width:18px; height:18px; border-radius:50%; background:var(--h3-bg);
  display:flex; align-items:center; justify-content:center; font-size:9px; color:var(--h3-accent); }
.gcast textarea { background:var(--h3-bg); color:var(--h3-txt); border:1px solid var(--h3-line);
  border-radius:7px; padding:8px 9px; font-family:inherit; font-size:12px; line-height:1.5;
  /* resize:none, not vertical. The browser's own grip writes an INLINE height
     onto the element, which outranks the flex fill and cannot be undone by
     anything the layout does - the panel then stays taller than the node
     however small the node is dragged, and the two come unstuck. The prompt
     already grows with the node; that is the handle. */
  resize:none; width:100%; box-sizing:border-box; outline:none;
  overflow-y:auto; overscroll-behavior:contain; }

/* @tag colouring in the prompt ---------------------------------------
   A textarea STILL cannot colour a range of its own text - same wall the
   gutter hit. So the text you read is drawn by a BACKDROP div sitting
   exactly under the box, and the textarea's own text is made transparent.
   The textarea keeps the caret, the selection, undo, IME, spellcheck and
   every listener already wired to it; nothing reads or writes through the
   backdrop, which is inert (pointer-events:none) and never focusable.

   The one thing that can go wrong is the backdrop wrapping differently
   from the textarea, which would put the visible text out of step with the
   caret. syncHL() checks the two heights on every paint and turns the
   whole thing off if they disagree, so the worst case is the plain white
   prompt that was there before - never an unusable one. */
.gcast-hl { position:absolute; overflow:hidden;
  pointer-events:none; z-index:0; border-radius:7px; background:var(--h3-bg); }
/* NO transform and NO will-change on this layer, deliberately. Promoting it
   to its own composited layer - which will-change does, and clip-path can -
   gets it rasterized at one scale and then scaled again by the canvas zoom.
   At a fractional zoom the glyphs come out a hair off size, so the text
   drifts sideways along each line: nothing at the left margin, a letter or
   two by mid-line, and the caret then sits over the wrong character. It
   looks perfect at whatever zooms happen to round clean, which is what makes
   it confusing. Scrolling moves plain top instead - the same way the
   textarea moves its own text. */
.gcast-hl .inner { position:absolute; color:var(--h3-txt);
  white-space:pre-wrap; overflow-wrap:break-word;
  font-kerning:none; font-variant-ligatures:none; }
.gcast-hl .tok  { color:var(--h3-accent); }
/* an @tag that is not one of the real slot tokens - a typo, or a tag for a
   slot that was renumbered. Same amber the Prompt check uses. */
.gcast-hl .bad  { color:#ffcc66; text-decoration:underline dotted; text-underline-offset:2px; }
/* COLOUR ONLY, on every one of these. The backdrop has to lay out to exactly
   the same widths as the textarea, so nothing here may touch weight, size,
   spacing or style - a bold [Shot 2] At 00:05.000, is wider than the plain
   text the textarea draws underneath, and pushes the whole rest of that line
   out from under the caret. Underline is safe: it is drawn, not measured. */
.gcast-hl .shot { }
/* the textarea has to sit ABOVE the backdrop or its caret and selection are
   painted underneath it and disappear */
/* Kerning and ligatures OFF on both sides, and this one is not cosmetic.
   Colouring a tag wraps it in a span, and a span boundary ENDS a shaping run
   - so the pair of letters either side of every @tag is kerned in the
   textarea and not in the backdrop. Each one is a fraction of a pixel; at
   the zoom levels where those fractions round the same way you see nothing,
   and at the ones where they do not they stack up along the line until the
   caret sits over the wrong letter. Fixing the advances makes the two agree
   at every zoom. At 12px in this face there is nothing to see in the
   letters themselves. */
textarea.gcast-hl-ta { position:relative; z-index:1;
  font-kerning:none; font-variant-ligatures:none; }
/* caret-color is not optional here: it defaults to currentColor, so a
   transparent text colour takes the caret with it */
textarea.gcast-hl-ta.hlon { background:transparent; color:transparent;
  caret-color:var(--h3-txt); }
textarea.gcast-hl-ta.hlon::placeholder { color:var(--h3-label); }
/* translucent, so the coloured text behind it stays readable while selected */
textarea.gcast-hl-ta.hlon::selection { background:#ffffff30; }
/* preset bar + dialogs ------------------------------------------------ */
/* The header row carries the two things looked at most - which clip this is,
   and how to get to another one - so it sits a size up from the cards below
   rather than matching them. */
.gcast-bar { display:flex; align-items:center; gap:7px; padding:2px 0 4px; }
.gcast-bar .gcast-btn { padding:6px 12px; font-size:12px; flex:none; white-space:nowrap; }
.gcast-bar .gcast-btn.shots.nav { padding:6px 7px; }
.gcast-btn.shots .pname { display:inline-block; max-width:110px; overflow:hidden;
  text-overflow:ellipsis; vertical-align:middle; line-height:1.4; margin:-.2em 0; }
/* Only the Project button is coloured; the clip steppers and the gear sit
   in plain grey (1.4.8). The gap keeps the gear from reading as a third
   stepper. */
.gcast-btn.shots.nav.gear { margin-left:6px; padding:5px 7px;
  background:var(--h3-raise); border-color:var(--h3-line); }
.gcast-btn.shots.nav.gear .ico { color:#9a9a9a; }
.gcast-btn.shots.nav.gear:hover { border-color:#6b6b6b; }
.gcast-btn.shots.nav.gear:hover .ico { color:#e2e2e2; }
.gcast-bar .name { font-family:ui-monospace,Consolas,monospace; font-size:12.5px;
  font-weight:600; color:var(--h3-txt); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.gcast-bar .name .dirty { color:var(--h3-dim); }
.gcast-bar .name .shot { color:#c9aeff; }
/* The clip's own name, and the project it belongs to. Both are one glance
   answers to "where am I" that otherwise cost opening the project panel. The
   project sits dimmer than the clip: it changes far less often, so it should
   read as context rather than compete with the clip name. */
.gcast-bar .name .shotname { color:#c9aeff; }
.gcast-bar .name .projname { color:var(--h3-dim); }
.gcast-bar .name .sep { color:#4a4a4a; padding:0 2px; }
.gcast-bar .spacer { margin-left:auto; }
.gcast-btn { all:unset; pointer-events:auto; cursor:pointer; padding:4px 10px; border-radius:6px;
  border:1px solid var(--h3-line); background:var(--h3-panel);
  font-size:11px; color:var(--h3-txt); transition:.13s; }
.gcast-btn:hover { border-color:var(--h3-accent); color:var(--h3-accent); }
.gcast-btn:focus-visible { outline:2px solid var(--h3-accent); outline-offset:1px; }
.gcast-btn.ghost { background:transparent; color:var(--h3-dim); }

/* shots -------------------------------------------------------------
   Outlined in the mode accent, like the REF / FL badge at the other end of
   the bar. */
.gcast-btn.shots { background:var(--h3-accent-dim); border-color:var(--h3-accent); color:var(--h3-accent); }
.gcast-btn.shots:hover { background:color-mix(in srgb, var(--h3-accent) 28%, transparent); }
/* all:unset on .gcast-btn leaves display:inline, so the glyph and the label
   need a flex box of their own to sit on one baseline. Left padding comes in
   2px to keep the button the same width it was. */
.gcast-btn.shots { display:inline-flex; align-items:center; gap:6px; padding-left:8px; }
.gcast-btn.shots .lbl { line-height:1; }
.gcast-btn.shots .ico { color:var(--h3-accent); flex:0 0 auto; pointer-events:none; transition:.13s; }
/* Clip stepper. Sits hard against the Project button so
   the three read as one control: which clip, and one step either way. Square
   and narrow on purpose - a triangle needs no label, and anything wider starts
   competing with Project for the eye. */
.gcast-clipnav { display:inline-flex; gap:2px; margin-left:4px; }
.gcast-btn.shots.nav { padding:4px 5px; gap:0;
  background:var(--h3-raise); border-color:var(--h3-line); }
.gcast-btn.shots.nav .ico { color:#9a9a9a; }
.gcast-btn.shots.nav:hover { background:var(--h3-raise); border-color:#6b6b6b; }
.gcast-btn.shots.nav:hover .ico { color:#e2e2e2; }
/* Dim, not hidden, and not wrapping: at 1/3 the left triangle has to say there
   is nothing to its left. A wrap would land you on the last clip with nothing
   on screen explaining the jump. */
.gcast-btn.shots.nav[disabled] { opacity:.3; cursor:default; }
.gcast-btn.shots.nav[disabled]:hover { border-color:var(--h3-line); }
.gcast-btn.shots.nav[disabled]:hover .ico { color:#9a9a9a; }
.gcast-shots {
  --h3-raise:#2b2b2b; --h3-line:#3b3b3b; --h3-well:#131313; --h3-panel:#212121;
  --h3-txt:#e3e3e3; --h3-dim:#979797; --h3-violet:#a97bff;
  --h3-accent:#58d1ff; --h3-accent-dim:#58d1ff26;
  font-family: ui-sans-serif, system-ui, "Segoe UI", sans-serif;
  position:fixed; z-index:80; width:336px; box-sizing:border-box;
  background:var(--h3-raise); border:1px solid var(--h3-line); border-radius:10px;
  padding:8px; box-shadow:0 14px 34px #000c; color:var(--h3-txt); font-size:11.5px;
  /* A column so the head and the three footer rows stay put and the list is
     the only thing that gives. placeShots() writes a max-height from the room
     actually on screen, so on a short display a twenty clip project still
     ends on its Render all row instead of running off the bottom. */
  display:flex; flex-direction:column; max-height:calc(100vh - 16px); }
.gcast-shots[data-mode="fl2va"] { --h3-accent:#59c14f; --h3-accent-dim:#59c14f26; }
/* Settings popover. Same shell as the project panel, narrower, no list - it is
   a short standing list of defaults, not something scrolled. */
.gcast-set { width:290px; }
.gcast-set-row { display:flex; gap:8px; align-items:flex-start; padding:7px 2px;
  cursor:pointer; }
/* Two classes deep on purpose: .gcast-shots input further down the sheet sets
   width:100% for the project panel's text fields, and at equal specificity the
   later rule wins - which sized the checkbox to the whole row and shoved the
   label out of the panel. */
.gcast-set .gcast-set-row input[type="checkbox"] { width:14px; height:14px;
  flex:0 0 auto; margin:1px 0 0; padding:0; accent-color:#a97bff; cursor:pointer; }
/* min-width:0 lets the text column shrink to the panel instead of sizing to
   its longest line and overflowing. */
.gcast-set-row .txt { flex:1 1 auto; min-width:0; }
.gcast-set-row .t { font-size:11.5px; color:var(--h3-txt); line-height:1.35; }
.gcast-set-row .d { font-size:10.5px; color:var(--h3-dim); line-height:1.45; padding-top:3px; }
/* compact: label left, control right, one line, a rule between rows */
.gcast-set-row.line { align-items:center; padding:7px 2px; border-top:1px solid var(--h3-line); }
.gcast-set-row.line .t { flex:1 1 auto; min-width:0; white-space:nowrap; overflow:hidden;
  text-overflow:ellipsis; }
.gcast-set-row.line .gcast-seg, .gcast-set-row.line .gcast-btn { flex:0 0 auto; }
.gcast-seg.small button { padding:2px 9px; font-size:10.5px; }
.gcast-btn.small { padding:2px 9px; font-size:10.5px; }
.gcast-shots input { background:var(--h3-well); color:var(--h3-txt); box-sizing:border-box;
  border:1px solid var(--h3-line); border-radius:5px; padding:4px 7px; width:100%;
  font-family:inherit; font-size:11.5px; outline:none; }
.gcast-shots input:focus { border-color:var(--h3-violet); }
.gcast-shots-head { padding-bottom:7px; flex:0 0 auto; }
.gcast-shots-title { font-size:10px; letter-spacing:.08em; text-transform:uppercase;
  color:#c9aeff; padding:0 2px 5px; }
.gcast-shots-file { font-family:ui-monospace,Consolas,monospace; font-size:9.5px;
  color:var(--h3-dim); padding:5px 2px 0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
/* flex:1 1 auto with min-height:0 lets the list shrink under a capped panel -
   without the min-height a flex item refuses to go below its content and the
   footers get pushed off screen, which is the low-res bug. */
.gcast-shots-list { flex:1 1 auto; min-height:0; max-height:min(52vh, 420px);
  overflow:auto; display:flex; flex-direction:column; gap:4px; }
/* pointer-events spelled out: all:unset would inherit a stale none (see the
   gotcha noted on the panel root) */
.gcast-sw { all:unset; pointer-events:auto; cursor:pointer; display:flex; align-items:center;
  gap:6px; padding:2px 2px 2px 6px; font-size:10px; color:var(--h3-dim); user-select:none; }
.gcast-sw:hover { color:#ddd; }
.gcast-sw .track { position:relative; width:24px; height:13px; border-radius:7px;
  background:#ffffff1c; transition:background .15s; }
.gcast-sw .knob { position:absolute; top:2px; left:2px; width:9px; height:9px; border-radius:50%;
  background:#9a9a9a; transition:left .15s, background .15s; }
.gcast-sw[aria-pressed="true"] { color:#ddd; }
.gcast-sw[aria-pressed="true"] .track { background:var(--h3-accent); }
.gcast-sw[aria-pressed="true"] .knob { left:13px; background:#fff; }
.gcast-shots-empty { color:var(--h3-dim); font-size:11px; padding:9px 4px; line-height:1.5; }
.gcast-shot { display:flex; align-items:center; gap:8px; padding:5px; border-radius:7px;
  border:1px solid transparent; cursor:pointer; }
.gcast-shot:hover { background:#ffffff0a; border-color:var(--h3-line); }
.gcast-shot.on { border-color:var(--h3-violet); background:#a97bff14; }
.gcast-shot .th { width:46px; height:30px; flex:0 0 auto; border-radius:4px; overflow:hidden;
  background:var(--h3-well); display:flex; align-items:center; justify-content:center; color:#4a4a4a; }
.gcast-shot .th img, .gcast-shot .th video { width:100%; height:100%; object-fit:cover; display:block; }
.gcast-shot .mid { min-width:0; flex:1 1 auto; }
.gcast-shot .nm { font-size:11.5px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.gcast-shot .meta { font-family:ui-monospace,Consolas,monospace; font-size:9.5px; color:var(--h3-dim); }
.gcast-shot .ctl { display:flex; gap:2px; flex:0 0 auto; opacity:0; transition:.13s; }
.gcast-shot:hover .ctl, .gcast-shot.on .ctl { opacity:1; }
.gcast-shot .ctl button { all:unset; pointer-events:auto; cursor:pointer; width:18px; height:18px;
  border-radius:4px; display:flex; align-items:center; justify-content:center;
  color:var(--h3-dim); font-size:9px; }
.gcast-shot .ctl button:hover { background:#ffffff14; color:var(--h3-txt); }
.gcast-shot .ctl button.rm:hover { background:#ff7a7a1a; color:#ff7a7a; }
/* The skip toggle sits outside .ctl and stays visible without hover: a disabled
   clip has to be readable at a glance while scanning the list, not discovered
   by pointing at it. */
.gcast-shot .skip { all:unset; pointer-events:auto; cursor:pointer; flex:0 0 auto;
                    width:18px; height:18px; border-radius:4px; text-align:center;
                    font:12px/18px ui-monospace,monospace; color:#5c5c5c; }
.gcast-shot .skip:hover { background:#ffffff14; color:var(--h3-txt); }
.gcast-shot.off .th, .gcast-shot.off .mid { opacity:.34; }
.gcast-shot.off .nm { text-decoration:line-through; }
.gcast-shot.off .skip { color:#7a6a3a; }
.gcast-shots-foot { display:flex; align-items:center; gap:5px; flex-wrap:wrap;
  flex:0 0 auto;
  padding-top:8px; margin-top:8px; border-top:1px solid var(--h3-line); }
.gcast-shots-foot.proj { border-top:none; padding-top:5px; margin-top:0; }
.gcast-shots-foot .lbl { color:var(--h3-dim); font-size:10px; letter-spacing:.04em; }
.gcast-shots-foot .spacer { margin-left:auto; }
.gcast-shots-foot .gcast-btn { padding:3px 8px; font-size:10.5px; }
/* Revert is the rescue button: violet like the rest of the project row, and
   visibly dead when there is nothing to go back to. .gcast-btn is all:unset,
   so the disabled look has to be written out - the browser's own greying is
   reset away with everything else. */
.gcast-shots-foot .gcast-btn.revert { color:var(--h3-violet); border-color:#584a78; }
.gcast-shots-foot .gcast-btn.revert:hover { border-color:#a97bff; color:#e4d6ff; }
.gcast-shots-foot .gcast-btn[disabled] { opacity:.34; cursor:default; }
.gcast-shots-foot .gcast-btn[disabled]:hover { border-color:var(--h3-line); color:var(--h3-dim); }
/* Song rows: sit between the project row and Render, no rule of their own
   above the second one so the two read as one block. */
.gcast-shots-foot.song .lbl:first-child { color:var(--h3-accent); }
.gcast-shots-foot.song.lay { border-top:none; padding-top:5px; margin-top:0; }
.gcast-shots-foot.song.lay .lbl:first-child { color:var(--h3-dim); }
.gcast-shots-foot.song.warnrow .lbl:first-child { color:#e8a758; }
.gcast-shots-foot .songfile { max-width:190px; overflow:hidden; text-overflow:ellipsis;
  white-space:nowrap; }
.gcast-shots-foot.song .gcast-chk { font-size:10px; gap:4px; }
.gcast-btn.songrm { white-space:nowrap; font-size:10.5px; padding:3px 8px; }
.gcast-btn.songrm:hover { color:#ff6b6b; border-color:#ff6b6b; }
.gcast-songnum { width:52px; background:#191919; color:#ccc; border:1px solid #333;
  border-radius:4px; font-size:10px; padding:2px 4px; font-family:ui-monospace,Consolas,monospace; }
.gcast-songnum:focus { outline:none; border-color:var(--h3-accent); }
/* .gcast-shots input is width:100% and outranks the class alone, which blew
   from / hold up to full-width rows of their own */
.gcast-shots input.gcast-songnum { width:56px; flex:0 0 56px; padding:3px 5px; font-size:11px; }
.gcast-songwin { font-family:ui-monospace,Consolas,monospace; font-size:9.5px;
  color:var(--h3-accent); margin-top:2px; white-space:nowrap; overflow:hidden;
  text-overflow:ellipsis; }
.gcast-songwin.warn { color:#e8a758; }

.gcast-badge { font-family:ui-monospace,Consolas,monospace; font-size:9.5px;
  letter-spacing:.06em; padding:1px 6px; border-radius:10px; flex:0 0 auto;
  border:1px solid currentColor; }
.gcast-badge.ref { color:#58d1ff; }
.gcast-badge.fl { color:#59c14f; }

.gcast-modal {
  --h3-panel:#212121; --h3-raise:#2b2b2b; --h3-line:#3b3b3b; --h3-well:#131313;
  --h3-txt:#e3e3e3; --h3-dim:#979797; --h3-accent:#58d1ff;
  position:fixed; inset:0; z-index:9000; background:#000a;
  display:flex; align-items:center; justify-content:center;
  font-family: ui-sans-serif, system-ui, "Segoe UI", sans-serif; }
.gcast-sheet { background:var(--h3-panel); border:1px solid var(--h3-line);
  border-radius:12px; box-shadow:0 20px 60px #000c; width:460px; max-width:92vw;
  max-height:76vh; display:flex; flex-direction:column; overflow:hidden;
  color:var(--h3-txt); font-size:12px; }
.gcast-sheet h3 { margin:0; padding:13px 15px 10px; font-size:12px; font-weight:600;
  letter-spacing:.04em; border-bottom:1px solid var(--h3-line); }
.gcast-sheet .body { padding:13px 15px; display:flex; flex-direction:column; gap:9px;
  overflow:auto; }
.gcast-sheet .foot { padding:11px 15px; border-top:1px solid var(--h3-line);
  display:flex; gap:7px; justify-content:flex-end; }
.gcast-sheet input[type="text"] { background:var(--h3-well); color:var(--h3-txt);
  border:1px solid var(--h3-line); border-radius:6px; padding:8px 10px;
  font-size:12px; font-family:inherit; outline:none; width:100%; box-sizing:border-box; }
.gcast-sheet input[type="text"]:focus { border-color:var(--h3-accent); }
.gcast-sheet .hint { color:var(--h3-dim); font-size:11px; line-height:1.45; }
/* Paste prompts */
.gcast-sheet.wide { width:680px; max-height:84vh; }
.gcast-sheet textarea { background:var(--h3-well); color:var(--h3-txt); border:1px solid var(--h3-line);
  border-radius:6px; padding:8px 10px; font-size:11px; line-height:1.45; outline:none;
  font-family:ui-monospace,Consolas,monospace; width:100%; box-sizing:border-box;
  min-height:200px; height:30vh; resize:vertical; }
.gcast-sheet textarea:focus { border-color:var(--h3-accent); }
.gcast-pp { display:flex; flex-direction:column; gap:3px; }
.gcast-pp .r { display:flex; gap:8px; align-items:baseline; padding:4px 8px; border-radius:5px;
  background:var(--h3-well); border:1px solid var(--h3-line); font-size:11px; }
.gcast-pp .r .c { font-family:ui-monospace,Consolas,monospace; color:var(--h3-accent); flex:0 0 auto; }
.gcast-pp .r .nm { flex:0 0 auto; font-weight:600; max-width:180px; overflow:hidden;
  text-overflow:ellipsis; white-space:nowrap; }
.gcast-pp .r .tx { flex:1; min-width:0; color:var(--h3-dim); overflow:hidden; text-overflow:ellipsis;
  white-space:nowrap; font-family:ui-monospace,Consolas,monospace; }
.gcast-pp .r.new .c { color:#FFA931; }
.gcast-pp .w { color:#e8a758; font-size:10.5px; }
.gcast-sheet .foot .gcast-btn { padding:5px 12px; }
.gcast-sheet .foot .gcast-btn.go { border-color:var(--h3-accent); color:var(--h3-accent); }
.gcast-sheet .foot .gcast-btn[disabled] { opacity:.35; cursor:default; }
.gcast-row2 { display:flex; align-items:center; gap:9px; padding:8px 9px;
  border:1px solid var(--h3-line); border-radius:8px; cursor:pointer; background:var(--h3-well); }
.gcast-row2:hover { border-color:var(--h3-accent); }
.gcast-row2 .t { flex:1; min-width:0; }
.gcast-row2 .t b { display:block; font-weight:600; overflow:hidden;
  text-overflow:ellipsis; white-space:nowrap; }
.gcast-row2 .t span { color:var(--h3-dim); font-size:10.5px;
  font-family:ui-monospace,Consolas,monospace; }
.gcast-row2 .del { all:unset; pointer-events:auto; cursor:pointer; color:var(--h3-dim); padding:2px 6px;
  border-radius:4px; }
.gcast-row2 .del:hover { color:#ff7a7a; background:#ff7a7a1a; }

.gcast-ac {
  --h3-raise:#2b2b2b; --h3-line:#3b3b3b; --h3-well:#131313;
  --h3-txt:#e3e3e3; --h3-dim:#979797;
  --h3-accent:#58d1ff; --h3-accent-dim:#58d1ff26;
  --gc-wave:#59c14f;
  font-family: ui-sans-serif, system-ui, "Segoe UI", sans-serif;
  position:absolute; z-index:70; background:var(--h3-raise);
  border:1px solid var(--h3-line); border-radius:8px; padding:4px; min-width:210px;
  max-height:236px; overflow:auto; box-shadow:0 10px 28px #000b; }
.gcast-ac[data-mode="fl2va"] { --h3-accent:#59c14f; --h3-accent-dim:#59c14f26; }
.gcast-ac button { all:unset; box-sizing:border-box; cursor:pointer; display:flex; width:100%;
  align-items:center; gap:8px; padding:5px 7px; border-radius:5px;
  font-family:ui-monospace,Consolas,monospace; font-size:11px; color:var(--h3-txt); }
.gcast-ac button[aria-selected="true"] { background:var(--h3-accent-dim); }
.gcast-ac img, .gcast-ac video { width:22px; height:22px; border-radius:50%; object-fit:cover; flex:0 0 auto; }
.gcast-ac .glyph { width:22px; height:22px; border-radius:50%; background:var(--h3-well);
  display:flex; align-items:center; justify-content:center; font-size:10px;
  color:var(--h3-accent); flex:0 0 auto; }
.gcast-ac .tag { margin-left:auto; color:var(--h3-dim); font-size:10px; }
.gcast-ac .glyph.mark { background:var(--h3-accent-dim); color:var(--h3-accent); }
.gcast-ac .none { padding:6px 8px; color:var(--h3-dim); font-size:11px; font-family:inherit; }
.gcast-ac .glyph.subj { font-weight:700; }
.gcast-refprev { position:fixed; z-index:80; pointer-events:none; display:none;
  background:#2b2b2b; border:1px solid #58d1ff; border-radius:8px; padding:6px;
  box-shadow:0 10px 28px #000b; max-width:200px;
  font-family:ui-monospace,Consolas,monospace; font-size:11px; color:#e3e3e3; }
.gcast-refprev[data-mode="fl2va"] { border-color:#59c14f; }
.gcast-refprev img, .gcast-refprev video { display:block; max-width:150px; max-height:134px;
  width:auto; height:auto; border-radius:5px; background:#000; margin-bottom:5px; }
.gcast-refprev .nm { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.gcast-refprev .kd { color:#979797; font-size:10px; margin-top:2px;
  white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.gcast-pres { background:var(--h3-well); border:1px solid var(--h3-line); border-radius:7px;
  box-shadow:inset 0 1px 3px rgba(0,0,0,.38);
  padding:7px 9px; display:flex; flex-wrap:wrap; gap:4px 10px;
  font-family:ui-monospace,Consolas,monospace; font-size:10.5px; color:var(--h3-dim); }
.gcast-pres b { color:var(--h3-accent); font-weight:600; }
.gcast-pres .arrow { opacity:.4; }
.gcast-warn { color:#ffcc66; }
@media (prefers-reduced-motion: reduce) { .gcast * { transition:none !important; } }
`;

function injectCSS() {
  if (document.getElementById("gcast-css")) return;
  const s = document.createElement("style");
  s.id = "gcast-css"; s.textContent = CSS;
  document.head.appendChild(s);
}

/* ------------------------------------------------------------- helpers */

/* What is being dragged, read from the drag rather than the file: during a
 * dragover the name is not exposed, only the MIME type. Returns image, video,
 * audio, or null when it is not a file drag at all (a node, a link, text). */
function dragKind(e) {
  const dt = e.dataTransfer;
  if (!dt) return null;
  const types = Array.from(dt.types || []);
  if (!types.includes("Files")) return null;
  const item = Array.from(dt.items || []).find((i) => i.kind === "file");
  const mime = item?.type || "";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  return "";              /* a file, but the browser will not say what kind */
}

/* A dropdown that looks like the rest of the panel rather than an OS combo.
 * Same surface as the <select> it replaces: .value, .onchange, .disabled. */
function makeSelect(node, titleAttr) {
  const btn = el("button", "gcast-select");
  btn.type = "button";
  if (titleAttr) btn.title = titleAttr;
  const lbl = el("span", "lbl");
  btn.append(lbl, el("span", "caret", "\u25BE"));

  let opts = [], value = null, onchange = null, disabled = false, menu = null;
  let dismissing = false;      /* a press outside is waiting for its pointerup */

  const paint = () => {
    const o = opts.find((o) => o.value === value);
    lbl.textContent = o ? o.label : "";
    btn.setAttribute("aria-disabled", String(disabled));
  };

  const close = () => {
    dismissing = false;
    if (!menu) return;
    menu.remove();
    menu = null;
    document.removeEventListener("pointerdown", onOutside, true);
    document.removeEventListener("keydown", onKey, true);
    window.removeEventListener("wheel", close, true);
  };
  /* Dismiss on pointerUP, never on pointerdown. Removing the menu while the
   * button is still down means the matching pointerup lands on nothing, and
   * the v2 canvas is left believing a drag is in progress -- the graph then
   * pans with the mouse until the next press. Same reason items select on
   * click; this is the path that press missed. */
  const onOutside = (e) => {
    if (!menu || menu.contains(e.target) || dismissing) return;
    dismissing = true;
    const done = () => {
      window.removeEventListener("pointerup", done, true);
      window.removeEventListener("pointercancel", done, true);
      dismissing = false;
      close();
    };
    window.addEventListener("pointerup", done, true);
    window.addEventListener("pointercancel", done, true);
  };
  const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };

  const open = () => {
    close();
    menu = el("div", "gcast-menu");
    menu.dataset.mode = node?.h3ui?.mode || document.querySelector(".gcast")?.dataset.mode || "";
    let lastGroup = null;
    opts.forEach((o) => {
      if (o.group && o.group !== lastGroup) {
        lastGroup = o.group;
        menu.append(el("div", "grp", o.group));
      }
      const b = el("button", null);
      b.type = "button";
      b.append(el("span", null, o.label));
      if (o.note) b.append(el("span", "note", o.note));
      b.setAttribute("aria-selected", String(o.value === value));
      /* Select on CLICK, not pointerdown. Removing the menu on pointerdown
       * means the matching pointerup lands on nothing, and the v2 canvas is
       * left believing a drag is still in progress. */
      b.addEventListener("pointerdown", (e) => { e.stopPropagation(); });
      b.addEventListener("click", (e) => {
        e.preventDefault(); e.stopPropagation();
        close();
        if (o.value === value) return;
        value = o.value;
        paint();
        onchange?.(value);
      });
      menu.append(b);
    });
    document.body.append(menu);

    const r = btn.getBoundingClientRect();
    menu.style.minWidth = Math.max(r.width, 170) + "px";
    const h = menu.offsetHeight, w = menu.offsetWidth;
    menu.style.left = Math.max(6, Math.min(r.left, window.innerWidth - w - 8)) + "px";
    menu.style.top = (r.bottom + 4 + h > window.innerHeight - 8
      ? Math.max(6, r.top - h - 4)
      : r.bottom + 4) + "px";

    setTimeout(() => document.addEventListener("pointerdown", onOutside, true), 0);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("wheel", close, true);
  };

  btn.addEventListener("pointerdown", (e) => { e.stopPropagation(); });
  btn.addEventListener("click", (e) => {
    e.preventDefault(); e.stopPropagation();
    if (disabled) return;
    menu ? close() : open();
  });

  return {
    el: btn,
    setOptions(list) { opts = list || []; paint(); },
    get value() { return value; },
    set value(v) { value = v; paint(); },
    set disabled(v) { disabled = !!v; paint(); },
    set onchange(fn) { onchange = fn; },
    close,
  };
}

/* User text going into innerHTML. Clip and project names are typed by hand, so
   an angle bracket in one would otherwise take the bar apart. */
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => (
  { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const el = (tag, cls, txt) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (txt != null) n.textContent = txt;
  return n;
};

function viewURL(file) {
  if (!file) return "";
  const i = file.lastIndexOf("/");
  const sub = i >= 0 ? file.slice(0, i) : "";
  const name = i >= 0 ? file.slice(i + 1) : file;
  return api.apiURL(`/view?filename=${encodeURIComponent(name)}&subfolder=${encodeURIComponent(sub)}&type=input`);
}

async function uploadFile(file) {
  const body = new FormData();
  body.append("image", file, file.name);
  body.append("subfolder", ASSET_SUBFOLDER);
  body.append("type", "input");
  const res = await api.fetchApi("/upload/image", { method: "POST", body });
  if (res.status !== 200) throw new Error(`upload failed (${res.status})`);
  const d = await res.json();
  return d.subfolder ? `${d.subfolder}/${d.name}` : d.name;
}

/* The classic file chooser. Issue 44: the input is now part of the page
 * while its dialog is open (a detached one can be dropped before it reports
 * the file), Cancel settles the promise instead of leaving it hanging, and
 * the input is removed again either way.
 *
 * A browser opens this chooser only right after a click. When the click was
 * already spent on a modern dialog that failed, it would silently do
 * nothing - so say so instead and let the next click open it. */
function pickFile(accept, multiple) {
  return new Promise((resolve) => {
    const ua = navigator.userActivation;
    if (ua && !ua.isActive) {
      alert("H3 Studio: the file dialog could not open this time. Click the "
          + "button again and the classic file chooser will open.");
      resolve(multiple ? [] : null);
      return;
    }
    const inp = document.createElement("input");
    inp.type = "file"; inp.accept = accept;
    if (multiple) inp.multiple = true;
    inp.style.cssText = "position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0";
    document.body.appendChild(inp);
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      inp.remove();
      resolve(v);
    };
    inp.addEventListener("change", () => {
      const list = inp.files ? Array.from(inp.files) : [];
      finish(multiple ? list : (list[0] || null));
    });
    inp.addEventListener("cancel", () => finish(multiple ? [] : null));
    inp.click();
  });
}

function probeDuration(url, isVideo, timeoutMs) {
  /* Timed out on purpose. A container the browser cannot even begin to parse --
     HEVC 4:4:4 in Matroska is the one that does it here -- fires NEITHER
     loadedmetadata NOR error on some builds: the element simply sits there and
     the promise never settles. Awaited inside a Render all loop that is what a
     hung run looks like, with no error anywhere to explain it.

     Zero is already the "browser could not read it" answer every caller handles
     by falling back to the server's duration, so a timeout just reaches that
     answer instead of waiting forever. */
  return new Promise((resolve) => {
    const m = document.createElement(isVideo ? "video" : "audio");
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { m.removeAttribute("src"); m.load(); } catch (e) { /* nothing to release */ }
      resolve(v);
    };
    const timer = setTimeout(() => {
      console.warn("[H3 Studio] probeDuration timed out on", url,
                   "\u2014 falling back to the server's reading");
      finish(0);
    }, Number.isFinite(+timeoutMs) ? +timeoutMs : 8000);
    m.preload = "metadata";
    m.onloadedmetadata = () => finish(Number.isFinite(m.duration) ? m.duration : 0);
    m.onerror = () => finish(0);
    m.src = url;
  });
}

/* ================================================================= build */

function buildUI(node) {
  const root = el("div", "gcast");
  let st = blankState();
  let dataWidget = null;

  /* Which clip of which project this is. Read at commit time from
     node.properties rather than kept in `st`, because `st` is what gets
     written into shots[i].state on autosave and into a .h3.json on save -
     baking an index into a saved clip would make it lie the moment the clip
     was reordered or imported into another project. */
  const clipMeta = () => {
    const p = (node.properties && node.properties.gcast_project) || null;
    if (!p || !Array.isArray(p.shots) || !(p.idx >= 0) || !p.shots[p.idx]) return null;
    return {
      name: String(p.shots[p.idx].name || "").trim(),
      index: p.idx + 1,
      count: p.shots.length,
      project: String(p.name || "").trim()
    };
  };

  /* Latent hold is the DEFAULT (tested 2026-10-17: six links, brightness,
     contrast, saturation and detail flat where the pixel guide went 14%
     duller and 55% crunchier). Only an explicit untick turns it off. */
  const latentHoldOn = () => node.properties.gcast_cont_latent !== false;

  /* UPSCALE PASS. Off by default; switched on in the Render row of an
     upscale workflow (H3 Studio's latent -> upscaler -> refine, no first
     sampler). The clip is then built from its saved full latent - the .h3full
     beside its draft render (lastOut) - and Glide Join is handed the previous
     linked clip's UPSCALED render (lastUp), so a chain stitches at upscale
     size. Draft and upscale are recorded apart, neither overwrites the other. */
  const upscaleOn = () => !!node.properties.gcast_upscale;
  const pickOf = (o) => (o && o.name)
    ? { name: String(o.name), subfolder: String(o.subfolder || ""),
        type: o.type === "temp" ? "temp" : "output" } : null;

  /* The first clip of the chain clip i belongs to (i itself when unlinked). */
  const chainStart = (p, i) => {
    while (i > 0 && p.shots[i].link) i--;
    return i;
  };

  /* CLEAN START. On unless unticked: hands every link the renders of its
     chain's clips, first clip first, so the held tail gets the look of the
     first one that is the same scene and the drift does not add up link after
     link. A desk opening before a green screen then leaves clip 2 as the
     anchor, not nothing. The held clip itself only counts when it is the
     chain's first. Glide Join reads it as well. */
  const cleanStartOn = () => node.properties.gcast_clean_start !== false;
  /* how much of the held frames H3 may redraw, 0 = locked */
  const cleanHold = () => node.properties.gcast_clean_hold ?? 0.6;
  function cleanStartMeta() {
    const p = node.properties && node.properties.gcast_project;
    if (!cleanStartOn() || !latentHoldOn() || !p || !Array.isArray(p.shots) || !p.shots[p.idx]) return null;
    const i = p.idx, c = chainStart(p, i);
    if (c >= i) return null;
    const out = [];
    for (let k = c; k <= Math.max(c, i - 2); k++) {
      const o = pickOf(p.shots[k].lastOut);
      if (o) out.push(o);
    }
    return out.length ? out : null;
  }

  function upscaleMeta() {
    if (!upscaleOn()) return null;
    const p = node.properties && node.properties.gcast_project;
    /* Ticked with no project clip: still say "upscale", with no source, so the
       node stops with a clear error instead of quietly building an empty
       latent that the refine turns into noise. */
    if (!p || !Array.isArray(p.shots) || !(p.idx >= 0) || !p.shots[p.idx])
      return { src: null, prev: null, overlap: 0 };
    const sh = p.shots[p.idx];
    const linked = p.idx > 0 && !!sh.link;
    /* What it joins onto: the CONTINUE FROM slot when it was filled in upscale
       mode more recently than the previous clip was last upscaled (dropped
       there by hand, or a take picked), otherwise that recorded upscale. The
       slot goes as its copy in input/, so it still works if the original
       render in output/ was deleted. */
    const c = st.cont;
    const lastUp = linked ? p.shots[p.idx - 1].lastUp : null;
    const useSlot = linked && c && c.file && c.upJoin > ((lastUp && lastUp.t) || 0);
    /* With the slot, its ORIGINAL render goes too: that is where the .h3latent
       the seam is held on lives. The copy in input/ is only the fallback. */
    /* A de-roped take (lastDerope) newer than the draft is what gets
       upscaled: de-rope is meant to sit between the draft and the upscale. */
    const dr = sh.lastDerope;
    const useDer = !!(dr && dr.name && (!sh.lastOut || (dr.t || 0) >= (sh.lastOut.t || 0)));
    return {
      src: pickOf(useDer ? dr : sh.lastOut),
      prev: !linked ? null : useSlot ? pickOf(c.origin) : pickOf(lastUp),
      join: useSlot ? String(c.file) : "",
      overlap: linked ? songOverlap(p, p.idx) : 0,
    };
  }

  /* DE-ROPE PASS. The upscale pass's twin for a de-rope workflow (H3
     Studio's latent -> Time Smear -> pass 2 -> Exact Recover, no first
     sampler): the clip is built from the .h3full saved beside its draft, at
     the draft's own size. Nothing to join onto. Its render goes out as
     <clip>_derope and is not recorded as the clip's draft, so the draft
     keeps pointing at the take that has the latent. */
  const deropeOn = () => !!node.properties.gcast_derope && !upscaleOn();
  function deropeMeta() {
    if (!deropeOn()) return null;
    const p = node.properties && node.properties.gcast_project;
    if (!p || !Array.isArray(p.shots) || !(p.idx >= 0) || !p.shots[p.idx]) return { src: null };
    return { src: pickOf(p.shots[p.idx].lastOut) };
  }

  /* SAVE LATENT, a project setting (settings wheel). Read straight from the
     properties rather than through settings(), which is defined further down
     and can still be in its temporal dead zone the first time commit runs.
     The upscale pass always saves the tail: the refined tail is what the next
     clip holds on, and the draft's .h3full is the one that matters. */
  /* FREE VRAM BEFORE SAMPLING, a project setting. Read raw for the same
     dead-zone reason as saveLatentMode. */
  const freeVramOn = () => {
    const s = node.properties && node.properties.gcast_settings;
    return !!(s && s.freeVram);
  };
  const saveLatentMode = () => {
    const s = node.properties && node.properties.gcast_settings;
    const v = s && s.saveLatent;
    return (v === "tail" || v === "off") ? v : "full";
  };

  /* LATENT BAND. Which project clips have a .h3latent (tail) or .h3full
     beside their draft render, asked of the server and drawn as a thin band
     in the ruler over each clip. Declared up here, before anything can paint,
     so the first timeline paint never meets these in their dead zone. */
  let latStatus = new Map(), latSig = null, latTimer = 0;
  const latKey = (o) => (o && o.name)
    ? (o.type === "temp" ? "temp" : "output") + ":" + (o.subfolder || "") + "/" + o.name : "";
  const latOf = (sh) => latStatus.get(latKey(sh && sh.lastOut)) || null;
  function latCode(sh) {
    const s = latOf(sh);
    return s ? (s.full ? "F" : s.tail ? "T" : "0") : "";
  }
  function refreshLatentsSoon() {
    clearTimeout(latTimer);
    latTimer = setTimeout(refreshLatents, 250);
  }
  /* cheap: only asks again when the set of recorded renders changed */
  const latSigOf = (p) => String((p && p.name) || "") + "#" + ((p && p.shots) || [])
    .map((s, i) => (s && s.name || "") + "@" + latKey(s && s.lastOut) + "^" + latKey(s && s.lastUp)).join("|");
  /* SHARED RENDER RECORDS. Each workflow holds its own copy of the project in
     its H3 Studio node, so a draft rendered in the draft workflow was only
     recorded THERE - the upscale workflow kept pointing at the previous take,
     for its band and for the upscale pass itself. Every recorded render also
     goes into localStorage, keyed by project name and clip id (ids survive the
     .h3proj.json round trip, so two workflows that opened the same file
     share them); any H3 Studio showing that project takes the newer record.
     Browser-local by nature: same machine, same browser, which is where both
     workflows live. */
  const REC_STORE = "cglide.renders.v1";
  let recStoreRaw = null;
  function storeRecord(p, sh, key, rec) {
    try {
      const pk = String((p && p.name) || "").trim();
      if (!pk || !sh || !sh.id || !rec || !rec.name) return;
      const all = JSON.parse(localStorage.getItem(REC_STORE) || "{}");
      const prj = all[pk] = all[pk] || {};
      prj[sh.id] = Object.assign(prj[sh.id] || {}, { [key]: rec });
      prj._t = Date.now();
      const names = Object.keys(all);
      if (names.length > 40) {         // keep the 40 most recently touched projects
        names.sort((a, b) => (all[b]._t || 0) - (all[a]._t || 0))
             .slice(40).forEach((n) => { delete all[n]; });
      }
      localStorage.setItem(REC_STORE, JSON.stringify(all));
    } catch (e) { /* storage full or blocked: the node's own record still stands */ }
  }
  /* true when a newer record was taken from the store */
  function mergeStore(p) {
    let raw = null;
    try { raw = localStorage.getItem(REC_STORE); } catch (e) { return false; }
    if (!raw || raw === recStoreRaw) return false;   // nothing new since last look
    recStoreRaw = raw;
    let prj = null;
    try { prj = JSON.parse(raw)[String((p && p.name) || "").trim()]; } catch (e) { return false; }
    if (!prj || !p || !Array.isArray(p.shots)) return false;
    let changed = false;
    p.shots.forEach((sh) => {
      const got = sh && sh.id && prj[sh.id];
      if (!got) return;
      ["lastOut", "lastUp", "lastDerope"].forEach((key) => {
        const r = got[key], cur = sh[key];
        if (!r || !r.name) return;
        if (cur && cur.name === r.name && (cur.subfolder || "") === (r.subfolder || "")) {
          if (!!cur.pick !== !!r.pick && (r.t || 0) > (cur.t || 0)) {   // same take, pin changed
            if (r.pick) cur.pick = true; else delete cur.pick;
            cur.t = r.t; changed = true;
          }
          return;
        }
        if (cur && (cur.t || 0) >= (r.t || 0)) return;   // ours is as new or newer
        sh[key] = { name: String(r.name), subfolder: String(r.subfolder || ""),
                    type: r.type === "temp" ? "temp" : "output", t: r.t || 0 };
        if (r.pick) sh[key].pick = true;
        changed = true;
        console.log(`[H3 Studio] ${shotLabel(sh, p.shots.indexOf(sh))}: ${key === "lastUp" ? "upscale" : key === "lastDerope" ? "de-rope" : "render"} `
                    + `picked up from another workflow \u2192 ${r.name}`);
      });
    });
    return changed;
  }
  window.addEventListener("focus", () => { recStoreRaw = null; try { paintTimeline(); } catch (e) {} });

  function latentsCheck(p) {
    if (mergeStore(p)) commit();
    const sig = latSigOf(p);
    if (sig === latSig) return;
    latSig = sig;
    refreshLatentsSoon();
  }
  let latRetry = 0;
  async function refreshLatents() {
    const p = proj();
    const shots = (p && Array.isArray(p.shots)) ? p.shots : [];
    /* every clip goes, recorded or not: the server can find a render the
       project never heard about by the name H3 Studio gave it */
    const list = shots.map((s, i) => ({
      name: String((s && s.name) || "").trim(), index: i + 1, count: shots.length,
      project: String((p && p.name) || "").trim(),
      rec: (s && s.lastOut && s.lastOut.name)
        ? { name: String(s.lastOut.name), subfolder: String(s.lastOut.subfolder || ""),
            type: s.lastOut.type === "temp" ? "temp" : "output" } : null,
      up: (s && s.lastUp && s.lastUp.name)
        ? { name: String(s.lastUp.name), subfolder: String(s.lastUp.subfolder || ""),
            type: s.lastUp.type === "temp" ? "temp" : "output" } : null,
      /* a take picked by hand stays picked: no newer-draft swap */
      pin: !!(s && s.lastOut && s.lastOut.pick),
      /* the canvas tells a draft from an upscale: a draft's saved latent is
         canvas-sized, an upscale's is not (the open clip's live state wins) */
      width: Number(((i === p.idx) ? st : (s && s.state) || {}).width) || 0,
      height: Number(((i === p.idx) ? st : (s && s.state) || {}).height) || 0,
    }));
    const m = new Map();
    if (list.length) {
      let d = null;
      try {
        const r = await api.fetchApi("/cglide/latent_status", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ clips: list }),
        });
        if (r.status === 404) {           // server older than the band: say it once
          console.warn("[H3 Studio] latent band: the server has no /cglide/latent_status "
                       + "yet - restart ComfyUI after updating.");
          return;
        }
        if (r.status !== 200) throw new Error("latent_status " + r.status);
        d = await r.json();
      } catch (e) {
        /* busy server or a hiccup: one retry, not a loop */
        console.warn("[H3 Studio] latent band: check failed, retrying -", e);
        if (latRetry++ < 3) setTimeout(refreshLatents, 3000);
        return;
      }
      latRetry = 0;
      let healed = 0, full = 0, tail = 0, none = 0;
      const lost = [], fixes = [];
      list.forEach((c, i) => {
        const s = d.status && d.status[i];
        const sh = shots[i];
        if (!s || !sh) return;
        /* Record missing or pointing at nothing: take the render the server
           found, so the upscale pass and latent hold use it too, not just
           the band. */
        if (s.rec && s.rec.name) {
          const was = sh.lastOut && sh.lastOut.name;
          sh.lastOut = { name: s.rec.name, subfolder: s.rec.subfolder || "",
                         type: s.rec.type === "temp" ? "temp" : "output", t: 1 };
          storeRecord(p, sh, "lastOut", sh.lastOut);
          healed++;
          fixes.push(`${shotLabel(sh, i)} \u2192 ${s.rec.subfolder ? s.rec.subfolder + "/" : ""}${s.rec.name}`
                     + (s.how === "newer" ? " (newer draft on disk)" : "")
                     + (was && was !== s.rec.name ? ` (was ${was})` : ""));
        }
        if (sh.lastOut && sh.lastOut.name) m.set(latKey(sh.lastOut), s);
        if (!s.found) { if (c.rec) lost.push(c.rec.name); else none++; }
        else if (s.full) full++; else if (s.tail) tail++;
      });
      console.log(`[H3 Studio] latent band: ${list.length} clip(s) \u2014 ${full} full, `
                  + `${tail} tail only`
                  + (healed ? `, ${healed} record(s) updated from disk` : "")
                  + (none ? `, ${none} never rendered` : "")
                  + (lost.length ? `, ${lost.length} recorded but missing (${lost.slice(0, 3).join(", ")}`
                                   + (lost.length > 3 ? ", \u2026" : "") + ")" : ""));
      fixes.forEach((f) => console.log("[H3 Studio]   " + f));
      if (healed) {
        latSig = latSigOf(p);     // no second round trip for the same answer
        commit();
      }
    }
    latStatus = m;
    tlSig = "";            // the block tooltips name the latent too
    paintTimeline();
  }

  const commit = () => {
    if (!dataWidget) dataWidget = node.widgets?.find((w) => w.name === "h3_data");
    /* The clip identity rides along in the widget value only. parseInitial
       whitelists on the way back in, so it is dropped on reload rather than
       becoming part of the state. */
    if (dataWidget) dataWidget.value = JSON.stringify(Object.assign({}, st,
      { clip: clipMeta(), song: songMeta(),
        /* node-level, like "+ look": Render all clears and refills CONTINUE
           FROM on every link, so a flag kept in the slot would not survive */
        cont_latent: latentHoldOn(), clean_start: cleanStartMeta(),
        clean_hold: cleanHold(),
        upscale: upscaleMeta(), derope: deropeMeta(),
        save_latent: upscaleOn() ? "tail" : saveLatentMode(),
        free_vram: freeVramOn() }));
    node.setDirtyCanvas(true, true);
  };

  /* ================================================================ song
   *
   * One track for the whole project, kept in gcast_project.song. Each clip
   * locks ITS window of it into the audio half of the latent (see
   * _lock_song in csglide_cast.py), so H3 generates picture against the real
   * song instead of re-performing it.
   *
   * Where a clip sits in the song comes from the project, not from the clip:
   * clip i starts where clip i-1 started, plus clip i-1's length, minus the
   * frames clip i re-renders when it is linked. That is exactly what Glide
   * Join does with early_cut - the source keeps everything but its last
   * `overlap` frames and the continuation follows from frame 0 - so the song
   * lands on the same frames the picture does. An unlinked clip is a cut and
   * simply follows on.
   *
   * Read straight off node.properties, never through proj(): commit() runs
   * during buildUI, before the project helpers below exist.
   */
  /* The window a continuation takes off a linked tail: 22 frames (tested
     default) or 39, from Settings. Read off node.properties directly - this
     runs from render(), which can fire before settings() is set up. Only the
     grid sizes exist (17k+5), and 5 is too short to carry motion. */
  const overlapFrames = () => {
    const s = node.properties && node.properties.gcast_settings;
    return (s && +s.overlap === 39) ? 39 : 22;
  };
  const songSnap = (n) => { let g = Math.floor(n); while (g > 0 && g % 17 !== 5) g--; return g; };

  function songOf() {
    const p = node.properties && node.properties.gcast_project;
    return (p && p.song && p.song.file) ? p.song : null;
  }

  function songClipFrames(p, k) {
    const s = k === p.idx ? st : ((p.shots[k] && p.shots[k].state) || {});
    return alignFrames(s.length || 56);
  }

  /* Frames clip k re-renders of clip k-1: its CONTINUE FROM window when it has
     one (snapped the way the node snaps it), the window Render will take when
     it has not been filled yet, nothing when it is a cut. */
  function songOverlap(p, k) {
    const sh = p.shots[k];
    if (!sh || !sh.link) return 0;
    const s = k === p.idx ? st : (sh.state || {});
    const c = s.cont || {};
    if (c.file && Number.isFinite(+c.start) && Number.isFinite(+c.end) && +c.end > +c.start) {
      const g = songSnap(Math.round((+c.end - +c.start) * FPS) + 1);
      if (g >= 5) return g;
    }
    return overlapFrames();
  }

  /* Seconds into the song where clip i's frame 0 lands. */
  function songPos(p, i) {
    let t = +((p.song && p.song.start) || 0);
    for (let k = 0; k < i && k < p.shots.length; k++) {
      t += (songClipFrames(p, k) - songOverlap(p, k + 1)) / FPS;
    }
    return t;
  }

  /* What the node gets for the clip on screen, or null with no song (or the
     song switched off). Outside a project the window starts at the song's
     own start. */
  function songMeta() {
    const sg = songOf();
    if (!sg || sg.on === false) return null;
    const p = node.properties.gcast_project;
    const i = (Array.isArray(p.shots) && p.idx >= 0 && p.shots[p.idx]) ? p.idx : -1;
    const start = i >= 0 ? songPos(p, i) : +(sg.start || 0);
    const strength = Number.isFinite(+sg.strength) ? Math.min(1, Math.max(0, +sg.strength)) : 1;
    return { file: String(sg.file), start: Math.round(start * 1000) / 1000, strength };
  }

  const songClock = (t) => {
    t = Math.max(0, t);
    const m = Math.floor(t / 60);
    const s = t - m * 60;
    return `${m}:${s < 10 ? "0" : ""}${s.toFixed(2)}`;
  };

  /* ---- preset bar ---- */
  const bar = el("div", "gcast-bar");
  const nameLabel = el("div", "name");
  const bSave = el("button", "gcast-btn", "Save");
  const bSaveAs = el("button", "gcast-btn ghost", "Save as\u2026");
  const bPack = el("button", "gcast-btn ghost", "Save packed");
  const bLoad = el("button", "gcast-btn ghost", "Load");
  const bShots = el("button", "gcast-btn shots");
  /* A cine camera rather than a folder or a list glyph: the button opens the
     FILM, not a file browser. Drawn for 14px — solid body and lens so the
     silhouette survives, one open reel for the film-camera read, and the small
     reel FILLED on purpose: a second ring at this size turns to mush and looks
     like a rendering fault rather than a choice. */
  bShots.innerHTML =
      '<svg class="ico" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">'
    + '<circle cx="5" cy="7.5" r="2.1" fill="currentColor"/>'
    + '<circle cx="12.4" cy="6.1" r="3.5" fill="none" stroke="currentColor" stroke-width="1.5"/>'
    + '<rect x="2" y="10.9" width="13.6" height="9.4" rx="2.2" fill="currentColor"/>'
    + '<path d="M17.2 13.5 22 10.6 22 20.4 17.2 17.5Z" fill="currentColor"/>'
    + '</svg><span class="lbl">Project</span>';
  /* Every later write goes to the LABEL, never to the button: setting
     textContent on the button itself would take the glyph with it. */
  const bShotsLbl = bShots.querySelector(".lbl");
  bSave.title = "Write back over the file you last saved or opened";
  bSaveAs.title = "Choose a location. JSON, media referenced by filename";
  bPack.title = "Choose a location. Zip with the media inside \u2014 portable";
  bShots.title = "The clips of this project \u2014 switch between them, and save or open the project as one file";

  /* Stepping to the neighbouring clip is the most frequent thing anyone does
     in a project, and it cost opening the panel, finding the row and clicking
     it. These are one click. They go through switchTo(), which stashes the
     clip on screen back into the project first, so an unsaved edit survives
     the step exactly as it does from the list. */
  const clipNav = el("div", "gcast-clipnav");
  const bPrev = el("button", "gcast-btn shots nav");
  const bNext = el("button", "gcast-btn shots nav");
  const TRI = (d) =>
      '<svg class="ico" viewBox="0 0 24 24" width="9" height="9" aria-hidden="true">'
    + '<path d="' + d + '" fill="currentColor"/></svg>';
  bPrev.innerHTML = TRI("M15.5 4 6.5 12 15.5 20Z");
  bNext.innerHTML = TRI("M8.5 4 17.5 12 8.5 20Z");
  bPrev.title = "Previous clip";
  bNext.title = "Next clip";
  clipNav.append(bPrev, bNext);

  const bGear = el("button", "gcast-btn shots nav gear");
  bGear.title = "Defaults for this node";
  /* Built from an even-odd annulus plus eight teeth rather than a solid body
     behind a ring: a filled body shows through the ring's hole and the centre
     reads as a dot instead of a hole. */
  bGear.innerHTML =
      '<svg class="ico" viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">'
    + '<g fill="currentColor">'
    + '<rect x="10.55" y="3.5" width="2.9" height="3.1" rx="0.9" transform="rotate(0 12 12)"/><rect x="10.55" y="3.5" width="2.9" height="3.1" rx="0.9" transform="rotate(45 12 12)"/><rect x="10.55" y="3.5" width="2.9" height="3.1" rx="0.9" transform="rotate(90 12 12)"/><rect x="10.55" y="3.5" width="2.9" height="3.1" rx="0.9" transform="rotate(135 12 12)"/><rect x="10.55" y="3.5" width="2.9" height="3.1" rx="0.9" transform="rotate(180 12 12)"/><rect x="10.55" y="3.5" width="2.9" height="3.1" rx="0.9" transform="rotate(225 12 12)"/><rect x="10.55" y="3.5" width="2.9" height="3.1" rx="0.9" transform="rotate(270 12 12)"/><rect x="10.55" y="3.5" width="2.9" height="3.1" rx="0.9" transform="rotate(315 12 12)"/>'
    + '<path fill-rule="evenodd" d="M12 5.7a6.3 6.3 0 1 1 0 12.6 6.3 6.3 0 1 1 0-12.6Z'
    +   'M12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5Z"/>'
    + '</g>'
    + '</svg>';
  bar.append(nameLabel, el("div", "spacer"), bSave, bSaveAs, bPack, bLoad,
             bShots, clipNav, bGear);

  /* ---- project timeline ---- */
  const tl = el("div", "gcast-tl off");
  const tlHead = el("div", "head");
  const tlRule = el("div", "rule");
  const tlTools = el("div", "tools");
  const tlView = el("div", "view");
  const tlStrip = el("div", "strip");
  const tlBtn = (title, path, cls) => {
    const b = el("button", cls || null);
    b.title = title;
    b.innerHTML = '<svg viewBox="0 0 12 12">' + path + "</svg>";
    b.onclick = (e) => e.stopPropagation();
    return b;
  };
  const tlZoomOut = tlBtn("Zoom out", '<path d="M2.5 6h7"/>');
  const tlZoomIn = tlBtn("Zoom in", '<path d="M6 2.5v7M2.5 6h7"/>');
  const tlFit = tlBtn("Fit the whole project",
    '<path d="M1.5 3.5v-2h2M8.5 1.5h2v2M10.5 8.5v2h-2M3.5 10.5h-2v-2"/>');
  const tlAdd = tlBtn("New clip, keeping the current references and canvas",
    '<path d="M6 2v8M2 6h8"/>');
  const tlDel = tlBtn("Delete the current clip",
    '<path d="M2.5 3.5h7M4.5 3.5V2.5h3v1M3.5 3.5l.5 6h4l.5-6"/>', "danger");
  tlTools.append(tlZoomOut, tlZoomIn, tlFit, tlAdd, tlDel);
  tlHead.append(tlRule, tlTools);
  tlView.append(tlStrip);
  tl.append(tlHead, tlView);

  /* ---- mode bar ---- */
  const modeBar = el("div", "gcast-modebar");
  const seg = el("div", "gcast-seg");
  const btnFL = el("button", null, "First / last");
  const btnRef = el("button", null, "Omni references");
  seg.append(btnFL, btnRef);
  const need = el("div", "gcast-need");
  /* UPSCALE MODE banner, shown in place of the wordmark while the upscale
     pass is on (paintUpBanner). Static markup, animated by CSS only. */
  const upBanner = el("div", "gcast-upbanner");
  const triSvg = '<svg class="tri" viewBox="0 0 24 22" aria-hidden="true">'
    + '<path d="M12 2.2 22.6 20.2H1.4Z" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linejoin="round"/>'
    + '<rect x="10.9" y="7.6" width="2.2" height="7" rx=".6" fill="currentColor"/>'
    + '<rect x="10.9" y="16.3" width="2.2" height="2.2" rx=".6" fill="currentColor"/></svg>';
  upBanner.innerHTML = '<div class="stripes"></div><div class="dots"></div>'
    + '<div class="mid">' + triSvg
    + '<div class="txt"><div class="a">WARNING!</div>'
    + '<div class="b"><b>UPSCALE MODE</b><i>refines saved .h3full latents</i></div></div>'
    + triSvg + '</div>';
  const idBanner = el("div", "gcast-idbanner");
  idBanner.innerHTML = '<div class="stripes"></div><div class="dots"></div>'
    + '<div class="hl t"></div><div class="hl b"></div><div class="txt"></div>';
  modeBar.append(idBanner, upBanner, seg, need);
  /* The project's name takes the place of the wordmark. It shrinks a little to
     fit between the mode switch and the model hint; longer than that, it
     scrolls. */
  const idTxt = idBanner.querySelector(".txt");
  let idSig = "";
  function paintIdBanner() {
    const name = String(node.properties?.gcast_project?.name || "").trim();
    const mid = modeBar.clientWidth / 2;
    const room = Math.max(0, 2 * Math.min(mid - seg.offsetLeft - seg.offsetWidth,
                                          need.offsetLeft - mid) - 32);
    /* every edit comes through here: repainting would restart the scroll */
    const sig = name + "|" + room;
    if (sig === idSig) return;
    idSig = sig;
    idTxt.className = "txt";
    idTxt.style.cssText = "";
    idTxt.textContent = name || "H3 STUDIO";
    if (!name || !mid || idTxt.offsetWidth <= room) return;
    const px = Math.floor(36 * room / idTxt.offsetWidth);
    idTxt.style.fontSize = Math.max(24, px) + "px";
    if (px >= 24) return;
    idTxt.classList.add("scroll");
    idTxt.style.width = room + "px";
    const copies = [el("span", null, name), el("span", null, name)];
    idTxt.replaceChildren(...copies);
    copies.forEach((c) => { c.style.animationDuration = c.offsetWidth / 45 + "s"; });
  }
  if (window.ResizeObserver) {
    const ro = new ResizeObserver(paintIdBanner);
    ro.observe(modeBar);
    ro.observe(need);
  }

  /* ---- settings ---- */
  const row = el("div", "gcast-row");

  const cCanvas = el("div", "gcast-card");
  cCanvas.append(el("div", "gcast-label", "Canvas"));
  const canvasCtl = el("div", "gcast-ctl");
  const selRatio = makeSelect(node, "Aspect ratio");
  selRatio.setOptions(RATIOS.map((r) => ({ label: r.label, value: r.label, note: `${r.w} x ${r.h}` }))
    .concat([{ label: "Custom", value: "custom" }]));
  const selSize = makeSelect(node, "Canvas size for this ratio");
  const inW = el("input"); inW.type = "number"; inW.step = 32; inW.min = 32;
  const inH = el("input"); inH.type = "number"; inH.step = 32; inH.min = 32;
  canvasCtl.append(selRatio.el, selSize.el);
  const canvasCtl2 = el("div", "gcast-ctl");
  /* Changing the canvas one clip at a time is the kind of chore that gets done
     wrong once and shows up as a resolution change mid-project. */
  const bAllRes = el("button", "gcast-btn tiny", "all clips");
  bAllRes.title = "Give every clip in this project this canvas size and this upscale size";
  /* ...or keep doing it: ticked, every canvas change lands in every clip */
  const resAllLabel = el("label", "gcast-chk resall");
  const cbResAll = el("input"); cbResAll.type = "checkbox";
  cbResAll.checked = !!node.properties.gcast_res_all;
  resAllLabel.append(cbResAll, el("span", null, "always"));
  resAllLabel.title = "Ticked, every canvas size change lands in every clip of this project";
  resAllLabel.onpointerdown = (e) => e.stopPropagation();
  cbResAll.onchange = () => { node.properties.gcast_res_all = cbResAll.checked; };
  canvasCtl2.append(inW, el("span", "gcast-read", "×"), inH, bAllRes, resAllLabel);
  cCanvas.append(canvasCtl2);
  const canvasNote = el("div", "gcast-read");
  cCanvas.append(canvasCtl);

  /* UPSCALE TO. Only read by an upscale pass: the draft canvas above stays
     what the draft is, so takes can still tell a draft from an upscale. It
     shares the card's last line with the MP readout so the card keeps its
     height; the W x H fields only appear for Custom, in place of the readout. */
  /* The UPSCALE PASS tick lives here, on the UPSCALE TO label: ticked, Render
     builds each clip from its saved full latent instead of generating, and
     the dropdown beside it says at what size. Orange with a warning sign on
     purpose: ticked by mistake in the draft workflow it would load old takes
     instead of generating new ones. */
  const upLabel = el("label", "gcast-chk upwarn gcast-label up");
  const cbUp = el("input"); cbUp.type = "checkbox";
  const icoUp = el("span", "ico");
  icoUp.innerHTML = '<svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true">'
    + '<path fill="currentColor" fill-rule="evenodd" d="M8 1.2 15.2 14H.8L8 1.2Z'
    + 'M7.2 6v4.2h1.6V6H7.2Zm0 5.4v1.6h1.6v-1.6H7.2Z"/></svg>';
  upLabel.append(cbUp, icoUp, el("span", null, "Upscale to"));
  upLabel.title = "Upscale pass, for an upscale workflow (H3 Studio's latent \u2192 "
    + "upscaler \u2192 refine, no first sampler). Ticked, each clip is built from the full "
    + "latent saved with its draft (save_latent = full), output at the size beside it, "
    + "and linked clips are joined onto the upscale in CONTINUE FROM. Drafts are left untouched.";
  upLabel.onpointerdown = (e) => e.stopPropagation();
  cbUp.onchange = () => {
    node.properties.gcast_upscale = cbUp.checked;
    if (cbUp.checked) node.properties.gcast_derope = false;   /* one pass mode at a time */
    /* Ticking it on starts from the usual upscale setup: 1080p if no size is
       set yet, and refine 2x (or the factor last picked in upscale mode). */
    if (cbUp.checked) {
      if (!(st.up_width > 0 && st.up_height > 0)) {
        const f = upPresets().find((o) => o.label === "1080p");
        if (f) { st.up_width = f.w; st.up_height = f.h; upCustom = false; upToAll(); }
      }
      const rm = Number(node.properties.gcast_up_refine);
      st.ref_refine_scale = Number.isFinite(rm) && rm >= 1 ? Math.min(4, rm) : 2;
      refineCustom = false;
      refineToAll();
    }
    render(); commit();
    tlSig = ""; paintTimeline();          /* the band shows upscale tails in this mode */
  };
  const selUp = makeSelect(node, "Size the upscale pass outputs on width / height");
  const inUW = el("input"); inUW.type = "number"; inUW.step = 32; inUW.min = 32;
  const inUH = el("input"); inUH.type = "number"; inUH.step = 32; inUH.min = 32;
  const upX = el("span", "gcast-read", "\u00d7");
  let upCustom = false;           /* keeps the W x H fields open while typing */
  const canvasFoot = el("div", "gcast-cfoot");
  canvasFoot.append(canvasNote, inUW, upX, inUH, upLabel, selUp.el);
  cCanvas.append(el("div", "gcast-dersep"), canvasFoot);
  const UP_HEIGHTS = [[720, "720p"], [900, "900p"], [1080, "1080p"], [1440, "1440p"], [2160, "4K"]];
  const upPresets = () => {
    /* The family's NOMINAL ratio, not the canvas's exact one: 1344x768 is
       1.75, not 16:9, and its own ratio gave 1888x1088 for 1080p. A canvas
       outside every family keeps its exact ratio. */
    const fam = findRatio(st.width, st.height);
    const ab = fam && /^(\d+):(\d+)$/.exec(fam.label);
    const r = ab ? (+ab[1] / +ab[2]) : st.width / st.height;
    /* "1080p" is the SHORT edge, as with any video: 1920x1088 landscape,
       1088x1920 portrait. It used to be the height whatever the shape, so a
       9:16 canvas got 608x1088 for 1080p. */
    const g = (v) => Math.max(32, Math.round(v / 32) * 32);
    return UP_HEIGHTS.map(([p, lab]) => {
      const w = r >= 1 ? g(p * r) : g(p), hh = r >= 1 ? g(p) : g(p / r);
      return { label: lab, value: `${w}x${hh}`, note: `${w} x ${hh}`, w, h: hh };
    });
  };
  /* The upscale size is shared by the whole project but a project can mix
     landscape and portrait clips, so it is read in the CLIP's orientation:
     1920x1088 set on a landscape clip means 1088x1920 on a portrait one. The
     node turns it the same way when it renders. */
  const upFit = (w, h) => ((w >= h) === (st.width >= st.height)) ? [w, h] : [h, w];

  const cLen = el("div", "gcast-card");
  cLen.append(el("div", "gcast-label", "Length"));
  const lenCtl = el("div", "gcast-ctl");
  const selLen = makeSelect(node, "Clip length");
  selLen.setOptions(LENGTH_PRESETS.map((f) => ({
    label: fmtSecs(f / FPS), value: String(f), note: `${f} f`,
  })).concat([{ label: "Custom", value: "custom" }]));
  const inLen = el("input"); inLen.type = "number"; inLen.min = 5; inLen.step = 17;
  lenCtl.append(selLen.el, inLen);
  const lenNote = el("div", "gcast-read");
  cLen.append(lenCtl, lenNote);
  /* DE-ROPE tick, under a hairline: ticked, Render builds each clip from the
     full latent saved with its draft, for a de-rope workflow. Green, the
     upscale tick's twin - and the two exclude each other. */
  const derLabel = el("label", "gcast-chk gcast-label der");
  const cbDer = el("input"); cbDer.type = "checkbox";
  derLabel.append(cbDer, el("span", null, "De-rope"));
  derLabel.title = "De-rope pass, for a de-rope workflow (H3 Studio's latent \u2192 Time Smear "
    + "\u2192 pass 2 \u2192 Exact Recover, no first sampler). Ticked, each clip is built from the "
    + "full latent saved with its draft (save_latent = full), at the draft size. The render is "
    + "saved as <clip>_derope; the draft is left untouched.";
  derLabel.onpointerdown = (e) => e.stopPropagation();
  const derNote = el("div", "gcast-read");
  cbDer.onchange = () => {
    node.properties.gcast_derope = cbDer.checked;
    if (cbDer.checked) node.properties.gcast_upscale = false;  /* one pass mode at a time */
    render(); commit();
    tlSig = ""; paintTimeline();
  };
  const derRow = el("div", "gcast-derrow");
  derRow.append(derLabel, derNote);
  cLen.append(el("div", "gcast-dersep"), derRow);

  const cRef = el("div", "gcast-card");
  cRef.append(el("div", "gcast-label", "Reference size"));
  const refRow = el("div", "gcast-refrow");
  const tog = el("div", "gcast-toggle");
  const bMatch = el("button", null, "match");
  const bMax = el("button", "max", "max");
  tog.append(bMatch, bMax);
  /* Sits beside the toggle rather than under it: the card is one control row
   * plus one note line, and a second row would push every card below it down. */
  const REFINE_PRESETS = [1, 1.5, 2, 2.5, 3, 3.5, 4];
  const selRefine = makeSelect(node);
  selRefine.setOptions(REFINE_PRESETS.map((m) => ({
    label: `${m}\u00d7`, value: String(m), note: m === 1 ? "same as pass 1" : "refine only",
  })).concat([{ label: "Custom", value: "custom", note: "1 \u2013 4" }]));
  /* The number field only shows for Custom, so the row stays one control
     wide in the usual case. refineCustom keeps it open while you type, even
     when what you type happens to be a preset value. */
  let refineCustom = false;
  const inRefine = el("input", "gcast-refmul");
  inRefine.type = "number";
  inRefine.min = 1; inRefine.max = 4; inRefine.step = 0.05;
  inRefine.title =
    "Refine-pass reference multiplier. 1\u00d7 is the same size as the first "
    + "pass, which is what happens today. Above that, the reference images are "
    + "encoded again at this multiple for the SECOND sampler only, so they are "
    + "not coarser than the latent it is sharpening. Set it to roughly your "
    + "upscale factor - H3 Studio cannot read the upscaler's setting. Costs one "
    + "extra text encode and some VRAM on that pass.";
  selRefine.el.title = inRefine.title;
  refRow.append(tog, selRefine.el, inRefine);
  const refNote = el("div", "gcast-read");

  /* What size the reference IMAGES are actually encoded at, pass 1 and refine.
     Same arithmetic as _refs() in csglide_cast.py, so it is the real number,
     not a guess:
       match  scale = min(1, sqrt(canvas area / image area))   same area as the canvas
       max    scale = min(1, 2048 / image short edge)
       refine scale = min(1, scale x multiplier)                never past the source
     then both sides rounded to 32. Needs each picture's own pixels, so they are
     measured once per file in the background. Videos are not resized for the
     refine pass, so they are left out. */
  const refRes = el("div", "gcast-refnote-res");
  const imgDims = new Map();          /* file -> {w,h} | "wait" | "fail" */
  const r32 = (v) => Math.max(32, Math.round(v / 32) * 32);
  function refSizeOf(w, h, mul) {
    const base = st.ref_image_size === "max"
      ? Math.min(1, 2048 / Math.min(w, h))
      : Math.min(1, Math.sqrt((st.width * st.height) / (w * h)));
    const ref = Math.min(1, base * Math.max(1, mul));
    return { p1: [r32(w * base), r32(h * base)], rf: [r32(w * ref), r32(h * ref)],
             capped: mul > 1 && base * mul > 1 + 1e-9, flat: base >= 1 - 1e-9 };
  }
  function paintRefRes() {
    const mul = upscaleOn() ? Number(st.ref_refine_scale) || 1 : 1;
    const files = st.slots.images.map((sl, n) => ({ n: n + 1, file: sl.file })).filter((x) => x.file);
    refRes.title = "";
    if (!files.length) { refRes.textContent = "refs: no images yet"; return; }
    const rows = [];
    let waiting = 0;
    files.forEach((x) => {
      const d = imgDims.get(x.file);
      if (d && d.w) { rows.push(Object.assign({ n: x.n, w: d.w, h: d.h }, refSizeOf(d.w, d.h, mul))); return; }
      if (d === "fail") return;
      waiting++;
      if (!d) {
        imgDims.set(x.file, "wait");
        const im = new Image();
        im.onload = () => { imgDims.set(x.file, { w: im.naturalWidth, h: im.naturalHeight }); paintRefRes(); };
        im.onerror = () => { imgDims.set(x.file, "fail"); paintRefRes(); };
        im.src = viewURL(x.file);
      }
    });
    if (!rows.length) { refRes.textContent = waiting ? "refs: measuring…" : "refs: size unknown"; return; }
    const area = (a) => a[0] * a[1];
    const big = rows.reduce((a, b) => (area(b.rf) > area(a.rf) ? b : a));
    const same = rows.every((r) => r.p1[0] === big.p1[0] && r.p1[1] === big.p1[1]
                                && r.rf[0] === big.rf[0] && r.rf[1] === big.rf[1]);
    const up = same ? "" : "up to ";
    const sz = (a) => `${a[0]}×${a[1]}`;
    let html = mul > 1
      ? `refs ${up}${sz(big.p1)} → refine ${up}<b>${sz(big.rf)}</b>`
      : `refs ${up}<b>${sz(big.p1)}</b>`;
    const capped = rows.filter((r) => r.capped).length;
    if (capped) html += ` · ${capped === rows.length ? "" : capped + " "}capped at source`;
    refRes.innerHTML = html;
    refRes.title = rows.map((r) => `@image${r.n}  ${r.w}×${r.h} source  →  pass 1 ${sz(r.p1)}`
        + (mul > 1 ? `  →  refine ${sz(r.rf)}${r.capped ? " (capped)" : ""}` : "")).join("\n")
      + "\n\nRefine never goes past a picture's own pixels."
      + (st.ref_image_size === "max" ? " Under max a source up to 2048px short edge is already at full size, so the multiplier has nothing left to add." : "")
      + "\nVideo references are not resized for the refine pass.";
  }
  cRef.append(refRow, refNote);

  row.append(cCanvas, cLen, cRef);

  /* ---- slot areas ---- */
  const flWrap = el("div");
  flWrap.append(el("div", "gcast-label", "Keyframes"));
  const flGrid = el("div", "gcast-grid fl");
  flWrap.append(flGrid);

  const refWrap = el("div");
  const imgLabel = el("div", "gcast-label", "Reference images");
  const imgGrid = el("div", "gcast-grid img");
  const vidLabel = el("div", "gcast-label", "Reference videos");
  const vidGrid = el("div", "gcast-grid med");
  /* Header row so the copy / paste-to-all icons can sit beside the label,
     the same pair the prompt header has. Wired up next to the prompt's. */
  const imgHead = el("div", "gcast-phead");
  const bCopyImg = el("button", "gcast-btn ghost");
  bCopyImg.type = "button";
  bCopyImg.title = "Copy this clip's reference images";
  const bPasteImgAll = el("button", "gcast-btn ghost");
  bPasteImgAll.type = "button";
  bPasteImgAll.title = "Paste to all clips: the copied reference images replace those of every clip";
  imgHead.append(imgLabel, el("div", "spacer"), bCopyImg, bPasteImgAll);
  refWrap.append(imgHead, imgGrid, el("div", null, ""), vidLabel, vidGrid);

  /* Audio sits OUTSIDE refWrap so it shows in both modes: in Omni it can be
     references or timeline, in First / last it is always timeline (fl2va has
     no audio references, and placing sound against a keyframe is exactly the
     lip-sync case). The switch replaces the old section label. */
  const audWrap = el("div", "gcast-audwrap");
  const audHead = el("div", "gcast-audhead");
  const audLabel = el("div", "gcast-label", "Reference audio");
  const audSeg = el("div", "gcast-seg mini");
  const btnARef = el("button", null, "Reference");
  const btnALine = el("button", null, "Timeline");
  btnARef.title = "The audio slots are references: H3 hears them and you point at "
    + "them with @audio in the prompt. The clip's own soundtrack is generated.";
  btnALine.title = "The audio slots are placed IN the clip: each one is held at the "
    + "time you set, untouched, and H3 generates its own sound in the gaps. "
    + "No @audio tokens — describe the sound in words.";
  audSeg.append(btnARef, btnALine);
  const audNote = el("div", "gcast-need");
  audHead.append(audLabel, audSeg, audNote);
  const audLane = el("div", "gcast-lane");
  const audGrid = el("div", "gcast-grid med");
  audWrap.append(audHead, audLane, audGrid);

  /* Drop an audio file straight on the lane: it goes into the first empty
     audio slot, placed where it was released, trimmed to the room left in the
     clip. Switches to Timeline if the slots were references - dropping on
     the clip's own time only means one thing. */
  audLane.addEventListener("dragover", (e) => {
    const k = dragKind(e);
    if (k === null) return;
    e.preventDefault(); e.stopPropagation();
    audLane.classList.toggle("drop", k === "" || k === "audio");
  });
  audLane.addEventListener("dragleave", (e) => {
    if (!audLane.contains(e.relatedTarget)) audLane.classList.remove("drop");
  });
  audLane.addEventListener("drop", async (e) => {
    const k = dragKind(e);
    if (k === null) return;
    e.preventDefault(); e.stopPropagation();
    audLane.classList.remove("drop");
    const f = Array.from(e.dataTransfer?.files || [])[0];
    if (!f) return;
    if (fileKind(f) && fileKind(f) !== "audio") { flashWrong(audLane); return; }
    const slot = st.slots.audios.find((sl) => !sl.file);
    if (!slot) {
      console.warn("[H3 Studio] the three audio slots are full - clear one to drop another");
      flashWrong(audLane);
      return;
    }
    const clipSecs = alignFrames(st.length) / FPS;
    const bed = audLane.querySelector(".bed");
    let at = 0;
    if (bed) {
      const r = bed.getBoundingClientRect();
      at = ((e.clientX - r.left) / Math.max(1, r.width)) * clipSecs;
    }
    at = snapF(Math.min(Math.max(0, at), Math.max(0, clipSecs - 1 / FPS)));
    try {
      const name = await uploadFile(f);
      clearSlot(slot);
      slot.file = name;
      const d = await probeDuration(viewURL(name), false);
      slot.dur = d; slot.start = 0; slot.end = d; slot.at = at;
      if (st.mode !== "fl2va") st.audio_mode = "timeline";
      fitPlaced(slot);
      render(); commit();
    } catch (err) {
      console.error("[H3 Studio] could not place the dropped audio:", err);
      flashWrong(audLane);
    }
  });
  const setAudioMode = (m) => (e) => {
    e.stopPropagation();
    if (st.audio_mode === m) return;
    st.audio_mode = m;
    /* going to the timeline: long audios already loaded fit the clip too */
    if (m === "timeline") st.slots.audios.forEach(fitPlaced);
    render(); commit();
  };
  btnARef.onclick = setAudioMode("ref");
  btnALine.onclick = setAudioMode("timeline");
  refWrap.style.display = "flex";
  refWrap.style.flexDirection = "column";
  refWrap.style.gap = "6px";

  /* ---- prompt ---- */
  const pWrap = el("div", "gcast-pwrap");
  pWrap.style.display = "flex"; pWrap.style.flexDirection = "column"; pWrap.style.gap = "6px";
  const pHead = el("div", "gcast-phead");
  pHead.append(el("div", "gcast-label", "Prompt"));
  const bExpand = el("button", "gcast-btn ghost", "⤡ Expand");
  bExpand.title = "Give the prompt the whole node";
  const SVG_COPY = '<svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.2">'
    + '<rect x="4" y="4" width="6.5" height="6.5" rx="1"/><path d="M8 4V2.5a1 1 0 0 0-1-1H2.5a1 1 0 0 0-1 1V7a1 1 0 0 0 1 1H4"/></svg>';
  const SVG_PASTEALL = '<svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.2">'
    + '<rect x="2.5" y="2" width="7" height="9" rx="1"/><path d="M4.5 2V1h3v1"/><path d="M4.5 5.5h3M4.5 7.5h3M4.5 9.5h2"/></svg>';
  const bCopyP = el("button", "gcast-btn ghost");
  bCopyP.type = "button";
  bCopyP.innerHTML = SVG_COPY;
  bCopyP.title = "Copy this clip's prompt";
  const bPasteAll = el("button", "gcast-btn ghost");
  bPasteAll.type = "button";
  bPasteAll.innerHTML = SVG_PASTEALL;
  bCopyImg.innerHTML = SVG_COPY;
  bPasteImgAll.innerHTML = SVG_PASTEALL;
  bPasteAll.title = "Paste to all clips: the copied prompt replaces the prompt of every clip";
  pHead.append(el("div", "spacer"), bCopyP, bPasteAll, bExpand);
  const chips = el("div", "gcast-chips");
  const shotbar = el("div", "gcast-shotbar");
  const gutter = el("div", "gcast-gutter");
  const gutterInner = el("div", "inner");
  gutter.append(gutterInner);
  const hl = el("div", "gcast-hl");
  /* Fractional, unrounded, and unaffected by the canvas zoom transform.
   * Filled by the ResizeObserver below; 0 until it first fires. */
  let taContentW = 0;
  const hlInner = el("div", "inner");
  hl.append(hlInner);
  const ta = el("textarea");
  ta.classList.add("gcast-hl-ta");
  ta.placeholder = "Describe the clip. Click a reference above to drop its @tag in.";
  const sHead = el("div", "gcast-phead");
  sHead.append(el("div", "gcast-label", "Prompt check"));
  const speech = el("div", "gcast-pres");

  const presLabel = el("div", "gcast-label", "Sent to the encoder as");
  const pres = el("div", "gcast-pres");
  pWrap.append(pHead, chips, shotbar, ta, sHead, speech, presLabel, pres);
  pWrap.append(gutter);
  pWrap.append(hl);
  ta.style.paddingLeft = "17px";          // room for the gutter bar
  /* Only needed on the fallback path; the scroll timeline handles it natively. */
  ta.addEventListener("scroll", () => {
    if (!SCROLL_DRIVEN) paintGutterBars();
    scrollHL();
  }, { passive: true });
  /* Expand, collapse, a node resize and the drag handle all change the
   * textarea's box; the gutter is positioned from it, so it has to follow. */
  if (window.ResizeObserver) {
    new ResizeObserver((entries) => {
      /* contentBoxSize is the only reading of the textarea's inner width that
       * is BOTH fractional and in layout pixels. clientWidth is rounded to a
       * whole pixel, which wraps a long line one letter early on a
       * fractional box; getBoundingClientRect is fractional but SCALED by the
       * canvas zoom, which is worse. */
      const b = entries[0] && entries[0].contentBoxSize && entries[0].contentBoxSize[0];
      if (b && b.inlineSize > 0) taContentW = b.inlineSize;
      syncGutter();
    }).observe(ta);
  }
  window.addEventListener("resize", () => syncGutter());

  root.append(bar, tl, modeBar, row, flWrap, refWrap, audWrap, pWrap);
  /* the strip is laid out in pixels, so it has to be re-measured whenever the
     node is resized -- there is no CSS that can do proportional-with-a-floor */
  if (window.ResizeObserver) new ResizeObserver(() => paintTimeline()).observe(tlView);

  /* ------------------------------------------------------------ slots */

  function clearSlot(slot) { for (const k of Object.keys(slot)) delete slot[k]; }

  /* A token is only "in the prompt" if it isn't a prefix of a longer one —
   * @video1 must not match inside @videoaudio1. */
  const tokenRe = (t) => new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?![0-9A-Za-z])", "g");
  const hasToken = (t) => !!t && tokenRe(t).test(st.prompt);

  function fileKind(f) {
    const t = f?.type || "";
    if (t.startsWith("image/")) return "image";
    if (t.startsWith("video/")) return "video";
    if (t.startsWith("audio/")) return "audio";
    /* No MIME type at all is common for containers the OS does not know --
       mkv on a machine without a matroska registration is the usual one. The
       extension still says what it is. */
    const ext = (f?.name || "").split(".").pop().toLowerCase();
    return EXT_KIND[ext] || "";   /* still unknown: let it through, don't block */
  }

  /* First empty slot of the right kind, else the last one so a full rack still
     takes the file rather than dropping it on the floor. Tokens are renumbered
     against filled slots at emit, so the index chosen here does not matter. */
  async function routeToFreeSlot(kind, file) {
    const bank = kind === "image" ? st.slots.images
               : kind === "video" ? st.slots.videos
               : kind === "audio" ? st.slots.audios : null;
    if (!bank || !bank.length) return false;
    const slot = bank.find((sl) => !sl.file) || bank[bank.length - 1];
    await assign(slot, file, kind, null);
    return true;
  }

  function flashPanel() {
    root.classList.add("gcast-reject");
    setTimeout(() => root.classList.remove("gcast-reject"), 320);
  }

  function flashWrong(node_) {
    node_.classList.add("gcast-reject");
    setTimeout(() => node_.classList.remove("gcast-reject"), 320);
  }

  /* ---- several pictures at once ---------------------------------------
   * The rack holds nine and a cast usually arrives as a folder, so one file
   * per gesture was the wrong unit. The picker and a drop both fill a RUN of
   * slots now.
   *
   * Where the run starts depends on where it landed. Released on a card it
   * fills from that card forward, overwriting -- the card you aimed at is
   * where you meant the batch to begin. Released on the rack or on plain
   * panel with no card under the pointer, it fills the EMPTY slots and leaves
   * the filled ones alone.
   *
   * Order is whatever the file manager handed over, which is often not the
   * order you want. That is what the reorder drag below is for.
   */
  async function fillImages(files, startIdx) {
    const bank = st.slots.images;
    const list = Array.from(files).filter((f) => (fileKind(f) || "image") === "image");
    if (!list.length) return 0;

    const targets = [];
    if (startIdx != null) {
      for (let i = startIdx; i < bank.length && targets.length < list.length; i++) targets.push(i);
    } else {
      for (let i = 0; i < bank.length && targets.length < list.length; i++) {
        if (!bank[i].file) targets.push(i);
      }
    }
    if (!targets.length) { flashPanel(); return 0; }

    let n = 0;
    for (let i = 0; i < targets.length; i++) {
      try {
        const name = await uploadFile(list[i]);
        const slot = bank[targets[i]];
        clearSlot(slot);
        slot.file = name;
        n++;
        render();        /* they land one at a time, which is the progress bar */
      } catch (err) {
        console.error("[H3 Studio] upload failed for", list[i]?.name, err);
        break;
      }
    }
    commit();
    if (n < list.length) {
      /* More files than room, or an upload died. Say which rather than
         swallowing the rest silently. */
      console.warn(`[H3 Studio] ${list.length - n} image(s) not placed \u2014 the rack holds ${bank.length}`);
      flashPanel();
    }
    return n;
  }

  /* A loose drop of several files. Images go in as a batch; a clip or a sound
     still goes one at a time, since those racks are three deep and there is no
     folder-of-nine case to serve there. */
  async function routeFiles(files, fallbackKind) {
    const imgs = [], rest = [];
    for (const f of Array.from(files)) {
      const k = fileKind(f) || fallbackKind;
      if (k === "image") imgs.push(f);
      else if (k === "video" || k === "audio") rest.push([k, f]);
    }
    let n = 0;
    if (imgs.length) n += await fillImages(imgs, null);
    for (const [k, f] of rest) { if (await routeToFreeSlot(k, f)) n++; }
    return n;
  }

  /* ---- reorder ---------------------------------------------------------
   * Drag a picture onto another image slot to swap the two.
   *
   * Pointer-based, NOT HTML5 drag. The panel deliberately swallows file drags
   * whole so a near-miss can be routed instead of escaping to the graph, and a
   * native drag started inside it would race that handler for the same events.
   * This follows the trim handle's pattern instead: capture on the card, move
   * and up on document in the CAPTURE phase, because LiteGraph eats the move
   * stream otherwise.
   */
  let lastDragEnd = 0;

  function ghostFor(slot, card) {
    const r = card.getBoundingClientRect();
    const accent = getComputedStyle(root).getPropertyValue("--h3-accent").trim() || "#4f8cd6";
    const g = el("div");
    /* Inline, not a class: it lives on document.body like the @ popup, where
       it would no longer inherit the panel's CSS variables. */
    g.style.cssText = "position:fixed; z-index:9999; pointer-events:none;"
      + `width:${Math.max(48, Math.round(r.width))}px;`
      + "transform:translate(-50%,-50%); border-radius:7px; overflow:hidden;"
      + `opacity:.9; border:1px solid ${accent}; box-shadow:0 10px 28px rgba(0,0,0,.65);`;
    const img = el("img");
    img.src = viewURL(slot.file);
    img.draggable = false;
    img.style.cssText = "width:100%; aspect-ratio:1/1; object-fit:cover; display:block;";
    g.append(img);
    document.body.append(g);
    return g;
  }

  /* The prompt names SLOTS, not pictures, so the two cases pull opposite ways:
     remapping the tokens keeps each sentence pointing at the picture it was
     written about, while leaving them alone keeps a prompt that is already
     right. DEFAULT IS TO LEAVE THE PROMPT ALONE -- a reorder is usually the
     pictures catching up with a prompt, not the other way round, and a silent
     rewrite of text you did not touch is the worse surprise of the two.
     Hold Alt on release to remap the tokens with the picture. */
  function swapPromptTokens(i, j) {
    const a = `@image${i + 1}`, b = `@image${j + 1}`;
    const p = st.prompt || "";
    if (!tokenRe(a).test(p) && !tokenRe(b).test(p)) return;
    const HOLD = "\u0000gcast\u0000";
    const out = p.replace(tokenRe(a), HOLD).replace(tokenRe(b), a).split(HOLD).join(b);
    st.prompt = out;
    const scroll = ta.scrollTop;      /* assigning .value can reset it */
    ta.value = out;
    ta.scrollTop = scroll;
    syncHL();
  }

  function swapImages(i, j, remapTokens) {
    const bank = st.slots.images;
    const a = bank[i], b = bank[j];
    if (!a || !b || a === b) return;
    /* Contents, not the array entries. The slot OBJECTS are held elsewhere --
       element datasets, the media cache's weak keys -- so moving the objects
       themselves would leave those references pointing at the wrong card. */
    const tmp = { ...a };
    clearSlot(a); Object.assign(a, b);
    clearSlot(b); Object.assign(b, tmp);
    if (remapTokens) swapPromptTokens(i, j);
    render(); commit();
  }

  function wireImageReorder(card, idx) {
    card.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      if (e.target.closest(".gcast-x")) return;      /* the clear button */
      const slot = st.slots.images[idx];
      if (!slot || !slot.file) return;               /* an empty slot carries nothing */
      const x0 = e.clientX, y0 = e.clientY;
      let moved = false, ghost = null, over = null;

      const mark = (c) => {
        if (over === c) return;
        if (over) over.classList.remove("gcast-tgt");
        over = c;
        if (over) over.classList.add("gcast-tgt");
      };

      const onMove = (ev) => {
        if (!moved) {
          /* A few pixels of slack, so a plain click still opens the picker */
          if (Math.abs(ev.clientX - x0) < 5 && Math.abs(ev.clientY - y0) < 5) return;
          moved = true;
          card.classList.add("gcast-src");
          ghost = ghostFor(slot, card);
          document.body.style.cursor = "grabbing";
        }
        ghost.style.left = ev.clientX + "px";
        ghost.style.top = ev.clientY + "px";
        /* the ghost is pointer-events:none, so it is never what is found here */
        const hit = document.elementFromPoint(ev.clientX, ev.clientY);
        const c = hit && hit.closest ? hit.closest("[data-img-index]") : null;
        mark(c && c !== card && root.contains(c) ? c : null);
      };

      const finish = (ev) => {
        document.removeEventListener("pointermove", onMove, true);
        document.removeEventListener("pointerup", finish, true);
        document.removeEventListener("pointercancel", finish, true);
        try { card.releasePointerCapture(e.pointerId); } catch (_) { /* already released */ }
        document.body.style.cursor = "";
        if (ghost) ghost.remove();
        card.classList.remove("gcast-src");
        const target = over;
        if (target) target.classList.remove("gcast-tgt");
        if (!moved) return;                  /* it was a click after all */
        /* It was a drag, and the click that follows a pointerup would open the
           file picker on the card just released. Stamped rather than flagged so
           nothing depends on a timer beating the click. */
        lastDragEnd = Date.now();
        if (!target || ev.type !== "pointerup") return;   /* cancelled: no swap */
        const to = Number(target.dataset.imgIndex);
        /* Alt asks for the tokens to follow the picture; bare drop moves the
           picture only and the prompt is left exactly as typed. */
        if (Number.isInteger(to)) swapImages(idx, to, ev.altKey);
      };

      document.addEventListener("pointermove", onMove, true);
      document.addEventListener("pointerup", finish, true);
      document.addEventListener("pointercancel", finish, true);
      try { card.setPointerCapture(e.pointerId); } catch (_) { /* still works without */ }
    });
  }

  /* A placed audio longer than the room left in the clip is trimmed to fit,
     so its block's right edge sits on the clip's end instead of running past
     it: dragging that edge then shortens it visibly from the first pixel.
     Only on the timeline - a reference audio keeps its whole length. */
  function fitPlaced(slot) {
    if (!audioPlaced(st) || st.slots.audios.indexOf(slot) < 0 || !(slot.dur > 0)) return;
    const clipSecs = alignFrames(st.length) / FPS;
    const room = Math.max(1 / FPS, clipSecs - Math.max(0, +slot.at || 0));
    const start = Math.max(0, +slot.start || 0);
    if ((+slot.end || slot.dur) - start > room + 1e-3) {
      slot.end = Math.min(slot.dur, snapF(start + room));
    }
  }

  async function assign(slot, file, kind, token) {
    const name = await uploadFile(file);
    clearSlot(slot);
    slot.file = name;
    if (kind !== "image") {
      const d = await probeDuration(viewURL(name), kind === "video");
      slot.dur = d; slot.start = 0; slot.end = d;
      if (kind === "video") slot.audio = true;
      fitPlaced(slot);
    }
    render(); commit();
    /* Dropped or picked clips skip the adopt route entirely, so they arrive
       with no chroma known -- and a clip from somewhere else is precisely the
       one worth checking. Done after the render so the slot appears at once
       and the badge follows. */
    if (slot === st.cont && kind === "video") {
      if (upscaleOn()) slot.upJoin = Date.now();     /* an upscale to join onto */
      tagChroma(slot, name);
      /* A clip dropped straight on CONTINUE FROM is a continuation like any
         other, so it gets the seam reference the adopt route gets. Pin the
         guide window first so both land on the same tail. */
      const win = tailWindow(slot.dur || 0, overlapFrames());
      slot.start = win.start; slot.end = win.end;
      await carrySeamRef({ mirror: slot }, win);
      render(); commit();
    }
  }

  /* Ask the server what a file in input/ actually is. Quiet on failure: an
     unknown chroma just means no badge, which is the state before this ran. */
  async function tagChroma(slot, name) {
    try {
      const i = name.lastIndexOf("/");
      const sub = i >= 0 ? name.slice(0, i) : "";
      const base = i >= 0 ? name.slice(i + 1) : name;
      const r = await api.fetchApi("/cglide/probe?type=input"
        + `&filename=${encodeURIComponent(base)}&subfolder=${encodeURIComponent(sub)}`);
      if (r.status !== 200) return;
      const d = await r.json();
      if (slot.file !== name) return;      /* the slot moved on while we waited */
      slot.chroma = d.chroma || "";
      slot.codec = d.codec || "";
      /* a container the browser could not decode still has a real duration */
      if (!slot.dur && d.duration) {
        slot.dur = d.duration; slot.start = 0; slot.end = d.duration;
      }
      render(); commit();
    } catch (err) {
      console.warn("[H3 Studio] probe failed:", err);
    }
  }

  /* ------------------------------------------------- adopt a finished render
   * Renders land in output/, guides are read from input/cglide/. The copy is
   * done SERVER-SIDE by /cglide/adopt_output -- pulling a 12s 4:4:4 file into
   * the browser only to post the same bytes back would move hundreds of
   * megabytes across the loopback for a disk copy.
   */
  /* ------------------------------------------------ what am I about to take?
   * Hovering the button probes the newest output and says what it is, BEFORE
   * it is adopted. Worth the round trip because chroma is not cosmetic here:
   * measured on the same clip pair, an AV1 yuv420p10le guide made Glide Join
   * report a -2 frame correspondence on every run, while 4:2:2 and 4:4:4
   * guides reported none. Three quarters of the chroma is gone before the
   * model sees the frames, so the anchor is weaker.
   * Probing is cached server-side on path+mtime, so a second hover is free. */
  const CHROMA_WARN = "4:2:0";
  let hoverProbe = null;

  const CARRY_TIP = "Take the newest render as a look reference \u2014 sound off, "
                  + "trimmed to the clearest window. Hold Alt for the whole clip.";

  function describeSource(info, forReference) {
    if (!info || !info.name) {
      return forReference ? CARRY_TIP : "Take the newest video from the output folder";
    }
    const what = [info.codec, info.chroma].filter(Boolean).join(" ");
    const head = what ? `${info.name} \u2014 ${what}` : info.name;
    /* The 4:2:0 finding was about the GUIDE path -- a subsampled anchor made
       Glide Join report a frame correction every run. A reference carries no
       timing, so the same file is fine here and the warning would be noise. */
    if (forReference) return head + "\n\n" + CARRY_TIP;
    if (info.chroma === CHROMA_WARN) {
      return head + "\n\nSubsampled guide: the continuation anchors less exactly "
                  + "and the join needs a frame correction. 4:2:2 or better is cleaner.";
    }
    return head;
  }

  function primeLastRenderTip(btn, forReference) {
    /* one request per hover, and the answer is reused for the next one */
    if (hoverProbe) { hoverProbe.then((i) => { btn.title = describeSource(i, forReference); }); return; }
    hoverProbe = api.fetchApi("/cglide/recent_outputs?limit=1&probe=1")
      .then((r) => (r.status === 200 ? r.json() : []))
      .then((list) => (Array.isArray(list) && list.length ? list[0] : null))
      .catch(() => null);
    hoverProbe.then((i) => { btn.title = describeSource(i, forReference); });
    /* the newest output changes as soon as anything renders */
    setTimeout(() => { hoverProbe = null; }, 15000);
  }

  /* Adopt one NAMED output. Shared by the button and by the run loop, which
     needs a specific file rather than whatever happens to be newest. */
  async function adoptInto(slot, pick, opts) {
    opts = opts || {};
    const a = await api.fetchApi("/cglide/adopt_output", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        filename: pick.name, subfolder: pick.subfolder || "", type: pick.type || "output",
      }),
    });
    if (a.status !== 200) throw new Error(`adopt_output ${a.status}`);
    const d = await a.json();
    const name = d.subfolder ? `${d.subfolder}/${d.name}` : d.name;
    clearSlot(slot);
    slot.file = name;
    /* Remember the render this copy came from, so the node can find the
       latent Glide Video saved next to it. */
    slot.origin = { name: String(pick.name || ""), subfolder: String(pick.subfolder || ""),
                    type: pick.type === "temp" ? "temp" : "output" };
    /* Ask the browser first; fall back to the server's reading. The browser
       reports 0 for anything it cannot decode, and HEVC 4:4:4 in Matroska --
       what the high-fidelity preset writes -- is exactly that case. Without a
       duration there is no window to draw. */
    let dur = await probeDuration(viewURL(name), true);
    if (!dur) dur = Number(d.duration) || 0;
    slot.dur = dur; slot.start = 0; slot.end = dur;
    /* A look carry takes the picture only. Leaving the soundtrack on would
       mint an @videoaudio tag and pull the previous clip's mix into the
       conditioning of the next one, which is not what "same room" means. */
    slot.audio = !opts.silent;
    /* Assigned unconditionally, including to nothing: a blank probe must clear
       a previous file's label rather than leave it standing over the new one.
       Skipped for a REFERENCE: the 4:2:0 chip speaks about anchoring exactly,
       which is the guide path's problem. On a look reference it is a warning
       about something that cannot happen. */
    slot.chroma = opts.reference ? "" : (d.chroma || "");
    slot.codec = opts.reference ? "" : (d.codec || "");
    if (slot === st.cont && upscaleOn()) slot.upJoin = Date.now();
    /* start/end left at the full range on purpose: the render pass snaps an
       untouched continuation clip to its last 22 frames. */
    return d;
  }

  /* How many frames a look carry keeps. The first rung of the 17k+5 ladder:
   * enough to be a legal reference, and a look reference needs no more than
   * one clear picture. The CONTINUE FROM guide is a different thing entirely
   * and still takes its tested 22 - that one is anchoring motion. */
  const LOOK_CARRY_FRAMES = 5;

  /* Ask the server which window of this clip best SHOWS the scene, and write it
   * into the slot's own trim. Deliberately not computed in the browser: the pick
   * has to be the same one the build would make, and it is already in Python.
   *
   * Writing start/end rather than leaving a flag for the node means the window
   * you see is the window that renders - the same principle as Render all
   * driving the panel instead of the graph.
   */
  async function applySmartSpan(slot) {
    delete slot.spanNote; delete slot.spanScore;
    try {
      const r = await api.fetchApi("/cglide/pick_span?file="
                                   + encodeURIComponent(slot.file || ""));
      if (r.status !== 200) throw new Error(`pick_span ${r.status}`);
      const d = await r.json();
      if (!d || !d.ok) {
        /* Nothing legible anywhere, or PyAV could not read it. The full-range
           trim it was adopted with is left standing. */
        slot.spanNote = "weak";
        return null;
      }
      /* Keep the picker's MOMENT, drop its length.
       *
       * pick_span returns a window sized for a guide - 22 frames or more. A
       * look carry is not a guide: it carries no timing, it is there so the
       * next clip can see the room and the grade. Everything past the first
       * few frames is encode time and more of the old clip pulled into the
       * conditioning, for a picture that was already there in frame one.
       *
       * The half frame of slack is so that rounding on the way to Python
       * cannot land under 5 and take the run below the shortest legal rung. */
      const mid = (+d.start + +d.end) / 2;
      const first = Math.max(0, Math.round(mid * FPS) - Math.floor(LOOK_CARRY_FRAMES / 2));
      const lastStart = Math.max(0, Math.round((slot.dur || 0) * FPS) - LOOK_CARRY_FRAMES);
      slot.start = Math.min(first, lastStart) / FPS;
      slot.end = slot.start + (LOOK_CARRY_FRAMES + 0.5) / FPS;
      slot.spanNote = d.note || "";
      slot.spanScore = +d.score;
      return { ...d, start: slot.start, end: slot.end, frames: LOOK_CARRY_FRAMES };
    } catch (err) {
      console.warn("[H3 Studio] smart span pick failed:", err);
      return null;
    }
  }

  /* The hand version of Render all's carry mode: take the newest render as a
   * look REFERENCE rather than a guide -- sound off (an @videoaudio tag would
   * otherwise pull the previous clip's mix into this one's conditioning), and
   * trimmed to the window the picker thinks reads best.
   *
   * Alt takes the whole clip untrimmed, for when you want to place the window
   * by hand. Worth having on its own, without a project: one shot continued
   * from the last one is the common case, and it did not need a run loop.
   */
  async function carryLastRender(slot, card, btn, raw) {
    if (btn) { btn.disabled = true; btn.textContent = "\u2026"; }
    try {
      const r = await api.fetchApi("/cglide/recent_outputs?limit=1");
      if (r.status !== 200) throw new Error(`recent_outputs ${r.status}`);
      const list = await r.json();
      if (!Array.isArray(list) || !list.length) {
        console.warn("[H3 Studio] no video found in the output folder");
        flashWrong(card);
        return;
      }
      await adoptInto(slot, { ...list[0], type: "output" },
                      { silent: true, reference: true });
      slot.carry = true;          /* earns the injected job line at emit */
      if (!raw) {
        const got = await applySmartSpan(slot);
        if (got) {
          console.log(`[H3 Studio] carry window ${got.start.toFixed(2)}s..`
                    + `${got.end.toFixed(2)}s (${got.frames}f, score ${got.score})`
                    + (got.note ? ` \u2014 ${got.note}` : ""));
        }
      }
      render(); commit();
    } catch (err) {
      console.error("[H3 Studio] could not carry the last render:", err);
      flashWrong(card);
    } finally {
      /* render() has rebuilt the card by now, so this only fires on the paths
         that returned early -- which is exactly when the button still exists. */
      if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = "last render"; }
    }
  }

  /* The SEAM REFERENCE. The guide is frame-exact at the join and holds nothing
   * past it: at hi+1 the anchor lets go and the model is back on its own
   * exposure. The same tail, handed over a second time as an ordinary video
   * reference, carries no timing at all but stays present for the whole clip -
   * so it is still there after the anchor releases.
   *
   * Not the look carry, and deliberately none of its machinery: no span
   * picking (the window is the guide's, not the clearest moment), no `carry`
   * flag (its injected line tells the model to ignore camera and action, which
   * is the opposite of what a continuation wants). Sound off, because an
   * @videoaudio tag would pull the previous clip's mix into this one.
   */
  const SEAM_REF_SLOT = 2;                       // video 3
  async function carrySeamRef(pick, win) {
    /* Default on, but measured both ways: it usually holds the look and the
       design better past the join, and on some shots it darkens more instead
       and nudges the camera. So it is a setting, not a rule. */
    if (!settings().seamRef) return;
    if (upscaleOn()) return;        /* the upscale pass joins, it does not guide */
    const slot = (st.slots.videos || [])[SEAM_REF_SLOT];
    if (!slot) return;
    if (slot.file && !slot.seam) {
      console.warn(`[H3 Studio] seam reference: replacing ${slot.file} in video `
                 + `${SEAM_REF_SLOT + 1} \u2014 the continuation owns that slot`);
    }
    if (pick && pick.mirror) {
      /* The file is already in input/ - dropped or picked straight onto
         CONTINUE FROM. Copying the guide slot's own fields is both correct and
         cheaper than sending it back through adopt, which reads from output/. */
      clearSlot(slot);
      slot.file = pick.mirror.file;
      slot.dur = pick.mirror.dur;
      slot.chroma = pick.mirror.chroma || "";
      slot.codec = pick.mirror.codec || "";
      slot.audio = false;
    } else {
      await adoptInto(slot, pick, { silent: true, reference: true });
    }
    /* Same window as the guide. Same file, so the seconds transfer directly. */
    if (win && win.end > win.start) { slot.start = win.start; slot.end = win.end; }
    slot.seam = true;
    delete slot.carry; delete slot.spanNote; delete slot.spanScore;
  }

  async function adoptLastRender(slot, card, btn) {
    if (btn) { btn.disabled = true; btn.textContent = "\u2026"; }
    try {
      const r = await api.fetchApi("/cglide/recent_outputs?limit=1");
      if (r.status !== 200) throw new Error(`recent_outputs ${r.status}`);
      const list = await r.json();
      if (!Array.isArray(list) || !list.length) {
        /* Nothing rendered yet, or the outputs went somewhere else. Say so
           rather than failing mutely. */
        console.warn("[H3 Studio] no video found in the output folder");
        flashWrong(card);
        return;
      }
      const pick = { ...list[0], type: "output" };
      await adoptInto(slot, pick);
      /* Pin the guide's window here rather than leaving it to render()'s
         normalisation, so the seam reference has a window to mirror. */
      const win = tailWindow(slot.dur || 0, overlapFrames());
      slot.start = win.start; slot.end = win.end;
      if (slot === st.cont) await carrySeamRef({ mirror: slot }, win);
      render(); commit();
    } catch (err) {
      console.error("[H3 Studio] could not adopt the last render:", err);
      flashWrong(card);
    } finally {
      if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = "last render"; }
    }
  }

  function wireDrop(node_, slot, kind, accept, token, imgIndex) {
    /* Only the nine-image rack takes a batch: the keyframe pair is two slots
       with different jobs, and picking several files into it means nothing. */
    const multi = imgIndex != null;
    node_.addEventListener("click", async (e) => {
      if (e.target.closest(".gcast-x, .gcast-track, .gcast-chk, .gcast-times, .gcast-quick, .gcast-place")) return;
      /* A press that turned into a reorder drag ends with a click on the card.
         Ignoring it is what stops the picker opening every time a picture moves. */
      if (Date.now() - lastDragEnd < 300) return;
      if (multi) {
        const list = await pickFile(accept, true);
        if (!list || !list.length) return;
        if (list.length === 1) await assign(slot, list[0], kind, token);
        else await fillImages(list, imgIndex);
        return;
      }
      const f = await pickFile(accept);
      if (f) await assign(slot, f, kind, token);
    });
    node_.dataset.kind = kind;
    /* The paste handler finds its target by hover, and a hovered element only
     * knows its kind from the dataset. Carry the slot object and its token on
     * the element too, so a paste can go straight into the slot under the
     * pointer instead of always routing to the first free one. Re-set on every
     * render, since these elements are rebuilt. */
    node_.__gcastSlot = slot;
    node_.__gcastToken = token || null;
    node_.addEventListener("dragover", (e) => {
      const k = dragKind(e);
      if (k === null) return;                    /* not a file: leave it alone */
      e.preventDefault(); e.stopPropagation();
      /* a mismatch stays unhighlighted, so the wrong slot never looks willing */
      node_.classList.toggle("drop", k === "" || k === kind);
    });
    /* dragleave also fires crossing into a child, which made the highlight
       flicker. Only clear when the pointer has really left the card. */
    node_.addEventListener("dragleave", (e) => {
      if (!node_.contains(e.relatedTarget)) node_.classList.remove("drop");
    });
    node_.addEventListener("drop", async (e) => {
      const k = dragKind(e);
      if (k === null) return;
      e.preventDefault(); e.stopPropagation(); node_.classList.remove("drop");
      const files = Array.from(e.dataTransfer?.files || []);
      const f = files[0];
      if (!f) return;
      if (fileKind(f) && fileKind(f) !== kind) { flashWrong(node_); return; }
      /* Several pictures released on one card fill from THAT card forward --
         the slot you aimed at is where the batch begins. */
      if (multi && files.length > 1) { await fillImages(files, imgIndex); return; }
      await assign(slot, f, kind, token);
    });
  }

  function imageSlot(slot, caption, token) {
    const card = el("div", "gcast-slot" + (slot.file ? " filled" : ""));
    const thumb = el("div", "gcast-thumb");
    if (slot.file) {
      const img = el("img"); img.src = viewURL(slot.file); img.loading = "lazy";
      img.draggable = false;          /* see .gcast-thumb img in the sheet */
      thumb.append(img);
    } else thumb.append(el("div", "gcast-empty", "+"));
    const cap = el("div", "gcast-cap");
    cap.append(el("span", "n", caption));
    if (slot.file && token) cap.append(el("span", null, token));
    if (slot.file) {
      const x = el("button", "gcast-x", "×");
      x.title = "Clear slot";
      x.onclick = (e) => { e.stopPropagation(); clearSlot(slot); render(); commit(); };
      cap.append(x);
    }
    card.append(thumb, cap);
    return card;
  }

  /* ---- waveforms ---------------------------------------------------
   * Decoded once per file and cached. decodeAudioData handles whatever the
   * browser can play, so an mp4's soundtrack works as well as a wav.
   */
  const wavCache = new Map();

  /* ---- media element reuse ------------------------------------------
   * render() rebuilds every slot, and a fresh <video> with a src reloads:
   * the poster frame drops out and comes back, which reads as the whole
   * video rack blinking every time an image is pasted or replaced. Nothing
   * is actually wrong, but you have to look to be sure.
   *
   * The element is kept per slot instead and re-appended. Moving a live media
   * element to a new parent does NOT reload it, so the frame stays put.
   * Keyed weakly on the slot object, which survives renders and is dropped
   * with the state on load().
   */
  const mediaCache = new WeakMap();

  /* trim() re-wires transport listeners on every render. On a NEW element that
   * is free; on a reused one they would stack up, so every added listener is
   * recorded and cleared before the slot is wired again. */
  function onMedia(m, ev, fn) {
    (m.__gcastL || (m.__gcastL = [])).push([ev, fn]);
    m.addEventListener(ev, fn);
  }
  function clearMediaListeners(m) {
    for (const [ev, fn] of m.__gcastL || []) m.removeEventListener(ev, fn);
    m.__gcastL = [];
  }

  /* Same element back while the file is unchanged; a new one when the slot has
   * been given a different file, since that genuinely has to load. */
  function mediaFor(slot, tag, file) {
    const cached = mediaCache.get(slot);
    if (cached && cached.tagName === tag.toUpperCase() && cached.__gcastFile === file) {
      clearMediaListeners(cached);
      return cached;
    }
    const m = el(tag);
    m.__gcastFile = file;
    m.src = viewURL(file);
    m.preload = "metadata";
    mediaCache.set(slot, m);
    return m;
  }

  function peaksFor(file) {
    if (wavCache.has(file)) return wavCache.get(file);
    const job = (async () => {
      const buf = await (await fetch(viewURL(file))).arrayBuffer();
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return null;
      const ctx = new Ctx();
      try {
        const audio = await ctx.decodeAudioData(buf);
        const ch = audio.getChannelData(0);
        const N = 1400, block = Math.max(1, Math.floor(ch.length / N));
        const out = new Float32Array(N);
        let peak = 0;
        for (let i = 0; i < N; i++) {
          let m = 0;
          const s0 = i * block;
          for (let k = 0; k < block; k += 3) {
            const v = Math.abs(ch[s0 + k] || 0);
            if (v > m) m = v;
          }
          out[i] = m;
          if (m > peak) peak = m;
        }
        if (peak > 0) for (let i = 0; i < N; i++) out[i] /= peak;   // normalise for display
        return out;
      } finally { ctx.close?.(); }
    })().catch(() => null);
    wavCache.set(file, job);
    return job;
  }

  function drawWave(cv, peaks) {
    const w = cv.clientWidth || 1, h = cv.clientHeight || 44;
    const dpr = window.devicePixelRatio || 1;
    cv.width = Math.max(1, Math.round(w * dpr));
    cv.height = Math.max(1, Math.round(h * dpr));
    const g = cv.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    if (!peaks) {
      g.strokeStyle = "rgba(255,255,255,.10)";
      g.beginPath(); g.moveTo(0, h / 2); g.lineTo(w, h / 2); g.stroke();
      return;
    }
    const mid = h / 2, pad = 3;
    g.fillStyle = "rgba(255,255,255,.34)";
    for (let x = 0; x < w; x++) {
      const v = peaks[Math.min(peaks.length - 1, Math.floor((x / w) * peaks.length))] || 0;
      const bar = Math.max(1, v * (mid - pad));
      g.fillRect(x, mid - bar, 1, bar * 2);
    }
  }

  /* Reference videos are re-snapped DOWN to the 17k+5 grid after trimming, so a
   * 20-frame trim silently becomes 5. Handles stay free; the readout tells the
   * truth about what survives. */
  const gridDown = (n) => { let g = Math.floor(n); while (g > 0 && g % 17 !== 5) g--; return g; };
  const effFrames = (span, capFrames) => {
    let want = Math.max(0, Math.round(span * FPS) + 1);
    if (capFrames) want = Math.min(want, capFrames);
    return gridDown(want);
  };
  const gridSpans = (dur) => {
    const out = [];
    for (let g = 5; ; g += 17) {
      const sp = (g - 1) / FPS;
      if (sp > dur) break;
      out.push({ g, sp });
    }
    return out;
  };
  /* The last `want` frames of a clip, on the grid, or the largest run the clip
     can actually supply. One definition, used by the continuation slot's own
     normalisation and by the seam reference that mirrors it — the two must
     land on the same window or the reference stops being the same tail. */
  const tailWindow = (dur, want) => {
    const spans = gridSpans(dur || 0);
    const pick = spans.find((r) => r.g === (want || 22)) || spans[spans.length - 1];
    return pick ? { start: Math.max(0, dur - pick.sp), end: dur }
                : { start: 0, end: dur || 0 };
  };

  /* dual-handle trim, in seconds, clamped to the clip's own duration */
  function trim(slot, usedSeconds, isVideo, media, label, tailOnly, onLive) {
    const wrap = el("div", "gcast-trim");
    const track = el("div", "gcast-track");
    const wave = el("canvas", "gcast-wave");
    const head = el("div", "gcast-head");
    const span = el("div", "gcast-span");
    const hA = el("div", "gcast-h a"); hA.tabIndex = 0; hA.title = "Trim start";
    const hB = el("div", "gcast-h b"); hB.tabIndex = 0; hB.title = "Trim end";
    const used = el("div", "gcast-used");
    track.append(wave, span, used, head, hA, hB);
    /* Chroma sits ON the waveform, at the left, because that is where the eye
     * already is when judging the window. Green for 4:4:4 and 4:2:2, which
     * both anchored cleanly in testing; amber-red for 4:2:0, which made Glide
     * Join report a frame correction on every run. */
    let cornered = false;   // a chip is occupying one of the top corners
    if (slot.chroma) {
      cornered = true;
      const weak = slot.chroma === CHROMA_WARN;
      const chip = el("div", "gcast-chroma" + (weak ? " weak" : ""),
                      weak ? `${slot.chroma} \u00b7 anchors less exactly` : slot.chroma);
      chip.title = weak
        ? `${slot.codec || "source"} ${slot.chroma} \u2014 three quarters of the chroma is `
          + "thrown away before the model reads the guide, so the continuation "
          + "anchors less exactly. A 4:2:2 or 4:4:4 source is cleaner."
        : `${slot.codec || "source"} ${slot.chroma} \u2014 anchors cleanly`;
      track.append(chip);
    }
    /* What the smart pick thought of the window it chose. Amber on "weak" for
       the same reason 4:2:0 is amber: the render will go ahead and be worse,
       and there is nothing in the finished file to say why. */
    if (slot.spanNote !== undefined && slot.spanNote !== null && slot.spanNote !== "") {
      cornered = true;
      const weak = slot.spanNote === "weak";
      const note = el("div", "gcast-spannote" + (weak ? " weak" : ""),
                      weak ? "weak span" : slot.spanNote);
      note.title = weak
        ? "Nothing in this clip reads clearly \u2014 the best window found is "
          + "dark, flat or blurred. It will still carry colour and grade, but "
          + "little else. Trim it by hand, or carry from a different clip."
        : `${slot.spanNote} \u2014 the segment this window sits in is short, so `
          + "there was not much to choose from.";
      track.append(note);
    }
    if (label) {
      const lb = el("div", "gcast-wavlabel" + (cornered ? " inset" : ""));
      const sp = el("span");
      const inner = el("i", null, label);
      sp.append(inner);
      track.title = label;   // on the track, not the label: the label is inert
      lb.append(sp);
      track.append(lb);
      /* Measured after layout, because whether a name overflows depends on the
         node's width and on whether a chroma chip pushed the padding in. rAF
         so the element is in the document and has been laid out. The inner
         width is the true text width; the span is the window onto it. */
      requestAnimationFrame(() => {
        const over = inner.offsetWidth - sp.clientWidth;
        if (over > 1) {
          lb.classList.add("long");
          lb.style.setProperty("--gc-slide", (-over - 2) + "px");
        }
      });
    }
    const times = el("div", "gcast-times");
    const play = el("button", "gcast-play", "\u25B6");
    play.title = "Play the trimmed range";
    const tL = el("span"), tR = el("span");
    times.append(play, tL, tR);
    wrap.append(track, times);

    /* waveform: draw once decoded, and again if the node is resized */
    if (slot.file) {
      peaksFor(slot.file).then((pk) => drawWave(wave, pk));
      try {
        const ro = new ResizeObserver(() => {
          peaksFor(slot.file).then((pk) => drawWave(wave, pk));
        });
        ro.observe(track);
      } catch (e) { /* older browser: static draw is fine */ }
    }

    /* transport: play only what is selected, and stop at the out point */
    let raf = 0;
    /* True while a handle or the window is being dragged. Playback is then
       steered by the drag (see audition) instead of being stopped by it -
       moving the start past the playhead used to read as "out of range" and
       pause, so every adjustment meant pressing play again. */
    let adjusting = false;
    const stopAt = () => {
      if (!media || media.paused) return false;
      /* the out point is enforced here rather than on timeupdate, which
       * only fires ~4x a second and overshoots audibly */
      if (media.currentTime >= slot.end - 0.005 || media.currentTime < slot.start - 0.05) {
        /* Audio loops the selection until paused: finding the exact spot is
           listen, nudge, listen, and the loop is what makes that one motion.
           A video thumbnail keeps its old stop-and-rewind. */
        if (!isVideo || adjusting) {
          media.currentTime = slot.start;
          return false;
        }
        media.pause();
        media.currentTime = slot.start;
        return true;
      }
      return false;
    };
    /* While playing, put the playhead where the drag is so you hear the spot
       you are adjusting. Throttled: re-seeking every pointermove plays the
       same few milliseconds over and over; four seeks a second plays short
       snippets as you move and keeps playing wherever you stop. The end
       handle auditions the last second up to the out point. */
    let lastSeek = 0;
    const audition = (t, force) => {
      if (!media || media.paused) return;
      const now = performance.now();
      if (!force && now - lastSeek < 240) return;
      lastSeek = now;
      try { media.currentTime = Math.min(Math.max(slot.start, t), Math.max(slot.start, slot.end - 0.02)); }
      catch (_) { /* not seekable yet */ }
    };
    const paintHead = () => {
      if (!media || media.paused || !dur) { head.style.display = "none"; return; }
      if (stopAt()) { head.style.display = "none"; return; }
      head.style.display = "";
      head.style.left = (media.currentTime / dur) * 100 + "%";
      raf = requestAnimationFrame(paintHead);
    };
    if (media) {
      onMedia(media, "timeupdate", stopAt);
      onMedia(media, "play", () => { play.textContent = "\u23F8"; play.classList.add("on"); paintHead(); });
      onMedia(media, "pause", () => {
        play.textContent = "\u25B6"; play.classList.remove("on");
        cancelAnimationFrame(raf); head.style.display = "none";
      });
      play.onclick = (e) => {
        e.stopPropagation();
        if (!media.paused) { media.pause(); return; }
        media.muted = false;
        media.currentTime = slot.start;
        media.play().catch(() => {});
      };
    } else {
      play.disabled = true;
      play.style.opacity = .35;
      play.title = "No audio on this clip";
    }

    const dur = slot.dur || 0;
    const capFrames = usedSeconds != null ? Math.round(usedSeconds * FPS) : null;

    if (!Number.isFinite(slot.start) || slot.start < 0 || slot.start >= dur) slot.start = 0;
    if (!Number.isFinite(slot.end) || slot.end > dur || slot.end <= slot.start) slot.end = dur;

    let painted = false;
    const paint = () => {
      if (!dur) return;
      /* the fields and the lane follow the trim as it moves, not on release */
      if (painted && onLive) onLive();
      painted = true;
      const a = (slot.start / dur) * 100, b = (slot.end / dur) * 100;
      span.style.left = a + "%"; span.style.width = Math.max(0, b - a) + "%";
      hA.style.left = a + "%"; hB.style.left = b + "%";
      tL.textContent = isVideo
        ? `${fmtSecs(slot.start)}  f${Math.round(slot.start * FPS)}`
        : fmtSecs(slot.start);
      const len = slot.end - slot.start;

      if (!isVideo) {
        tR.textContent = fmtSecs(len);
        tR.className = "";
        used.style.display = "none";
        return;
      }
      const f = effFrames(len, capFrames);
      const clipped = capFrames != null && Math.round(len * FPS) + 1 > capFrames;
      tR.textContent = f < 5 ? "too short - needs 5 frames" : `${f} f used  (${fmtSecs(len)} trimmed)`;
      tR.className = (f < 5 || clipped) ? "gcast-warn" : "";
      if (clipped) {
        used.style.display = "";
        used.style.left = ((slot.start + capFrames / FPS) / dur) * 100 + "%";
      } else used.style.display = "none";
    };
    paint();

    /* Park the video on a given time so the thumbnail shows the frame you are
     * pointing at. Hunting for a readable 5-22f window is done by eye, so the
     * picture has to follow the window, not the other way round. Coalesced to
     * one seek per frame - seeking on every pointermove stutters. */
    let seekReq = 0;
    const seekPreview = (t) => {
      if (media && !media.paused) { audition(t); return; }
      if (!media || media.tagName !== "VIDEO") return;
      cancelAnimationFrame(seekReq);
      seekReq = requestAnimationFrame(() => {
        try {
          if (!media.paused) media.pause();
          media.currentTime = Math.min(Math.max(0, t), Math.max(0, dur - 1 / FPS));
        } catch (_) { /* not seekable yet */ }
      });
    };

    const drag = (handle, isStart) => {
      let dragging = false;

      const apply = (clientX) => {
        const r = track.getBoundingClientRect();
        let t = ((clientX - r.left) / r.width) * dur;
        t = Math.min(dur, Math.max(0, t));
        if (isStart) slot.start = Math.min(t, slot.end - 0.25);
        else slot.end = Math.max(t, slot.start + 0.25);
        paint();
        seekPreview(isStart ? slot.start : Math.max(slot.start, slot.end - 1.0));
      };

      /* LiteGraph's canvas consumes pointer/mouse moves, so listen in the
       * CAPTURE phase on document and take pointer capture on the handle. */
      const move = (e) => {
        if (!dragging) return;
        e.preventDefault(); e.stopPropagation();
        apply(e.clientX);
      };
      const up = (e) => {
        if (!dragging) return;
        dragging = false;
        adjusting = false;
        try { handle.releasePointerCapture(e.pointerId); } catch (_) {}
        document.removeEventListener("pointermove", move, true);
        window.removeEventListener("pointerup", up, true);
        document.removeEventListener("mousemove", moveMouse, true);
        document.removeEventListener("mouseup", up, true);
        commit();
      };
      const moveMouse = (e) => { if (dragging) apply(e.clientX); };

      handle.addEventListener("pointerdown", (e) => {
        if (!dur) return;
        e.preventDefault(); e.stopPropagation();
        dragging = true;
        adjusting = true;
        try { handle.setPointerCapture(e.pointerId); } catch (_) {}
        document.addEventListener("pointermove", move, true);
        window.addEventListener("pointerup", up, true);
        document.addEventListener("mousemove", moveMouse, true);
        document.addEventListener("mouseup", up, true);
      });
      handle.addEventListener("pointermove", move);
      handle.addEventListener("keydown", (e) => {
        const step = e.shiftKey ? 1 : 1 / FPS;
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        const d = e.key === "ArrowLeft" ? -step : step;
        if (isStart) slot.start = Math.min(Math.max(0, slot.start + d), slot.end - 0.25);
        else slot.end = Math.max(Math.min(dur, slot.end + d), slot.start + 0.25);
        paint(); commit();
        audition(isStart ? slot.start : Math.max(slot.start, slot.end - 1.0), true);
      });
    };
    /* A continuation window is not free to sit anywhere: it has to END on the
     * previous clip's last frame or the new clip continues from the wrong
     * instant, and the two pieces are then not adjacent in time. Length is the
     * only choice, so the handles and the slide are off in that mode. */
    if (!tailOnly) { drag(hA, true); drag(hB, false); }
    else { hA.style.display = "none"; hB.style.display = "none"; }

    /* Slide the whole window by dragging the track, length preserved.
     *
     * This is bound to the TRACK, not to the span. At the sizes that matter
     * here a 5f window is a few pixels wide and sits entirely underneath the
     * two 11px handles, so the span itself is not a grabbable target. Landing
     * inside the current window keeps the grab offset so the block moves under
     * the finger; landing outside jumps the window to the pointer.
     *
     * The handles stopPropagation on pointerdown, so resizing still wins over
     * sliding. Same capture-phase document listeners as the handles, for the
     * same reason - LiteGraph's canvas eats the move stream otherwise. */
    if (dur && !tailOnly) {
      track.classList.add("slidable");
      let sliding = false, grabOff = 0;

      const timeAt = (clientX) => {
        const r = track.getBoundingClientRect();
        return Math.min(dur, Math.max(0, ((clientX - r.left) / r.width) * dur));
      };
      const place = (clientX) => {
        const len = slot.end - slot.start;
        let s = timeAt(clientX) - grabOff;
        s = Math.min(Math.max(0, s), Math.max(0, dur - len));
        slot.start = s;
        slot.end = Math.min(dur, s + len);
        paint();
        seekPreview(slot.start);
      };

      const sMove = (e) => {
        if (!sliding) return;
        e.preventDefault(); e.stopPropagation();
        place(e.clientX);
      };
      const sMoveMouse = (e) => { if (sliding) place(e.clientX); };
      const sUp = (e) => {
        if (!sliding) return;
        sliding = false;
        adjusting = false;
        track.classList.remove("sliding");
        try { track.releasePointerCapture(e.pointerId); } catch (_) {}
        document.removeEventListener("pointermove", sMove, true);
        document.removeEventListener("pointerup", sUp, true);
        document.removeEventListener("mousemove", sMoveMouse, true);
        document.removeEventListener("mouseup", sUp, true);
        commit();
      };

      track.addEventListener("pointerdown", (e) => {
        e.preventDefault(); e.stopPropagation();
        const t = timeAt(e.clientX);
        grabOff = (t >= slot.start && t <= slot.end) ? t - slot.start : 0;
        sliding = true;
        adjusting = true;
        track.classList.add("sliding");
        try { track.setPointerCapture(e.pointerId); } catch (_) {}
        document.addEventListener("pointermove", sMove, true);
        document.addEventListener("pointerup", sUp, true);
        document.addEventListener("mousemove", sMoveMouse, true);
        document.addEventListener("mouseup", sUp, true);
        place(e.clientX);
      });

      /* Arrow keys nudge the window a frame at a time, Shift a second. */
      track.tabIndex = 0;
      track.addEventListener("keydown", (e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault(); e.stopPropagation();
        const len = slot.end - slot.start;
        const d = (e.key === "ArrowLeft" ? -1 : 1) * (e.shiftKey ? 1 : 1 / FPS);
        const s = Math.min(Math.max(0, slot.start + d), Math.max(0, dur - len));
        slot.start = s; slot.end = Math.min(dur, s + len);
        paint(); seekPreview(slot.start); commit();
      });
    }

    /* Span picks set an exact grid length - the values that survive the 17k+5
     * re-snap, so nothing is silently thrown away.
     *
     * An untouched clip (still the full range) gets the tail, which is what a
     * chunk continuation wants. Once the window has been moved the pick keeps
     * the position and only changes the length, because the expensive part is
     * finding the moment and re-finding it after every size change was the
     * annoyance. "> end" pins to the tail on demand. */
    if (isVideo && dur) {
      const quick = el("div", "gcast-quick");
      const untouched = () => slot.start <= 0.001 && slot.end >= dur - 0.001;
      gridSpans(dur).slice(0, 5).forEach((r) => {
        const b = el("button", null, `${r.g}f`);
        b.title = tailOnly
          ? `carry over the last ${r.g} frames (${fmtSecs(r.sp)})`
          : `${r.g} frames (${fmtSecs(r.sp)}) \u2014 drag the track to slide the window`;
        b.onclick = (e) => {
          e.stopPropagation();
          slot.start = (tailOnly || untouched())
            ? Math.max(0, dur - r.sp)
            : Math.min(slot.start, Math.max(0, dur - r.sp));
          slot.end = Math.min(dur, slot.start + r.sp);
          paint(); seekPreview(slot.start); commit();
        };
        quick.append(b);
      });
      const bEnd = el("button", null, "\u203A end");
      bEnd.title = "Move the window to the clip's end, same length";
      bEnd.onclick = (e) => {
        e.stopPropagation();
        const len = slot.end - slot.start;
        slot.end = dur;
        slot.start = Math.max(0, dur - len);
        paint(); seekPreview(slot.start); commit();
      };
      if (!tailOnly) quick.append(bEnd);   // a tail window is always at the end
      wrap.append(quick);
    }
    return wrap;
  }

  /* ============================================== timeline audio ==
   *
   * A placed audio slot is three numbers on top of the trim it already has:
   * the trim says WHICH PART of the file (start..end), `at` says WHERE IN THE
   * CLIP it lands, `hold` how hard it is pinned there. The fields, the lane
   * and the readouts are all derived from those, so there is one truth and
   * every control edits it.
   *
   * What reaches the clip is the trim cut short by the clip's end. The lane
   * and the readout show that effective length, not the trimmed one, so what
   * you see is what is held.
   */
  const LANE_TONES = 3;
  const placeOf = (slot, clipSecs) => {
    const dur = +slot.dur || 0;
    const start = Math.max(0, +slot.start || 0);
    const rawEnd = Number.isFinite(+slot.end) && +slot.end > start ? +slot.end : dur;
    const end = dur ? Math.min(rawEnd, dur) : rawEnd;
    const at = Math.max(0, +slot.at || 0);
    const len = Math.max(0, end - start);
    const room = Math.max(0, clipSecs - at);
    return { dur, start, end, at, len, eff: Math.min(len, room), cut: len > room + 1e-3,
             hold: Number.isFinite(+slot.hold) ? Math.min(1, Math.max(0, +slot.hold)) : 1 };
  };
  const snapF = (t) => Math.round(t * FPS) / FPS;

  function placeFields(slot, clipSecs) {
    const box = el("div", "gcast-place");
    const p0 = placeOf(slot, clipSecs);
    const stop = (e) => e.stopPropagation();
    const live = [];                       /* [input, key of placeOf()] for sync() */
    const field = (lab, val, min, max, step, title, onSet, key) => {
      const w = el("label", "gcast-pf");
      w.append(el("span", null, lab));
      const n = el("input");
      n.type = "number"; n.min = min; n.max = max; n.step = step;
      n.value = (+val).toFixed(2);
      if (key) live.push([n, key]);
      n.title = title;
      n.onpointerdown = stop;
      n.onclick = stop;
      n.onkeydown = (e) => { e.stopPropagation(); if (e.key === "Enter") n.blur(); };
      n.onchange = () => {
        const v = Math.min(+max, Math.max(+min, Number.isFinite(+n.value) ? +n.value : +val));
        onSet(v); render(); commit();
      };
      w.append(n);
      w.onpointerdown = stop;
      return w;
    };
    const maxIn = Math.max(0.05, p0.dur);
    box.append(
      field("at", p0.at, 0, Math.max(0, clipSecs - 1 / FPS), 0.01,
        "Where in this clip the sound starts, in seconds",
        (v) => { slot.at = snapF(v); }, "at"),
      field("from", p0.start, 0, Math.max(0, maxIn - 0.05), 0.01,
        "Where in the FILE to start. The length is kept — the window slides",
        (v) => { const len = p0.len; slot.start = v; slot.end = Math.min(maxIn, v + len); }, "start"),
      field("to", p0.end, 0.05, maxIn, 0.01,
        "Where in the file to stop",
        (v) => { slot.end = Math.max(p0.start + 0.05, v); }, "end"),
      field("len", p0.len, 0.05, maxIn, 0.01,
        "How long the piece is. Moves ‘to’",
        (v) => { slot.end = Math.min(maxIn, p0.start + v); }, "len"),
      field("hold", p0.hold, 0, 1, 0.05,
        "How hard it is held. 1 keeps it exactly, and Glide Join splices the "
        + "original back in. Lower lets H3 rework it a little to sit with the picture.",
        (v) => { slot.hold = Math.round(v * 100) / 100; }),
    );
    const read = el("div", "gcast-pread");
    const paintRead = (q) => {
      const past = q.at >= clipSecs - 1e-6;
      read.classList.toggle("warn", q.cut || past);
      read.textContent = past
        ? `past the end of this ${fmtSecs(clipSecs)} clip`
        : `in the clip ${fmtSecs(q.at)} → ${fmtSecs(q.at + q.eff)}`
          + (q.cut ? " · cut at the clip's end" : "");
    };
    paintRead(p0);
    box.append(read);
    /* Called while the waveform trim is being dragged: the numbers follow
       without rebuilding the card (which would end the drag). A field you
       are typing in is left alone. */
    box.sync = () => {
      const q = placeOf(slot, clipSecs);
      live.forEach(([n, k]) => {
        if (document.activeElement !== n) n.value = (+q[k]).toFixed(2);
      });
      paintRead(q);
    };
    return box;
  }

  /* The lane: the clip's own time, 0 to its length, with every placed slot as
     a block where it lands. Drag a block to move it in the clip, its right
     edge to change its length, its left edge to trim its head (the sound
     under the block stays put; the block just starts later). Everything
     snaps to frames. The song, when there is one, runs underneath as a bar. */
  let laneDrag = false;

  /* ---- lane transport --------------------------------------------------
   * Plays what THIS clip will hold: its window of the project song, with the
   * placed timeline audio written over it where they overlap - the song ducks
   * to (1 - hold) under each block, the same blend Glide Join splices. Gaps
   * with no song are silent here; that is where H3 makes its own sound.
   *
   * The ruler doubles as the scrub bar. Click or drag it to move the head;
   * play starts from the head, and when the clip ends the head goes back to
   * where you pressed play, so a section can be auditioned over and over.
   */
  const laneBufs = new Map();               /* file -> Promise<AudioBuffer|null> */
  let laneCtx = null;
  const lanePlay = { on: false, busy: false, head: 0, from: 0, t0: 0, end: 0, nodes: [],
                     raf: 0, gen: 0, sig: "", clip: null, btn: null, headEl: null };

  function laneAudioCtx() {
    if (!laneCtx) {
      const C = window.AudioContext || window.webkitAudioContext;
      if (!C) return null;
      laneCtx = new C();
    }
    return laneCtx;
  }
  function laneBuf(file) {
    if (laneBufs.has(file)) return laneBufs.get(file);
    /* a decoded song is big (about 90 MB for four minutes): keep the last few */
    if (laneBufs.size >= 6) laneBufs.delete(laneBufs.keys().next().value);
    const job = (async () => {
      try {
        const ctx = laneAudioCtx();
        if (!ctx) return null;
        const raw = await (await fetch(viewURL(file))).arrayBuffer();
        return await ctx.decodeAudioData(raw);
      } catch (e) {
        console.warn("[H3 Studio] lane playback: could not decode", file, e);
        return null;
      }
    })();
    laneBufs.set(file, job);
    return job;
  }

  function laneMix() {
    const clipSecs = alignFrames(st.length) / FPS;
    const placed = audioPlaced(st)
      ? st.slots.audios.filter((sl) => sl.file && sl.dur)
          .map((sl) => ({ file: sl.file, q: placeOf(sl, clipSecs) }))
          .filter((x) => x.q.at < clipSecs && x.q.eff > 0)
      : [];
    return { clipSecs, song: songMeta(), placed };
  }
  const laneSig = (m) => JSON.stringify([m.clipSecs, m.song && [m.song.file, m.song.start],
    m.placed.map((x) => [x.file, x.q.at, x.q.start, x.q.eff, x.q.hold])]);
  const laneClipKey = () => { const c = clipMeta(); return c ? `${c.project}#${c.index}` : "-"; };

  const laneNow = () => {
    if (!lanePlay.on || lanePlay.busy || !laneCtx) return lanePlay.head;
    return Math.min(lanePlay.end, lanePlay.from + Math.max(0, laneCtx.currentTime - lanePlay.t0));
  };

  const PLAY_ICON = '<svg viewBox="0 0 12 12" width="11" height="11" aria-hidden="true">'
    + '<path fill="currentColor" d="M3 1.6v8.8L10.4 6z"/></svg>';
  const PAUSE_ICON = '<svg viewBox="0 0 12 12" width="11" height="11" aria-hidden="true">'
    + '<path fill="currentColor" d="M2.5 1.6h2.6v8.8H2.5zM6.9 1.6h2.6v8.8H6.9z"/></svg>';

  function paintTransport() {
    const b = lanePlay.btn;
    if (b) {
      b.innerHTML = lanePlay.on ? PAUSE_ICON : PLAY_ICON;
      b.classList.toggle("busy", lanePlay.busy);
      b.title = (lanePlay.on ? "Pause" : "Play this clip's audio")
        + ` — head at ${fmtSecs(laneNow())}. Drag the ruler to move it.`;
    }
    placeLaneHead();
  }
  function placeLaneHead() {
    const h = lanePlay.headEl;
    if (!h) return;
    const end = alignFrames(st.length) / FPS;
    h.style.left = (Math.min(1, Math.max(0, laneNow() / end)) * 100) + "%";
    h.classList.toggle("idle", !lanePlay.on);
  }

  function laneStop(keepHead) {
    if (lanePlay.on && !lanePlay.busy && keepHead) lanePlay.head = laneNow();
    lanePlay.gen++;
    lanePlay.nodes.forEach((n) => {
      try { if (n.stop) n.stop(); } catch (_) {}
      try { n.disconnect(); } catch (_) {}
    });
    lanePlay.nodes = [];
    if (lanePlay.raf) cancelAnimationFrame(lanePlay.raf);
    lanePlay.raf = 0;
    lanePlay.on = false; lanePlay.busy = false;
    paintTransport();
  }

  async function laneStart(from) {
    laneStop(false);
    const m = laneMix();
    if (!m.song && !m.placed.length) return;
    const ctx = laneAudioCtx();
    if (!ctx) return;
    if (ctx.state === "suspended") { try { await ctx.resume(); } catch (_) {} }
    if (!(from >= 0) || from >= m.clipSecs - 0.02) from = 0;
    const gen = ++lanePlay.gen;
    lanePlay.on = true; lanePlay.busy = true; lanePlay.head = from;
    paintTransport();

    const bufs = new Map();
    const files = [...new Set([m.song && m.song.file, ...m.placed.map((x) => x.file)].filter(Boolean))];
    await Promise.all(files.map(async (f) => bufs.set(f, await laneBuf(f))));
    if (gen !== lanePlay.gen) return;              /* stopped or restarted meanwhile */

    const t0 = ctx.currentTime + 0.06;
    const nodes = [];
    const master = ctx.createGain();
    master.connect(ctx.destination);
    nodes.push(master);
    const play = (buf, when, offset, dur, out) => {
      if (!buf || dur <= 0.005 || offset >= buf.duration) return;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(out);
      src.start(when, Math.max(0, offset), Math.min(dur, buf.duration - offset));
      nodes.push(src);
    };

    if (m.song) {
      const g = ctx.createGain();
      g.connect(master);
      nodes.push(g);
      g.gain.setValueAtTime(1, t0);
      /* the placed audio is written over the song: duck it under each block */
      m.placed.map((x) => [x.q.at - from, x.q.at - from + x.q.eff, 1 - x.q.hold])
        .filter(([, b]) => b > 0)
        .sort((u, v) => u[0] - v[0])
        .forEach(([a, b, lvl]) => {
          const ta = t0 + Math.max(0, a), tb = t0 + b;
          if (a > 0.012) {
            g.gain.setValueAtTime(1, ta - 0.012);
            g.gain.linearRampToValueAtTime(lvl, ta);
          } else {
            g.gain.setValueAtTime(lvl, ta);
          }
          g.gain.setValueAtTime(lvl, tb);
          g.gain.linearRampToValueAtTime(1, tb + 0.012);
        });
      play(bufs.get(m.song.file), t0, m.song.start + from, m.clipSecs - from, g);
    }
    m.placed.forEach((x) => {
      const a = x.q.at - from;
      const skip = Math.max(0, -a);
      play(bufs.get(x.file), t0 + Math.max(0, a), x.q.start + skip, x.q.eff - skip, master);
    });

    Object.assign(lanePlay, { busy: false, nodes, t0, from, end: m.clipSecs, sig: laneSig(m) });
    const tick = () => {
      if (gen !== lanePlay.gen) return;
      if (laneNow() >= lanePlay.end - 1e-3) {
        const back = lanePlay.from;
        laneStop(false);
        lanePlay.head = back;                      /* back to where play was pressed */
        paintTransport();
        return;
      }
      placeLaneHead();
      lanePlay.raf = requestAnimationFrame(tick);
    };
    paintTransport();
    lanePlay.raf = requestAnimationFrame(tick);
  }

  function wireLaneScrub(ruler) {
    ruler.classList.add("scrub");
    ruler.title = "Click or drag to move the play head";
    ruler.addEventListener("pointerdown", (e) => {
      e.preventDefault(); e.stopPropagation();
      const was = lanePlay.on;
      if (was) laneStop(true);
      const end = alignFrames(st.length) / FPS;
      const set = (x) => {
        const r = ruler.getBoundingClientRect();
        const t = ((x - r.left) / Math.max(1, r.width)) * end;
        lanePlay.head = Math.round(Math.min(end, Math.max(0, t)) * FPS) / FPS;
        paintTransport();
      };
      set(e.clientX);
      try { ruler.setPointerCapture(e.pointerId); } catch (_) {}
      const move = (ev) => { ev.preventDefault(); ev.stopPropagation(); set(ev.clientX); };
      const up = () => {
        ruler.removeEventListener("pointermove", move);
        ruler.removeEventListener("pointerup", up);
        ruler.removeEventListener("pointercancel", up);
        if (was) laneStart(lanePlay.head);
      };
      ruler.addEventListener("pointermove", move);
      ruler.addEventListener("pointerup", up);
      ruler.addEventListener("pointercancel", up);
    });
  }

  function paintLane() {
    if (laneDrag) return;                 /* never rebuild under a drag */
    const placed = audioPlaced(st);
    const sm = songMeta();
    const clipSecs = alignFrames(st.length) / FPS;
    audLane.replaceChildren();
    const show = placed || !!sm;
    audLane.style.display = show ? "" : "none";
    lanePlay.btn = null; lanePlay.headEl = null;
    /* another clip on screen: its audio is not what was playing */
    const key = laneClipKey();
    if (lanePlay.clip !== key) { laneStop(false); lanePlay.head = 0; lanePlay.clip = key; }
    if (!show) { laneStop(false); return; }

    const ruler = el("div", "ruler");
    const step = clipSecs > 12 ? 2 : 1;
    for (let t = 0; t <= clipSecs + 1e-6; t += step) {
      const tk = el("div", "tk");
      tk.style.left = (t / clipSecs) * 100 + "%";
      if (t > 0 && t < clipSecs - 0.4) tk.append(el("span", null, `${t}s`));
      ruler.append(tk);
    }
    const bed = el("div", "bed");
    const body = el("div", "lbody");
    const headEl = el("div", "lhead");
    body.append(ruler, bed, headEl);
    const bPlay = el("button", "gcast-lplay");
    bPlay.onpointerdown = (e) => e.stopPropagation();
    bPlay.onclick = (e) => {
      e.stopPropagation();
      if (lanePlay.on) laneStop(true); else laneStart(lanePlay.head);
    };
    audLane.append(bPlay, body);
    wireLaneScrub(ruler);
    lanePlay.btn = bPlay; lanePlay.headEl = headEl;
    lanePlay.head = Math.min(lanePlay.head, clipSecs);
    /* edited while playing (a block moved, the length changed): carry on from
       the same moment with the new mix */
    if (lanePlay.on && !lanePlay.busy && laneSig(laneMix()) !== lanePlay.sig) {
      laneStart(laneNow());
    }
    paintTransport();

    if (sm) {
      const sb = el("div", "song");
      sb.textContent = `♪ audio ${songClock(sm.start)} → ${songClock(sm.start + clipSecs)}`
        + (sm.strength < 1 ? ` · hold ${sm.strength.toFixed(2)}` : "");
      sb.title = "The project audio, held over the whole clip. Timeline audio is "
        + "written over it where they overlap.";
      bed.append(sb);
      bed.classList.add("withsong");
    }
    if (!placed) return;

    /* Label the stretches H3 fills, each one where it is, so the label is never
       under a block. Only gaps wide enough to read. With a song underneath
       there are no gaps: the song holds them. */
    if (!sm) {
      const spans = st.slots.audios
        .filter((sl) => sl.file && sl.dur)
        .map((sl) => placeOf(sl, clipSecs))
        .filter((q) => q.at < clipSecs && q.eff > 0)
        .map((q) => [q.at, q.at + q.eff])
        .sort((a, b) => a[0] - b[0]);
      let t = 0;
      const gaps = [];
      for (const [a, b] of spans) { if (a > t) gaps.push([t, a]); t = Math.max(t, b); }
      if (t < clipSecs) gaps.push([t, clipSecs]);
      gaps.forEach(([a, b]) => {
        if ((b - a) / clipSecs < 0.07) return;
        const g = el("div", "gap", (b - a) / clipSecs > 0.2 ? "H3 generates" : "H3");
        g.style.left = (a / clipSecs) * 100 + "%";
        g.style.width = ((b - a) / clipSecs) * 100 + "%";
        bed.append(g);
      });
    }

    st.slots.audios.forEach((slot, i) => {
      if (!slot.file || !slot.dur) return;
      if (placeOf(slot, clipSecs).at >= clipSecs - 1e-6) return;
      const b = el("div", `blk l${(i % LANE_TONES) + 1}`);
      const ea = el("div", "edge a"), eb = el("div", "edge b");
      const lbl = el("span", "lbl"), tip = el("span", "tip");
      b.append(ea, lbl, tip, eb);
      const pos = () => {
        const q = placeOf(slot, clipSecs);
        b.style.left = (q.at / clipSecs) * 100 + "%";
        b.style.width = Math.max(0.6, (q.eff / clipSecs) * 100) + "%";
        b.classList.toggle("cut", q.cut);
        b.classList.toggle("soft", q.hold < 1);
        lbl.textContent = `${i + 1}  ${String(slot.file).split("/").pop()}`;
        tip.textContent = `${fmtSecs(q.at)} → ${fmtSecs(q.at + q.eff)}`;
      };
      b.tabIndex = 0;
      b.title = `audio ${i + 1} — drag to move it in the clip, drag an edge to `
        + "trim. Arrows nudge a frame, Shift a second.";
      pos();
      bed.append(b);

      const timeAt = (clientX) => {
        const r = bed.getBoundingClientRect();
        return ((clientX - r.left) / Math.max(1, r.width)) * clipSecs;
      };
      const begin = (e, what) => {
        e.preventDefault(); e.stopPropagation();
        const q = placeOf(slot, clipSecs);
        const t0 = timeAt(e.clientX);
        /* the visible end: an old over-long trim would otherwise have to be
           dragged back across all its hidden length before the block moved */
        const s0 = { at: q.at, start: q.start, end: Math.min(q.end, q.start + q.eff), dur: q.dur };
        laneDrag = true;
        b.classList.add("drag");
        try { e.target.setPointerCapture(e.pointerId); } catch (_) {}
        const move = (ev) => {
          ev.preventDefault(); ev.stopPropagation();
          const d = timeAt(ev.clientX) - t0;
          if (what === "move") {
            slot.at = snapF(Math.min(Math.max(0, s0.at + d), Math.max(0, clipSecs - 1 / FPS)));
          } else if (what === "end") {
            slot.end = Math.min(s0.dur, Math.max(s0.start + 1 / FPS, snapF(s0.end + d)));
          } else {
            /* trim the head: the sound under the block stays where it is */
            let dd = snapF(d);
            dd = Math.max(-Math.min(s0.at, s0.start), Math.min(dd, s0.end - s0.start - 1 / FPS));
            slot.at = s0.at + dd;
            slot.start = s0.start + dd;
          }
          pos();
        };
        const up = () => {
          document.removeEventListener("pointermove", move, true);
          document.removeEventListener("pointerup", up, true);
          laneDrag = false;
          b.classList.remove("drag");
          render(); commit();
        };
        document.addEventListener("pointermove", move, true);
        document.addEventListener("pointerup", up, true);
      };
      b.addEventListener("pointerdown", (e) => begin(e, "move"));
      ea.addEventListener("pointerdown", (e) => begin(e, "head"));
      eb.addEventListener("pointerdown", (e) => begin(e, "end"));
      b.addEventListener("keydown", (e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault(); e.stopPropagation();
        const d = (e.key === "ArrowLeft" ? -1 : 1) * (e.shiftKey ? 1 : 1 / FPS);
        slot.at = snapF(Math.min(Math.max(0, (+slot.at || 0) + d), Math.max(0, clipSecs - 1 / FPS)));
        render(); commit();
        /* the lane was rebuilt: put focus back on this slot's block */
        const again = audLane.querySelector(`.blk.l${(i % LANE_TONES) + 1}`);
        if (again) again.focus();
      });
    });
  }

  function mediaSlot(slot, kind, caption, token, usedSeconds, opts) {
    opts = opts || {};
    const card = el("div", "gcast-media" + (slot.file ? " filled" : "")
                    + (opts.cont ? " cont" : "") + (kind === "video" ? " vid" : ""));
    const cap = el("div", "gcast-cap");
    if (opts.cont) {
      /* An arrow entering a box: this is where the clip comes IN from, not a
         reference standing beside it. */
      const ico = el("span", "gcast-ico");
      ico.innerHTML = '<svg viewBox="0 0 24 24" width="11" height="11" '
        + 'fill="currentColor" aria-hidden="true">'
        + '<path d="M13 3h7a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1h-7v-2h6V5h-6V3z"/>'
        + '<path d="M11 7l5 5-5 5v-3H3v-4h8V7z"/></svg>';
      cap.append(ico);
    }
    if (opts.placed) {
      /* the colour of this slot's block on the lane, so card and block pair up */
      cap.append(el("span", `gcast-ldot l${((opts.n || 0) % 3) + 1}`));
    }
    cap.append(el("span", "n", caption));
    if (slot.file && token) cap.append(el("span", null, token));
    if (opts.cont) {
      /* The step this removes: render, hunt the file down in the output folder,
         drag it onto the slot. The server does the copy on disk instead. */
      const bLast = el("button", "gcast-last", "last render");
      bLast.title = "Take the newest video from the output folder";
      bLast.addEventListener("pointerenter", () => primeLastRenderTip(bLast));
      bLast.onclick = (e) => { e.stopPropagation(); adoptLastRender(slot, card, bLast); };
      if (slot.chroma === CHROMA_WARN) bLast.classList.add("warn");
      cap.append(el("div", "spacer"), bLast);
    } else if (kind === "video") {
      /* Same button, reference behaviour. No chroma warn class: that finding
         belongs to the guide path, and this slot carries no timing. */
      const bLast = el("button", "gcast-last", "last render");
      bLast.title = CARRY_TIP;
      bLast.addEventListener("pointerenter", () => primeLastRenderTip(bLast, true));
      bLast.onclick = (e) => { e.stopPropagation(); carryLastRender(slot, card, bLast, e.altKey); };
      cap.append(el("div", "spacer"), bLast);
    }
    if (slot.file) {
      const x = el("button", "gcast-x", "×");
      x.title = "Clear slot";
      x.onclick = (e) => { e.stopPropagation(); clearSlot(slot); render(); commit(); };
      cap.append(x);
    }

    let body, media = null;
    if (kind === "video") {
      body = el("div", "gcast-thumb");
      if (slot.file) {
        const v = mediaFor(slot, "video", slot.file);
        media = v;
        v.playsInline = true;
        if (v.paused) v.muted = true;   // a reused element mid-playback keeps its sound
        v.loop = false;   // looping wraps to frame 0 and sails past the out point
        // silent hover preview, but only while the transport is not in use
        v.onmouseenter = () => { if (v.muted) v.play().catch(() => {}); };
        v.onmouseleave = () => { if (v.muted) { v.pause(); v.currentTime = slot.start || 0; } };
        /* Park the thumbnail on the window's first frame. It used to show
           frame 0, and a chained render is the whole film so far - so every
           CONTINUE FROM looked like it held clip 1, when the window (the
           green span) was really at the end. Show the frame that is used. */
        const park = () => {
          if (!v.paused) return;
          const t = Math.max(0, +slot.start || 0);
          if (t > 0 && Math.abs(v.currentTime - t) > 0.02) {
            try { v.currentTime = t; } catch (_) { /* not seekable yet */ }
          }
        };
        if (v.readyState >= 1) park();
        else v.addEventListener("loadedmetadata", park, { once: true });
        body.append(v);
      } else body.append(el("div", "gcast-empty", "+"));
    } else {
      if (slot.file) {
        media = mediaFor(slot, "audio", slot.file);
        media.style.display = "none";
        card.append(media);
        body = null;      // the waveform carries the filename instead
      } else {
        body = el("div", "gcast-wav", "+  audio");
      }
    }

    card.append(cap);
    if (body) card.append(body);
    if (slot.file && slot.dur) {
      /* Video carries its filename on the waveform too. The card shows a
         thumbnail, which says what the clip looks like but not which file
         it is \u2014 and with a project full of MiniMax_H3_00xxx renders that is
         the part you need. */
      const label = slot.file.split("/").pop();
      const fields = (opts.placed && kind === "audio") ? placeFields(slot, opts.clipSecs) : null;
      const onLive = fields ? () => { fields.sync(); paintLane(); } : null;
      card.append(trim(slot, usedSeconds, kind === "video", media, label,
                       !!opts.tailOnly, onLive));
      if (fields) card.append(fields);
    }
    if (slot.file && kind === "video") {
      const lab = el("label", "gcast-chk");
      const cb = el("input"); cb.type = "checkbox"; cb.checked = !!slot.audio;
      cb.onchange = () => { slot.audio = cb.checked; render(); commit(); };
      lab.append(cb, el("span", null, "send its sound too"));
      card.append(lab);
    }

    /* LATENT HOLD. Node-level (see commit): continue from the previous
     * clip's saved latent instead of re-encoding its decoded tail. Needs the
     * first sampler's LATENT wired into Glide Video, which saves it next to
     * the video; without that file the node falls back to the guide. */
    if (opts.cont) {
      const lab3 = el("label", "gcast-chk");
      const cb3 = el("input"); cb3.type = "checkbox";
      cb3.checked = latentHoldOn();
      cb3.onchange = () => { node.properties.gcast_cont_latent = cb3.checked; render(); commit(); };
      lab3.append(cb3, el("span", null, "latent hold (exact seam)"));
      lab3.onpointerdown = (e) => e.stopPropagation();
      lab3.title = "Continue from the previous clip's own latent, held in the head "
                 + "of this one, instead of re-encoding its decoded frames. Wire the "
                 + "first sampler's LATENT into Glide Video so it saves a .h3latent "
                 + "beside the clip. Falls back to the normal guide when there is "
                 + "none. Applies to every linked clip.";
      card.append(lab3);

      const lab4 = el("label", "gcast-chk");
      const cb4 = el("input"); cb4.type = "checkbox";
      cb4.checked = cleanStartOn();
      cb4.disabled = !latentHoldOn();
      lab4.style.opacity = cb4.disabled ? "0.45" : "";
      const selHold = makeSelect(node, "Soft hold: how much H3 may redraw the held frames. "
        + "Higher keeps the face cleaner, but the background is redrawn too and can "
        + "show at the join. Go lower for a moving scene.");
      selHold.setOptions([0, 0.2, 0.4, 0.5, 0.6, 0.7, 0.8].map((v) => ({
        label: Math.round(v * 100) + "%", value: v,
        note: { 0: "locked", 0.4: "moving scene", 0.6: "default" }[v] || "" })));
      selHold.value = cleanHold();
      selHold.disabled = cb4.disabled || !cb4.checked;
      selHold.onchange = (v) => { node.properties.gcast_clean_hold = v; commit(); };
      cb4.onchange = () => {
        node.properties.gcast_clean_start = cb4.checked;
        selHold.disabled = !cb4.checked;
        commit();
      };
      lab4.append(cb4, el("span", null, "clean start (less drift)"), selHold.el);
      lab4.onpointerdown = (e) => e.stopPropagation();
      lab4.title = "Give the held frames the look of the chain's first clip again "
                 + "before H3 continues from them, so brightness, colour and sharpness "
                 + "do not climb link after link. Works from the third clip on. Needs "
                 + "latent hold, the clips' full latents, and match_levels on in "
                 + "Glide Join. When the first clip is another scene, the next clip "
                 + "of the chain that matches is used; skipped when none does.";
      card.append(lab4);
    }

    wireDrop(body || card, slot, kind, kind === "video" ? ACCEPT_VIDEO : ACCEPT_AUDIO, token);
    return card;
  }

  /* ----------------------------------------------------------- render */

  let songStamp = null;   /* see syncSongBits */
  function render() {
    try { songStamp = JSON.stringify([songMeta(), alignFrames(st.length)]); } catch (e) {}
    try { renderInner(); }
    catch (e) { console.error("[H3 Studio] render failed:", e); }
    /* the strip reads the live state for the current clip, so a length change
     * has to reach it here - render() is what every control calls */
    try { paintTimeline(); }
    catch (e) { console.error("[H3 Studio] timeline paint failed:", e); }
  }

  function paintUpBanner() {
    const on = upscaleOn();
    const der = deropeOn();
    cbUp.checked = on;
    cbDer.checked = der;
    upLabel.classList.toggle("on", on);
    /* not mid-run: switching modes under a running Render would mix them */
    try { cbUp.disabled = cbDer.disabled = !!run; } catch (e) { cbUp.disabled = cbDer.disabled = false; }
    modeBar.classList.toggle("upmode", on || der);
    modeBar.classList.toggle("dermode", der);
    {
      const b = upBanner.querySelector(".b");
      if (b) b.innerHTML = der ? "<b>DE-ROPE MODE</b><i>re-times saved .h3full latents</i>"
                               : "<b>UPSCALE MODE</b><i>refines saved .h3full latents</i>";
    }
    {
      const p = node.properties && node.properties.gcast_project;
      const sh = p && Array.isArray(p.shots) && p.idx >= 0 ? p.shots[p.idx] : null;
      derNote.textContent = !der ? "re-time the saved latent"
        : sh && sh.lastOut ? sh.lastOut.name : "no draft recorded";
      derNote.title = derNote.textContent;
    }
    modeBar.title = on ? "Upscale pass is ON: Render rebuilds each clip from its saved .h3full "
      + "latent instead of generating. Untick \"Upscale to\" in the Canvas card for drafts."
      : der ? "De-rope pass is ON: Render hands each clip's saved .h3full latent to the de-rope "
      + "nodes instead of generating. Untick \"De-rope\" in the Length card for drafts." : "";
  }

  function renderInner() {
    root.dataset.mode = st.mode;
    paintUpBanner();
    btnFL.setAttribute("aria-pressed", String(st.mode === "fl2va"));
    btnRef.setAttribute("aria-pressed", String(st.mode === "ref2va"));
    need.innerHTML = st.mode === "fl2va"
      ? 'load <b>minimax_h3_fl2va_*</b>'
      : 'load <b>minimax_h3_ref2va_*</b>';

    const fam = findRatio(st.width, st.height);
    selRatio.value = fam ? fam.label : "custom";
    if (fam) {
      selSize.setOptions(fam.sizes.map((z, i) => ({
        label: `${z.w} x ${z.h}`,
        value: `${z.w}x${z.h}`,
        note: i === 0 ? "native" : (z.w * z.h <= 384 * 640 ? "draft" : ""),
      })));
      selSize.value = `${st.width}x${st.height}`;
      selSize.disabled = false;
    } else {
      selSize.setOptions([{ label: "custom size", value: "custom" }]);
      selSize.value = "custom";
      selSize.disabled = true;
    }
    inW.value = st.width; inH.value = st.height;
    const mp = (st.width * st.height / 1e6).toFixed(2);
    canvasNote.innerHTML = `<b>${mp} MP</b> · ${(st.width / st.height).toFixed(3)}:1`
      + (st.width * st.height > 768 * 1344 ? ` · <span class="gcast-warn">past H3's area cap</span>` : "");
    {
      const pre = upPresets();
      const on = st.up_width > 0 && st.up_height > 0;
      const [uw, uh] = on ? upFit(st.up_width, st.up_height) : [0, 0];
      selUp.setOptions([{ label: "Off", value: "off", note: "draft \u00d7 refine" }]
        .concat(pre, [{ label: "Custom", value: "custom" }]));
      const hit = on && pre.find((o) => o.w === uw && o.h === uh);
      const custom = on && (!hit || upCustom);
      selUp.value = !on ? "off" : custom ? "custom" : hit.value;
      selUp.el.classList.toggle("on", on);
      /* the W x H fields only while the upscale pass is ticked */
      const fields = custom && upscaleOn();
      [inUW, upX, inUH].forEach((e) => { e.style.display = fields ? "" : "none"; });
      canvasNote.style.display = fields ? "none" : "";
      if (document.activeElement !== inUW) inUW.value = on ? uw : "";
      if (document.activeElement !== inUH) inUH.value = on ? uh : "";
      if (on) {
        const ump = (uw * uh / 1e6).toFixed(2);
        const f = Math.round(Math.sqrt((uw * uh) / (st.width * st.height)) * 100) / 100;
        selUp.el.title = `Upscale pass: ${st.width}\u00d7${st.height} \u2192 ${uw}\u00d7${uh}`
          + ` (${ump} MP, \u00d7${f}). Same for every clip in the project. Drafts still go out at the canvas.`
          + " The refine multiplier is separate: set it to roughly the same factor.";
      } else {
        selUp.el.title = "Off: an upscale pass outputs the draft latent \u00d7 the refine "
          + `multiplier (${Number(st.ref_refine_scale) || 1}\u00d7).`;
      }
    }

    const frames = alignFrames(st.length);
    selLen.value = LENGTH_PRESETS.includes(frames) ? String(frames) : "custom";
    inLen.value = frames;
    lenNote.innerHTML = `<b>${frames} frames</b> · ${fmtSecs(frames / FPS)} at 24 fps`;
    {
      /* The window of the song this clip will lock, so it can be checked
         before a render rather than heard after one. */
      const sm = songMeta();
      if (sm) {
        const sg = songOf();
        const end = sm.start + frames / FPS;
        const past = sg && sg.dur > 0 && sm.start >= sg.dur;
        const tail = sg && sg.dur > 0 && !past && end > sg.dur + 0.05;
        lenNote.innerHTML += `<div class="gcast-songwin${past || tail ? " warn" : ""}">`
          + `♪ ${songClock(sm.start)} → ${songClock(end)} locked`
          + (sm.strength < 1 ? ` at ${sm.strength.toFixed(2)}` : "")
          + (past ? " · past the end of the audio" : "")
          + (tail ? " · audio ends inside this clip" : "")
          + `</div>`;
      }
    }

    bMatch.setAttribute("aria-pressed", String(st.ref_image_size === "match"));
    bMax.setAttribute("aria-pressed", String(st.ref_image_size === "max"));
    tog.classList.toggle("warn", st.ref_image_size === "max");
    /* the refine multiplier only exists in upscale mode: a draft has no second pass */
    const refUp = upscaleOn();
    const refMul = refUp ? Number(st.ref_refine_scale) || 1 : 1;
    const refPreset = REFINE_PRESETS.includes(refMul);
    const refShowCustom = refineCustom || !refPreset;
    selRefine.value = refShowCustom ? "custom" : String(refMul);
    selRefine.el.style.display = refUp ? "" : "none";
    inRefine.style.display = refUp && refShowCustom ? "" : "none";
    if (document.activeElement !== inRefine) inRefine.value = refMul;
    inRefine.classList.toggle("on", refMul > 1);
    selRefine.el.classList.toggle("on", refMul > 1);
    refNote.textContent = st.ref_image_size === "match"
      ? "scaled to the canvas — faster"
      : "2048px short edge — stronger identity, slower";
    if (refMul > 1) refNote.append(" · ", el("span", "gcast-refnote-mul", `refine ${refMul}\u00d7`));
    refNote.append(refRes);
    paintRefRes();

    const isFL = st.mode === "fl2va";
    /* fl2va already gives the prompt the leftover room, so Expand has nothing
     * to add there -- hide it and ignore any stored expanded state. */
    const expanded = !isFL && !!node.properties?.gcast_prompt_big;
    bExpand.style.display = isFL ? "none" : "";
    /* Spare height always goes to the prompt rather than sitting empty at the
     * bottom -- so a taller node just means more room to write. */
    const fill = !expanded;
    pWrap.classList.toggle("gcast-promptfill", fill);
    /* Clear any inline height left behind by the old resize grip - a workflow
     * saved while the textarea had been dragged would otherwise stay pinned
     * tall forever, since an inline height beats the flex fill. */
    if (ta.style.height) ta.style.height = "";
    ta.style.minHeight = expanded ? "0px" : (isFL ? PROMPT_H_FL : PROMPT_H_REF) + "px";
    bExpand.textContent = expanded ? "⤢ Collapse" : "⤡ Expand";
    pWrap.classList.toggle("gcast-promptlayer", expanded);
    root.style.minHeight = "";
    if (expanded) {
      placeLayer();
    } else {
      pWrap.style.top = "";
      measureContent();
    }
    flWrap.style.display = isFL ? "" : "none";
    refWrap.style.display = isFL ? "none" : "flex";
    cRef.style.opacity = isFL ? "0.35" : "1";
    cRef.style.pointerEvents = isFL ? "none" : "";

    const { rows, tags } = presentation(st);

    flGrid.replaceChildren();
    if (isFL) {
      [["first", "First frame", "@first"], ["last", "Last frame", "@last"]].forEach(([key, cap, tok]) => {
        const slot = st.slots[key];
        const card = imageSlot(slot, cap, tok);
        wireDrop(card, slot, "image", ACCEPT_IMAGE, tok);
        flGrid.append(card);
      });
    }

    const usedSeconds = frames / FPS;
    imgGrid.replaceChildren();
    vidGrid.replaceChildren();
    audGrid.replaceChildren();
    if (!isFL) {
      st.slots.images.forEach((slot, i) => {
        const card = imageSlot(slot, String(i + 1), `@image${i + 1}`);
        /* The reorder drag hit-tests on this attribute and reads its
           destination straight off it, so it is the whole wiring. */
        card.dataset.imgIndex = String(i);
        wireDrop(card, slot, "image", ACCEPT_IMAGE, `@image${i + 1}`, i);
        wireImageReorder(card, i);
        card.title = slot.file
          ? "Drag onto another slot to swap \u2014 the prompt is left alone; hold Alt to move the @tags with the picture"
          : "Click or drop \u2014 several pictures at once fill from here";
        imgGrid.append(card);
      });
      st.slots.videos.forEach((slot, i) => vidGrid.append(mediaSlot(slot, "video", `video ${i + 1}`, `@video${i + 1}`, usedSeconds)));
    }

    /* Audio, both modes. */
    const placed = audioPlaced(st);
    audSeg.style.display = isFL ? "none" : "";
    btnARef.setAttribute("aria-pressed", String(!placed));
    btnALine.setAttribute("aria-pressed", String(placed));
    audLabel.textContent = placed ? "Timeline audio" : "Reference audio";
    audWrap.classList.toggle("placed", placed);
    audNote.textContent = placed
      ? (isFL ? "held in the clip · H3 fills the gaps" : "held in the clip · H3 fills the gaps · no @audio tokens")
      : "";
    st.slots.audios.forEach((slot, i) => audGrid.append(
      mediaSlot(slot, "audio", `audio ${i + 1}`, placed ? null : `@audio${i + 1}`, null,
                { placed, clipSecs: usedSeconds, n: i })));
    paintLane();

    /* A freshly dropped clip arrives as its full range, which is never what a
     * continuation wants. Snap it to the last 22 frames - the tested window -
     * or to the largest grid run the clip can actually supply. */
    const c = st.cont;
    if (c.file && c.dur && (c.start || 0) <= 0.001 && (c.end || 0) >= c.dur - 0.001) {
      const w = tailWindow(c.dur, overlapFrames());
      c.start = w.start; c.end = w.end;
    }
    /* No section of its own: it joins the row that is already on screen, so the
     * node stays exactly as tall as it was. Both modes get it - continuing is
     * orthogonal to first/last vs omni. */
    const contCard = mediaSlot(c, "video", "continue from", null, usedSeconds,
                               { tailOnly: true, cont: true });
    if (isFL) { flGrid.className = "gcast-grid fl3"; flGrid.append(contCard); }
    else { vidGrid.className = "gcast-grid med4"; vidGrid.append(contCard); }

    renderTags();
    renderCheck();
    paintPresetName();
    node.h3MinHeight = contentH + chromeH();
  }

  function renderCheck() {
    const rows = promptCheck(st.prompt || "", alignFrames(st.length) / FPS);
    speech.replaceChildren();

    let flagged = 0;
    rows.forEach((r) => {
      if (r.state === "warn") flagged++;
      const item = el("span");
      item.innerHTML = `<b>${r.label}</b> <span class="${r.state === "warn" ? "gcast-warn" : "gcast-ok"}">${r.text}</span>`;
      speech.append(item);
    });

    if (flagged) {
      speech.append(el("span", "gcast-warn",
        "\u00b7 H3 invents speech to fill whatever the prompt leaves unsaid"));
    }
    renderShotBar();
    syncHL();
  }

  /* Colours cycle and mean nothing but "next shot" -- deliberately away from
   * the accent (weight family) and violet (project), which do mean something. */
  /* Saturation raised 2026-09-14, same six hues. The muted originals were hard
     to tell apart in the timeline strip, where the colour only shows as an edge
     and a bloom. Lightness is near enough unchanged, so white labels sit on
     them exactly as before. Shared with the prompt segment strip on purpose -
     a clip carries one identity colour everywhere. */
  const SHOT_COLOURS = ["#358ffb", "#3ccb96", "#edb331", "#9f65e3", "#45b1d5", "#ed8f59"];

  /* A segment is drawn as a card: dark body, a solid edge down its left side
   * and a bloom around that edge. The colour reaches CSS as three custom
   * properties rather than a background, so one inline value can drive the
   * edge, the wash across the body and the glow without three rules here. */
  const paintSeg = (seg, hex) => {
    seg.style.setProperty("--sc", hex);
    seg.style.setProperty("--scg", hex + "5c");   // bloom hugging the edge
    seg.style.setProperty("--scw", hex + "24");   // wash, fades out to the right
  };

  /* Rewrite one marker's timestamp in the prompt. The whole point of the drag
   * is that it edits the text you will actually send - a timeline that only
   * moved a picture around would be decoration. */
  function writeShotTime(mark, seconds) {
    const stamp = `At ${mmss(Math.max(0, seconds))}`;
    const p = st.prompt || "";
    const caret = ta.selectionStart;
    const scroll = ta.scrollTop;   // assigning .value can reset it
    let out, delta, at;
    if (mark.tsFrom != null) {
      out = p.slice(0, mark.tsFrom) + stamp + p.slice(mark.tsTo);
      delta = stamp.length - (mark.tsTo - mark.tsFrom);
      at = mark.tsFrom;
    } else {
      const ins = ` ${stamp},`;
      out = p.slice(0, mark.afterBracket) + ins + p.slice(mark.afterBracket);
      delta = ins.length;
      at = mark.afterBracket;
    }
    st.prompt = out;
    ta.value = out;
    ta.scrollTop = scroll;
    const pos = caret > at ? Math.max(0, caret + delta) : caret;
    try { ta.setSelectionRange(pos, pos); } catch (_) {}
    renderTags(); commit(); renderCheck();
  }

  /* The opening words of a shot, for the label inside its segment. Trimmed of
   * the comma and spaces left over from the timestamp; CSS does the actual
   * truncation, so a wide segment shows more than a narrow one. */
  function shotBlurb(prompt, s) {
    let body = String(prompt || "").slice(s.bodyFrom, s.bodyTo == null ? undefined : s.bodyTo);
    body = body.replace(/^[\s,;:.\-]+/, "").replace(/\s+/g, " ").trim();
    return body;
  }

  /* Colour bar in the prompt's left margin, matching the timeline segment.
   *
   * A textarea cannot style a range of its own text, so the vertical extent of
   * each [Shot N] block is measured in a hidden MIRROR div that copies the
   * textarea's font, width, padding and wrapping. A zero-width span dropped at
   * each marker index reports the line it landed on; that is where the bar
   * starts. The gutter then only has to scroll with the textarea. */
  let mirror = null;
  /* Anything that can move a WRAP POINT belongs here. A textarea carries a UA
   * stylesheet a plain div does not, so a property left uncopied is a property
   * that can differ - and one differing wrap point slides every character
   * after it, which reads as the caret sitting over the wrong letter. */
  const MIRROR_PROPS = ["fontFamily", "fontSize", "fontWeight", "fontStyle", "fontVariant",
    "letterSpacing", "lineHeight", "textTransform", "wordSpacing", "textIndent",
    "whiteSpace", "wordBreak", "overflowWrap", "tabSize",
    "fontKerning", "fontVariantLigatures", "fontFeatureSettings", "fontStretch",
    "fontOpticalSizing", "textRendering", "hyphens", "lineBreak", "textWrap",
    "textWrapMode", "textWrapStyle", "whiteSpaceCollapse", "textSizeAdjust",
    "webkitTextSizeAdjust", "textAutospace", "textSpacingTrim", "textOrientation",
    "writingMode", "unicodeBidi"];

  function shotTops(marks) {
    if (!mirror) { mirror = el("div", "gcast-mirror"); document.body.append(mirror); }
    const cs = getComputedStyle(ta);
    MIRROR_PROPS.forEach((k) => { mirror.style[k] = cs[k]; });

    /* Padding is NOT copied. Copying it made every measured position depend on
     * the mirror reproducing the textarea's box exactly, and any mismatch
     * showed up as a constant shift of every bar. Instead the mirror is pure
     * content - zero padding, content-box, the textarea's inner width - and
     * the padding is added back explicitly, once, below. */
    const padL = parseFloat(cs.paddingLeft) || 0;
    const padR = parseFloat(cs.paddingRight) || 0;
    const padT = parseFloat(cs.paddingTop) || 0;
    mirror.style.padding = "0";
    mirror.style.boxSizing = "content-box";
    mirror.style.width = Math.max(10, ta.clientWidth - padL - padR) + "px";

    const text = st.prompt || "";
    mirror.replaceChildren();
    const spans = [];
    let pos = 0;
    for (const m of marks) {
      if (m.idx == null || m.idx < pos) continue;
      mirror.append(document.createTextNode(text.slice(pos, m.idx)));
      const sp = document.createElement("span");
      sp.textContent = "\u200b";
      mirror.append(sp);
      spans.push(sp);
      pos = m.idx;
    }
    mirror.append(document.createTextNode(text.slice(pos) + "\n"));
    const tops = spans.map((sp) => sp.offsetTop + padT);
    return { tops, height: mirror.scrollHeight + padT };
  }

  let lastGutter = null;
  let gutterState = null;   // { tops, height, lineHeight, colours } from the last measure
  const SCROLL_DRIVEN = typeof CSS !== "undefined" && !!CSS.supports
    && CSS.supports("animation-timeline: --x")
    && CSS.supports("scroll-timeline-name: --x");

  function syncGutter() {
    if (lastGutter) renderGutter(lastGutter.marks, lastGutter.colour);
    syncHL();
  }

  /* Place the bars for the current scroll offset.
   *
   * Every bar is CLAMPED in script to the visible band rather than left to
   * overflow:hidden. Relying on the clip meant a bar could be drawn far above
   * the box and show up over the timeline if anything about the containing
   * block was not what I assumed. Clamping cannot do that: nothing outside
   * 0..clientHeight is ever written. */
  /* A dot per shot rather than a bar spanning it.
   *
   * A full-height bar has to be right at BOTH ends, so every reflow, rewrite
   * and scroll was another chance to be a few pixels out - and being out is
   * obvious when an edge is meant to line up with a paragraph. A dot only has
   * to sit beside the right line, which the same measurement gives easily. */
  function paintGutterBars() {
    if (!gutterState) return;
    const view = ta.clientHeight;
    const lh = gutterState.lineHeight || 18;
    gutterInner.replaceChildren();

    if (SCROLL_DRIVEN) {
      /* Dots sit at CONTENT coordinates and the whole layer is slid by the
       * scroll timeline, so nothing has to be recomputed while scrolling. */
      gutterInner.classList.add("sdriven");
      const span = Math.max(0, ta.scrollHeight - view);
      gutterInner.style.setProperty("--gcast-scroll-max", (-span) + "px");
      gutterState.tops.forEach((top, i) => {
        const dot = el("div", "dot");
        dot.style.top = (top + lh / 2 - 3) + "px";
        dot.style.background = gutterState.colours[i];
        gutterInner.append(dot);
      });
      return;
    }

    const off = ta.scrollTop;
    gutterState.tops.forEach((top, i) => {
      const y = top - off + lh / 2;               // centre of the marker's line
      if (y < 4 || y > view - 4) return;          // scrolled out
      const dot = el("div", "dot");
      dot.style.top = (y - 3) + "px";
      dot.style.background = gutterState.colours[i];
      gutterInner.append(dot);
    });
  }

  function renderGutter(marks, colourFor, deferred) {
    lastGutter = { marks, colour: colourFor };
    /* Expand re-flows the textarea a frame later, so a paint taken now would
     * measure a zero-height box and the bars would vanish. Wait for a real
     * size instead of drawing into nothing. */
    if (!ta.clientHeight) { requestAnimationFrame(syncGutter); return; }

    const cs = getComputedStyle(ta);
    gutter.style.top = (ta.offsetTop + parseFloat(cs.borderTopWidth || 0)) + "px";
    gutter.style.left = (ta.offsetLeft + parseFloat(cs.borderLeftWidth || 0) + 6) + "px";
    gutter.style.height = ta.clientHeight + "px";

    const lineHeight = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.5 || 18;
    if (!marks.length) {
      gutterState = { tops: [0], height: ta.scrollHeight, lineHeight, colours: [colourFor(0)] };
    } else {
      const { tops, height } = shotTops(marks);
      gutterState = { tops, height, lineHeight, colours: tops.map((_, i) => colourFor(i)) };
    }
    paintGutterBars();
    /* One re-measure a frame later, never more: the first pass can land before
     * the textarea has re-wrapped after a text change. */
    if (!deferred) {
      requestAnimationFrame(() => {
        if (lastGutter) renderGutter(lastGutter.marks, lastGutter.colour, true);
      });
    }
  }

  /* ---- @tag colouring ---------------------------------------------
   *
   * Everything below only ever WRITES to the backdrop. The textarea is the
   * single source of truth exactly as before, so if this whole block were
   * deleted the prompt would keep working.
   */
  const TOKEN_SET = new Set(ALL_TOKENS);
  const hlEsc = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  /* one pass, two things worth seeing: the @tags, and the [Shot N] markers
   * in the same colour their band has on the timeline just above. */
  /* third group: raw <Picture N> / <Video N> / <Audio N> tags, coloured like
   * an @tag when they land on a filled slot, amber when they don't */
  /* <Subject N> is H3's own character label in full-reference mode: it names
   * no slot, so it is coloured whenever it is written in the exact form. */
  const HL_RE = /(\[\s*Shot\s*\d+\s*\](?:\s*At\s+[0-9:.]+\s*s?\s*,?)?)|(@[A-Za-z][A-Za-z0-9]*)|(<\s*(?:picture|video|audio|subject)\s*\d+\s*>)/gi;

  function hlMarkup(text) {
    let out = "", last = 0, shot = 0, m;
    const live = new Set(Object.values(presentation(st).tags));
    HL_RE.lastIndex = 0;
    while ((m = HL_RE.exec(text)) !== null) {
      out += hlEsc(text.slice(last, m.index));
      if (m[1]) {
        const c = SHOT_COLOURS[shot % SHOT_COLOURS.length];
        shot++;
        out += '<span class="shot" style="color:' + c + '">' + hlEsc(m[1]) + "</span>";
      } else if (m[3]) {
        /* exact form AND pointing at a filled slot, or it is worth seeing */
        const raw = m[3], kind = raw.replace(/[<>\s\d]/g, ""), num = raw.replace(/\D/g, "");
        const canon = rawTagCanon(kind, num);
        const ok = raw === canon && (/^subject$/i.test(kind) ? +num >= 1 : live.has(canon));
        out += '<span class="' + (ok ? "tok" : "bad") + '" data-r="' + hlEsc(raw) + '">'
             + hlEsc(raw) + "</span>";
      } else {
        /* a tag that names no slot is a typo you want to see NOW, not after
         * a render comes back with the reference missing */
        out += '<span class="' + (TOKEN_SET.has(m[2]) ? "tok" : "bad") + '" data-r="' + hlEsc(m[2]) + '">'
             + hlEsc(m[2]) + "</span>";
      }
      last = m.index + m[0].length;
    }
    /* the trailing newline is what a textarea itself renders, and the height
     * check below compares against it */
    out += hlEsc(text.slice(last)) + "\n";
    return out;
  }

  let hlOn = null, hlRetry = 0, hlPadT = 0;

  function scrollHL() {
    hlInner.style.top = (hlPadT - ta.scrollTop) + "px";
  }

  function setHL(on) {
    if (on === hlOn) return;
    hlOn = on;
    ta.classList.toggle("hlon", on);
    hl.style.visibility = on ? "" : "hidden";
  }

  function syncHL() {
    const h = ta.clientHeight;
    /* Expand re-flows a frame later, same as the gutter. Retry, but only for
     * a second: a collapsed or hidden node would otherwise spin a rAF loop
     * forever waiting for a height it is never going to get. */
    if (!h) {
      setHL(false);
      if (hlRetry++ < 60) requestAnimationFrame(syncHL);
      return;
    }
    hlRetry = 0;

    const cs = getComputedStyle(ta);
    const padL = parseFloat(cs.paddingLeft) || 0, padR = parseFloat(cs.paddingRight) || 0;
    const padT = parseFloat(cs.paddingTop) || 0, padB = parseFloat(cs.paddingBottom) || 0;
    const bT = parseFloat(cs.borderTopWidth) || 0, bL = parseFloat(cs.borderLeftWidth) || 0;
    const bR = parseFloat(cs.borderRightWidth) || 0;

    /* Over the PADDING box, not the content box: the strip under the
     * scrollbar needs the well colour too, and the scrollbar itself is drawn
     * by the textarea on top of us. */
    hl.style.top = (ta.offsetTop + bT) + "px";
    hl.style.left = (ta.offsetLeft + bL) + "px";
    hl.style.width = Math.max(0, ta.offsetWidth - bL - bR) + "px";
    hl.style.height = h + "px";

    /* Same trick as the mirror: the inner box carries NO padding, so nothing
     * depends on reproducing the textarea's box - the padding is added once,
     * as an offset, and cannot drift. */
    MIRROR_PROPS.forEach((k) => { hlInner.style[k] = cs[k]; });
    hlInner.style.padding = "0";
    hlInner.style.boxSizing = "content-box";
    hlInner.style.left = padL + "px";
    hlPadT = padT;
    /* The observed width when we have one, the rounded fallback until then.
     * The fallback is exactly what shipped first and works; the observed
     * value only removes the one-letter wrap drift on fractional widths. */
    hlInner.style.width = Math.max(10, taContentW || (ta.clientWidth - padL - padR)) + "px";
    hlInner.style.direction = cs.direction;
    hlInner.innerHTML = hlMarkup(ta.value || "");

    /* THE GUARD. scrollHeight is max(client, content+padding) on both sides,
     * so this compares like with like whether the prompt overflows or not.
     * Disagreement means the backdrop is wrapping differently from the
     * textarea, i.e. the colours would sit under the wrong words - so the
     * colouring switches itself off and the plain prompt comes back. */
    const want = Math.max(h, hlInner.offsetHeight + padT + padB);
    setHL(Math.abs(want - ta.scrollHeight) <= 2);
    scrollHL();
  }

  function renderShotBar() {
    const total = Math.max(0.001, (alignFrames(st.length) - 1) / FPS);
    const shots = parseShots(st.prompt || "", total);
    shotbar.replaceChildren();

    /* A thin ruler over the band. Without it the coloured strip reads as a
     * progress bar or a palette; one row of ticks and it is obviously time.
     * Minor ticks every second, a longer one with a label every five. */
    const ruler = el("div", "ruler");
    (() => {
      const minor = total > 30 ? 5 : 1;
      const major = total > 30 ? 15 : 5;
      for (let t = 0; t <= total + 1e-6; t += minor) {
        const x = (t / total) * 100;
        if (x > 100) break;
        const isMaj = Math.abs(t / major - Math.round(t / major)) < 1e-6;
        const tick = el("div", "t" + (isMaj ? " maj" : ""));
        tick.style.left = `${x}%`;
        tick.style.height = isMaj ? "6px" : "3px";
        ruler.append(tick);
        /* skip a label that would hang off the right edge */
        if (isMaj && x < 88) {
          const lb = el("div", "lbl", `${Math.round(t)}s`);
          lb.style.left = `${x}%`;
          ruler.append(lb);
        }
      }
    })();
    shotbar.append(ruler);

    const band = el("div", "band");
    const notes = [];

    if (!shots.length) {
      /* No markers is not an error -- one continuous shot is his default.
       * The band then just reads as the clip's length. */
      const seg = el("div", "seg");
      seg.style.flex = "1 1 0%";
      paintSeg(seg, SHOT_COLOURS[0]);
      seg.title = `one continuous shot \u00b7 ${fmtSecs(total)}`;
      const only = (fieldText(st.prompt || "", "detailed_description")
                 || String(st.prompt || "")).replace(/\s+/g, " ").trim();
      if (only) seg.append(el("span", "lab", only));
      band.append(seg);
      renderGutter([], () => SHOT_COLOURS[0] + "94");
    } else {
      /* Segments are laid out from a live copy of the times so a boundary drag
       * can relayout without touching the prompt on every pointermove. The
       * text is rewritten once, on release. */
      const live = shots.filter((s) => !s.untimed && !s.past);
      shots.forEach((s) => {
        if (s.untimed) notes.push({ warn: true, text: `shot ${s.n} has no timestamp \u2014 it cannot be placed` });
        else if (s.past) notes.push({ warn: true, text: `shot ${s.n} starts at ${fmtSecs(s.start)}, after the clip ends` });
      });

      const times = live.map((s) => s.start);
      const segs = live.map((s, i) => {
        const seg = el("div", "seg" + (s.end > total ? " past" : ""));
        paintSeg(seg, SHOT_COLOURS[i % SHOT_COLOURS.length]);
        const blurb = shotBlurb(st.prompt, s);
        seg.append(el("span", "lab", blurb || `shot ${s.n}`));
        band.append(seg);
        return seg;
      });

      const bounds = [];
      const layout = () => {
        segs.forEach((seg, i) => {
          const from = Math.min(times[i], total);
          const to = Math.min(i + 1 < times.length ? times[i + 1] : total, total);
          seg.style.flex = `${Math.max(to - from, 0.02)} 0 0%`;
          const bl = shotBlurb(st.prompt, live[i]);
          seg.title = `shot ${live[i].n} \u00b7 ${fmtSecs(from)} \u2192 ${fmtSecs(to)} (${fmtSecs(to - from)})`
                    + (bl ? `\n${bl.slice(0, 300)}` : "");
        });
        bounds.forEach((h, k) => { h.style.left = `${(times[k + 1] / total) * 100}%`; });
      };

      /* Drag a boundary to move where a shot starts, and the timestamp in the
       * prompt is rewritten to match. Snaps to a tenth of a second, or to the
       * frame with Shift held. Boundaries cannot cross each other. */
      live.slice(1).forEach((s, k) => {
        const h = el("div", "bnd");
        h.title = "Drag to move where this shot starts";
        band.append(h);
        bounds.push(h);

        const timeAt = (clientX) => {
          const r = band.getBoundingClientRect();
          return Math.min(total, Math.max(0, ((clientX - r.left) / r.width) * total));
        };
        let dragging = false;
        const move = (e) => {
          if (!dragging) return;
          e.preventDefault(); e.stopPropagation();
          const raw = timeAt(e.clientX);
          const t = e.shiftKey ? Math.round(raw * FPS) / FPS : Math.round(raw * 10) / 10;
          const lo = times[k] + 0.2;
          const hi = (k + 2 < times.length ? times[k + 2] : total) - 0.2;
          times[k + 1] = Math.min(Math.max(t, lo), Math.max(lo, hi));
          layout();
        };
        const up = (e) => {
          if (!dragging) return;
          dragging = false;
          h.classList.remove("on");
          document.removeEventListener("pointermove", move, true);
          window.removeEventListener("pointerup", up, true);
          writeShotTime(s, times[k + 1]);
        };
        h.addEventListener("pointerdown", (e) => {
          e.preventDefault(); e.stopPropagation();
          dragging = true;
          h.classList.add("on");
          try { h.setPointerCapture(e.pointerId); } catch (_) {}
          document.addEventListener("pointermove", move, true);
          window.addEventListener("pointerup", up, true);
        });
      });

      layout();
      renderGutter(live, (i) => SHOT_COLOURS[i % SHOT_COLOURS.length] + "b4");

      /* A gap before the first marker is real dead air, and H3 fills silence
       * with invented sound -- so it is worth seeing, not hiding. */
      const first = shots.find((s) => !s.untimed && !s.past);
      if (first && first.start > 0.01) {
        const lead = el("div", "seg lead");
        lead.style.flex = `${first.start} 0 0%`;
        lead.style.background = "#ffffff14";
        lead.title = `nothing scripted before ${fmtSecs(first.start)}`;
        band.prepend(lead);
        notes.push({ warn: false, text: `${fmtSecs(first.start)} before the first shot` });
      }
      const timed = shots.filter((s) => !s.untimed && !s.past);
      const last = timed[timed.length - 1];
      if (last && last.end > total + 0.01) {
        notes.push({ warn: true, text: `shot ${last.n} runs past the clip by ${fmtSecs(last.end - total)}` });
      }
    }

    shotbar.append(band);
    if (notes.length) {
      shotbar.append(el("div", "note" + (notes.some((n) => n.warn) ? " warn" : ""),
        notes.map((n) => n.text).join("  \u00b7  ")));
    }
  }

  function renderTags() {
    const { rows, tags } = presentation(st);
    const raw = rawTagsIn(st.prompt);
    /* a slot is mentioned by its @token OR by the raw tag it is emitted as */
    const mentioned = (token, tag) => hasToken(token) || (!!tag && raw.exact.has(tag));

    /* Rebuild the chips ONLY when the reference set changes. Typing calls
     * this on every keystroke, and recreating a <video> thumbnail makes it
     * reload -- which is the flicker. */
    const sig = rows.map((r) => (tokenOf(r) || "") + r.tag).join("|");
    if (sig !== chipSig) {
      chipSig = sig;
      chipEls.clear();
      chips.replaceChildren();
      rows.forEach((r) => {
        const token = tokenOf(r);
        if (!token) return;
        const b = el("button", "gcast-chip");
        const slotFile = fileForToken(token);
        if (r.kind === "image" && slotFile) {
          const im = el("img"); im.src = viewURL(slotFile); b.append(im);
        } else if (r.kind === "video" && slotFile) {
          const v = el("video");
          v.src = viewURL(slotFile); v.muted = true; v.preload = "metadata"; v.playsInline = true;
          b.append(v);
        } else {
          b.append(el("span", "glyph", "♪"));
        }
        b.append(el("span", null, token));
        b.onclick = () => insert(token);
        b.dataset.tag = r.tag;
        chips.append(b);
        chipEls.set(token, b);
      });
      if (!rows.length) chips.append(el("span", "gcast-read", "No references yet — fill a slot to get a tag."));
    }
    /* the in-the-prompt state changes as you type, so only that is repainted */
    chipEls.forEach((b, token) => {
      const on = mentioned(token, b.dataset.tag);
      b.classList.toggle("on", on);
      b.title = on
        ? `${token} → ${b.dataset.tag} · in the prompt`
        : `insert ${token} → ${b.dataset.tag}`;
    });

    /* presentation strip */
    pres.replaceChildren();
    if (!rows.length) {
      pres.append(el("span", null, "prompt only"));
    } else {
      let silent = 0;
      rows.forEach((r) => {
        const item = el("span");
        const tok = r.token || (r.from === "first frame" ? "@first" : r.from === "last frame" ? "@last" : null);
        const used = mentioned(tok, r.tag);
        if (!used) silent++;
        item.innerHTML = `<b>${r.tag.replace(/</g, "&lt;").replace(/>/g, "&gt;")}</b> <span class="arrow">←</span> ${r.from}`;
        if (!used) item.classList.add("gcast-warn");
        pres.append(item);
      });
      if (silent) pres.append(el("span", "gcast-warn", `· ${silent} never mentioned in the prompt`));
    }
    const placedToks = audioPlaced(st)
      ? st.slots.audios.map((a, n) => (a.file ? `@audio${n + 1}` : null))
          .filter((t) => t && hasToken(t))
      : [];
    if (placedToks.length) {
      pres.append(el("span", "gcast-warn",
        `· ${placedToks.join(" ")} is on the timeline, not a reference — dropped; describe the sound in words`));
    }
    const orphans = ALL_TOKENS.filter((t) => !tags[t] && hasToken(t) && placedToks.indexOf(t) < 0);
    if (orphans.length) {
      pres.append(el("span", "gcast-warn", `· ${orphans.join(" ")} points at an empty slot`));
      pres.append(el("span", "arrow", "then the prompt"));
    }
    /* raw tags past the filled slots: the encoder gets a label with nothing
     * behind it, or -- worse -- the slot you meant was renumbered */
    const live = new Set(Object.values(tags));
    const stray = [...raw.exact].filter((t) => !live.has(t));
    if (stray.length) {
      pres.append(el("span", "gcast-warn", `· ${stray.join(" ")} points past the filled slots`));
    }
    if (raw.malformed.length) {
      pres.append(el("span", "gcast-warn",
        `· ${raw.malformed.join(" ")} is not read as a tag \u2014 write <Picture 1> / <Video 1> / <Audio 1>`));
    }
  }

  /* ---- preset files ------------------------------------------------
   *
   * Everything happens in the browser: a .json holds the state and points
   * at media by filename, a .h3pack is a zip with the media inside. The
   * media itself is read back out of ComfyUI through /view and pushed
   * back in through /upload on import, so no server route is needed.
   *
   * Reference images are re-encoded to JPEG inside a pack -- they are
   * heading into a VAE, so the artifacts are irrelevant and the saving is
   * large. First/last KEYFRAMES are deliberately left alone: those are the
   * chunk-continuity frames, and JPEG damage there propagates into every
   * generation built on top of them.
   */

  const JPEG_QUALITY = 0.92;

  let fileHandle = null;      // File System Access handle, when supported
  let fileIsPack = false;
  let fileLabel = "";
  /* The project file, declared up here with the clip file: paintPresetName
     runs from render(), which can happen before the project code further
     down has been reached. */
  let projHandle = null;
  let projLabel = "";

  /* -- minimal zip, stored (media is already compressed) -- */
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(buf) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  function zipWrite(entries) {
    const enc = new TextEncoder();
    const parts = [], central = [];
    let offset = 0;

    for (const e of entries) {
      const name = enc.encode(e.name);
      const data = e.data;
      const crc = crc32(data);

      const lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034b50, true);
      lh.setUint16(4, 20, true);        // version needed
      lh.setUint16(8, 0, true);         // stored
      lh.setUint32(14, crc, true);
      lh.setUint32(18, data.length, true);
      lh.setUint32(22, data.length, true);
      lh.setUint16(26, name.length, true);
      parts.push(new Uint8Array(lh.buffer), name, data);

      const cd = new DataView(new ArrayBuffer(46));
      cd.setUint32(0, 0x02014b50, true);
      cd.setUint16(4, 20, true);
      cd.setUint16(6, 20, true);
      cd.setUint16(10, 0, true);
      cd.setUint32(16, crc, true);
      cd.setUint32(20, data.length, true);
      cd.setUint32(24, data.length, true);
      cd.setUint16(28, name.length, true);
      cd.setUint32(42, offset, true);
      central.push(new Uint8Array(cd.buffer), name);

      offset += 30 + name.length + data.length;
    }

    let cdSize = 0;
    for (const c of central) cdSize += c.length;
    const eo = new DataView(new ArrayBuffer(22));
    eo.setUint32(0, 0x06054b50, true);
    eo.setUint16(8, entries.length, true);
    eo.setUint16(10, entries.length, true);
    eo.setUint32(12, cdSize, true);
    eo.setUint32(16, offset, true);

    return new Blob([...parts, ...central, new Uint8Array(eo.buffer)],
                    { type: "application/zip" });
  }

  async function zipRead(buffer) {
    const dv = new DataView(buffer);
    const bytes = new Uint8Array(buffer);
    let eocd = -1;
    for (let i = dv.byteLength - 22; i >= 0 && i > dv.byteLength - 66000; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error("not a zip file");

    const count = dv.getUint16(eocd + 10, true);
    let p = dv.getUint32(eocd + 16, true);
    const dec = new TextDecoder();
    const out = new Map();

    for (let i = 0; i < count; i++) {
      const nameLen = dv.getUint16(p + 28, true);
      const extraLen = dv.getUint16(p + 30, true);
      const commentLen = dv.getUint16(p + 32, true);
      const method = dv.getUint16(p + 10, true);
      const compSize = dv.getUint32(p + 20, true);
      const local = dv.getUint32(p + 42, true);
      const name = dec.decode(bytes.subarray(p + 46, p + 46 + nameLen));

      const lNameLen = dv.getUint16(local + 26, true);
      const lExtraLen = dv.getUint16(local + 28, true);
      const start = local + 30 + lNameLen + lExtraLen;
      let data = bytes.subarray(start, start + compSize);

      if (method === 8) {
        const ds = new DecompressionStream("deflate-raw");
        const blob = new Blob([data]).stream().pipeThrough(ds);
        data = new Uint8Array(await new Response(blob).arrayBuffer());
      } else if (method !== 0) {
        throw new Error("unsupported zip compression in " + name);
      }
      out.set(name, data);
      p += 46 + nameLen + extraLen + commentLen;
    }
    return out;
  }

  /* -- media helpers -- */

  async function toJpeg(blob) {
    try {
      const bmp = await createImageBitmap(blob);
      const c = document.createElement("canvas");
      c.width = bmp.width; c.height = bmp.height;
      c.getContext("2d").drawImage(bmp, 0, 0);
      const out = await new Promise((r) => c.toBlob(r, "image/jpeg", JPEG_QUALITY));
      bmp.close?.();
      return out;
    } catch (e) { return null; }
  }

  const bytesOf = async (blob) => new Uint8Array(await blob.arrayBuffer());

  function busy(text) {
    [bSave, bSaveAs, bPack, bLoad].forEach((b) => { b.disabled = !!text; b.style.opacity = text ? .5 : 1; });
    if (text) nameLabel.innerHTML = `<span class="dirty">${text}</span>`;
    else paintPresetName();
  }

  /* -- build a pack: state plus every referenced file -- */
  /* Collects media into zip entries, rewriting each item's filename to point
   * at the copy inside the pack. The dedup map is passed in rather than owned,
   * so a whole project can share ONE map across every shot: a reference sheet
   * used in ten shots is fetched once and stored once. */
  function makeAssetAdder(entries, seen, used) {
    return async function add(item, keepOriginal) {
      if (!item || !item.file) return;
      const src = item.file;
      if (seen.has(src)) { item.file = seen.get(src); return; }

      let blob;
      try { blob = await (await fetch(viewURL(src))).blob(); }
      catch (e) { console.warn("[H3 Studio] could not read " + src, e); return; }

      let name = src.split("/").pop();
      if (!keepOriginal && /\.(png|jpe?g|webp|bmp)$/i.test(name)) {
        const j = await toJpeg(blob);
        if (j && j.size < blob.size) {
          blob = j;
          name = name.replace(/\.[^.]+$/, "") + ".jpg";
        }
      }
      let unique = name, n = 2;
      while (used.has(unique)) {
        unique = name.replace(/(\.[^.]+)$/, `_${n++}$1`);
      }
      used.add(unique);
      entries.push({ name: "assets/" + unique, data: await bytesOf(blob) });
      seen.set(src, unique);
      item.file = unique;
    };
  }

  async function packSlots(slots, add) {
    if (!slots) return;
    await add(slots.first, true);                 // keyframes stay lossless
    await add(slots.last, true);
    for (const it of slots.images || []) await add(it, false);
    for (const it of slots.videos || []) await add(it, false);
    for (const it of slots.audios || []) await add(it, false);
  }

  async function buildPack() {
    const state = JSON.parse(JSON.stringify(st));
    const entries = [];
    const add = makeAssetAdder(entries, new Map(), new Set());

    await packSlots(state.slots, add);

    const enc = new TextEncoder();
    entries.unshift({ name: "state.json", data: enc.encode(JSON.stringify(state, null, 1)) });
    entries.unshift({ name: "meta.json", data: enc.encode(JSON.stringify({
      app: "H3 Studio", version: 1,
      mode: state.mode, width: state.width, height: state.height,
      length: state.length, saved: new Date().toISOString(),
    }, null, 1)) });

    return zipWrite(entries);
  }

  function plainBlob() {
    return new Blob([JSON.stringify({
      meta: { app: "H3 Studio", version: 1, mode: st.mode, packed: false,
              saved: new Date().toISOString() },
      state: st,
    }, null, 1)], { type: "application/json" });
  }

  const defaultName = (pack) =>
    `${st.mode === "fl2va" ? "h3-fl" : "h3-ref"}-${st.width}x${st.height}` +
    (pack ? ".h3pack" : ".h3.json");

  /* -- OS dialogs, with a download fallback where the API is missing -- */

  /* `make` builds the blob and is only called AFTER the dialog: packing
   * fetches every piece of media, and a dialog asked for after that has
   * lost the click it needs (issue 44). Nothing is disabled while the
   * dialog is open, so a dialog that never answers cannot take the toolbar
   * with it. */
  async function writeOut(make, suggested, pack, label) {
    let handle = null;
    if (canSavePicker()) {
      try {
        handle = await withPicker(() => window.showSaveFilePicker({
          suggestedName: suggested,
          types: [pack
            ? { description: "H3 Studio pack", accept: { "application/zip": [".h3pack"] } }
            : { description: "H3 Studio preset", accept: { "application/json": [".json"] } }],
        }));
      } catch (e) {
        if (e && e.name === "AbortError") return false;
        markPickerBroken(e, "save");
      }
    }
    busy(label);
    const blob = await make();
    const what = pack ? "clip pack" : "clip";
    if (handle) {
      try {
        await writeHandle(handle, blob);
        fileHandle = handle; fileIsPack = pack; fileLabel = handle.name;
        return true;
      } catch (e) {
        console.warn("[H3 Studio] could not write " + handle.name + ", downloading instead", e);
        downloadInstead(blob, suggested, what,
                        `could not write \u201c${handle.name}\u201d (${whyText(e)})`);
        fileHandle = null; fileIsPack = pack; fileLabel = suggested;
        return true;
      }
    }
    downloadInstead(blob, suggested, what);
    fileHandle = null; fileIsPack = pack; fileLabel = suggested;
    return true;
  }

  async function saveAs(pack) {
    try {
      await writeOut(() => (pack ? buildPack() : plainBlob()), defaultName(pack), pack,
                     pack ? "packing\u2026" : "saving\u2026");
    } catch (e) {
      alert("H3 Studio: could not save \u2014 " + e);
    } finally { busy(null); }
  }

  async function saveOver() {
    if (!fileHandle) return saveAs(fileIsPack);
    const handle = fileHandle;
    /* before anything slow, while the click still counts */
    if (!(await canWrite(handle))) { fileHandle = null; return saveAs(fileIsPack); }
    busy(fileIsPack ? "packing\u2026" : "saving\u2026");
    try {
      const blob = fileIsPack ? await buildPack() : plainBlob();
      try {
        await writeHandle(handle, blob);
      } catch (e) {
        console.warn("[H3 Studio] could not write back over " + handle.name + ", downloading instead", e);
        const name = fileLabel || defaultName(fileIsPack);
        downloadInstead(blob, name, "clip",
                        `could not write back over \u201c${handle.name}\u201d (${whyText(e)})`);
        fileHandle = null;
      }
    } catch (e) {
      alert("H3 Studio: could not save \u2014 " + e);
    } finally { busy(null); }
  }

  /* A project is open once it holds more than one clip. At exactly one there
   * is nothing a project file would carry that the clip file does not, so the
   * simpler format wins. */
  const hasProject = () => proj().shots.length > 1;

  /* Which kind of file is this?
   *
   * The EXTENSION cannot answer it. A clip is .h3.json or .h3pack, a project
   * is .h3proj.json or .h3proj.zip - both land as .json and .zip once anyone
   * renames one, and both are offered by the same picker. So look inside: a
   * project zip carries project.json, and a project's JSON has a shots array.
   * Anything unreadable is treated as a clip, which is the older format and
   * the one whose loader gives the better error message. */
  async function sniffKind(file) {
    try {
      if (/\.(zip|h3projpack|h3pack)$/i.test(file.name)) {
        const map = await zipRead(await fileBytes(file));
        return map.has("project.json") ? "project" : "clip";
      }
      const d = JSON.parse(await fileText(file));
      if (Array.isArray(d.shots)) return "project";
      if (d.meta && /project/i.test(String(d.meta.app || ""))) return "project";
      return "clip";
    } catch (e) {
      return "clip";
    }
  }

  /* One Load button for both. Picks once, looks, then hands the SAME file to
   * whichever loader owns it - so the file is never chosen twice and a
   * project pack opened by mistake still lands in the right place. */
  async function smartLoad() {
    const picked = await pickFileForOpen();
    if (!picked) return;
    /* Read the file from disk ONCE, then hand both the sniff and the loader
     * the in-memory copy (issue 44: the second read was suspected of
     * tripping Windows file monitoring). It also guards against the file
     * changing between the two reads. */
    try {
      await fileBytes(picked.file);
    } catch (e) {
      alert("H3 Studio: could not read " + picked.file.name + " \u2014 " + e);
      return;
    }
    const kind = await sniffKind(picked.file);
    return kind === "project" ? openProject(picked) : doLoad(picked);
  }

  async function pickFileForOpen() {
    if (canOpenPicker()) {
      try {
        const [h] = await withPicker(() => window.showOpenFilePicker({
          types: [{ description: "H3 Studio preset or pack",
                    accept: { "application/json": [".json"], "application/zip": [".h3pack", ".h3projpack", ".zip"] } }],
        }));
        const f = await h.getFile();
        return { file: f, handle: h };
      } catch (e) {
        if (e && e.name === "AbortError") return null;
        markPickerBroken(e, "open");
      }
    }
    const f = await pickFile(".json,.h3pack,.h3projpack,.zip");
    return f ? { file: f, handle: null } : null;
  }

  /* Read a .h3.json or .h3pack into a plain state object. Split out of
   * doLoad so importing a saved shot into a project takes the identical
   * path, pack media restore included. */
  async function stateFromFile(file) {
    const isPack = /\.(h3pack|zip)$/i.test(file.name);
    if (!isPack) {
      const parsed = JSON.parse(await fileText(file));
      return { state: parsed.state || parsed, isPack: false };
    }
    const map = await zipRead(await fileBytes(file));
    const raw = map.get("state.json");
    if (!raw) throw new Error("pack has no state.json");
    const state = JSON.parse(new TextDecoder().decode(raw));

    /* push the bundled media back into ComfyUI's input folder so the
     * Python side can find it, then repoint the state at the uploads */
    const remap = new Map();
    for (const [name, data] of map) {
      if (!name.startsWith("assets/")) continue;
      const base = name.slice(7);
      const blob = new Blob([data]);
      try {
        remap.set(base, await uploadFile(new File([blob], base)));
      } catch (e) {
        console.warn("[H3 Studio] could not restore " + base, e);
      }
    }
    const fix = (item) => {
      if (item && item.file && remap.has(item.file)) item.file = remap.get(item.file);
    };
    const sl = state.slots || {};
    fix(sl.first); fix(sl.last);
    (sl.images || []).forEach(fix);
    (sl.videos || []).forEach(fix);
    (sl.audios || []).forEach(fix);
    return { state, isPack: true };
  }

  /* Same dialog, several files at once - importing a finished film one shot
   * at a time was the tedious part. */
  async function pickFilesForOpen() {
    if (canOpenPicker()) {
      try {
        const hs = await withPicker(() => window.showOpenFilePicker({
          multiple: true,
          types: [{ description: "H3 Studio preset or pack",
                    accept: { "application/json": [".json"], "application/zip": [".h3pack", ".h3projpack", ".zip"] } }],
        }));
        const out = [];
        for (const h of hs) out.push(await h.getFile());
        return out;
      } catch (e) {
        if (e && e.name === "AbortError") return [];
        markPickerBroken(e, "open");
      }
    }
    return (await pickFile(".json,.h3pack,.h3projpack,.zip", true)) || [];
  }

  async function doLoad(picked) {
    if (!picked) picked = await pickFileForOpen();
    if (!picked) return;
    const { file, handle } = picked;
    busy("loading\u2026");
    try {
      const { state, isPack } = await stateFromFile(file);
      load(JSON.stringify(state));
      fileHandle = handle; fileIsPack = isPack; fileLabel = file.name;
      commit();
    } catch (e) {
      alert("H3 Studio: could not load \u2014 " + e);
    } finally { busy(null); }
  }

  function paintPresetName() {
    const isFl = st.mode === "fl2va";
    const badge = `<span class="gcast-badge ${isFl ? "fl" : "ref"}">${isFl ? "FL" : "REF"}</span>`;
    /* Save / Save as / Save packed always write THIS SHOT, never the project.
     * With a project open that is easy to forget, so the bar names the shot
     * those buttons would write. */
    const p = (node.properties && node.properties.gcast_project) || null;
    const cur = (p && Array.isArray(p.shots) && p.idx >= 0) ? p.shots[p.idx] : null;
    let shot = "";
    if (cur) {
      shot = ` <span class="shot">clip ${p.idx + 1}/${p.shots.length}</span>`;
      const nm = (cur.name || "").trim();
      if (nm) shot += ` <span class="sep">\u00b7</span><span class="shotname">${esc(nm)}</span>`;
      const pn = (p.name || "").trim();
      if (pn) shot += ` <span class="sep">\u00b7</span><span class="projname">${esc(pn)}</span>`;
    }
    /* Save writes the PROJECT file when the project has more than one clip
       (same test as the Save button), so the bar names that file. It used to
       read fileLabel - the single-clip file - which a project save never
       sets, so a saved project always read "unsaved". The name is also kept
       in the project itself, so it survives reopening the workflow. */
    const many = !!(p && Array.isArray(p.shots) && p.shots.length > 1);
    const label = many ? (projLabel || (p && p.file) || "") : fileLabel;
    nameLabel.innerHTML = (label
      ? `${badge} ${esc(label)}`
      : `${badge} <span class="dirty">unsaved</span>`) + shot;
    /* Repaint the Project button from the same place. It used to be painted
       only by the actions that CHANGE the project, so a workflow reloaded with
       a project already in it came up reading plain "Project" with the
       steppers and "all clips" dead - the state was there, nothing had asked
       the button to look at it. */
    paintShotsBtn();
  }

  /* ---- shots: several shots in one project --------------------------
   *
   * A film is a list of shots that mostly share their references, so a file
   * per shot loses the relationship and repeats the work. A project holds
   * the shot states together.
   *
   * The top bar drives BOTH. Save / Save as / Save packed write the project
   * when one is open and the single clip when it is not; Load looks inside
   * the file and routes it. Every existing .h3.json and .h3pack still loads
   * exactly as before - the formats did not change, only which button
   * reaches them. Alt on a save forces the single-clip form, so one clip can
   * still be pulled out of an open project.
   *
   * Shots live in node.properties, which LiteGraph serialises with the
   * workflow. A project therefore survives a browser reload without ever
   * being written to disk -- the file is for moving it somewhere else, not
   * for not losing it.
   *
   * Media is referenced by filename, as in .h3.json. There is no packed
   * project yet: the files have to still be in ComfyUI's input folder.
   */

  const clone = (o) => JSON.parse(JSON.stringify(o));
  const uid = () => Math.random().toString(36).slice(2, 9);
  let shotsOpen = false;
  let shotsFocus = -1;

  function proj() {
    node.properties = node.properties || {};
    const p = node.properties.gcast_project;
    if (!p || !Array.isArray(p.shots)) {
      node.properties.gcast_project = { name: "", shots: [], idx: -1 };
    }
    const P = node.properties.gcast_project;
    /* Once, on the first project this build sees that predates links. The
       marker is only ever written once a project HAS clips - LiteGraph merges
       saved properties over the fresh ones on load, so a marker written to an
       empty node before configure() would survive onto an old workflow and
       stop it ever being migrated. */
    if (!node.properties.gcast_links && P.shots.length) migrateLinks(P);
    return P;
  }

  /* ================================================================ links
   *
   * A link lives on the LATER clip: shots[i].link means "clip i continues
   * from clip i-1". That is the clip whose CONTINUE FROM gets filled, so the
   * flag sits where it is consumed, and clip 0 can never carry one.
   *
   * The link is the only thing that decides chaining now. The old project-wide
   * chained / separate dropdown is gone - two sources of truth for the same
   * decision is how a run ends up chaining something you did not link.
   *
   * A link describes two specific clips being next to each other. Anything
   * that changes a clip's predecessor - a move, a delete - breaks the link on
   * that clip, and with it the CONTINUE FROM the link was filling.
   */

  /* Evidence, not the old dropdown. A clip that already holds a CONTINUE FROM
     file was continued from something - by a chained run, or by hand with
     `last render` - so that is the clip that gets linked. The dropdown cannot
     tell you that: it defaulted to chained, so an untouched one would link
     every clip of a project that was never chain-rendered at all. */
  function inferLinks(shots) {
    shots.forEach((s, k) => {
      if (!s) return;
      const c = s.state && s.state.cont;
      s.link = k > 0 && !!(c && c.file);
    });
  }

  function migrateLinks(P) {
    const props = node.properties;
    inferLinks(P.shots);
    /* The look bit used to be remembered per mode. Keep what was set for the
       mode this node was actually on; it now applies to unlinked clips only. */
    if (props.gcast_run_look === undefined) {
      const mode = props.gcast_run_mode || "continue";
      const v = mode === "continue" ? props.gcast_run_look_continue
                                    : props.gcast_run_look_separate;
      /* an explicit off is kept; anything never set takes the new default */
      props.gcast_run_look = mode === "carry" ? true : v !== false;
    }
    delete props.gcast_run_mode;
    delete props.gcast_run_look_continue;
    delete props.gcast_run_look_separate;
    props.gcast_links = 1;
    const n = P.shots.filter((s) => s && s.link).length;
    console.log(`[H3 Studio] links: migrated this project, ${n} link${n === 1 ? "" : "s"} `
              + "from clips that already held a CONTINUE FROM");
  }

  /* Map of clip object -> the clip object before it, taken BEFORE a list
     operation so heal can tell which clips got a new neighbour. By object, not
     index: after a move every index past the move is different, but most
     clips still sit behind the same clip they did before. */
  function linkPreds(p) {
    const m = new Map();
    p.shots.forEach((s, k) => m.set(s, k > 0 ? p.shots[k - 1] : null));
    return m;
  }

  function healLinks(p, before) {
    p.shots.forEach((s, k) => {
      if (!s || !s.link) return;
      const pred = k > 0 ? p.shots[k - 1] : null;
      if (pred && before && before.get(s) === pred) return;
      s.link = false;
      dropContinuation(k);
      console.log(`[H3 Studio] links: ${shotLabel(s, k)} has a new neighbour, unlinked`);
    });
  }

  /* The link OWNS the CONTINUE FROM slot and the seam reference beside it:
     the run fills them, so when the link goes they go with it. Left in place,
     an unlinked clip would quietly go on continuing from a render it is no
     longer attached to. Nothing is lost - relink it and the next render fills
     both again from the neighbour's last render. */
  function dropContinuation(i) {
    const p = proj();
    const sh = p.shots[i];
    if (!sh) return;
    const live = i === p.idx;
    const s = live ? st : sh.state;
    if (!s) return;
    if (s.cont && typeof s.cont === "object") clearSlot(s.cont);
    const vids = (s.slots && s.slots.videos) || [];
    const seam = vids[SEAM_REF_SLOT];
    if (seam && seam.seam) clearSlot(seam);
    if (live) { render(); stash(); }
  }

  function toggleLink(i) {
    if (run) return;                      // the run owns the slots it is filling
    const p = proj();
    const sh = p.shots[i];
    if (!sh || i < 1) return;
    sh.link = !sh.link;
    if (!sh.link) dropContinuation(i);
    linkAnchor = i;
    commit();
    tlSig = "";                           // force the strip to rebuild
    paintTimeline(); renderShots();
  }

  /* Shift-click on a link: every seam from the last one clicked to this
     one takes the state that last click gave it, so click the first seam,
     Shift-click the last, and the whole run is linked (or unlinked). */
  let linkAnchor = -1;
  function rangeLink(i) {
    if (run) return;
    const p = proj();
    const a = p.shots[linkAnchor];
    if (linkAnchor < 1 || !a || linkAnchor === i) { toggleLink(i); return; }
    const on = !!a.link;
    const lo = Math.min(linkAnchor, i), hi = Math.max(linkAnchor, i);
    for (let j = Math.max(1, lo); j <= hi; j++) {
      const sh = p.shots[j];
      if (!sh || !!sh.link === on) continue;
      sh.link = on;
      if (!on) dropContinuation(j);
    }
    commit();
    tlSig = "";
    paintTimeline(); renderShots();
  }

  /* ---- previous state: the .bak, kept in the workflow ----------------
   *
   * There is exactly ONE copy of a project, in node.properties. New, Open,
   * Import and Delete each rewrite that copy, and the file on disk is only
   * as recent as the last time Save was pressed. So before anything that
   * rewrites the list, the current one is put aside in a second property
   * and the panel's Revert button comes alive.
   *
   * Kept in properties rather than written next to the project file on
   * purpose: a file handle can only rewrite the file it points at, so a
   * sibling .bak needs a DIRECTORY handle - and where the File System
   * Access API is missing there is no dialog at all and saves land in the
   * downloads folder. Properties work everywhere and survive a reload.
   *
   * ONE level deep: this is a .bak, not an undo stack. A backup of a
   * backup is not worth the workflow bytes.
   *
   * Deliberately NOT taken on the autosave that fires when you switch
   * clip. That runs constantly while browsing, so the stored state would
   * almost always be "the same project, one clip ago" - useless as a
   * safety net, and it would flush out a snapshot worth having.
   */
  function projSnapshot() {
    const p = node.properties && node.properties.gcast_project;
    if (!p || !Array.isArray(p.shots) || !p.shots.length) return null;
    return { name: p.name || "", idx: p.idx, shots: clone(p.shots) };
  }

  function snapProject(why) {
    const snap = projSnapshot();
    if (!snap) return;                     // an empty project has nothing to lose
    node.properties.gcast_project_prev = {
      why: why || "", at: Date.now(),
      name: snap.name, idx: snap.idx, shots: snap.shots,
    };
  }

  function prevProject() {
    const b = node.properties && node.properties.gcast_project_prev;
    return (b && Array.isArray(b.shots) && b.shots.length) ? b : null;
  }

  function agoText(ms) {
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 60) return "a moment ago";
    const m = Math.round(s / 60);
    if (m < 60) return m + " min ago";
    const h = Math.round(m / 60);
    return h < 24 ? h + " h ago" : Math.round(h / 24) + " d ago";
  }

  function prevWhen(b) {
    return agoText(b.at) + (b.why ? " (" + b.why + ")" : "");
  }

  /* Revert SWAPS the two, so a mis-click on Revert is itself revertible. */
  function revertProject() {
    const b = prevProject();
    if (!b) return;
    const n = b.shots.length;
    if (!confirm(
          `Go back to the project as it was ${prevWhen(b)}?\n\n` +
          `${n} clip${n > 1 ? "s" : ""}. The project you have now is kept as the previous ` +
          `state, so pressing Revert again brings it back.`)) return;
    stash();
    const now = projSnapshot();
    const keepSong = node.properties.gcast_project && node.properties.gcast_project.song;
    node.properties.gcast_project = { name: b.name || "", idx: b.idx, shots: clone(b.shots) };
    /* The song is a project setting, not part of the clip list the snapshot
       holds - Revert puts the clips back and leaves the track where it is. */
    if (keepSong) node.properties.gcast_project.song = keepSong;
    if (now) {
      node.properties.gcast_project_prev = {
        why: "before Revert", at: Date.now(),
        name: now.name, idx: now.idx, shots: now.shots,
      };
    } else {
      delete node.properties.gcast_project_prev;
    }
    const p = proj();
    p.idx = p.shots.length ? Math.min(Math.max(0, +p.idx || 0), p.shots.length - 1) : -1;
    if (p.idx >= 0) load(JSON.stringify(p.shots[p.idx].state));
    commit(); paintShotsBtn(); paintPresetName(); renderShots();
  }

  /* Autosave. The shot being left is written back before anything else
   * happens, so browsing the list can never cost an edit. */
  function stash() {
    const p = proj();
    if (p.idx >= 0 && p.shots[p.idx]) p.shots[p.idx].state = clone(st);
  }

  /* Vocabulary, kept straight on purpose: a CLIP is one generation, and a clip
   * can contain several SHOTS - the [Shot N] markers the model cuts on. The
   * project list talks about clips; the timeline strip talks about shots.
   * Internals and the file format still say "shots" so old projects load. */
  const shotLabel = (s, i) => s.name || `Clip ${i + 1}`;

  function shotThumb(state) {
    const sl = (state && state.slots) || {};
    const cand = [sl.first, sl.last].concat(sl.images || [], sl.videos || []);
    const hit = cand.find((x) => x && x.file);
    return hit ? hit.file : null;
  }

  function paintShotsBtn() {
    const p = proj();
    bShotsLbl.replaceChildren(el("span", "pname", String(p.name || "").trim() || "Project"));
    if (p.shots.length) bShotsLbl.append(` ${p.idx >= 0 ? p.idx + 1 : "-"}/${p.shots.length}`);
    /* Always on screen, dimmed when there is nowhere to go. They were hidden
       below two clips at first, which made "where are my arrows" and "this
       file did not load" look identical - not worth the tidiness. */
    const canStep = p.shots.length > 1 && p.idx >= 0;
    bPrev.disabled = !canStep || p.idx <= 0;
    bNext.disabled = !canStep || p.idx >= p.shots.length - 1;
    bAllRes.disabled = p.shots.length < 2;
    /* The buttons look identical either way, so the tooltip is the only thing
     * telling you whether Save is about to write one clip or the whole film. */
    const many = p.shots.length > 1;
    const alt = "  (Alt: this clip only)";
    bSave.title = many ? "Save the project" + alt : "Save this clip";
    bSaveAs.title = many ? "Save the project to a new file" + alt
                         : "Save this clip to a new file";
    bPack.title = many ? "Pack the whole project with its media into one zip" + alt
                       : "Pack this clip with its media into one file";
    bLoad.title = "Open a clip or a project \u2014 either file works";
    paintIdBanner();
    paintTimeline();
  }

  /* ================================================ project timeline ==
   *
   * The film across the top of the node. It is a VIEW over the project, not
   * a second copy of it: every block is drawn from p.shots on each paint and
   * every edit goes through the same functions the panel list uses, so the
   * two can never disagree.
   *
   * It is NOT an editor. A clip's length comes off the 17k+5 ladder, so a
   * block cannot be dragged to an arbitrary duration the way a real NLE
   * would suggest - which is exactly the expectation to design against.
   */
  const TL_TICKS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
  const TL_ZOOM_MAX = 40;
  let tlZoom = 1;             // 1 = the whole project fits the node
  let tlPan = 0;              // px scrolled from the left
  let tlPanTo = 0;            // where the wheel wants it; tlPan eases to this
  let tlPanRaf = 0;
  let tlLay = null;           // last layout: { pps, width, view, blocks }
  let tlDragEnd = 0;          // timestamp, so a release does not read as a click
  let tlSig = "";             // what the blocks currently on screen represent

  const tlSecs = (state) =>
    Math.max(0.001, (alignFrames((state && state.length) || 56) - 1) / FPS);

  /* The clip you are editing is read from the LIVE state, not from its saved
   * copy in the project. shots[i].state is only rewritten when you switch
   * away, so changing the length used to do nothing to the strip until you
   * selected another clip and came back. */
  const tlShotSecs = (sh, i) => tlSecs(i === proj().idx ? st : sh.state);

  /* Colour follows the CLIP, not its position. Keying it off the index meant
   * every block repainted a different colour the moment anything moved -
   * including the one under the pointer, mid-drag. A clip you are dragging
   * has to stay the same colour or there is nothing to follow.
   *
   * An explicit sh.colour wins over the hash. Only a value that is actually
   * in the palette is honoured, so a hand-edited or older project file can
   * never put an arbitrary colour into the strip. */
  function tlColour(sh, i) {
    if (sh && sh.colour && SHOT_COLOURS.indexOf(sh.colour) >= 0) return sh.colour;
    const key = (sh && sh.id) || ("i" + i);
    let h = 0;
    for (let n = 0; n < key.length; n++) h = (h * 31 + key.charCodeAt(n)) >>> 0;
    return SHOT_COLOURS[h % SHOT_COLOURS.length];
  }

  /* The canvas zoom is a CSS transform, so getBoundingClientRect() and
   * clientX come back SCALED while tlPan, block x and block w are all layout
   * pixels. Every screen-space delta has to be divided by this before it
   * touches the strip's own coordinates, or a drag is only correct at 1:1 -
   * which is exactly how it behaved: fine zoomed in, off everywhere else.
   * offsetWidth is the unscaled twin of rect.width, so their ratio IS the
   * zoom, whatever the frontend is doing to get it. */
  function tlScale() {
    const w = tlView.offsetWidth;
    if (!w) return 1;
    const r = tlView.getBoundingClientRect().width / w;
    return r > 0.01 && r < 100 ? r : 1;
  }

  const tlTime = (t) => {
    const m = Math.floor(t / 60), sec = Math.round(t % 60);
    return sec === 60 ? (m + 1) + ":00" : m + ":" + String(sec).padStart(2, "0");
  };

  /* Pixels per second: fit the whole film if it can, otherwise wide enough
   * that the SHORTEST clip still holds a label, and pan for the rest. Fitting
   * unconditionally would turn a 2s clip in a 4min project into three pixels. */
  function tlLayout() {
    const p = proj();
    const view = tlView.clientWidth || 0;
    if (!view) { tlLay = null; return null; }
    /* No project yet: the screen itself is Clip 1. Nothing is stored for it -
       the block is drawn from the live state, and + makes it a real project. */
    const virtual = !p.shots.length;
    const secs = virtual ? [tlSecs(st)] : p.shots.map(tlShotSecs);
    const total = secs.reduce((a, b) => a + b, 0) || 1;
    /* Straight proportion, times the zoom. It used to be
     *   max(fit, MIN_WIDTH / shortestClip)
     * so that a short clip stayed clickable - which meant the SHORTEST clip
     * set the scale for the whole film, and editing its length resized every
     * other block on the strip. That crutch existed because there was no
     * zoom. There is now, so the ruler and the blocks can just agree. */
    const pps = (view / total) * tlZoom;
    let x = 0;
    const blocks = secs.map((sec, i) => {
      const b = { i, x, w: sec * pps, sec };
      x += b.w;
      return b;
    });
    const width = x;
    tlPan = Math.max(0, Math.min(tlPan, Math.max(0, width - view)));
    tlPanTo = Math.max(0, Math.min(tlPanTo, Math.max(0, width - view)));
    tlLay = { pps, width, view, total, blocks, virtual };
    return tlLay;
  }

  /* Zoom about a fixed point: whatever second sits under `anchor` (a layout-
   * space x inside the view) is still under it afterwards. Zooming about the
   * left edge instead makes the strip feel like it is running away. */
  function tlSetZoom(z, anchor) {
    const L = tlLay;
    const nz = Math.max(1, Math.min(TL_ZOOM_MAX, z));
    if (!L || Math.abs(nz - tlZoom) < 1e-6) return;
    const t = (tlPan + anchor) / L.pps;          // seconds under the anchor
    tlZoom = nz;
    const nl = tlLayout();
    if (nl) tlPanNow(Math.max(0, Math.min(t * nl.pps - anchor,
                                          Math.max(0, nl.width - nl.view))));
    paintTimeline();
    paintTlTools();
  }

  function paintTlTools() {
    tlZoomOut.disabled = tlZoom <= 1.0001;
    tlZoomIn.disabled = tlZoom >= TL_ZOOM_MAX - 1e-6;
    tlFit.disabled = tlZoom <= 1.0001 && tlPan === 0;
    tlDel.disabled = proj().shots.length < 2;
  }

  tlZoomOut.onclick = (e) => { e.stopPropagation();
    tlSetZoom(tlZoom / 1.6, (tlLay ? tlLay.view : 0) / 2); };
  tlZoomIn.onclick = (e) => { e.stopPropagation();
    tlSetZoom(tlZoom * 1.6, (tlLay ? tlLay.view : 0) / 2); };
  tlFit.onclick = (e) => { e.stopPropagation();
    tlZoom = 1; tlPanNow(0); paintTimeline(); paintTlTools(); };
  tlAdd.onclick = (e) => { e.stopPropagation(); addShot(false); };
  tlDel.onclick = (e) => { e.stopPropagation();
    const p = proj(); if (p.idx >= 0) delShot(p.idx); };

  /* Wheel panning glides instead of teleporting.
   *
   * Applying a notch in one frame moves the strip 90px between two paints,
   * which reads as jumping from position to position rather than scrolling -
   * there is nothing in between for the eye to follow. Notches accumulate
   * into a target and the strip runs to it over a few frames instead.
   *
   * 0.32 a frame is a little over 4 frames to cover 90% of the distance:
   * quick enough that it never feels like waiting, continuous enough to read
   * as motion. Every other way of moving the strip - drag, zoom, fit - sets
   * the target to wherever it just went, so nothing fights the glide. */
  function tlGlide() {
    tlPanRaf = 0;
    const d = tlPanTo - tlPan;
    if (Math.abs(d) < 0.5) { tlPan = tlPanTo; paintTimeline(); return; }
    tlPan += d * 0.32;
    paintTimeline();
    tlPanRaf = requestAnimationFrame(tlGlide);
  }

  /* Anything that moves the strip directly calls this, so a glide in flight
   * does not drag it back to where the wheel was heading. */
  function tlPanNow(v) {
    tlPan = v;
    tlPanTo = v;
    if (tlPanRaf) { cancelAnimationFrame(tlPanRaf); tlPanRaf = 0; }
  }

  function paintTimeline() {
    const p = proj();
    /* Always shown, project or not, so the timeline and its + are where you
     * expect them from the first second. Without a project the screen is drawn
     * as a single Clip 1 (see tlLayout). */
    tl.classList.toggle("off", false);

    const L = tlLayout();
    if (!L) return;             // no width yet; the ResizeObserver will call back

    tlStrip.style.left = (-tlPan) + "px";
    paintRule(L);
    if (!L.virtual) latentsCheck(p);

    if (L.virtual) {
      const vsig = ["V", Math.round(L.pps * 100), Math.round(L.view), Math.round(L.total * 100)].join("/");
      if (vsig === tlSig && tlStrip.children.length) return;
      tlSig = vsig;
      tlStrip.style.width = L.width + "px";
      tlStrip.replaceChildren();
      const b = L.blocks[0];
      const vsh = { id: "", name: "" };
      /* .virtual keeps every block handler (select, drag, rename, colour,
         skip) off it: there is no stored clip behind it to act on. */
      const d = el("div", "clip on virtual");
      d.style.left = b.x + "px";
      d.style.width = Math.max(3, b.w - 2) + "px";
      const c = tlColour(vsh, 0);
      d.style.setProperty("--c", c);
      d.style.setProperty("--cg", c + "5c");
      d.style.setProperty("--cw", c + "24");
      d.style.setProperty("--cgs", c + "b0");   // selected: same colour, louder
      d.style.setProperty("--cws", c + "5e");
      d.style.setProperty("--cfs", c + "26");
      d.title = shotLabel(vsh, 0) + " \u2014 " + fmtSecs(b.sec)
              + "  \u2014 the current setup. + adds a second clip and starts a project.";
      d.append(el("div", "nm", shotLabel(vsh, 0)));
      if (b.w >= 74) d.append(el("div", "du", fmtSecs(b.sec)));
      tlStrip.append(d);
      return;
    }

    /* Rebuild the blocks only when they would come out different.
     *
     * Repainting unconditionally meant any stray call - a hover that nudged a
     * layout, a resize callback - tore down every block and built it again,
     * which is the flicker. It also made auto-panning during a drag
     * impossible: the rebuild threw away the very element being held.
     *
     * Panning is deliberately NOT in the signature; it only moves the strip,
     * which happened above. */
    const p2 = proj();
    const sig = [Math.round(L.pps * 100), Math.round(L.view), p.idx,
                 p2.shots.map((sh, i) => (sh.id || i) + ":" + shotLabel(sh, i)
                   + ":" + Math.round(tlSecs(sh.state) * 100)
                   + (sh.off ? ":off" : "")
                   + (sh.link ? ":L" : "")
                   + (sh.colour ? ":" + sh.colour : "")
                   + ":" + latCode(sh)).join("|")].join("/");
    if (sig === tlSig && tlStrip.children.length) return;
    tlSig = sig;
    tlStrip.style.width = L.width + "px";
    tlStrip.replaceChildren();
    L.blocks.forEach((b) => {
      const sh = p.shots[b.i];
      const d = el("div", "clip" + (b.i === p.idx ? " on" : ""));
      /* A linked pair closes the 2px gap, so the run reads as one object */
      const lp = b.i > 0 && !!sh.link;
      const nx = p.shots[b.i + 1];
      const ln = !!(nx && nx.link);
      d.style.left = b.x + "px";
      d.style.width = Math.max(3, b.w - (ln ? 0 : 2)) + "px";
      if (lp) d.classList.add("lp");
      if (ln) d.classList.add("ln");
      if (lp || ln) d.classList.add("lk");
      const c = tlColour(sh, b.i);
      d.style.setProperty("--c", c);            // solid edge down the left
      d.style.setProperty("--cg", c + "5c");    // bloom hugging that edge
      d.style.setProperty("--cw", c + "24");    // wash, fades out to the right
      d.style.setProperty("--cgs", c + "b0");   // selected: same colour, louder
      d.style.setProperty("--cws", c + "5e");
      d.style.setProperty("--cfs", c + "26");
      d.dataset.clip = String(b.i);
      /* The hover names the current state as well as the action, so it reads
         the same whichever way the clip is set: you should not have to work
         out from a grey block what Alt-click is about to do. */
      d.title = shotLabel(sh, b.i) + " \u2014 " + fmtSecs(b.sec)
              + (lp ? "  \u2014 continues from " + shotLabel(p.shots[b.i - 1], b.i - 1) : "")
              + (sh.off
                  ? "  \u2014 SKIPPED, Render passes over it"
                  : "  \u2014 included in Render")
              + "  (double-click to rename, right-click for colour, Alt-click to "
              + (sh.off ? "include" : "skip") + ")";
      if (sh.lastOut && sh.lastOut.name) {
        const ls = latOf(sh);
        d.title += "\nLatent: " + (!ls ? "checking\u2026"
          : ls.full ? "full (.h3full) \u2014 can be upscaled"
          : ls.tail ? "tail only (.h3latent) \u2014 latent hold works, no upscale"
          : "none saved");
        if (sh.lastOut.pick) d.title += "\nTake: picked by hand (right-click \u2192 Takes)";
        if (ls && ls.up_found) d.title += "\nUpscale: " + (ls.up_tail
          ? "tail latent saved \u2014 the next clip's upscale holds its seam on it"
          : "no tail latent \u2014 the next clip's seam will be a pixel join");
      }
      if (b.w < 24) d.classList.add("tiny");
      if (sh.off) d.classList.add("off");
      /* 46px is where a 13px dot plus the padding still leaves room for a
         couple of characters of name. Under that the block keeps its grey but
         loses the control. */
      if (b.w >= 46) {
        const sk = el("button", "sk", sh.off ? "\u25CB" : "\u25CF");
        sk.title = sh.off
          ? "Skipped \u2014 Render will pass over this clip. Click to include it."
          : "Included in Render. Click to skip it.";
        sk.onclick = (ev) => { ev.stopPropagation(); toggleSkip(b.i); };
        d.classList.add("hasdot");
        d.append(sk);
      }
      d.append(el("div", "nm", shotLabel(sh, b.i)));
      /* the duration is dropped rather than squeezed when the block is too
       * narrow to hold both -- a clipped number is worse than no number */
      if (b.w >= 74) d.append(el("div", "du", fmtSecs(b.sec)));
      tlStrip.append(d);
    });

    /* One control per seam, appended after the blocks so it stacks above
       both. Needs a few pixels of block either side of it or it covers the
       labels it sits between - below that the run still shows as joined, and
       zooming in brings the control back. */
    L.blocks.forEach((b) => {
      if (b.i < 1) return;
      const prev = L.blocks[b.i - 1];
      if (Math.min(prev.w, b.w) < 30) return;
      const sh = p.shots[b.i];
      const on = !!sh.link;
      const k = el("button", "lnk" + (on ? " on" : ""));
      k.type = "button";
      k.dataset.link = String(b.i);
      k.style.left = (b.x - 1) + "px";
      k.innerHTML = '<svg viewBox="0 0 12 12">'
        + '<path d="M5 7 7 5"/>'
        + '<path d="M4.4 5.6 3.2 6.8a1.9 1.9 0 0 0 2.7 2.7l1.2-1.2"/>'
        + '<path d="M7.6 6.4l1.2-1.2a1.9 1.9 0 0 0-2.7-2.7L4.9 3.7"/>'
        + "</svg>";
      const a = shotLabel(p.shots[b.i - 1], b.i - 1), z = shotLabel(sh, b.i);
      k.title = on
        ? `${z} continues from ${a}: Render fills its CONTINUE FROM with the tail `
          + `of ${a}'s last render. Click to unlink \u2014 that CONTINUE FROM is cleared.`
        : `Link: ${z} continues from ${a}, as one take.`;
      k.title += " Shift-click to set every link from the last one clicked to this one.";
      k.onclick = (ev) => {
        ev.stopPropagation();
        if (ev.shiftKey) rangeLink(b.i); else toggleLink(b.i);
      };
      tlStrip.append(k);
    });
  }

  /* Ruler: adaptive step, so a 12s project ticks every second and a four
   * minute one every thirty without either turning into a grey bar. Redrawn
   * on every pan, unlike the blocks, because which ticks are visible is
   * exactly what panning changes. */
  function paintRule(L) {
    let step = TL_TICKS[TL_TICKS.length - 1];
    for (const cand of TL_TICKS) { if (cand * L.pps >= 46) { step = cand; break; } }
    tlRule.replaceChildren();
    /* latent band first, so the ticks draw over it */
    let latAny = false;
    if (!L.virtual && Array.isArray(L.blocks)) {
      const pj = proj();
      const tailSecs = 39 / FPS;      // 12 latent frames: what a .h3latent holds
      L.blocks.forEach((b) => {
        const s = pj && pj.shots ? latOf(pj.shots[b.i]) : null;
        if (!s || (!s.full && !s.tail)) return;
        let x0 = b.x, w = Math.max(3, b.w - 2);
        if (!s.full) {
          const tw = Math.max(6, Math.min(w, tailSecs * L.pps));
          x0 = b.x + w - tw; w = tw;
        }
        const left = x0 - tlPan;
        if (left + w < 0 || left > L.view) return;
        const band = el("div", "lat " + (s.full ? "full" : "tail"));
        band.style.left = left + "px";
        band.style.width = w + "px";
        tlRule.append(band);
        latAny = true;
      });
      /* The UPSCALE's tail, above the draft band, in the refine orange: the
         latent the next clip's upscale holds its seam on. Shown in upscale
         mode, or always if Settings says so. */
      /* read raw: settings() can still be in its dead zone on the first paint */
      if (upscaleOn() || !!((node.properties || {}).gcast_settings || {}).bandUp) {
        L.blocks.forEach((b) => {
          const s = pj && pj.shots ? latOf(pj.shots[b.i]) : null;
          if (!s || !s.up_found) return;
          const w0 = Math.max(3, b.w - 2);
          const tw = Math.max(6, Math.min(w0, tailSecs * L.pps));
          const left = b.x + w0 - tw - tlPan;
          if (left + tw < 0 || left > L.view) return;
          const band = el("div", "lat up" + (s.up_tail ? "" : " none"));
          band.style.left = left + "px";
          band.style.width = tw + "px";
          tlRule.append(band);
          latAny = true;
        });
      }
    }
    const first = Math.floor(tlPan / L.pps / step) * step;
    const last = (tlPan + L.view) / L.pps;
    for (let t = first; t <= last; t += step) {
      const x = t * L.pps - tlPan;
      if (x < 0 || x > L.view) continue;
      const maj = Math.abs((t / step) % 5) < 1e-6;
      const tick = el("div", "t" + (maj ? " maj" : ""));
      tick.style.left = x + "px";
      tlRule.append(tick);
      /* a label near the right edge would hang off it */
      if (maj && t > 0 && x < L.view - 34) {
        const lb = el("div", "lbl", tlTime(t));
        lb.style.left = x + "px";
        tlRule.append(lb);
      }
    }
    /* names the band, only when there is one to name */
    if (latAny) {
      const lb = el("div", "latlbl", "latent");
      lb.title = "Pink band: a saved latent beside the clip's draft. Full width = .h3full "
               + "(can be upscaled), short band at the end = tail only (.h3latent).";
      tlRule.append(lb);
    }
    const canPan = L.width > L.view + 1;
    tlView.classList.toggle("pannable", canPan);
    tlRule.classList.toggle("pannable", canPan);
    paintTlTools();
  }

  /* Where a drop lands, as an index in the list WITHOUT the dragged clip.
   *
   * Measuring against the full layout was the off-by-one: the block you are
   * holding was still occupying its own width, so every midpoint past it sat
   * one block too far right. Taking it out first makes the arithmetic the
   * same as the array operation that follows - splice it out, splice it in.
   */
  function tlDropPos(px, from) {
    if (!tlLay) return 0;
    const rest = tlLay.blocks.filter((b) => b.i !== from);
    let x = 0;
    for (let k = 0; k < rest.length; k++) {
      if (px < x + rest[k].w / 2) return k;
      x += rest[k].w;
    }
    return rest.length;
  }

  /* Where every block WOULD sit if the drag were dropped now, so they can be
   * slid there live. Same splice pair as the real move, so what you see while
   * dragging is exactly what you get. */
  function tlPreview(from, to) {
    const order = tlLay.blocks.map((b) => b.i);
    const [it] = order.splice(from, 1);
    order.splice(to, 0, it);
    const pos = {};
    let x = 0;
    order.forEach((i) => { pos[i] = x; x += tlLay.blocks[i].w; });
    return pos;
  }

  /* Arbitrary-distance move. moveShot() steps by one and is what the panel's
   * arrows use; this is the same bookkeeping for a drag across the strip.
   * `to` is an index in the list with `from` already removed. */
  function reorderShot(from, to) {
    const p = proj();
    if (to < 0 || to > p.shots.length - 1) { paintTimeline(); return; }
    const cur = p.idx >= 0 ? p.shots[p.idx] : null;
    const before = linkPreds(p);
    const [it] = p.shots.splice(from, 1);
    p.shots.splice(to, 0, it);
    /* follow the OBJECT, not the index: whichever clip was on screen stays on
     * screen, wherever the move put it */
    if (cur) p.idx = p.shots.indexOf(cur);
    shotsFocus = p.idx;
    healLinks(p, before);
    commit(); paintShotsBtn(); paintPresetName(); renderShots();
  }

  /* Pointer-based, not HTML5 drag: the panel swallows file drags whole to
   * route a near-miss, and a native drag started inside it races that handler.
   * Same capture-phase pattern as the trim handles and the image rack --
   * LiteGraph eats the move stream from anything less. */
  /* Grab-scroll. Bound to the MIDDLE button as well as an empty-track left
   * drag, so a long film can be scrubbed without hunting for a gap between
   * blocks. Middle needs its default killed in two places or the browser
   * opens its own autoscroll ring over the node. */
  function tlStartPan(e) {
    const L = tlLay;
    if (!L || L.width <= L.view + 1) return false;
    const x0 = e.clientX, pan0 = tlPan, k = tlScale();
    tlView.classList.add("panning");
    tlRule.classList.add("panning");
    /* Pointer capture as well as capture-phase document listeners: the trim
     * handles needed both before their drag stream survived LiteGraph, and a
     * middle-button drag is the same situation. */
    try { tlView.setPointerCapture(e.pointerId); } catch (_) {}
    const mv = (ev) => {
      tlPanNow(Math.max(0, Math.min(pan0 - (ev.clientX - x0) / k, L.width - L.view)));
      paintTimeline();
      ev.preventDefault(); ev.stopPropagation();
    };
    const up = (ev) => {
      window.removeEventListener("pointermove", mv, true);
      window.removeEventListener("pointerup", up, true);
      tlView.classList.remove("panning");
      tlRule.classList.remove("panning");
      tlDragEnd = Date.now();
      ev.stopPropagation();
    };
    window.addEventListener("pointermove", mv, true);
    window.addEventListener("pointerup", up, true);
    e.preventDefault(); e.stopPropagation();
    return true;
  }

  /* Chrome opens its autoscroll ring on the MOUSEDOWN default action.
   * preventDefault on pointerdown does not reach it - the ring appears, takes
   * the pointer stream, and the drag never arrives. This is the listener that
   * actually stops it, and auxclick stops the paste-on-middle-click that some
   * platforms fire on release. */
  const tlNoAuto = (e) => {
    if (e.button === 1) { e.preventDefault(); e.stopPropagation(); }
  };
  const tlNoAutoWin = (e) => {
    if (!tlView.contains(e.target) && !tlRule.contains(e.target)) return;
    tlNoAuto(e);
  };
  window.addEventListener("mousedown", tlNoAutoWin, true);
  window.addEventListener("auxclick", tlNoAutoWin, true);

  const tlRuleDown = (e) => {
    if (!tlRule.contains(e.target)) return;
    if (e.button !== 0 && e.button !== 1) return;
    tlStartPan(e);
  };
  window.addEventListener("pointerdown", tlRuleDown, true);

  /* Claimed at WINDOW CAPTURE, not on the element.
   *
   * The v2 frontend handles pointer input at window level and stops it there,
   * the same way it takes the wheel - proven in an event log, which is also
   * why the prompt box would not scroll. An element listener is simply never
   * reached, so the drag worked on v1 and did nothing on v2. Claiming the
   * event first, then stopping it, puts both frontends on one path.
   *
   * The containment test is what keeps this narrow: anything not inside the
   * strip is passed straight through untouched. */
  const tlDown = (e) => {
    if (!tlView.contains(e.target)) return;
    if (e.target.tagName === "INPUT") return;   // renaming; let the field have it
    /* A seam control: claimed like a block press so neither frontend starts a
       canvas drag, but not a drag or a pan itself - its own click does the work. */
    if (e.target.closest && e.target.closest(".lnk")) {
      if (e.button === 0) { e.preventDefault(); e.stopPropagation(); }
      return;
    }
    const L = tlLay;
    if (!L) return;

    /* middle anywhere, including on top of a block */
    if (e.button === 1) { tlStartPan(e); return; }
    if (e.button !== 0) return;

    const hit = e.target.closest ? e.target.closest(".clip:not(.virtual)") : null;
    if (!hit) { tlStartPan(e); return; }

    const from = Number(hit.dataset.clip);
    const x0 = e.clientX, y0 = e.clientY;
    let dragging = false, ghost = null, mark = null, target = from;
    let autoRaf = 0, lastEv = e;

    const place = (ev) => {
      const r = tlView.getBoundingClientRect();
      const px = (ev.clientX - r.left) / tlScale() + tlPan;
      const at = tlDropPos(px, from);

      /* slide every OTHER block to where it would end up. The one being
       * dragged is left where it was and dimmed, so the gap that opens is
       * the answer to "where does this go" rather than a line you have to
       * read against six saturated colours. */
      const pos = tlPreview(from, at);
      tlStrip.querySelectorAll(".clip").forEach((elm) => {
        const i = Number(elm.dataset.clip);
        if (i === from) return;
        elm.style.left = pos[i] + "px";
      });
      if (mark) mark.style.left = pos[from] + "px";

      if (ghost) {
        ghost.style.left = (ev.clientX + 12) + "px";
        ghost.style.top = (ev.clientY + 12) + "px";
      }
      return at;
    };

    /* Auto-pan at the edges.
     *
     * On a project too long to fit, the end of the film is off-screen - so
     * without this there is NO pointer position that means "put it last".
     * Holding near an edge scrolls the strip under the drag instead.
     *
     * Safe only because paintTimeline() now leaves the blocks alone when
     * nothing about them changed: a rebuild here would destroy the element
     * being dragged. */
    const EDGE = 46, SPEED = 13;
    const autoStep = () => {
      autoRaf = 0;
      if (!dragging || !tlLay) return;
      const r = tlView.getBoundingClientRect();
      let d = 0;
      if (lastEv.clientX < r.left + EDGE) d = -SPEED;
      else if (lastEv.clientX > r.right - EDGE) d = SPEED;
      if (d && tlLay.width > tlLay.view) {
        const was = tlPan;
        tlPanNow(Math.max(0, Math.min(tlPan + d, tlLay.width - tlLay.view)));
        if (tlPan !== was) { paintTimeline(); target = place(lastEv); }
      }
      autoRaf = requestAnimationFrame(autoStep);
    };

    const mv = (ev) => {
      if (!dragging) {
        /* 5px of slack, so a click that wobbles is still a click */
        if (Math.abs(ev.clientX - x0) < 5 && Math.abs(ev.clientY - y0) < 5) return;
        dragging = true;
        hit.classList.add("lifted", "nomove");   // the held block does not slide
        tlStrip.classList.add("dragging");
        mark = el("div", "drop");
        tlStrip.append(mark);
        /* the ghost lives on document.body, which carries none of the panel's
         * CSS variables -- so it is styled inline, and made transparent to
         * hit-testing or it would be the thing under the pointer */
        ghost = document.createElement("div");
        ghost.textContent = hit.querySelector(".nm").textContent;
        ghost.style.cssText =
          "position:fixed;z-index:99999;pointer-events:none;padding:4px 9px;"
          + "border-radius:6px;font:10px system-ui,sans-serif;color:#fff;"
          + "background:" + tlColour(proj().shots[from], from)
          + ";box-shadow:0 4px 14px rgba(0,0,0,.6)";
        document.body.append(ghost);
        autoRaf = requestAnimationFrame(autoStep);
      }
      lastEv = ev;
      target = place(ev);
      ev.preventDefault(); ev.stopPropagation();
    };
    const up = (ev) => {
      window.removeEventListener("pointermove", mv, true);
      window.removeEventListener("pointerup", up, true);
      if (autoRaf) cancelAnimationFrame(autoRaf);
      if (ghost) ghost.remove();
      if (mark) mark.remove();
      hit.classList.remove("lifted", "nomove");
      tlStrip.classList.remove("dragging");
      ev.stopPropagation();
      if (dragging) {
        tlDragEnd = Date.now();
        reorderShot(from, target);
      }
    };
    window.addEventListener("pointermove", mv, true);
    window.addEventListener("pointerup", up, true);
    e.preventDefault(); e.stopPropagation();
  };
  window.addEventListener("pointerdown", tlDown, true);

  tlView.addEventListener("click", (e) => {
    /* a release at the end of a drag arrives here as a click */
    if (Date.now() - tlDragEnd < 250) return;
    if (e.target.tagName === "INPUT") return;
    const hit = e.target.closest ? e.target.closest(".clip:not(.virtual)") : null;
    if (!hit) return;
    /* Alt is already "the other thing" everywhere else in this node (save,
       carry last, slot reorder), and a modifier cannot fire while you are
       typing in a prompt box -- which is why this is not a letter key. */
    if (e.altKey) { toggleSkip(Number(hit.dataset.clip)); return; }
    switchTo(Number(hit.dataset.clip));
  });

  /* Rename in place. Same contract as the panel list: blur or Enter commits,
   * Escape drops it. Typed into the block itself so there is no doubt about
   * which clip is being renamed. */
  tlView.addEventListener("dblclick", (e) => {
    const hit = e.target.closest ? e.target.closest(".clip:not(.virtual)") : null;
    if (!hit || hit.querySelector("input")) return;
    e.preventDefault(); e.stopPropagation();
    const i = Number(hit.dataset.clip);
    const sh = proj().shots[i];
    if (!sh) return;
    const nm = hit.querySelector(".nm");
    const inp = el("input");
    inp.type = "text";
    inp.value = sh.name || "";
    inp.placeholder = "Clip " + (i + 1);
    hit.classList.remove("tiny");        // room to type, however narrow it was
    if (nm) nm.replaceWith(inp); else hit.append(inp);
    inp.focus(); inp.select();
    let closed = false;
    const done = (keep) => {
      if (closed) return;
      closed = true;
      if (keep) { sh.name = inp.value.trim(); commit(); }
      tlSig = "";                        // force the strip to rebuild
      paintTimeline(); renderShots();
    };
    inp.onblur = () => done(true);
    inp.onkeydown = (ev) => {
      ev.stopPropagation();              // or the node's shortcuts eat it
      if (ev.key === "Enter") { ev.preventDefault(); done(true); }
      if (ev.key === "Escape") { ev.preventDefault(); done(false); }
    };
  });

  /* Right-click a block to set its colour. Follows the dropdown's contract
   * exactly, and for the same reasons: the popup lives on document.body (a
   * popup inside the node reflows the panel), it carries its own copy of the
   * mode dataset because it no longer inherits the panel's CSS variables, it
   * dismisses on capture-phase pointerUP never pointerdown, and swatches
   * commit on click. */
  let cpMenu = null, cpDismissing = false;

  /* Wheel over the palette scrolls the takes list. The frontend takes the
     wheel at window level, so the list is scrolled by hand, same as the
     project list. Anywhere else the wheel still closes the palette, so it
     never floats away from the block it belongs to while the canvas zooms. */
  function cpWheel(e) {
    if (cpMenu && cpMenu.contains(e.target)) {
      const list = cpMenu.querySelector(".tk");
      if (list && list.scrollHeight > list.clientHeight) list.scrollTop += e.deltaY;
      e.preventDefault(); e.stopPropagation();
      return;
    }
    if (tkpEl && tkpEl.contains(e.target)) return;   // scrolling inside a preview isn't a dismissal
    closeClipPalette();
  }
  function closeClipPalette() {
    cpDismissing = false;
    hideTakePreview();
    if (!cpMenu) return;
    cpMenu.remove();
    cpMenu = null;
    document.removeEventListener("pointerdown", cpOutside, true);
    document.removeEventListener("keydown", cpKey, true);
    window.removeEventListener("wheel", cpWheel, true);
  }
  function cpOutside(e) {
    if (!cpMenu || cpMenu.contains(e.target) || cpDismissing) return;
    if (tkpEl && tkpEl.contains(e.target)) return;   // preview panel: not an outside click
    cpDismissing = true;
    const done = () => {
      window.removeEventListener("pointerup", done, true);
      window.removeEventListener("pointercancel", done, true);
      cpDismissing = false;
      closeClipPalette();
    };
    window.addEventListener("pointerup", done, true);
    window.addEventListener("pointercancel", done, true);
  }
  function cpKey(e) {
    if (e.key === "Escape") { e.stopPropagation(); closeClipPalette(); }
  }

  function openClipPalette(i, x, y) {
    closeClipPalette();
    const sh = proj().shots[i];
    if (!sh) return;
    cpMenu = el("div", "gcast-cpal");
    cpMenu.dataset.mode = node?.h3ui?.mode
      || document.querySelector(".gcast")?.dataset.mode || "";

    const gridWrap = el("div", "sw");
    SHOT_COLOURS.forEach((c) => {
      const b = el("button", null);
      b.type = "button";
      b.style.background = c;
      b.title = c;
      if (sh.colour === c) b.classList.add("on");
      b.addEventListener("pointerdown", (ev) => ev.stopPropagation());
      b.addEventListener("click", (ev) => {
        ev.preventDefault(); ev.stopPropagation();
        closeClipPalette();
        setClipColour(i, c);
      });
      gridWrap.append(b);
    });
    cpMenu.append(gridWrap);

    /* Auto is not a seventh colour, it is the absence of a choice - back to
       the id hash, which is what an untouched clip has always used. */
    const auto = el("button", "auto", "Auto");
    auto.type = "button";
    auto.title = "Back to the colour picked from the clip's id";
    if (!sh.colour) auto.classList.add("on");
    auto.addEventListener("pointerdown", (ev) => ev.stopPropagation());
    auto.addEventListener("click", (ev) => {
      ev.preventDefault(); ev.stopPropagation();
      closeClipPalette();
      setClipColour(i, "");
    });
    cpMenu.append(auto);

    /* TAKES. Every render of this clip on disk, newest first. Clicking one
       makes it the clip's draft: the latent band, the upscale pass and
       latent hold all use it. A hand pick is pinned - no newer render on
       disk replaces it - until the clip is rendered again. */
    cpMenu.append(el("div", "tk-h", "Takes"));
    const tk = el("div", "tk");
    tk.append(el("div", "msg", "checking\u2026"));
    cpMenu.append(tk);
    loadTakes(i, tk, cpMenu, x, y);

    document.body.append(cpMenu);
    placeClipPalette(x, y);

    setTimeout(() => document.addEventListener("pointerdown", cpOutside, true), 0);
    document.addEventListener("keydown", cpKey, true);
    window.addEventListener("wheel", cpWheel, { capture: true, passive: false });
  }

  function placeClipPalette(x, y) {
    if (!cpMenu) return;
    const w = cpMenu.offsetWidth, h = cpMenu.offsetHeight;
    cpMenu.style.left = Math.max(6, Math.min(x, window.innerWidth - w - 8)) + "px";
    cpMenu.style.top = (y + h > window.innerHeight - 8
      ? Math.max(6, y - h) : y) + "px";
  }

  function takeWhen(sec) {
    const d = new Date(sec * 1000), now = new Date();
    const hm = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    return d.toDateString() === now.toDateString() ? hm
      : d.toLocaleDateString([], { day: "2-digit", month: "2-digit" }) + " " + hm;
  }

  /* Hover preview for the TAKES list. Built from the row under the pointer,
     served from ComfyUI's /view endpoint (no extra server route). The panel
     is a body child, but outside-click dismissal of the palette exempts it,
     so previewing and picking don't tear the palette down underneath you. */
  let tkpEl = null;          // the floating preview panel
  let tkpFor = "";           // take identity currently previewed
  let tkpLoadTimer = 0;      // hover dwell before the panel is built
  let tkpHideTimer = 0;      // dwell before the panel is taken down
  const TKP_VIDEO_EXT = [".mp4", ".webm", ".mov", ".m4v"];
  const TKP_UNPLAYABLE_EXT = [".mkv", ".avi", ".ts"];

  function takePreviewURL(t) {
    return api.apiURL(`/view?filename=${encodeURIComponent(t.name)}`
      + `&subfolder=${encodeURIComponent(t.subfolder || "")}`
      + `&type=${encodeURIComponent(t.type === "temp" ? "temp" : "output")}`);
  }

  function hideTakePreview() {
    clearTimeout(tkpLoadTimer); tkpLoadTimer = 0;
    clearTimeout(tkpHideTimer); tkpHideTimer = 0;
    tkpFor = "";
    if (tkpEl) { tkpEl.remove(); tkpEl = null; }
  }

  function placeTakePreviewPanel(row, panel) {
    if (!cpMenu || !panel || !panel.isConnected) return;
    const menuRect = cpMenu.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    const vw = panel.offsetWidth, vh = panel.offsetHeight;
    let left = menuRect.right + 8;
    if (left + vw > window.innerWidth - 8) left = menuRect.left - vw - 8;
    let top = rowRect.top;
    if (top + vh > window.innerHeight - 8) top = window.innerHeight - vh - 8;
    panel.style.left = Math.max(8, left) + "px";
    panel.style.top = Math.max(8, top) + "px";
  }

  function takeDeleteButton(t, canDelete, onFailCap, onDeleted) {
    if (!canDelete) return null;
    const delBtn = el("button", "del", "Delete this take");
    delBtn.type = "button";
    delBtn.addEventListener("pointerdown", (ev) => ev.stopPropagation());
    delBtn.addEventListener("click", (ev) => {
      ev.preventDefault(); ev.stopPropagation();
      if (!delBtn.dataset.armed) {
        delBtn.dataset.armed = "1";
        delBtn.textContent = "Really delete — click again";
        delBtn.classList.add("armed");
        clearTimeout(delBtn._disarm);
        delBtn._disarm = setTimeout(() => {
          if (!delBtn.isConnected) return;
          delete delBtn.dataset.armed;
          delBtn.classList.remove("armed");
          delBtn.textContent = "Delete this take";
        }, 4000);
        return;
      }
      delBtn.disabled = true;
      delBtn.textContent = "Deleting…";
      void api.fetchApi("/cglide/delete_take", {
        method: "POST", headers: { "Content-Type": "application/json" },
        /* the clip goes along so the server can check this file really is
           one of its takes, and not in use */
        body: JSON.stringify({ take: { name: t.name, subfolder: t.subfolder || "",
                                        type: t.type === "temp" ? "temp" : "output" },
                               clip: t.clip || null }),
      }).then(async (r) => {
        if (r.ok) {
          console.log(`[H3 Studio] take deleted: ${t.name}`);
          hideTakePreview();
          onDeleted();
        } else {
          const err = await r.json().catch(() => ({}));
          onFailCap(`delete failed — ${err.error || r.status}`);
          delete delBtn.dataset.armed;
          delBtn.classList.remove("armed");
          delBtn.disabled = false;
          delBtn.textContent = "Delete this take";
        }
      }).catch((e) => {
        onFailCap(`delete failed — ${e.message || e}`);
        delBtn.disabled = false;
        delBtn.textContent = "Delete this take";
      });
    });
    return delBtn;
  }

  function buildTakePreview(row, t, onPick, onRefresh, canDelete) {
    if (!cpMenu) return;
    const id = t.name + "@" + (t.subfolder || "");
    hideTakePreview();
    tkpFor = id;
    tkpEl = el("div", "gcast-tkpv");
    tkpEl.dataset.mode = cpMenu.dataset.mode || "";
    tkpEl.addEventListener("pointerenter", () => clearTimeout(tkpHideTimer));
    tkpEl.addEventListener("pointerleave", () => { clearTimeout(tkpHideTimer); tkpHideTimer = setTimeout(hideTakePreview, 160); });
    tkpEl.addEventListener("pointerdown", (ev) => ev.stopPropagation());
    const ext = t.name.toLowerCase();
    const failCap = () => [...tkpEl.querySelectorAll(".cap")].pop();
    if (TKP_UNPLAYABLE_EXT.some((e) => ext.endsWith(e))) {
      tkpEl.append(el("div", "cap", `${t.name} — .${ext.split(".").pop()} can't play in the browser`));
      tkpEl.append(el("div", "cap", "open it in the outputs folder instead"));
      const del = takeDeleteButton(t, canDelete, (msg) => { failCap().textContent = msg; }, onRefresh);
      if (del) {
        const acts = el("div", "act");
        acts.append(del);
        tkpEl.append(acts);
      }
      document.body.append(tkpEl);
      placeTakePreviewPanel(row, tkpEl);
      return;
    }
    const isVideo = TKP_VIDEO_EXT.some((e) => ext.endsWith(e));
    const v = document.createElement(isVideo ? "video" : "img");
    v.src = takePreviewURL(t);
    if (isVideo) {
      /* native controls: seek, pause and crucially UNMUTE — the hover preview
         starts muted and only plays sound when the user turns it up. */
      v.muted = true; v.loop = true; v.autoplay = true; v.playsInline = true;
      v.controls = true;
    }
    const cap = el("div", "cap",
      `${t.name}${t.subfolder ? " · " + t.subfolder : ""}${t.w ? ` · ${t.w}\u00d7${t.h}` : ""} · ${takeWhen(t.mtime)}`);
    tkpEl.append(v); tkpEl.append(cap);
    const acts = el("div", "act");
    acts.append(el("button", "pick", t.upscale ? "Join onto this upscale" : "Use this take"));
    const pick = acts.lastChild;
    pick.type = "button";
    pick.addEventListener("click", (ev) => {
      ev.preventDefault(); ev.stopPropagation();
      closeClipPalette();
      onPick();
    });
    v.addEventListener("loadedmetadata", () => { if (tkpEl) placeTakePreviewPanel(row, tkpEl); });
    v.addEventListener("error", () => {
      cap.textContent = `${t.name} — couldn't preview in this browser`;
      if (tkpEl) placeTakePreviewPanel(row, tkpEl);
    });
    const del = takeDeleteButton(t, canDelete, (msg) => { failCap().textContent = msg; }, onRefresh);
    if (del) acts.append(del);
    tkpEl.append(acts);
    document.body.append(tkpEl);
    placeTakePreviewPanel(row, tkpEl);
  }

  function queueTakePreview(row, t, onPick, onRefresh, canDelete) {
    if (!cpMenu || !cpMenu.contains(row)) return;
    clearTimeout(tkpLoadTimer); tkpLoadTimer = 0;
    clearTimeout(tkpHideTimer); tkpHideTimer = 0;
    const id = t.name + "@" + (t.subfolder || "");
    if (tkpFor === id && tkpEl) return;    // already on screen: keep it
    tkpLoadTimer = setTimeout(() => buildTakePreview(row, t, onPick, onRefresh, canDelete), 180);
  }

  async function loadTakes(i, box, menu, x, y) {
    const p = proj(), sh = p.shots[i];
    if (!sh) return;
    const clip = {
      name: String(sh.name || "").trim(), index: i + 1, count: p.shots.length,
      project: String(p.name || "").trim(),
      rec: (sh.lastOut && sh.lastOut.name)
        ? { name: String(sh.lastOut.name), subfolder: String(sh.lastOut.subfolder || ""),
            type: sh.lastOut.type === "temp" ? "temp" : "output" } : null,
      up: (sh.lastUp && sh.lastUp.name) ? { name: String(sh.lastUp.name) } : null,
      /* the de-rope take in use: listed like any take, never deletable while in use */
      der: (sh.lastDerope && sh.lastDerope.name) ? { name: String(sh.lastDerope.name) } : null,
      /* bigger than this and tail only = an older upscale pass */
      width: Number(((i === p.idx) ? st : sh.state || {}).width) || 0,
      height: Number(((i === p.idx) ? st : sh.state || {}).height) || 0,
    };
    let takes = null;
    try {
      const r = await api.fetchApi("/cglide/clip_takes", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clip }),
      });
      if (r.status === 404) throw new Error("restart ComfyUI after updating");
      if (r.status !== 200) throw new Error("clip_takes " + r.status);
      takes = (await r.json()).takes || [];
    } catch (e) {
      if (cpMenu !== menu) return;
      box.replaceChildren(el("div", "msg", "couldn't list takes \u2014 " + (e.message || e)));
      placeClipPalette(x, y);
      return;
    }
    if (cpMenu !== menu) return;            // closed or reopened meanwhile
    box.replaceChildren();
    if (!takes.length) {
      box.append(el("div", "msg", p.name ? "no render of this clip yet"
                                         : "save the project first (takes are found by its name)"));
      placeClipPalette(x, y);
      return;
    }
    const cur = sh.lastOut && sh.lastOut.name;
    const curUp = sh.lastUp && sh.lastUp.name;
    const curDer = sh.lastDerope && sh.lastDerope.name;
    /* Renders with no latent beside them cannot be upscaled or held, and test
       runs pile them up. Hidden unless Settings says otherwise; the current
       take always shows, whatever it is. */
    const showAll = !!settings().takesAll;
    let hidden = 0;
    takes.forEach((t, k) => {
      t.clip = clip;                        // for Delete: the server re-checks against it
      if (!showAll && !t.full && !t.tail && !t.upscale && !t.derope && t.name !== cur) { hidden++; return; }
      const b = el("button", null);
      b.type = "button";
      const on = t.upscale ? t.name === curUp : t.derope ? t.name === curDer : t.name === cur;
      if (on) b.classList.add("on");
      b.append(el("span", "dot"));
      b.append(el("span", "res", t.w ? `${t.w}\u00d7${t.h}` : "\u2014"));
      b.append(el("span", "lt " + (t.upscale ? "up" : t.derope ? "der" : t.full ? "full" : t.tail ? "tail" : "none"),
                  t.upscale ? (on ? "upscale \u00b7 joined" : "upscale")
                  : t.derope ? (on ? "de-rope \u00b7 in use" : "de-rope")
                  : t.full ? "full" : t.tail ? "tail" : "no latent"));
      b.append(el("span", "when", takeWhen(t.mtime)));
      b.title = (t.subfolder ? t.subfolder + "/" : "") + t.name
        + (t.upscale ? "\nAn upscale of this clip. The next linked clip's upscale pass joins onto the one marked joined."
           : t.derope ? "\nA de-rope pass of this clip. The upscale pass starts from the one in use when it is newer than the draft."
           : t.full ? "\nFull latent: can be upscaled."
           : t.tail ? "\nTail only: latent hold works, it can't be upscaled."
           : "\nNo latent saved beside it.")
        + (on ? (t.upscale ? "\nJoined onto by the next clip." : t.derope ? "\nThe de-rope in use." : "\nCurrent take.")
              : (t.upscale ? "\nClick to make the next clip join onto this upscale."
                 : t.derope ? "\nClick to use this de-rope for the upscale pass." : "\nClick to use this take."));
      if (t.upscale) b.classList.add("upk");
      if (t.derope) b.classList.add("derk");
      b.addEventListener("pointerdown", (ev) => ev.stopPropagation());
      b.addEventListener("pointerenter", () => queueTakePreview(b, t,
        () => { if (t.upscale) pickUpTake(i, t); else if (t.derope) pickDerTake(i, t); else pickTake(i, t, k === 0); },
        () => { if (cpMenu === menu) void loadTakes(i, box, menu, x, y); },
        !on));
      b.addEventListener("pointerleave", () => {
        clearTimeout(tkpLoadTimer); tkpLoadTimer = 0;
        clearTimeout(tkpHideTimer); tkpHideTimer = setTimeout(hideTakePreview, 160);
      });
      b.addEventListener("click", (ev) => {
        ev.preventDefault(); ev.stopPropagation();
        closeClipPalette();
        if (t.upscale) pickUpTake(i, t);
        else if (t.derope) pickDerTake(i, t);
        else pickTake(i, t, k === 0);
      });
      box.append(b);
    });
    if (hidden) {
      const m = el("div", "msg", `${hidden} render${hidden === 1 ? "" : "s"} without a latent hidden \u2014 Settings to show`);
      m.title = "Settings (the gear) \u2192 \u201cShow takes without a latent\u201d";
      box.append(m);
    }
    placeClipPalette(x, y);
  }

  function pickTake(i, t, newest) {
    const p = proj(), sh = p.shots[i];
    if (!sh) return;
    const was = sh.lastOut && sh.lastOut.name;
    sh.lastOut = { name: t.name, subfolder: t.subfolder || "",
                   type: t.type === "temp" ? "temp" : "output", t: Date.now() };
    if (!newest) sh.lastOut.pick = true;    // the newest take needs no pin
    storeRecord(p, sh, "lastOut", sh.lastOut);
    console.log(`[H3 Studio] ${shotLabel(sh, i)}: take picked \u2192 ${t.name}`
                + (t.w ? ` (${t.w}\u00d7${t.h}, ${t.full ? "full" : t.tail ? "tail" : "no"} latent)` : "")
                + (was && was !== t.name ? ` (was ${was})` : ""));
    commit();
    latSig = null;
    refreshLatentsSoon();
    tlSig = "";
    paintTimeline();
  }

  /* The de-rope take the upscale pass starts from (lastDerope). Stamped now,
     so it is newer than the draft and the upscale pass takes it; picking a
     draft take afterwards stamps the draft newer and wins it back. */
  function pickDerTake(i, t) {
    const p = proj(), sh = p.shots[i];
    if (!sh) return;
    const was = sh.lastDerope && sh.lastDerope.name;
    sh.lastDerope = { name: t.name, subfolder: t.subfolder || "",
                      type: t.type === "temp" ? "temp" : "output", t: Date.now(), pick: true };
    storeRecord(p, sh, "lastDerope", sh.lastDerope);
    console.log(`[H3 Studio] ${shotLabel(sh, i)}: de-rope take picked \u2192 ${t.name}`
                + (was && was !== t.name ? ` (was ${was})` : ""));
    commit();
    latSig = null;
    refreshLatentsSoon();
    tlSig = "";
    paintTimeline();
  }

  /* The upscale the next linked clip's upscale pass joins onto (lastUp).
     Normally the last upscale pass recorded it; this lets you go back to an
     earlier one, or point at a take after deleting the newest. */
  function pickUpTake(i, t) {
    const p = proj(), sh = p.shots[i];
    if (!sh) return;
    const was = sh.lastUp && sh.lastUp.name;
    sh.lastUp = { name: t.name, subfolder: t.subfolder || "",
                  type: t.type === "temp" ? "temp" : "output", t: Date.now(), pick: true };
    storeRecord(p, sh, "lastUp", sh.lastUp);
    console.log(`[H3 Studio] ${shotLabel(sh, i)}: upscale to join onto \u2192 ${t.name}`
                + (was && was !== t.name ? ` (was ${was})` : ""));
    commit();
    /* The next clip on screen and linked: show it in its CONTINUE FROM now. */
    const nx = p.shots[i + 1];
    if (upscaleOn() && nx && nx.link && p.idx === i + 1) {
      adoptInto(st.cont, sh.lastUp).then(() => {
        st.cont.upJoin = Math.max(Date.now(), sh.lastUp.t + 1);
        render(); commit();
      }).catch((e) => console.warn("[H3 Studio] could not show the upscale in CONTINUE FROM:", e));
    }
    latSig = null;
    refreshLatentsSoon();
  }

  function setClipColour(i, c) {
    const sh = proj().shots[i];
    if (!sh) return;
    sh.colour = c;
    commit();
    tlSig = "";                          // force the strip to rebuild
    paintTimeline(); renderShots();
  }

  /* preventDefault stops LiteGraph's own canvas context menu coming up behind
     the palette; stopPropagation keeps the node from treating it as a press. */
  tlView.addEventListener("contextmenu", (e) => {
    const hit = e.target.closest ? e.target.closest(".clip:not(.virtual)") : null;
    if (!hit) return;
    e.preventDefault(); e.stopPropagation();
    openClipPalette(Number(hit.dataset.clip), e.clientX, e.clientY);
  });

  /* A new shot in a film usually reuses the same cast and location, so it
   * starts from the current one. The prompt does not carry over -- except
   * subject_definitions, which describes the references that just came with
   * it and would only be retyped. */
  function inheritedState() {
    const s = clone(st);
    const subs = fieldText(st.prompt || "", "subject_definitions");
    s.prompt = subs ? `subject_definitions:\n${subs}\n\n` : "";
    return s;
  }

  /* The first Add turns what is on screen into Shot 1 rather than losing it. */
  function seedFromScreen(p) {
    if (p.shots.length === 0 && p.idx < 0) {
      p.shots.push({ id: uid(), name: "", state: clone(st) });
      p.idx = 0;
    }
    /* A project born in this build has nothing to migrate */
    node.properties.gcast_links = 1;
  }

  function addShot(blank) {
    const p = proj();
    stash();
    seedFromScreen(p);
    const s = blank ? blankState() : inheritedState();
    s.up_width = st.up_width || 0; s.up_height = st.up_height || 0;   /* project-wide */
    p.shots.push({ id: uid(), name: "", state: s });
    p.idx = p.shots.length - 1;
    load(JSON.stringify(s));
    commit(); paintShotsBtn(); paintPresetName(); renderShots();
  }

  /* ======================================================== Render all
   * Queue every clip in the project in order. In "continue" mode each render
   * is adopted into the next clip's CONTINUE FROM slot, so the graph's own
   * Glide Join stitches as it goes and the LAST render is the finished piece
   * -- there is no separate assembly pass to build.
   *
   * The loop drives the panel rather than the graph: it switches clips, fills
   * the slot, commits, queues, waits. Everything it does is something you
   * could do by hand, which is what makes it safe to interrupt.
   */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const VIDEO_OUT_RE = /\.(mkv|mp4|m4v|mov|webm|avi|mpg|mpeg|ts|m2ts|wmv|flv|ogv)$/i;
  let run = null;                 /* null when idle; the run's own state when not */

  /* ---------------------------------------------------------- Assemble film */
  let asmBusy = false;
  let asmNote = null;             /* {text, title, err} under the Render row */
  /* The Glide Video node Assemble follows (fps, preset, container, quality,
     banner, player). A muted (mode 2) or bypassed (mode 4) one is skipped:
     its widgets are leftovers, and its fps would set the film's rate and the
     length of every cut of sound (issue #48). Falls back to any Glide Video
     only when none is active. */
  function glideVideoNode() {
    try {
      const all = (app.graph?.nodes || []).filter((x) => x.type === "CSGlideVideoCS");
      return all.find((x) => !x.mode) || all[0] || null;
    } catch (e) { return null; }
  }
  function glideVideoWidget(name) {
    try {
      const n = glideVideoNode();
      const w = n && (n.widgets || []).find((x) => x.name === name);
      return w ? w.value : undefined;
    } catch (e) { return undefined; }
  }
  /* Glide Join on output = clip: only then is a render one clip, and only then
     is there a film to put together after a run. */
  function joinOutputsClips() {
    try {
      return (app.graph?.nodes || []).some((n) => n.type === "CSGlideJoinCS" && !n.mode
        && (n.widgets || []).some((w) => w.name === "output" && w.value === "clip"));
    } catch (e) { return false; }
  }
  /* Show the film in Glide Video's own player, the way a render would, so the
     last thing on screen is the finished film and not the last clip - which
     looks just as finished and is not. */
  /* The Assemble banner on Glide Video. The server streams the frame-by-frame
     progress over the websocket; the start and the end are also sent from
     here, so the banner shows even when a socket message is lost, or the
     server side is older than the page. */
  function glideBanner(msg) {
    try {
      const n = glideVideoNode();
      n?._glideVideo?.assembling?.(msg);
    } catch (e) { /* the banner is decoration: never break Assemble */ }
  }

  function showInGlideVideo(entry) {
    try {
      const n = glideVideoNode();
      if (!n || !entry) return false;
      const msg = { glide_video: [entry] };
      if (app.nodeOutputs) app.nodeOutputs[n.id] = msg;
      if (typeof n.onExecuted === "function") { n.onExecuted(msg); n.setDirtyCanvas?.(true, true); return true; }
    } catch (e) { console.warn("[H3 Studio] could not show the film in Glide Video:", e); }
    return false;
  }
  /* Before assembling: each clip's NEWEST render of the right kind, read off
     the disk, unless a take was picked by hand. The browser records a render
     when it sees it finish, so one it missed - Chrome restarted mid-run, a
     render queued from elsewhere - leaves the record on an older take, and
     the film would be built from that. Drafts must carry a latent at the
     clip's canvas (so an old test at another size is never taken); upscales
     are the ones the server flags as upscales. */
  async function newestTakes(p, idxs, up) {
    const key = up ? "lastUp" : "lastOut";
    const notes = [];
    for (const i of idxs) {
      const sh = p.shots[i];
      const cur = sh && sh[key];
      if (!sh || (cur && cur.pick)) continue;
      const W = Number(((i === p.idx) ? st : sh.state || {}).width) || 0;
      const H = Number(((i === p.idx) ? st : sh.state || {}).height) || 0;
      const recOf = (o) => (o && o.name)
        ? { name: String(o.name), subfolder: String(o.subfolder || ""),
            type: o.type === "temp" ? "temp" : "output" } : null;
      let takes = null;
      try {
        const r = await api.fetchApi("/cglide/clip_takes", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ clip: {
            name: String(sh.name || "").trim(), index: i + 1, count: p.shots.length,
            project: String(p.name || "").trim(),
            rec: recOf(sh.lastOut), up: recOf(sh.lastUp), width: W, height: H } }),
        });
        if (r.status !== 200) continue;
        takes = (await r.json()).takes || [];
      } catch (e) { continue; }
      const ok = takes.filter((t) => up ? t.upscale
        : (!t.upscale && (t.full || t.tail) && (!t.w || !W || (t.w === W && t.h === H))));
      const best = ok[0];                     // the server lists newest first
      if (!best) continue;
      const same = (t) => cur && t.name === cur.name && (t.subfolder || "") === (cur.subfolder || "");
      const now = takes.find(same);
      if (now && (now === best || (now.mtime || 0) >= (best.mtime || 0))) continue;
      sh[key] = { name: best.name, subfolder: best.subfolder || "",
                  type: best.type === "temp" ? "temp" : "output", t: Date.now() };
      storeRecord(p, sh, key, sh[key]);
      notes.push(`${shotLabel(sh, i)} \u2192 ${best.name}` + (cur && cur.name ? ` (was ${cur.name})` : ""));
    }
    if (notes.length) {
      console.log(`[H3 Studio] Assemble: newer ${up ? "upscales" : "renders"} found on disk \u2014 `
                  + notes.join(", "));
      commit();
      latSig = null; refreshLatentsSoon();
    }
    return notes;
  }

  async function assembleFilm(opts) {
    opts = opts || {};
    if (asmBusy || run) return;
    const p = proj();
    stash();
    const up = upscaleOn();
    const key = up ? "lastUp" : "lastOut";
    /* Same Scope as Render: the whole project, this clip's linked group
       (chain), or from this clip on. Skipped clips are left out. */
    let scope = opts.scope || node.properties.gcast_run_scope || "all";
    /* A film of one clip is never what is wanted: on "this clip" (the usual
       scope for re-rolling one clip) Assemble takes the clip's linked chain. */
    if (scope === "clip") scope = "chain";
    const keep = scopeRange(scope, p.idx >= 0 ? p.idx : 0).filter((i) => !p.shots[i].off);
    /* the records first: whatever the browser missed is still on disk */
    asmBusy = true;
    asmNote = { text: "checking each clip's newest render\u2026" };
    if (shotsOpen) renderShots();
    let found = [];
    try { found = await newestTakes(p, keep, up); } finally { asmBusy = false; }
    asmNote = null;
    const missing = keep.filter((i) => !(p.shots[i][key] && p.shots[i][key].name));
    if (!keep.length) return;
    if (missing.length) {
      if (opts.auto) {
        console.log("[H3 Studio] Assemble skipped after Render: nothing recorded for "
                    + missing.map((i) => shotLabel(p.shots[i], i)).join(", "));
        return;
      }
      alert(`H3 Studio: no ${up ? "upscale" : "render"} recorded for `
            + missing.map((i) => shotLabel(p.shots[i], i)).join(", ")
            + ". Render them first, or skip them.");
      return;
    }
    const inc = new Set(keep);
    const clips = keep.map((i) => {
      const sh = p.shots[i], r = sh[key];
      return {
        rec: { name: String(r.name), subfolder: String(r.subfolder || ""),
               type: r.type === "temp" ? "temp" : "output" },
        /* only a link to the clip right before it, and only if that one is in */
        linked: i > 0 && !!sh.link && inc.has(i - 1),
        frames: songClipFrames(p, i),
        overlap: songOverlap(p, i) || overlapFrames(),
        label: shotLabel(sh, i),
      };
    });
    asmBusy = true;
    glideBanner({ stage: "start", clips: clips.length, done: 0, total: 0, upscale: up,
                  project: String(p.name || "").trim() || "film" });
    asmNote = { text: (opts.auto ? "Render done \u2014 " : "")
                      + `assembling ${clips.length} clip${clips.length === 1 ? "" : "s"}\u2026 `
                      + "(the console shows each clip)" };
    if (shotsOpen) renderShots();
    try {
      /* timeoutMs: null - the frontend aborts any fetch after 60 s by default,
         and a long film takes longer than that to encode */
      const r = await api.fetchApi("/cglide/assemble", {
        method: "POST", headers: { "Content-Type": "application/json" }, timeoutMs: null,
        body: JSON.stringify({
          project: String(p.name || "").trim() || "film", clips, upscale: up,
          preset: videoPresetName(), container: String(glideVideoWidget("container") || "auto"),
          quality: String(glideVideoWidget("quality") || "high"),
          fps: Number(glideVideoWidget("fps")) || 24,
        }),
      });
      if (r.status === 404) throw new Error("restart ComfyUI after updating");
      const d = await r.json().catch(() => ({}));
      if (r.status !== 200) throw new Error(d.error || ("assemble " + r.status));
      const where = (d.subfolder ? d.subfolder + "/" : "") + d.name;
      asmNote = { text: `film \u2192 ${where} \u00b7 ${d.frames} frames \u00b7 ${fmtSecs(d.seconds)}`
                      + (found.length ? ` \u00b7 ${found.length} newer take${found.length === 1 ? "" : "s"} used` : "")
                      + (d.fps_warning ? ` \u00b7 \u26a0 ${d.fps_warning}` : ""),
                  title: (d.segments || []).map((g) => `${g.file}: ${g.keep} of ${g.of} frames`).join("\n") };
      console.log(`[H3 Studio] Assemble film \u2192 ${where} (${d.frames} frames)`);
      showInGlideVideo(d.ui);
      glideBanner({ stage: "done", done: d.frames, total: d.frames, seconds: d.seconds,
                    name: d.name, clips: (d.segments || []).length || clips.length, upscale: up });
    } catch (err) {
      asmNote = { text: "assemble failed \u2014 " + (err.message || err).split("\n")[0],
                  title: String(err.message || err), err: true };
      console.error("[H3 Studio] Assemble film:", err);
      glideBanner({ stage: "error", error: String(err.message || err).split("\n")[0], upscale: up });
    } finally {
      asmBusy = false;
      if (shotsOpen) renderShots();
    }
  }
  let runBox = null;              /* the overlay, so it can be torn down */

  /* Only 4:2:0 hurts: measured on the same pair, an AV1 yuv420p10le guide made
     Glide Join report a frame correction every time, while 4:2:2 and 4:4:4
     reported none. Preset names carry enough to tell without a probe. */
  function presetSubsampled(name) {
    return !/4:4:4|prores|ffv1/i.test(name || "");
  }

  function videoPresetName() {
    try {
      const n = glideVideoNode();
      const w = n && (n.widgets || []).find((x) => x.name === "preset");
      return w ? String(w.value || "") : "";
    } catch (e) { return ""; }
  }

  /* Newer frontends only show progress, previews and outputs for a job they
     know belongs to the open workflow. Their own Run button registers that;
     api.queuePrompt does not, so the nodes stayed dark and Glide Video got
     nothing until the film. app.queuePrompt would register it, but it also
     rolls every seed set to randomize between clips. Older frontends have no
     registerJobOwner and do not need it. */
  function claimJob(id, workflow) {
    try {
      const stores = app.extensionManager?._p?._s;
      const exec = stores?.get("execution");
      if (workflow && exec?.registerJobOwner) exec.registerJobOwner(id, workflow);
    } catch (e) {
      console.warn("[H3 Studio] no live progress on the nodes for this render:", e);
    }
  }

  async function queueOnce() {
    const workflow = app.extensionManager?.workflow?.activeWorkflow;
    const p = await app.graphToPrompt();
    const res = await api.queuePrompt(0, p);
    const id = res && (res.prompt_id || res.promptId);
    if (!id) throw new Error("the server accepted no prompt id");
    claimJob(id, workflow);
    return id;
  }

  /* Polling rather than socket events: it survives a dropped websocket, a tab
     that was backgrounded, and every frontend version. A render is a minute or
     more, so a second between checks costs nothing. */
  async function waitForPrompt(id) {
    let polls = 0, missing = 0;
    for (;;) {
      if (run && run.cancel) throw new Error("cancelled");
      await sleep(1200);
      /* For the panel: how many prompts are ahead of this one. Cheap, and
         only every third poll. */
      if (run && run.promptId === id && !run.started && polls % 3 === 0) {
        try {
          const q = await (await api.fetchApi("/queue")).json();
          const running = q.queue_running || [], pending = q.queue_pending || [];
          if (running.some((x) => x && x[1] === id)) {
            run.started = true; run.ahead = 0;
          } else {
            const mine = pending.find((x) => x && x[1] === id);
            if (mine) run.ahead = running.length + pending.filter((x) => x && x[0] < mine[0]).length;
          }
          paintRun();
        } catch (e) { /* panel only: never let this stop the wait */ }
      }
      let entry = null;
      try {
        const r = await api.fetchApi(`/history/${id}`);
        if (r.status === 200) {
          const h = await r.json();
          entry = h && h[id];
        }
      } catch (e) { /* server busy or restarting: try again */ }
      if (!entry) {
        /* A resumed run waits on a prompt id queued before a reload. If
           ComfyUI restarted in between, that prompt is gone from the queue
           AND the history, and waiting would never end. Checked every ~15s,
           and only called lost after three misses in a row. */
        if (++polls % 12 === 0) {
          try {
            const q = await (await api.fetchApi("/queue")).json();
            const ids = [].concat(q.queue_running || [], q.queue_pending || []).map((x) => x && x[1]);
            missing = ids.includes(id) ? 0 : missing + 1;
          } catch (e) { /* cannot tell: keep waiting */ }
          if (missing >= 3) {
            throw new Error("the render queued for this clip is no longer in ComfyUI's queue "
                          + "or history (was ComfyUI restarted?). Render from this clip again.");
          }
        }
        continue;
      }
      const s = entry.status || {};
      if (s.status_str === "error") throw new Error("the render failed - see the console");
      if (s.completed || s.status_str === "success") return entry;
    }
  }

  /* Glide Video reports ONE entry per render: the browser-playable proxy, as
     type "temp", with the real file named in a "master" field beside it. So the
     master never appears as a filename anywhere in the history, and picking
     "the newest video" can only ever find the proxy. Read master when it is
     offered; fall back to filename for anything else that writes video. */
  const PREVIEW_RE = /(^|[._-])preview\.[^.]+$/i;

  function videoFromHistory(entry) {
    const outs = (entry && entry.outputs) || {};
    let best = null;
    let proxy = null;
    for (const nodeId of Object.keys(outs)) {
      const bag = outs[nodeId] || {};
      for (const key of Object.keys(bag)) {
        const arr = bag[key];
        if (!Array.isArray(arr)) continue;
        for (const item of arr) {
          if (!item) continue;
          /* The master sits in output/ even when the proxy it came with is a
             temp file, so the type of the entry does not describe it. */
          if (typeof item.master === "string" && VIDEO_OUT_RE.test(item.master)) {
            /* Glide Video now says where the master is. An older build only
               named it, and the entry's own subfolder is the PROXY's (the
               temp root) - reading that as the master's folder sent the
               adopt to output/<name>, which is an older render whenever a
               project writes into a folder of its own. */
            const known = typeof item.master_subfolder === "string";
            best = { name: item.master,
                     subfolder: known ? item.master_subfolder : (item.subfolder || ""),
                     type: (typeof item.master_type === "string" && item.master_type) || "output" };
            continue;
          }
          if (typeof item.filename !== "string") continue;
          if (!VIDEO_OUT_RE.test(item.filename)) continue;
          const hit = {
            name: item.filename,
            subfolder: item.subfolder || "",
            type: item.type || "output",
          };
          if (PREVIEW_RE.test(item.filename)) proxy = hit; else best = hit;
        }
      }
    }
    if (!best && proxy) {
      /* Only a proxy was produced. Better than stopping, but say so - the
         guide will be subsampled and the join will pay for it. */
      console.warn("[H3 Studio] Render all: only a preview proxy was found for "
                 + "this render, chaining from it");
      return proxy;
    }
    return best;
  }

  /* Record a clip's render however it was queued. Render all wrote lastOut
     only for renders IT queued, so a clip re-rendered with ComfyUI's own
     Queue button kept pointing at its older render - and the next linked
     clip took that older tail, same length, wrong content. Now every
     finished prompt is read back: the h3_data it was queued with says which
     clip of which project it was, and that clip's lastOut moves to it. */
  const onPromptDone = async (ev) => {
    const id = ev && ev.detail && (ev.detail.prompt_id || ev.detail);
    if (typeof id !== "string") return;
    try {
      const g = app.graph;
      if (g && typeof g.getNodeById === "function" && node.id != null
          && g.getNodeById(node.id) !== node) return;      /* a stale instance */
    } catch (e) { /* cannot tell: carry on */ }
    let entry = null;
    for (let tries = 0; tries < 5 && !entry; tries++) {
      try {
        const r = await api.fetchApi(`/history/${id}`);
        if (r.status === 200) { const h = await r.json(); entry = h && h[id]; }
      } catch (e) { /* busy: retry */ }
      if (!entry) await sleep(400);
    }
    if (!entry) return;
    const graph = Array.isArray(entry.prompt) ? entry.prompt[2] : null;
    if (!graph || typeof graph !== "object") return;
    /* Ours by id first; a subgraph id or a pasted copy falls back to the only
       H3 Studio in the prompt. */
    let mine = graph[String(node.id)];
    if (!(mine && mine.class_type === NODE_ID)) {
      const all = Object.values(graph).filter((n) => n && n.class_type === NODE_ID);
      mine = all.length === 1 ? all[0] : null;
    }
    const raw = mine && mine.inputs && mine.inputs.h3_data;
    if (typeof raw !== "string") return;
    let clip = null, isUp = false, isDer = false;
    try {
      const d = JSON.parse(raw); clip = d.clip; isUp = !!d.upscale; isDer = !!d.derope;
    } catch (e) { return; }
    if (!clip || !(clip.index >= 1)) return;
    const p = proj();
    const sh = p.shots[clip.index - 1];
    if (!sh) return;
    if (String(p.name || "").trim() !== String(clip.project || "").trim()) return;
    if (clip.count && clip.count !== p.shots.length) return;
    const out = videoFromHistory(entry);
    if (!out) return;
    /* a de-rope is recorded apart: the draft keeps the take it was made from */
    const key = isUp ? "lastUp" : isDer ? "lastDerope" : "lastOut";
    const was = sh[key] && sh[key].name;
    sh[key] = { name: out.name, subfolder: out.subfolder || "", type: out.type || "output",
                t: Date.now() };
    storeRecord(p, sh, key, sh[key]);
    refreshLatentsSoon();
    if (was !== out.name) {
      console.log(`[H3 Studio] ${shotLabel(sh, clip.index - 1)} `
                + `${isUp ? "upscaled" : isDer ? "de-roped" : "rendered"} \u2192 ${out.name}`
                + (was ? ` (was ${was})` : ""));
    }
    commit();
  };
  api.addEventListener("execution_success", onPromptDone);

  /* ---- live render info for the panel. Socket events only feed the
     panel; the run itself still waits by polling (waitForPrompt), so a
     dropped socket costs some detail on screen, never the run. */
  let runTick = null;
  let runPaintRaf = 0;
  const paintRunSoon = () => {
    if (runPaintRaf) return;
    runPaintRaf = requestAnimationFrame(() => { runPaintRaf = 0; paintRun(); });
  };
  const runNodeTitle = (id) => {
    if (id == null) return "";
    const key = String(id);
    try {
      const n = app.graph?.getNodeById?.(key) || app.graph?.getNodeById?.(Number(key.split(":").pop()));
      if (n) return n.title || n.type || "";
    } catch (e) { /* fall through */ }
    return "node " + key;
  };
  const onRunStart = (e) => {
    const d = e.detail || {};
    if (!run || !run.promptId || d.prompt_id !== run.promptId) return;
    run.started = true; run.ahead = 0; paintRunSoon();
  };
  const onRunExecuting = (e) => {
    const d = e.detail;
    const pid = d && typeof d === "object" ? d.prompt_id : null;
    const nid = d && typeof d === "object" ? d.node : d;
    if (!run || !run.promptId || (pid && pid !== run.promptId)) return;
    if (nid == null) return;
    run.started = true; run.ahead = 0;
    const name = runNodeTitle(nid);
    if (name !== run.nodeName) { run.nodeName = name; run.step = null; }
    paintRunSoon();
  };
  const onRunProgress = (e) => {
    const d = e.detail || {};
    if (!run || !run.promptId || (d.prompt_id && d.prompt_id !== run.promptId)) return;
    run.started = true; run.ahead = 0;
    if (d.node != null) {
      const name = runNodeTitle(d.node);
      if (name) run.nodeName = name;
    }
    run.step = { v: Number(d.value) || 0, max: Number(d.max) || 0 };
    paintRunSoon();
  };
  api.addEventListener("execution_start", onRunStart);
  api.addEventListener("executing", onRunExecuting);
  api.addEventListener("progress", onRunProgress);

  const fmtClock = (ms) => {
    const t = Math.max(0, Math.round(ms / 1000));
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), sec = t % 60;
    return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`
             : `${m}:${String(sec).padStart(2, "0")}`;
  };

  const $q = (box) => (sel) => box.querySelector(sel);

  function paintRun() {
    if (!run) {
      if (runBox) { runBox.remove(); runBox = null; }
      if (runTick) { clearInterval(runTick); runTick = null; }
      root.classList.remove("running");
      paintShotsBtn();
      return;
    }
    if (!runBox) {
      runBox = el("div", "gcast-run");
      const card = el("div", "card");
      const head = el("div", "head");
      head.append(el("div", "spin"), el("div", "ttl", "Rendering the project"), el("div", "tag"));
      card.append(head);
      card.append(el("div", "msg"));
      card.append(el("div", "pips"));
      const track = el("div", "track");
      track.append(el("div", "fill"));
      card.append(track);
      const row = el("div", "row");
      row.append(el("span", "node"), el("span", "pct"));
      card.append(row);
      card.append(el("div", "sub"));
      const stats = el("div", "stats");
      for (const [k, lab] of [["el", "elapsed"], ["clip", "this clip"], ["avg", "per clip"], ["eta", "left"]]) {
        const c = el("div", "stat");
        const b = el("b", null, "–");
        b.dataset.k = k;
        c.append(b, el("span", null, lab));
        stats.append(c);
      }
      card.append(stats);
      card.append(el("div", "last"));
      const cancel = el("button", "gcast-btn ghost stopbtn", "Stop");
      cancel.onclick = (e) => {
        e.stopPropagation();
        if (!run) return;
        if (!run.cancel) {
          /* Graceful: let the clip on the sampler finish, then stop. */
          run.cancel = true;
        } else {
          /* Second press: give up on whatever the loop is waiting for. Needed
             because Stop is cooperative -- the loop only checks the flag between
             clips, so a wait that never settles can never be reached. The
             pending promise is left to resolve into nothing; what matters is
             that the loop and the panel come back. */
          run.force = true;
          const waiters = run.waiters || [];
          run.waiters = [];
          waiters.forEach((rej) => { try { rej(new Error("cancelled")); } catch (e) {} });
        }
        paintRun();
      };
      card.append(cancel);
      runBox.append(card);
      root.append(runBox);
      root.classList.add("running");
    }
    if (!runTick) runTick = setInterval(() => { if (run) paintRun(); }, 1000);

    const p = proj();
    const q = $q(runBox);
    const name = p.shots[run.i] ? shotLabel(p.shots[run.i], run.i) : `Clip ${run.i + 1}`;
    runBox.classList.toggle("stopping", !!run.cancel);

    q(".ttl").textContent = run.cancel ? "Stopping after this clip" : "Rendering the project";
    const tag = q(".tag");
    tag.textContent = run.upscale ? "upscale" : run.derope ? "de-rope" : "draft";
    tag.classList.toggle("up", !!run.upscale);
    q(".msg").textContent = `${name} — ${run.k + 1} of ${run.total}`;
    q(".msg").title = name;

    /* one pip per clip in the run: done, on the sampler now, still to go */
    const pips = q(".pips");
    const list = run.queue || [];
    if (pips.childElementCount !== list.length) {
      pips.textContent = "";
      list.forEach(() => pips.append(el("div", "pip")));
    }
    list.forEach((ci, n) => {
      const d = pips.children[n];
      d.className = "pip" + (n < run.k ? " done" : n === run.k ? " cur" : "");
      d.title = (p.shots[ci] ? shotLabel(p.shots[ci], ci) : `Clip ${ci + 1}`)
              + (n < run.k ? " — done" : n === run.k ? " — now" : "");
    });
    pips.style.display = list.length > 1 ? "" : "none";

    /* the bar: the live node's own steps when ComfyUI sends them, a sliding
       bar while waiting for anything to start */
    const st2 = run.step;
    const track = q(".track");
    const pctEl = q(".pct");
    const nodeEl = q(".node");
    if (st2 && st2.max > 0) {
      const pc = Math.min(100, Math.floor((st2.v / st2.max) * 100));
      track.classList.remove("wait");
      q(".fill").style.width = pc + "%";
      nodeEl.textContent = `${run.nodeName || "sampling"} · step ${st2.v} / ${st2.max}`;
      pctEl.textContent = pc + "%";
    } else {
      track.classList.add("wait");
      q(".fill").style.width = "0%";
      pctEl.textContent = "";
      if (run.started && run.nodeName) nodeEl.textContent = run.nodeName + "…";
      else if (run.ahead > 0) nodeEl.textContent = `in ComfyUI's queue · ${run.ahead} ahead`;
      else if (run.promptId) nodeEl.textContent = run.started ? "running…" : "queued…";
      else nodeEl.textContent = "preparing the clip…";
    }
    nodeEl.title = nodeEl.textContent;

    const now = Date.now();
    const avg = run.durs.length ? run.durs.reduce((a, b) => a + b, 0) / run.durs.length : 0;
    const clipEl = now - run.clipT0;
    const left = run.total - run.k - 1;
    const sv = (k, v) => { const b = runBox.querySelector(`.stat b[data-k="${k}"]`); if (b) b.textContent = v; };
    sv("el", fmtClock(now - run.t0));
    sv("clip", fmtClock(clipEl));
    sv("avg", avg ? fmtClock(avg) : "–");
    sv("eta", avg ? "~" + fmtClock(Math.max(0, avg - clipEl) + left * avg)
                  : (run.total === 1 ? "–" : "after clip 1"));

    const last = q(".last");
    const lastName = run.made.length ? run.made[run.made.length - 1] : "";
    last.textContent = "";
    if (lastName) last.append("last: ", el("b", null, lastName));
    last.style.display = lastName ? "" : "none";

    const stopBtn = q(".stopbtn");
    if (stopBtn) {
      stopBtn.textContent = run.cancel ? "Stop now" : "Stop";
      stopBtn.title = run.cancel
        ? "Still waiting. Press again to abandon what this clip is waiting for and "
          + "return to the panel. Clips already finished are kept."
        : "Finish the clip being rendered, then stop. Clips already done are kept.";
    }
    q(".sub").textContent =
      run.note || (scopeText(run.scope)
                   + (run.links ? `, ${run.links} link${run.links === 1 ? "" : "s"}` : "")
                   + (run.look ? (run.lookLinks ? ", look carried across cuts and links"
                                                : ", look carried across cuts") : "")
                   + (run.skipped ? `, ${run.skipped} skipped` : ""));
    bShotsLbl.textContent = st2 && st2.max > 0
      ? `Rendering ${run.k + 1}/${run.total} · ${Math.floor((st2.v / st2.max) * 100)}%`
      : `Rendering ${run.k + 1}/${run.total}`;
  }
  /* Which clips a scope covers, in project order. The chain is the linked
     run the clip belongs to: back while this clip continues from the one
     before it, forward while the next one continues from this. A clip on its
     own is a chain of one. */
  const SCOPES = [
    ["clip", "this clip"],
    ["chain", "this chain"],
    ["from", "from this clip on"],
    ["all", "whole project"],
  ];
  const scopeText = (sc) => ({
    clip: "this clip", chain: "this chain",
    from: "from this clip to the end", all: "the whole project",
  }[sc] || "the whole project");

  function scopeRange(scope, a) {
    const p = proj();
    const n = p.shots.length;
    if (!n) return [];
    a = Math.min(Math.max(0, a | 0), n - 1);
    let s = 0, e = n - 1;
    if (scope === "clip") { s = a; e = a; }
    else if (scope === "from") { s = a; }
    else if (scope === "chain") {
      s = a; e = a;
      while (s > 0 && p.shots[s].link) s--;
      while (e + 1 < n && p.shots[e + 1].link) e++;
    }
    const out = [];
    for (let i = s; i <= e; i++) out.push(i);
    return out;
  }

  /* One loop for every scope. What a clip gets is decided by the clip, not by
     the run: a linked clip continues from its neighbour's LAST RENDER
     (shots[i-1].lastOut), whether that render happened a second ago in this
     run or last week. That is what makes a scope that starts mid-chain work,
     and what lets one link be re-rolled on its own. A skipped clip inside the
     range still hands its old render to the next one. */
  async function renderAll(scope, alsoLook, alsoLinks) {
    if (run) return;
    const look = !!alsoLook;
    const lookLinks = look && !!alsoLinks;
    const p = proj();
    if (!p.shots.length) {
      alert("H3 Studio: this project has no clips yet.");
      return;
    }
    stash();
    const range = scopeRange(scope, p.idx >= 0 ? p.idx : 0);
    /* "This clip" is an explicit ask, so it renders even a skipped clip. The
       wider scopes are where skip is for. */
    const queue = scope === "clip" ? range.slice() : range.filter((i) => !p.shots[i].off);
    if (!queue.length) {
      alert("H3 Studio: every clip in that range is skipped.");
      return;
    }

    if (deropeOn()) {
      /* De-rope pass: every clip needs its draft (whose .h3full is loaded);
         nothing joins, nothing is recorded as a draft. */
      const noDraftD = queue.filter((i) => !p.shots[i].lastOut);
      if (noDraftD.length) {
        alert("H3 Studio de-rope pass: these clips have no draft render recorded, "
              + "so there is no latent to de-rope:\n\n"
              + noDraftD.map((i) => shotLabel(p.shots[i], i)).join(", ")
              + "\n\nRender their drafts first (save_latent = full), or narrow the scope.");
        return;
      }
      await runLoop({
        v: 1, id: uid(), t: Date.now(), scope, look: false, links: 0, queue, derope: true,
        skipped: range.length - queue.length, startIdx: p.idx,
        k: 0, promptId: null, made: [],
      }, false);
      return;
    }

    if (upscaleOn()) {
      /* Upscale pass: no CONTINUE FROM, no seam or look references - the
         takes are already made. Each clip needs its draft render (whose
         .h3full is loaded); a linked one also needs the clip before it
         upscaled, in this run or an earlier one. */
      const inRunU = new Set(queue);
      const noDraft = queue.filter((i) => !p.shots[i].lastOut);
      if (noDraft.length) {
        alert("H3 Studio upscale pass: these clips have no draft render recorded, "
              + "so there is no latent to upscale:\n\n"
              + noDraft.map((i) => shotLabel(p.shots[i], i)).join(", ")
              + "\n\nRender their drafts first (save_latent = full), or narrow the scope.");
        return;
      }
      const orphanU = queue.find((i) => i > 0 && p.shots[i].link && !inRunU.has(i - 1)
                                       && !p.shots[i - 1].lastUp);
      if (orphanU !== undefined) {
        const a = shotLabel(p.shots[orphanU - 1], orphanU - 1);
        const go = confirm(`${shotLabel(p.shots[orphanU], orphanU)} is linked to ${a}, `
          + `which has not been upscaled yet, so it will come out unjoined.\n\n`
          + `Widen the scope to include ${a} to get the joined chain. Upscale anyway?`);
        if (!go) return;
      }
      snapProject("before upscale pass");
      await runLoop({
        v: 1, id: uid(), t: Date.now(), scope, look: false, links: 0, queue, upscale: true,
        skipped: range.length - queue.length, startIdx: p.idx,
        k: 0, promptId: null, made: [],
      }, false);
      return;
    }

    /* Refuse up front rather than three clips in. A linked clip needs either
       its neighbour rendered earlier in this run, a recorded last render of
       that neighbour, or a CONTINUE FROM already filled (a project from before
       lastOut existed, where the old run left the tail in place). */
    const inRun = new Set(queue);
    const contOf = (i) => (i === p.idx ? st.cont : ((p.shots[i].state || {}).cont));
    const orphan = queue.find((i) => i > 0 && p.shots[i].link && !inRun.has(i - 1)
                                     && !p.shots[i - 1].lastOut
                                     && !((contOf(i) || {}).file));
    if (orphan !== undefined) {
      const a = shotLabel(p.shots[orphan - 1], orphan - 1);
      alert(`H3 Studio: ${shotLabel(p.shots[orphan], orphan)} is linked to ${a}, `
          + `which has no render to continue from yet.\n\n`
          + `Widen the scope to include ${a}, or unlink the two.`);
      return;
    }

    const links = queue.filter((i) => i > 0 && p.shots[i].link).length;
    /* Only the guide path cares about chroma: a look carry is a reference, and
       a reference carries no timing, so the -2 correspondence finding does not
       apply to it. */
    /* With latent hold on, the seam comes from the saved latent and no pixel
       guide is read back, so the file's chroma does not matter. */
    if (links && !latentHoldOn() && presetSubsampled(videoPresetName())) {
      const go = confirm(
        "Glide Video is set to a 4:2:0 preset.\n\n"
        + "Linked clips are read back as guides, and a subsampled guide anchors \n"
        + "the continuation less exactly \u2014 every link, not just one.\n\n"
        + "A 4:4:4, ProRes or FFV1 preset is cleaner. Render anyway?");
      if (!go) return;
    }

    /* Free undo: the project as it stands goes into the same slot New and Open
       use, so Revert in the project panel brings it back. */
    snapProject("before Render");
    stash();
    /* Start clean: the seam reference and CONTINUE FROM left by an older run
       are cleared on every clip about to render, so nothing stale is sent
       again. This run refills what it needs. Videos 1 and 2 are never touched. */
    let swept = 0;
    queue.forEach((i) => {
      const s = p.shots[i] && p.shots[i].state;
      if (!s || !s.slots || !Array.isArray(s.slots.videos)) return;
      /* Only what Render put there by itself: the seam reference in video 3,
         and a look carry in video 1 marked runLook. Anything loaded by hand
         is left alone (a look carry from the "last render" button is a choice
         too). Without this, a link that got the look on one run would keep a
         stale one on the next run with "on links" off. */
      s.slots.videos = s.slots.videos.map((v) => {
        if (v && v.file && (v.seam || v.runLook)) { swept++; return {}; }
        return v;
      });
      /* CONTINUE FROM too: an unlinked clip must not continue from anything,
         and a linked one is refilled from its neighbour's render below. The
         one exception is a linked clip whose neighbour has no recorded render
         and is not in this run - its slot is the only source it has (a
         project from before renders were recorded), so it stays. */
      const c = s.cont;
      if (c && c.file) {
        const sh = p.shots[i];
        const canRefill = i > 0 && (inRun.has(i - 1) || !!p.shots[i - 1].lastOut);
        if (!sh.link || canRefill) { s.cont = {}; swept++; }
      }
    });
    if (swept) {
      console.log(`[H3 Studio] Render: cleared ${swept} slot${swept === 1 ? "" : "s"} `
                + "(references and CONTINUE FROM) left by an earlier run");
      if (p.shots[p.idx]) load(JSON.stringify(p.shots[p.idx].state));
      commit();
    }
    await runLoop({
      v: 1, id: uid(), t: Date.now(), scope, look, lookLinks, links, queue,
      skipped: range.length - queue.length, startIdx: p.idx,
      k: 0, promptId: null, made: [],
    }, false);
  }

  /* ---------------------------------------------- resumable runs ----
   *
   * A Render all used to live only in this page's memory. Chrome discards
   * heavy background tabs (Memory Saver) and reloads them on return, and the
   * frontend can rebuild a node; either way the run, its overlay and its
   * progress vanished and nothing rendered past the clip already queued.
   *
   * Now the run is written down after every step - which clips, which one is
   * on the sampler, and that render's prompt id in ComfyUI's queue - in the
   * tab's sessionStorage (survives a reload and a discard) together with the
   * project, plus a copy in node.properties. A freshly built panel looks for
   * it, puts the overlay back, waits for the render that was already queued,
   * records it, and carries on.
   *
   * Ownership: one panel drives a run at a time. A rebuilt node claims it; the
   * old loop, if it is still alive in this page, sees it has lost the claim
   * after its current await and steps aside without touching anything.
   */
  const uiToken = uid();
  window.__h3RunOwner = window.__h3RunOwner || {};
  const runKey = () => `h3studio-run:${node.id}`;
  const RUN_MAX_AGE = 12 * 3600 * 1000;

  function saveRun(state) {
    state.t = Date.now();
    try {
      sessionStorage.setItem(runKey(), JSON.stringify({
        state, project: node.properties && node.properties.gcast_project }));
    } catch (e) { /* storage full or blocked: node.properties still has it */ }
    node.properties = node.properties || {};
    node.properties.gcast_run = clone(state);
  }
  function clearRun() {
    try { sessionStorage.removeItem(runKey()); } catch (e) { /* nothing to clear */ }
    if (node.properties) delete node.properties.gcast_run;
  }
  const claimRun = (id) => { window.__h3RunOwner[id] = uiToken; };
  const ownsRun = (id) => {
    if (window.__h3RunOwner[id] !== uiToken) return false;
    try {
      const g = app.graph;
      if (g && typeof g.getNodeById === "function" && node.id != null && node.id >= 0) {
        return g.getNodeById(node.id) === node;
      }
    } catch (e) { /* cannot tell: assume we still own it */ }
    return true;
  };

  /* Called once the panel has its workflow state (see onConfigure). */
  function tryResume() {
    if (run) return;
    let saved = null;
    try { saved = JSON.parse(sessionStorage.getItem(runKey()) || "null"); } catch (e) { saved = null; }
    const state = (saved && saved.state) || (node.properties && node.properties.gcast_run) || null;
    if (!state || !Array.isArray(state.queue) || !state.queue.length) return;
    if (!(state.t > 0) || Date.now() - state.t > RUN_MAX_AGE || state.k >= state.queue.length) {
      clearRun();
      return;
    }
    /* The saved project is the run's own, written at its last step - newer
       than whatever the workflow autosave caught. */
    if (saved && saved.project && Array.isArray(saved.project.shots)) {
      node.properties.gcast_project = saved.project;
      const p = proj();
      if (p.shots[p.idx]) load(JSON.stringify(p.shots[p.idx].state));
    }
    console.log(`[H3 Studio] Render: resuming a run at clip ${state.k + 1} of `
              + `${state.queue.length}` + (state.promptId ? ` (render ${state.promptId} already queued)` : ""));
    runLoop(state, true);
  }

  async function runLoop(state, resumed) {
    const p = proj();
    const queue = state.queue;
    claimRun(state.id);
    run = { cancel: false, force: false, waiters: [], i: queue[state.k], k: state.k,
            total: queue.length, skipped: state.skipped || 0, scope: state.scope,
            look: state.look, lookLinks: !!state.lookLinks, links: state.links || 0,
            note: resumed ? "picking the run back up\u2026" : "", made: (state.made || []).slice(),
            /* for the panel only: queue, timings, live sampler progress */
            queue: queue.slice(), upscale: !!state.upscale, derope: !!state.derope, t0: Date.now(), clipT0: Date.now(),
            durs: [], promptId: state.promptId || null, step: null, nodeName: "",
            started: false, ahead: null };
    paintRun();
    saveRun(state);

    /* Every long await in the loop goes through here, so a second Stop press has
       something to interrupt. Without it the only cancellation point is between
       clips, and anything that stalls mid-clip strands the whole panel. */
    const raceCancel = (promise) => Promise.race([
      promise,
      new Promise((_, rej) => { if (run) run.waiters.push(rej); }),
    ]);

    let stopped = false, handedOver = false;
    const look = state.look;
    const lookLinks = !!state.lookLinks;
    try {
      for (let k = state.k; k < queue.length; k++) {
        if (!ownsRun(state.id)) { handedOver = true; break; }
        const i = queue[k];
        run.i = i; run.k = k;
        run.clipT0 = Date.now(); run.step = null; run.nodeName = ""; run.started = false; run.ahead = null;
        paintRun();
        switchTo(i);
        const sh = p.shots[i];
        const pred = i > 0 ? p.shots[i - 1] : null;
        const from = (pred && pred.lastOut) || null;
        const linked = !!(pred && sh.link);

        /* Already on the queue before a reload: wait for it, do not queue it again. */
        let id = (k === state.k && state.promptId) ? state.promptId : null;
        if (id) {
          run.note = "waiting for the render queued before the reload\u2026"; paintRun();
        } else {
          state.k = k; state.promptId = null; saveRun(state);
          run.note = "";

          if (state.upscale) {
            /* The node loads the take's own latent. A linked clip shows the
               upscale it joins onto in CONTINUE FROM - unless something newer
               was put there by hand, which then wins. */
            const pu = linked && pred.lastUp;
            const c = st.cont;
            if (pu && !(c && c.file && c.upJoin > (pu.t || 0))) {
              run.note = "joining onto " + pu.name + "\u2026"; paintRun();
              try {
                await raceCancel(adoptInto(st.cont, pu));
                st.cont.upJoin = Math.max(Date.now(), (pu.t || 0) + 1);
              } catch (e) {
                if (String(e && e.message) === "cancelled") throw e;
                console.warn(`[H3 Studio] Render: could not show ${pu.name} in CONTINUE FROM `
                           + `(${e.message || e}) \u2014 the node will say if it is gone`);
              }
              render(); commit(); stash();
            }
          } else if (state.derope) {
            /* De-rope: the take already holds its join - CONTINUE FROM and the
               seam reference are left exactly as they are. */
          } else if (linked && from) {
            run.note = "taking the tail of " + shotLabel(pred, i - 1) + "\u2026"; paintRun();
            await raceCancel(adoptInto(st.cont, from));
            const win = tailWindow(st.cont.dur || 0, overlapFrames());
            st.cont.start = win.start; st.cont.end = win.end;
            run.note = "doubling the tail as a seam reference\u2026"; paintRun();
            /* Same file as the guide, not a second copy of it: adopting twice
               left input/ with clip_2.mkv in one slot and clip_3.mkv in the
               other - identical, but named apart, and one more copy on disk
               every run. */
            await raceCancel(carrySeamRef({ mirror: st.cont }, win));
            render(); commit(); stash();
          } else if (linked) {
            /* Passed the pre-flight, so the slot is already filled - a project
               from before renders were recorded. Use what is there. */
            if (!(st.cont && st.cont.file)) {
              throw new Error(`${shotLabel(sh, i)} is linked but ${shotLabel(pred, i - 1)} `
                            + "has no render to continue from");
            }
            console.log(`[H3 Studio] Render: ${shotLabel(sh, i)} is linked but no render of `
                      + `${shotLabel(pred, i - 1)} is recorded \u2014 keeping the CONTINUE FROM `
                      + `already set (${st.cont.file})`);
          }

          /* The look is for CUTS by default. A linked clip already has the
             guide at the seam and the seam reference holding the subject past
             it, and on some shots a look reference from the same clip on top
             competes rather than helps. "on links" opts the links in too: one
             latent frame (5f) of the clearest moment, there to establish the
             room and the grade for the whole clip - it carries no timing. */
          if (!state.upscale && !state.derope && look && pred && (!linked || lookLinks)) {
            /* Where the look comes from. A cut takes the clip just before it.
               A link takes the FIRST clip of its chain: every link re-rendered
               from the one before drifts a little (the jazz test came back
               baked after six), so the look is pinned to the clean start of
               the chain rather than relayed from clip to clip. Falls back to
               the clip before when the chain start has no render recorded. */
            let si = i - 1;
            if (linked) {
              const c = chainStart(p, i);
              if (p.shots[c] && p.shots[c].lastOut) si = c;
            }
            const lookFrom = (p.shots[si] && p.shots[si].lastOut) || null;
            if (!lookFrom) {
              console.log(`[H3 Studio] Render: no render of ${shotLabel(p.shots[si], si)} recorded, `
                        + `no look to carry into ${shotLabel(sh, i)}`);
            } else {
              run.note = "carrying the look from " + shotLabel(p.shots[si], si) + "\u2026"; paintRun();
              const slot = st.slots.videos[0];
              await raceCancel(adoptInto(slot, lookFrom, { silent: true, reference: true }));
              slot.carry = true; slot.runLook = true;
              run.note = "choosing the clearest window\u2026"; paintRun();
              const got = await raceCancel(applySmartSpan(slot));
              if (got) {
                console.log(`[H3 Studio] Render: carry window `
                          + `${got.start.toFixed(2)}s..${got.end.toFixed(2)}s `
                          + `(${got.frames}f, score ${got.score})`
                          + (got.note ? ` \u2014 ${got.note}` : ""));
              }
              render(); commit(); stash();
            }
          }

          if (!ownsRun(state.id)) { handedOver = true; break; }
          run.note = "queued, waiting for the render\u2026"; paintRun();
          id = await raceCancel(queueOnce());
          state.promptId = id; saveRun(state);
        }
        run.promptId = id;

        const entry = await raceCancel(waitForPrompt(id));
        /* Rebuilt while we waited: the new panel records this render. */
        if (!ownsRun(state.id)) { handedOver = true; break; }
        const out = videoFromHistory(entry);
        if (!out) {
          throw new Error("that render produced no video file \u2014 is Glide Video "
                        + "(or another video output) connected in the graph?");
        }
        /* Recorded on the clip, so the next link can find it from any scope,
           in this run or a later one. */
        {   /* a de-rope is recorded apart: the draft keeps the take it was made from */
          const rk = state.upscale ? "lastUp" : state.derope ? "lastDerope" : "lastOut";
          sh[rk] = { name: out.name,
                     subfolder: out.subfolder || "", type: out.type || "output", t: Date.now() };
          storeRecord(proj(), sh, rk, sh[rk]);
        }
        refreshLatentsSoon();
        run.made.push(out.name);
        run.durs.push(Date.now() - run.clipT0);
        run.promptId = null; run.step = null; run.nodeName = "";
        state.made = run.made.slice();
        state.k = k + 1; state.promptId = null;
        commit();
        saveRun(state);
        console.log(`[H3 Studio] Render: ${shotLabel(sh, i)} `
                  + `(${k + 1}/${queue.length}) \u2192 ${out.name}`);

        if (run.cancel) { stopped = true; break; }
      }
    } catch (err) {
      stopped = true;
      if (String(err && err.message) === "cancelled") {
        console.log("[H3 Studio] Render: stopped");
      } else {
        console.error("[H3 Studio] Render stopped:", err);
        /* Clips already finished stay finished, and each one has its render
           recorded, so the run can be picked up from where it stopped. */
        alert(`H3 Studio \u2014 Render stopped at clip ${run.i + 1}:\n\n`
              + `${err && err.message ? err.message : err}\n\n`
              + `${run.made.length} clip${run.made.length === 1 ? "" : "s"} finished and kept.`);
      }
    } finally {
      if (handedOver) {
        /* Someone else drives it now; leave the saved run alone. */
        console.log("[H3 Studio] Render: handed over to the rebuilt panel");
        if (run) run.waiters = [];
        run = null;
        paintRun();
      } else {
        clearRun();
        const made = run ? run.made.slice() : [];
        if (run) run.waiters = [];
        run = null;
        paintRun();
        /* Back to the clip the run started from, so the panel is where it was */
        if (p.shots[state.startIdx]) switchTo(state.startIdx);
        renderShots();
        if (!stopped && made.length) {
          console.log(`[H3 Studio] Render: done, ${made.length} clip(s), `
                    + `last file ${made[made.length - 1]}`);
          /* More than one clip and one-clip renders: put the film together
             now, so the run ends on the film rather than on its last clip. */
          /* One clip re-rendered inside a chain counts too: its film is out of
             date now, so the chain is put back together around it. */
          const inChain = scopeRange("chain", state.startIdx).length > 1;
          if ((made.length > 1 || inChain) && joinOutputsClips())
            assembleFilm(made.length === 1 ? { auto: true, scope: "chain" } : { auto: true });
        }
      }
    }
  }

  function switchTo(i) {
    const p = proj();
    if (i === p.idx || !p.shots[i]) return;
    stash();
    p.idx = i;
    load(JSON.stringify(p.shots[i].state));
    commit(); paintShotsBtn(); paintPresetName(); shotsFocus = i; renderShots();
  }

  function delShot(i) {
    const p = proj();
    const s = p.shots[i];
    if (!s) return;
    if (!confirm(`Delete ${shotLabel(s, i)}?`)) return;
    snapProject("before deleting " + shotLabel(s, i));
    const before = linkPreds(p);
    p.shots.splice(i, 1);
    if (!p.shots.length) p.idx = -1;
    else if (p.idx > i) p.idx--;
    else if (p.idx === i) {
      p.idx = Math.min(i, p.shots.length - 1);
      load(JSON.stringify(p.shots[p.idx].state));
    }
    healLinks(p, before);
    commit(); paintShotsBtn(); paintPresetName(); renderShots();
  }

  /* One place that flips the skip flag, because it is now reachable from three
     of them: the dot in the project list, the dot on the timeline block, and
     Alt-click on the block itself. renderShots repaints the panel; the timeline
     repaints because the skipped flag is part of its signature. */
  function toggleSkip(i) {
    const p = proj();
    const sh = p.shots[i];
    if (!sh) return;
    sh.off = !sh.off;
    commit(); renderShots(); paintTimeline();
  }

  function moveShot(i, d) {
    const p = proj();
    const j = i + d;
    if (j < 0 || j >= p.shots.length) return;
    const before = linkPreds(p);
    const [it] = p.shots.splice(i, 1);
    p.shots.splice(j, 0, it);
    if (p.idx === i) p.idx = j;
    else if (p.idx === j) p.idx = i;
    shotsFocus = j;
    healLinks(p, before);
    commit(); paintShotsBtn(); paintPresetName(); renderShots();
  }

  /* ---------------------------------------------------------- Paste prompts
   * One text with every clip's prompt, each under a marker line - C1, C1:,
   * Clip 1, ## Clip 1, [C1], **Clip 1 - the wake** - and each section goes
   * to that clip's prompt. Text after the marker names the clip. Only the
   * TEXT moves: each clip keeps its own references, which the @image tokens
   * in the text have to match (the Prompt check strip says when they do not).
   *
   * A marker has to be a short line of its own, and a name has to be set off
   * by a separator (C3 - ambush, C3: ambush), so prose that happens to start
   * with "Clip 2 shows..." is never taken for one. "Shot" is NOT a marker:
   * one clip holds several shots and its prompt talks about them. */
  const CLIP_MARK = /^\s*(?:#{1,6}\s*)?(?:\*\*|__)?\s*\[?\s*(?:c|clip)\s*0*(\d{1,3})\s*\]?\s*(?:\*\*|__)?\s*(?:[:.\-\u2013\u2014|)]\s*(.*?))?\s*(?:\*\*|__)?\s*$/i;
  function clipName(raw) {
    let n = String(raw || "").replace(/[*_`"\u201c\u201d]/g, "").trim();
    /* a length or a time is not a name: "(12s)", "12.25 s", "0:12-0:24" */
    n = n.replace(/^[([]?\s*[\d.:\s\u2192>-]+\s*(?:s|sec|secs|seconds|f|frames)?\s*[)\]]?$/i, "").trim();
    n = n.replace(/\s*[([][\d.:\s]+(?:s|sec|secs|seconds|f|frames)?[)\]]\s*$/i, "").trim();
    return n ? n.slice(0, 40) : "";
  }
  function splitClipPrompts(text) {
    const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
    const secs = [];
    let cur = null, before = 0;
    for (const line of lines) {
      const m = line.length <= 90 ? CLIP_MARK.exec(line) : null;
      if (m && +m[1] >= 1) {
        cur = { n: +m[1], name: clipName(m[2]), lines: [] };
        secs.push(cur);
        continue;
      }
      if (cur) cur.lines.push(line);
      else if (line.trim() && !/^\s*```/.test(line)) before += line.trim().length;
    }
    for (const sec of secs) {
      /* code fences come along when a prompt is copied out of a chat */
      const body = sec.lines.filter((l) => !/^\s*```[\w-]*\s*$/.test(l));
      while (body.length && !body[0].trim()) body.shift();
      while (body.length && !body[body.length - 1].trim()) body.pop();
      sec.text = body.join("\n");
      delete sec.lines;
    }
    return { secs, before };
  }

  function pastePrompts() {
    stash();
    const wrap = el("div", "gcast-modal");
    const sheet = el("div", "gcast-sheet wide");
    const body = el("div", "body");
    const hint = el("div", "hint");
    hint.innerHTML = "Paste the prompts for several clips in one go. Each clip starts on a line of its own: "
      + "<b>C1</b>, <b>C2:</b>, <b>Clip 3</b>, <b>## Clip 4</b>\u2026 Text after the marker "
      + "(<b>C3 \u2014 ambush</b>) names the clip. Only the prompt text changes; every clip keeps "
      + "its references.";
    const tx = el("textarea");
    tx.placeholder = "C1 \u2014 the wake\nsubject_definitions:\n@image1 is \u2026\n\nC2 \u2014 biscuit\n\u2026";
    tx.spellcheck = false;
    const pv = el("div", "gcast-pp");
    body.append(hint, tx, pv);
    const foot = el("div", "foot");
    const bCancel = el("button", "gcast-btn ghost", "Cancel");
    const bGo = el("button", "gcast-btn go", "Apply");
    foot.append(bCancel, bGo);
    sheet.append(el("h3", null, "Paste prompts"), body, foot);
    wrap.append(sheet);

    let parsed = { secs: [], before: 0 };
    const preview = () => {
      const p = proj();
      parsed = splitClipPrompts(tx.value);
      pv.replaceChildren();
      const have = Math.max(p.shots.length, p.idx < 0 ? 1 : 0);
      const seen = new Map();
      parsed.secs.forEach((sec) => seen.set(sec.n, sec));      // a repeat: last one wins
      const rows = [...seen.values()].sort((a, b) => a.n - b.n);
      rows.forEach((sec) => {
        const i = sec.n - 1;
        const r = el("div", "r" + (i >= have ? " new" : ""));
        const target = i < p.shots.length ? shotLabel(p.shots[i], i) : `new Clip ${sec.n}`;
        r.append(el("span", "c", `C${sec.n} \u2192 ${target}`));
        if (sec.name) r.append(el("span", "nm", `\u201c${sec.name}\u201d`));
        const first = sec.text.split("\n").find((l) => l.trim()) || "(empty)";
        r.append(el("span", "tx", `${sec.text.length} chars \u00b7 ${first.trim()}`));
        pv.append(r);
      });
      const warn = [];
      if (!rows.length && tx.value.trim()) warn.push("no C1 / Clip 1 marker found \u2014 each clip has to start on its own line");
      if (parsed.secs.length > rows.length) warn.push("a clip number appears twice \u2014 the last one is used");
      if (parsed.before) warn.push(`${parsed.before} characters before the first marker are left out`);
      const empty = rows.filter((s) => !s.text.trim()).map((s) => "C" + s.n);
      if (empty.length) warn.push(`${empty.join(", ")} ${empty.length === 1 ? "is" : "are"} empty \u2014 skipped`);
      const extra = rows.length ? Math.max(0, rows[rows.length - 1].n - have) : 0;
      if (extra) warn.push(`${extra} more clip${extra === 1 ? "" : "s"} than the project has \u2014 Apply will ask before adding them`);
      warn.forEach((w) => pv.append(el("div", "w", w)));
      bGo.disabled = !rows.some((s) => s.text.trim());
      bGo.textContent = rows.length ? `Apply to ${rows.filter((s) => s.text.trim()).length} clip${rows.length === 1 ? "" : "s"}` : "Apply";
      return rows.filter((s) => s.text.trim());
    };

    const close = () => { wrap.remove(); document.removeEventListener("keydown", onKey, true); };
    const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
    document.addEventListener("keydown", onKey, true);
    for (const t of ["pointerdown", "pointerup", "wheel", "keydown", "keyup", "copy", "paste", "cut"]) {
      sheet.addEventListener(t, (e) => e.stopPropagation());
    }
    wrap.addEventListener("pointerdown", (e) => { if (e.target === wrap) close(); });
    tx.addEventListener("input", preview);
    bCancel.onclick = close;
    bGo.onclick = () => {
      const rows = preview();
      if (!rows.length) return;
      const p = proj();
      stash();
      const have = Math.max(p.shots.length, p.idx < 0 ? 1 : 0);
      const top = rows[rows.length - 1].n;
      let upto = have;
      if (top > have) {
        const add = top - have;
        if (confirm(`H3 Studio: the text has clips up to C${top}, the project has ${have}.\n\n`
                    + `Add ${add} clip${add === 1 ? "" : "s"}? They copy the current clip's references and settings.\n`
                    + "Cancel fills only the clips that exist.")) upto = top;
      }
      snapProject("before Paste prompts");
      seedFromScreen(p);
      while (p.shots.length < upto) p.shots.push({ id: uid(), name: "", state: inheritedState() });
      let done = 0, named = 0;
      for (const sec of rows) {
        const i = sec.n - 1;
        if (i >= p.shots.length) continue;
        const sh = p.shots[i];
        if (i === p.idx) { st.prompt = sec.text; ta.value = sec.text; }
        else { sh.state = sh.state || clone(st); sh.state.prompt = sec.text; }
        if (sec.name) { sh.name = sec.name; named++; }
        done++;
      }
      console.log(`[H3 Studio] Paste prompts: ${done} clip(s) filled`
                  + (named ? `, ${named} named` : "") + (upto > have ? `, ${upto - have} added` : ""));
      close();
      render(); commit(); paintShotsBtn(); paintPresetName();
      tlSig = ""; paintTimeline();
    };

    document.body.append(wrap);
    preview();
    setTimeout(() => tx.focus(), 0);
  }

  async function importShot() {
    const files = await pickFilesForOpen();
    if (!files.length) return;
    busy(files.length > 1 ? `importing ${files.length}\u2026` : "importing\u2026");
    const failed = [];
    try {
      const p = proj();
      stash();
      snapProject("before Import");
      seedFromScreen(p);
      /* name order, so a folder of shot-01 … shot-12 lands in film order */
      files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
      for (const f of files) {
        try {
          const { state } = await stateFromFile(f);
          p.shots.push({
            id: uid(),
            name: f.name.replace(/\.(h3\.json|h3pack|json|zip)$/i, ""),
            state: parseInitial(JSON.stringify(state)),
          });
        } catch (e) {
          console.warn("[H3 Studio] could not import " + f.name, e);
          failed.push(f.name);
        }
      }
      p.idx = p.shots.length - 1;
      load(JSON.stringify(p.shots[p.idx].state));
      commit(); paintShotsBtn(); paintPresetName(); shotsFocus = p.idx; renderShots();
      if (failed.length) alert("H3 Studio: could not import \u2014 " + failed.join(", "));
    } catch (e) {
      alert("H3 Studio: could not import \u2014 " + e);
    } finally { busy(null); }
  }

  /* Whitelisted like a clip state: only these keys come in from a file. */
  function cleanSong(o) {
    if (!o || typeof o !== "object" || !o.file) return null;
    const n = (v, d) => (Number.isFinite(+v) ? +v : d);
    return {
      file: String(o.file),
      dur: Math.max(0, n(o.dur, 0)),
      start: Math.max(0, n(o.start, 0)),
      strength: Math.min(1, Math.max(0, n(o.strength, 1))),
      on: o.on !== false,
      len: alignFrames(n(o.len, 243)),
    };
  }

  function projectBlob() {
    const p = proj();
    return new Blob([JSON.stringify({
      meta: { app: "H3 Studio project", version: 1, links: 1, saved: new Date().toISOString() },
      name: p.name || "", idx: p.idx, shots: p.shots,
      song: p.song || null,
    }, null, 1)], { type: "application/json" });
  }

  async function saveProject(asNew) {
    const p = proj();
    stash();
    if (!p.shots.length) { alert("H3 Studio: this project has no clips yet."); return; }
    if (asNew) projHandle = null;
    const blob = projectBlob();
    const stem = (p.name || "h3-project").replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "-") || "h3-project";
    const suggested = stem + ".h3proj.json";
    try {
      /* Dialog and permission first, nothing disabled yet: a dialog that
         never answers must not take the toolbar with it (issue 44). */
      let handle = projHandle;
      if (handle && !(await canWrite(handle))) handle = null;
      if (!handle && canSavePicker()) {
        try {
          handle = await withPicker(() => window.showSaveFilePicker({
            suggestedName: suggested,
            types: [{ description: "H3 Studio project", accept: { "application/json": [".json"] } }],
          }));
        } catch (e) {
          if (e && e.name === "AbortError") return;
          markPickerBroken(e, "save");
        }
      }
      busy("saving project\u2026");
      let wrote = false;
      if (handle) {
        try {
          await writeHandle(handle, blob);
          projHandle = handle; projLabel = handle.name;
          wrote = true;
        } catch (e) {
          console.warn("[H3 Studio] could not write " + handle.name + ", downloading instead", e);
          projHandle = null;
          downloadInstead(blob, suggested, "project",
                          `could not write \u201c${handle.name}\u201d (${whyText(e)})`);
          projLabel = suggested;
          wrote = true;
        }
      }
      /* Download fallback: no File System Access here, or the dialog
       * refused us. Either way the project is not lost, and it is said out
       * loud - a silent save reads as a save that did not happen. */
      if (!wrote) {
        downloadInstead(blob, suggested, "project");
        projLabel = suggested;
        wrote = true;
      }
      /* Snapshot AFTER a write that actually happened, never after an
       * abandoned dialog. Revert then means "back to what I last saved",
       * which is the useful reading whenever nothing destructive has
       * happened since - and if something has, that action took its own
       * snapshot and this one is already gone. */
      if (wrote) { p.file = projLabel; commit(); snapProject("as last saved"); }
      renderShots();
    } catch (e) {
      alert("H3 Studio: could not save the project \u2014 " + e);
    } finally { busy(null); }
  }

  /* Close the project without touching the shot on screen. Clearing the list
   * and wiping the node are different wishes: the usual reason to start a new
   * project is that the shot you are looking at is the first one of it, so it
   * is kept and the next Add makes it Shot 1. "Blank" still gives an empty
   * node when that is what you want. */
  function newProject() {
    const p = proj();
    if (p.shots.length) {
      const n = p.shots.length;
      const ok = confirm(
        `Close ${p.name || "this project"} and its ${n} clip${n > 1 ? "s" : ""}?\n\n` +
        "The clip on screen is kept. Anything you have not written to a project file is gone.");
      if (!ok) return;
    }
    /* The list goes, the copy stays: Revert is the way back. */
    snapProject("before New");
    node.properties.gcast_project = { name: "", shots: [], idx: -1 };
    projHandle = null; projLabel = "";
    commit(); paintShotsBtn(); paintPresetName(); renderShots();
  }

  /* A packed project: one zip, every shot, media inside, dedup shared across
   * shots. The .h3proj.json stays the working file; this is the deliverable.
   * So packing always asks where to put it and never becomes projHandle -
   * otherwise "Save project" would start silently rewriting a huge export. */
  async function packProject() {
    const p = proj();
    stash();
    if (!p.shots.length) { alert("H3 Studio: this project has no clips yet."); return; }
    const stem = (p.name || "h3-project").replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "-") || "h3-project";
    /* Named .h3proj.zip rather than .h3projpack: it IS a zip, and an
     * extension the OS recognises is one less thing to explain to whoever
     * you hand it to. openProject still accepts the old .h3projpack. */
    const suggested = stem + ".h3proj.zip";

    /* Where to put it is asked FIRST. Packing fetches every piece of media,
     * and by the end of that the click is long gone - Chrome then refuses
     * the dialog and the pack could only ever be downloaded (issue 44). */
    let handle = null;
    if (canSavePicker()) {
      try {
        handle = await withPicker(() => window.showSaveFilePicker({
          suggestedName: suggested,
          types: [{ description: "H3 Studio project pack",
                    accept: { "application/zip": [".zip", ".h3projpack"] } }],
        }));
      } catch (e) {
        if (e && e.name === "AbortError") return;
        markPickerBroken(e, "save");
      }
    }

    busy("packing project\u2026");
    try {
      const shots = clone(p.shots);
      shots.forEach((s) => { delete s.lastOut; delete s.lastUp; delete s.lastDerope; });  // paths on this machine only
      const entries = [];
      const add = makeAssetAdder(entries, new Map(), new Set());
      for (const s of shots) await packSlots(s.state.slots, add);
      const song = p.song && p.song.file ? clone(p.song) : null;
      if (song) await add(song, true);           // the song is packed as-is

      const enc = new TextEncoder();
      entries.unshift({ name: "project.json", data: enc.encode(JSON.stringify({
        meta: { app: "H3 Studio project", version: 1, packed: true, links: 1,
                shots: shots.length, saved: new Date().toISOString() },
        name: p.name || "", idx: p.idx, shots, song,
      }, null, 1)) });

      /* The zip writer uses 32-bit offsets and sizes (no ZIP64) and stores
       * entries uncompressed, so the whole archive has to stay under 4 GB.
       * Video reference clips are packed WHOLE - trim points are metadata -
       * so a few masters get there faster than you would think. Better to
       * say so now than to hand someone a silently corrupt file. */
      let total = 0;
      for (const e of entries) total += e.data.length;
      if (total > 3.8e9) {
        /* the dialog already made an empty file under that name */
        if (handle && handle.remove) { try { await handle.remove(); } catch (_) {} }
        const gb = (total / 1e9).toFixed(1);
        alert(`H3 Studio: this project would pack to about ${gb} GB, past the 4 GB `
            + `limit of the pack format. Trim or re-encode the reference videos `
            + `first \u2014 they are stored whole, however short the trim window is.`);
        return;
      }
      const blob = await zipWrite(entries);

      if (handle) {
        try {
          await writeHandle(handle, blob);
        } catch (e) {
          console.warn("[H3 Studio] could not write " + handle.name + ", downloading instead", e);
          downloadInstead(blob, suggested, "project pack",
                          `could not write \u201c${handle.name}\u201d (${whyText(e)})`);
        }
      } else {
        downloadInstead(blob, suggested, "project pack");
      }
    } catch (e) {
      alert("H3 Studio: could not pack the project \u2014 " + e);
    } finally { busy(null); }
  }

  async function openProject(picked) {
    if (!picked) picked = await pickFileForOpen();
    if (!picked) return;
    busy("loading project\u2026");
    try {
      const isPack = /\.(h3projpack|zip)$/i.test(picked.file.name);
      let d, remap = null;

      if (isPack) {
        const map = await zipRead(await fileBytes(picked.file));
        const raw = map.get("project.json");
        if (!raw) throw new Error("pack has no project.json");
        d = JSON.parse(new TextDecoder().decode(raw));
        /* restore each asset once, however many shots point at it */
        remap = new Map();
        for (const [name, data] of map) {
          if (!name.startsWith("assets/")) continue;
          const base = name.slice(7);
          try {
            remap.set(base, await uploadFile(new File([new Blob([data])], base)));
          } catch (e) {
            console.warn("[H3 Studio] could not restore " + base, e);
          }
        }
      } else {
        d = JSON.parse(await fileText(picked.file));
      }

      if (!d || !Array.isArray(d.shots)) throw new Error("not an H3 Studio project file");
      const p = proj();
      /* opening replaces whatever is in the list, same as closing it */
      if (p.shots.length && !confirm(
            `Replace the current project (${p.shots.length} clip${p.shots.length > 1 ? "s" : ""}) ` +
            `with ${picked.file.name}?`)) return;
      snapProject("before opening " + picked.file.name);
      p.name = typeof d.name === "string" ? d.name : "";
      /* every shot goes through parseInitial, so a project written by an
       * older build cannot smuggle in fields this one does not know */
      p.shots = d.shots.map((s) => ({
        id: (s && s.id) ? String(s.id) : uid(),
        name: (s && typeof s.name === "string") ? s.name : "",
        /* Skipped state travels with the project - reopening a file and finding
           every clip re-enabled would silently re-queue work you had set aside. */
        off: !!(s && s.off),
        /* Only a palette member survives the round trip - see tlColour(). */
        colour: (s && SHOT_COLOURS.indexOf(s.colour) >= 0) ? s.colour : "",
        link: !!(s && s.link),
        /* Where this clip's last render went. A packed project drops it -
           it names a file in someone else's output folder. */
        lastOut: (s && s.lastOut && typeof s.lastOut.name === "string")
          ? { name: s.lastOut.name,
              subfolder: typeof s.lastOut.subfolder === "string" ? s.lastOut.subfolder : "",
              type: typeof s.lastOut.type === "string" ? s.lastOut.type : "output" }
          : null,
        lastUp: pickOf(s && s.lastUp),
        lastDerope: pickOf(s && s.lastDerope),
        state: parseInitial(JSON.stringify((s && s.state) || {})),
      }));
      /* A file written before links has no link fields at all, so infer them
         the same way an old workflow is migrated. A file that says it knows
         about links is taken at its word, even with none set. */
      p.song = cleanSong(d.song);
      if (!p.song) delete p.song;
      if (!(d.meta && d.meta.links)) inferLinks(p.shots);
      if (p.shots[0]) p.shots[0].link = false;
      p.shots.forEach((s) => { if (!s.lastOut) delete s.lastOut; if (!s.lastUp) delete s.lastUp;
                               if (!s.lastDerope) delete s.lastDerope; });
      node.properties.gcast_links = 1;
      if (remap) {
        const fix = (it) => { if (it && it.file && remap.has(it.file)) it.file = remap.get(it.file); };
        p.shots.forEach((s) => {
          const sl = s.state.slots || {};
          fix(sl.first); fix(sl.last);
          (sl.images || []).forEach(fix);
          (sl.videos || []).forEach(fix);
          (sl.audios || []).forEach(fix);
        });
        fix(p.song);
      }
      p.idx = p.shots.length ? Math.min(Math.max(0, +d.idx || 0), p.shots.length - 1) : -1;
      /* a pack is an import, not a working file - don't let Save write over it */
      projHandle = isPack ? null : (picked.handle || null);
      projLabel = picked.file.name;
      p.file = isPack ? "" : projLabel;
      if (p.idx >= 0) load(JSON.stringify(p.shots[p.idx].state));
      commit(); paintShotsBtn(); paintPresetName(); renderShots();
    } catch (e) {
      alert("H3 Studio: could not open the project \u2014 " + e);
    } finally { busy(null); }
  }

  /* ---- the panel ---- */

  /* ---- node settings ------------------------------------------------
   * Defaults that belong to the node rather than to a clip: they hold across
   * every clip in the project and ride along in the workflow. Read through
   * settings() so a workflow saved before a key existed still gets its
   * default instead of undefined.
   */
  /* seamRef defaults OFF (seamRefV 4). Measured 2026-10-13 on a linked clip
     that changes location: H3 took the reference tail - which carries no
     timing - and played it back over the LAST ~22 frames of the clip, so
     the next link continued from the old place. The guide alone holds the
     join. Every workflow saved before v4 is switched off once; turning it
     back on after that sticks. */
  const SETTING_DEFAULTS = { seamRef: false, seamRefV: 4, clipList: false, overlap: 22, takesAll: false, bandUp: false, freeVram: false };
  function settings() {
    node.properties = node.properties || {};
    const cur = node.properties.gcast_settings;
    const had = (cur && typeof cur === "object") ? cur : {};
    const merged = Object.assign({}, SETTING_DEFAULTS, had);
    if (!(had.seamRefV >= 4)) { merged.seamRef = false; }
    merged.seamRefV = 4;
    node.properties.gcast_settings = merged;
    return merged;
  }

  const setPanel = el("div", "gcast-shots gcast-set");
  setPanel.style.display = "none";
  document.body.append(setPanel);
  let setOpen = false;

  function paintSettings() {
    const cfg = settings();
    setPanel.textContent = "";
    const head = el("div", "gcast-shots-head");
    head.append(el("div", "gcast-shots-title", "Settings"));
    head.append(el("div", "gcast-shots-file", `build ${H3_BUILD}`));
    setPanel.append(head);

    /* One line per setting, explanations in the tooltips. */
    const row = el("label", "gcast-set-row line");
    const cb = el("input"); cb.type = "checkbox"; cb.checked = !!cfg.seamRef;
    row.append(cb, el("div", "t", "Reference video tail on continuation"));
    row.title = "Puts the same tail the guide uses into video " + (SEAM_REF_SLOT + 1)
      + " as well. Off by default: H3 can play that tail back at the END of the "
      + "clip, and the next link then continues from the old shot. Can hold the "
      + "look better on a clip that stays in the same place.";
    cb.onchange = () => {
      settings().seamRef = cb.checked;
      commit();
    };
    setPanel.append(row);

    /* Continuation overlap. 22 is the tested default; 39 hands the next clip
       more of the previous one's motion, at the cost of re-rendering more of
       it. Only grid sizes exist, so it is a choice of two, not a number. */
    const trow = el("label", "gcast-set-row line");
    const tcb = el("input"); tcb.type = "checkbox"; tcb.checked = !!cfg.takesAll;
    trow.append(tcb, el("div", "t", "Show takes without a latent"));
    trow.title = "The Takes list (right-click a clip) normally hides renders with no "
      + "saved latent beside them: they cannot be upscaled or held, and test runs "
      + "pile them up. Tick to list every render.";
    tcb.onchange = () => { settings().takesAll = tcb.checked; commit(); };
    setPanel.append(trow);

    const brow = el("label", "gcast-set-row line");
    const bcb = el("input"); bcb.type = "checkbox"; bcb.checked = !!cfg.bandUp;
    brow.append(bcb, el("div", "t", "Show upscale latents on the band outside upscale mode"));
    brow.title = "The orange chunk over the latent band is each clip's upscale tail "
      + "latent (dashed = none saved). It always shows in upscale mode; tick to see it "
      + "in the draft workflow too.";
    bcb.onchange = () => { settings().bandUp = bcb.checked; commit(); tlSig = ""; paintTimeline(); };
    setPanel.append(brow);

    /* Free VRAM before sampling. Off by default: it costs a reload of the
       model each run, and only earns that when renders stall at random. */
    const vrow = el("label", "gcast-set-row line");
    const vcb = el("input"); vcb.type = "checkbox"; vcb.checked = !!cfg.freeVram;
    vrow.append(vcb, el("div", "t", "Free VRAM before sampling"));
    vrow.title = "Once the prompt and references are encoded, unload every model and "
      + "empty the GPU cache, so the sampler loads H3 into a clean card. Fixes renders "
      + "that crawl at random until you purge the models by hand. Costs a few seconds "
      + "per run to reload the model.";
    vcb.onchange = () => { settings().freeVram = vcb.checked; commit(); };
    setPanel.append(vrow);

    const orow = el("div", "gcast-set-row line");
    orow.append(el("div", "t", "Continuation overlap"));
    orow.title = "How much of the previous clip a linked clip continues from. "
      + "22 frames (0.9s) is the tested default; 39 (1.6s) carries more motion "
      + "through the join but re-renders more of it. Applies to the next "
      + "adoption - a CONTINUE FROM already filled keeps its window.";
    const oseg = el("div", "gcast-seg small");
    [22, 39].forEach((v) => {
      const b = el("button", null, `${v}f`);
      b.setAttribute("aria-pressed", String(overlapFrames() === v));
      b.onclick = (e) => {
        e.stopPropagation();
        settings().overlap = v;
        commit(); render(); paintSettings();
      };
      oseg.append(b);
    });
    orow.append(oseg);
    setPanel.append(orow);

    /* Save latent. What Glide Video writes beside each draft, through the
       save_latent output -> Glide Video's save_latent_in. full also writes
       the tail, so chaining keeps working; it is the only mode a take can be
       upscaled from later. */
    const srow = el("div", "gcast-set-row line");
    srow.append(el("div", "t", "Save latent"));
    srow.title = "What Glide Video saves next to each draft render. Wire H3 Studio's "
      + "save_latent output into Glide Video's save_latent_in.\n"
      + "full - the whole latent (.h3full, ~30 MB) AND the tail: latent hold works "
      + "and the take can be upscaled later. Default.\n"
      + "tail - only the .h3latent (~5 MB): latent hold works, no upscale later.\n"
      + "off - nothing saved.\n"
      + "The upscale pass always saves the tail, whatever this says.";
    const sseg = el("div", "gcast-seg small lat");
    ["full", "tail", "off"].forEach((v) => {
      const b = el("button", null, v);
      /* Upscale mode always saves the tail (the node forces it on its
         save_latent output), so the switch says so and stays put. */
      const upm = upscaleOn();
      b.setAttribute("aria-pressed", String((upm ? "tail" : saveLatentMode()) === v));
      if (upm) { b.disabled = true; b.title = "Upscale mode: always tail"; }
      b.onclick = (e) => {
        e.stopPropagation();
        settings().saveLatent = v;
        commit(); paintSettings();
      };
      sseg.append(b);
    });
    srow.append(sseg);
    setPanel.append(srow);

    /* Project latents. Every render with a latent wired leaves a ~30 MB
       .h3latent beside it, and they are only needed to continue FROM that
       clip - so once a chain is finished they are dead weight. Scans first
       and says how much, then deletes on a confirm. The server decides which
       files those are (see project_latents); the browser only names the
       project's renders. */
    const lrow = el("div", "gcast-set-row line");
    lrow.append(el("div", "t", "Project latents"));
    lrow.title = "Each render saves a small .h3latent (~5 MB) next to its video for "
      + "latent hold. Delete them once the chain is finished - continuing from a "
      + "clip afterwards falls back to the normal guide.";
    const bDel = el("button", "gcast-btn ghost small", "Delete\u2026");
    lrow.append(bDel);
    /* results show on the button for a few seconds - no extra line */
    const ldesc = { set textContent(t) {
      bDel.textContent = t; bDel.title = t;
      setTimeout(() => { if (bDel.isConnected) bDel.textContent = "Delete\u2026"; }, 4000);
    } };
    const picks = () => {
      const p = proj();
      return (p && Array.isArray(p.shots) ? p.shots : [])
        .map((s) => s && s.lastOut).filter((o) => o && o.name);
    };
    const ask = async (del) => {
      const r = await api.fetchApi("/cglide/latents", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ picks: picks(), delete: !!del }),
      });
      if (r.status !== 200) throw new Error(`latents ${r.status}`);
      return r.json();
    };
    bDel.onclick = async (e) => {
      e.stopPropagation();
      if (!picks().length) { ldesc.textContent = "No renders yet"; return; }
      bDel.disabled = true;
      try {
        const scan = await ask(false);
        if (!scan.count) { ldesc.textContent = "None found"; return; }
        const mb = (scan.bytes / 1048576).toFixed(0);
        if (!confirm(`Delete ${scan.count} latent file${scan.count === 1 ? "" : "s"} `
                   + `(${mb} MB) from this project's render folders?\n\n`
                   + "Videos are not touched. Continuing from these clips later "
                   + "will use the normal guide instead of latent hold.")) return;
        const done = await ask(true);
        ldesc.textContent = `Deleted ${done.deleted} (${mb} MB)` + (done.failed ? ` \u00b7 ${done.failed} failed` : "");
        refreshLatentsSoon();
      } catch (err) {
        console.error("[H3 Studio] latent cleanup failed:", err);
        ldesc.textContent = "Error - see console";
      } finally {
        bDel.disabled = false;
      }
    };
    setPanel.append(lrow);
  }

  function placeSet() {
    const r = bGear.getBoundingClientRect();
    setPanel.style.left =
      Math.max(8, Math.min(window.innerWidth - 298, r.right - 290)) + "px";
    setPanel.style.top = (r.bottom + 6) + "px";
  }
  function outsideSet(e) {
    if (setPanel.contains(e.target) || bGear.contains(e.target)) return;
    closeSet();
  }
  function closeSet() {
    setOpen = false;
    setPanel.style.display = "none";
    document.removeEventListener("pointerup", outsideSet, true);
  }
  bGear.onclick = (e) => {
    e.stopPropagation();
    if (setOpen) { closeSet(); return; }
    setOpen = true;
    setPanel.style.display = "";
    paintSettings(); placeSet();
    setTimeout(() => document.addEventListener("pointerup", outsideSet, true), 0);
  };

  const shotsPanel = el("div", "gcast-shots");
  shotsPanel.style.display = "none";
  document.body.append(shotsPanel);   // outside the node: a popup inside it reflows the layout

  /* Hangs under the button by default, but the panel is head + list + three
   * footer rows and the footers are where Render all lives. On a 1080p screen
   * with the node low on the canvas there is not enough room below for all of
   * that, and the list used to keep its own 420px so the bottom rows simply
   * left the viewport with no way to reach them - the page does not scroll and
   * only the list does. So: measure the room on screen, hand it to the panel as
   * a max-height and let the list shrink into it, and flip above the button
   * when below is too tight to be worth using. */
  const SHOTS_W = 336, SHOTS_PAD = 8, SHOTS_GAP = 6, SHOTS_MIN = 200;
  function placeShots() {
    const r = bShots.getBoundingClientRect();
    const vh = window.innerHeight;
    const below = vh - r.bottom - SHOTS_GAP - SHOTS_PAD;
    const above = r.top - SHOTS_GAP - SHOTS_PAD;
    /* Only flip when going up actually buys room: a button near the top of the
       screen has little above it and flipping there would make things worse. */
    const up = below < SHOTS_MIN && above > below;
    const room = Math.max(SHOTS_MIN, up ? above : below);
    shotsPanel.style.maxHeight = room + "px";
    shotsPanel.style.left =
      Math.max(SHOTS_PAD,
               Math.min(window.innerWidth - SHOTS_W - SHOTS_PAD, r.right - SHOTS_W)) + "px";
    /* Read the height AFTER the cap is written, then clamp: with a viewport
       shorter than the panel's own minimum the clamp is what keeps the footer
       on screen at all. */
    const h = shotsPanel.offsetHeight;
    const top = up ? r.top - SHOTS_GAP - h
                   : Math.min(r.bottom + SHOTS_GAP, vh - SHOTS_PAD - h);
    shotsPanel.style.top = Math.max(SHOTS_PAD, top) + "px";
  }

  function outsideShots(e) {
    if (shotsPanel.contains(e.target) || bShots.contains(e.target)) return;
    closeShots();
  }

  function openShots() {
    shotsOpen = true;
    shotsPanel.style.display = "";
    placeShots(); renderShots();
    /* Dismiss on pointerUP, never pointerdown: taking the panel off the page
     * under a press that is still down leaves the v2 canvas mid-drag. */
    setTimeout(() => document.addEventListener("pointerup", outsideShots, true), 0);
  }

  function closeShots() {
    shotsOpen = false;
    shotsPanel.style.display = "none";
    document.removeEventListener("pointerup", outsideShots, true);
  }

  /* ---- song rows of the project panel -------------------------------- */

  async function pickSong(fileObj) {
    const f = fileObj || await pickFile(ACCEPT_AUDIO);
    if (!f) return;
    busy("uploading audio…");
    try {
      const name = await uploadFile(f);
      const dur = await probeDuration(viewURL(name), false);
      const p = proj();
      const old = p.song || {};
      /* a new file keeps the settings that are about the PROJECT (how hard to
         hold it, the clip length to lay out with) but starts at its top */
      p.song = {
        file: name, dur: dur || 0, start: 0, on: true,
        strength: Number.isFinite(+old.strength) ? +old.strength : 1,
        len: +old.len || 243,
      };
      if (!dur) {
        console.warn("[H3 Studio] song: the browser could not read the length of", name,
                     "— locking still works, laying out clips needs it");
      }
      commit(); render(); renderShots();
    } catch (e) {
      alert("H3 Studio: could not add the audio — " + e);
    } finally { busy(null); }
  }

  function clearSong() {
    const p = proj();
    if (!p.song) return;
    if (!confirm("Remove the audio from this project?\n\nClips keep their lengths "
                 + "and links; they just stop locking a track.")) return;
    delete p.song;
    commit(); render(); renderShots();
  }

  /* 15s is as far as H3 was trained. Past it still holds at low resolution,
     e.g. a small picture-in-picture talking avatar. */
  const SONG_LENS = [[243, "10s"], [294, "12s"], [362, "15s"],
                     [481, "20s"], [600, "25s"], [719, "30s"]];

  /* Clip lengths that cover the song from its start to its end. Every clip
     after the first gives SONG_OVERLAP frames back to the seam, and the last
     one is cut down to the shortest grid length that still reaches the end. */
  function songPlan(sg, F) {
    const total = (+sg.dur || 0) - (+sg.start || 0);
    if (!(total > 0)) return [];
    if (total <= F / FPS) return [Math.max(39, alignFrames(Math.ceil(total * FPS)))];
    const lens = [F];
    let covered = F / FPS;
    while (covered < total - 1 / FPS) {
      const rem = total - covered;
      let f = F;
      const ov = overlapFrames();
      if ((F - ov) / FPS > rem) {
        f = Math.max(39, alignFrames(Math.ceil(rem * FPS) + ov));
      }
      lens.push(f);
      covered += (f - ov) / FPS;
    }
    return lens;
  }

  /* Build the chain: as many linked clips as the song needs. Clips already in
     the project are reused in order with their prompts untouched - only their
     length and link change. New ones start from this clip's
     subject_definitions, like Add clip. Clips left over past the end are
     skipped, not deleted. */
  function layOutSong() {
    const p = proj();
    const sg = p.song;
    if (!sg || !sg.file) return;
    if (!(sg.dur > 0)) {
      alert("H3 Studio: the browser could not read this file's length, so there "
            + "is nothing to lay out against. Try re-adding it as WAV or MP3.");
      return;
    }
    const F = alignFrames(+sg.len || 243);
    const lens = songPlan(sg, F);
    if (!lens.length) {
      alert("H3 Studio: the audio's start is past its end.");
      return;
    }
    const have = p.shots.length || 1;
    const fresh = Math.max(0, lens.length - have);
    const spare = Math.max(0, have - lens.length);
    const ok = confirm(
      `Lay out ${lens.length} linked clip${lens.length > 1 ? "s" : ""} covering `
      + `${songClock(+sg.start || 0)} → ${songClock(sg.dur)}?\n\n`
      + `${Math.min(have, lens.length)} existing clip${Math.min(have, lens.length) > 1 ? "s" : ""} `
      + `keep their prompts and get a new length`
      + (fresh ? `, ${fresh} new clip${fresh > 1 ? "s" : ""} start from this clip's subject_definitions` : "")
      + (spare ? `, ${spare} left over past the end ${spare > 1 ? "are" : "is"} skipped` : "")
      + `.\n\nEvery clip is linked to the one before it. Revert undoes this.`);
    if (!ok) return;

    snapProject("before laying out the audio");
    stash();
    const tmpl = inheritedState();
    /* New clips take the references, not the timeline audio: pieces placed
       for THIS clip sit at times that mean nothing in the next one, and on
       top of the song they would replace it at the same spot in every clip. */
    if (audioPlaced(tmpl)) tmpl.slots.audios = tmpl.slots.audios.map(() => ({}));
    seedFromScreen(p);
    for (let i = 0; i < lens.length; i++) {
      if (!p.shots[i]) p.shots.push({ id: uid(), name: "", state: clone(tmpl) });
      const s = p.shots[i];
      s.state.length = lens[i];
      s.link = i > 0;
      s.off = false;
    }
    for (let i = lens.length; i < p.shots.length; i++) p.shots[i].off = true;
    node.properties.gcast_links = 1;
    if (p.idx < 0 || !p.shots[p.idx]) p.idx = 0;
    load(JSON.stringify(p.shots[p.idx].state));
    commit(); paintShotsBtn(); paintPresetName(); render(); renderShots();
    console.log(`[H3 Studio] song: laid out ${lens.length} clips `
              + `(${lens.join(", ")} frames) from ${songClock(+sg.start || 0)}`);
  }

  function renderSongRows(p) {
    const sg = p.song && p.song.file ? p.song : null;
    const stop = (e) => e.stopPropagation();

    const row = el("div", "gcast-shots-foot song");
    row.append(el("div", "lbl", "Audio / Song"));
    const bFile = el("button", "gcast-btn ghost songfile",
      sg ? "♪ " + String(sg.file).split("/").pop() : "Add audio / song…");
    bFile.title = sg
      ? `${sg.file}${sg.dur ? " · " + songClock(sg.dur) : ""}. Click to swap it for another `
        + "file, or drop one here."
      : "One track for the whole project: a song, a voice-over, a talking avatar's "
        + "speech. Each clip locks its own window of it into the latent, so H3 animates "
        + "against the real sound instead of making one up. Click or drop an audio file.";
    bFile.disabled = !!run;
    bFile.onclick = (e) => { e.stopPropagation(); pickSong(); };
    bFile.ondragover = (e) => { e.preventDefault(); e.stopPropagation(); };
    bFile.ondrop = (e) => {
      e.preventDefault(); e.stopPropagation();
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) pickSong(f);
    };
    row.append(bFile, el("div", "spacer"));

    if (sg) {
      const labOn = el("label", "gcast-chk");
      const cbOn = el("input"); cbOn.type = "checkbox";
      cbOn.checked = sg.on !== false;
      cbOn.disabled = !!run;
      cbOn.onchange = () => { sg.on = cbOn.checked; commit(); render(); };
      labOn.append(cbOn, el("span", null, "lock"));
      labOn.title = "Off keeps the audio in the project but renders without it.";
      labOn.onpointerdown = stop;

      const num = (val, min, max, step, title, onSet) => {
        const n = el("input", "gcast-songnum");
        n.type = "number"; n.min = min; n.max = max; n.step = step;
        n.value = val; n.title = title;
        n.disabled = !!run;
        n.onkeydown = (e) => { e.stopPropagation(); if (e.key === "Enter") n.blur(); };
        n.onpointerdown = stop;
        n.onchange = () => {
          const v = Math.min(+max, Math.max(+min, +n.value || 0));
          n.value = v;
          onSet(v); commit(); render(); renderShots();
        };
        return n;
      };
      const inFrom = num(+(sg.start || 0).toFixed(2), 0, Math.max(0, +sg.dur || 3600), 0.01,
        "Seconds into the audio where the FIRST clip starts. Every later clip follows "
        + "from its length and links.",
        (v) => { sg.start = v; });
      const inHold = num(Number.isFinite(+sg.strength) ? +sg.strength : 1, 0, 1, 0.05,
        "How hard the audio is held. 1 keeps it exactly. A little lower lets H3 "
        + "rework the sound slightly so picture and sound sit together better.",
        (v) => { sg.strength = v; });

      /* spelled out, not just a cross: it is the only way to drop the track */
      const bX = el("button", "gcast-btn ghost songrm", "× Remove audio");
      bX.title = "Remove the audio from the project";
      bX.disabled = !!run;
      bX.onclick = (e) => { e.stopPropagation(); clearSong(); };

      row.append(labOn, el("div", "lbl", "from"), inFrom,
                 el("div", "lbl", "hold"), inHold, bX);
    }
    shotsPanel.append(row);
    if (!sg) return;

    /* Timeline audio sits OVER the song. Placed on purpose in one clip that is
       a feature; copied into every clip (an Add clip, or a layout made before
       this check existed) it is the same piece replacing the song at the same
       spot in each clip, which sounds like the song restarting at every seam.
       Say so, and offer to clear it in one go. */
    const stateOf = (k) => (k === p.idx ? st : (p.shots[k].state || {}));
    const over = [];
    p.shots.forEach((sh, k) => {
      const s2 = stateOf(k);
      if (!audioPlaced(s2)) return;
      if ((s2.slots && s2.slots.audios || []).some((a) => a && a.file)) over.push(k);
    });
    if (over.length && sg.on !== false) {
      const w = el("div", "gcast-shots-foot song lay warnrow");
      w.append(el("div", "lbl",
        `${over.length} clip${over.length > 1 ? "s have" : " has"} timeline audio replacing the project audio`));
      w.append(el("div", "spacer"));
      const bClr = el("button", "gcast-btn", "Clear it");
      bClr.title = "Empty the audio slots of those clips so the project audio plays straight "
        + "through. References, prompts and lengths are untouched. Revert undoes it.";
      bClr.disabled = !!run;
      bClr.onclick = (e) => {
        e.stopPropagation();
        snapProject("before clearing timeline audio");
        stash();
        over.forEach((k) => {
          const s2 = p.shots[k].state;
          if (s2 && s2.slots) s2.slots.audios = s2.slots.audios.map(() => ({}));
        });
        if (p.shots[p.idx]) load(JSON.stringify(p.shots[p.idx].state));
        commit(); render(); renderShots();
      };
      w.append(bClr);
      shotsPanel.append(w);
    }

    const lay = el("div", "gcast-shots-foot song lay");
    const F = alignFrames(+sg.len || 243);
    const plan = sg.dur > 0 ? songPlan(sg, F) : [];
    lay.append(el("div", "lbl",
      sg.dur > 0
        ? `${songClock(Math.max(0, sg.dur - (+sg.start || 0)))} of audio → `
          + `${plan.length} clip${plan.length === 1 ? "" : "s"}`
        : "length unknown"));
    lay.append(el("div", "spacer"));
    const selLen = el("select", "gcast-runmode");
    SONG_LENS.forEach(([v, t]) => {
      const o = el("option", null, `${t} (${v}f)`); o.value = String(v); selLen.append(o);
    });
    selLen.value = SONG_LENS.some(([v]) => v === F) ? String(F) : "243";
    selLen.title = "Clip length for the layout. Each link gives 22 frames back to the seam. "
      + "Past 15s is longer than H3 was trained on: keep the resolution low.";
    selLen.onpointerdown = stop;
    selLen.disabled = !!run;
    selLen.onchange = () => { sg.len = +selLen.value; commit(); renderShots(); };
    const bLay = el("button", "gcast-btn", "Lay out clips");
    bLay.title = "Make the project one linked chain that covers the audio, then Render "
               + "the whole project.";
    bLay.disabled = !!run || !(sg.dur > 0);
    bLay.onclick = (e) => { e.stopPropagation(); layOutSong(); };
    lay.append(selLen, bLay);
    shotsPanel.append(lay);
  }

  /* The lane's song bar and the window under LENGTH both read the project
     (which song, where this clip sits in it). Project actions - New, Open,
     delete, move, link - only ever redrew the panel, so those two kept
     showing a song the project no longer had. Repaint them whenever what
     they would show has changed, panel open or not. */
  function syncSongBits() {
    let now;
    try { now = JSON.stringify([songMeta(), alignFrames(st.length)]); }
    catch (e) { return; }
    if (now === songStamp) return;
    songStamp = now;
    render();
  }

  function renderShots() {
    syncSongBits();
    if (!shotsOpen) return;
    const p = proj();
    shotsPanel.dataset.mode = st.mode;

    /* The list is rebuilt on every change, which used to throw the scroll
     * back to the top - so moving a shot down twice meant scrolling down
     * twice. Keep the offset, and pull the row that just moved into view. */
    const prevList = shotsPanel.querySelector(".gcast-shots-list");
    const prevTop = prevList ? prevList.scrollTop : 0;
    shotsPanel.textContent = "";

    const head = el("div", "gcast-shots-head");
    head.append(el("div", "gcast-shots-title", "Project"));
    const nm = el("input");
    nm.type = "text";
    nm.placeholder = "Project name = its folder in ComfyUI's output";
    nm.title = "The renders of this project are saved in a folder with this name, "
      + "in ComfyUI's output folder";
    nm.value = p.name || "";
    nm.oninput = () => { p.name = nm.value; commit(); paintPresetName(); };
    nm.onkeydown = (e) => e.stopPropagation();
    head.append(nm);
    head.append(el("div", "gcast-shots-file",
      projLabel ? `file: ${projLabel}` : "not written to a file yet \u2014 kept in the workflow"));
    shotsPanel.append(head);

    const list = el("div", "gcast-shots-list");
    if (!p.shots.length) {
      list.append(el("div", "gcast-shots-empty",
        "No clips yet. \u201cAdd clip\u201d keeps what is on screen as Clip 1 and starts Clip 2 from its references."));
    }
    p.shots.forEach((s, i) => {
      const row = el("div", "gcast-shot" + (i === p.idx ? " on" : "")
                                          + (s.off ? " off" : ""));

      const th = el("div", "th");
      const f = shotThumb(s.state);
      if (f) {
        const isVid = /\.(mp4|webm|mov|mkv|m4v|avi)$/i.test(f);
        const m = el(isVid ? "video" : "img");
        m.src = viewURL(f);
        if (isVid) { m.muted = true; m.preload = "metadata"; }
        th.append(m);
      } else th.append(el("span", null, "\u2014"));

      const mid = el("div", "mid");
      const nameEl = el("div", "nm", shotLabel(s, i));
      nameEl.title = "Click to rename";
      nameEl.onclick = (e) => {
        e.stopPropagation();
        const inp = el("input");
        inp.type = "text";
        inp.value = s.name || "";
        inp.placeholder = `Clip ${i + 1}`;
        nameEl.replaceWith(inp);
        inp.focus(); inp.select();
        const done = () => { s.name = inp.value.trim(); commit(); renderShots(); };
        inp.onclick = (ev) => ev.stopPropagation();
        inp.onblur = done;
        inp.onkeydown = (ev) => {
          ev.stopPropagation();
          if (ev.key === "Enter") { ev.preventDefault(); done(); }
          if (ev.key === "Escape") { ev.preventDefault(); renderShots(); }
        };
      };
      const dur = fmtSecs(Math.max(0, ((s.state.length || 5) - 1) / FPS));
      mid.append(nameEl, el("div", "meta",
        `${s.state.mode === "fl2va" ? "FL" : "REF"}  ${s.state.width}\u00d7${s.state.height}  ${dur}`));

      /* Skip, not delete. Deleting a clip to keep it out of one run throws away
         a prompt that took work to get right; this keeps it in the project and
         out of the queue. */
      const skip = el("button", "skip", s.off ? "\u25CB" : "\u25CF");
      skip.title = s.off
        ? "Skipped \u2014 Render all will pass over this clip. Click to include it."
        : "Included in Render all. Click to skip it.";
      skip.onclick = (e) => { e.stopPropagation(); toggleSkip(i); };

      const ctl = el("div", "ctl");
      const up = el("button", null, "\u25B2"); up.title = "Move up";
      const dn = el("button", null, "\u25BC"); dn.title = "Move down";
      const rm = el("button", "rm", "\u00D7"); rm.title = "Delete this clip";
      up.onclick = (e) => { e.stopPropagation(); moveShot(i, -1); };
      dn.onclick = (e) => { e.stopPropagation(); moveShot(i, 1); };
      rm.onclick = (e) => { e.stopPropagation(); delShot(i); };
      ctl.append(up, dn, rm);

      row.append(th, mid, skip, ctl);
      row.onclick = () => switchTo(i);
      if (i === shotsFocus) row.dataset.focus = "1";
      list.append(row);
    });
    /* The timeline above the node already shows every clip, so the list here
       can fold away. Remembered per node; always open when there are no clips,
       since then it carries the "how to start" note. */
    const listOpen = !!settings().clipList || !p.shots.length;
    if (listOpen) shotsPanel.append(list);
    list.scrollTop = prevTop;
    if (listOpen && shotsFocus >= 0) {
      const target = list.querySelector('[data-focus="1"]');
      if (target) target.scrollIntoView({ block: "nearest" });
      shotsFocus = -1;
    }

    const foot = el("div", "gcast-shots-foot");
    const bAdd = el("button", "gcast-btn", "Add clip");
    bAdd.title = "New clip keeping the current references, canvas, length and subject_definitions";
    const bBlank = el("button", "gcast-btn ghost", "Blank");
    bBlank.title = "New empty clip";
    const bImport = el("button", "gcast-btn ghost", "Import\u2026");
    bImport.title = "Add a saved .h3.json or .h3pack to this project as a clip";
    const bPaste = el("button", "gcast-btn ghost", "Paste\u2026");
    bPaste.title = "Paste one text holding every clip's prompt, each under a C1 / C2 / Clip 3 \u2014 name "
      + "line, and each goes to its clip. References are left as they are.";
    const bPRevert = el("button", "gcast-btn ghost revert", "Revert");
    const bPNew = el("button", "gcast-btn ghost", "New");
    const bPSave = el("button", "gcast-btn ghost", "Save project");
    const bPSaveAs = el("button", "gcast-btn ghost", "As\u2026");
    const bPPack = el("button", "gcast-btn ghost", "Pack\u2026");
    const bPOpen = el("button", "gcast-btn ghost", "Open\u2026");
    const bak = prevProject();
    bPRevert.disabled = !bak;
    bPRevert.title = bak
      ? `Go back to the project as it was ${prevWhen(bak)} \u2014 `
        + `${bak.shots.length} clip${bak.shots.length > 1 ? "s" : ""}. `
        + "What you have now is kept, so Revert again brings it back."
      : "Nothing to go back to yet \u2014 a copy is put aside before New, Open, Import "
        + "and Delete, and after every save";
    bPNew.title = "Close this project and start an empty one \u2014 the clip on screen is kept";
    bPSave.title = projLabel
      ? "Write the whole project back over " + projLabel
      : "Write the whole project to one file";
    bPSaveAs.title = "Write the project to a new file";
    bPPack.title = "Export the whole project as one .zip with all the media inside \u2014 shared references are stored once";
    bPOpen.title = "Open a project file";
    bAdd.onclick = (e) => { e.stopPropagation(); addShot(false); };
    bBlank.onclick = (e) => { e.stopPropagation(); addShot(true); };
    bImport.onclick = (e) => { e.stopPropagation(); importShot(); };
    bPaste.onclick = (e) => { e.stopPropagation(); closeShots(); pastePrompts(); };
    bPRevert.onclick = (e) => { e.stopPropagation(); revertProject(); };
    bPNew.onclick = (e) => { e.stopPropagation(); newProject(); };
    bPSave.onclick = (e) => { e.stopPropagation(); saveProject(false); };
    bPSaveAs.onclick = (e) => { e.stopPropagation(); saveProject(true); };
    bPPack.onclick = (e) => { e.stopPropagation(); packProject(); };
    bPOpen.onclick = (e) => { e.stopPropagation(); openProject(); };
    foot.append(bAdd, bBlank, bImport, bPaste);
    if (p.shots.length) {
      /* List on/off. The timeline above the node shows every clip anyway, so
         the list can fold away to keep the menu short. */
      const sw = el("button", "gcast-sw spacer");
      sw.setAttribute("aria-pressed", String(listOpen));
      sw.title = listOpen ? "Hide the clip list \u2014 the timeline still shows them all"
                          : `Show the list of all ${p.shots.length} clips here`;
      const track = el("span", "track");
      track.append(el("span", "knob"));
      sw.append(el("span", "t", "list"), track);
      sw.onclick = (e) => {
        e.stopPropagation();
        settings().clipList = !listOpen;
        commit(); renderShots();
      };
      foot.append(sw);
    }
    shotsPanel.append(foot);

    /* Shot actions and project actions on separate rows: seven buttons on one
     * wrapping row read as one undifferentiated pile, and "New" sitting next
     * to "Add clip" is exactly the confusion to avoid. */
    const pfoot = el("div", "gcast-shots-foot proj");
    pfoot.append(el("div", "lbl", "Project"), el("div", "spacer"),
                 bPRevert, bPNew, bPSave, bPSaveAs, bPPack, bPOpen);
    shotsPanel.append(pfoot);
    renderSongRows(p);

    /* Render sits on its own row: it is the only control here that starts
       work rather than editing the list, and it should not be a neighbour of
       Delete.

       No mode any more. Whether a clip continues from the one before it is
       the link on the timeline; this row only says WHICH clips to render. */
    const rfoot = el("div", "gcast-shots-foot run");
    const selScope = el("select", "gcast-runmode");
    SCOPES.forEach(([v, t]) => {
      const o = el("option", null, t); o.value = v; selScope.append(o);
    });
    const saved = node.properties.gcast_run_scope;
    selScope.value = SCOPES.some(([v]) => v === saved) ? saved : "all";
    selScope.onpointerdown = (e) => e.stopPropagation();

    /* The look bit, now for cuts only - see renderAll. ON unless it has been
       switched off: an unlinked clip is a cut, and across a cut the look
       reference is the only thread holding the grade and the room. It does
       take video slot 1 on those clips - the tooltip says so. */
    const labLook = el("label", "gcast-chk");
    const cbLook = el("input"); cbLook.type = "checkbox";
    cbLook.checked = node.properties.gcast_run_look !== false;
    cbLook.disabled = !!run;
    cbLook.onchange = () => { node.properties.gcast_run_look = cbLook.checked; };
    labLook.append(cbLook, el("span", null, "+ look"));
    labLook.onpointerdown = (e) => e.stopPropagation();
    labLook.title = "On every UNLINKED clip, hand it the clearest window of the "
      + "clip before it as an ordinary video reference \u2014 separate takes that stay "
      + "in the same room. Tick \u201con links\u201d to give linked clips the same look "
      + "reference on top of the guide. Uses video slot 1.";
    /* "on links": the same look carry, on linked clips too. Off unless asked
       for - see renderAll for why links skip it by default. */
    const labLookL = el("label", "gcast-chk");
    const cbLookL = el("input"); cbLookL.type = "checkbox";
    cbLookL.checked = node.properties.gcast_run_look_links === true;
    const paintLookL = () => {
      cbLookL.disabled = !!run || !cbLook.checked;
      labLookL.style.opacity = cbLook.checked ? "" : "0.45";
    };
    cbLookL.onchange = () => { node.properties.gcast_run_look_links = cbLookL.checked; };
    cbLook.onchange = () => { node.properties.gcast_run_look = cbLook.checked; paintLookL(); };
    labLookL.append(cbLookL, el("span", null, "on links"));
    labLookL.onpointerdown = (e) => e.stopPropagation();
    labLookL.title = "Also give LINKED clips the look reference: one latent frame (5 frames) "
      + "from the clearest moment of the FIRST clip of their chain (so drift does not "
      + "add up link after link), in video slot 1, next to the "
      + "CONTINUE FROM guide and the seam reference. It carries no timing - it is there "
      + "to establish the room and the grade for the whole clip. Off by default: on some "
      + "shots a reference from the same clip competes with the guide.";
    paintLookL();

    const bRun = el("button", "gcast-btn run");
    /* A small rocket, drawn upright and turned 45deg so it climbs to the right.
       The porthole is a hole (evenodd), not a painted dot, so it reads on any
       background the button sits on. */
    bRun.innerHTML =
        '<svg class="ico" viewBox="0 0 24 24" width="13" height="13" aria-hidden="true">'
      + '<g fill="currentColor" transform="rotate(45 12 12)">'
      + '<path fill-rule="evenodd" d="M12 1.6C15.6 4.2 16.3 7.9 16.3 11.2V16.2H7.7V11.2C7.7 7.9 8.4 4.2 12 1.6Z'
      +   'M12 6.9a2.15 2.15 0 1 0 0 4.3 2.15 2.15 0 0 0 0-4.3Z"/>'
      + '<path d="M7.7 11.9 4.6 15.6V18.4L7.7 16.6Z"/>'
      + '<path d="M16.3 11.9 19.4 15.6V18.4L16.3 16.6Z"/>'
      + '<path d="M9.9 17.5H14.1C14.1 19.6 13.1 21.2 12 22.4 10.9 21.2 9.9 19.6 9.9 17.5Z" opacity=".75"/>'
      + '</g></svg><span class="lbl">Render</span>';
    const paintRunTitle = () => {
      if (!p.shots.length) { bRun.title = "Add some clips first"; return; }
      const r = scopeRange(selScope.value, p.idx >= 0 ? p.idx : 0);
      const q = selScope.value === "clip" ? r : r.filter((i) => !p.shots[i].off);
      const nl = q.filter((i) => i > 0 && p.shots[i].link).length;
      const first = shotLabel(p.shots[r[0]], r[0]);
      const last = shotLabel(p.shots[r[r.length - 1]], r[r.length - 1]);
      bRun.title = `${q.length} clip${q.length === 1 ? "" : "s"}: `
        + (r.length > 1 ? `${first} \u2192 ${last}` : first)
        + (nl ? `, ${nl} continuing through CONTINUE FROM` : "")
        + (r.length > q.length ? `, ${r.length - q.length} skipped` : "")
        + ". Linked clips continue from their neighbour's last render.";
    };
    selScope.onchange = () => { node.properties.gcast_run_scope = selScope.value;
                                paintRunTitle(); };
    paintRunTitle();
    bRun.disabled = !p.shots.length || !!run;
    bRun.onclick = (e) => { e.stopPropagation(); closeShots();
                            renderAll(selScope.value, cbLook.checked,
                                      cbLook.checked && cbLookL.checked); };
    /* ASSEMBLE FILM. With Glide Join on output = clip, every clip's render
       is that clip alone; this puts them together once, each cut where the
       next one took over (read off the next clip's own file), encoded with
       Glide Video's preset. The upscale pass assembles the upscales. */
    const bAsm = el("button", "gcast-btn asm");
    bAsm.innerHTML =
        '<svg class="ico" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">'
      + '<path fill="currentColor" fill-rule="evenodd" d="M2 3h12v10H2V3Zm1.5 1.5v1.2h1.2V4.5H3.5Zm0 2.6v1.8h1.2V7.1H3.5Zm0 3.2v1.2h1.2v-1.2H3.5Z'
      + 'M11.3 4.5v1.2h1.2V4.5h-1.2Zm0 2.6v1.8h1.2V7.1h-1.2Zm0 3.2v1.2h1.2v-1.2h-1.2ZM6 4.5v7h4.3v-7H6Z"/></svg>'
      + '<span class="lbl">Assemble</span>';
    bAsm.disabled = !p.shots.length || !!run || asmBusy;
    if (asmBusy) bAsm.querySelector(".lbl").textContent = "Assembling\u2026";
    bAsm.title = (upscaleOn() ? "Put the UPSCALED clips together" : "Put the clips together")
      + " into one film, in order: each clip cut where the next one took over, encoded once "
      + "with Glide Video's preset. Follows the Scope: whole project, this clip's linked "
      + "group (chain - also on \u201cthis clip\u201d), or from this clip on. Skipped clips are left out.";
    bAsm.onclick = (e) => { e.stopPropagation(); assembleFilm(); };
    selScope.title = "Which clips Render AND Assemble work on: this clip, this clip's linked "
      + "group (chain), from this clip on, or the whole project.";
    const box = el("div", "gcast-scopebox");
    const r1 = el("div", "r1"), r2 = el("div", "r2");
    r1.append(el("div", "lbl", "Scope"), selScope,
              el("span", "both", "\u2193 for Render and Assemble"), el("div", "spacer"), labLook, labLookL);
    r2.append(bRun, bAsm);
    box.append(r1, r2);
    rfoot.append(box);
    shotsPanel.append(rfoot);
    if (asmNote) {
      const n = el("div", "gcast-asmnote" + (asmNote.err ? " err" : ""), asmNote.text);
      n.title = asmNote.title || "";
      shotsPanel.append(n);
    }
  }

  bShots.onclick = (e) => {
    e.stopPropagation();
    shotsOpen ? closeShots() : openShots();
  };
  const stepShot = (d) => (e) => {
    e.stopPropagation();
    const p = proj();
    if (p.idx < 0) return;
    switchTo(p.idx + d);
  };
  bPrev.onclick = stepShot(-1);
  bNext.onclick = stepShot(1);
  paintShotsBtn();

  /* The panel is fixed to the viewport while the button moves with the
   * canvas, so it re-anchors every frame while open. Cheaper than trying to
   * hook LiteGraph's pan and zoom, and it cannot get out of sync. */
  (function followShots() {
    if (shotsOpen) placeShots();
    requestAnimationFrame(followShots);
  })();

  /* Insurance: the frontend claims wheel at window level, which is why the
   * prompt box will not scroll. Same trap would hit a long shot list, so the
   * list is scrolled by hand whenever the pointer is genuinely over it. */
  window.addEventListener("wheel", (e) => {
    if (!shotsOpen || !shotsPanel.contains(e.target)) return;
    const list = shotsPanel.querySelector(".gcast-shots-list");
    if (!list || list.scrollHeight <= list.clientHeight) return;
    list.scrollTop += e.deltaY;
    e.preventDefault(); e.stopPropagation();
  }, { capture: true, passive: false });

  /* PROMPT SCROLL - open since 2026-08-07, fixed the same way.
   *
   * The old diagnosis was right and the old fix was wrong. The frontend takes
   * wheel at window level and only exempts editables it registered itself, so
   * a hand-built textarea inside a DOM widget never sees the event and the
   * .gcast-ac branch in the root handler below never runs. The conclusion was
   * that the prompt had to become a stock multiline widget.
   *
   * It does not. An event log on v2 settles it: at window CAPTURE the wheel
   * arrives with the textarea as its target, defaultPrevented false and
   * cancelable true. It is ours before anyone else touches it - so exempt it
   * here, by hand, exactly as the shot list is exempted above.
   *
   * A scrollable prompt keeps the wheel outright rather than handing it back
   * at the ends: a wheel-down at scrollTop 0 zooming the graph instead of
   * scrolling is the whole complaint. A prompt with nothing to scroll falls
   * through untouched, so a short one still zooms like the rest of the panel. */
  const onPromptWheel = (e) => {
    if (e.target !== ta) return;
    if (ta.scrollHeight <= ta.clientHeight) return;
    /* deltaMode is pixels on his setup, but lines and pages are legal and a
     * raw += would move by 3px per notch if one ever turned up. */
    const lh = parseFloat(getComputedStyle(ta).lineHeight) || 18;
    const step = e.deltaMode === 1 ? lh : e.deltaMode === 2 ? ta.clientHeight : 1;
    let d = e.deltaY * step;
    /* His mouse sends 167px a notch, which is nine lines at this size - the
     * browser normalises a delta that big when it scrolls an element itself,
     * and taking it raw is why the prompt jumped a block at a time. Capped at
     * three lines, the usual notch. Small deltas pass through untouched so a
     * trackpad keeps its smooth scrolling instead of being quantised. */
    const cap = lh * 3;
    if (Math.abs(d) > cap) d = Math.sign(d) * cap;
    ta.scrollTop += d;
    e.preventDefault(); e.stopPropagation();
  };
  window.addEventListener("wheel", onPromptWheel, { capture: true, passive: false });

  /* Wheel over the timeline pans it. Same window-capture route as the prompt
   * and the clip list: an element listener never sees this event. Only claims
   * the wheel when the strip actually overflows, so a film that fits still
   * zooms the graph like the rest of the panel. */
  const onTlWheel = (e) => {
    if (!tlView.contains(e.target) && !tlRule.contains(e.target)) return;
    if (!tlLay) return;
    /* Ctrl+wheel zooms, plain wheel pans - the way every NLE does it. The
     * anchor is the pointer, converted out of screen space first. */
    if (e.ctrlKey || e.metaKey) {
      const r = tlView.getBoundingClientRect();
      const anchor = Math.max(0, Math.min((e.clientX - r.left) / tlScale(), tlLay.view));
      tlSetZoom(tlZoom * (e.deltaY < 0 ? 1.25 : 1 / 1.25), anchor);
      e.preventDefault(); e.stopPropagation();
      return;
    }
    if (tlLay.width <= tlLay.view + 1) return;
    const raw = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    const cap = 110;                      // his mouse sends 167 a notch
    const d = Math.abs(raw) > cap ? Math.sign(raw) * cap : raw;
    /* onto the TARGET, not onto tlPan: spinning the wheel three notches
     * queues three notches of travel rather than throwing away the first two */
    tlPanTo = Math.max(0, Math.min(tlPanTo + d, tlLay.width - tlLay.view));
    if (!tlPanRaf) tlPanRaf = requestAnimationFrame(tlGlide);
    e.preventDefault(); e.stopPropagation();
  };
  window.addEventListener("wheel", onTlWheel, { capture: true, passive: false });

  /* The panel's collapsed height, measured rather than guessed. Floating the
   * prompt takes it out of the flow, which would otherwise shrink the panel
   * and open a gap above it in the v2 frontend. */
  let contentH = CONTENT_MIN;
  /* Live: the panel's top inside the node + the 20px margin below it. */
  const chromeH = () => {
    const w = (node.widgets || []).find((x) => x && x.name === "h3_ui");
    return (w && w.y > 0) ? Math.round(w.y) + 20 : NODE_CHROME;
  };
  /* Measured at the panel's NATURAL height - height:auto, so the prompt sits
     at its own minimum instead of filling the node. It used to read the
     current height and only ever raise the floor, so once the node had been
     tall it could never be dragged back down: in v1 the frame shrank while
     the panel stayed tall, in v2 the node would not shrink at all. Now the
     floor follows the content both ways, and the node's minimum with it. */
  function measureContent() {
    requestAnimationFrame(() => {
      if (node.properties?.gcast_prompt_big && st.mode !== "fl2va") return;
      const prevMin = root.style.minHeight, prevH = root.style.height;
      /* The prompt's gutter and highlight overlay copy the textarea's current
         (stretched) height inline; left in place they hold the measurement at
         the old size. Out of the way for the read, back straight after. */
      const tall = [...root.querySelectorAll(".gcast-gutter, .gcast-hl")];
      const saved = tall.map((e) => e.style.display);
      tall.forEach((e) => { e.style.display = "none"; });
      root.style.minHeight = "";
      root.style.height = "auto";
      /* no fixed floor: the prompt is the part that gives way, so the
         smallest node is the controls plus a short prompt */
      const h = Math.ceil(root.scrollHeight);
      root.style.height = prevH;
      tall.forEach((e, k) => { e.style.display = saved[k]; });
      if (h !== contentH) {
        contentH = h;
      }
      /* Informational only now - nothing clamps to it. A hard floor (CSS
         min-height on the panel, or a clamp in onResize) was read differently
         by different ComfyUI frontends and blocked the drag on some of them.
         With no floor the prompt gives way first, down to its 90px, and past
         that the panel scrolls instead of refusing to shrink. */
      node.h3MinHeight = contentH + chromeH();
      root.style.minHeight = "";
    });
  }

  /* Anchor the floating prompt just under the last media row, so it covers
   * the audio slots and the strip but leaves the references visible. */
  /* The expanded prompt starts just under the IMAGE row, so it covers the
   * video and audio racks as well as the two strips. Anchoring it under the
   * video row instead left it short: the references you actually check while
   * writing are the images, and the video and audio slots are the ones you
   * set once and stop looking at. */
  function placeLayer() {
    requestAnimationFrame(() => {
      if (!pWrap.classList.contains("gcast-promptlayer")) return;

      const anchor = st.mode === "fl2va" ? flGrid : imgGrid;
      const top = anchor && anchor.offsetHeight
        ? anchor.offsetTop + anchor.offsetHeight + 10
        : 120;
      pWrap.style.top = top + "px";
      syncGutter();
    });
  }

  /* Copy / paste to all clips. The copied text is kept here as well as on the
     system clipboard: reading the clipboard back needs a permission the
     browser may refuse, and then the button still has something to paste. */
  let copiedPrompt = null;
  const blip = (b, txt) => {
    const keep = b._html || (b._html = b.innerHTML);
    b.textContent = txt;
    clearTimeout(b._t);
    b._t = setTimeout(() => { b.innerHTML = keep; }, 1200);
  };
  bCopyP.onclick = async (e) => {
    e.stopPropagation();
    copiedPrompt = ta.value;
    try { await navigator.clipboard.writeText(ta.value); } catch (_) { /* kept locally */ }
    blip(bCopyP, "copied");
  };
  bPasteAll.onclick = async (e) => {
    e.stopPropagation();
    if (run) return;                          // the run is reading the prompts
    let text = null;
    try { text = await navigator.clipboard.readText(); } catch (_) { /* fall back */ }
    if (text == null || text === "") text = copiedPrompt;
    if (text == null || text === "") { blip(bPasteAll, "nothing copied"); return; }
    const p = proj();
    const n = Math.max(p.shots.length, 1);
    if (!confirm(`H3 Studio: replace the prompt of all ${n} clip${n === 1 ? "" : "s"} `
                 + "with the copied text?\n\nRevert brings the old prompts back.")) return;
    snapProject("before pasting a prompt to all clips");
    stash();
    p.shots.forEach((sh, i) => {
      if (!sh) return;
      if (i === p.idx) return;
      sh.state = sh.state || clone(st);
      sh.state.prompt = text;
    });
    st.prompt = text; ta.value = text;
    render(); commit(); renderShots();
    tlSig = ""; paintTimeline();
    blip(bPasteAll, `${n} clip${n === 1 ? "" : "s"}`);
  };

  /* Same pair for the reference images. Only the file names travel (that is
     all a slot keeps); held here, since the system clipboard carries text. */
  let copiedImgs = null;
  bCopyImg.onclick = (e) => {
    e.stopPropagation();
    copiedImgs = st.slots.images.map((s) => (s && s.file) ? { file: s.file } : {});
    const n = copiedImgs.filter((s) => s.file).length;
    blip(bCopyImg, `${n} copied`);
  };
  bPasteImgAll.onclick = (e) => {
    e.stopPropagation();
    if (run) return;
    if (!copiedImgs) { blip(bPasteImgAll, "nothing copied"); return; }
    const p = proj();
    const n = Math.max(p.shots.length, 1);
    if (!confirm(`H3 Studio: replace the reference images of all ${n} clip${n === 1 ? "" : "s"} `
                 + "with the copied ones?\n\nRevert brings the old ones back.")) return;
    snapProject("before pasting reference images to all clips");
    stash();
    p.shots.forEach((sh, i) => {
      if (!sh || i === p.idx) return;
      sh.state = sh.state || clone(st);
      sh.state.slots = sh.state.slots || {};
      sh.state.slots.images = copiedImgs.map((s) => ({ ...s }));
    });
    /* the clip on screen: fill its slot objects in place, the grid holds them */
    st.slots.images.forEach((slot, i) => {
      clearSlot(slot);
      const src = copiedImgs[i];
      if (src && src.file) slot.file = src.file;
    });
    render(); commit(); renderShots();
    tlSig = ""; paintTimeline();
    blip(bPasteImgAll, `${n} clip${n === 1 ? "" : "s"}`);
  };

  bExpand.onclick = () => {
    node.properties = node.properties || {};
    node.properties.gcast_prompt_big = !node.properties.gcast_prompt_big;
    render();
    if (node.properties.gcast_prompt_big) setTimeout(() => ta.focus(), 0);
  };

  /* The bar follows what is open. With a project loaded these write the whole
   * film; with a single clip they write the clip, exactly as they always did.
   * Alt forces the single-clip form, for pulling one clip out of a project
   * without having to close it. */
  bSave.onclick = (e) => (hasProject() && !e.altKey) ? saveProject(false) : saveOver();
  bSaveAs.onclick = (e) => (hasProject() && !e.altKey) ? saveProject(true) : saveAs(false);
  bPack.onclick = (e) => (hasProject() && !e.altKey) ? packProject() : saveAs(true);
  bLoad.onclick = () => smartLoad();

  function fileForToken(token) {
    if (!token) return null;
    const m = /^@image(\d)$/.exec(token); if (m) return st.slots.images[+m[1] - 1].file;
    const v = /^@video(?:audio)?(\d)$/.exec(token); if (v) return st.slots.videos[+v[1] - 1].file;
    const a = /^@audio(\d)$/.exec(token); if (a) return null;
    if (token === "@first") return st.slots.first.file;
    if (token === "@last") return st.slots.last.file;
    return null;
  }

  const tokenOf = (r) =>
    r.token || (r.from === "first frame" ? "@first" : r.from === "last frame" ? "@last" : null);

  /* ---- @ autocomplete ---------------------------------------------- */

  const ac = el("div", "gcast-ac");
  ac.style.display = "none";
  ac.addEventListener("pointerdown", (e) => e.preventDefault());   // keep textarea focus
  ac.style.position = "fixed";
  document.body.append(ac);   // outside the node, so opening it can't reflow the layout

  let acItems = [], acIdx = 0, acStart = -1;
  let chipSig = "";
  const chipEls = new Map();

  /* caret position, measured with a style-cloned mirror */
  function caretXY() {
    const cs = getComputedStyle(ta);
    const mirror = el("div");
    const copy = ["fontFamily", "fontSize", "fontWeight", "lineHeight", "letterSpacing",
      "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
      "borderTopWidth", "borderLeftWidth", "textTransform", "wordSpacing"];
    copy.forEach((k) => { mirror.style[k] = cs[k]; });
    Object.assign(mirror.style, {
      position: "absolute", visibility: "hidden", whiteSpace: "pre-wrap",
      wordWrap: "break-word", top: "0", left: "0",
      width: ta.clientWidth + "px", boxSizing: "border-box",
    });
    Object.assign(mirror.style, { left: "-99999px", top: "0" });
    const head = document.createTextNode(ta.value.slice(0, ta.selectionStart));
    const mark = el("span", null, "\u200b");
    mirror.append(head, mark);
    document.body.append(mirror);
    const x = mark.offsetLeft, y = mark.offsetTop;
    mirror.remove();
    const box = ta.getBoundingClientRect();
    return { x: box.left + x, y: box.top + y - ta.scrollTop + parseFloat(cs.lineHeight || 18) + 4 };
  }

  function closeAC() { ac.style.display = "none"; acItems = []; acStart = -1; acSignature = ""; }

  /* The @ list also offers the next shot marker.
   *
   * The bracket-and-timestamp format is the one thing in an H3 prompt you
   * cannot guess, and typing "[Shot 2] At 00:04.000," by hand is exactly where
   * people give up and write prose instead. So the menu writes it.
   *
   * Shot 1 carries no timestamp - that is the format's rule, not a shortcut.
   * Later markers default to halfway between the previous one and the end of
   * the clip, rounded to the half second: a placeholder you can immediately
   * see on the timeline strip, instead of a 00:00 that stacks everything on
   * top of itself. */
  function mmss(t) {
    const m = Math.floor(t / 60), sec = Math.floor(t % 60);
    const ms = Math.round((t - Math.floor(t)) * 1000);
    return `${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}.${String(ms).padStart(3, "0")}`;
  }

  function nextShotMarker() {
    const total = Math.max(0.001, (alignFrames(st.length) - 1) / FPS);
    const found = parseShots(st.prompt || "", total);
    const n = found.length + 1;
    if (n === 1) return { text: "[Shot 1] ", token: "[Shot 1]", tag: "starts the clip" };
    const timed = found.filter((x) => !x.untimed).map((x) => x.start);
    const last = timed.length ? Math.max.apply(null, timed) : 0;
    let t = last + (total - last) / 2;
    t = Math.max(0, Math.min(total, Math.round(t * 2) / 2));
    return { text: `[Shot ${n}] At ${mmss(t)}, `, token: `[Shot ${n}]`, tag: `At ${mmss(t)}` };
  }

  /* ---- raw tags: what "<" offers ------------------------------------
   *
   * People writing the official format by hand type <Subject N> over and over
   * (issue #37). "<" lists the subjects already in the prompt, the next free
   * one, and then the real <Picture N> / <Video N> / <Audio N> tags of the
   * filled slots - the same numbering the tokenizer will use. */
  function subjectNums() {
    const out = new Set(), re = /<Subject (\d+)>/g;
    let m;
    while ((m = re.exec(ta.value || "")) !== null) if (+m[1] >= 1) out.add(+m[1]);
    return [...out].sort((a, b) => a - b);
  }

  /* The reference a subject is defined from: the first @token or <Picture N> /
   * <Video N> after its tag, on the first line that has one. Read only for
   * the preview - nothing is sent differently because of it. */
  function subjectSource(n) {
    const tag = `<Subject ${n}>`;
    for (const line of (ta.value || "").split("\n")) {
      const i = line.indexOf(tag);
      if (i < 0) continue;
      const m = /@(?:first|last|image\d|video\d)(?![0-9A-Za-z])|<(?:Picture|Video) \d+>/.exec(line.slice(i + tag.length));
      if (m) return m[0];
    }
    return null;
  }

  /* @token or raw tag -> what it points at. null when it names no filled slot. */
  function resolveRef(ref) {
    const pres = presentation(st);
    const row = ref[0] === "@"
      ? pres.rows.find((r) => tokenOf(r) === ref)
      : pres.rows.find((r) => r.tag === ref);
    if (!row) return null;
    const token = tokenOf(row);
    let file = null;
    if (row.kind === "audio") {
      const a = /^@audio(\d)$/.exec(token || "");
      const v = /^@videoaudio(\d)$/.exec(token || "");
      file = a ? st.slots.audios[+a[1] - 1].file : v ? st.slots.videos[+v[1] - 1].file : null;
    } else file = fileForToken(token);
    return { token, tag: row.tag, kind: row.kind, from: row.from, file };
  }

  function rawItems(q) {
    const items = [];
    if (st.mode !== "fl2va") {
      const nums = subjectNums();
      nums.forEach((n) => {
        const src = subjectSource(n), info = src ? resolveRef(src) : null;
        items.push({ insert: `<Subject ${n}>`, token: `<Subject ${n}>`,
          tag: src ? "from " + src : "in prompt",
          kind: info && info.file && info.kind !== "audio" ? info.kind : "subject",
          file: info ? info.file : null });
      });
      const next = (nums.length ? nums[nums.length - 1] : 0) + 1;
      items.push({ insert: `<Subject ${next}>`, token: `<Subject ${next}>`, tag: "new subject",
        kind: "subject", isNew: true, file: null });
    }
    presentation(st).rows.forEach((r) => {
      const info = resolveRef(r.tag);
      items.push({ insert: r.tag, token: r.tag, tag: r.from, kind: r.kind,
        file: info && r.kind !== "audio" ? info.file : null });
    });
    const qn = q.toLowerCase().replace(/\s+/g, "");
    return items.filter((o) => !qn || o.token.slice(1, -1).toLowerCase().replace(/\s+/g, "").includes(qn));
  }

  function openAC(query, start, raw) {
    const { rows } = presentation(st);
    const q = query.toLowerCase();
    if (raw) {
      acItems = rawItems(query);
    } else {
      acItems = rows
        .map((r) => ({ token: tokenOf(r), tag: r.tag, from: r.from, kind: r.kind }))
        .filter((o) => o.token && (!q || o.token.slice(1).toLowerCase().includes(q)));

      /* always last in the list - it is an action, not a reference */
      if (!q || "shot marker cut".includes(q)) {
        const mk = nextShotMarker();
        acItems.push({ special: "shot", insert: mk.text, token: mk.token, tag: mk.tag, kind: "shot" });
      }
    }
    acStart = start;
    acIdx = 0;
    if (!acItems.length) { closeAC(); return; }
    ac.dataset.mode = st.mode;
    drawAC();
    const { x, y } = caretXY();
    ac.style.display = "";
    const w = ac.offsetWidth || 220, h = ac.offsetHeight || 200;
    ac.style.left = Math.max(6, Math.min(x, window.innerWidth - w - 8)) + "px";
    ac.style.top = (y + h > window.innerHeight - 8 ? Math.max(6, y - h - 26) : y) + "px";
  }

  let acSignature = "";

  function markAC() {
    Array.from(ac.children).forEach((b, i) => {
      if (b.tagName === "BUTTON") b.setAttribute("aria-selected", String(i === acIdx));
    });
  }

  function drawAC() {
    const sig = acItems.map((o) => o.token + o.tag).join("|");
    if (sig === acSignature && ac.children.length) { markAC(); return; }
    acSignature = sig;

    ac.replaceChildren();
    if (!acItems.length) {
      ac.append(el("div", "none", "No references filled yet"));
      return;
    }
    acItems.forEach((o, i) => {
      const b = el("button");
      const file = ("file" in o) ? o.file : fileForToken(o.token);
      if (o.special) b.append(el("span", "glyph mark", "\u2702"));
      else if (o.kind === "subject") b.append(el("span", "glyph subj" + (o.isNew ? " mark" : ""), o.isNew ? "+" : "S"));
      else if (o.kind === "image" && file) { const im = el("img"); im.src = viewURL(file); b.append(im); }
      else if (o.kind === "video" && file) { const v = el("video"); v.src = viewURL(file); v.muted = true; v.preload = "metadata"; b.append(v); }
      else b.append(el("span", "glyph", "\u266a"));
      b.append(el("span", null, o.token), el("span", "tag", o.tag));
      b.addEventListener("mouseenter", () => { acIdx = i; markAC(); });
      b.addEventListener("pointerdown", (e) => { e.preventDefault(); e.stopPropagation(); acceptAC(i); });
      ac.append(b);
    });
    markAC();
  }

  function acceptAC(i) {
    const o = acItems[i];
    if (!o) { closeAC(); return; }
    const caret = ta.selectionStart;
    const before = ta.value.slice(0, acStart);

    /* a shot marker starts a line; a reference tag goes wherever you are */
    const insert = o.special
      ? ((before.length && !/\n[ \t]*$/.test(before) ? "\n" : "") + o.insert)
      : (o.insert || o.token) + " ";

    ta.value = before + insert + ta.value.slice(caret);
    const pos = acStart + insert.length;
    ta.setSelectionRange(pos, pos);
    ta.focus();
    st.prompt = ta.value;
    closeAC(); renderTags(); commit();
    if (o.special) renderCheck(); else syncHL();
  }

  function maybeAC() {
    const caret = ta.selectionStart;
    const head = ta.value.slice(0, caret);
    const m = /@([A-Za-z0-9]*)$/.exec(head);
    if (m) { openAC(m[1], caret - m[0].length); return; }
    /* "<", "<Sub", "<Subject 3", "<pic" ... but not "a < b" */
    const r = /<([A-Za-z]+ ?\d*|)$/.exec(head);
    if (r) { openAC(r[1], caret - r[0].length, true); return; }
    closeAC();
  }

  ta.addEventListener("keydown", (e) => {
    if (ac.style.display === "none") return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault(); e.stopPropagation();
      acIdx = (acIdx + (e.key === "ArrowDown" ? 1 : -1) + acItems.length) % Math.max(1, acItems.length);
      markAC();
      ac.children[acIdx]?.scrollIntoView?.({ block: "nearest" });
    } else if (e.key === "Enter" || e.key === "Tab") {
      if (!acItems.length) return;
      e.preventDefault(); e.stopPropagation();
      acceptAC(acIdx);
    } else if (e.key === "Escape") {
      e.preventDefault(); e.stopPropagation();
      closeAC();
    }
  });
  ta.addEventListener("blur", () => setTimeout(closeAC, 120));
  ta.addEventListener("click", () => maybeAC());

  /* ---- hover preview --------------------------------------------------
   *
   * The textarea sits on top of the colour layer, so the spans never get the
   * mouse. Hit-test their rects instead (getClientRects already includes the
   * canvas zoom). The picture keeps its own aspect ratio - a cropped square
   * would hide exactly what you are checking. */
  const rp = el("div", "gcast-refprev");
  document.body.append(rp);
  let rpKey = "", rpX = 0, rpY = 0;

  function hideRP() {
    if (!rpKey) return;
    rpKey = "";
    rp.style.display = "none";
    rp.replaceChildren();
  }

  function placeRP() {
    if (!rpKey) return;
    const w = rp.offsetWidth, h = rp.offsetHeight;
    let L = rpX + 14, T = rpY - h - 14;
    if (L + w > window.innerWidth - 8) L = window.innerWidth - w - 8;
    if (L < 8) L = 8;
    if (T < 8) T = rpY + 20;
    rp.style.left = L + "px";
    rp.style.top = T + "px";
  }

  function showRP(ref, x, y) {
    rpX = x; rpY = y;
    if (ref === rpKey) { placeRP(); return; }
    let info = null, label = ref, sub = "";
    const sm = /^<Subject (\d+)>$/.exec(ref);
    if (sm) {
      const src = subjectSource(+sm[1]);
      info = src ? resolveRef(src) : null;
      if (src) label = ref + "  \u2190  " + src;
      sub = !src ? "no reference in its definition yet" : info ? info.from : src + " is empty";
    } else {
      info = resolveRef(ref);
      if (!info) { hideRP(); return; }
      label = ref[0] === "@" ? ref + "  \u2192  " + info.tag : ref + (info.token ? "  \u2190  " + info.token : "");
      sub = info.from;
    }
    rpKey = ref;
    rp.replaceChildren();
    rp.dataset.mode = st.mode;
    if (info && info.file && info.kind === "image") {
      const im = el("img");
      im.onload = placeRP;
      im.src = viewURL(info.file);
      rp.append(im);
    } else if (info && info.file && info.kind === "video") {
      const v = el("video");
      v.muted = true; v.loop = true; v.autoplay = true; v.playsInline = true;
      v.onloadeddata = placeRP;
      v.src = viewURL(info.file);
      rp.append(v);
    } else if (info && info.file && info.kind === "audio") {
      sub = "\u266a " + info.file.split("/").pop() + " \u00b7 " + sub;
    }
    rp.append(el("div", "nm", label), el("div", "kd", sub));
    rp.style.display = "block";   /* the stylesheet hides it by default */
    placeRP();
  }

  ta.addEventListener("mousemove", (e) => {
    if (!hlOn || ac.style.display !== "none") { hideRP(); return; }
    let hit = null;
    for (const sp of hlInner.querySelectorAll("span.tok[data-r]")) {
      for (const r of sp.getClientRects()) {
        if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) { hit = sp; break; }
      }
      if (hit) break;
    }
    if (!hit) { hideRP(); return; }
    showRP(hit.dataset.r, e.clientX, e.clientY);
  });
  ["mouseleave", "scroll", "keydown", "blur", "input"].forEach((ev) => ta.addEventListener(ev, hideRP));

  function insert(token) {
    const s = ta.selectionStart ?? ta.value.length;
    const e = ta.selectionEnd ?? s;
    const pad = (s > 0 && !/\s$/.test(ta.value.slice(0, s))) ? " " : "";
    ta.value = ta.value.slice(0, s) + pad + token + " " + ta.value.slice(e);
    const pos = s + pad.length + token.length + 1;
    ta.focus(); ta.setSelectionRange(pos, pos);
    st.prompt = ta.value; commit();
    syncHL();
  }

  /* -------------------------------------------------------- listeners */

  /* pointerdown rather than click: something in the v2 node renderer can
   * swallow the click before it lands, and stopping propagation here keeps
   * the canvas-forwarding handler on root out of the way. */
  const setMode = (m) => {
    if (st.mode === m) return;
    st.mode = m;
    render();
    commit();
  };
  const wireMode = (btn, mode) => {
    btn.addEventListener("pointerdown", (e) => {
      e.preventDefault(); e.stopPropagation();
      setMode(mode);
    });
    btn.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); });
  };
  wireMode(btnFL, "fl2va");
  wireMode(btnRef, "ref2va");

  selRatio.onchange = (v) => {
    if (v === "custom") return;
    const fam = RATIOS.find((r) => r.label === v);
    if (!fam) return;
    /* keep the rung of the ladder they were already on, if it exists */
    const cur = findRatio(st.width, st.height);
    const rung = cur ? cur.sizes.findIndex((z) => z.w === st.width && z.h === st.height) : 0;
    const pick = fam.sizes[Math.min(Math.max(0, rung), fam.sizes.length - 1)];
    st.width = pick.w; st.height = pick.h; canvasToAll(); render(); commit();
  };
  selSize.onchange = (v) => {
    if (v === "custom") return;
    const [w, h] = v.split("x").map(Number);
    st.width = w; st.height = h; canvasToAll(); render(); commit();
  };
  const snap = (v) => Math.max(32, Math.round(v / 32) * 32);
  inW.onchange = () => { st.width = snap(+inW.value || 768); canvasToAll(); render(); commit(); };
  inH.onchange = () => { st.height = snap(+inH.value || 768); canvasToAll(); render(); commit(); };
  /* the "always" tick beside "all clips": the canvas change goes to every clip */
  function canvasToAll() {
    if (!cbResAll.checked) return;
    const p = proj();
    stash();
    for (const sh of p.shots) {
      if (sh && sh.state) { sh.state.width = st.width; sh.state.height = st.height; }
    }
  }

  /* UPSCALE TO is one size for the whole project: Glide Join refuses to join
     two upscales of different sizes, so a clip left on the old size only
     shows up as an error mid Render all. Every change lands in every clip. */
  function upToAll() {
    const p = proj();
    stash();
    for (const sh of p.shots) {
      if (sh && sh.state) { sh.state.up_width = st.up_width; sh.state.up_height = st.up_height; }
    }
  }
  selUp.onchange = (v) => {
    upCustom = v === "custom";
    if (v === "off") { st.up_width = 0; st.up_height = 0; }
    else if (v === "custom") {
      if (!(st.up_width > 0)) {
        const f = upPresets().find((o) => o.label === "1080p");
        st.up_width = f.w; st.up_height = f.h;
      }
      upToAll(); render(); commit(); inUW.focus(); inUW.select();
      return;
    } else {
      const [w, h] = v.split("x").map(Number);
      st.up_width = w; st.up_height = h;
    }
    upToAll(); render(); commit();
  };
  const snapUp = (v, d) => Math.min(8192, Math.max(32, Math.round((+v || d) / 32) * 32));
  /* the fields show the size in this clip's orientation, so store what they show */
  inUW.onchange = () => { st.up_width = snapUp(inUW.value, +inUW.value || 1920);
    st.up_height = snapUp(inUH.value, +inUH.value || 1088); upToAll(); render(); commit(); };
  inUH.onchange = () => { st.up_height = snapUp(inUH.value, +inUH.value || 1088);
    st.up_width = snapUp(inUW.value, +inUW.value || 1920); upToAll(); render(); commit(); };
  inUW.onpointerdown = inUH.onpointerdown = (e) => e.stopPropagation();

  bAllRes.onclick = () => {
    const p = proj();
    if (p.shots.length < 2) return;
    /* Rewrites every clip in the project, so it goes through the same .bak the
       other list-rewriting actions use - Revert undoes it. */
    snapProject("canvas and upscale size applied to every clip");
    stash();                                  // the clip on screen first
    for (const sh of p.shots) {
      if (sh && sh.state) {
        sh.state.width = st.width; sh.state.height = st.height;
        sh.state.up_width = st.up_width; sh.state.up_height = st.up_height;
      }
    }
    commit();
    /* The change lands in clips that are not on screen, so without a word here
       the button looks like it did nothing. */
    bAllRes.textContent = `${p.shots.length} clips`;
    bAllRes.classList.add("done");
    clearTimeout(bAllRes._t);
    bAllRes._t = setTimeout(() => {
      bAllRes.textContent = "all clips";
      bAllRes.classList.remove("done");
    }, 1400);
  };

  selLen.onchange = (v) => {
    if (v === "custom") return;
    st.length = +v; render(); commit();
  };
  inLen.onchange = () => { st.length = alignFrames(+inLen.value || 124); render(); commit(); };

  bMatch.onclick = () => { st.ref_image_size = "match"; render(); commit(); };
  bMax.onclick = () => { st.ref_image_size = "max"; render(); commit(); };
  /* In upscale mode the refine multiplier is one value for the whole project,
     like UPSCALE TO: a chain refined at different factors does not match
     across its seams, and per-clip values drift apart without anyone noticing.
     Drafts do not use it. */
  function refineToAll() {
    if (!upscaleOn()) return;
    node.properties.gcast_up_refine = st.ref_refine_scale;   /* re-used when the tick goes back on */
    const p = proj();
    stash();
    for (const sh of p.shots) {
      if (sh && sh.state) sh.state.ref_refine_scale = st.ref_refine_scale;
    }
  }
  selRefine.onchange = (v) => {
    if (v === "custom") {
      refineCustom = true;
      render();
      inRefine.focus(); inRefine.select();
      return;
    }
    refineCustom = false;
    st.ref_refine_scale = +v;
    refineToAll(); render(); commit();
  };
  inRefine.onchange = () => {
    const v = Number(inRefine.value);
    st.ref_refine_scale = Number.isFinite(v) ? Math.min(4, Math.max(1, Math.round(v * 100) / 100)) : 1;
    refineToAll(); render(); commit();
  };

  ta.addEventListener("input", () => { st.prompt = ta.value; renderTags(); renderCheck(); maybeAC(); commit(); });
  ta.addEventListener("pointerdown", (e) => e.stopPropagation());
  /* The DOM widget sits over the canvas and eats wheel and drag. Rather than
   * disabling pointer events (which risks reaching a shared container and
   * freezing the whole graph), re-dispatch the event onto the canvas. */
  const graphCanvas = () => app.canvas?.canvas || document.querySelector("canvas#graph-canvas");

  const INTERACTIVE = "button, select, input, textarea, label, " +
    ".gcast-slot, .gcast-media, .gcast-chip, .gcast-track, .gcast-thumb, .gcast-wav";

  root.addEventListener("wheel", (e) => {
    closeAC();
    /* Anything that can scroll itself keeps the wheel -- but only while it
     * actually has somewhere to go. Returning early is not enough on its own:
     * without stopPropagation the event carries on to the canvas handler and
     * zooms the graph instead of scrolling the prompt. At either end of the
     * scroll, hand it on so a short prompt still zooms like the rest of the
     * panel. No preventDefault -- the browser does the scrolling. */
    /* A scrollable area keeps the wheel outright. Handing it on at the ends
     * sounds tidy but means a wheel-down at scrollTop 0 zooms the graph
     * instead of scrolling -- which is the whole complaint. overscroll-behavior
     * in the CSS stops the scroll chaining onward once it does hit an end. */
    if (e.target.closest("textarea, .gcast-ac")) {
      e.stopPropagation();
      return;
    }
    const cv = graphCanvas();
    if (!cv) return;
    e.preventDefault();
    e.stopPropagation();
    cv.dispatchEvent(new WheelEvent("wheel", {
      deltaX: e.deltaX, deltaY: e.deltaY, deltaMode: e.deltaMode,
      clientX: e.clientX, clientY: e.clientY,
      ctrlKey: e.ctrlKey, shiftKey: e.shiftKey,
      bubbles: true, cancelable: true,
    }));
  }, { passive: false });

  /* NO pointerdown forwarding to the canvas. v2 takes pointer CAPTURE on that
   * press and only releases it from its own state machine, which ignores an
   * untrusted event -- so the canvas keeps panning with the mouse until a
   * real press elsewhere clears it. Confirmed in the event log: every stuck
   * drag began with a re-dispatched pointerdown and ended on the next real
   * press with lostpointercapture. Wheel forwarding above is fine, because
   * wheel does not capture. The node still drags by its title bar.
   */

  /* Miss a slot and the file falls through to ComfyUI, which answers by
   * spawning a LoadAudio node on the graph. The node swallows the whole drop
   * instead: while a file is over it, every slot that could take that file is
   * armed so the target is visible, and a release that lands on none of them
   * is routed to the first empty slot of the right kind rather than escaping. */
  let dragDepth = 0;

  function armSlots(kind) {
    root.querySelectorAll("[data-kind]").forEach((n) => {
      n.classList.toggle("gcast-armed", kind === "" || n.dataset.kind === kind);
    });
  }
  function disarm() {
    dragDepth = 0;
    root.querySelectorAll(".gcast-armed, .drop").forEach((n) => {
      n.classList.remove("gcast-armed", "drop");
    });
  }

  root.addEventListener("dragenter", (e) => {
    const k = dragKind(e);
    if (k === null) return;
    e.preventDefault(); e.stopPropagation();
    dragDepth++;
    armSlots(k);
  });
  root.addEventListener("dragover", (e) => {
    if (dragKind(e) === null) return;
    e.preventDefault(); e.stopPropagation();      /* keep it off the canvas */
  });
  root.addEventListener("dragleave", (e) => {
    if (dragKind(e) === null) return;
    if (--dragDepth <= 0) disarm();
  });
  window.addEventListener("dragend", disarm);
  window.addEventListener("drop", disarm);

  root.addEventListener("drop", async (e) => {
    const k = dragKind(e);
    if (k === null) return;
    e.preventDefault(); e.stopPropagation();       /* never reaches the graph */
    const onSlot = e.target.closest("[data-kind]");
    disarm();
    if (onSlot) return;                            /* the slot handled it */
    const files = Array.from(e.dataTransfer?.files || []);
    if (!files.length) return;
    /* awaited: routeFiles is async, so the un-awaited call returned a
       Promise and the "no rack took it" flash could never fire */
    const routed = await routeFiles(files, k);
    if (!routed) flashPanel();
  });

  /* ---------------------------------------------------------------- paste
   * Ctrl+V, the same way a stock LoadImage node takes it.
   *
   * ComfyUI's own paste handler looks for pasteFile() on the CURRENT node and,
   * finding none, drops a fresh LoadImage node on the graph -- the same escape
   * the drop handler above closes. Two entries, deliberately non-overlapping:
   *
   *   pointer over the panel   -> this listener takes it, hovered slot wins
   *   node selected, pointer elsewhere -> core calls pasteFile() (see register)
   *
   * It listens in the CAPTURE phase on window so it runs before core's
   * document-level handler, and only stops propagation when it actually
   * consumes the paste. Hover is the signal rather than selection because
   * pressing the panel background does not select the node (the pointerdown
   * re-dispatch to the canvas was removed) -- so "click a slot, hit Ctrl+V"
   * would otherwise paste into nothing.
   */
  let overPanel = false;
  let hoverEl = null;
  /* pointerenter/leave do not bubble, so these describe the panel itself */
  root.addEventListener("pointerenter", () => { overPanel = true; });
  root.addEventListener("pointerleave", () => { overPanel = false; hoverEl = null; });
  /* pointerover DOES bubble: fires for every descendant, so hoverEl clears
     itself as soon as the pointer moves off a slot onto plain panel */
  root.addEventListener("pointerover", (e) => {
    hoverEl = e.target?.closest?.("[data-kind]") || null;
  });

  /* A clipboard image has no useful name -- Chrome calls every one of them
   * image.png. Stamping it keeps successive pastes apart in input/cglide/
   * instead of leaning on the server's (1)(2) suffixing. */
  function nameForPaste(file) {
    const mime = file.type || "image/png";
    const ext = (mime.split("/")[1] || "png").split("+")[0].replace("jpeg", "jpg");
    return `pasted-${Date.now()}.${ext}`;
  }

  /* Paste has no pointer trail, so without a flash there is no telling which
     of nine slots took the image. Reuses the drop look. */
  function flashTarget(node_) {
    if (!node_) return;
    node_.classList.add("drop");
    setTimeout(() => node_.classList.remove("drop"), 260);
  }

  async function takePaste(file, target) {
    if (!file) return;
    const kind = fileKind(file) || "image";
    const named = new File([file], nameForPaste(file), { type: file.type || "image/png" });
    const slot = target && root.contains(target) ? target.__gcastSlot : null;
    if (slot) {
      if (target.dataset.kind !== kind) { flashWrong(target); return; }
      flashTarget(target);
      await assign(slot, named, kind, target.__gcastToken || null);
      return;
    }
    const routed = await routeToFreeSlot(kind, named);
    if (!routed) flashPanel();
  }

  const onPaste = (e) => {
    const cd = e.clipboardData;
    if (!cd) return;
    const file = Array.from(cd.files || [])[0]
      || Array.from(cd.items || [])
           .filter((i) => i.kind === "file")
           .map((i) => i.getAsFile())
           .find(Boolean);
    if (!file) return;
    const tgt = e.target;
    const editing = !!tgt && (tgt.tagName === "TEXTAREA" || tgt.tagName === "INPUT");
    /* Typing in the prompt: anything carrying text is a text paste, always.
       A screenshot with no text beside it still belongs in a slot. */
    if (editing && Array.from(cd.types || []).includes("text/plain")) return;
    const over = hoverEl && root.contains(hoverEl) ? hoverEl : null;
    const mine = overPanel || over || (editing && root.contains(tgt));
    if (!mine) return;                  /* not ours: core, or pasteFile below */
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation?.();
    takePaste(file, over);
  };
  window.addEventListener("paste", onPaste, true);

  ac.addEventListener("wheel", (e) => e.stopPropagation());
  root.addEventListener("scroll", () => closeAC(), true);

  function load(raw) { st = parseInitial(raw); ta.value = st.prompt; render(); }

  return {
    root,
    tryResume,
    destroy() {
      try { laneStop(false); } catch (e) { /* never block removal */ }
      ac.remove();
      rp.remove();
      try { api.removeEventListener("execution_success", onPromptDone); } catch (e) { /* older api */ }
      try {
        api.removeEventListener("execution_start", onRunStart);
        api.removeEventListener("executing", onRunExecuting);
        api.removeEventListener("progress", onRunProgress);
      } catch (e) { /* older api */ }
      if (runTick) { clearInterval(runTick); runTick = null; }
      /* a window listener per node instance would outlive the node */
      window.removeEventListener("paste", onPaste, true);
      window.removeEventListener("wheel", onPromptWheel, true);
      window.removeEventListener("wheel", onTlWheel, true);
      if (tlPanRaf) cancelAnimationFrame(tlPanRaf);
      window.removeEventListener("pointerdown", tlDown, true);
      window.removeEventListener("pointerdown", tlRuleDown, true);
      window.removeEventListener("mousedown", tlNoAutoWin, true);
      window.removeEventListener("auxclick", tlNoAutoWin, true);
    },
    load,
    /* Core's route, used when the node is selected but the pointer is not over
       the panel. No hovered slot, so it routes like a loose drop. */
    pasteFile(file) { takePaste(file, null); },
    save() { return JSON.stringify(st); },
    get state() { return st; },
  };
}

/* ============================================================ register */

/* Printed once on load: which build of this file the browser is running.
   Browsers cache extension scripts hard, so "I updated it and nothing
   changed" is answered by this line before anything else. */
const H3_BUILD = "1.5.9 \u00b7 2026-12-25";
console.log(`[H3 Studio] build ${H3_BUILD}`);

/* Keep the studio overlay on the node's width. A stored width that is not
   the node is the properties-panel write described at addDOMWidget. */
function guardStudioWidth(widget, node) {
  let held;
  Object.defineProperty(widget, "width", {
    configurable: true,
    enumerable: true,
    get() { return held; },
    set(v) {
      const nodeW = node.size && +node.size[0];
      if (nodeW && Number.isFinite(+v) && Math.abs(+v - nodeW) > 2) return;
      held = Number.isFinite(+v) ? +v : undefined;
    },
  });
}

app.registerExtension({
  name: "cglide.glidecast",
  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData.name !== NODE_ID) return;
    injectCSS();

    const onCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const r = onCreated?.apply(this, arguments);

      const data = this.widgets?.find((w) => w.name === "h3_data");
      if (data) {
        /* Hiding a widget differs between frontends:
         *   v1 honours computeSize returning zero height
         *   v2 honours widget.hidden, and does NOT understand type "hidden" --
         *     forcing that type makes it fall back to drawing a plain text
         *     widget, which then floats over the panel and eats clicks.
         * So: set both real mechanisms, and never touch .type. */
        /* Hiding a widget has changed convention across frontend versions, so
         * set every mechanism that has ever been honoured:
         *   v1  - computeSize returning zero height
         *   v2  - widget.hidden / computeLayoutSize
         *   both - type "converted-widget", the convention used when a widget
         *          is turned into an input socket. It is a type the frontend
         *          KNOWS, unlike "hidden", which it drew as a plain text row. */
        data.origType = data.origType || data.type;
        data.origComputeSize = data.computeSize;
        data.type = "converted-widget";
        data.hidden = true;
        data.options = Object.assign({}, data.options, { hidden: true });
        data.computeSize = () => [0, -4];
        data.computeLayoutSize = () => ({ minHeight: 0, maxHeight: 0, minWidth: 0 });
        data.label = "";
        data.tooltip = "";
        data.serializeValue = data.serializeValue || (() => data.value);
        if (data.element) {
          Object.assign(data.element.style, {
            display: "none", visibility: "hidden", pointerEvents: "none",
            position: "absolute", left: "-99999px", top: "0",
            width: "0px", height: "0px", opacity: "0", zIndex: "-1",
          });
          data.element.hidden = true;
          data.element.tabIndex = -1;
        }
      }

      const ui = buildUI(this);
      this.h3ui = ui;
      /* No getMinHeight: LiteGraph adds it on top of the socket rows, which
         sit BESIDE the panel, not above it - tested in a real ComfyUI, that
         made the minimum taller than the node and a drag upward grew it. The
         floor is onResize's, from the measured content. */
      const uiWidget = this.addDOMWidget("h3_ui", "div", ui.root, {
        serialize: false, hideOnZoom: false, hideInPanel: true,
      });
      if (uiWidget.options) uiWidget.options.hideInPanel = true;
      /* Clicking the node selects it, and the right-hand properties panel
         draws any widget it does not recognise through WidgetLegacy. That
         draw writes widget.width to the PANEL canvas clientWidth
         (ComfyUI_frontend #11574). The graph overlay then sizes this studio
         from `widget.width ?? node.width`, minus the DOM widget's 10px
         margin on each side — a ~468px panel becomes width:448px on the
         black workspace, while the node itself stays wide.
         hideInPanel keeps h3_ui out of that panel. The setter drops a width
         that is not the node's, for a frontend that still draws it. */
      guardStudioWidth(uiWidget, this);

      /* The widget's own wrapper is <div class="dom-widget">, sitting inside
       * .isolate inside #graph-canvas-container. ONLY the dom-widget div may be
       * made transparent -- going any higher reaches the canvas container and
       * freezes the entire graph. */
      requestAnimationFrame(() => {
        const wrap = ui.root.parentElement;
        if (wrap && wrap.classList.contains("dom-widget")) {
          wrap.style.pointerEvents = "none";
        }
      });

      /* v2 wraps every DOM widget in a full-size .dom-widget div. Hiding the
       * inner element is not enough -- the wrapper stays, covers the node and
       * swallows every click. Hide the wrappers belonging to THIS node's other
       * widgets only; never touch shared containers. */
      const hideStrayWrappers = () => {
        const mine = ui.root.closest(".dom-widget");
        for (const w of this.widgets || []) {
          if (!w || w === uiWidget || !w.element) continue;
          const wrap = w.element.closest?.(".dom-widget");
          if (wrap && wrap !== mine) {
            wrap.style.display = "none";
            wrap.style.pointerEvents = "none";
          }
        }
      };
      requestAnimationFrame(hideStrayWrappers);
      setTimeout(hideStrayWrappers, 250);
      this.gcastTidy = hideStrayWrappers;

      ui.load(data ? data.value : "");

      this.size = [980, MIN_H_REF];
      this.setSize?.([980, MIN_H_REF]);
      return r;
    };

    /* ComfyUI's document paste handler calls pasteFile() on the current node
     * when the clipboard holds an image, and spawns a LoadImage node when no
     * node answers. Answering here keeps the paste inside the panel. The
     * hover-based listener in buildUI covers the commoner case where the node
     * is under the pointer but was never selected. */
    nodeType.prototype.pasteFile = function (file) {
      if (!this.h3ui?.pasteFile) return false;
      this.h3ui.pasteFile(file);
      return true;               /* truthy: core treats the paste as handled */
    };

    const onRemoved = nodeType.prototype.onRemoved;
    nodeType.prototype.onRemoved = function () {
      this.h3ui?.destroy?.();
      return onRemoved?.apply(this, arguments);
    };

    const onConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function (info) {
      const r = onConfigure?.apply(this, arguments);
      const data = this.widgets?.find((w) => w.name === "h3_data");
      if (this.h3ui && data) this.h3ui.load(data.value);
      /* A Render all in progress when this workflow was last on screen - a
         workflow tab switch or a page reload rebuilds the node - is picked
         back up here. After a beat, so the graph is fully configured and the
         node has its id. */
      const ui = this.h3ui;
      if (ui && ui.tryResume) setTimeout(() => ui.tryResume(), 1200);
      if (this.gcastTidy) setTimeout(this.gcastTidy, 60);
      return r;
    };

    /* Nodes 2.0 (Vue nodes) sizes the panel from its content and handles
       this itself. The classic canvas does not, so there the node stops where
       the prompt reaches its smallest (90px) instead of shrinking into a
       scrolling panel. */
    const vueNodes = () => {
      try {
        const st = app.extensionManager && app.extensionManager.setting;
        if (st && typeof st.get === "function") return !!st.get("Comfy.VueNodes.Enabled");
        return !!(app.ui && app.ui.settings && app.ui.settings.getSettingValue
                  && app.ui.settings.getSettingValue("Comfy.VueNodes.Enabled"));
      } catch (e) { return false; }
    };
    const onResize = nodeType.prototype.onResize;
    nodeType.prototype.onResize = function (size) {
      if (size[0] < 900) size[0] = 900;
      if (!vueNodes() && this.h3MinHeight > 0 && size[1] < this.h3MinHeight) {
        size[1] = this.h3MinHeight;
      }
      return onResize?.apply(this, arguments);
    };
  },
});
