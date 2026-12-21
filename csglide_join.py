"""Glide Join — assemble a continuation onto the clip it continued from.

The anchored frames come back at the HEAD of the new clip, so the same span of
time exists twice: once in the source, once re-rendered by the model. This node
drops one copy and hands the result to Glide Video as a single stream.

Which copy it drops is the whole question, and H3 answers it differently from
LTX. On the LTX chunk render the guide pinned the next chunk's frame 0
PIXEL-IDENTICAL to the previous chunk's overlapped frame, so cutting at the
start of the overlap cost nothing. H3 pins nothing: the anchored frames are
conditioning, and the model re-renders that span in its own colour.

  early_cut  keeps the continuation's version and corrects its colour against
             the source frame by frame. The overlap is then one continuous
             model trajectory, so motion carries better - verified.
  hard_cut   keeps the source's own frames and drops the re-rendered head.
             Nothing to correct, but the join lands at the END of the overlap
             where the two renders have diverged most.

Colour correction is affine and per-frame, because for the length of the
overlap both clips render the SAME INSTANTS and that is ground truth. A single
mean offset assumes the two differ by a constant lift, which is not how
exposure works; fitting gain and offset against the matching frame catches
level, contrast and colour together. Measured against a synthetic
gain-plus-lift flicker: mean matching left 0.021 pixel error, affine left
0.000.
"""

import collections
import json
import os

import numpy as np
import torch

try:
    from .csglide_cast import FULL_SIDECAR, _clean_origin, _render_path
    from .csglide_paths import PathRefused, safe_path
except ImportError:  # loaded outside the package (tests)
    from csglide_cast import FULL_SIDECAR, _clean_origin, _render_path
    from csglide_paths import PathRefused, safe_path

try:
    import av
except Exception:  # pragma: no cover
    av = None


SEAM_MODES = ["early_cut", "early_scurve", "hard_cut"]
OUTPUT_MODES = ["film", "clip"]

# The line Glide Join adds to the chain note, which Glide Video writes into the
# file's "description". Assemble film reads the LAST one in a clip's file: how
# many frames at the end of the previous clip this clip replaces, and whether
# the file is a whole film (output = film) or one clip (output = clip).
JOIN_MARK = "[cglide-join]"
FIT_SIZE = 48          # frames are averaged to this before fitting
ALIGN_SEARCH = 2       # frames either way when checking correspondence
EASE_FRAMES = 96       # clean start: frames the correction takes to leave (48 showed as a shift)


# --------------------------------------------------------------------------
# source loading
# --------------------------------------------------------------------------

def _open_source(path):
    """The clip to continue from, inside ComfyUI's output, input or temp
    folder only. H3 Studio's source_video is a full path inside one of them;
    a typed name is looked up in output/ first, then input/."""
    if av is None:
        raise RuntimeError("Glide Join: PyAV is required to read the source clip.")
    try:
        p = safe_path(path, bases=("output", "input", "temp"))
    except PathRefused as e:
        raise PathRefused("Glide Join: %s" % e)
    if not p:
        raise FileNotFoundError(
            "Glide Join: source clip not found: %r. Wire H3 Studio's source_video "
            "output, or give a file inside ComfyUI's output or input folder." % path)
    return p


CHAIN_TAG = "description"


def _read_chain(path):
    """The source clip's chain note, or "" if it has none.

    Each link carries the note the link before it wrote, so the history
    accumulates on its own - clip 3's file ends up holding how clip 1 and
    clip 2 were made as well as itself. Which is the point: once three clips
    are joined into one file there is otherwise no way back to the seed that
    produced the middle of it.

    Rides on "description" rather than a tag of our own because matroska maps
    a known set of tag names and quietly drops the rest, and losing the
    history in silence is worse than not having it. "comment" is left alone -
    that one is ComfyUI's workflow JSON and dragging the file back into
    ComfyUI has to keep working.
    """
    try:
        with av.open(path) as container:
            for key in (CHAIN_TAG, CHAIN_TAG.upper()):
                got = (container.metadata or {}).get(key)
                if got:
                    return str(got).strip()
    except Exception as e:
        print("[Glide Join] could not read the chain note from %s (%s)" % (path, e))
    return ""


