mod ffmpeg;

use ffmpeg::{ExportRequest, MediaMetadata, SubtitleSegment};
use tauri::AppHandle;

#[tauri::command]
fn check_ffmpeg() -> bool {
    ffmpeg::check_ffmpeg_available()
}

#[tauri::command]
async fn probe_media(path: String) -> Result<MediaMetadata, String> {
    ffmpeg::probe_media(path).await
}

#[tauri::command]
async fn export_project(app: AppHandle, request: ExportRequest) -> Result<String, String> {
    ffmpeg::export_project(app, request).await
}

#[tauri::command]
async fn transcribe_media(path: String, language: String, quality: String) -> Result<Vec<SubtitleSegment>, String> {
    ffmpeg::transcribe_media(path, language, quality).await
}

#[tauri::command]
async fn export_carousel(
    path: String,
    count: usize,
    aspect_ratio: String,
    custom_w: u32,
    custom_h: u32,
    resolution: String,
    output_dir: String,
) -> Result<Vec<String>, String> {
    ffmpeg::export_carousel(path, count, aspect_ratio, custom_w, custom_h, resolution, output_dir).await
}

#[tauri::command]
fn save_project_file(path: String, content: String) -> Result<(), String> {
    std::fs::write(&path, content).map_err(|e| format!("Erro ao salvar arquivo: {e}"))
}

#[tauri::command]
fn save_base64_file(path: String, base64_data: String) -> Result<(), String> {
    let clean = base64_data
        .split_once(',')
        .map(|(_, b)| b)
        .unwrap_or(&base64_data);
    let bytes = base64_decode(clean).map_err(|e| format!("Erro ao decodificar imagem: {e}"))?;
    std::fs::write(&path, bytes).map_err(|e| format!("Erro ao salvar imagem: {e}"))
}

fn base64_decode(input: &str) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut buf: u32 = 0;
    let mut bits: u8 = 0;
    for b in input.bytes() {
        if b == b'=' || b == b'\n' || b == b'\r' || b == b' ' {
            continue;
        }
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return Err("Caractere base64 inválido".to_string()),
        };
        buf = (buf << 6) | (val as u32);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xff) as u8);
        }
    }
    Ok(out)
}

#[tauri::command]
fn load_project_file(path: String) -> Result<String, String> {
    std::fs::read_to_string(&path).map_err(|e| format!("Erro ao abrir rascunho: {e}"))
}

#[tauri::command]
fn get_startup_draft() -> Option<String> {
    std::env::args()
        .skip(1)
        .find(|arg| arg.to_lowercase().ends_with(".toktuja"))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            check_ffmpeg,
            probe_media,
            export_project,
            transcribe_media,
            export_carousel,
            save_project_file,
            save_base64_file,
            load_project_file,
            get_startup_draft
        ])
        .run(tauri::generate_context!())
        .expect("Erro ao iniciar o Toktuja");
}
