//! Exporting a clip for upload: the video is stream-copied (trimmed), and every audio track (game,
//! mic, voice chat and any others an imported clip has) is mixed into one AAC track at the user's
//! chosen volumes.

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use crate::errors::{AppError, Result};
use crate::ffmpeg::{probe, Tools};
use crate::import::Encoder;
pub use crate::import::Preset;

/// What the user chose in the editor.
#[derive(Debug, Clone, PartialEq)]
pub struct Edit {
    pub trim_start_ms: Option<u64>,
    pub trim_end_ms: Option<u64>,
    pub game_volume: f32,
    pub mic_volume: f32,
    pub voice_volume: f32,
    /// The whole mix, applied after the tracks are mixed.
    pub master_volume: f32,
    /// The other audio tracks, by track index; a track not listed plays at 1.
    pub extra_volumes: BTreeMap<u32, f32>,
    /// Blur the picture (re-encoded at most 720p): a clip where only the sound matters.
    pub blur_video: bool,
    /// Parts removed inside the trim (sorted): the kept parts are joined, re-encoded exactly.
    pub removed: Vec<crate::library::CutRange>,
    /// Zooms (sorted, never overlapping), in the file's time: the picture eases in and out.
    pub zooms: Vec<crate::library::ZoomRange>,
    /// Blurred parts (sorted, never overlapping), in the file's time: the whole picture is blurred
    /// there, as strongly as "Blur video" blurs it.
    pub blurs: Vec<crate::library::BlurRange>,
    /// Subtitles (sorted, never overlapping), in the file's time: drawn onto the picture.
    pub subtitles: Vec<crate::library::SubtitleRange>,
    /// Parts of audio tracks muted or turned down (sorted by track, then time), in the file's time.
    pub audio: Vec<crate::library::AudioRange>,
    /// The input display: keys pressed in the clip, drawn onto the picture when on.
    pub input_display: Option<crate::library::InputDisplay>,
    /// The clip's presses (file time), for the input display. Not stored with the edit: loaded
    /// from the clip's inputs file just before exporting (`with_inputs`).
    pub inputs: Vec<crate::inputs::Press>,
    /// Meme effects placed in the editor (sorted, file time), by effect id.
    pub effects: Vec<crate::library::EffectAt>,
    /// The volume of every effect's sound (and of replacement videos).
    pub effects_volume: f32,
    /// `effects` with their files found in the downloaded pack. Not stored with the edit: filled
    /// just before exporting (`with_effects`); effects the pack lacks are left out.
    pub resolved_effects: Vec<crate::effects::ResolvedEffect>,
}

impl Edit {
    /// This edit with its effects found in the pack downloaded to `data_dir`.
    pub fn with_effects(mut self, data_dir: &Path) -> Edit {
        self.resolved_effects = if self.effects.is_empty() {
            Vec::new()
        } else {
            crate::effects::Pack::load(data_dir).map(|p| p.resolve(&self.effects)).unwrap_or_default()
        };
        self
    }

    /// This edit with the presses saved at `inputs_path`, when the input display is on.
    pub fn with_inputs(mut self, inputs_path: &Path) -> Edit {
        if self.input_display.is_some_and(|d| d.on) {
            self.inputs = crate::inputs::file::read(inputs_path).unwrap_or_default();
        }
        self
    }
}

/// How strong "Blur video" is: a Gaussian sigma at 720p. Shapes and colours stay, details don't.
pub const BLUR_SIGMA: u32 = 8;
/// The tallest a blurred clip is encoded: more detail would only be blurred away.
const BLUR_MAX_HEIGHT: u32 = 720;

/// Which audio tracks besides the game (always track 0) a clip has, by track index.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Tracks {
    pub mic: Option<u32>,
    pub voice: Option<u32>,
    /// Any other tracks (an imported clip's), in order.
    pub extra: Vec<u32>,
}

impl Tracks {
    /// The mic and voice chat tracks the library knows of; `present_in` adds the others.
    pub fn of(clip: &crate::library::Clip) -> Tracks {
        Tracks { mic: clip.mic_track(), voice: clip.voice_track(), extra: Vec::new() }
    }

    /// Matches the file's `audio_tracks` (how many it has): drops tracks it doesn't have and adds
    /// every track that is neither the game, the mic nor voice chat as an extra track.
    pub fn present_in(self, audio_tracks: u32) -> Tracks {
        let keep = |t: Option<u32>| t.filter(|i| *i < audio_tracks);
        let (mic, voice) = (keep(self.mic), keep(self.voice));
        let extra = (1..audio_tracks).filter(|i| Some(*i) != mic && Some(*i) != voice).collect();
        Tracks { mic, voice, extra }
    }
}

fn volume(v: f32) -> f32 {
    if v.is_nan() {
        1.0
    } else {
        v.clamp(0.0, 2.0)
    }
}

fn seconds(ms: u64) -> String {
    format!("{}.{:03}", ms / 1000, ms % 1000)
}

/// How long the sound takes to fade into (and out of) a muted or turned-down part: short enough
/// to be exact, long enough not to click. Shorter for a very short part.
const AUDIO_RAMP_MS: u64 = 30;

/// The loudest a part can be turned up to (twice its track's volume).
const MAX_PART_LEVEL: f32 = crate::library::MAX_AUDIO_LEVEL;

/// The `volume` filter (no labels) for audio track `track` at `vol`, with the parts of `audio`
/// on that track muted or turned down. `offset_ms` is the file time of the input's `t = 0`.
fn track_volume(track: u32, vol: f32, audio: &[crate::library::AudioRange], offset_ms: u64) -> String {
    let parts: Vec<_> = audio.iter().filter(|r| r.track == track && r.level != 1.0).collect();
    if parts.is_empty() {
        return format!("volume={vol}");
    }
    let t = if offset_ms == 0 { "t".to_string() } else { format!("(t+{})", seconds(offset_ms)) };
    // Per part, how far into it the sound is (0..1, ramped at both ends) times how much it drops
    // (or, for a part turned up, rises). Parts on one track never overlap, so the changes add up.
    let changes: String = parts
        .iter()
        .map(|r| {
            let ramp = seconds((r.end_ms.saturating_sub(r.start_ms) / 2).clamp(1, AUDIO_RAMP_MS));
            let (s, e) = (seconds(r.start_ms), seconds(r.end_ms));
            let drop = 1.0 - r.level.clamp(0.0, MAX_PART_LEVEL);
            let sign = if drop >= 0.0 { '-' } else { '+' };
            format!("{sign}{:.4}*clip(({t}-{s})/{ramp},0,1)*clip(({e}-{t})/{ramp},0,1)", drop.abs())
        })
        .collect();
    format!("volume=volume='{vol}*max(0,1{changes})':eval=frame")
}

/// How long a zoom takes to ease in (and out): at most 400 ms, at most half of the zoom.
fn zoom_ramp_ms(z: &crate::library::ZoomRange) -> u64 {
    (z.end_ms.saturating_sub(z.start_ms) / 2).clamp(1, 400)
}

/// The video filter chain (no labels) that plays `zooms` on a `size` picture, or `None` without
/// zooms. Each frame is scaled up by the zoom at its time and cropped back to `size`, so the
/// output keeps the source's size. `offset_ms` is the file time of the input's `t = 0` (the trim
/// start when `-ss` is before `-i`). Uses the same easing as the editor's preview.
fn zoom_filter(zooms: &[crate::library::ZoomRange], size: (u32, u32), offset_ms: u64) -> Option<String> {
    if zooms.is_empty() {
        return None;
    }
    let (w, h) = size;
    let t = if offset_ms == 0 { "t".to_string() } else { format!("(t+{})", seconds(offset_ms)) };
    // Per zoom: the eased amount E (0..1, smoothstep of the ramps) and its extra zoom (zoom − 1).
    // Zooms never overlap, so at most one E is above 0 at a time and the terms just add up.
    let mut extra = Vec::new();
    let mut shift_x = Vec::new();
    let mut shift_y = Vec::new();
    for z in zooms {
        let (s, e, r) = (seconds(z.start_ms), seconds(z.end_ms), seconds(zoom_ramp_ms(z)));
        let u = format!("clip(({t}-{s})/{r},0,1)*clip(({e}-{t})/{r},0,1)");
        let ease = format!("({u})*({u})*(3-2*({u}))");
        let k = (z.zoom - 1.0).max(0.0);
        extra.push(format!("{k:.4}*{ease}"));
        shift_x.push(format!("{:.4}*{ease}", w as f32 * k * z.x.clamp(0.0, 1.0)));
        shift_y.push(format!("{:.4}*{ease}", h as f32 * k * z.y.clamp(0.0, 1.0)));
    }
    let zoom = format!("(1+{})", extra.join("+"));
    // Rounded half-up to even: never below the source size, so the crop always fits.
    let scaled_w = format!("trunc({w}*{zoom}/2+0.5)*2");
    let scaled_h = format!("trunc({h}*{zoom}/2+0.5)*2");
    // crop reads `iw`/`ih` from the first frame only, so the slack is worked out from `t` too.
    let x = format!("max(0,min({},{scaled_w}-{w}))", shift_x.join("+"));
    let y = format!("max(0,min({},{scaled_h}-{h}))", shift_y.join("+"));
    Some(format!("scale=w='{scaled_w}':h='{scaled_h}':eval=frame:flags=bicubic,crop={w}:{h}:x='{x}':y='{y}'"))
}

/// The `gblur` filter (no labels) that blurs the picture of a `height` px tall video during
/// `blurs`, or `None` without any. As strong as "Blur video", which blurs at most 720p: the sigma
/// grows with the height, since the picture isn't scaled down (a video can't change size midway).
/// `offset_ms` is the file time of the input's `t = 0`.
fn blur_filter(blurs: &[crate::library::BlurRange], height: u32, offset_ms: u64) -> Option<String> {
    if blurs.is_empty() {
        return None;
    }
    let t = if offset_ms == 0 { "t".to_string() } else { format!("(t+{})", seconds(offset_ms)) };
    // The parts never overlap, so at most one term is 1 at a time.
    let on: Vec<String> =
        blurs.iter().map(|b| format!("gte({t},{})*lt({t},{})", seconds(b.start_ms), seconds(b.end_ms))).collect();
    let sigma = BLUR_SIGMA as f32 * height.max(BLUR_MAX_HEIGHT) as f32 / BLUR_MAX_HEIGHT as f32;
    Some(format!("gblur=sigma={sigma:.1}:enable='{}'", on.join("+")))
}

/// The blurred parts that show in an export: those overlapping the trim. None while "Blur video"
/// blurs the whole clip anyway.
fn visible_blurs(edit: &Edit) -> Vec<crate::library::BlurRange> {
    if edit.blur_video {
        return Vec::new();
    }
    let start = edit.trim_start_ms.unwrap_or(0);
    let end = edit.trim_end_ms.unwrap_or(u64::MAX);
    edit.blurs.iter().filter(|b| b.end_ms > start && b.start_ms < end).copied().collect()
}

/// The zooms that show in an export: those overlapping the trim.
fn visible_zooms(edit: &Edit) -> Vec<crate::library::ZoomRange> {
    let start = edit.trim_start_ms.unwrap_or(0);
    let end = edit.trim_end_ms.unwrap_or(u64::MAX);
    edit.zooms.iter().filter(|z| z.end_ms > start && z.start_ms < end).copied().collect()
}

/// An effect as it shows in an export: where it lands in the joined (kept) time.
#[derive(Debug, Clone, PartialEq)]
struct Placed {
    effect: crate::effects::ResolvedEffect,
    /// Where it lands in the kept parts joined (before any inserted time).
    joined_ms: u64,
}

/// The effects that show in an export: those at a kept moment (or right at the end of a kept
/// part), in order. Ones in a removed part or outside the trim are left out.
fn visible_effects(edit: &Edit) -> Vec<Placed> {
    if edit.resolved_effects.is_empty() {
        return Vec::new();
    }
    let kept = kept_ranges(edit, u64::MAX);
    edit.resolved_effects
        .iter()
        .filter(|e| kept.iter().any(|(s, end)| e.at_ms >= *s && e.at_ms <= *end && !(e.at_ms == *end && *end == u64::MAX)))
        .map(|e| Placed { effect: e.clone(), joined_ms: joined_time_or_end(e.at_ms, &kept) })
        .collect()
}

