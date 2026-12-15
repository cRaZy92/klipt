//! Meme effects ("To be continued", vine boom…): the server's effects pack, downloaded on request
//! and unpacked to `<app data>/effects/<hash>/`, and what the editor and the export need from it.
//!
//! The pack is one zip: `effects.json` plus a folder per effect. Its SHA-256 is its identity. The
//! effects are copyrighted originals, so they only ever come from the user's own server.

use std::collections::HashSet;
use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};

use crate::errors::{AppError, Result};
use crate::library::EffectAt;
use crate::state::AppState;

/// The folder under the app's data folder.
pub const DIR: &str = "effects";
/// Names the unpacked pack in use (its hash).
const CURRENT: &str = "current";
/// Download progress, `{ done, total }` in bytes.
pub const PROGRESS_EVENT: &str = "effects-progress";
/// The most effects a clip can have.
pub const MAX_EFFECTS: usize = 100;
/// The biggest pack (the server's limit too).
const MAX_PACK_BYTES: u64 = 1024 * 1024 * 1024;

/// What the clip does while the effect plays.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EffectMode {
    /// Keeps playing; the effect is drawn and heard over it.
    Play,
    /// Freezes on the frame at the effect's moment for its length.
    Freeze,
    /// Is replaced by the effect's own video for its length.
    Replace,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Tint {
    Sepia,
}

/// One effect, as the pack's `effects.json` describes it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectDef {
    pub id: String,
    pub name: String,
    pub clip: EffectMode,
    pub duration_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overlay: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub video: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sound: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thumb: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tint: Option<Tint>,
}

impl EffectDef {
    /// How much longer the export gets: freezes and replacements pause the clip.
    pub fn added_ms(&self) -> u64 {
        if self.clip == EffectMode::Play {
            0
        } else {
            self.duration_ms
        }
    }
}

#[derive(Debug, Deserialize)]
struct Manifest {
    version: u32,
    effects: Vec<EffectDef>,
}

/// An effect placed in a clip, with its files found in the pack: what the export draws.
#[derive(Debug, Clone, PartialEq)]
pub struct ResolvedEffect {
    /// Where it is, in the file's time.
    pub at_ms: u64,
    pub mode: EffectMode,
    pub duration_ms: u64,
    pub overlay: Option<PathBuf>,
    pub video: Option<PathBuf>,
    /// Whether `video` has sound (looked up by the export; assumed until then).
    pub video_has_audio: bool,
    pub sound: Option<PathBuf>,
    pub tint: Option<Tint>,
}

/// The pack unpacked on this PC.
#[derive(Debug, Clone, PartialEq)]
pub struct Pack {
    pub hash: String,
    pub dir: PathBuf,
    pub effects: Vec<EffectDef>,
}

fn effects_root(data_dir: &Path) -> PathBuf {
    data_dir.join(DIR)
}

fn valid_hash(hash: &str) -> bool {
    hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && !id.starts_with('-')
}

fn valid_file(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 100
        && !name.starts_with('.')
        && !name.contains("..")
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
}

impl Pack {
    /// The pack in use, or None when none was downloaded (or it's damaged).
    pub fn load(data_dir: &Path) -> Option<Pack> {
        let root = effects_root(data_dir);
        let hash = fs::read_to_string(root.join(CURRENT)).ok()?.trim().to_string();
        if !valid_hash(&hash) {
            return None;
        }
        let dir = root.join(&hash);
        let effects = read_manifest(&dir).ok()?;
        Some(Pack { hash, dir, effects })
    }

    pub fn get(&self, id: &str) -> Option<&EffectDef> {
        self.effects.iter().find(|e| e.id == id)
    }

    pub fn file(&self, def: &EffectDef, name: &str) -> PathBuf {
        self.dir.join(&def.id).join(name)
    }