def _load_frames(path):
    """Decode a clip to float RGB, keeping whatever bit depth it was written at.

    rgb48le rather than rgb24 on purpose. The chain intermediate is 10 bits a
    channel, and reading it as 8 rounds 1024 levels down to 256 before the
    affine fit ever sees them - then multiplies those coarser steps by the
    gain and re-encodes to 10 bits again. A flat sky is where that shows, and
    it stacks once per link. rgb48le is simply the nearest format wide enough
    to hold the 10 bits intact; the top bits are padding.

    Falls back to rgb24 if the build cannot give rgb48le, so an unusual ffmpeg
    degrades to the old behaviour rather than failing the join.

    Decoded straight into ONE preallocated float32 array. The obvious version -
    append each frame to a list, np.stack it, .astype it, then divide - holds
    four copies of the same clip at peak, and on a long source that is what
    runs the machine out of memory (issue #23: a 46s 1664x960 source peaked
    past 50 GB). Same pixels, same result, about a quarter of the memory.
    """
    depth = 65535.0
    fmt = "rgb48le"
    out = None
    i = 0
    with av.open(path) as container:
        stream = container.streams.video[0]
        stream.thread_type = "AUTO"

        # Frame count up front so the array can be allocated once. mp4 and mkv
        # both carry it; if it is missing, fall back to duration x rate, and
        # only guess as a last resort. Growing later costs a copy, which is
        # the thing this function exists to avoid.
        n = int(stream.frames or 0)
        if n <= 0:
            try:
                n = int(float(stream.duration * stream.time_base)
                        * float(stream.average_rate))
            except Exception:
                n = 0
        if n <= 0:
            n = 256


        for frame in container.decode(video=0):
            if fmt == "rgb48le":
                try:
                    a = frame.to_ndarray(format="rgb48le")
                except Exception as e:
                    if i:
                        raise
                    print("[Glide Join] 16-bit decode unavailable (%s), "
                          "falling back to 8-bit" % e)
                    fmt, depth = "rgb24", 255.0
                    a = frame.to_ndarray(format="rgb24")
            else:
                a = frame.to_ndarray(format=fmt)

            if out is None:
                out = np.empty((n,) + a.shape, dtype=np.float32)
            elif i >= out.shape[0]:
                # Metadata undercounted. Grow by half rather than per frame,
                # so a wrong count costs one copy instead of hundreds.
                grow = max(64, out.shape[0] // 2)
                out = np.concatenate(
                    [out, np.empty((grow,) + a.shape, dtype=np.float32)])

            out[i] = a          # uint16/uint8 -> float32, written in place
            out[i] /= depth
            i += 1

    if not i:
        raise ValueError("Glide Join: no video frames decoded from %s" % path)
    return torch.from_numpy(out[:i])


def _load_tail(path, n):
    """The LAST n frames of a clip, as float RGB - nothing before them is kept.

    This is what makes output = clip cheap: the colour fit, the frame
    correspondence check and the s-curve only ever look at the overlap, so
    there is no reason to hold the rest of the source in memory. Decoding
    still has to run from the last keyframe before the tail (that is how
    video works), so it seeks there first; a few seconds of decode, kept in a
    deque of n frames, whatever the source's length.

    Same pixels as _load_frames on the same frames: same rgb48le path, same
    /65535. If the seek lands too late (a file without a usable index), it
    starts again from the top - slower, still n frames in memory.
    """
    n = max(1, int(n))

    def run(seek_to):
        depth, fmt = 65535.0, "rgb48le"
        keep = collections.deque(maxlen=n)
        total = 0
        with av.open(path) as container:
            stream = container.streams.video[0]
            stream.thread_type = "AUTO"
            if seek_to is not None:
                container.seek(seek_to, stream=stream, backward=True, any_frame=False)
            first_pts = None
            for frame in container.decode(video=0):
                if first_pts is None:
                    first_pts = frame.pts
                if fmt == "rgb48le":
                    try:
                        a = frame.to_ndarray(format="rgb48le")
                    except Exception as e:
                        if total:
                            raise
                        print("[Glide Join] 16-bit decode unavailable (%s), "
                              "falling back to 8-bit" % e)
                        fmt, depth = "rgb24", 255.0
                        a = frame.to_ndarray(format="rgb24")
                else:
                    a = frame.to_ndarray(format=fmt)
                f = a.astype(np.float32)
                f /= depth
                keep.append(f)
                total += 1
            return keep, total, first_pts

    seek_to = None
    try:
        with av.open(path) as c:
            st = c.streams.video[0]
            if st.duration and st.time_base and st.average_rate:
                dur = float(st.duration * st.time_base)
                back = (n + 48) / float(st.average_rate) + 2.0
                if dur > back + 1.0:
                    seek_to = int((dur - back) / float(st.time_base))
            elif c.duration:
                dur = c.duration / 1e6
                back = n / 24.0 + 4.0
                if dur > back + 1.0:
                    seek_to = int((dur - back) / float(st.time_base or 1e-6))
    except Exception:
        seek_to = None

    keep, total, first_pts = run(seek_to)
    if seek_to is not None and (len(keep) < n or first_pts is None):
        keep, total, _ = run(None)          # the seek was no good: from the top
    if not keep:
        raise ValueError("Glide Join: no video frames decoded from %s" % path)
    return torch.from_numpy(np.stack(list(keep)))


def _load_audio(path):
    with av.open(path) as container:
        if not container.streams.audio:
            return None
        stream = container.streams.audio[0]
        stream.thread_type = "AUTO"
        rate = int(stream.rate or 48000)
        chunks = []
        for frame in container.decode(audio=0):
            a = frame.to_ndarray()
            if a.ndim == 1:
                a = a[None, :]
            chunks.append(a.astype(np.float32))
    if not chunks:
        return None
    wf = np.concatenate(chunks, axis=-1)
    if wf.max() > 1.5:
        wf = wf / 32768.0
    if wf.shape[0] == 1:
        wf = np.repeat(wf, 2, axis=0)
    return {"waveform": torch.from_numpy(wf)[None, :2], "sample_rate": rate}


# --------------------------------------------------------------------------
# colour
# --------------------------------------------------------------------------

def _resample(wave, src, dst):
    """[C, N] from src Hz to dst Hz. torchaudio when it is there (it is in
    every ComfyUI install that can decode audio), linear otherwise."""
    if src == dst:
        return wave
    try:
        import torchaudio
        return torchaudio.functional.resample(wave.float(), int(src), int(dst))
    except Exception:
        n = max(1, int(round(wave.shape[-1] * float(dst) / float(src))))
        return torch.nn.functional.interpolate(wave.float()[None], size=n,
                                               mode="linear", align_corners=False)[0]


def _small(frame):
    """Frame reduced to FIT_SIZE^2 averages, as [P, 3].

    Averaging down before fitting is what makes the fit robust: a highlight the
    model moved lands in one cell instead of skewing the regression, while the
    tone relationship - the thing being measured - survives untouched.
    """
    x = frame.movedim(-1, 0).unsqueeze(0)
    x = torch.nn.functional.adaptive_avg_pool2d(x, FIT_SIZE)
    return x.view(3, -1).movedim(0, 1)


def _affine_fit(a, b, gain_limit=2.0):
    """Per-channel (gain, offset) carrying b onto a, by least squares.

    Degenerate frames - a flat plate with nothing to regress against, or two
    frames that do not actually correspond - fall back to gain 1 and a plain
    mean offset rather than dividing by nothing.
    """
    A, B = _small(a), _small(b)
    ma, mb = A.mean(0), B.mean(0)
    vb = ((B - mb) ** 2).mean(0)
    cov = ((A - ma) * (B - mb)).mean(0)
    g = torch.where(vb > 1e-8, cov / vb.clamp(min=1e-8), torch.ones_like(vb))
    g = g.clamp(1.0 / gain_limit, gain_limit)
    return g, ma - g * mb


def _fit_error(a, b):
    g, o = _affine_fit(a, b)
    return float((_small(a) - (_small(b) * g + o)).abs().mean())


def _best_shift(src, ext, ov):
    """Which ext frame really is src[-ov + k], within +/- ALIGN_SEARCH.

    The per-frame correction rests on ext[k] being the model's version of
    src[-ov + k]. Off by one and every frame is corrected with its neighbour's
    numbers, which reads as flicker rather than as a shift. Cheap to measure:
    fit each candidate alignment and keep the one leaving the least residual.
    """
    n = min(ov, ext.shape[0])
    if n < 3:
        return 0
    probe = [0, n // 2, n - 1]
    best, best_err = 0, None
    for s in range(-ALIGN_SEARCH, ALIGN_SEARCH + 1):
        errs = [_fit_error(src[-ov + k], ext[k + s])
                for k in probe if 0 <= k + s < ext.shape[0]]
        if not errs:
            continue
        err = sum(errs) / len(errs)
        if best_err is None or err < best_err - 1e-6:
            best, best_err = s, err
    return best


def _tracked_affine(src, ext, ov):
    """Per-frame gain and offset across the overlap, held constant after it.

    ext[k] and src[-ov + k] are the same instant rendered twice, so for the
    length of the overlap there is ground truth to fit against. Past it there
    is no reference left, so the last fit is held - a fixed correction, never
    an extrapolated one.

    Inside the overlap the continuation ends up reproducing the source's own
    exposure, including any breathing in it. That is correct: it IS that
    moment, and the source is what the film shows either side of it.
    """
    n = min(ov, ext.shape[0])
    shift = _best_shift(src, ext, ov)
    gains = torch.ones(ext.shape[0], 3, dtype=ext.dtype)
    offs = torch.zeros(ext.shape[0], 3, dtype=ext.dtype)

    done = []
    for k in range(n):
        j = k + shift
        if 0 <= j < ext.shape[0]:
            # the fit belongs to the frame it was measured ON, not to the
            # source frame's index - backwards applies every correction one
            # frame out, which is the flicker it exists to remove
            gains[j], offs[j] = _affine_fit(src[-ov + k], ext[j])
            done.append(j)

    if not done:
        return None, None, shift
    lo, hi = done[0], done[-1]
    for i in range(0, lo):
        gains[i], offs[i] = gains[lo], offs[lo]
    for i in range(hi + 1, ext.shape[0]):
        gains[i], offs[i] = gains[hi], offs[hi]
    return gains, offs, shift


def _ease_off(gains, offs, ov):
    """Let the held correction go over EASE_FRAMES past the overlap.

    For H3 Studio's clean start: the overlap was brought back to the look of
    the chain's first clip, so the last fit is the drift it took OUT. Held to
    the end of the clip it would all come back, link after link.
    """
    n = min(EASE_FRAMES, gains.shape[0] - ov)
    w = (1.0 - torch.arange(1, gains.shape[0] - ov + 1, dtype=gains.dtype)
         / (n + 1)).clamp(min=0.0)[:, None]
    gains[ov:] = 1.0 + (gains[ov:] - 1.0) * w
    offs[ov:] = offs[ov:] * w


def _clean_start_on(prompt, uid):
    """Did the H3 Studio wired into overlap_frames use a clean start? Without
    a full latent of any of the chain's clips it falls back to the plain
    latent hold."""
    try:
        link = prompt[str(uid)]["inputs"]["overlap_frames"]
        orgs = json.loads(prompt[str(link[0])]["inputs"]["h3_data"]).get("clean_start")
    except (KeyError, TypeError, ValueError, AttributeError):
        return False
    return isinstance(orgs, list) and any(
        _render_path(_clean_origin(o), FULL_SIDECAR) is not None for o in orgs)


def _scurve(n):
    """Weights 0..1 for the continuation's side of a ramped join.

    tanh k=4: soft at both ends, crosses 50/50 fast, so it spends about two
    frames in the 30-70% ghost zone instead of four. Ramps a velocity
    difference rather than stepping it.
    """
    if n <= 1:
        return torch.ones(max(1, n))
    t = torch.linspace(0.0, 1.0, n)
    w = torch.tanh(4.0 * (t - 0.5))
    return (w - float(w[0])) / (float(w[-1]) - float(w[0]))


def _mark(chain, output, trim, ov, mode):
    """The chain note plus this join's own line, read back by Assemble film."""
    line = "%s output=%s trim_prev=%d overlap=%d mode=%s" % (
        JOIN_MARK, output, int(trim), int(ov), mode)
    chain = (chain or "").strip()
    return (chain + "\n" + line) if chain else line


class CSGlideJoin:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "source_video": ("STRING", {
                    "default": "",
                    "tooltip": "The clip this one continues from. Wire H3 Studio's "
                               "source_video output. Point this at your LAST "
                               "CLIP, not at an assembled film - the whole "
                               "source is decoded to join it."}),
                "images": ("IMAGE", {
                    "tooltip": "The continuation's decoded frames, untrimmed - the "
                               "anchored head must still be on them."}),
                "overlap_frames": ("INT", {
                    "default": 22, "min": 0, "max": 4096,
                    "tooltip": "Frames anchored from the source. Wire H3 Studio's "
                               "trim_frames output so it always matches what was "
                               "actually anchored."}),
                "seam_mode": (SEAM_MODES, {
                    "default": "early_cut",
                    "tooltip": "early_cut: keep the continuation's overlap and colour "
                               "it against the source - one continuous model "
                               "trajectory, so motion carries better. early_scurve: "
                               "the same join ramped over a few frames, for when the "
                               "speed change is visible. hard_cut: keep the source's "
                               "own frames instead and drop the re-rendered head."}),
                "seam_blend_frames": ("INT", {
                    "default": 6, "min": 1, "max": 64,
                    "tooltip": "Ramp length for early_scurve. Ignored otherwise."}),
                "match_levels": ("BOOLEAN", {
                    "default": True,
                    "tooltip": "Fit the continuation's gain and offset onto the source, "
                               "frame by frame across the overlap and held after it. "
                               "Frame correspondence is checked first, and reported if "
                               "it was out."}),
            },
            "optional": {
                "audio": ("AUDIO", {
                    "tooltip": "The continuation's audio, untrimmed. Cut to match the "
                               "picture and appended to the source's own track."}),
                "fps": ("FLOAT", {
                    "default": 24.0, "min": 1.0, "max": 240.0, "step": 0.001,
                    "tooltip": "Must match what you feed Glide Video."}),
                "match_tail": ("BOOLEAN", {
                    "default": True,
                    "tooltip": "Truncate the audio to exactly frames/fps. H3 rounds its "
                               "audio grid up, so every clip ships about 8ms more sound "
                               "than picture and that grows at every join."}),
                "locked_audio": ("AUDIO", {
                    "tooltip": "Wire H3 Studio's locked_audio. Wherever this clip "
                               "held real sound - the song, or audio placed on the "
                               "timeline - the original samples are spliced over "
                               "`audio`, so the joined track carries the real file "
                               "rather than the VAE's copy, and H3's own sound "
                               "everywhere else. Empty when nothing was held."}),
                # Appended LAST: widgets are restored by position, so anything
                # inserted above would shift every saved workflow's values.
                # Old workflows have no value here and take the default, clip:
                # on purpose, so an update fixes them too. film is still here
                # for anyone joining by hand without H3 Studio's Assemble.
                "output": (OUTPUT_MODES, {
                    "default": "clip",
                    "tooltip": "clip (default): only THIS clip, from its seam on, "
                               "with the same seam and colour match. Reads only the "
                               "end of the source, so every link costs the same. "
                               "H3 Studio's Render all assembles the film at the end "
                               "(or Assemble in its project menu).\n"
                               "film: the whole film so far, the source with this "
                               "clip joined on - the old behaviour. Decodes the WHOLE "
                               "source, so RAM grows with every link: at 1080p a "
                               "minute of film is ~35 GB."}),
            },
            "hidden": {"prompt": "PROMPT", "unique_id": "UNIQUE_ID"},
        }

    RETURN_TYPES = ("IMAGE", "AUDIO", "INT", "STRING")
    RETURN_NAMES = ("images", "audio", "frame_count", "chain")
    FUNCTION = "join"
    CATEGORY = "CGlide"
    DESCRIPTION = ("Join a continuation onto the clip it continued from, matching the "
                   "re-rendered overlap back onto the original's colour.")

    # ---------------- picture ----------------

    def _join_images(self, src, ext, ov, mode, blend, match, ease=False):
        if ov <= 0:
            return torch.cat([src, ext], dim=0)
        if ov > src.shape[0]:
            raise ValueError("Glide Join: overlap is %d frames but the source only "
                             "has %d." % (ov, src.shape[0]))
        if ov >= ext.shape[0]:
            raise ValueError("Glide Join: overlap is %d frames but the continuation "
                             "only has %d. Are these frames already trimmed?"
                             % (ov, ext.shape[0]))
        if src.shape[1:] != ext.shape[1:]:
            raise ValueError("Glide Join: source is %dx%d and the continuation is "
                             "%dx%d. Render both at the same canvas."
                             % (src.shape[2], src.shape[1], ext.shape[2], ext.shape[1]))

        if match and mode == "hard_cut":
            # the source's own frames survive, so one fit measured at the cut is
            # all the continuation needs
            g, o = _affine_fit(src[-1], ext[ov - 1])
            gains, offs = g.repeat(ext.shape[0], 1), o.repeat(ext.shape[0], 1)
            if ease:
                _ease_off(gains, offs, ov)
            ext = (ext * gains.view(-1, 1, 1, 3)
                   + offs.view(-1, 1, 1, 3)).clamp(0.0, 1.0)
            print("[Glide Join] level matched at the cut, gain %.3f %.3f %.3f, "
                  "offset %.4f %.4f %.4f"
                  % (float(g[0]), float(g[1]), float(g[2]),
                     float(o[0]), float(o[1]), float(o[2])))
        elif match:
            gains, offs, shift = _tracked_affine(src, ext, ov)
            if shift:
                print("[Glide Join] frame correspondence was off by %+d - corrected "
                      "here, but the anchor window is a frame out." % shift)
            if gains is not None:
                if ease:
                    _ease_off(gains, offs, ov)
                ext = (ext * gains.view(-1, 1, 1, 3)
                       + offs.view(-1, 1, 1, 3)).clamp(0.0, 1.0)
                n = min(ov, ext.shape[0])
                print("[Glide Join] level tracked over %d frames, gain %.3f..%.3f, "
                      "%s %.3f %.3f %.3f / %.4f %.4f %.4f"
                      % (n, float(gains[:n].min()), float(gains[:n].max()),
                         "clean start: eases off to" if ease else "held at",
                         float(gains[-1][0]), float(gains[-1][1]), float(gains[-1][2]),
                         float(offs[-1][0]), float(offs[-1][1]), float(offs[-1][2])))

        if ease:
            # the recoloured overlap is there to steer H3 and decodes blotchy:
            # show the source's own frames of it, handing over to the
            # continuation across the overlap. A soft hold lets H3 redraw the
            # held frames, so switching straight to them at the overlap's end
            # popped (framing, sharpness and colour in one frame).
            w = _scurve(ov).view(-1, 1, 1, 1).to(ext.dtype)
            ext = torch.cat([src[-ov:] * (1.0 - w) + ext[:ov] * w, ext[ov:]], dim=0)

        if mode == "hard_cut":
            return torch.cat([src, ext[ov:]], dim=0)

        head = src[:-ov]
        if mode == "early_cut":
            return torch.cat([head, ext], dim=0)

        n = min(max(1, blend), ov, ext.shape[0])
        w = _scurve(n).view(-1, 1, 1, 1).to(ext.dtype)
        mixed = src[-ov:-ov + n] * (1.0 - w) + ext[:n] * w
        return torch.cat([head, mixed, ext[n:]], dim=0)

    # ---------------- sound ----------------

    def _join_audio(self, src_audio, ext_audio, cut_frames, ext_skip_frames,
                    total_frames, fps, match_tail):
        if src_audio is None and ext_audio is None:
            return None

        rate = int((src_audio or ext_audio)["sample_rate"])

        def wave(a):
            if a is None:
                return None
            wf = a["waveform"]
            wf = wf[0] if wf.dim() == 3 else wf
            if int(a["sample_rate"]) != rate:
                # a song at 44.1 kHz joining a source written at 48 kHz, say
                print("[Glide Join] resampling %d Hz -> %d Hz" % (int(a["sample_rate"]), rate))
                wf = _resample(wf, int(a["sample_rate"]), rate)
            return wf

        head, tail = wave(src_audio), wave(ext_audio)
        parts = []

        if head is not None:
            cut = int(round(cut_frames / fps * rate))
            if cut > head.shape[-1]:
                head = torch.cat(
                    [head, torch.zeros(head.shape[0], cut - head.shape[-1],
                                       dtype=head.dtype)], dim=-1)
            parts.append(head[..., :cut])

        if tail is not None:
            # whatever picture came off the continuation's head comes off its
            # sound too, or the track runs a full overlap long and match_tail
            # then cuts that from the END - doubling sound at the join and
            # losing the same span from the finish
            skip = int(round(max(0, ext_skip_frames) / fps * rate))
            if skip < tail.shape[-1]:
                parts.append(tail[..., skip:] if skip else tail)

        if not parts:
            return None
        if len(parts) == 2 and parts[0].shape[0] != parts[1].shape[0]:
            ch = min(parts[0].shape[0], parts[1].shape[0])
            parts = [p[:ch] for p in parts]
        wf = torch.cat(parts, dim=-1)

        if match_tail:
            want = int(round(total_frames / fps * rate))
            have = int(wf.shape[-1])
            if have > want:
                print("[Glide Join] tail trimmed %d samples (%.2f ms)"
                      % (have - want, (have - want) / rate * 1000.0))
                wf = wf[..., :want]
            elif have < want:
                wf = torch.cat(
                    [wf, torch.zeros(wf.shape[0], want - have, dtype=wf.dtype)],
                    dim=-1)

        return {"waveform": wf[None], "sample_rate": rate}

    # ---------------- main ----------------

    @staticmethod
    def _splice_locked(audio, locked):
        """Put the held sound's original samples back over the decoded track.

        `locked` comes from H3 Studio: raw samples for the whole clip plus a
        per-sample weight (1 = original, 0 = H3's own sound, ramped across the
        handovers). Without a weight it is a full replacement - the original
        song-only behaviour. Lengths are matched to the decoded track, which
        is the one that runs to the clip's real end.
        """
        try:
            if locked is None or int(locked["waveform"].shape[-1]) == 0:
                return audio
        except Exception:
            return audio
        lw = locked["waveform"]
        lw = lw[0] if lw.dim() == 3 else lw
        lr = int(locked["sample_rate"])
        weight = locked.get("cglide_weight")

        if audio is None:
            if weight is not None and float(weight.min()) < 0.999:
                print("[Glide Join] locked_audio is partial but no decoded audio is "
                      "wired - the gaps will be silent")
            return {"waveform": lw[None], "sample_rate": lr}

        dw = audio["waveform"]
        dw = dw[0] if dw.dim() == 3 else dw
        dr = int(audio["sample_rate"])
        if lr != dr:
            lw = _resample(lw, lr, dr)
            if weight is not None:
                weight = torch.nn.functional.interpolate(
                    weight.float().view(1, 1, -1), size=lw.shape[-1],
                    mode="linear", align_corners=True).view(-1)
        n = int(dw.shape[-1])
        if lw.shape[-1] < n:
            pad = n - lw.shape[-1]
            lw = torch.nn.functional.pad(lw, (0, pad))
            if weight is not None:
                weight = torch.nn.functional.pad(weight, (0, pad))
        lw = lw[..., :n]
        ch = min(int(dw.shape[0]), int(lw.shape[0]))
        if weight is None:
            out = lw[:ch].to(dw.dtype)
            print("[Glide Join] using the held audio over the whole clip")
        else:
            w = weight[:n].to(dw.dtype).view(1, -1)
            out = dw[:ch] * (1.0 - w) + lw[:ch].to(dw.dtype) * w
            held = float((w > 0.5).float().mean())
            print("[Glide Join] spliced the original audio over %.0f%% of the clip, "
                  "H3's own sound on the rest" % (held * 100.0))
        return {"waveform": out[None].contiguous(), "sample_rate": dr}

    def join(self, source_video, images, overlap_frames, seam_mode,
             seam_blend_frames, match_levels, audio=None, fps=24.0, match_tail=True,
             locked_audio=None, output="clip", prompt=None, unique_id=None):
        audio = self._splice_locked(audio, locked_audio)

        # No source clip means this is not a continuation at all - the CONTINUE
        # FROM slot is empty, so H3 Studio sends "" and 0 - and the graph is
        # making an ordinary clip. Pass the frames straight through instead of
        # failing, so ONE workflow does both jobs and nothing has to be rewired
        # or bypassed between a normal generation and a chained one.
        if not (source_video or "").strip():
            print("[Glide Join] no source clip - passing %d frames through "
                  "unchanged (not a continuation)" % images.shape[0])
            return (images, audio, int(images.shape[0]), "")

        path = _open_source(source_video)
        chain = _read_chain(path)
        ov = max(0, int(overlap_frames))
        ease = _clean_start_on(prompt, unique_id)
        if output == "clip":
            return self._join_clip(path, chain, images, ov, seam_mode,
                                   int(seam_blend_frames), bool(match_levels),
                                   audio, float(fps), bool(match_tail), ease)
        src = _load_frames(path)

        out = self._join_images(src, images, ov, seam_mode,
                                int(seam_blend_frames), bool(match_levels), ease)

        if seam_mode == "hard_cut":
            cut_frames, ext_skip = src.shape[0], ov
        else:
            cut_frames, ext_skip = src.shape[0] - ov, 0
        out_audio = self._join_audio(_load_audio(path), audio, cut_frames, ext_skip,
                                     out.shape[0], float(fps), bool(match_tail))

        print("[Glide Join] %s: %d + %d frames, overlap %d -> %d frames (%.3fs)"
              % (seam_mode, src.shape[0], images.shape[0], ov,
                 out.shape[0], out.shape[0] / float(fps)))
        return (out, out_audio, int(out.shape[0]),
                _mark(chain, "film", 0, ov, seam_mode))

    # ---------------- output = clip ----------------

    @staticmethod
    def _trim_prev(ov, mode):
        """How many frames at the END of the source this clip replaces."""
        return 0 if (ov <= 0 or mode == "hard_cut") else ov

    def _clip_images(self, tail, ext, ov, mode, blend, match, ease=False):
        """This clip's own frames, exactly as they appear in the film.

        Runs the SAME _join_images as output = film, on the source's last
        frames instead of all of it - every colour fit, the correspondence
        check and the s-curve only ever read src[-ov:] (hard_cut: src[-1]),
        so the frames that come out are identical. Then drops whatever of the
        source came out in front of them. By construction, film mode's output
        equals source[:-trim] + this.
        """
        out = self._join_images(tail, ext, ov, mode, blend, match, ease)
        return out[tail.shape[0] - self._trim_prev(ov, mode):]

    def _clip_audio(self, ext_audio, ext_skip, frames, fps, match_tail):
        """This clip's sound from its seam on: the same cut as film mode makes
        on the continuation's side, and match_tail to the clip's own frames."""
        if ext_audio is None:
            return None
        rate = int(ext_audio["sample_rate"])
        wf = ext_audio["waveform"]
        wf = wf[0] if wf.dim() == 3 else wf
        skip = int(round(max(0, ext_skip) / fps * rate))
        wf = wf[..., skip:] if skip < wf.shape[-1] else wf[..., :0]
        if match_tail:
            want = int(round(frames / fps * rate))
            have = int(wf.shape[-1])
            if have > want:
                wf = wf[..., :want]
            elif have < want:
                wf = torch.cat([wf, torch.zeros(wf.shape[0], want - have,
                                                dtype=wf.dtype)], dim=-1)
        return {"waveform": wf[None].contiguous(), "sample_rate": rate}

    def _join_clip(self, path, chain, images, ov, mode, blend, match,
                   audio, fps, match_tail, ease=False):
        # ov frames for the fits; at least one so hard_cut / no-overlap still
        # has the source's last frame to measure the cut against
        tail = _load_tail(path, max(1, ov))
        if ov > tail.shape[0]:
            raise ValueError("Glide Join: overlap is %d frames but the source only "
                             "has %d." % (ov, tail.shape[0]))
        out = self._clip_images(tail, images, ov, mode, blend, match, ease)
        trim = self._trim_prev(ov, mode)
        ext_skip = ov if (mode == "hard_cut" and ov > 0) else 0
        out_audio = self._clip_audio(audio, ext_skip, out.shape[0], fps, match_tail)
        print("[Glide Join] %s, output = clip: %d frames (%.3fs), replaces the last "
              "%d of %s - read %d frames of it, not the whole file"
              % (mode, out.shape[0], out.shape[0] / fps, trim,
                 os.path.basename(path), tail.shape[0]))
        return (out, out_audio, int(out.shape[0]), _mark(chain, "clip", trim, ov, mode))

    @classmethod
    def IS_CHANGED(cls, source_video, **kwargs):
        try:
            p = _open_source(source_video)
            return "%s:%d" % (p, os.stat(p).st_mtime_ns)
        except Exception:
            return ""


NODE_CLASS_MAPPINGS = {"CSGlideJoinCS": CSGlideJoin}
NODE_DISPLAY_NAME_MAPPINGS = {"CSGlideJoinCS": "Glide Join"}