/// Like `joined_time`, but a time right at a kept part's end stays there (not one frame back).
fn joined_time_or_end(ms: u64, kept: &[(u64, u64)]) -> u64 {
    let mut before = 0;
    for &(s, e) in kept {
        if ms <= e {
            return before + ms.saturating_sub(s);
        }
        before += e - s;
    }
    before
}

/// The time freezes and replacements insert, as (where in the joined time, how long), in order.
fn inserts(placed: &[Placed]) -> Vec<(u64, u64)> {
    placed
        .iter()
        .filter(|p| p.effect.mode != crate::effects::EffectMode::Play)
        .map(|p| (p.joined_ms, p.effect.duration_ms))
        .collect()
}

/// Where a joined time `t` lands once `inserts` are in: inserts at or before it push it later.
/// An `end` (of a subtitle, a press) isn't pushed by an insert right at it.
fn output_time(t: u64, inserts: &[(u64, u64)], end: bool) -> u64 {
    t + inserts.iter().filter(|(at, _)| if end { *at < t } else { *at <= t }).map(|(_, d)| d).sum::<u64>()
}

/// How much longer effects make an export.
pub fn inserted_ms(edit: &Edit) -> u64 {
    inserts(&visible_effects(edit)).iter().map(|(_, d)| d).sum()
}

/// Whether an export has to encode the picture (instead of copying it).
pub(crate) fn reencodes(edit: &Edit) -> bool {
    !visible_effects(edit).is_empty()
        || edit.blur_video
        || !edit.removed.is_empty()
        || !visible_zooms(edit).is_empty()
        || !visible_blurs(edit).is_empty()
        || !subtitle_events(edit).is_empty()
        || draws_inputs(edit)
}

fn draws_inputs(edit: &Edit) -> bool {
    edit.input_display.is_some_and(|d| d.on) && !crate::inputs::layout::layout(&edit.inputs).keys.is_empty()
}

/// The input display's ASS lines for an export of `edit` on a `size` picture of a file
/// `duration_ms` long (the always-shown boxes need a real end: libass drops lines that end
/// absurdly late).
fn input_lines(edit: &Edit, size: (u32, u32), duration_ms: u64) -> Vec<String> {
    match edit.input_display {
        Some(d) if draws_inputs(edit) => {
            let layout = crate::inputs::layout::layout(&edit.inputs);
            let kept = kept_ranges(edit, duration_ms);
            let lines = crate::inputs::ass::ass_lines(&layout, &edit.inputs, &d, &kept, size);
            let ins = inserts(&visible_effects(edit));
            if ins.is_empty() {
                return lines;
            }
            let total: u64 = kept.iter().map(|(s, e)| e - s).sum();
            lines.into_iter().map(|l| shift_ass_line(&l, &ins, total)).collect()
        }
        _ => Vec::new(),
    }
}

/// An ASS `Dialogue:` line with its start and end moved past `inserts` (see `output_time`); an
/// end at `total` (the always-shown boxes) moves to the export's end.
fn shift_ass_line(line: &str, inserts: &[(u64, u64)], total: u64) -> String {
    let parse = |t: &str| -> Option<u64> {
        let mut parts = t.split(':');
        let (h, m, sc) = (parts.next()?.parse::<u64>().ok()?, parts.next()?.parse::<u64>().ok()?, parts.next()?);
        let (sec, cs) = sc.split_once('.')?;
        Some(((h * 60 + m) * 60 + sec.parse::<u64>().ok()?) * 1000 + cs.parse::<u64>().ok()? * 10)
    };
    let fmt = |ms: u64| format!("{}:{:02}:{:02}.{:02}", ms / 3_600_000, ms / 60_000 % 60, ms / 1000 % 60, ms % 1000 / 10);
    let fields: Vec<&str> = line.splitn(4, ',').collect();
    match (fields.as_slice(), fields.get(1).and_then(|t| parse(t)), fields.get(2).and_then(|t| parse(t))) {
        ([head, _, _, rest], Some(start), Some(end)) => {
            let total_out = output_time(total, inserts, false);
            let end = if end + 10 >= total { total_out } else { output_time(end, inserts, true) };
            format!("{head},{},{},{rest}", fmt(output_time(start, inserts, false)), fmt(end))
        }
        _ => line.to_string(),
    }
}

/// The subtitles as they show in the export, in the export's time.
fn subtitle_events(edit: &Edit) -> Vec<(u64, u64, String)> {
    if edit.subtitles.is_empty() {
        return Vec::new();
    }
    // `-ss` makes the trim start `t = 0`, which is also where the first kept part starts.
    let events = crate::subtitles::events(&edit.subtitles, &kept_ranges(edit, u64::MAX));
    let ins = inserts(&visible_effects(edit));
    if ins.is_empty() {
        return events;
    }
    events.into_iter().map(|(s, e, text)| (output_time(s, &ins, false), output_time(e, &ins, true), text)).collect()
}

/// The parts of the file an export keeps, in order: the trim minus the removed parts. A trim
/// that runs to the end ends at `duration_ms`.
pub fn kept_ranges(edit: &Edit, duration_ms: u64) -> Vec<(u64, u64)> {
    let mut at = edit.trim_start_ms.unwrap_or(0);
    let end = edit.trim_end_ms.unwrap_or(duration_ms);
    let mut kept = Vec::new();
    for r in &edit.removed {
        if r.start_ms > at {
            kept.push((at, r.start_ms.min(end)));
        }
        at = at.max(r.end_ms);
    }
    if end > at {
        kept.push((at, end));
    }
    kept.retain(|(s, e)| e > s);
    kept
}

/// Where `ms` (a time in the file) lands in the export of `kept`: a time in a removed part moves
/// to the next kept frame, one past the end to the last kept frame.
pub fn joined_time(ms: u64, kept: &[(u64, u64)]) -> u64 {
    let mut before = 0;
    for &(s, e) in kept {
        if ms < e {
            return before + ms.saturating_sub(s);
        }
        before += e - s;
    }
    before.saturating_sub(1)
}

/// The ffmpeg arguments (without the program name) for exporting `input` to `output`.
/// A trim start before `-i` snaps to the keyframe at or before it; `-to` is then relative to it.
/// The video is copied as it is, or (zoomed, blurred) encoded with `encoder`. `size` is the
/// picture's size, which zooms need. `subtitles` (the `subtitles` filter, in the export's time)
/// draws last, so the text is never zoomed or blurred.
pub fn export_args(
    input: &Path,
    output: &Path,
    edit: &Edit,
    tracks: &Tracks,
    size: (u32, u32),
    subtitles: Option<&str>,
    encoder: &[&str],
    preset: Option<Preset>,
) -> Result<Vec<String>> {
    let start = edit.trim_start_ms;
    if let Some(end) = edit.trim_end_ms {
        if end <= start.unwrap_or(0) {
            return Err(AppError::InvalidInput("the trim end must be after the trim start".into()));
        }
    }
    let mut inputs = vec![(0, volume(edit.game_volume))];
    inputs.extend(tracks.mic.map(|t| (t, volume(edit.mic_volume))));
    inputs.extend(tracks.voice.map(|t| (t, volume(edit.voice_volume))));
    inputs.extend(tracks.extra.iter().map(|t| (*t, volume(edit.extra_volumes.get(t).copied().unwrap_or(1.0)))));
    // The master volume only appears when it changes something, so default exports stay as before.
    let master = volume(edit.master_volume);
    let master = if master == 1.0 { String::new() } else { format!(",volume={master}") };
    // `-ss` before `-i` makes the trim start `t = 0`; with removed parts (or effects) the file is
    // read whole.
    let offset = if edit.removed.is_empty() && visible_effects(edit).is_empty() { start.unwrap_or(0) } else { 0 };
    let vol = |track: u32, v: f32| track_volume(track, v, &edit.audio, offset);
    let graph = if inputs.len() == 1 {
        format!("[0:a:0]{}{master}[aout]", vol(0, inputs[0].1))
    } else {
        let filters: Vec<String> =
            inputs.iter().enumerate().map(|(i, (track, v))| format!("[0:a:{track}]{}[a{i}]", vol(*track, *v))).collect();
        let labels: String = (0..inputs.len()).map(|i| format!("[a{i}]")).collect();
        format!("{};{labels}amix=inputs={}:normalize=0{master}[aout]", filters.join(";"), inputs.len())
    };

    let zooms = visible_zooms(edit);
    let blurs = visible_blurs(edit);
    // The timed picture filters: the zooms, then the blurred parts (blurred the same zoomed or not).
    let timed = |offset_ms: u64| -> Option<String> {
        let chain: Vec<String> =
            zoom_filter(&zooms, size, offset_ms).into_iter().chain(blur_filter(&blurs, size.1, offset_ms)).collect();
        (!chain.is_empty()).then(|| chain.join(","))
    };
    // Effects insert segments and draw on the joined picture, so they take the segment path.
    if !edit.removed.is_empty() || !visible_effects(edit).is_empty() {
        let effects = EffectsArgs { placed: visible_effects(edit), size, volume: volume(edit.effects_volume) };
        return Ok(cut_args(input, output, edit, &graph, timed(0).as_deref(), subtitles, encoder, preset, &effects));
    }
    // `-ss` before `-i` makes the trim start `t = 0`, so the zooms and blurs are shifted by it.
    let zoom = timed(start.unwrap_or(0));
    let reencode = reencodes(edit) || preset.is_some();
    let mut args: Vec<String> = ["-hide_banner", "-nostdin", "-y"].map(String::from).into();
    if let Some(start) = start {
        args.extend(["-ss".into(), seconds(start)]);
    }
    args.extend(["-i".into(), input.to_string_lossy().into_owned()]);
    if let Some(end) = edit.trim_end_ms {
        args.extend(["-to".into(), seconds(end - start.unwrap_or(0))]);
    }
    // The picture's filters in order: zoom and blurred parts, then blur (so the blur looks the same
    // zoomed or not), then the subtitles.
    let blur = edit.blur_video.then(|| format!("scale=-2:'min({BLUR_MAX_HEIGHT},ih)',gblur=sigma={BLUR_SIGMA}"));
    let video: Vec<String> =
        zoom.into_iter().chain(blur).chain(subtitles.map(String::from)).chain(preset.map(shrink_filter)).collect();
    let graph = if video.is_empty() { graph } else { format!("[0:v:0]{}[vout];{graph}", video.join(",")) };
    args.extend(["-filter_complex".into(), graph]);
    if reencode {
        args.extend(["-map", "[vout]"].map(String::from));
        args.extend(encoder.iter().map(|s| s.to_string()));
        // Like imported copies: a keyframe each second keeps trimming and seeking exact.
        args.extend(["-pix_fmt", "yuv420p", "-force_key_frames", "expr:gte(t,n_forced*1)"].map(String::from));
        args.extend(fps_cap(preset));
    } else {
        args.extend(["-map", "0:v:0", "-c:v", "copy"].map(String::from));
    }
    args.extend(
        ["-map", "[aout]", "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", "-f", "mp4", "-progress", "pipe:1", "-nostats"]
            .map(String::from),
    );
    args.push(output.to_string_lossy().into_owned());
    Ok(args)
}

/// What `cut_args` needs for effects.
struct EffectsArgs {
    placed: Vec<Placed>,
    /// The picture's size: overlays and replacement videos are scaled to it.
    size: (u32, u32),
    volume: f32,
}

/// The `colorchannelmixer` sepia matrix: the same one CSS `sepia(1)` uses in the preview.
const SEPIA: &str = "colorchannelmixer=.393:.769:.189:0:.349:.686:.168:0:.272:.534:.131";
/// The audio format every segment is brought to before they're joined.
const SEGMENT_AUDIO: &str = "aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo";

/// One piece of the export, in order.
enum Piece {
    /// A part of the file, `start..end` (end `u64::MAX`: to the file's end).
    Kept(u64, u64),
    /// A freeze or replacement: `placed[i]`.
    Insert(usize),
}