    /// `placed` with their files, sorted by time. Effects the pack doesn't have are left out
    /// ("Effect missing" in the editor): the export still works without them.
    pub fn resolve(&self, placed: &[EffectAt]) -> Vec<ResolvedEffect> {
        let mut out: Vec<ResolvedEffect> = placed
            .iter()
            .filter_map(|p| {
                let def = self.get(&p.effect_id)?;
                let path = |f: &Option<String>| f.as_ref().map(|f| self.file(def, f));
                Some(ResolvedEffect {
                    at_ms: p.at_ms,
                    mode: def.clip,
                    duration_ms: def.duration_ms,
                    overlay: path(&def.overlay),
                    video: path(&def.video),
                    video_has_audio: true,
                    sound: path(&def.sound),
                    tint: def.tint.filter(|_| def.clip == EffectMode::Freeze),
                })
            })
            .collect();
        out.sort_by_key(|e| e.at_ms);
        out
    }
}

/// Reads and checks `effects.json` in an unpacked pack: every file it names must be there.
fn read_manifest(dir: &Path) -> Result<Vec<EffectDef>> {
    let bad = |why: String| AppError::InvalidInput(format!("effects pack: {why}"));
    let text = fs::read(dir.join("effects.json")).map_err(|e| bad(format!("effects.json: {e}")))?;
    let m: Manifest = serde_json::from_slice(&text).map_err(|e| bad(format!("effects.json: {e}")))?;
    if m.version != 1 {
        return Err(bad(format!("version {} is not supported", m.version)));
    }
    let mut seen = HashSet::new();
    for e in &m.effects {
        if !valid_id(&e.id) || !seen.insert(e.id.clone()) {
            return Err(bad(format!("bad or repeated id {:?}", e.id)));
        }
        if !(100..=60_000).contains(&e.duration_ms) {
            return Err(bad(format!("{}: bad length", e.id)));
        }
        if e.clip == EffectMode::Replace && e.video.is_none() {
            return Err(bad(format!("{}: a replace effect needs a video", e.id)));
        }
        for f in [&e.overlay, &e.video, &e.sound, &e.thumb].into_iter().flatten() {
            if !valid_file(f) || !dir.join(&e.id).join(f).is_file() {
                return Err(bad(format!("{}/{f} is missing", e.id)));
            }
        }
    }
    Ok(m.effects)
}

/// Checks the effects of a clip `duration_ms` long: known-looking ids, inside the file, sorted.
/// Effects the pack doesn't have are allowed (they show as missing).
pub fn validate(effects: &[EffectAt], duration_ms: u64) -> Result<()> {
    let bad = |why: &str| Err(AppError::InvalidInput(format!("effects: {why}")));
    if effects.len() > MAX_EFFECTS {
        return bad("too many");
    }
    let mut at = 0;
    for e in effects {
        if !valid_id(&e.effect_id) {
            return bad("a bad effect id");
        }
        if e.at_ms < at {
            return bad("out of order");
        }
        if e.at_ms > duration_ms {
            return bad("an effect is after the clip");
        }
        at = e.at_ms;
    }
    Ok(())
}

// ---- The zip ----

struct ZipEntry {
    name: String,
    method: u16,
    compressed: u64,
    size: u64,
    offset: u64,
}

fn read_u16(b: &[u8], at: usize) -> u16 {
    u16::from_le_bytes([b[at], b[at + 1]])
}

fn read_u32(b: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]])
}

/// A name that stays inside the folder it's unpacked to.
fn safe_name(name: &str) -> bool {
    if name.is_empty() || name.len() > 255 || name.starts_with('/') || name.contains('\\') || name.contains('\0') || name.contains(':') {
        return false;
    }
    let parts: Vec<&str> = name.split('/').collect();
    parts.iter().enumerate().all(|(i, p)| *p != ".." && *p != "." && (!p.is_empty() || i == parts.len() - 1))
}

