use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::OnceLock;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

fn new_hidden_tokio_cmd(program: &str) -> Command {
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd
}

fn new_hidden_std_cmd(program: &str) -> std::process::Command {
    let mut cmd = std::process::Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

static BEST_ENCODER: OnceLock<Vec<String>> = OnceLock::new();

fn detect_best_h264_encoder() -> &'static [String] {
    BEST_ENCODER.get_or_init(|| {
        let ffmpeg = find_binary("ffmpeg");
        let candidates: &[(&str, &[&str])] = &[
            ("h264_nvenc", &["-c:v", "h264_nvenc", "-preset", "p4", "-cq", "21", "-rc", "vbr"]),
            ("h264_qsv", &["-c:v", "h264_qsv", "-preset", "veryfast", "-global_quality", "22"]),
            ("h264_amf", &["-c:v", "h264_amf", "-quality", "speed"]),
        ];

        for (enc, flags) in candidates {
            let ok = new_hidden_std_cmd(&ffmpeg)
                .args(["-y", "-f", "lavfi", "-i", "color=c=black:s=256x256:d=0.1", "-c:v", enc, "-f", "null", "-"])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            if ok {
                return flags.iter().map(|s| s.to_string()).collect();
            }
        }

        vec![
            "-c:v".to_string(),
            "libx264".to_string(),
            "-preset".to_string(),
            "superfast".to_string(),
            "-crf".to_string(),
            "21".to_string(),
            "-threads".to_string(),
            "0".to_string(),
        ]
    })
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct MediaMetadata {
    pub path: String,
    pub name: String,
    pub duration: f64,
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub has_video: bool,
    pub has_audio: bool,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SubtitleSegment {
    pub id: String,
    pub start: f64,
    pub end: f64,
    pub text: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct VideoClipExport {
    pub path: String,
    #[serde(default = "default_media_type")]
    pub media_type: String,
    pub start_time: f64,
    pub end_time: f64,
    pub timeline_start: f64,
    pub track_index: usize,
    #[serde(default = "default_speed")]
    pub speed: f64,
    pub volume: f64,
    pub muted: bool,
    pub has_audio: bool,
    pub crop_x: f64,
    pub crop_y: f64,
    pub zoom: f64,
    #[serde(default)]
    pub flip_h: bool,
    #[serde(default)]
    pub flip_v: bool,
    #[serde(default)]
    pub bg_remove_enabled: bool,
    #[serde(default = "default_bg_color")]
    pub bg_remove_color: String,
    #[serde(default = "default_bg_sim")]
    pub bg_remove_similarity: f64,
    #[serde(default = "default_bg_blend")]
    pub bg_remove_blend: f64,
}

fn default_media_type() -> String {
    "video".to_string()
}
fn default_speed() -> f64 {
    1.0
}
fn default_bg_color() -> String {
    "#00ff00".to_string()
}
fn default_bg_sim() -> f64 {
    0.18
}
fn default_bg_blend() -> f64 {
    0.05
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct AudioClipExport {
    pub path: String,
    pub start_time: f64,
    pub end_time: f64,
    pub timeline_start: f64,
    pub volume: f64,
    pub muted: bool,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ExportRequest {
    pub video_clips: Vec<VideoClipExport>,
    pub audio_clips: Vec<AudioClipExport>,
    #[serde(default)]
    pub subtitles: Vec<SubtitleSegment>,
    #[serde(default)]
    pub burn_subtitles: bool,
    pub aspect_ratio: String,
    #[serde(default = "default_custom_w")]
    pub custom_aspect_w: u32,
    #[serde(default = "default_custom_h")]
    pub custom_aspect_h: u32,
    pub resolution: String,
    #[serde(default = "default_fps")]
    pub fps: u32,
    pub fit_mode: String,
    pub video_volume: f64,
    pub video_muted: bool,
    pub output_path: String,
}

fn default_custom_w() -> u32 {
    16
}
fn default_custom_h() -> u32 {
    10
}
fn default_fps() -> u32 {
    30
}

#[derive(Debug, Serialize, Clone)]
pub struct ExportProgress {
    pub percent: f64,
    pub status: String,
}

fn find_binary(name: &str) -> String {
    let exe_name = if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_string()
    };

    if cfg!(windows) {
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            let winget_link = PathBuf::from(&local_app_data)
                .join("Microsoft")
                .join("WinGet")
                .join("Links")
                .join(&exe_name);
            if winget_link.exists() {
                return winget_link.to_string_lossy().to_string();
            }
            let packages_dir = PathBuf::from(&local_app_data)
                .join("Microsoft")
                .join("WinGet")
                .join("Packages");
            if let Ok(entries) = std::fs::read_dir(&packages_dir) {
                for entry in entries.flatten() {
                    let p = entry.path();
                    if entry.file_name().to_string_lossy().contains("FFmpeg") {
                        if let Ok(sub) = std::fs::read_dir(&p) {
                            for s in sub.flatten() {
                                let bin = s.path().join("bin").join(&exe_name);
                                if bin.exists() {
                                    return bin.to_string_lossy().to_string();
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    exe_name
}

fn escape_ffmpeg_path(p: &str) -> String {
    let norm = p.replace('\\', "/").replace(':', "\\:");
    format!("'{norm}'")
}

pub fn check_ffmpeg_available() -> bool {
    let bin = find_binary("ffmpeg");
    new_hidden_std_cmd(&bin)
        .arg("-version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

pub async fn probe_media(path: String) -> Result<MediaMetadata, String> {
    let ffprobe = find_binary("ffprobe");
    let output = new_hidden_tokio_cmd(&ffprobe)
        .args([
            "-v",
            "quiet",
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
            &path,
        ])
        .output()
        .await
        .map_err(|e| format!("Falha ao executar ffprobe: {e}"))?;

    if !output.status.success() {
        return Err("Não foi possível ler os metadados do arquivo de mídia.".to_string());
    }

    let json: serde_json::Value = serde_json::from_slice(&output.stdout)
        .map_err(|e| format!("Erro ao interpretar JSON do ffprobe: {e}"))?;

    let duration = json["format"]["duration"]
        .as_str()
        .and_then(|s| s.parse::<f64>().ok())
        .unwrap_or(0.0);

    let mut width = 0u32;
    let mut height = 0u32;
    let mut fps = 30.0f64;
    let mut has_video = false;
    let mut has_audio = false;

    if let Some(streams) = json["streams"].as_array() {
        for stream in streams {
            match stream["codec_type"].as_str() {
                Some("video") if !has_video => {
                    has_video = true;
                    width = stream["width"].as_u64().unwrap_or(0) as u32;
                    height = stream["height"].as_u64().unwrap_or(0) as u32;
                    if let Some(rate) = stream["r_frame_rate"].as_str() {
                        if let Some((num, den)) = rate.split_once('/') {
                            if let (Ok(n), Ok(d)) = (num.parse::<f64>(), den.parse::<f64>()) {
                                if d > 0.0 {
                                    fps = n / d;
                                }
                            }
                        }
                    }
                }
                Some("audio") => {
                    has_audio = true;
                }
                _ => {}
            }
        }
    }

    let name = PathBuf::from(&path)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "midia".to_string());

    Ok(MediaMetadata {
        path,
        name,
        duration,
        width,
        height,
        fps,
        has_video,
        has_audio,
    })
}

fn target_dimensions(aspect_ratio: &str, resolution: &str, custom_w: u32, custom_h: u32) -> (u32, u32) {
    let base = match resolution {
        "480p" => 480u32,
        "720p" => 720u32,
        "2160p" => 2160u32,
        _ => 1080u32,
    };
    match aspect_ratio {
        "9:16" => {
            let h = ((base as f64 * 16.0 / 9.0).round() as u32) & !1;
            (base, h)
        }
        "16:9" => {
            let w = ((base as f64 * 16.0 / 9.0).round() as u32) & !1;
            (w, base)
        }
        "1:1" => (base, base),
        "4:5" => {
            let h = ((base as f64 * 5.0 / 4.0).round() as u32) & !1;
            (base, h)
        }
        "custom" => {
            let cw = custom_w.max(1) as f64;
            let ch = custom_h.max(1) as f64;
            if cw >= ch {
                let w = (((base as f64 * cw / ch).round() as u32).max(16)) & !1;
                (w, base)
            } else {
                let h = (((base as f64 * ch / cw).round() as u32).max(16)) & !1;
                (base, h)
            }
        }
        _ => (1080, 1920),
    }
}

fn build_atempo_chain(speed: f64) -> String {
    let mut s = speed.clamp(0.25, 4.0);
    let mut parts = Vec::new();
    while s > 2.0 + 1e-6 {
        parts.push("atempo=2.0".to_string());
        s /= 2.0;
    }
    while s < 0.5 - 1e-6 {
        parts.push("atempo=0.5".to_string());
        s /= 0.5;
    }
    parts.push(format!("atempo={s:.4}"));
    parts.join(",")
}

fn format_srt_time(sec: f64) -> String {
    let total_ms = (sec.max(0.0) * 1000.0).round() as u64;
    let ms = total_ms % 1000;
    let total_s = total_ms / 1000;
    let s = total_s % 60;
    let m = (total_s / 60) % 60;
    let h = total_s / 3600;
    format!("{h:02}:{m:02}:{s:02},{ms:03}")
}

fn parse_srt_time(ts: &str) -> f64 {
    let clean = ts.trim().replace(',', ".");
    let parts: Vec<&str> = clean.split(':').collect();
    if parts.len() != 3 {
        return 0.0;
    }
    let h: f64 = parts[0].parse().unwrap_or(0.0);
    let m: f64 = parts[1].parse().unwrap_or(0.0);
    let s: f64 = parts[2].parse().unwrap_or(0.0);
    h * 3600.0 + m * 60.0 + s
}

fn parse_srt_content(content: &str) -> Vec<SubtitleSegment> {
    let mut segments = Vec::new();
    let normalized = content.replace("\r\n", "\n");
    for (idx, block) in normalized.split("\n\n").enumerate() {
        let lines: Vec<&str> = block.lines().map(|l| l.trim()).filter(|l| !l.is_empty()).collect();
        if lines.is_empty() {
            continue;
        }
        let time_idx = lines.iter().position(|l| l.contains("-->"));
        if let Some(ti) = time_idx {
            if let Some((start_s, end_s)) = lines[ti].split_once("-->") {
                let text = lines[ti + 1..].join(" ");
                if !text.is_empty() {
                    segments.push(SubtitleSegment {
                        id: format!("sub_{idx}"),
                        start: parse_srt_time(start_s),
                        end: parse_srt_time(end_s),
                        text,
                    });
                }
            }
        }
    }
    segments
}

async fn ensure_whisper_model(quality: &str) -> Result<PathBuf, String> {
    let local_app_data = std::env::var("LOCALAPPDATA")
        .map_err(|_| "Variável LOCALAPPDATA não encontrada.".to_string())?;
    let model_dir = PathBuf::from(local_app_data).join("Toktuja").join("models");
    std::fs::create_dir_all(&model_dir)
        .map_err(|e| format!("Não foi possível criar pasta de modelos: {e}"))?;

    let filename = match quality {
        "tiny" => "ggml-tiny.bin",
        "base" => "ggml-base.bin",
        _ => "ggml-small.bin",
    };
    let model_path = model_dir.join(filename);
    if model_path.exists() && std::fs::metadata(&model_path).map(|m| m.len() > 10_000_000).unwrap_or(false) {
        return Ok(model_path);
    }

    let url = format!("https://huggingface.co/ggerganov/whisper.cpp/resolve/main/{filename}");
    let status = new_hidden_tokio_cmd("curl.exe")
        .args(["-L", "-o", &model_path.to_string_lossy(), &url])
        .status()
        .await
        .map_err(|e| format!("Falha ao baixar modelo Whisper: {e}"))?;

    if !status.success() || !model_path.exists() {
        return Err(format!("Falha ao baixar o modelo {filename}. Verifique sua internet."));
    }

    Ok(model_path)
}

pub async fn transcribe_media(path: String, language: String, quality: String) -> Result<Vec<SubtitleSegment>, String> {
    let model_path = ensure_whisper_model(&quality).await?;
    let temp_srt = std::env::temp_dir().join(format!(
        "toktuja_sub_{}.srt",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    ));

    let escaped_model = escape_ffmpeg_path(&model_path.to_string_lossy());
    let escaped_dest = escape_ffmpeg_path(&temp_srt.to_string_lossy());
    let lang = if language.trim().is_empty() {
        "auto"
    } else {
        language.trim()
    };

    let af = format!(
        "highpass=f=80,lowpass=f=8000,dynaudnorm=f=150:g=15,\
         aformat=sample_rates=16000:channel_layouts=mono,\
         whisper=model={escaped_model}:language={lang}:format=srt:destination={escaped_dest}:max_len=42:use_gpu=true"
    );

    let ffmpeg = find_binary("ffmpeg");
    let output = new_hidden_tokio_cmd(&ffmpeg)
        .args(["-y", "-i", &path, "-vn", "-af", &af, "-f", "null", "-"])
        .output()
        .await
        .map_err(|e| format!("Falha ao executar FFmpeg Whisper: {e}"))?;

    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        let tail: String = err.lines().rev().take(6).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n");
        return Err(format!("Erro ao transcrever áudio:\n{tail}"));
    }

    let content = std::fs::read_to_string(&temp_srt).unwrap_or_default();
    let _ = std::fs::remove_file(&temp_srt);
    Ok(parse_srt_content(&content))
}

pub async fn export_carousel(
    path: String,
    count: usize,
    aspect_ratio: String,
    custom_w: u32,
    custom_h: u32,
    resolution: String,
    output_dir: String,
) -> Result<Vec<String>, String> {
    let meta = probe_media(path.clone()).await?;
    let dur = meta.duration.max(0.5);
    let n = count.clamp(2, 20);
    let (target_w, target_h) = target_dimensions(&aspect_ratio, &resolution, custom_w, custom_h);

    std::fs::create_dir_all(&output_dir)
        .map_err(|e| format!("Não foi possível criar pasta de saída: {e}"))?;

    let ffmpeg = find_binary("ffmpeg");
    let mut created = Vec::new();
    let vf = format!(
        "scale={target_w}:{target_h}:force_original_aspect_ratio=increase,crop={target_w}:{target_h},setsar=1"
    );

    for k in 0..n {
        let ts = ((k as f64 + 0.5) * dur / (n as f64)).min((dur - 0.05).max(0.0));
        let out_file = PathBuf::from(&output_dir).join(format!("slide_{:02}.png", k + 1));
        let out_str = out_file.to_string_lossy().to_string();

        let status = new_hidden_tokio_cmd(&ffmpeg)
            .args([
                "-y",
                "-ss",
                &format!("{ts:.3}"),
                "-i",
                &path,
                "-frames:v",
                "1",
                "-vf",
                &vf,
                &out_str,
            ])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await
            .map_err(|e| format!("Erro ao extrair slide {}: {e}", k + 1))?;

        if status.success() {
            created.push(out_str);
        }
    }

    if created.is_empty() {
        return Err("Nenhum slide foi gerado para o carrossel.".to_string());
    }
    Ok(created)
}

pub async fn export_project(app: AppHandle, req: ExportRequest) -> Result<String, String> {
    if req.video_clips.is_empty() {
        return Err("Adicione pelo menos um vídeo ou imagem na timeline antes de exportar.".to_string());
    }

    let (target_w, target_h) = target_dimensions(
        &req.aspect_ratio,
        &req.resolution,
        req.custom_aspect_w,
        req.custom_aspect_h,
    );
    let export_fps = req.fps.clamp(15, 120);
    let mut args: Vec<String> = vec!["-y".to_string()];

    let mut sorted_videos = req.video_clips.clone();
    sorted_videos.sort_by_key(|c| c.track_index);

    let mut total_duration = 0.0f64;
    for clip in &sorted_videos {
        let spd = clip.speed.clamp(0.25, 4.0);
        let src_dur = (clip.end_time - clip.start_time).max(0.05);
        let eff_dur = (src_dur / spd).max(0.05);
        total_duration = total_duration.max(clip.timeline_start + eff_dur);

        if clip.media_type == "image" {
            args.extend([
                "-loop".to_string(),
                "1".to_string(),
                "-t".to_string(),
                format!("{:.3}", eff_dur),
                "-i".to_string(),
                clip.path.clone(),
            ]);
        } else {
            args.extend([
                "-ss".to_string(),
                format!("{:.3}", clip.start_time),
                "-t".to_string(),
                format!("{:.3}", src_dur),
                "-i".to_string(),
                clip.path.clone(),
            ]);
        }
    }

    for aclip in &req.audio_clips {
        let dur = (aclip.end_time - aclip.start_time).max(0.05);
        args.extend([
            "-ss".to_string(),
            format!("{:.3}", aclip.start_time),
            "-t".to_string(),
            format!("{:.3}", dur),
            "-i".to_string(),
            aclip.path.clone(),
        ]);
    }

    total_duration = total_duration.max(0.1);
    let needs_alpha = sorted_videos.iter().any(|c| {
        c.bg_remove_enabled
            || (c.media_type == "image" && c.path.to_lowercase().ends_with(".png"))
    });
    let work_fmt = if needs_alpha { "rgba" } else { "yuv420p" };
    let ov_fmt = if needs_alpha { "rgb" } else { "yuv420" };

    let blur_w = ((target_w / 4).max(64)) & !1;
    let blur_h = ((target_h / 4).max(64)) & !1;

    let mut filter_parts: Vec<String> = Vec::new();
    filter_parts.push(format!(
        "color=c=black:s={target_w}x{target_h}:d={total_duration:.3}:r={export_fps},format={work_fmt}[base0]"
    ));
    filter_parts.push(format!(
        "anullsrc=channel_layout=stereo:sample_rate=44100:d={total_duration:.3}[abase]"
    ));

    let mut last_video_pad = "[base0]".to_string();
    let mut audio_mix_inputs = vec!["[abase]".to_string()];

    for (i, clip) in sorted_videos.iter().enumerate() {
        let spd = clip.speed.clamp(0.25, 4.0);
        let src_dur = (clip.end_time - clip.start_time).max(0.05);
        let eff_dur = (src_dur / spd).max(0.05);
        let t_start = clip.timeline_start.max(0.0);
        let t_end = t_start + eff_dur;
        let zoom = clip.zoom.clamp(0.2, 3.0);
        let cx = clip.crop_x.clamp(-1.5, 1.5);
        let cy = clip.crop_y.clamp(-1.5, 1.5);

        let mut extra_filters = String::new();
        if clip.bg_remove_enabled {
            let hex = clip.bg_remove_color.trim().trim_start_matches('#');
            let sim = clip.bg_remove_similarity.clamp(0.01, 0.7);
            let blend = clip.bg_remove_blend.clamp(0.0, 0.4);
            extra_filters.push_str(&format!(",colorkey=0x{hex}:{sim:.3}:{blend:.3}"));
        }
        if clip.flip_h {
            extra_filters.push_str(",hflip");
        }
        if clip.flip_v {
            extra_filters.push_str(",vflip");
        }

        let pts_expr = if clip.media_type == "image" {
            format!("setpts=PTS-STARTPTS+{t_start:.3}/TB")
        } else {
            format!("setpts=(PTS-STARTPTS)/{spd:.4}+{t_start:.3}/TB")
        };

        let mut ov_x = "0".to_string();
        let mut ov_y = "0".to_string();

        let v_filter = match req.fit_mode.as_str() {
            "fit" => {
                let fit_w = (((target_w as f64 * zoom).round() as u32).max(16)) & !1;
                let fit_h = (((target_h as f64 * zoom).round() as u32).max(16)) & !1;
                ov_x = format!("({target_w}-w)/2+({cx:.4})*({target_w}/2)");
                ov_y = format!("({target_h}-h)/2+({cy:.4})*({target_h}/2)");
                format!(
                    "[{i}:v]fps={export_fps},format={work_fmt}{extra_filters},scale={fit_w}:{fit_h}:force_original_aspect_ratio=decrease,\
                     setsar=1,{pts_expr}[v{i}]"
                )
            }
            "blur" => format!(
                "[{i}:v]fps={export_fps},format={work_fmt}{extra_filters},split=2[bg{i}][fg{i}];\
                 [bg{i}]scale={blur_w}:{blur_h}:force_original_aspect_ratio=increase,\
                 crop={blur_w}:{blur_h},boxblur=5:2,scale={target_w}:{target_h}:flags=fast_bilinear[bgb{i}];\
                 [fg{i}]scale={target_w}:{target_h}:force_original_aspect_ratio=decrease[fgs{i}];\
                 [bgb{i}][fgs{i}]overlay=(W-w)/2:(H-h)/2:format={ov_fmt},setsar=1,format={work_fmt},\
                 {pts_expr}[v{i}]"
            ),
            _ => {
                let crop_zoom = zoom.max(1.0);
                let scaled_w = (target_w as f64 * crop_zoom).round() as u32;
                let scaled_h = (target_h as f64 * crop_zoom).round() as u32;
                let x_expr = format!("(iw-{target_w})*(0.5+{:.4}*0.5)", cx);
                let y_expr = format!("(ih-{target_h})*(0.5+{:.4}*0.5)", cy);
                format!(
                    "[{i}:v]fps={export_fps},format={work_fmt}{extra_filters},scale={scaled_w}:{scaled_h}:force_original_aspect_ratio=increase,\
                     crop={target_w}:{target_h}:{x_expr}:{y_expr},setsar=1,\
                     {pts_expr}[v{i}]"
                )
            }
        };
        filter_parts.push(v_filter);

        let next_pad = format!("[ov{i}]");
        filter_parts.push(format!(
            "{last_video_pad}[v{i}]overlay={ov_x}:{ov_y}:format={ov_fmt}:enable='between(t,{t_start:.3},{t_end:.3})'{next_pad}"
        ));
        last_video_pad = next_pad;

        let effective_vol = if req.video_muted || clip.muted || clip.media_type == "image" {
            0.0
        } else {
            (clip.volume * req.video_volume).clamp(0.0, 2.0)
        };

        if clip.has_audio && effective_vol > 0.001 {
            let delay_ms = (t_start * 1000.0).round() as u64;
            let tempo = build_atempo_chain(spd);
            filter_parts.push(format!(
                "[{i}:a]aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,\
                 {tempo},volume={effective_vol:.3},adelay={delay_ms}|{delay_ms}[va{i}]"
            ));
            audio_mix_inputs.push(format!("[va{i}]"));
        }
    }

    // Optional burned-in subtitles
    let mut temp_sub_file: Option<PathBuf> = None;
    if req.burn_subtitles && !req.subtitles.is_empty() {
        let mut srt_buf = String::new();
        for (idx, seg) in req.subtitles.iter().enumerate() {
            srt_buf.push_str(&format!(
                "{}\n{} --> {}\n{}\n\n",
                idx + 1,
                format_srt_time(seg.start),
                format_srt_time(seg.end),
                seg.text.trim()
            ));
        }
        let srt_path = std::env::temp_dir().join(format!(
            "toktuja_burn_{}.srt",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0)
        ));
        std::fs::write(&srt_path, srt_buf)
            .map_err(|e| format!("Falha ao gravar legendas temporárias: {e}"))?;
        let escaped_srt = escape_ffmpeg_path(&srt_path.to_string_lossy());
        filter_parts.push(format!(
            "{last_video_pad}subtitles={escaped_srt}:force_style='FontSize=18,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BorderStyle=1,Outline=2,Alignment=2,MarginV=36'[vsub]"
        ));
        last_video_pad = "[vsub]".to_string();
        temp_sub_file = Some(srt_path);
    }

    filter_parts.push(format!("{last_video_pad}format=yuv420p[vfinal]"));
    last_video_pad = "[vfinal]".to_string();

    let n_video = sorted_videos.len();
    for (orig_idx, aclip) in req.audio_clips.iter().enumerate() {
        if aclip.muted || aclip.volume <= 0.001 {
            continue;
        }
        let input_idx = n_video + orig_idx;
        let delay_ms = (aclip.timeline_start.max(0.0) * 1000.0).round() as u64;
        let vol = aclip.volume.clamp(0.0, 2.0);
        filter_parts.push(format!(
            "[{input_idx}:a]aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,\
             volume={vol:.3},adelay={delay_ms}|{delay_ms}[am{orig_idx}]"
        ));
        audio_mix_inputs.push(format!("[am{orig_idx}]"));
    }

    let audio_map = if audio_mix_inputs.len() == 1 {
        "[abase]".to_string()
    } else {
        let total_mix = audio_mix_inputs.len();
        filter_parts.push(format!(
            "{}amix=inputs={total_mix}:duration=first:dropout_transition=2:normalize=0[aout]",
            audio_mix_inputs.join("")
        ));
        "[aout]".to_string()
    };

    let filter_complex = filter_parts.join(";");
    let enc_args = detect_best_h264_encoder();
    args.extend([
        "-filter_complex".to_string(),
        filter_complex,
        "-map".to_string(),
        last_video_pad,
        "-map".to_string(),
        audio_map,
    ]);
    args.extend(enc_args.iter().cloned());
    args.extend([
        "-c:a".to_string(),
        "aac".to_string(),
        "-b:a".to_string(),
        "192k".to_string(),
        "-movflags".to_string(),
        "+faststart".to_string(),
        "-progress".to_string(),
        "pipe:1".to_string(),
        "-nostats".to_string(),
        req.output_path.clone(),
    ]);

    let _ = app.emit(
        "export-progress",
        ExportProgress {
            percent: 0.0,
            status: "Iniciando renderização acelerada...".to_string(),
        },
    );

    let ffmpeg = find_binary("ffmpeg");
    let mut child = new_hidden_tokio_cmd(&ffmpeg)
        .args(&args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Falha ao iniciar FFmpeg: {e}"))?;

    if let Some(stdout) = child.stdout.take() {
        let reader = BufReader::new(stdout);
        let mut lines = reader.lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if let Some(us_str) = line.strip_prefix("out_time_us=") {
                if let Ok(us) = us_str.trim().parse::<f64>() {
                    let current_sec = us / 1_000_000.0;
                    let pct = if total_duration > 0.0 {
                        ((current_sec / total_duration) * 100.0).clamp(0.0, 99.0)
                    } else {
                        0.0
                    };
                    let _ = app.emit(
                        "export-progress",
                        ExportProgress {
                            percent: pct,
                            status: format!("Renderizando... {:.0}%", pct),
                        },
                    );
                }
            }
        }
    }

    let output = child
        .wait_with_output()
        .await
        .map_err(|e| format!("Erro ao aguardar FFmpeg: {e}"))?;

    if let Some(sub_p) = temp_sub_file {
        let _ = std::fs::remove_file(sub_p);
    }

    if !output.status.success() {
        let err_msg = String::from_utf8_lossy(&output.stderr);
        let tail: String = err_msg
            .lines()
            .rev()
            .take(8)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect::<Vec<_>>()
            .join("\n");
        return Err(format!("Erro na exportação FFmpeg:\n{tail}"));
    }

    let _ = app.emit(
        "export-progress",
        ExportProgress {
            percent: 100.0,
            status: "Exportação concluída!".to_string(),
        },
    );

    Ok(req.output_path)
}