/// The arguments for an export with removed parts or effects: every kept part is cut out exactly
/// (`trim`, `atrim` on the mix), freezes and replacements are put in between, the pieces are
/// joined with `concat` and the video is encoded with `encoder`. `mix` is the audio graph ending
/// in `[aout]`. `zoom` (the zooms and blurred parts, in the file's time) runs before the parts are
/// cut out, so a zoom across a removed part plays right on both sides. Effects that keep the clip
/// playing are drawn (and mixed) onto the joined result, before the blur, subtitles and shrink.
#[allow(clippy::too_many_arguments)]
fn cut_args(
    input: &Path,
    output: &Path,
    edit: &Edit,
    mix: &str,
    zoom: Option<&str>,
    subtitles: Option<&str>,
    encoder: &[&str],
    preset: Option<Preset>,
    effects: &EffectsArgs,
) -> Vec<String> {
    use crate::effects::EffectMode;
    // No end for a trim running to the file's end: `trim` then stops where the file does.
    let kept = kept_ranges(edit, u64::MAX);
    let placed = &effects.placed;
    let (w, h) = effects.size;
    let has_effects = !placed.is_empty();

    // The pieces: the kept parts, split where a freeze or replacement goes in.
    let mut pieces = Vec::new();
    let mut used = vec![false; placed.len()];
    for &(s, e) in &kept {
        let mut at = s;
        for (i, p) in placed.iter().enumerate() {
            let t = p.effect.at_ms;
            if used[i] || p.effect.mode == EffectMode::Play || t < s || t > e {
                continue;
            }
            used[i] = true;
            if t > at {
                pieces.push(Piece::Kept(at, t));
            }
            pieces.push(Piece::Insert(i));
            at = t;
        }
        if e > at {
            pieces.push(Piece::Kept(at, e));
        }
    }
    let n_kept = pieces.iter().filter(|p| matches!(p, Piece::Kept(..))).count();
    let n_freeze = pieces.iter().filter(|p| matches!(p, Piece::Insert(i) if placed[*i].effect.mode == EffectMode::Freeze)).count();

    // Inputs: 0 is the clip; each effect file is its own input. VP9 overlays are decoded with
    // libvpx, since ffmpeg's own VP9 decoder drops the transparency.
    let mut args: Vec<String> = ["-hide_banner", "-nostdin", "-y", "-i"].map(String::from).into();
    args.push(input.to_string_lossy().into_owned());
    let mut next_input = 1;
    let mut add_input = |args: &mut Vec<String>, path: &Path, vp9: bool| -> usize {
        if vp9 {
            args.extend(["-c:v".into(), "libvpx-vp9".into()]);
        }
        args.extend(["-i".into(), path.to_string_lossy().into_owned()]);
        next_input += 1;
        next_input - 1
    };
    let is_webm = |p: &Path| p.extension().is_some_and(|e| e.eq_ignore_ascii_case("webm"));
    // Per effect: (overlay input, video input, sound input).
    let mut inputs: Vec<(Option<usize>, Option<usize>, Option<usize>)> = Vec::new();
    for p in placed {
        let e = &p.effect;
        let overlay = e.overlay.as_deref().map(|f| add_input(&mut args, f, is_webm(f)));
        let video = e.video.as_deref().filter(|_| e.mode == EffectMode::Replace).map(|f| add_input(&mut args, f, false));
        let sound = e.sound.as_deref().map(|f| add_input(&mut args, f, false));
        inputs.push((overlay, video, sound));
    }

    let mut graph = vec![mix.replace("[aout]", "[amix]")];
    graph.push(format!("[amix]asplit={n_kept}{}", (0..n_kept).map(|i| format!("[am{i}]")).collect::<String>()));
    // Each trim needs its own input: the picture is split once per kept part and per freeze.
    let n_video = n_kept + n_freeze;
    let split = |from: &str| format!("{from}split={n_video}{}", (0..n_video).map(|i| format!("[vz{i}]")).collect::<String>());
    // Without zooms each trim reads the input stream itself.
    let direct = zoom.is_none();
    if let Some(zoom) = zoom {
        graph.push(split(&format!("[0:v:0]{zoom},")));
    }
    let source = |i: usize| if direct { "[0:v:0]".to_string() } else { format!("[vz{i}]") };
    let range = |(s, e): (u64, u64)| {
        if e == u64::MAX { format!("start={}", seconds(s)) } else { format!("start={}:end={}", seconds(s), seconds(e)) }
    };
    let ev = effects.volume;
    let (sar, afmt) = if has_effects { (",setsar=1", format!(",{SEGMENT_AUDIO}")) } else { ("", String::new()) };
    let mut pairs = String::new();
    let (mut vi, mut ai) = (0, 0);
    for (n, piece) in pieces.iter().enumerate() {
        match *piece {
            Piece::Kept(s, e) => {
                graph.push(format!("{}trim={},setpts=PTS-STARTPTS{sar}[v{n}]", source(vi), range((s, e))));
                graph.push(format!("[am{ai}]atrim={},asetpts=PTS-STARTPTS{afmt}[a{n}]", range((s, e))));
                vi += 1;
                ai += 1;
            }
            Piece::Insert(i) => {
                let e = &placed[i].effect;
                let d = seconds(e.duration_ms);
                let (overlay, video, sound) = inputs[i];
                let base = if e.mode == EffectMode::Freeze {
                    // The last frame before the moment (the first one at the very start), held.
                    let at = e.at_ms;
                    let pick = if at >= 20 {
                        format!("trim=start={}:end={},setpts=PTS-STARTPTS,reverse", seconds(at.saturating_sub(200)), seconds(at))
                    } else {
                        "trim=start=0:end=0.200,setpts=PTS-STARTPTS".to_string()
                    };
                    let tint = match e.tint {
                        Some(crate::effects::Tint::Sepia) => format!(",{SEPIA}"),
                        None => String::new(),
                    };
                    let f = format!(
                        "{}{pick},trim=end_frame=1,setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration={d},trim=duration={d}{tint},format=yuv420p",
                        source(vi)
                    );
                    vi += 1;
                    f
                } else {
                    let v = video.expect("a replace effect has a video");
                    format!(
                        "[{v}:v]scale={w}:{h}:force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2,setsar=1,\
                         format=yuv420p,setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration={d},trim=duration={d}"
                    )
                };
                match overlay {
                    Some(o) => {
                        graph.push(format!("{base}[vb{n}]"));
                        graph.push(format!("[{o}:v]scale={w}:{h},setpts=PTS-STARTPTS[vo{n}]"));
                        graph.push(format!("[vb{n}][vo{n}]overlay=eof_action=pass,format=yuv420p,setsar=1[v{n}]"));
                    }
                    None => graph.push(format!("{base},setsar=1[v{n}]")),
                }
                // The clip's own sound pauses: the effect's sound plays, or the video's, or silence.
                let audio = match (sound, video) {
                    (Some(a), _) => format!("[{a}:a]volume={ev},"),
                    (None, Some(v)) if e.video_has_audio => format!("[{v}:a]volume={ev},"),
                    _ => "anullsrc=r=48000:cl=stereo,".to_string(),
                };
                graph.push(format!("{audio}{SEGMENT_AUDIO},apad,atrim=duration={d},asetpts=PTS-STARTPTS[a{n}]"));
            }
        }
        pairs.push_str(&format!("[v{n}][a{n}]"));
    }
    let n = pieces.len();
    let acat = if has_effects { "[acat]" } else { "[aout]" };
    graph.push(format!("{pairs}concat=n={n}:v=1:a=1[vcat]{acat}"));

    // Effects that keep the clip playing: drawn and mixed in at their time in the export.
    let ins = inserts(placed);
    let mut video_at = "[vcat]".to_string();
    let mut sounds = Vec::new();
    for (i, p) in placed.iter().enumerate() {
        if p.effect.mode != EffectMode::Play {
            continue;
        }
        let start = output_time(p.joined_ms, &ins, false);
        let (overlay, _, sound) = inputs[i];
        if let Some(o) = overlay {
            graph.push(format!("[{o}:v]scale={w}:{h},setpts=PTS-STARTPTS+{}/TB[po{i}]", seconds(start)));
            graph.push(format!("{video_at}[po{i}]overlay=eof_action=pass[pv{i}]"));
            video_at = format!("[pv{i}]");
        }
        if let Some(a) = sound {
            graph.push(format!("[{a}:a]volume={ev},{SEGMENT_AUDIO},adelay=delays={start}:all=1[ps{i}]"));
            sounds.push(format!("[ps{i}]"));
        }
    }
    if sounds.is_empty() {
        if has_effects {
            graph.push("[acat]anull[aout]".to_string());
        }
    } else {
        graph.push(format!("[acat]{}amix=inputs={}:normalize=0:duration=first[aout]", sounds.join(""), sounds.len() + 1));
    }

    let blur = edit.blur_video.then(|| format!("scale=-2:'min({BLUR_MAX_HEIGHT},ih)',gblur=sigma={BLUR_SIGMA}"));
    let video: Vec<String> = blur.into_iter().chain(subtitles.map(String::from)).chain(preset.map(shrink_filter)).collect();
    graph.push(if video.is_empty() { format!("{video_at}null[vout]") } else { format!("{video_at}{}[vout]", video.join(",")) });
    args.extend(["-filter_complex".into(), graph.join(";"), "-map".into(), "[vout]".into()]);
    args.extend(encoder.iter().map(|s| s.to_string()));
    // Like imported copies: a keyframe each second keeps trimming and seeking exact.
    args.extend(["-pix_fmt", "yuv420p", "-force_key_frames", "expr:gte(t,n_forced*1)"].map(String::from));
    args.extend(fps_cap(preset));
    args.extend(
        ["-map", "[aout]", "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", "-f", "mp4", "-progress", "pipe:1", "-nostats"]
            .map(String::from),
    );
    args.push(output.to_string_lossy().into_owned());
    args
}

/// Scales the picture down to `preset`'s height (never up), keeping it even-sized for H.264.
fn shrink_filter(preset: Preset) -> String {
    format!("scale=-2:'min({},ih)'", preset.max_height())
}

/// `-fpsmax` for `preset`: drops frames above its frame rate, never adds any.
fn fps_cap(preset: Option<Preset>) -> Vec<String> {
    preset.and_then(Preset::max_fps).map(|fps| vec!["-fpsmax".to_string(), fps.to_string()]).unwrap_or_default()
}

/// `-maxrate` (with a two-second buffer) holding a quality-based encode to `kbps`.
fn bitrate_cap(kbps: u64) -> Vec<String> {
    vec!["-maxrate".into(), format!("{kbps}k"), "-bufsize".into(), format!("{}k", kbps * 2)]
}

/// How hard a re-encode tries to keep the picture (a copy without re-encoding loses nothing).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Quality {
    Standard,
    /// An admin's high-quality upload, or an "Original" exported copy: fewer artifacts, bigger file.
    High,
    /// An exported copy made smaller: always re-encoded to the preset (the sound as usual).
    Smaller(Preset),
}

/// Exports to `<cache_dir>/exports/<clip_id>.mp4` and returns that path. `progress` gets 0..=1.
pub fn export(
    tools: &Tools,
    input: &Path,
    cache_dir: &Path,
    clip_id: &str,
    edit: &Edit,
    tracks: Tracks,
    quality: Quality,
    max_bytes: Option<u64>,
    progress: impl FnMut(f32),
) -> Result<PathBuf> {
    let detect = || crate::import::detect_encoder(tools);
    export_with(tools, detect, input, cache_dir, clip_id, edit, tracks, quality, max_bytes, progress)
}