fn zip_entries(file: &mut fs::File) -> Result<Vec<ZipEntry>> {
    let bad = |why: &str| AppError::InvalidInput(format!("effects pack: {why}"));
    let size = file.metadata()?.len();
    if size < 22 {
        return Err(bad("not a zip"));
    }
    let tail_len = size.min(22 + 0xffff);
    let mut tail = vec![0; tail_len as usize];
    file.seek(SeekFrom::Start(size - tail_len))?;
    file.read_exact(&mut tail)?;
    let at = (0..=tail.len() - 22).rev().find(|&i| read_u32(&tail, i) == 0x0605_4b50).ok_or_else(|| bad("not a zip"))?;
    let count = read_u16(&tail, at + 10) as usize;
    let dir_size = read_u32(&tail, at + 12) as u64;
    let dir_offset = read_u32(&tail, at + 16) as u64;
    if dir_offset + dir_size > size {
        return Err(bad("the zip is cut short"));
    }
    let mut dir = vec![0; dir_size as usize];
    file.seek(SeekFrom::Start(dir_offset))?;
    file.read_exact(&mut dir)?;
    let mut entries = Vec::with_capacity(count);
    let mut p = 0;
    for _ in 0..count {
        if p + 46 > dir.len() || read_u32(&dir, p) != 0x0201_4b50 {
            return Err(bad("bad central directory"));
        }
        let name_len = read_u16(&dir, p + 28) as usize;
        let extra_len = read_u16(&dir, p + 30) as usize;
        let comment_len = read_u16(&dir, p + 32) as usize;
        if p + 46 + name_len > dir.len() {
            return Err(bad("bad central directory"));
        }
        let name = String::from_utf8_lossy(&dir[p + 46..p + 46 + name_len]).into_owned();
        entries.push(ZipEntry {
            name,
            method: read_u16(&dir, p + 10),
            compressed: read_u32(&dir, p + 20) as u64,
            size: read_u32(&dir, p + 24) as u64,
            offset: read_u32(&dir, p + 42) as u64,
        });
        p += 46 + name_len + extra_len + comment_len;
    }
    Ok(entries)
}

/// Unpacks the zip at `zip` into `dest` (a new folder), refusing names that leave it.
pub fn unpack(zip: &Path, dest: &Path) -> Result<()> {
    let bad = |why: String| AppError::InvalidInput(format!("effects pack: {why}"));
    let mut file = fs::File::open(zip)?;
    let entries = zip_entries(&mut file)?;
    fs::create_dir_all(dest)?;
    for e in &entries {
        if !safe_name(&e.name) {
            return Err(bad(format!("unsafe path {}", e.name)));
        }
        let out = dest.join(&e.name);
        if e.name.ends_with('/') {
            fs::create_dir_all(&out)?;
            continue;
        }
        if let Some(parent) = out.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut head = [0u8; 30];
        file.seek(SeekFrom::Start(e.offset))?;
        file.read_exact(&mut head)?;
        if read_u32(&head, 0) != 0x0403_4b50 {
            return Err(bad(format!("{}: bad local header", e.name)));
        }
        let start = e.offset + 30 + read_u16(&head, 26) as u64 + read_u16(&head, 28) as u64;
        file.seek(SeekFrom::Start(start))?;
        let raw = (&mut file).take(e.compressed);
        let mut writer = fs::File::create(&out)?;
        let written = match e.method {
            0 => std::io::copy(&mut raw.take(e.compressed), &mut writer)?,
            8 => std::io::copy(&mut flate2::read::DeflateDecoder::new(raw).take(e.size + 1), &mut writer)?,
            m => return Err(bad(format!("{}: compression {m} is not supported", e.name))),
        };
        if written != e.size {
            return Err(bad(format!("{} is damaged", e.name)));
        }
    }
    Ok(())
}