/// `export` with the encoder `detect` gives, asked only when the video is encoded.
#[allow(clippy::too_many_arguments)]
pub(crate) fn export_with(
    tools: &Tools,
    detect: impl FnOnce() -> Option<Encoder>,
    input: &Path,
    cache_dir: &Path,
    clip_id: &str,
    edit: &Edit,
    tracks: Tracks,
    quality: Quality,
    max_bytes: Option<u64>,
    mut progress: impl FnMut(f32),
) -> Result<PathBuf> {
    let info = probe(tools, input)?;
    // Never fail on a missing mic or voice track; never mix a track that isn't there.
    let tracks = tracks.present_in(info.audio_tracks);

    let duration = info.duration_ms.max(1);
    let kept_ms: u64 =
        kept_ranges(edit, duration).iter().map(|(s, e)| e.min(&duration).saturating_sub(*s)).sum::<u64>() + inserted_ms(edit);
    // Whether each replacement video has sound (else the effect is silent unless it has its own).
    let mut edit = edit.clone();
    for e in &mut edit.resolved_effects {
        if let Some(video) = &e.video {
            e.video_has_audio = probe(tools, video).map(|i| i.audio_tracks > 0).unwrap_or(false);
        }
    }
    let edit = &edit;
    let expected_us = (kept_ms.max(1) as f64) * 1000.0;

    let dir = cache_dir.join("exports");
    fs::create_dir_all(&dir)?;
    let out = dir.join(format!("{clip_id}.mp4"));
    let temp = dir.join(format!("{clip_id}.tmp.mp4"));

    let preset = match quality {
        Quality::Smaller(p) => Some(p),
        _ => None,
    };
    let encoder = if reencodes(edit) || preset.is_some() {
        Some(detect().ok_or_else(|| AppError::ToolFailed { tool: "ffmpeg", detail: "no H.264 encoder to re-encode the video with".into() })?)
    } else {
        None
    };
    // The encoder's settings for `quality`.
    let settings = |encoder: &Encoder| -> Vec<String> {
        let args = match quality {
            Quality::Standard => encoder.args.clone(),
            Quality::High => crate::import::high_quality_args(encoder),
            Quality::Smaller(p) => crate::import::preset_args(encoder, p),
        };
        let mut args: Vec<String> = args.into_iter().map(String::from).collect();
        if let Some(p) = preset {
            // The source's bitrate, as near as the file says (its sound is a small part of it).
            let source_kbps = fs::metadata(input).map_or(0, |m| m.len() * 8 / info.duration_ms.max(1));
            args.extend(bitrate_cap(p.max_kbps(source_kbps)));
        }
        args
    };
    let size = (info.width, info.height);
    let events = subtitle_events(edit);
    let keys = input_lines(edit, size, duration);
    let ass = dir.join(format!("{clip_id}.ass"));
    let subtitles = if events.is_empty() && keys.is_empty() {
        None
    } else {
        crate::subtitles::write_font(cache_dir)?;
        fs::write(&ass, crate::subtitles::ass_document_with(&events, size, &keys))?;
        // Relative to `cache_dir` (ffmpeg runs there): libass may open `fontsdir` with the system
        // code page on Windows, which can't spell a profile like C:\Users\Šromovský.
        Some(crate::subtitles::filter(Path::new("exports").join(format!("{clip_id}.ass")).as_path(), Path::new("fonts")))
    };
    let mut write = |encoder: &[String]| {
        let encoder: Vec<&str> = encoder.iter().map(String::as_str).collect();
        let mut args = export_args(input, &temp, edit, &tracks, size, subtitles.as_deref(), &encoder, preset)?;
        // An encoded export that outgrows `max_bytes` stops there (ffmpeg ends it cleanly), so a
        // clip too big to upload doesn't take the whole encode to find out. The caller checks the size.
        if let (Some(max), false) = (max_bytes, encoder.is_empty()) {
            args.splice(args.len() - 1..args.len() - 1, ["-fs".to_string(), max.to_string()]);
        }
        run(tools, &args, cache_dir, expected_us, &mut progress)?;
        match fs::metadata(&temp) {
            Ok(meta) if meta.len() > 0 => Ok(fs::rename(&temp, &out)?),
            _ => Err(AppError::ToolFailed { tool: "ffmpeg", detail: "export produced no output".into() }),
        }
    };
    let result = match &encoder {
        Some(e) => crate::import::or_with_cpu(e, || false, |e| write(&settings(e))),
        None => write(&[]),
    };
    if subtitles.is_some() {
        let _ = fs::remove_file(&ass);
    }
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result?;
    progress(1.0);
    Ok(out)
}