/// The SHA-256 of a file, as lower-case hex.
pub fn sha256_file(path: &Path) -> Result<String> {
    let mut file = fs::File::open(path)?;
    let mut hash = Sha256::new();
    let mut buf = vec![0; 1 << 16];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
    }
    Ok(hash.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

/// Makes the downloaded zip at `zip` (whose hash is `hash`) the pack in use: unpacks it, checks
/// it, points `current` at it, and deletes older packs and the zip.
pub fn install(data_dir: &Path, zip: &Path, hash: &str) -> Result<Pack> {
    if !valid_hash(hash) {
        return Err(AppError::InvalidInput("effects pack: bad hash".into()));
    }
    let root = effects_root(data_dir);
    let staging = root.join(format!("{hash}.unpacking"));
    let _ = fs::remove_dir_all(&staging);
    let unpacked = unpack(zip, &staging).and_then(|_| read_manifest(&staging));
    if let Err(e) = unpacked {
        let _ = fs::remove_dir_all(&staging);
        return Err(e);
    }
    let dir = root.join(hash);
    let _ = fs::remove_dir_all(&dir);
    fs::rename(&staging, &dir)?;
    let tmp = root.join(format!("{CURRENT}.tmp"));
    fs::write(&tmp, hash)?;
    fs::rename(&tmp, root.join(CURRENT))?;
    let _ = fs::remove_file(zip);
    clean_except(&root, Some(hash));
    Pack::load(data_dir).ok_or_else(|| AppError::Internal("the effects pack didn't load after unpacking".into()))
}

/// Deletes everything in the effects folder but the pack `keep` (and `current`).
fn clean_except(root: &Path, keep: Option<&str>) {
    let Ok(entries) = fs::read_dir(root) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name == CURRENT || Some(name.as_str()) == keep {
            continue;
        }
        let path = entry.path();
        let gone = if path.is_dir() { fs::remove_dir_all(&path) } else { fs::remove_file(&path) };
        if let Err(e) = gone {
            crate::elog!("klipt: can't delete {}: {e}", path.display());
        }
    }
}

/// Settings → "Remove downloaded effects".
pub fn remove_local(data_dir: &Path) -> Result<()> {
    let root = effects_root(data_dir);
    if root.exists() {
        fs::remove_dir_all(&root)?;
    }
    Ok(())
}

// ---- Talking to the server ----

/// `GET /api/effects`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerPack {
    pub hash: String,
    pub size: u64,
    pub count: u64,
    #[serde(default)]
    pub uploaded_at: Option<String>,
}

/// One effect for the editor: its settings and its files as URLs the window can load.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectView {
    #[serde(flatten)]
    pub def: EffectDef,
    pub overlay_url: Option<String>,
    pub video_url: Option<String>,
    pub sound_url: Option<String>,
    pub thumb_url: Option<String>,
}

/// What the editor needs to know about effects.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectsStatus {
    /// The server's pack; None when it has none, is too old to know effects, or can't be reached.
    pub server: Option<ServerPack>,
    /// The server couldn't be asked (offline, logged out): a downloaded pack is still used.
    pub offline: bool,
    pub local_hash: Option<String>,
    pub effects: Vec<EffectView>,
    pub downloading: bool,
}

static DOWNLOADING: AtomicBool = AtomicBool::new(false);

fn data_dir(app: &AppHandle) -> PathBuf {
    app.state::<AppState>().data_dir.clone()
}

/// The server's pack: Ok(None) for "no pack" (204) and for an older server (404).
async fn server_pack(app: &AppHandle) -> Result<Option<ServerPack>> {
    let (saved, client, data_dir) = crate::server_clips::login(app, Duration::from_secs(15))?;
    let resp = client
        .http
        .get(client.url("/api/effects"))
        .bearer_auth(&saved.token)
        .send()
        .await
        .map_err(|e| AppError::Network(e.without_url().to_string()))?;
    match resp.status().as_u16() {
        204 | 404 => Ok(None),
        200 => {
            let pack: ServerPack = resp.json().await.map_err(|e| AppError::Network(e.without_url().to_string()))?;
            if !valid_hash(&pack.hash) {
                return Err(AppError::Internal("the server sent a bad effects pack hash".into()));
            }
            Ok(Some(pack))
        }
        401 => Err(crate::server_clips::failed(&data_dir, &saved, crate::upload::ApiError::Unauthorized)),
        s => Err(AppError::Network(format!("the server answered {s}"))),
    }
}