/// Runs ffmpeg in `cwd` (where relative paths in its filters point).
pub(crate) fn run(tools: &Tools, args: &[String], cwd: &Path, expected_us: f64, progress: &mut impl FnMut(f32)) -> Result<()> {
    let args: Vec<OsString> = args.iter().map(OsString::from).collect();
    let mut command = Command::new(&tools.ffmpeg);
    command.current_dir(cwd).args(&args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    crate::ffmpeg::in_background(&mut command);
    let fail = |detail: String| AppError::ToolFailed { tool: "ffmpeg", detail };
    let mut child = command.spawn().map_err(|e| fail(format!("can't start {}: {e}", tools.ffmpeg.display())))?;
    // Drain stderr on its own thread so a full pipe can't stall ffmpeg.
    let stderr = child.stderr.take().expect("piped");
    let stderr_reader = std::thread::spawn(move || crate::text_pipe::read_all(stderr));
    let stdout = child.stdout.take().expect("piped");
    for line in crate::text_pipe::lines(stdout) {
        // out_time_us (and the misnamed out_time_ms) are both microseconds.
        let us = line.strip_prefix("out_time_us=").or_else(|| line.strip_prefix("out_time_ms="));
        if let Some(us) = us.and_then(|v| v.trim().parse::<f64>().ok()) {
            progress(((us / expected_us) as f32).clamp(0.0, 0.99));
        }
    }
    let status = child.wait().map_err(|e| fail(e.to_string()))?;
    let stderr = stderr_reader.join().unwrap_or_default();
    if status.success() {
        return Ok(());
    }
    let tail: Vec<&str> = stderr.lines().rev().take(5).collect();
    Err(fail(format!("exited with {status}: {}", tail.into_iter().rev().collect::<Vec<_>>().join(" | "))))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ffmpeg::tests::{fixture, tools};
    use std::io::Read;

    const MIC: Tracks = Tracks { mic: Some(1), voice: None, extra: Vec::new() };
    const SIZE: (u32, u32) = (1920, 1080);

    #[test]
    fn args_with_mic_and_voice_mix_three_tracks() {
        let tracks = Tracks { mic: Some(1), voice: Some(2), extra: vec![] };
        let joined = export_args(Path::new("i"), Path::new("o"), &edit(None, None), &tracks, SIZE, None, &[], None).unwrap().join(" ");
        assert!(joined.contains(
            "[0:a:0]volume=1[a0];[0:a:1]volume=0.5[a1];[0:a:2]volume=0.25[a2];[a0][a1][a2]amix=inputs=3:normalize=0[aout]"
        ), "{joined}");
        let voice_only = Tracks { mic: None, voice: Some(1), extra: vec![] };
        let joined = export_args(Path::new("i"), Path::new("o"), &edit(None, None), &voice_only, SIZE, None, &[], None).unwrap().join(" ");
        assert!(joined.contains("[0:a:1]volume=0.25[a1];[a0][a1]amix=inputs=2"), "{joined}");
    }

    #[test]
    fn master_volume_scales_the_mix() {
        let e = Edit { master_volume: 0.5, ..edit(None, None) };
        let joined = export_args(Path::new("i"), Path::new("o"), &e, &MIC, SIZE, None, &[], None).unwrap().join(" ");
        assert!(joined.contains("amix=inputs=2:normalize=0,volume=0.5[aout]"), "{joined}");
        let joined = export_args(Path::new("i"), Path::new("o"), &e, &Tracks::default(), SIZE, None, &[], None).unwrap().join(" ");
        assert!(joined.contains("[0:a:0]volume=1,volume=0.5[aout]"), "{joined}");
    }

    #[test]
    fn tracks_the_file_lacks_are_dropped() {
        let both = Tracks { mic: Some(1), voice: Some(2), extra: vec![] };
        assert_eq!(both.clone().present_in(2), MIC);
        assert_eq!(both.present_in(1), Tracks::default());
    }

    #[test]
    fn tracks_klipt_does_not_know_are_extra_tracks() {
        // An imported clip with three tracks and no mic or voice chat on record.
        assert_eq!(Tracks::default().present_in(3), Tracks { mic: None, voice: None, extra: vec![1, 2] });
        // A Klipt recording with game, mic and voice chat has nothing extra.
        let all = Tracks { mic: Some(1), voice: Some(2), extra: vec![] };
        assert_eq!(all.clone().present_in(3), all);
        // A mic on record plus a fourth track nobody knows.
        assert_eq!(MIC.present_in(3), Tracks { mic: Some(1), voice: None, extra: vec![2] });
    }

    #[test]
    fn extra_tracks_are_mixed_at_their_volumes() {
        let tracks = Tracks { mic: None, voice: None, extra: vec![1, 2] };
        let e = Edit { extra_volumes: BTreeMap::from([(2, 0.3)]), ..edit(None, None) };
        let joined = export_args(Path::new("i"), Path::new("o"), &e, &tracks, SIZE, None, &[], None).unwrap().join(" ");
        assert!(
            joined.contains("[0:a:0]volume=1[a0];[0:a:1]volume=1[a1];[0:a:2]volume=0.3[a2];[a0][a1][a2]amix=inputs=3"),
            "{joined}"
        );
    }

    #[test]
    fn blurred_exports_encode_a_blurred_picture() {
        let e = Edit { blur_video: true, ..edit(None, None) };
        let joined = export_args(Path::new("i"), Path::new("o"), &e, &MIC, SIZE, None, &["-c:v", "libx264"], None).unwrap().join(" ");
        assert!(joined.contains("[0:v:0]scale=-2:'min(720,ih)',gblur=sigma=8[vout];[0:a:0]volume=1[a0]"), "{joined}");
        assert!(joined.contains("-map [vout] -c:v libx264 -pix_fmt yuv420p -force_key_frames"), "{joined}");
        assert!(!joined.contains("-c:v copy"), "{joined}");
        // Not blurred: the picture is copied as it is, no encoder needed.
        let joined = export_args(Path::new("i"), Path::new("o"), &edit(None, None), &MIC, SIZE, None, &[], None).unwrap().join(" ");
        assert!(joined.contains("-map 0:v:0 -c:v copy") && !joined.contains("gblur"), "{joined}");
    }

    #[test]
    fn exporting_a_blurred_clip_makes_a_playable_h264_file() {
        let cache = tempfile::tempdir().unwrap();
        let e = Edit { blur_video: true, ..edit(Some(500), Some(2500)) };
        let out = export(&tools(), fixture(), cache.path(), "blur", &e, MIC, Quality::Standard, None, |_| {}).unwrap();
        let info = crate::ffmpeg::inspect(&tools(), &out).unwrap();
        assert_eq!(info.video_codec.as_deref(), Some("h264"));
        assert!(info.height <= 720 && info.height > 0, "{info:?}");
        assert!((1800..=2200).contains(&info.duration_ms), "the trim is kept: {info:?}");
        assert_eq!(info.audio_codecs, vec!["aac"]);
    }

    #[test]
    fn exporting_mixes_every_track_of_an_imported_clip() {
        // A file with three audio tracks and nothing on record about them: all three are mixed.
        let cache = tempfile::tempdir().unwrap();
        let three = cache.path().join("three-imported.mp4");
        let status = std::process::Command::new(&tools().ffmpeg)
            .args(["-nostdin", "-loglevel", "error", "-y", "-i"])
            .arg(fixture())
            .args(["-map", "0:v:0", "-map", "0:a:0", "-map", "0:a:1", "-map", "0:a:0", "-c", "copy"])
            .arg(&three)
            .status()
            .unwrap();
        assert!(status.success());
        let e = Edit { extra_volumes: BTreeMap::from([(1, 0.0)]), ..edit(None, None) };
        let out = export(&tools(), &three, cache.path(), "imp", &e, Tracks::default(), Quality::Standard, None, |_| {}).unwrap();
        assert_eq!(probe(&tools(), &out).unwrap().audio_tracks, 1);
    }

    fn edit(start: Option<u64>, end: Option<u64>) -> Edit {
        Edit { trim_start_ms: start, trim_end_ms: end, game_volume: 1.0, mic_volume: 0.5, voice_volume: 0.25, master_volume: 1.0, extra_volumes: BTreeMap::new(), blur_video: false, removed: Vec::new(), zooms: Vec::new(), blurs: Vec::new(), subtitles: Vec::new(), audio: Vec::new(), input_display: None, inputs: Vec::new(), effects: Vec::new(), effects_volume: 1.0, resolved_effects: Vec::new() }
    }

    #[test]
    fn the_cpu_exports_when_the_gpu_encoder_fails() {
        let cache = tempfile::tempdir().unwrap();
        let busy = crate::import::busy_encoder();
        let e = Edit { blur_video: true, ..edit(Some(1000), Some(2000)) };
        let run = |encoder: Encoder, quality| {
            export_with(&tools(), || Some(encoder), fixture(), cache.path(), "busy", &e, MIC, quality, None, |_| {})
        };
        // The CPU's own failure is final.
        assert!(run(Encoder { gpu: false, ..busy.clone() }, Quality::Standard).is_err());
        let left = fs::read_dir(cache.path().join("exports")).unwrap().count();
        assert_eq!(left, 0, "a failed export leaves nothing");

        let out = run(busy, Quality::Standard).unwrap();
        let ms = probe(&tools(), &out).unwrap().duration_ms;
        assert!((900..=1_200).contains(&ms), "{ms}");
        // A plain cut copies the picture: no encoder is even looked for.
        let plain = edit(Some(1000), Some(2000));
        let none = || -> Option<Encoder> { panic!("looked for an encoder") };
        export_with(&tools(), none, fixture(), cache.path(), "plain", &plain, MIC, Quality::Standard, None, |_| {}).unwrap();
    }

    #[test]
    fn args_with_a_mic() {
        let args = export_args(Path::new("in.mp4"), Path::new("out.mp4"), &edit(Some(2000), Some(4000)), &MIC, SIZE, None, &[], None).unwrap();
        assert_eq!(
            args.join(" "),
            "-hide_banner -nostdin -y -ss 2.000 -i in.mp4 -to 2.000 -filter_complex \
             [0:a:0]volume=1[a0];[0:a:1]volume=0.5[a1];[a0][a1]amix=inputs=2:normalize=0[aout] \
             -map 0:v:0 -c:v copy -map [aout] -c:a aac -b:a 160k -movflags +faststart -f mp4 -progress pipe:1 -nostats out.mp4"
        );
    }

    // Review Focus 5: no mic track, the mix comes from one track.
    #[test]
    fn args_without_a_mic_or_trim() {
        let args = export_args(Path::new("in.mp4"), Path::new("out.mp4"), &edit(None, None), &Tracks::default(), SIZE, None, &[], None).unwrap();
        assert_eq!(
            args.join(" "),
            "-hide_banner -nostdin -y -i in.mp4 -filter_complex [0:a:0]volume=1[aout] \
             -map 0:v:0 -c:v copy -map [aout] -c:a aac -b:a 160k -movflags +faststart -f mp4 -progress pipe:1 -nostats out.mp4"
        );
    }

    #[test]
    fn volumes_are_clamped_and_bad_ranges_rejected() {
        let e = Edit { trim_start_ms: None, trim_end_ms: Some(1500), game_volume: 5.0, mic_volume: -1.0, voice_volume: 1.0, master_volume: 1.0, extra_volumes: BTreeMap::new(), blur_video: false, removed: Vec::new(), zooms: Vec::new(), blurs: Vec::new(), subtitles: Vec::new(), audio: Vec::new(), input_display: None, inputs: Vec::new(), effects: Vec::new(), effects_volume: 1.0, resolved_effects: Vec::new() };
        let joined = export_args(Path::new("i"), Path::new("o"), &e, &MIC, SIZE, None, &[], None).unwrap().join(" ");
        assert!(joined.contains("volume=2[a0]") && joined.contains("volume=0[a1]") && joined.contains("-to 1.500"));
        for (s, e) in [(Some(4000), Some(2000)), (Some(2000), Some(2000)), (None, Some(0))] {
            assert!(matches!(
                export_args(Path::new("i"), Path::new("o"), &edit(s, e), &MIC, SIZE, None, &[], None),
                Err(AppError::InvalidInput(_))
            ));
        }
    }

    /// Top-level MP4 box types in file order.
    fn top_level_boxes(path: &Path) -> Vec<String> {
        let mut file = fs::File::open(path).unwrap();
        let len = file.metadata().unwrap().len();
        let (mut pos, mut types) = (0u64, vec![]);
        while pos + 8 <= len {
            let mut header = [0u8; 8];
            std::io::Seek::seek(&mut file, std::io::SeekFrom::Start(pos)).unwrap();
            file.read_exact(&mut header).unwrap();
            let mut size = u32::from_be_bytes(header[..4].try_into().unwrap()) as u64;
            types.push(String::from_utf8_lossy(&header[4..]).into_owned());
            if size == 1 {
                let mut big = [0u8; 8];
                file.read_exact(&mut big).unwrap();
                size = u64::from_be_bytes(big);
            } else if size == 0 {
                size = len - pos;
            }
            assert!(size >= 8, "corrupt box");
            pos += size;
        }
        types
    }

    fn cut(start: u64, end: u64) -> crate::library::CutRange {
        crate::library::CutRange { start_ms: start, end_ms: end }
    }

    #[test]
    fn kept_ranges_subtract_the_removed_parts() {
        let e = Edit { removed: vec![cut(1000, 2000), cut(4000, 5000)], ..edit(Some(1000), Some(9000)) };
        assert_eq!(kept_ranges(&e, 10_000), vec![(2000, 4000), (5000, 9000)]);
        assert_eq!(kept_ranges(&edit(None, None), 10_000), vec![(0, 10_000)]);
    }

    #[test]
    fn cut_exports_trim_and_concat() {
        let e = Edit { removed: vec![cut(2000, 3000)], ..edit(Some(1000), Some(5000)) };
        let args = export_args(Path::new("i"), Path::new("o"), &e, &MIC, SIZE, None, &["-c:v", "libx264"], None).unwrap();
        let joined = args.join(" ");
        for part in [
            "[0:v:0]trim=start=1.000:end=2.000,setpts=PTS-STARTPTS[v0]",
            "[0:v:0]trim=start=3.000:end=5.000,setpts=PTS-STARTPTS[v1]",
            "atrim=start=1.000:end=2.000,asetpts=PTS-STARTPTS[a0]",
            "concat=n=2:v=1:a=1",
            "-c:v libx264",
            "-force_key_frames",
        ] {
            assert!(joined.contains(part), "{part} missing: {joined}");
        }
        assert!(!args.iter().any(|a| a == "-ss" || a == "-to") && !joined.contains("-c:v copy"), "{joined}");
    }

    #[test]
    fn cut_and_blur_blurs_the_joined_video() {
        let e = Edit { removed: vec![cut(2000, 3000)], blur_video: true, ..edit(Some(1000), Some(5000)) };
        let joined = export_args(Path::new("i"), Path::new("o"), &e, &MIC, SIZE, None, &["-c:v", "libx264"], None).unwrap().join(" ");
        let concat = joined.find("concat=").unwrap();
        assert!(joined.find("gblur=sigma=8").is_some_and(|g| g > concat), "{joined}");
    }

    fn zoom(start_ms: u64, end_ms: u64, zoom: f32, x: f32, y: f32) -> crate::library::ZoomRange {
        crate::library::ZoomRange { start_ms, end_ms, zoom, x, y }
    }

    #[test]
    fn zoom_filter_is_none_without_zooms() {
        assert_eq!(zoom_filter(&[], SIZE, 0), None);
    }

    #[test]
    fn zoom_filter_scales_per_frame_and_crops_by_time() {
        let f = zoom_filter(&[zoom(1000, 3000, 2.0, 0.5, 0.5)], SIZE, 0).unwrap();
        assert!(f.starts_with("scale=") && f.contains("eval=frame") && f.contains("crop=1920:1080:"), "{f}");
        let crop = &f[f.find("crop=").unwrap()..];
        assert!(!crop.contains("iw") && !crop.contains("ih"), "crop reads iw/ih from the first frame only: {crop}");
        assert!(f.contains("clip((t-1.000)/0.400,0,1)*clip((3.000-t)/0.400,0,1)"), "{f}");
        // A 600 ms zoom eases over half its length.
        let f = zoom_filter(&[zoom(1000, 1600, 2.0, 0.5, 0.5)], SIZE, 0).unwrap();
        assert!(f.contains("/0.300,"), "{f}");
    }

    #[test]
    fn zoom_filter_offsets_time_by_the_trim_start() {
        let f = zoom_filter(&[zoom(5000, 8000, 2.0, 0.5, 0.5)], SIZE, 4000).unwrap();
        assert!(f.contains("clip(((t+4.000)-5.000)/0.400,0,1)"), "{f}");
        assert!(!f.contains("(t-"), "{f}");
    }

    #[test]
    fn odd_and_wide_sizes_stay_even_and_inside() {
        for (w, h) in [(1366, 768), (2560, 1080)] {
            let f = zoom_filter(&[zoom(0, 2000, 3.0, 1.0, 1.0)], (w, h), 0).unwrap();
            assert!(f.contains(&format!("w='trunc({w}*")) && f.contains(&format!("h='trunc({h}*")), "{f}");
            assert!(f.contains("/2+0.5)*2"), "{f}");
            assert!(f.contains(&format!("crop={w}:{h}:x='max(0,min(")), "{f}");
        }
    }

    #[test]
    fn exporting_a_zoom_reencodes() {
        let enc = ["-c:v", "libx264"];
        let e = Edit { zooms: vec![zoom(1000, 3000, 2.0, 0.5, 0.5)], ..edit(None, None) };
        let joined = export_args(Path::new("i"), Path::new("o"), &e, &MIC, SIZE, None, &enc, None).unwrap().join(" ");
        assert!(joined.contains("[0:v:0]scale=w=") && joined.contains("-map [vout] -c:v libx264"), "{joined}");
        assert!(!joined.contains("-c:v copy"), "{joined}");
        // With cuts: zoomed first (in the file's time), then split into the kept parts.
        let cut_e = Edit { removed: vec![cut(1500, 2000)], ..e.clone() };
        let joined = export_args(Path::new("i"), Path::new("o"), &cut_e, &MIC, SIZE, None, &enc, None).unwrap().join(" ");
        assert!(joined.contains("eval=frame") && joined.contains(",split=2[vz0][vz1]"), "{joined}");
        assert!(joined.contains("[vz0]trim=start=0.000:end=1.500") && joined.contains("[vz1]trim=start=2.000"), "{joined}");
        assert!(joined.contains("clip((t-1.000)"), "no trim offset in the cut path: {joined}");
        assert!(!joined.contains("-c:v copy"), "{joined}");
        // With blur: the zoom comes first.
        for blurred in [Edit { blur_video: true, ..e.clone() }, Edit { blur_video: true, ..cut_e }] {
            let joined = export_args(Path::new("i"), Path::new("o"), &blurred, &MIC, SIZE, None, &enc, None).unwrap().join(" ");
            assert!(joined.find("eval=frame").unwrap() < joined.find("gblur").unwrap(), "{joined}");
        }
        // A zoom outside the trim doesn't show, so the picture is still copied.
        let outside = Edit { zooms: vec![zoom(5000, 6000, 2.0, 0.5, 0.5)], ..edit(Some(1000), Some(4000)) };
        let joined = export_args(Path::new("i"), Path::new("o"), &outside, &MIC, SIZE, None, &[], None).unwrap().join(" ");
        assert!(joined.contains("-c:v copy") && !joined.contains("eval=frame"), "{joined}");
    }

    #[test]
    fn a_smaller_export_always_encodes_scaled_down_and_capped() {
        let enc = ["-c:v", "libx264"];
        // Nothing edited: still encoded, scaled to the preset's height, the frame rate capped.
        let joined = export_args(Path::new("i"), Path::new("o"), &edit(None, None), &MIC, SIZE, None, &enc, Some(Preset::Low)).unwrap().join(" ");
        assert!(joined.contains("[0:v:0]scale=-2:'min(720,ih)'[vout]") && joined.contains("-map [vout] -c:v libx264"), "{joined}");
        assert!(joined.contains("-fpsmax 30") && !joined.contains("-c:v copy"), "{joined}");
        // The sound is mixed as always.
        assert!(joined.contains("-c:a aac -b:a 160k"), "{joined}");
        // High keeps the frame rate; with cuts the scale comes after the join and the subtitles.
        let cut = Edit { removed: vec![cut(1000, 2000)], ..edit(None, None) };
        let joined = export_args(Path::new("i"), Path::new("o"), &cut, &MIC, SIZE, Some("subtitles=X"), &enc, Some(Preset::High)).unwrap().join(" ");
        assert!(joined.contains("[vcat]subtitles=X,scale=-2:'min(1440,ih)'[vout]") && !joined.contains("-fpsmax"), "{joined}");
    }

    #[test]
    fn smaller_presets_stay_below_the_source_bitrate() {
        // A 20 Mbit/s recording: each preset well under it, at most its cap.
        assert_eq!(Preset::High.max_kbps(20_000), 12_000);
        assert_eq!(Preset::Normal.max_kbps(20_000), 8_000);
        assert_eq!(Preset::Low.max_kbps(20_000), 2_500);
        // A small source stays small; an unknown one gets the cap.
        assert_eq!(Preset::High.max_kbps(4_000), 2_400);
        assert_eq!(Preset::Low.max_kbps(1_000), 500);
        assert_eq!(Preset::Normal.max_kbps(0), 8_000);
        assert_eq!(bitrate_cap(8_000), ["-maxrate", "8000k", "-bufsize", "16000k"]);
    }

    /// Exports `input` at `preset` with x264 (the GPU's encoder sessions are few, and the other
    /// tests use them), as `export` does with the encoder it finds.
    fn export_smaller(input: &Path, dir: &Path, preset: Preset) -> PathBuf {
        let cpu = crate::import::video_encoders().pop().unwrap();
        let out = dir.join(format!("{preset:?}.mp4"));
        let encoder = crate::import::preset_args(&cpu, preset);
        let args = export_args(input, &out, &edit(None, None), &Tracks::default(), SIZE, None, &encoder, Some(preset)).unwrap();
        run(&tools(), &args, dir, 1.0, &mut |_| {}).unwrap();
        out
    }

    #[test]
    fn exporting_smaller_makes_a_smaller_picture_with_the_same_sound() {
        let dir = tempfile::tempdir().unwrap();
        let input = pattern_clip_at(dir.path(), "big.mp4", (1920, 1080), 2, 60);
        let out = export_smaller(&input, dir.path(), Preset::Low);
        let info = probe(&tools(), &out).unwrap();
        assert_eq!((info.width, info.height), (1280, 720), "{info:?}");
        assert_eq!(crate::ffmpeg::inspect(&tools(), &out).unwrap().video_codec.as_deref(), Some("h264"));
        assert!(info.fps <= 30.01 && info.audio_tracks == 1 && info.duration_ms > 1_500, "{info:?}");
        // Normal at a source already below 1080p keeps its size.
        let small = pattern_clip(dir.path(), "small.mp4", (1280, 720), 1);
        let info = probe(&tools(), &export_smaller(&small, dir.path(), Preset::Normal)).unwrap();
        assert_eq!((info.width, info.height), (1280, 720), "{info:?}");
    }

    /// A `w`×`h` test pattern with moving parts and one audio track, a keyframe each second.
    fn pattern_clip(dir: &Path, name: &str, size: (u32, u32), seconds: u32) -> PathBuf {
        pattern_clip_at(dir, name, size, seconds, 30)
    }

    /// `pattern_clip` at `fps` frames per second.
    fn pattern_clip_at(dir: &Path, name: &str, (w, h): (u32, u32), seconds: u32, fps: u32) -> PathBuf {
        let out = dir.join(name);
        let status = Command::new(&tools().ffmpeg)
            .args(["-nostdin", "-loglevel", "error", "-y", "-f", "lavfi", "-i"])
            .arg(format!("testsrc2=s={w}x{h}:r={fps}:d={seconds}"))
            .args(["-f", "lavfi", "-i"])
            .arg(format!("sine=d={seconds}"))
            .args(["-pix_fmt", "yuv420p", "-g", "30", "-shortest"])
            .arg(&out)
            .status()
            .unwrap();
        assert!(status.success());
        out
    }

    /// The frame of `path` at `at` seconds as small grey pixels, after `vf` (on the full frame).
    fn frame(path: &Path, at: f32, vf: &str) -> Vec<u8> {
        let vf = if vf.is_empty() { String::new() } else { format!("{vf},") };
        let out = Command::new(&tools().ffmpeg)
            .args(["-nostdin", "-loglevel", "error", "-ss", &format!("{at:.3}"), "-i"])
            .arg(path)
            .args(["-frames:v", "1", "-vf", &format!("{vf}scale=160:90,format=gray"), "-f", "rawvideo", "-"])
            .output()
            .unwrap();
        assert!(out.status.success() && out.stdout.len() == 160 * 90, "{}", String::from_utf8_lossy(&out.stderr));
        out.stdout
    }

    fn mean_diff(a: &[u8], b: &[u8]) -> f64 {
        a.iter().zip(b).map(|(x, y)| (*x as f64 - *y as f64).abs()).sum::<f64>() / a.len() as f64
    }

    // Review Focus 1: with a trim start (`-ss`), the zoom lands at the same moment of the clip.
    #[test]
    fn a_zoomed_export_zooms_the_right_moment() {
        let dir = tempfile::tempdir().unwrap();
        let src = pattern_clip(dir.path(), "src.mp4", (640, 360), 4);
        // Top-right quarter, 2×, from 2.0 s to 3.5 s; the trim starts at 1 s.
        let e = Edit { zooms: vec![zoom(2000, 3500, 2.0, 1.0, 0.0)], ..edit(Some(1000), None) };
        let out = export(&tools(), &src, dir.path(), "zoom", &e, Tracks::default(), Quality::Standard, None, |_| {}).unwrap();
        assert_eq!((probe(&tools(), &out).unwrap().width, probe(&tools(), &out).unwrap().height), (640, 360));

        let before = mean_diff(&frame(&out, 0.3, ""), &frame(&src, 1.3, ""));
        assert!(before < 6.0, "before the zoom the picture is untouched: {before}");
        let zoomed = frame(&out, 1.8, "");
        let plain = mean_diff(&zoomed, &frame(&src, 2.8, ""));
        let corner = mean_diff(&zoomed, &frame(&src, 2.8, "crop=320:180:320:0"));
        assert!(plain > 15.0, "zoomed at 2.8 s of the file: {plain}");
        assert!(corner < 8.0, "it shows the top-right quarter: {corner}");
    }

    fn blur(start_ms: u64, end_ms: u64) -> crate::library::BlurRange {
        crate::library::BlurRange { start_ms, end_ms }
    }

    #[test]
    fn blur_filter_blurs_only_its_parts_as_strongly_as_blur_video() {
        assert!(blur_filter(&[], 1080, 0).is_none());
        let f = blur_filter(&[blur(1000, 2500), blur(4000, 5000)], 1080, 0).unwrap();
        assert_eq!(f, "gblur=sigma=12.0:enable='gte(t,1.000)*lt(t,2.500)+gte(t,4.000)*lt(t,5.000)'");
        // At or below 720p the sigma is Blur video's own; with a trim start the time is shifted.
        let f = blur_filter(&[blur(5000, 6000)], 480, 4000).unwrap();
        assert_eq!(f, "gblur=sigma=8.0:enable='gte((t+4.000),5.000)*lt((t+4.000),6.000)'");
    }

    #[test]
    fn exporting_a_blurred_part_reencodes_at_full_size() {
        let enc = ["-c:v", "libx264"];
        let e = Edit { blurs: vec![blur(1000, 3000)], ..edit(Some(500), None) };
        let joined = export_args(Path::new("i"), Path::new("o"), &e, &MIC, SIZE, None, &enc, None).unwrap().join(" ");
        assert!(joined.contains("[0:v:0]gblur=sigma=12.0:enable='gte((t+0.500),1.000)"), "{joined}");
        assert!(!joined.contains("min(720,ih)") && joined.contains("-map [vout] -c:v libx264"), "{joined}");
        // After a zoom, and with cuts in the file's time before the parts are split.
        let both = Edit { zooms: vec![zoom(1000, 3000, 2.0, 0.5, 0.5)], removed: vec![cut(1500, 2000)], ..e.clone() };
        let joined = export_args(Path::new("i"), Path::new("o"), &both, &MIC, SIZE, None, &enc, None).unwrap().join(" ");
        let (z, b, s) = (joined.find("eval=frame").unwrap(), joined.find("gblur").unwrap(), joined.find(",split=2").unwrap());
        assert!(z < b && b < s && joined.contains("gte(t,1.000)"), "{joined}");
        // Blur video blurs everything anyway: no second blur.
        let whole = Edit { blur_video: true, ..e.clone() };
        let joined = export_args(Path::new("i"), Path::new("o"), &whole, &MIC, SIZE, None, &enc, None).unwrap().join(" ");
        assert_eq!(joined.matches("gblur").count(), 1, "{joined}");
        assert!(joined.contains("min(720,ih)"), "{joined}");
        // A blurred part outside the trim doesn't show, so the picture is still copied.
        let outside = Edit { blurs: vec![blur(5000, 6000)], ..edit(Some(1000), Some(4000)) };
        let joined = export_args(Path::new("i"), Path::new("o"), &outside, &MIC, SIZE, None, &[], None).unwrap().join(" ");
        assert!(joined.contains("-c:v copy") && !joined.contains("gblur"), "{joined}");
    }

    #[test]
    fn a_blurred_part_blurs_only_that_moment() {
        let dir = tempfile::tempdir().unwrap();
        let src = pattern_clip(dir.path(), "src.mp4", (640, 360), 4);
        // Blurred from 2.0 s to 3.0 s of the file; the trim starts at 1 s.
        let e = Edit { blurs: vec![blur(2000, 3000)], ..edit(Some(1000), None) };
        let out = export(&tools(), &src, dir.path(), "blur", &e, Tracks::default(), Quality::Standard, None, |_| {}).unwrap();
        assert_eq!((probe(&tools(), &out).unwrap().width, probe(&tools(), &out).unwrap().height), (640, 360));
        let sharp = |at: f32| mean_diff(&frame(&out, at - 1.0, ""), &frame(&src, at, ""));
        let blurred = |at: f32| mean_diff(&frame(&out, at - 1.0, ""), &frame(&src, at, "gblur=sigma=8"));
        assert!(sharp(1.5) < 6.0, "before the part it is sharp: {}", sharp(1.5));
        assert!(sharp(2.5) > blurred(2.5), "inside it is blurred: {} vs {}", sharp(2.5), blurred(2.5));
        assert!(blurred(2.5) < 6.0, "as blurred as Blur video: {}", blurred(2.5));
        assert!(sharp(3.5) < 6.0, "after the part it is sharp again: {}", sharp(3.5));
    }

    fn sub(start_ms: u64, end_ms: u64, text: &str) -> crate::library::SubtitleRange {
        crate::library::SubtitleRange { start_ms, end_ms, text: text.into() }
    }

    #[test]
    fn exporting_subtitles_reencodes() {
        let e = Edit { blur_video: true, subtitles: vec![sub(500, 1500, "a")], ..edit(None, None) };
        let joined = export_args(Path::new("i"), Path::new("o"), &e, &MIC, SIZE, Some("subtitles=X"), &["-c:v", "libx264"], None).unwrap().join(" ");
        assert!(joined.contains("gblur=sigma=8,subtitles=X[vout]"), "{joined}");
        assert!(joined.contains("-map [vout] -c:v libx264") && !joined.contains("-c:v copy"), "{joined}");
        let cut = Edit { removed: vec![cut(2000, 3000)], ..e.clone() };
        let joined = export_args(Path::new("i"), Path::new("o"), &cut, &MIC, SIZE, Some("subtitles=X"), &["-c:v", "libx264"], None).unwrap().join(" ");
        assert!(joined.contains("[vcat]scale=-2:'min(720,ih)',gblur=sigma=8,subtitles=X[vout]"), "{joined}");
        let plain = Edit { subtitles: vec![sub(500, 1500, "a")], ..edit(None, None) };
        assert!(reencodes(&plain));
        let outside = Edit { subtitles: vec![sub(500, 1500, "a")], ..edit(Some(2000), None) };
        assert!(!reencodes(&outside), "a subtitle outside the trim doesn't show");
    }

    // Review Focus 1, 2, 3, 4: drawn at the trimmed moment, from a path full of filter syntax,
    // with markup-like text, Slovak letters and an emoji.
    #[test]
    fn a_subtitled_export_draws_text() {
        let dir = tempfile::tempdir().unwrap();
        // Windows folder names can't contain ':'; the other filter-syntax characters still apply.
        let cache = dir.path().join(if cfg!(windows) { "Šromovský a'b c,d[e];f" } else { "Šromovský a'b: c,d[e];f" });
        std::fs::create_dir_all(&cache).unwrap();
        let src = dir.path().join("black.mp4");
        let status = Command::new(&tools().ffmpeg)
            .args(["-nostdin", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=black:s=640x360:r=30:d=4", "-f", "lavfi", "-i", "sine=d=4"])
            .args(["-pix_fmt", "yuv420p", "-g", "30", "-shortest"])
            .arg(&src)
            .status()
            .unwrap();
        assert!(status.success());
        // The input display shares the ASS file (and this encode: parallel GPU encodes in the
        // suite run out of encoder sessions). W is held at 2.0–3.0 s of the file, like the text.
        let keys = crate::library::InputDisplay { on: true, x: 0.5, y: 0.3, size: crate::library::DisplaySize::L, offset_ms: 0 };
        let presses = vec![crate::inputs::Press { key: crate::inputs::Key::W, start_ms: 2000, end_ms: 3000 }];
        let e = Edit {
            subtitles: vec![sub(2000, 3000, "{\\b0}čo to bolo ľudia 💀 a\\Nb")],
            input_display: Some(keys),
            inputs: presses,
            ..edit(Some(1000), None)
        };
        let out = export(&tools(), &src, &cache, "subs", &e, Tracks::default(), Quality::Standard, None, |_| {}).unwrap();
        let bright = |f: &[u8]| f[60 * 160..].iter().filter(|p| **p > 128).count();
        let (at_text, before) = (frame(&out, 1.5, ""), frame(&out, 0.3, ""));
        assert!(bright(&at_text) > 20, "the subtitle shows at 2.5 s of the file");
        assert_eq!(bright(&before), 0, "nothing before it");
        // The keys are in the top 60 rows (of 90); count pixels that changed there.
        let changed = |a: &[u8], b: &[u8]| a[..60 * 160].iter().zip(&b[..60 * 160]).filter(|(x, y)| x.abs_diff(**y) > 20).count();
        let drawn = changed(&before, &frame(&src, 1.3, ""));
        assert!(drawn > 10, "the keys are drawn before W is pressed ({drawn} px)");
        let lit = changed(&at_text, &before);
        assert!(lit > 10, "W lights up at 2.5 s of the file ({lit} px)");
        assert!(!cache.join("exports/subs.ass").exists(), "the ASS file is removed");
    }

    #[test]
    fn exporting_inputs_reencodes() {
        use crate::inputs::{Key, Press};
        use crate::library::{DisplaySize, InputDisplay};
        let d = InputDisplay { on: true, x: 0.5, y: 0.5, size: DisplaySize::L, offset_ms: 0 };
        let w = Press { key: Key::W, start_ms: 2000, end_ms: 3000 };
        let on = Edit { input_display: Some(d), inputs: vec![w], ..edit(None, None) };
        assert!(reencodes(&on));
        assert!(!reencodes(&Edit { input_display: Some(InputDisplay { on: false, ..d }), ..on.clone() }));
        assert!(!reencodes(&Edit { inputs: Vec::new(), ..on.clone() }), "no presses, nothing to draw");
        let space = Press { key: Key::Space, ..w };
        assert!(!reencodes(&Edit { inputs: vec![space], ..on.clone() }), "no key the display shows");
    }

    // Review Focus 2: a zoom across a removed part plays right on both sides of the cut.
    #[test]
    fn a_zoom_across_a_cut_plays_on_both_sides() {
        let dir = tempfile::tempdir().unwrap();
        let src = pattern_clip(dir.path(), "src.mp4", (640, 360), 4);
        // Bottom-left quarter, 2×, 0.5–3.0 s; 1.0–2.0 s is removed.
        let e = Edit { removed: vec![cut(1000, 2000)], zooms: vec![zoom(500, 3000, 2.0, 0.0, 1.0)], ..edit(None, None) };
        let out = export(&tools(), &src, dir.path(), "zoomcut", &e, Tracks::default(), Quality::Standard, None, |_| {}).unwrap();
        let corner = "crop=320:180:0:180";
        let before_cut = mean_diff(&frame(&out, 0.95, ""), &frame(&src, 0.95, corner));
        let after_cut = mean_diff(&frame(&out, 1.5, ""), &frame(&src, 2.5, corner));
        let after_zoom = mean_diff(&frame(&out, 2.5, ""), &frame(&src, 3.5, ""));
        assert!(before_cut < 8.0 && after_cut < 8.0, "{before_cut} {after_cut}");
        assert!(after_zoom < 6.0, "{after_zoom}");
    }

    // Review Focus 3: a 1366×768 import exports zoomed at its own size.
    #[test]
    fn a_zoomed_odd_sized_clip_exports() {
        let dir = tempfile::tempdir().unwrap();
        let src = pattern_clip(dir.path(), "src.mp4", (1366, 768), 2);
        let e = Edit { zooms: vec![zoom(200, 1800, 3.3, 0.7, 0.9)], ..edit(None, None) };
        let out = export(&tools(), &src, dir.path(), "odd", &e, Tracks::default(), Quality::Standard, None, |_| {}).unwrap();
        let p = probe(&tools(), &out).unwrap();
        assert_eq!((p.width, p.height), (1366, 768));
    }

    #[test]
    fn an_encoded_export_stops_once_it_outgrows_the_limit() {
        let cache = tempfile::tempdir().unwrap();
        let e = Edit { removed: vec![cut(1500, 3500)], ..edit(None, None) };
        let full = export(&tools(), fixture(), cache.path(), "full", &e, MIC, Quality::Standard, None, |_| {}).unwrap();
        let full_len = fs::metadata(&full).unwrap().len();
        let max = full_len / 3;
        let out = export(&tools(), fixture(), cache.path(), "capped", &e, MIC, Quality::Standard, Some(max), |_| {}).unwrap();
        let len = fs::metadata(&out).unwrap().len();
        // Past the limit (that's how the caller tells), and well short of the whole encode.
        assert!(len > max && len < full_len, "{len} of {full_len}, limit {max}");
    }

    #[test]
    fn a_copied_export_ignores_the_limit() {
        let cache = tempfile::tempdir().unwrap();
        let out = export(&tools(), fixture(), cache.path(), "copy", &edit(Some(500), None), MIC, Quality::Standard, Some(1), |_| {}).unwrap();
        assert!(probe(&tools(), &out).unwrap().duration_ms > 1_000);
    }

    #[test]
    fn exporting_with_cuts_keeps_only_the_kept_time() {
        let cache = tempfile::tempdir().unwrap();
        let e = Edit { removed: vec![cut(1500, 3500)], ..edit(Some(500), Some(5500)) };
        let mut reports = vec![];
        let out = export(&tools(), fixture(), cache.path(), "cuts", &e, MIC, Quality::Standard, None, |p| reports.push(p)).unwrap();
        let p = probe(&tools(), &out).unwrap();
        assert!((2_800..=3_200).contains(&p.duration_ms), "{}", p.duration_ms);
        assert_eq!(p.audio_tracks, 1);
        let info = crate::ffmpeg::inspect(&tools(), &out).unwrap();
        assert_eq!(info.video_codec.as_deref(), Some("h264"));
        assert_eq!(reports.last(), Some(&1.0));
    }

    #[test]
    fn exports_a_trimmed_mixed_faststart_clip() {
        let cache = tempfile::tempdir().unwrap();
        let mut reports = vec![];
        let out = export(&tools(), fixture(), cache.path(), "clip-1", &edit(Some(2000), Some(4000)), MIC, Quality::Standard, None, |p| {
            reports.push(p)
        })
        .unwrap();
        assert_eq!(out, cache.path().join("exports").join("clip-1.mp4"));
        let p = probe(&tools(), &out).unwrap();
        assert_eq!(p.audio_tracks, 1);
        assert_eq!((p.width, p.height), (320, 240));
        assert!((2_000..=3_100).contains(&p.duration_ms), "{}", p.duration_ms);
        let boxes = top_level_boxes(&out);
        let pos = |name: &str| boxes.iter().position(|b| b == name).unwrap_or_else(|| panic!("no {name} in {boxes:?}"));
        assert!(pos("moov") < pos("mdat"), "{boxes:?}");
        assert_eq!(reports.last(), Some(&1.0));
        assert!(reports.windows(2).all(|w| w[0] <= w[1]), "{reports:?}");
        assert_eq!(fs::read_dir(out.parent().unwrap()).unwrap().count(), 1, "no temp files left");
    }

    #[test]
    fn a_missing_mic_track_still_exports() {
        let cache = tempfile::tempdir().unwrap();
        // One-track source: demux the game audio plus video into a new clip.
        let one = cache.path().join("one.mp4");
        let status = Command::new(&tools().ffmpeg)
            .args(["-nostdin", "-loglevel", "error", "-y", "-i"])
            .arg(fixture())
            .args(["-map", "0:v:0", "-map", "0:a:0", "-c", "copy"])
            .arg(&one)
            .status()
            .unwrap();
        assert!(status.success());
        // has_mic claims a mic that isn't there; no trim at all.
        let out = export(&tools(), &one, cache.path(), "c", &edit(None, None), MIC, Quality::Standard, None, |_| {}).unwrap();
        let p = probe(&tools(), &out).unwrap();
        assert_eq!(p.audio_tracks, 1);
        assert!((5_900..=6_200).contains(&p.duration_ms), "{}", p.duration_ms);
    }

    #[test]
    fn exports_game_mic_and_voice_mixed_into_one_track() {
        let cache = tempfile::tempdir().unwrap();
        // Three audio tracks: the fixture's two plus its game track again as "voice".
        let three = cache.path().join("three.mp4");
        let status = Command::new(&tools().ffmpeg)
            .args(["-nostdin", "-loglevel", "error", "-y", "-i"])
            .arg(fixture())
            .args(["-map", "0:v:0", "-map", "0:a:0", "-map", "0:a:1", "-map", "0:a:0", "-c", "copy"])
            .arg(&three)
            .status()
            .unwrap();
        assert!(status.success());
        assert_eq!(probe(&tools(), &three).unwrap().audio_tracks, 3);
        let tracks = Tracks { mic: Some(1), voice: Some(2), extra: vec![] };
        let out = export(&tools(), &three, cache.path(), "v", &edit(Some(1000), Some(3000)), tracks, Quality::Standard, None, |_| {}).unwrap();
        assert_eq!(probe(&tools(), &out).unwrap().audio_tracks, 1);
    }

    fn part(track: u32, start_ms: u64, end_ms: u64, level: f32) -> crate::library::AudioRange {
        crate::library::AudioRange { track, start_ms, end_ms, level }
    }

    #[test]
    fn muted_parts_turn_one_track_down_by_time() {
        let e = Edit { audio: vec![part(1, 1000, 2000, 0.0), part(1, 3000, 3500, 0.25)], ..edit(Some(500), Some(4000)) };
        let joined = export_args(Path::new("i"), Path::new("o"), &e, &MIC, SIZE, None, &[], None).unwrap().join(" ");
        assert!(joined.contains("[0:a:0]volume=1[a0]"), "the game is untouched: {joined}");
        // `-ss` makes the trim start t = 0, so the parts are shifted by it.
        assert!(
            joined.contains(
                "[0:a:1]volume=volume='0.5*max(0,1-1.0000*clip(((t+0.500)-1.000)/0.030,0,1)*clip((2.000-(t+0.500))/0.030,0,1)\
                 -0.7500*clip(((t+0.500)-3.000)/0.030,0,1)*clip((3.500-(t+0.500))/0.030,0,1))':eval=frame[a1]"
            ),
            "{joined}"
        );
        assert!(joined.contains("-c:v copy"), "a muted part doesn't touch the picture: {joined}");
    }

    #[test]
    fn muted_parts_use_the_file_time_with_cuts() {
        let e = Edit { removed: vec![cut(2000, 3000)], audio: vec![part(0, 1000, 1100, 0.5)], ..edit(Some(500), None) };
        let joined = export_args(Path::new("i"), Path::new("o"), &e, &Tracks::default(), SIZE, None, &["-c:v", "libx264"], None).unwrap().join(" ");
        assert!(joined.contains("volume=volume='1*max(0,1-0.5000*clip((t-1.000)/0.030,0,1)*clip((1.100-t)/0.030,0,1))':eval=frame"), "{joined}");
    }

    #[test]
    fn a_part_can_be_turned_up() {
        let e = Edit { audio: vec![part(0, 1000, 1100, 1.5), part(0, 2000, 3000, 1.0)], ..edit(None, None) };
        let joined = export_args(Path::new("i"), Path::new("o"), &e, &Tracks::default(), SIZE, None, &["-c:v", "libx264"], None).unwrap().join(" ");
        // The part at 1.0 changes nothing, so it isn't in the filter.
        assert!(joined.contains("volume=volume='1*max(0,1+0.5000*clip((t-1.000)/0.030,0,1)*clip((1.100-t)/0.030,0,1))':eval=frame"), "{joined}");
    }

    /// The mean loudness (dB) of `path`'s audio from `from_ms` for `len_ms`.
    fn mean_volume(path: &Path, from_ms: u64, len_ms: u64) -> f32 {
        let out = Command::new(&tools().ffmpeg)
            .args(["-nostdin", "-hide_banner", "-ss", &seconds(from_ms), "-t", &seconds(len_ms), "-i"])
            .arg(path)
            .args(["-map", "0:a:0", "-af", "volumedetect", "-f", "null", "-"])
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&out.stderr);
        let line = text.lines().find(|l| l.contains("mean_volume:")).unwrap_or_else(|| panic!("no volume: {text}"));
        line.split("mean_volume:").nth(1).unwrap().trim().trim_end_matches(" dB").parse().unwrap()
    }

    #[test]
    fn a_muted_part_is_silent_in_the_export() {
        let cache = tempfile::tempdir().unwrap();
        // Both tracks muted from 2 s to 3.5 s of the file; the export starts at 1 s.
        let e = Edit { audio: vec![part(0, 2000, 3500, 0.0), part(1, 2000, 3500, 0.0)], ..edit(Some(1000), Some(5000)) };
        let out = export(&tools(), fixture(), cache.path(), "m", &e, MIC, Quality::Standard, None, |_| {}).unwrap();
        let loud = mean_volume(&out, 200, 600);
        let muted = mean_volume(&out, 1200, 1000);
        assert!(loud > -40.0, "before the part: {loud} dB");
        assert!(muted < -80.0, "inside the part: {muted} dB");
        assert!(mean_volume(&out, 2700, 600) > -40.0, "after the part");
    }

    #[test]
    fn a_turned_down_part_is_quieter_with_cuts() {
        let cache = tempfile::tempdir().unwrap();
        // Both tracks at a quarter from 3 s to 5 s; 1–2 s is cut out.
        let e = Edit {
            removed: vec![cut(1000, 2000)],
            audio: vec![part(0, 3000, 5000, 0.25), part(1, 3000, 5000, 0.25)],
            ..edit(None, None)
        };
        let out = export(&tools(), fixture(), cache.path(), "d", &e, Tracks::default(), Quality::Standard, None, |_| {}).unwrap();
        // Export time = file time − 1 s after the cut.
        let normal = mean_volume(&out, 1100, 700);
        let down = mean_volume(&out, 2200, 1500);
        let drop = normal - down;
        assert!((10.0..14.0).contains(&drop), "a quarter is −12 dB, got {drop} ({normal} → {down})");
    }

    // Review Focus 4: a missing input is an error and leaves nothing behind.
    #[test]
    fn missing_input_is_an_error() {
        let cache = tempfile::tempdir().unwrap();
        let r = export(&tools(), &cache.path().join("nope.mp4"), cache.path(), "x", &edit(None, None), MIC, Quality::Standard, None, |_| {});
        assert!(matches!(r, Err(AppError::ToolFailed { .. })));
        assert!(!cache.path().join("exports").join("x.mp4").exists());
    }

    // ---- Meme effects ----

    use crate::effects::{EffectMode, ResolvedEffect, Tint};

    /// Effect files made with ffmpeg: a half-transparent red VP9 overlay, a loud beep, and a
    /// replacement video with its own sound. Made once.
    fn effect_files() -> &'static (tempfile::TempDir, PathBuf, PathBuf, PathBuf) {
        static FILES: std::sync::OnceLock<(tempfile::TempDir, PathBuf, PathBuf, PathBuf)> = std::sync::OnceLock::new();
        FILES.get_or_init(|| {
            let dir = tempfile::tempdir().unwrap();
            let (overlay, sound, video) = (dir.path().join("o.webm"), dir.path().join("s.m4a"), dir.path().join("v.mp4"));
            let run = |args: &[&str], out: &Path| {
                let status = Command::new(&tools().ffmpeg)
                    .args(["-nostdin", "-hide_banner", "-loglevel", "error", "-y"])
                    .args(args)
                    .arg(out)
                    .status()
                    .unwrap();
                assert!(status.success(), "{args:?}");
            };
            run(&["-f", "lavfi", "-i", "color=c=red@0.5:s=160x120:r=30:d=1,format=yuva420p", "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-auto-alt-ref", "0"], &overlay);
            run(&["-f", "lavfi", "-i", "sine=frequency=1000:sample_rate=48000:duration=1", "-af", "volume=4", "-c:a", "aac"], &sound);
            run(&["-f", "lavfi", "-i", "testsrc=size=160x90:rate=25:duration=1", "-f", "lavfi", "-i", "sine=frequency=300:sample_rate=44100:duration=1", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest"], &video);
            (dir, overlay, sound, video)
        })
    }

    fn effect(mode: EffectMode, at_ms: u64, duration_ms: u64) -> ResolvedEffect {
        ResolvedEffect { at_ms, mode, duration_ms, overlay: None, video: None, video_has_audio: true, sound: None, tint: None }
    }

    fn with_effects(e: Edit, effects: Vec<ResolvedEffect>) -> Edit {
        Edit { effects_volume: 1.0, resolved_effects: effects, ..e }
    }

    /// The video frame at `ms` as raw RGB.
    fn frame_at(path: &Path, ms: u64) -> Vec<u8> {
        let out = Command::new(&tools().ffmpeg)
            .args(["-nostdin", "-hide_banner", "-loglevel", "error", "-ss", &seconds(ms), "-i"])
            .arg(path)
            .args(["-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"])
            .output()
            .unwrap();
        assert!(!out.stdout.is_empty());
        out.stdout
    }

    #[test]
    fn output_time_counts_inserted_time() {
        let ins = [(1000, 500), (3000, 2000)];
        assert_eq!(output_time(500, &ins, false), 500);
        assert_eq!(output_time(1000, &ins, false), 1500, "a start at an insert comes after it");
        assert_eq!(output_time(1000, &ins, true), 1000, "an end at an insert stays before it");
        assert_eq!(output_time(4000, &ins, false), 6500);
        let line = "Dialogue: 1,0:00:00.00,0:00:04.00,Default,,0,0,0,,x";
        assert_eq!(shift_ass_line(line, &ins, 4000), "Dialogue: 1,0:00:00.00,0:00:06.50,Default,,0,0,0,,x");
    }

    #[test]
    fn effects_force_an_encode_and_decode_overlays_with_libvpx() {
        let (_, overlay, sound, _) = effect_files();
        let e = with_effects(
            edit(None, None),
            vec![ResolvedEffect { overlay: Some(overlay.clone()), sound: Some(sound.clone()), tint: Some(Tint::Sepia), ..effect(EffectMode::Freeze, 2000, 1000) }],
        );
        assert!(reencodes(&e));
        let joined = export_args(Path::new("in.mp4"), Path::new("o"), &e, &MIC, SIZE, None, &["-c:v", "libx264"], None).unwrap().join(" ");
        assert!(joined.contains(&format!("-c:v libvpx-vp9 -i {}", overlay.display())), "{joined}");
        assert!(joined.contains("colorchannelmixer=.393"), "{joined}");
        assert!(joined.contains("concat=n=3:v=1:a=1"), "{joined}");
        // An effect outside the trim, or in a removed part, isn't in the export.
        let outside = with_effects(edit(Some(3000), None), vec![effect(EffectMode::Freeze, 2000, 1000)]);
        assert!(!reencodes(&outside));
        let removed = with_effects(Edit { removed: vec![cut(1000, 3000)], ..edit(None, None) }, vec![effect(EffectMode::Freeze, 2000, 1000)]);
        assert_eq!(inserted_ms(&removed), 0);
    }

    #[test]
    fn a_freeze_holds_the_frame_and_plays_the_sound() {
        let (_, overlay, sound, _) = effect_files();
        let cache = tempfile::tempdir().unwrap();
        // Muted clip, a 1.5 s freeze at 2 s of the file; the export starts at 1 s.
        let freeze = ResolvedEffect { overlay: Some(overlay.clone()), sound: Some(sound.clone()), tint: Some(Tint::Sepia), ..effect(EffectMode::Freeze, 2000, 1500) };
        let e = with_effects(Edit { game_volume: 0.0, mic_volume: 0.0, ..edit(Some(1000), Some(5000)) }, vec![freeze]);
        let out = export(&tools(), fixture(), cache.path(), "fz", &e, MIC, Quality::Standard, None, |_| {}).unwrap();
        let info = crate::ffmpeg::inspect(&tools(), &out).unwrap();
        assert!((5300..=5800).contains(&info.duration_ms), "4 s kept + 1.5 s frozen: {info:?}");
        // The picture stands still during the freeze, and moves before it.
        // (Encoding blurs a still frame a little differently each time, so "the same" is close.)
        let diff = |a: Vec<u8>, b: Vec<u8>| a.iter().zip(&b).map(|(x, y)| x.abs_diff(*y) as f64).sum::<f64>() / a.len() as f64;
        let still = diff(frame_at(&out, 1200), frame_at(&out, 1800));
        let moving = diff(frame_at(&out, 200), frame_at(&out, 800));
        assert!(still < 3.0 && moving > still * 3.0, "frozen: {still}, moving: {moving}");
        // The beep plays during the freeze (the clip is muted).
        assert!(mean_volume(&out, 1100, 700) > -40.0, "the effect's sound");
        assert!(mean_volume(&out, 3200, 1000) < -60.0, "the muted clip after it");
    }

    #[test]
    fn replace_and_play_effects_with_a_removed_part() {
        let (_, overlay, sound, video) = effect_files();
        let cache = tempfile::tempdir().unwrap();
        let replace = ResolvedEffect { video: Some(video.clone()), ..effect(EffectMode::Replace, 4000, 1000) };
        let play = ResolvedEffect { overlay: Some(overlay.clone()), sound: Some(sound.clone()), ..effect(EffectMode::Play, 500, 1000) };
        let e = with_effects(Edit { game_volume: 0.0, mic_volume: 0.0, removed: vec![cut(1500, 2500)], ..edit(None, None) }, vec![play, replace]);
        let out = export(&tools(), fixture(), cache.path(), "rp", &e, MIC, Quality::Standard, None, |_| {}).unwrap();
        let info = crate::ffmpeg::inspect(&tools(), &out).unwrap();
        assert_eq!((info.width, info.height), (320, 240), "the replacement is fitted to the clip");
        assert!((5800..=6300).contains(&info.duration_ms), "6 s − 1 s cut + 1 s replaced: {info:?}");
        assert!(mean_volume(&out, 600, 700) > -40.0, "the play effect's beep");
        assert!(mean_volume(&out, 2000, 500) < -60.0, "the muted clip");
        assert!(mean_volume(&out, 3100, 700) > -40.0, "the replacement's own sound");
        // The overlay tints the picture red while it plays.
        let (before, during) = (frame_at(&out, 1700), frame_at(&out, 900));
        let red = |f: &[u8]| f.chunks(3).map(|p| p[0] as i64 - p[2] as i64).sum::<i64>();
        assert!(red(&during) > red(&before), "red overlay");
    }

}