fn local_status(app: &AppHandle) -> (Option<String>, Vec<EffectView>) {
    let Some(pack) = Pack::load(&data_dir(app)) else { return (None, Vec::new()) };
    let media = app.state::<crate::media_server::MediaServer>();
    let effects = pack
        .effects
        .iter()
        .map(|def| {
            let url = |f: &Option<String>| f.as_ref().map(|f| media.url_for(&pack.file(def, f)));
            EffectView {
                overlay_url: url(&def.overlay),
                video_url: url(&def.video),
                sound_url: url(&def.sound),
                thumb_url: url(&def.thumb),
                def: def.clone(),
            }
        })
        .collect();
    (Some(pack.hash), effects)
}

/// The server's pack and the downloaded one.
#[tauri::command]
pub async fn effects_status(app: AppHandle) -> Result<EffectsStatus> {
    let (server, offline) = match server_pack(&app).await {
        Ok(server) => (server, false),
        Err(e) => {
            crate::elog!("klipt: can't ask the server about effects: {e}");
            (None, true)
        }
    };
    let (local_hash, effects) = local_status(&app);
    Ok(EffectsStatus { server, offline, local_hash, effects, downloading: DOWNLOADING.load(Ordering::SeqCst) })
}

#[derive(Clone, Serialize)]
struct Progress {
    done: u64,
    total: u64,
}

/// Downloads the server's pack (resuming an interrupted download) and unpacks it. Reports
/// `effects-progress`; returns the new status.
#[tauri::command]
pub async fn download_effects(app: AppHandle) -> Result<EffectsStatus> {
    if DOWNLOADING.swap(true, Ordering::SeqCst) {
        return Err(AppError::Refused(crate::i18n::t("effects.alreadyDownloading")));
    }
    let result = download(&app).await;
    DOWNLOADING.store(false, Ordering::SeqCst);
    if let Err(e) = &result {
        crate::elog!("klipt: downloading the effects pack failed: {e}");
    }
    result?;
    effects_status(app).await
}

async fn download(app: &AppHandle) -> Result<()> {
    let pack = server_pack(app).await?.ok_or_else(|| AppError::Refused(crate::i18n::t("effects.noPack")))?;
    if pack.size > MAX_PACK_BYTES {
        return Err(AppError::InvalidInput("effects pack: too big".into()));
    }
    let data_dir = data_dir(app);
    if Pack::load(&data_dir).is_some_and(|p| p.hash == pack.hash) {
        return Ok(());
    }
    let root = effects_root(&data_dir);
    fs::create_dir_all(&root)?;
    let part = root.join(format!("{}.zip.part", pack.hash));
    let (saved, _, _) = crate::server_clips::login(app, Duration::from_secs(15))?;
    let client = crate::upload::ApiClient::for_long_download(&saved.server_url, Duration::from_secs(60))?;
    let mut have = fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
    if have > pack.size {
        fs::remove_file(&part)?;
        have = 0;
    }
    if have < pack.size {
        let mut req = client.http.get(client.url("/api/effects/pack.zip")).bearer_auth(&saved.token);
        if have > 0 {
            req = req.header("range", format!("bytes={have}-"));
        }
        let mut resp = req.send().await.map_err(|e| AppError::Network(e.without_url().to_string()))?;
        let mut file = match resp.status().as_u16() {
            206 => fs::OpenOptions::new().append(true).open(&part)?,
            200 => {
                have = 0;
                fs::File::create(&part)?
            }
            s => return Err(AppError::Network(format!("the server answered {s}"))),
        };
        let mut last = std::time::Instant::now();
        while let Some(chunk) = resp.chunk().await.map_err(|e| AppError::Network(e.without_url().to_string()))? {
            file.write_all(&chunk)?;
            have += chunk.len() as u64;
            if have > pack.size {
                drop(file);
                let _ = fs::remove_file(&part);
                return Err(AppError::Network("the effects pack changed while downloading".into()));
            }
            if last.elapsed() > Duration::from_millis(200) {
                last = std::time::Instant::now();
                let _ = app.emit(PROGRESS_EVENT, Progress { done: have, total: pack.size });
            }
        }
        file.sync_all()?;
    }
    let _ = app.emit(PROGRESS_EVENT, Progress { done: have, total: pack.size });
    let (hash, part2, data2) = (pack.hash.clone(), part.clone(), data_dir.clone());
    tauri::async_runtime::spawn_blocking(move || -> Result<()> {
        let got = sha256_file(&part2)?;
        if got != hash {
            // A pack replaced on the server meanwhile: start over next time.
            let _ = fs::remove_file(&part2);
            return Err(AppError::Network("the effects pack didn't arrive whole; try again".into()));
        }
        install(&data2, &part2, &hash).map(|_| ())
    })
    .await
    .map_err(|e| AppError::Internal(format!("unpacking failed: {e}")))?
}

/// Settings → "Remove downloaded effects".
#[tauri::command]
pub async fn remove_downloaded_effects(app: AppHandle) -> Result<()> {
    if DOWNLOADING.load(Ordering::SeqCst) {
        return Err(AppError::Refused(crate::i18n::t("effects.alreadyDownloading")));
    }
    remove_local(&data_dir(&app))
}

/// Admin: uploads the zip at `path` as the server's effects pack (replacing any earlier one).
#[tauri::command]
pub async fn upload_effects_pack(app: AppHandle, path: PathBuf) -> Result<ServerPack> {
    let (saved, _, data_dir) = crate::server_clips::login(&app, Duration::from_secs(15))?;
    let client = crate::upload::ApiClient::for_long_download(&saved.server_url, Duration::from_secs(120))?;
    let file = tokio::fs::File::open(&path).await?;
    let size = file.metadata().await?.len();
    if size > MAX_PACK_BYTES {
        return Err(AppError::Refused(crate::i18n::t("effects.packTooBig")));
    }
    let stream = futures_util::stream::unfold(file, |mut file| async move {
        use tokio::io::AsyncReadExt;
        let mut buf = vec![0; 1 << 16];
        match file.read(&mut buf).await {
            Ok(0) => None,
            Ok(n) => {
                buf.truncate(n);
                Some((Ok::<_, std::io::Error>(bytes::Bytes::from(buf)), file))
            }
            Err(e) => Some((Err(e), file)),
        }
    });
    let resp = client
        .http
        .put(client.url("/api/admin/effects"))
        .bearer_auth(&saved.token)
        .header("content-type", "application/zip")
        .header("content-length", size)
        .body(reqwest::Body::wrap_stream(stream))
        .send()
        .await
        .map_err(|e| AppError::Network(e.without_url().to_string()))?;
    if resp.status().is_success() {
        return resp.json().await.map_err(|e| AppError::Network(e.without_url().to_string()));
    }
    let status = resp.status().as_u16();
    if status == 401 {
        return Err(crate::server_clips::failed(&data_dir, &saved, crate::upload::ApiError::Unauthorized));
    }
    let message = resp.json::<serde_json::Value>().await.ok().and_then(|v| v["message"].as_str().map(String::from));
    Err(AppError::Refused(message.unwrap_or_else(|| format!("the server answered {status}"))))
}

/// Admin: removes the server's effects pack.
#[tauri::command]
pub async fn remove_effects_pack(app: AppHandle) -> Result<()> {
    let (saved, client, data_dir) = crate::server_clips::login(&app, Duration::from_secs(15))?;
    let resp = client
        .http
        .delete(client.url("/api/admin/effects"))
        .bearer_auth(&saved.token)
        .send()
        .await
        .map_err(|e| AppError::Network(e.without_url().to_string()))?;
    match resp.status().as_u16() {
        200..=299 => Ok(()),
        401 => Err(crate::server_clips::failed(&data_dir, &saved, crate::upload::ApiError::Unauthorized)),
        s => Err(AppError::Network(format!("the server answered {s}"))),
    }
}

/// The server's pack for the admin pages (None without one).
#[tauri::command]
pub async fn server_effects_pack(app: AppHandle) -> Result<Option<ServerPack>> {
    server_pack(&app).await
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// A zip with every file stored.
    pub fn zip(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut out = Vec::new();
        let mut central = Vec::new();
        for (name, data) in files {
            let offset = out.len() as u32;
            let crc = crc32(data);
            let mut local = vec![0u8; 30];
            local[0..4].copy_from_slice(&0x0403_4b50u32.to_le_bytes());
            local[14..18].copy_from_slice(&crc.to_le_bytes());
            local[18..22].copy_from_slice(&(data.len() as u32).to_le_bytes());
            local[22..26].copy_from_slice(&(data.len() as u32).to_le_bytes());
            local[26..28].copy_from_slice(&(name.len() as u16).to_le_bytes());
            out.extend(local);
            out.extend(name.as_bytes());
            out.extend(*data);
            let mut dir = vec![0u8; 46];
            dir[0..4].copy_from_slice(&0x0201_4b50u32.to_le_bytes());
            dir[16..20].copy_from_slice(&crc.to_le_bytes());
            dir[20..24].copy_from_slice(&(data.len() as u32).to_le_bytes());
            dir[24..28].copy_from_slice(&(data.len() as u32).to_le_bytes());
            dir[28..30].copy_from_slice(&(name.len() as u16).to_le_bytes());
            dir[42..46].copy_from_slice(&offset.to_le_bytes());
            central.extend(dir);
            central.extend(name.as_bytes());
        }
        let dir_offset = out.len() as u32;
        out.extend(&central);
        let mut end = vec![0u8; 22];
        end[0..4].copy_from_slice(&0x0605_4b50u32.to_le_bytes());
        end[8..10].copy_from_slice(&(files.len() as u16).to_le_bytes());
        end[10..12].copy_from_slice(&(files.len() as u16).to_le_bytes());
        end[12..16].copy_from_slice(&(central.len() as u32).to_le_bytes());
        end[16..20].copy_from_slice(&dir_offset.to_le_bytes());
        out.extend(end);
        out
    }

    fn crc32(data: &[u8]) -> u32 {
        let mut crc = !0u32;
        for b in data {
            crc ^= *b as u32;
            for _ in 0..8 {
                crc = if crc & 1 == 1 { (crc >> 1) ^ 0xEDB8_8320 } else { crc >> 1 };
            }
        }
        !crc
    }

    const MANIFEST: &str = r#"{"version":1,"effects":[
        {"id":"tbc","name":"To be continued","clip":"freeze","durationMs":3000,"overlay":"o.webm","sound":"s.m4a","tint":"sepia"},
        {"id":"boom","name":"Boom","clip":"play","durationMs":800,"sound":"s.m4a"}]}"#;

    fn good_zip() -> Vec<u8> {
        zip(&[("effects.json", MANIFEST.as_bytes()), ("tbc/o.webm", b"webm"), ("tbc/s.m4a", b"aac"), ("boom/s.m4a", b"boom")])
    }

    #[test]
    fn installs_a_pack_and_resolves_effects() {
        let dir = tempfile::tempdir().unwrap();
        let zip_path = dir.path().join("p.zip");
        fs::write(&zip_path, good_zip()).unwrap();
        let hash = sha256_file(&zip_path).unwrap();
        let pack = install(dir.path(), &zip_path, &hash).unwrap();
        assert_eq!(pack.effects.len(), 2);
        assert!(!zip_path.exists(), "the zip is deleted once unpacked");
        assert_eq!(Pack::load(dir.path()).unwrap(), pack);
        let placed = vec![
            EffectAt { effect_id: "boom".into(), at_ms: 2000 },
            EffectAt { effect_id: "gone".into(), at_ms: 2500 },
            EffectAt { effect_id: "tbc".into(), at_ms: 1000 },
        ];
        let got = pack.resolve(&placed);
        assert_eq!(got.len(), 2, "a missing effect is left out");
        assert_eq!(got[0].mode, EffectMode::Freeze);
        assert_eq!(got[0].tint, Some(Tint::Sepia));
        assert_eq!(fs::read(got[0].overlay.as_ref().unwrap()).unwrap(), b"webm");
        assert_eq!(got[1].at_ms, 2000);
        assert_eq!(got[1].overlay, None);
        remove_local(dir.path()).unwrap();
        assert!(Pack::load(dir.path()).is_none());
    }

    #[test]
    fn a_newer_pack_replaces_the_old_one() {
        let dir = tempfile::tempdir().unwrap();
        let zip_path = dir.path().join("p.zip");
        fs::write(&zip_path, good_zip()).unwrap();
        let first = sha256_file(&zip_path).unwrap();
        install(dir.path(), &zip_path, &first).unwrap();
        let only_boom = r#"{"version":1,"effects":[{"id":"boom","name":"Boom","clip":"play","durationMs":800,"sound":"s.m4a"}]}"#;
        fs::write(&zip_path, zip(&[("effects.json", only_boom.as_bytes()), ("boom/s.m4a", b"b2")])).unwrap();
        let second = sha256_file(&zip_path).unwrap();
        let pack = install(dir.path(), &zip_path, &second).unwrap();
        assert_eq!(pack.effects.len(), 1);
        assert!(!dir.path().join(DIR).join(&first).exists(), "the old pack is deleted");
    }

    #[test]
    fn refuses_unsafe_or_incomplete_packs() {
        let dir = tempfile::tempdir().unwrap();
        let zip_path = dir.path().join("p.zip");
        let bad: Vec<Vec<u8>> = vec![
            b"nope".to_vec(),
            zip(&[("effects.json", MANIFEST.as_bytes()), ("../evil", b"x")]),
            zip(&[("effects.json", MANIFEST.as_bytes())]),
            zip(&[("effects.json", b"{")]),
        ];
        for body in bad {
            fs::write(&zip_path, body).unwrap();
            let hash = sha256_file(&zip_path).unwrap();
            assert!(install(dir.path(), &zip_path, &hash).is_err());
            assert!(!dir.path().join("evil").exists());
            assert!(Pack::load(dir.path()).is_none());
        }
    }

    #[test]
    fn unpacks_deflated_files() {
        use flate2::write::DeflateEncoder;
        let data = b"hello hello hello hello".repeat(50);
        let mut enc = DeflateEncoder::new(Vec::new(), flate2::Compression::default());
        enc.write_all(&data).unwrap();
        let packed = enc.finish().unwrap();
        // A stored zip, then the entry patched to deflate.
        let mut z = zip(&[("a.txt", &packed)]);
        z[8] = 8; // local header method
        z[22..26].copy_from_slice(&(data.len() as u32).to_le_bytes());
        let central = z.len() - 22 - 46 - 5;
        z[central + 10] = 8;
        z[central + 24..central + 28].copy_from_slice(&(data.len() as u32).to_le_bytes());
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("z.zip");
        fs::write(&path, z).unwrap();
        unpack(&path, &dir.path().join("out")).unwrap();
        assert_eq!(fs::read(dir.path().join("out/a.txt")).unwrap(), data);
    }

    #[test]
    fn effects_are_checked() {
        let e = |id: &str, at_ms| EffectAt { effect_id: id.into(), at_ms };
        assert!(validate(&[e("a", 0), e("b", 0), e("c", 5000)], 5000).is_ok());
        assert!(validate(&[e("a", 2000), e("b", 1000)], 5000).is_err());
        assert!(validate(&[e("a", 6000)], 5000).is_err());
        assert!(validate(&[e("../x", 0)], 5000).is_err());
        assert!(safe_name("a/b.webm") && safe_name("a/"));
        assert!(!safe_name("../a") && !safe_name("/a") && !safe_name("a\\b") && !safe_name("C:x") && !safe_name("a//b"));
    }
}
