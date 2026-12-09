import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open, save } from "@tauri-apps/plugin-dialog";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  DEFAULT_SHORTCUTS,
  SHORTCUT_LABELS,
  eventToShortcutString,
  formatShortcutDisplay,
  loadShortcuts,
  saveShortcuts,
} from "./shortcuts";
import type {
  AspectRatio,
  AudioClip,
  FitMode,
  MediaMetadata,
  ProjectState,
  ShortcutAction,
  ShortcutMap,
  SubtitleSegment,
  VideoClip,
} from "./types";

// --- Audacity 4.0 Inspired Track Palettes ---
const VIDEO_PALETTE = [
  "#38bdf8", // Sky Blue
  "#8b5cf6", // Violet
  "#06b6d4", // Cyan
  "#ec4899", // Pink
  "#f97316", // Orange
  "#6366f1", // Indigo
  "#3b82f6", // Cobalt
  "#a855f7", // Purple
];

const AUDIO_PALETTE = [
  "#10b981", // Emerald
  "#f59e0b", // Amber
  "#14b8a6", // Teal
  "#84cc16", // Lime
  "#22c55e", // Green
  "#eab308", // Yellow
  "#34d399", // Mint
  "#a3e635", // Chartreuse
];

function hexToRgba(hex: string, alpha: number): string {
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function getTrackColor(kind: "video" | "audio", index: number): string {
  const pal = kind === "video" ? VIDEO_PALETTE : AUDIO_PALETTE;
  return pal[Math.abs(index) % pal.length];
}

// --- State ---
let state: ProjectState = {
  videoClips: [],
  audioClips: [],
  subtitles: [],
  burnSubtitles: true,
  aspectRatio: "9:16",
  customAspectW: 16,
  customAspectH: 10,
  fitMode: "crop",
  videoVolume: 1.0,
  videoMuted: false,
};

let undoStack: string[] = [];
let redoStack: string[] = [];
let shortcuts: ShortcutMap = loadShortcuts();
let recordingAction: ShortcutAction | null = null;

let selectedClip: { type: "video" | "audio"; id: string } | null = null;
let playheadTime = 0;
let isPlaying = false;
let pxPerSec = 40;
let rafId: number | null = null;
let lastFrameTs = 0;
let hasUnsavedChanges = false;
let loadedBgSrc = "";
let lastSegments: SubtitleSegment[] = [];
let coverSourceImg: HTMLImageElement | HTMLVideoElement | null = null;
let coverTemplate: "classic" | "pill" | "neon" | "cinema" | "impact" = "classic";
let coverBgMode: "blur" | "crop" | "fit" = "blur";
let coverTextX = 0.5;
let coverTextY = 0.5;

const audioPlayers = new Map<string, HTMLAudioElement>();
const visualPlayers = new Map<string, HTMLVideoElement | HTMLImageElement>();
const thumbCache = new Map<string, string>();

// --- DOM Refs ---
const previewWrapper = document.getElementById("preview-wrapper") as HTMLDivElement;
const previewStage = document.getElementById("preview-stage") as HTMLDivElement;
const previewLayers = document.getElementById("preview-layers") as HTMLDivElement;
const previewBgVideo = document.getElementById("preview-bg-video") as HTMLVideoElement;
const previewSubOverlay = document.getElementById("preview-subtitle-overlay") as HTMLDivElement;
const transformBox = document.getElementById("transform-box") as HTMLDivElement;
const previewEmpty = document.getElementById("preview-empty") as HTMLDivElement;
const timecodeEl = document.getElementById("timecode") as HTMLSpanElement;
const btnPlay = document.getElementById("btn-play") as HTMLButtonElement;
const btnMuteMaster = document.getElementById("btn-mute-master") as HTMLButtonElement;
const masterVolInput = document.getElementById("master-video-volume") as HTMLInputElement;

const customAspectBox = document.getElementById("custom-aspect-box") as HTMLDivElement;
const customWInput = document.getElementById("custom-w") as HTMLInputElement;
const customHInput = document.getElementById("custom-h") as HTMLInputElement;

const timelineContainer = document.getElementById("timeline-container") as HTMLDivElement;
const timelineHeaders = document.getElementById("timeline-headers") as HTMLDivElement;
const timelineScroll = document.getElementById("timeline-scroll") as HTMLDivElement;
const timelineCanvas = document.getElementById("timeline-canvas") as HTMLDivElement;
const timeRuler = document.getElementById("time-ruler") as HTMLDivElement;
const tracksLanes = document.getElementById("tracks-lanes") as HTMLDivElement;
const playheadEl = document.getElementById("playhead") as HTMLDivElement;

const inspectorBadge = document.getElementById("inspector-badge") as HTMLSpanElement;
const inspectorBody = document.getElementById("inspector-body") as HTMLDivElement;
const subtitlesPanel = document.getElementById("subtitles-panel") as HTMLDivElement;
const subtitlesList = document.getElementById("subtitles-list") as HTMLDivElement;
const subCountEl = document.getElementById("sub-count") as HTMLSpanElement;
const chkBurnSubs = document.getElementById("chk-burn-subs") as HTMLInputElement;

const modalShortcuts = document.getElementById("modal-shortcuts") as HTMLDivElement;
const shortcutsList = document.getElementById("shortcuts-list") as HTMLDivElement;
const modalExport = document.getElementById("modal-export") as HTMLDivElement;
const exportStatus = document.getElementById("export-status") as HTMLParagraphElement;
const exportFill = document.getElementById("export-progress-fill") as HTMLDivElement;
const btnCloseExport = document.getElementById("btn-close-export") as HTMLButtonElement;
const modalCloseDraft = document.getElementById("modal-close-draft") as HTMLDivElement;

const modalTranscript = document.getElementById("modal-transcript") as HTMLDivElement;
const transcriptStatus = document.getElementById("transcript-status") as HTMLParagraphElement;
const transcriptText = document.getElementById("transcript-text") as HTMLTextAreaElement;
const transcriptLang = document.getElementById("transcript-lang") as HTMLSelectElement;
const transcriptQuality = document.getElementById("transcript-quality") as HTMLSelectElement;

const modalBgRemove = document.getElementById("modal-bgremove") as HTMLDivElement;
const modalCover = document.getElementById("modal-cover") as HTMLDivElement;
const coverCanvas = document.getElementById("cover-canvas") as HTMLCanvasElement;
const modalCarousel = document.getElementById("modal-carousel") as HTMLDivElement;

// --- Helpers ---
function updatePlayButtonIcon(): void {
  btnPlay.innerHTML = isPlaying
    ? '<svg class="ico-play" viewBox="0 0 24 24"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>'
    : '<svg class="ico-play" viewBox="0 0 24 24"><polygon points="6 4 20 12 6 20 6 4"/></svg>';
}

function updateMuteButtonIcon(): void {
  btnMuteMaster.innerHTML = state.videoMuted
    ? '<svg class="ico" viewBox="0 0 24 24"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>'
    : '<svg class="ico" viewBox="0 0 24 24"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>';
}

function fitTimelineZoom(): void {
  const totalSec = getTotalTimelineDuration();
  const availW = Math.max(200, timelineScroll.clientWidth - 40);
  pxPerSec = Math.max(2, Math.min(120, availW / totalSec));
  renderTimeline();
}

function uid(): string {
  return Math.random().toString(36).slice(2, 10);
}

function switchTab(tabName: "media" | "edit" | "tools"): void {
  document.querySelectorAll<HTMLButtonElement>("#sidebar-tabs .tab-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === tabName);
  });
  document.querySelectorAll<HTMLDivElement>(".tab-pane").forEach((p) => {
    p.classList.toggle("active", p.id === `tab-${tabName}`);
  });
}

function pushUndo(): void {
  undoStack.push(JSON.stringify(state));
  if (undoStack.length > 40) undoStack.shift();
  redoStack = [];
  hasUnsavedChanges = true;
}

function undo(): void {
  const prev = undoStack.pop();
  if (!prev) return;
  redoStack.push(JSON.stringify(state));
  state = JSON.parse(prev) as ProjectState;
  renderAll();
  syncMediaToPlayhead(true);
}

function redo(): void {
  const next = redoStack.pop();
  if (!next) return;
  undoStack.push(JSON.stringify(state));
  state = JSON.parse(next) as ProjectState;
  renderAll();
  syncMediaToPlayhead(true);
}

function clipDur(c: { startTime: number; endTime: number; speed?: number }): number {
  const spd = c.speed ?? 1;
  return Math.max(0.05, (c.endTime - c.startTime) / spd);
}

function getTotalVideoDuration(): number {
  return state.videoClips.reduce(
    (max, c) => Math.max(max, c.timelineStart + clipDur(c)),
    0
  );
}

function getTotalTimelineDuration(): number {
  const vTotal = getTotalVideoDuration();
  const aMax = state.audioClips.reduce(
    (max, a) => Math.max(max, a.timelineStart + clipDur(a)),
    0
  );
  return Math.max(vTotal, aMax, 5);
}

function nextVideoTrackIndex(): number {
  if (state.videoClips.length === 0) return 0;
  return Math.max(...state.videoClips.map((c) => c.trackIndex)) + 1;
}

function nextAudioTrackIndex(): number {
  if (state.audioClips.length === 0) return 0;
  return Math.max(...state.audioClips.map((c) => c.trackIndex)) + 1;
}

function formatTime(sec: number): string {
  const s = Math.max(0, sec);
  const mins = Math.floor(s / 60);
  const secs = Math.floor(s % 60);
  const tenths = Math.floor((s * 10) % 10);
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}.${tenths}`;
}

function findActiveVideoClipsAtTime(t: number): { clip: VideoClip; localOffset: number }[] {
  return state.videoClips
    .filter((c) => t >= c.timelineStart && t < c.timelineStart + clipDur(c))
    .sort((a, b) => a.trackIndex - b.trackIndex)
    .map((clip) => ({ clip, localOffset: t - clip.timelineStart }));
}

function getTargetTransformClip(active: { clip: VideoClip }[]): VideoClip | undefined {
  if (active.length === 0) return undefined;
  if (selectedClip?.type === "video") {
    const sel = active.find((a) => a.clip.id === selectedClip?.id);
    if (sel) return sel.clip;
  }
  return active[active.length - 1].clip;
}

function getSelectedOrPrimaryVideoClip(): VideoClip | undefined {
  if (selectedClip?.type === "video") {
    const found = state.videoClips.find((c) => c.id === selectedClip?.id);
    if (found) return found;
  }
  return state.videoClips[0];
}

function findActiveAudioClipsAtTime(t: number): { clip: AudioClip; localOffset: number }[] {
  const result: { clip: AudioClip; localOffset: number }[] = [];
  for (const clip of state.audioClips) {
    const dur = clipDur(clip);
    if (t >= clip.timelineStart && t < clip.timelineStart + dur) {
      result.push({ clip, localOffset: t - clip.timelineStart });
    }
  }
  return result;
}

function generateVideoThumbnail(path: string, src: string, duration: number): void {
  if (thumbCache.has(path)) return;
  const v = document.createElement("video");
  v.muted = true;
  v.preload = "metadata";
  v.src = src;

  v.addEventListener(
    "loadedmetadata",
    () => {
      v.currentTime = Math.min(0.8, Math.max(0, duration * 0.25));
    },
    { once: true }
  );

  v.addEventListener(
    "seeked",
    () => {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = 96;
        canvas.height = 54;
        const ctx = canvas.getContext("2d");
        if (ctx) {
          ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
          const dataUrl = canvas.toDataURL("image/jpeg", 0.7);
          thumbCache.set(path, dataUrl);
          for (const c of state.videoClips) {
            if (c.path === path) c.thumbUrl = dataUrl;
          }
          renderTimeline();
        }
      } catch {
        // ignore
      } finally {
        v.removeAttribute("src");
        v.load();
      }
    },
    { once: true }
  );
}

// --- Drafts (.toktuja) ---
async function saveDraft(): Promise<boolean> {
  if (state.videoClips.length === 0 && state.audioClips.length === 0) {
    alert("Adicione algum vídeo, imagem ou áudio antes de salvar um rascunho.");
    return false;
  }
  const path = await save({
    defaultPath: "rascunho.toktuja",
    filters: [{ name: "Rascunho Toktuja", extensions: ["toktuja"] }],
  });
  if (!path) return false;

  const payload = JSON.stringify({ version: "0.4.0", state }, null, 2);
  await invoke("save_project_file", { path, content: payload });
  hasUnsavedChanges = false;
  return true;
}

async function loadDraft(path: string): Promise<void> {
  try {
    const raw = await invoke<string>("load_project_file", { path });
    const parsed = JSON.parse(raw) as { state?: ProjectState };
    const loaded = parsed.state ?? (parsed as unknown as ProjectState);
    if (!loaded || !Array.isArray(loaded.videoClips) || !Array.isArray(loaded.audioClips)) {
      throw new Error("Arquivo de rascunho inválido.");
    }

    for (const player of audioPlayers.values()) player.pause();
    audioPlayers.clear();
    for (const el of visualPlayers.values()) {
      if (el instanceof HTMLVideoElement) el.pause();
      el.remove();
    }
    visualPlayers.clear();

    loaded.videoClips = loaded.videoClips.map((c) => {
      const src = convertFileSrc(c.path);
      const mediaType = c.mediaType ?? "video";
      if (mediaType === "video") {
        generateVideoThumbnail(c.path, src, c.originalDuration || 5);
      }
      return {
        ...c,
        src,
        mediaType,
        speed: c.speed ?? 1.0,
        flipH: Boolean(c.flipH),
        flipV: Boolean(c.flipV),
        bgRemoveEnabled: Boolean(c.bgRemoveEnabled),
        bgRemoveColor: c.bgRemoveColor ?? "#00ff00",
        bgRemoveSimilarity: c.bgRemoveSimilarity ?? 0.18,
        bgRemoveBlend: c.bgRemoveBlend ?? 0.05,
        thumbUrl: mediaType === "image" ? src : thumbCache.get(c.path) ?? c.thumbUrl,
      };
    });
    loaded.audioClips = loaded.audioClips.map((a) => ({
      ...a,
      src: convertFileSrc(a.path),
    }));

    state = {
      ...loaded,
      subtitles: loaded.subtitles ?? [],
      burnSubtitles: loaded.burnSubtitles ?? true,
      customAspectW: loaded.customAspectW || 16,
      customAspectH: loaded.customAspectH || 10,
    };
    undoStack = [];
    redoStack = [];
    selectedClip = null;
    playheadTime = 0;
    loadedBgSrc = "";
    hasUnsavedChanges = false;

    document.querySelectorAll<HTMLButtonElement>("#aspect-selector button").forEach((b) => {
      b.classList.toggle("active", b.dataset.aspect === state.aspectRatio);
    });
    customAspectBox.classList.toggle("hidden", state.aspectRatio !== "custom");
    customWInput.value = String(state.customAspectW);
    customHInput.value = String(state.customAspectH);

    document.querySelectorAll<HTMLButtonElement>("#fit-selector button").forEach((b) => {
      b.classList.toggle("active", b.dataset.fit === state.fitMode);
    });
    masterVolInput.value = String(state.videoVolume ?? 1);
    updateMuteButtonIcon();
    chkBurnSubs.checked = state.burnSubtitles;

    renderAll();
    syncMediaToPlayhead(true);
  } catch (err) {
    alert(`Erro ao abrir rascunho: ${String(err)}`);
  }
}

async function openDraftDialog(): Promise<void> {
  const res = await open({
    multiple: false,
    filters: [{ name: "Rascunho Toktuja", extensions: ["toktuja"] }],
  });
  if (!res) return;
  await loadDraft(Array.isArray(res) ? res[0] : res);
}

// --- Media Import ---
async function importFiles(paths: string[]): Promise<void> {
  const videoExts = [".mp4", ".mov", ".mkv", ".avi", ".webm", ".m4v"];
  const imageExts = [".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"];
  const audioExts = [".mp3", ".wav", ".aac", ".m4a", ".ogg", ".flac"];

  for (const p of paths) {
    if (p.toLowerCase().endsWith(".toktuja")) {
      await loadDraft(p);
      return;
    }
  }

  pushUndo();
  for (const p of paths) {
    const lower = p.toLowerCase();
    const isVideo = videoExts.some((ext) => lower.endsWith(ext));
    const isImage = imageExts.some((ext) => lower.endsWith(ext));
    const isAudio = audioExts.some((ext) => lower.endsWith(ext));
    if (!isVideo && !isImage && !isAudio) continue;

    try {
      const src = convertFileSrc(p);
      if (isImage) {
        const name = p.split(/[\\/]/).pop() || "imagem";
        const clip: VideoClip = {
          id: uid(),
          path: p,
          src,
          name,
          mediaType: "image",
          originalDuration: 5,
          startTime: 0,
          endTime: 5,
          timelineStart: playheadTime,
          trackIndex: nextVideoTrackIndex(),
          speed: 1.0,
          volume: 1.0,
          muted: true,
          hasAudio: false,
          cropX: 0,
          cropY: 0,
          zoom: 0.7,
          flipH: false,
          flipV: false,
          bgRemoveEnabled: false,
          bgRemoveColor: "#00ff00",
          bgRemoveSimilarity: 0.18,
          bgRemoveBlend: 0.05,
          thumbUrl: src,
        };
        state.videoClips.push(clip);
        selectedClip = { type: "video", id: clip.id };
        continue;
      }

      const meta = await invoke<MediaMetadata>("probe_media", { path: p });
      if (isVideo && meta.has_video) {
        const dur = meta.duration || 5;
        const clip: VideoClip = {
          id: uid(),
          path: p,
          src,
          name: meta.name,
          mediaType: "video",
          originalDuration: dur,
          startTime: 0,
          endTime: dur,
          timelineStart: state.videoClips.length === 0 ? 0 : getTotalVideoDuration(),
          trackIndex: nextVideoTrackIndex(),
          speed: 1.0,
          volume: 1.0,
          muted: false,
          hasAudio: meta.has_audio,
          cropX: 0,
          cropY: 0,
          zoom: 1.0,
          flipH: false,
          flipV: false,
          bgRemoveEnabled: false,
          bgRemoveColor: "#00ff00",
          bgRemoveSimilarity: 0.18,
          bgRemoveBlend: 0.05,
          thumbUrl: thumbCache.get(p),
        };
        state.videoClips.push(clip);
        selectedClip = { type: "video", id: clip.id };
        generateVideoThumbnail(p, src, dur);
      } else if (meta.has_audio) {
        const clip: AudioClip = {
          id: uid(),
          path: p,
          src,
          name: meta.name,
          originalDuration: meta.duration || 5,
          startTime: 0,
          endTime: meta.duration || 5,
          timelineStart: playheadTime,
          trackIndex: nextAudioTrackIndex(),
          volume: 0.8,
          muted: false,
        };
        state.audioClips.push(clip);
        selectedClip = { type: "audio", id: clip.id };
      }
    } catch (err) {
      alert(`Erro ao importar ${p}: ${String(err)}`);
    }
  }
  if (getTotalTimelineDuration() * pxPerSec > timelineScroll.clientWidth) {
    fitTimelineZoom();
  }
  renderAll();
  syncMediaToPlayhead(true);
}

async function openVideoDialog(): Promise<void> {
  const res = await open({
    multiple: true,
    filters: [{ name: "Vídeos", extensions: ["mp4", "mov", "mkv", "avi", "webm", "m4v"] }],
  });
  if (!res) return;
  await importFiles(Array.isArray(res) ? res : [res]);
}

async function openImageDialog(): Promise<void> {
  const res = await open({
    multiple: true,
    filters: [{ name: "Imagens", extensions: ["png", "jpg", "jpeg", "webp", "gif", "bmp"] }],
  });
  if (!res) return;
  await importFiles(Array.isArray(res) ? res : [res]);
}

async function openAudioDialog(): Promise<void> {
  const res = await open({
    multiple: true,
    filters: [{ name: "Áudio / Música", extensions: ["mp3", "wav", "aac", "m4a", "ogg", "flac"] }],
  });
  if (!res) return;
  await importFiles(Array.isArray(res) ? res : [res]);
}

// --- Editing Actions ---
function splitAtPlayhead(): void {
  if (selectedClip?.type === "audio") {
    const idx = state.audioClips.findIndex((a) => a.id === selectedClip?.id);
    if (idx >= 0) {
      const a = state.audioClips[idx];
      const dur = clipDur(a);
      if (playheadTime > a.timelineStart + 0.1 && playheadTime < a.timelineStart + dur - 0.1) {
        pushUndo();
        const offset = playheadTime - a.timelineStart;
        const splitPoint = a.startTime + offset;
        const first: AudioClip = { ...a, endTime: splitPoint };
        const second: AudioClip = {
          ...a,
          id: uid(),
          startTime: splitPoint,
          timelineStart: playheadTime,
        };
        state.audioClips.splice(idx, 1, first, second);
        selectedClip = { type: "audio", id: second.id };
        renderAll();
        syncMediaToPlayhead(true);
        return;
      }
    }
  }

  let targetIdx = -1;
  if (selectedClip?.type === "video") {
    const idx = state.videoClips.findIndex((c) => c.id === selectedClip?.id);
    if (idx >= 0) {
      const c = state.videoClips[idx];
      if (playheadTime > c.timelineStart + 0.1 && playheadTime < c.timelineStart + clipDur(c) - 0.1) {
        targetIdx = idx;
      }
    }
  }

  if (targetIdx < 0) {
    const active = findActiveVideoClipsAtTime(playheadTime);
    if (active.length > 0) {
      const top = active[active.length - 1].clip;
      targetIdx = state.videoClips.findIndex((c) => c.id === top.id);
    }
  }

  if (targetIdx < 0) return;
  const clip = state.videoClips[targetIdx];
  const localOffset = (playheadTime - clip.timelineStart) * clip.speed;
  const srcDur = clip.endTime - clip.startTime;
  if (localOffset <= 0.1 || localOffset >= srcDur - 0.1) return;

  pushUndo();
  const splitSourceTime = clip.startTime + localOffset;
  const first: VideoClip = { ...clip, endTime: splitSourceTime };
  const second: VideoClip = {
    ...clip,
    id: uid(),
    startTime: splitSourceTime,
    timelineStart: playheadTime,
  };
  state.videoClips.splice(targetIdx, 1, first, second);
  selectedClip = { type: "video", id: second.id };
  renderAll();
  syncMediaToPlayhead(true);
}

function trimStartAtPlayhead(): void {
  if (!selectedClip) return;
  if (selectedClip.type === "video") {
    const idx = state.videoClips.findIndex((c) => c.id === selectedClip?.id);
    if (idx < 0) return;
    const clip = state.videoClips[idx];
    const localOffset = (playheadTime - clip.timelineStart) * clip.speed;
    const srcDur = clip.endTime - clip.startTime;
    if (localOffset <= 0.05 || localOffset >= srcDur - 0.1) return;
    pushUndo();
    state.videoClips[idx] = {
      ...clip,
      startTime: clip.startTime + localOffset,
      timelineStart: playheadTime,
    };
  } else {
    const idx = state.audioClips.findIndex((c) => c.id === selectedClip?.id);
    if (idx < 0) return;
    const clip = state.audioClips[idx];
    const localOffset = playheadTime - clip.timelineStart;
    if (localOffset <= 0.05 || localOffset >= clipDur(clip) - 0.1) return;
    pushUndo();
    state.audioClips[idx] = {
      ...clip,
      startTime: clip.startTime + localOffset,
      timelineStart: playheadTime,
    };
  }
  renderAll();
  syncMediaToPlayhead(true);
}

function trimEndAtPlayhead(): void {
  if (!selectedClip) return;
  if (selectedClip.type === "video") {
    const idx = state.videoClips.findIndex((c) => c.id === selectedClip?.id);
    if (idx < 0) return;
    const clip = state.videoClips[idx];
    const localOffset = (playheadTime - clip.timelineStart) * clip.speed;
    const srcDur = clip.endTime - clip.startTime;
    if (localOffset <= 0.1 || localOffset >= srcDur - 0.05) return;
    pushUndo();
    state.videoClips[idx] = { ...clip, endTime: clip.startTime + localOffset };
  } else {
    const idx = state.audioClips.findIndex((c) => c.id === selectedClip?.id);
    if (idx < 0) return;
    const clip = state.audioClips[idx];
    const localOffset = playheadTime - clip.timelineStart;
    if (localOffset <= 0.1 || localOffset >= clipDur(clip) - 0.05) return;
    pushUndo();
    state.audioClips[idx] = { ...clip, endTime: clip.startTime + localOffset };
  }
  renderAll();
  syncMediaToPlayhead(true);
}

function deleteSelectedClip(): void {
  if (!selectedClip) return;
  pushUndo();
  if (selectedClip.type === "video") {
    const el = visualPlayers.get(selectedClip.id);
    if (el) {
      if (el instanceof HTMLVideoElement) el.pause();
      el.remove();
      visualPlayers.delete(selectedClip.id);
    }
    state.videoClips = state.videoClips.filter((c) => c.id !== selectedClip?.id);
  } else {
    const player = audioPlayers.get(selectedClip.id);
    if (player) {
      player.pause();
      audioPlayers.delete(selectedClip.id);
    }
    state.audioClips = state.audioClips.filter((c) => c.id !== selectedClip?.id);
  }
  selectedClip = null;
  renderAll();
  syncMediaToPlayhead(true);
}

// --- Preview & Playback ---
function getOrCreateVisualLayer(clip: VideoClip): HTMLVideoElement | HTMLImageElement {
  let el = visualPlayers.get(clip.id);
  if (!el) {
    if (clip.mediaType === "image") {
      const img = document.createElement("img");
      img.className = "preview-layer-media";
      img.src = clip.src;
      img.onload = () => updatePreviewStageStyle();
      el = img;
    } else {
      const vid = document.createElement("video");
      vid.className = "preview-layer-media";
      vid.playsInline = true;
      vid.src = clip.src;
      vid.addEventListener("loadedmetadata", () => updatePreviewStageStyle());
      el = vid;
    }
    previewLayers.appendChild(el);
    visualPlayers.set(clip.id, el);
  }
  return el;
}

function applyLayerStyle(el: HTMLElement, clip: VideoClip): void {
  const sx = clip.flipH ? -1 : 1;
  const sy = clip.flipV ? -1 : 1;
  el.style.zIndex = String(clip.trackIndex + 1);

  if (state.fitMode === "blur") {
    el.style.objectFit = "contain";
    el.style.objectPosition = "center";
    el.style.transform = `scaleX(${sx}) scaleY(${sy})`;
  } else if (state.fitMode === "fit") {
    el.style.objectFit = "contain";
    el.style.objectPosition = "center";
    el.style.transform = `translate(${clip.cropX * 50}%, ${clip.cropY * 50}%) scale(${clip.zoom * sx}, ${clip.zoom * sy})`;
  } else {
    el.style.objectFit = "cover";
    const px = 50 + clip.cropX * 50;
    const py = 50 + clip.cropY * 50;
    el.style.objectPosition = `${px}% ${py}%`;
    const z = Math.max(1, clip.zoom);
    el.style.transform = `scale(${z * sx}, ${z * sy})`;
  }
}

function updateTransformBox(clip: VideoClip | undefined): void {
  if (state.fitMode !== "fit" || !clip) {
    transformBox.classList.add("hidden");
    return;
  }

  const el = visualPlayers.get(clip.id);
  if (!el) {
    transformBox.classList.add("hidden");
    return;
  }

  const natW = el instanceof HTMLVideoElement ? el.videoWidth : el.naturalWidth;
  const natH = el instanceof HTMLVideoElement ? el.videoHeight : el.naturalHeight;
  const sw = previewStage.clientWidth;
  const sh = previewStage.clientHeight;
  if (!natW || !natH || !sw || !sh) {
    transformBox.classList.add("hidden");
    return;
  }

  const containScale = Math.min(sw / natW, sh / natH);
  const boxW = natW * containScale * clip.zoom;
  const boxH = natH * containScale * clip.zoom;
  const centerX = sw / 2 + clip.cropX * (sw / 2);
  const centerY = sh / 2 + clip.cropY * (sh / 2);

  transformBox.classList.remove("hidden");
  transformBox.style.width = `${boxW}px`;
  transformBox.style.height = `${boxH}px`;
  transformBox.style.left = `${centerX - boxW / 2}px`;
  transformBox.style.top = `${centerY - boxH / 2}px`;
}

function updateSubtitleOverlay(): void {
  if (state.subtitles.length === 0) {
    previewSubOverlay.classList.add("hidden");
    return;
  }
  const active = state.subtitles.find((s) => playheadTime >= s.start && playheadTime <= s.end);
  if (active && active.text.trim()) {
    previewSubOverlay.textContent = active.text;
    previewSubOverlay.classList.remove("hidden");
  } else {
    previewSubOverlay.classList.add("hidden");
  }
}

function getNumericAspectRatio(): number {
  switch (state.aspectRatio) {
    case "9:16":
      return 9 / 16;
    case "16:9":
      return 16 / 9;
    case "1:1":
      return 1;
    case "4:5":
      return 4 / 5;
    case "custom":
      return Math.max(1, state.customAspectW) / Math.max(1, state.customAspectH);
    default:
      return 9 / 16;
  }
}

function updatePreviewStageStyle(): void {
  previewStage.className = "preview-stage";
  const availW = Math.max(120, previewWrapper.clientWidth - 32);
  const availH = Math.max(120, previewWrapper.clientHeight - 32);
  const ratio = getNumericAspectRatio();

  let stageW = availW;
  let stageH = stageW / ratio;
  if (stageH > availH) {
    stageH = availH;
    stageW = stageH * ratio;
  }
  previewStage.style.width = `${Math.floor(stageW)}px`;
  previewStage.style.height = `${Math.floor(stageH)}px`;
  previewStage.style.aspectRatio = "";

  const active = findActiveVideoClipsAtTime(playheadTime);
  const bgClip = active.find((a) => a.clip.mediaType === "video")?.clip;

  if (state.fitMode === "blur" && bgClip) {
    previewBgVideo.classList.remove("hidden");
    if (loadedBgSrc !== bgClip.src) {
      loadedBgSrc = bgClip.src;
      previewBgVideo.src = bgClip.src;
    }
    const sx = bgClip.flipH ? -1 : 1;
    const sy = bgClip.flipV ? -1 : 1;
    previewBgVideo.style.transform = `scale(${1.15 * sx}, ${1.15 * sy})`;
  } else {
    previewBgVideo.classList.add("hidden");
    if (!previewBgVideo.paused) previewBgVideo.pause();
  }

  for (const { clip } of active) {
    const el = visualPlayers.get(clip.id);
    if (el) applyLayerStyle(el, clip);
  }

  updateTransformBox(getTargetTransformClip(active));
  updateSubtitleOverlay();
}

function syncAudioPlayers(forceSeek: boolean): void {
  const active = findActiveAudioClipsAtTime(playheadTime);
  const activeIds = new Set(active.map((a) => a.clip.id));

  for (const [id, player] of audioPlayers.entries()) {
    if (!activeIds.has(id)) {
      player.pause();
    }
  }

  for (const { clip, localOffset } of active) {
    let player = audioPlayers.get(clip.id);
    if (!player) {
      player = new Audio(clip.src);
      audioPlayers.set(clip.id, player);
    } else if (player.src !== clip.src) {
      player.src = clip.src;
    }

    const targetTime = clip.startTime + localOffset;
    player.volume = clip.muted ? 0 : Math.min(1, clip.volume);

    if (player.readyState >= 1 && !player.seeking) {
      const drift = Math.abs(player.currentTime - targetTime);
      if ((forceSeek && drift > 0.05) || (!forceSeek && drift > 0.6)) {
        player.currentTime = targetTime;
      }
    }

    if (isPlaying && player.paused) {
      player.play().catch(() => {});
    } else if (!isPlaying && !player.paused) {
      player.pause();
    }
  }
}

function syncMediaToPlayhead(forceSeek = false): void {
  const totalV = getTotalVideoDuration();
  timecodeEl.textContent = `${formatTime(playheadTime)} / ${formatTime(totalV)}`;
  playheadEl.style.left = `${playheadTime * pxPerSec}px`;

  const active = findActiveVideoClipsAtTime(playheadTime);
  const activeIds = new Set(active.map((a) => a.clip.id));

  if (state.videoClips.length === 0) {
    previewEmpty.classList.remove("hidden");
  } else {
    previewEmpty.classList.add("hidden");
  }

  for (const [id, el] of visualPlayers.entries()) {
    if (!activeIds.has(id)) {
      el.style.display = "none";
      if (el instanceof HTMLVideoElement && !el.paused) {
        el.pause();
      }
    }
  }

  for (const { clip, localOffset } of active) {
    const el = getOrCreateVisualLayer(clip);
    el.style.display = "block";
    applyLayerStyle(el, clip);

    if (el instanceof HTMLVideoElement) {
      const targetSrcTime = clip.startTime + localOffset * clip.speed;
      const effVol =
        state.videoMuted || clip.muted
          ? 0
          : Math.min(1, clip.volume * state.videoVolume);
      el.volume = effVol;
      el.playbackRate = clip.speed;

      if (el.readyState >= 1) {
        const drift = Math.abs(el.currentTime - targetSrcTime);
        const needSeek = forceSeek ? drift > 0.05 : drift > 0.85 * clip.speed;
        if (needSeek && !el.seeking) {
          el.currentTime = targetSrcTime;
        }
      } else {
        const seekOnce = () => {
          el.currentTime = targetSrcTime;
          el.playbackRate = clip.speed;
          if (isPlaying && el.paused) el.play().catch(() => {});
        };
        el.addEventListener("loadedmetadata", seekOnce, { once: true });
      }

      if (isPlaying && el.paused && !el.seeking) {
        el.play().catch(() => {});
      } else if (!isPlaying && !el.paused) {
        el.pause();
      }
    }
  }

  const bgItem = active.find((a) => a.clip.mediaType === "video");
  if (state.fitMode === "blur" && bgItem) {
    const targetBg = bgItem.clip.startTime + bgItem.localOffset * bgItem.clip.speed;
    if (loadedBgSrc !== bgItem.clip.src) {
      loadedBgSrc = bgItem.clip.src;
      previewBgVideo.src = bgItem.clip.src;
    }
    previewBgVideo.playbackRate = bgItem.clip.speed;
    if (previewBgVideo.readyState >= 1 && !previewBgVideo.seeking) {
      const drift = Math.abs(previewBgVideo.currentTime - targetBg);
      if ((forceSeek && drift > 0.05) || drift > 0.85) {
        previewBgVideo.currentTime = targetBg;
      }
    }
    if (isPlaying && previewBgVideo.paused && !previewBgVideo.seeking) {
      previewBgVideo.play().catch(() => {});
    } else if (!isPlaying && !previewBgVideo.paused) {
      previewBgVideo.pause();
    }
  } else if (!previewBgVideo.paused) {
    previewBgVideo.pause();
  }

  syncAudioPlayers(forceSeek);
  updatePreviewStageStyle();
}

function togglePlay(): void {
  if (state.videoClips.length === 0 && state.audioClips.length === 0) return;
  isPlaying = !isPlaying;
  updatePlayButtonIcon();

  if (isPlaying) {
    const total = Math.max(
      getTotalVideoDuration(),
      ...state.audioClips.map((a) => a.timelineStart + clipDur(a)),
      0
    );
    if (playheadTime >= total - 0.05) {
      playheadTime = 0;
    }
    syncMediaToPlayhead(true);
    lastFrameTs = performance.now();
    rafId = requestAnimationFrame(tickPlayback);
  } else {
    for (const el of visualPlayers.values()) {
      if (el instanceof HTMLVideoElement) el.pause();
    }
    previewBgVideo.pause();
    for (const player of audioPlayers.values()) player.pause();
    if (rafId !== null) cancelAnimationFrame(rafId);
    rafId = null;
  }
}

function tickPlayback(now: number): void {
  if (!isPlaying) return;
  const dt = Math.min(0.1, (now - lastFrameTs) / 1000);
  lastFrameTs = now;
  playheadTime += dt;

  const total = Math.max(
    getTotalVideoDuration(),
    ...state.audioClips.map((a) => a.timelineStart + clipDur(a)),
    0
  );
  if (playheadTime >= total) {
    playheadTime = total;
    isPlaying = false;
    updatePlayButtonIcon();
    for (const el of visualPlayers.values()) {
      if (el instanceof HTMLVideoElement) el.pause();
    }
    previewBgVideo.pause();
    for (const player of audioPlayers.values()) player.pause();
    syncMediaToPlayhead(true);
    return;
  }

  syncMediaToPlayhead(false);
  rafId = requestAnimationFrame(tickPlayback);
}

function seekTo(time: number): void {
  const maxT = getTotalTimelineDuration();
  playheadTime = Math.max(0, Math.min(time, maxT));
  syncMediaToPlayhead(true);
}

// --- Rendering & Live Drag ---
function clampNonOverlappingStart(
  proposed: number,
  clipId: string,
  trackIndex: number,
  dur: number,
  peers: { id: string; trackIndex: number; timelineStart: number; startTime: number; endTime: number; speed?: number }[]
): number {
  let start = Math.max(0, proposed);
  const others = peers
    .filter((c) => c.id !== clipId && c.trackIndex === trackIndex)
    .sort((a, b) => a.timelineStart - b.timelineStart);

  for (const o of others) {
    const oStart = o.timelineStart;
    const oEnd = o.timelineStart + clipDur(o);
    if (start < oEnd && start + dur > oStart) {
      const snapLeft = oStart - dur;
      const snapRight = oEnd;
      if (snapLeft >= 0 && Math.abs(start - snapLeft) <= Math.abs(start - snapRight)) {
        start = snapLeft;
      } else {
        start = snapRight;
      }
    }
  }
  return Math.max(0, start);
}

function attachClipDrag(
  el: HTMLElement,
  kind: "video" | "audio",
  clip: VideoClip | AudioClip,
  onSelect: () => void
): void {
  el.addEventListener("mousedown", (e) => {
    e.stopPropagation();
    onSelect();

    const startX = e.clientX;
    const startY = e.clientY;
    const origStart = clip.timelineStart;
    const origTrack = clip.trackIndex;
    const dur = clipDur(clip);
    let moved = false;

    const badge = document.createElement("span");
    badge.className = "clip-drag-badge hidden";
    el.appendChild(badge);

    const onMove = (ev: MouseEvent) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if ((Math.abs(dx) > 3 || Math.abs(dy) > 12) && !moved) {
        pushUndo();
        moved = true;
        el.classList.add("dragging");
        badge.classList.remove("hidden");
      }
      if (!moved) return;

      const laneShift = Math.round(dy / 46);
      let targetTrack = origTrack;
      if (kind === "video") {
        targetTrack = Math.max(0, origTrack - laneShift);
      } else {
        targetTrack = Math.max(0, origTrack + (laneShift < 0 ? Math.abs(laneShift) : laneShift));
      }

      const peers = kind === "video" ? state.videoClips : state.audioClips;
      const clampedStart = clampNonOverlappingStart(
        origStart + dx / pxPerSec,
        clip.id,
        targetTrack,
        dur,
        peers
      );

      clip.trackIndex = targetTrack;
      clip.timelineStart = clampedStart;
      el.style.left = `${clampedStart * pxPerSec}px`;
      el.style.transform = `translateY(${dy}px)`;
      badge.textContent = formatTime(clampedStart).slice(0, 7);
    };

    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      el.classList.remove("dragging");
      el.style.transform = "";
      badge.remove();
      if (moved) {
        renderTimeline();
        renderInspector();
        syncMediaToPlayhead(true);
      }
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  });
}

function closeGapBetweenClips(
  kind: "video" | "audio",
  trackIndex: number,
  rightClipStart: number,
  targetStart: number
): void {
  const delta = rightClipStart - targetStart;
  if (delta <= 0.01) return;
  pushUndo();
  const list = kind === "video" ? state.videoClips : state.audioClips;
  for (const c of list) {
    if (c.trackIndex === trackIndex && c.timelineStart >= rightClipStart - 0.01) {
      c.timelineStart = Math.max(0, c.timelineStart - delta);
    }
  }
  renderTimeline();
  syncMediaToPlayhead(true);
}

function joinAllGaps(): void {
  let changed = false;
  const compactTrack = (list: { trackIndex: number; timelineStart: number; startTime: number; endTime: number; speed?: number }[]) => {
    const tracks = Array.from(new Set(list.map((c) => c.trackIndex)));
    for (const t of tracks) {
      const clips = list.filter((c) => c.trackIndex === t).sort((a, b) => a.timelineStart - b.timelineStart);
      let cursor = 0;
      for (const c of clips) {
        if (Math.abs(c.timelineStart - cursor) > 0.02) {
          if (!changed) {
            pushUndo();
            changed = true;
          }
          c.timelineStart = cursor;
        }
        cursor += clipDur(c);
      }
    }
  };
  compactTrack(state.videoClips);
  compactTrack(state.audioClips);
  if (changed) {
    renderTimeline();
    syncMediaToPlayhead(true);
  }
}

function renderTimeline(): void {
  const totalSec = getTotalTimelineDuration();
  const widthPx = Math.max(timelineScroll.clientWidth, (totalSec + 4) * pxPerSec);
  timelineCanvas.style.width = `${widthPx}px`;

  timeRuler.innerHTML = "";
  const step = pxPerSec >= 60 ? 1 : pxPerSec >= 25 ? 2 : pxPerSec >= 10 ? 5 : pxPerSec >= 4 ? 15 : 30;
  for (let s = 0; s <= totalSec + 4; s += step) {
    const tick = document.createElement("div");
    tick.className = "ruler-tick";
    tick.style.left = `${s * pxPerSec}px`;
    tick.textContent = formatTime(s).slice(0, 5);
    timeRuler.appendChild(tick);
  }

  const videoTrackIndices = Array.from(
    new Set(state.videoClips.map((c) => c.trackIndex))
  ).sort((a, b) => b - a);
  if (videoTrackIndices.length === 0) videoTrackIndices.push(0);

  const audioTrackIndices = Array.from(
    new Set(state.audioClips.map((c) => c.trackIndex))
  ).sort((a, b) => a - b);
  if (audioTrackIndices.length === 0) audioTrackIndices.push(0);

  timelineHeaders.innerHTML = '<div class="ruler-corner">Tempo</div>';
  tracksLanes.innerHTML = "";

  for (const tIdx of videoTrackIndices) {
    const trackColor = getTrackColor("video", tIdx);
    const trackBg = hexToRgba(trackColor, 0.28);

    const header = document.createElement("div");
    header.className = "track-header";
    header.style.setProperty("--track-color", trackColor);
    const hasImage = state.videoClips.some((c) => c.trackIndex === tIdx && c.mediaType === "image");
    header.innerHTML = hasImage
      ? `<svg class="ico" viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/></svg><span>Camada ${tIdx + 1}</span>`
      : `<svg class="ico" viewBox="0 0 24 24"><rect x="2" y="4" width="20" height="16" rx="2"/><polygon points="10 9 16 12 10 15 10 9"/></svg><span>Camada ${tIdx + 1}</span>`;
    timelineHeaders.appendChild(header);

    const lane = document.createElement("div");
    lane.className = "track-lane";

    const trackClips = state.videoClips
      .filter((c) => c.trackIndex === tIdx)
      .sort((a, b) => a.timelineStart - b.timelineStart);

    for (let idx = 0; idx < trackClips.length; idx++) {
      const clip = trackClips[idx];
      const dur = clipDur(clip);

      // Render 1-click Join button in any gap before this clip (between consecutive clips)
      if (idx > 0) {
        const prev = trackClips[idx - 1];
        const prevEnd = prev.timelineStart + clipDur(prev);
        const gap = clip.timelineStart - prevEnd;
        if (gap > 0.08) {
          const gapPx = gap * pxPerSec;
          const joinBtn = document.createElement("button");
          joinBtn.className = "gap-join-btn";
          joinBtn.title = "Juntar os dois clipes";
          joinBtn.style.left = `${prevEnd * pxPerSec + 2}px`;
          joinBtn.style.width = `${Math.max(22, gapPx - 4)}px`;
          joinBtn.textContent = gapPx >= 64 ? "Juntar" : "><";
          joinBtn.onclick = (ev) => {
            ev.stopPropagation();
            closeGapBetweenClips("video", tIdx, clip.timelineStart, prevEnd);
          };
          lane.appendChild(joinBtn);
        }
      }

      const el = document.createElement("div");
      el.className = "clip";
      el.style.setProperty("--track-color", trackColor);
      el.style.setProperty("--track-bg", trackBg);
      if (selectedClip?.type === "video" && selectedClip.id === clip.id) {
        el.classList.add("selected");
      }
      el.style.left = `${clip.timelineStart * pxPerSec}px`;
      el.style.width = `${Math.max(36, dur * pxPerSec)}px`;

      const thumbHtml = clip.thumbUrl
        ? `<img class="clip-thumb" src="${clip.thumbUrl}" alt="" />`
        : "";
      const tags: string[] = [`${dur.toFixed(1)}s`];
      if (clip.speed !== 1) tags.push(`${clip.speed}x`);
      if (clip.muted && clip.mediaType === "video") tags.push("Mudo");
      if (clip.bgRemoveEnabled) tags.push("Chroma");
      if (clip.flipH || clip.flipV) tags.push("Esp.");

      el.innerHTML = `
        <div class="clip-accent-bar"></div>
        ${thumbHtml}
        <div class="clip-info">
          <span class="clip-title">${clip.name}</span>
          <span class="clip-meta">${tags.join(" • ")}</span>
        </div>
      `;

      attachClipDrag(el, "video", clip, () => {
        selectedClip = { type: "video", id: clip.id };
        switchTab("edit");
        renderTimeline();
        renderInspector();
        updatePreviewStageStyle();
      });
      lane.appendChild(el);
    }

    tracksLanes.appendChild(lane);
  }

  for (const tIdx of audioTrackIndices) {
    const trackColor = getTrackColor("audio", tIdx);
    const trackBg = hexToRgba(trackColor, 0.28);

    const header = document.createElement("div");
    header.className = "track-header";
    header.style.setProperty("--track-color", trackColor);
    header.innerHTML = `<svg class="ico" viewBox="0 0 24 24"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg><span>Áudio ${tIdx + 1}</span>`;
    timelineHeaders.appendChild(header);

    const lane = document.createElement("div");
    lane.className = "track-lane";

    const trackAudios = state.audioClips
      .filter((c) => c.trackIndex === tIdx)
      .sort((a, b) => a.timelineStart - b.timelineStart);

    for (let idx = 0; idx < trackAudios.length; idx++) {
      const aclip = trackAudios[idx];
      const dur = clipDur(aclip);

      if (idx > 0) {
        const prev = trackAudios[idx - 1];
        const prevEnd = prev.timelineStart + clipDur(prev);
        const gap = aclip.timelineStart - prevEnd;
        if (gap > 0.08) {
          const gapPx = gap * pxPerSec;
          const joinBtn = document.createElement("button");
          joinBtn.className = "gap-join-btn";
          joinBtn.title = "Juntar clipes de áudio";
          joinBtn.style.left = `${prevEnd * pxPerSec + 2}px`;
          joinBtn.style.width = `${Math.max(22, gapPx - 4)}px`;
          joinBtn.textContent = gapPx >= 64 ? "Juntar" : "><";
          joinBtn.onclick = (ev) => {
            ev.stopPropagation();
            closeGapBetweenClips("audio", tIdx, aclip.timelineStart, prevEnd);
          };
          lane.appendChild(joinBtn);
        }
      }

      const el = document.createElement("div");
      el.className = "clip";
      el.style.setProperty("--track-color", trackColor);
      el.style.setProperty("--track-bg", trackBg);
      if (selectedClip?.type === "audio" && selectedClip.id === aclip.id) {
        el.classList.add("selected");
      }
      el.style.left = `${aclip.timelineStart * pxPerSec}px`;
      el.style.width = `${Math.max(36, dur * pxPerSec)}px`;
      el.innerHTML = `
        <div class="clip-accent-bar"></div>
        <div class="clip-info">
          <span class="clip-title">${aclip.name}</span>
          <span class="clip-meta">${dur.toFixed(1)}s${aclip.muted ? " • Mudo" : ""}</span>
        </div>
      `;
      attachClipDrag(el, "audio", aclip, () => {
        selectedClip = { type: "audio", id: aclip.id };
        switchTab("edit");
        renderTimeline();
        renderInspector();
      });
      lane.appendChild(el);
    }

    tracksLanes.appendChild(lane);
  }

  playheadEl.style.left = `${playheadTime * pxPerSec}px`;
}

function renderSubtitlesPanel(): void {
  if (state.subtitles.length === 0) {
    subtitlesPanel.classList.add("hidden");
    return;
  }
  subtitlesPanel.classList.remove("hidden");
  subCountEl.textContent = String(state.subtitles.length);
  subtitlesList.innerHTML = "";

  for (const seg of state.subtitles) {
    const row = document.createElement("div");
    row.className = "sub-row";
    row.innerHTML = `
      <small>${formatTime(seg.start)} → ${formatTime(seg.end)}</small>
      <input type="text" value="${seg.text.replace(/"/g, "&quot;")}" />
    `;
    const inp = row.querySelector("input") as HTMLInputElement;
    inp.oninput = () => {
      seg.text = inp.value;
      hasUnsavedChanges = true;
      updateSubtitleOverlay();
    };
    row.onclick = () => seekTo(seg.start);
    subtitlesList.appendChild(row);
  }
}

function renderInspector(): void {
  if (!selectedClip) {
    inspectorBadge.textContent = "Nada selecionado";
    inspectorBody.innerHTML =
      '<p class="empty-msg">Clique em um vídeo, imagem ou áudio na timeline para ajustar velocidade, volume, espelhamento ou posição.</p>';
    return;
  }

  if (selectedClip.type === "video") {
    const clip = state.videoClips.find((c) => c.id === selectedClip?.id);
    if (!clip) return;
    inspectorBadge.textContent = `${clip.mediaType === "image" ? "Imagem" : "Vídeo"} • Camada ${clip.trackIndex + 1}`;

    const mediaSpecificControls =
      clip.mediaType === "video"
        ? `
      <div class="field">
        <div class="field-row"><label>Velocidade</label><span id="ins-spd-val">${clip.speed.toFixed(2)}x</span></div>
        <div class="speed-pills">
          <button class="speed-pill ${clip.speed === 0.5 ? "active" : ""}" data-spd="0.5">0.5x</button>
          <button class="speed-pill ${clip.speed === 1 ? "active" : ""}" data-spd="1">1x</button>
          <button class="speed-pill ${clip.speed === 1.5 ? "active" : ""}" data-spd="1.5">1.5x</button>
          <button class="speed-pill ${clip.speed === 2 ? "active" : ""}" data-spd="2">2x</button>
        </div>
        <input id="ins-speed" type="range" min="0.25" max="4" step="0.05" value="${clip.speed}" />
      </div>
      <div class="field">
        <div class="field-row">
          <label>Volume do Clipe</label>
          <span>${Math.round(clip.volume * 100)}%</span>
        </div>
        <input id="ins-vol" type="range" min="0" max="1.5" step="0.05" value="${clip.volume}" />
      </div>
      <div class="field">
        <label><input id="ins-mute" type="checkbox" ${clip.muted ? "checked" : ""} /> Silenciar este clipe</label>
      </div>`
        : `
      <div class="field">
        <div class="field-row">
          <label>Duração da Imagem (s)</label>
          <span id="ins-dur-val">${clipDur(clip).toFixed(1)}s</span>
        </div>
        <input id="ins-img-dur" type="range" min="0.5" max="30" step="0.5" value="${clipDur(clip)}" />
      </div>`;

    inspectorBody.innerHTML = `
      <div class="field">
        <div class="field-row"><strong>${clip.name}</strong><span>${clipDur(clip).toFixed(1)}s</span></div>
      </div>
      ${mediaSpecificControls}
      <div class="field">
        <div class="field-row"><label>Tamanho / Zoom</label><span>${clip.zoom.toFixed(2)}x</span></div>
        <input id="ins-zoom" type="range" min="0.2" max="3" step="0.05" value="${clip.zoom}" />
      </div>
      <div class="field">
        <div class="field-row"><label>Posição Horizontal</label><span>${Math.round(clip.cropX * 100)}%</span></div>
        <input id="ins-cx" type="range" min="-1.5" max="1.5" step="0.05" value="${clip.cropX}" />
      </div>
      <div class="field">
        <div class="field-row"><label>Posição Vertical</label><span>${Math.round(clip.cropY * 100)}%</span></div>
        <input id="ins-cy" type="range" min="-1.5" max="1.5" step="0.05" value="${clip.cropY}" />
      </div>
      <div class="inspector-actions">
        <button id="ins-fliph" class="btn btn-secondary btn-toggle ${clip.flipH ? "active" : ""}">Espelhar H</button>
        <button id="ins-flipv" class="btn btn-secondary btn-toggle ${clip.flipV ? "active" : ""}">Espelhar V</button>
      </div>
    `;

    if (clip.mediaType === "video") {
      document.querySelectorAll<HTMLButtonElement>(".speed-pill").forEach((btn) => {
        btn.onclick = () => {
          pushUndo();
          clip.speed = parseFloat(btn.dataset.spd || "1");
          renderInspector();
          renderTimeline();
          syncMediaToPlayhead(false);
        };
      });
      (document.getElementById("ins-speed") as HTMLInputElement).oninput = (e) => {
        clip.speed = parseFloat((e.target as HTMLInputElement).value);
        document.getElementById("ins-spd-val")!.textContent = `${clip.speed.toFixed(2)}x`;
        hasUnsavedChanges = true;
        renderTimeline();
        syncMediaToPlayhead(false);
      };
      (document.getElementById("ins-vol") as HTMLInputElement).oninput = (e) => {
        clip.volume = parseFloat((e.target as HTMLInputElement).value);
        hasUnsavedChanges = true;
        syncMediaToPlayhead(false);
      };
      (document.getElementById("ins-mute") as HTMLInputElement).onchange = (e) => {
        pushUndo();
        clip.muted = (e.target as HTMLInputElement).checked;
        renderTimeline();
        syncMediaToPlayhead(false);
      };
    } else {
      (document.getElementById("ins-img-dur") as HTMLInputElement).oninput = (e) => {
        const d = parseFloat((e.target as HTMLInputElement).value);
        clip.endTime = clip.startTime + d;
        hasUnsavedChanges = true;
        document.getElementById("ins-dur-val")!.textContent = `${d.toFixed(1)}s`;
        renderTimeline();
      };
    }

    (document.getElementById("ins-zoom") as HTMLInputElement).oninput = (e) => {
      clip.zoom = parseFloat((e.target as HTMLInputElement).value);
      hasUnsavedChanges = true;
      updatePreviewStageStyle();
    };
    (document.getElementById("ins-cx") as HTMLInputElement).oninput = (e) => {
      clip.cropX = parseFloat((e.target as HTMLInputElement).value);
      hasUnsavedChanges = true;
      updatePreviewStageStyle();
    };
    (document.getElementById("ins-cy") as HTMLInputElement).oninput = (e) => {
      clip.cropY = parseFloat((e.target as HTMLInputElement).value);
      hasUnsavedChanges = true;
      updatePreviewStageStyle();
    };
    (document.getElementById("ins-fliph") as HTMLButtonElement).onclick = () => {
      pushUndo();
      clip.flipH = !clip.flipH;
      renderInspector();
      renderTimeline();
      updatePreviewStageStyle();
    };
    (document.getElementById("ins-flipv") as HTMLButtonElement).onclick = () => {
      pushUndo();
      clip.flipV = !clip.flipV;
      renderInspector();
      renderTimeline();
      updatePreviewStageStyle();
    };
  } else {
    const aclip = state.audioClips.find((c) => c.id === selectedClip?.id);
    if (!aclip) return;
    inspectorBadge.textContent = `Áudio ${aclip.trackIndex + 1}`;
    inspectorBody.innerHTML = `
      <div class="field">
        <div class="field-row"><strong>${aclip.name}</strong><span>${clipDur(aclip).toFixed(1)}s</span></div>
      </div>
      <div class="field">
        <div class="field-row">
          <label>Volume da Música</label>
          <span>${Math.round(aclip.volume * 100)}%</span>
        </div>
        <input id="ins-avol" type="range" min="0" max="1.5" step="0.05" value="${aclip.volume}" />
      </div>
      <div class="field">
        <label><input id="ins-amute" type="checkbox" ${aclip.muted ? "checked" : ""} /> Silenciar faixa</label>
      </div>
      <p class="hint">Arraste o clipe na timeline para ajustar em que momento a música começa ou criar camadas.</p>
    `;

    (document.getElementById("ins-avol") as HTMLInputElement).oninput = (e) => {
      aclip.volume = parseFloat((e.target as HTMLInputElement).value);
      hasUnsavedChanges = true;
      syncMediaToPlayhead(false);
    };
    (document.getElementById("ins-amute") as HTMLInputElement).onchange = (e) => {
      pushUndo();
      aclip.muted = (e.target as HTMLInputElement).checked;
      renderTimeline();
      syncMediaToPlayhead(false);
    };
  }
}

function renderShortcutBadges(): void {
  document.querySelectorAll<HTMLElement>("[data-shortcut-label]").forEach((el) => {
    const action = el.dataset.shortcutLabel as ShortcutAction;
    el.textContent = formatShortcutDisplay(shortcuts[action] || "");
  });
}

function renderShortcutsModal(): void {
  shortcutsList.innerHTML = "";
  (Object.keys(SHORTCUT_LABELS) as ShortcutAction[]).forEach((action) => {
    const row = document.createElement("div");
    row.className = "shortcut-row";
    const isRec = recordingAction === action;
    row.innerHTML = `
      <span>${SHORTCUT_LABELS[action]}</span>
      <button class="shortcut-key-btn ${isRec ? "recording" : ""}">
        ${isRec ? "Pressione tecla..." : formatShortcutDisplay(shortcuts[action])}
      </button>
    `;
    const btn = row.querySelector("button") as HTMLButtonElement;
    btn.onclick = () => {
      recordingAction = action;
      renderShortcutsModal();
    };
    shortcutsList.appendChild(row);
  });
}

function renderAll(): void {
  renderTimeline();
  renderInspector();
  renderSubtitlesPanel();
  renderShortcutBadges();
  updatePreviewStageStyle();
}

// --- Creative & AI Tools ---
async function runTranscription(autoApplyCaptions: boolean): Promise<void> {
  const clip = getSelectedOrPrimaryVideoClip();
  if (!clip || clip.mediaType !== "video") {
    alert("Adicione ou selecione um vídeo com áudio primeiro.");
    return;
  }

  modalTranscript.classList.remove("hidden");
  transcriptStatus.textContent = "Transcrevendo áudio com Whisper (pode levar alguns segundos na 1ª vez)...";
  transcriptText.value = "";

  try {
    const lang = transcriptLang.value || "auto";
    const quality = transcriptQuality.value || "small";
    const segments = await invoke<SubtitleSegment[]>("transcribe_media", {
      path: clip.path,
      language: lang,
      quality,
    });
    lastSegments = segments.map((s) => ({
      ...s,
      start: Math.max(0, (s.start - clip.startTime) / clip.speed + clip.timelineStart),
      end: Math.max(0.1, (s.end - clip.startTime) / clip.speed + clip.timelineStart),
    }));

    if (lastSegments.length === 0) {
      transcriptStatus.textContent = "Nenhuma fala detectada neste vídeo.";
      return;
    }

    transcriptText.value = lastSegments
      .map((s) => `[${formatTime(s.start)}] ${s.text}`)
      .join("\n");
    transcriptStatus.textContent = `Transcrição concluída (${lastSegments.length} trechos)!`;

    if (autoApplyCaptions) {
      pushUndo();
      state.subtitles = lastSegments;
      renderSubtitlesPanel();
      updateSubtitleOverlay();
    }
  } catch (err) {
    transcriptStatus.textContent = `Erro: ${String(err)}`;
  }
}

function openBgRemoveModal(): void {
  const clip = getSelectedOrPrimaryVideoClip();
  const info = document.getElementById("bgremove-target-info") as HTMLParagraphElement;
  const btnCutout = document.getElementById("btn-smart-cutout") as HTMLButtonElement;
  if (!clip) {
    alert("Adicione ou selecione um vídeo ou imagem na timeline primeiro.");
    return;
  }
  info.textContent = `Editando: ${clip.name}`;
  (document.getElementById("bg-enable") as HTMLInputElement).checked = clip.bgRemoveEnabled;
  (document.getElementById("bg-color") as HTMLInputElement).value = clip.bgRemoveColor;
  (document.getElementById("bg-sim") as HTMLInputElement).value = String(clip.bgRemoveSimilarity);
  (document.getElementById("bg-sim-val") as HTMLSpanElement).textContent = `${Math.round(clip.bgRemoveSimilarity * 100)}%`;
  (document.getElementById("bg-blend") as HTMLInputElement).value = String(clip.bgRemoveBlend);
  (document.getElementById("bg-blend-val") as HTMLSpanElement).textContent = `${Math.round(clip.bgRemoveBlend * 100)}%`;

  btnCutout.classList.toggle("hidden", clip.mediaType !== "image");
  modalBgRemove.classList.remove("hidden");
}

async function runSmartImageCutout(): Promise<void> {
  const clip = getSelectedOrPrimaryVideoClip();
  if (!clip || clip.mediaType !== "image") return;
  const el = visualPlayers.get(clip.id);
  if (!(el instanceof HTMLImageElement) || !el.naturalWidth) return;

  const canvas = document.createElement("canvas");
  canvas.width = el.naturalWidth;
  canvas.height = el.naturalHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  ctx.drawImage(el, 0, 0);
  const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const d = imgData.data;

  // Sample 4 corners to detect solid/gradient background color
  const corners = [
    0,
    (canvas.width - 1) * 4,
    (canvas.height - 1) * canvas.width * 4,
    ((canvas.height - 1) * canvas.width + canvas.width - 1) * 4,
  ];
  let br = 0, bg = 0, bb = 0;
  for (const idx of corners) {
    br += d[idx];
    bg += d[idx + 1];
    bb += d[idx + 2];
  }
  br /= 4; bg /= 4; bb /= 4;

  const sim = parseFloat((document.getElementById("bg-sim") as HTMLInputElement).value) * 440;
  for (let i = 0; i < d.length; i += 4) {
    const dist = Math.hypot(d[i] - br, d[i + 1] - bg, d[i + 2] - bb);
    if (dist < sim) {
      d[i + 3] = 0;
    } else if (dist < sim * 1.25) {
      d[i + 3] = Math.round(((dist - sim) / (sim * 0.25)) * 255);
    }
  }
  ctx.putImageData(imgData, 0, 0);

  const outPath = await save({
    defaultPath: `${clip.name.replace(/\.[^.]+$/, "")}-sem-fundo.png`,
    filters: [{ name: "PNG Transparente", extensions: ["png"] }],
  });
  if (!outPath) return;

  const dataUrl = canvas.toDataURL("image/png");
  await invoke("save_base64_file", { path: outPath, base64Data: dataUrl });

  pushUndo();
  clip.path = outPath;
  clip.src = convertFileSrc(outPath);
  clip.thumbUrl = clip.src;
  el.src = clip.src;
  modalBgRemove.classList.add("hidden");
  renderAll();
}

function getCoverDimensions(): { w: number; h: number } {
  if (state.aspectRatio === "16:9") return { w: 960, h: 540 };
  if (state.aspectRatio === "1:1") return { w: 720, h: 720 };
  if (state.aspectRatio === "4:5") return { w: 720, h: 900 };
  if (state.aspectRatio === "custom") {
    const cw = Math.max(1, state.customAspectW);
    const ch = Math.max(1, state.customAspectH);
    return cw >= ch
      ? { w: Math.round(540 * (cw / ch)), h: 540 }
      : { w: 540, h: Math.round(540 * (ch / cw)) };
  }
  return { w: 540, h: 960 };
}

function drawRoundedRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawCoverCanvas(): void {
  const { w, h } = getCoverDimensions();
  coverCanvas.width = w;
  coverCanvas.height = h;
  const previewH = w > h ? Math.round(240 * (h / w)) : Math.min(390, Math.round(240 * (h / w)));
  coverCanvas.style.width = "240px";
  coverCanvas.style.height = `${previewH}px`;

  const ctx = coverCanvas.getContext("2d")!;
  ctx.fillStyle = "#05070b";
  ctx.fillRect(0, 0, w, h);

  // Draw background source
  const srcEl = coverSourceImg ?? (() => {
    const active = findActiveVideoClipsAtTime(playheadTime);
    const first = active[0]?.clip;
    return first ? visualPlayers.get(first.id) ?? null : null;
  })();

  if (srcEl) {
    const nw = srcEl instanceof HTMLVideoElement ? srcEl.videoWidth : srcEl.naturalWidth;
    const nh = srcEl instanceof HTMLVideoElement ? srcEl.videoHeight : srcEl.naturalHeight;
    if (nw > 0 && nh > 0) {
      if (coverBgMode === "blur") {
        const bgScale = Math.max(w / nw, h / nh) * 1.08;
        ctx.save();
        ctx.filter = "blur(18px) brightness(0.6)";
        ctx.drawImage(srcEl, (w - nw * bgScale) / 2, (h - nh * bgScale) / 2, nw * bgScale, nh * bgScale);
        ctx.restore();
        const fgScale = Math.min(w / nw, h / nh);
        ctx.drawImage(srcEl, (w - nw * fgScale) / 2, (h - nh * fgScale) / 2, nw * fgScale, nh * fgScale);
      } else if (coverBgMode === "crop") {
        const sc = Math.max(w / nw, h / nh);
        ctx.drawImage(srcEl, (w - nw * sc) / 2, (h - nh * sc) / 2, nw * sc, nh * sc);
      } else {
        const sc = Math.min(w / nw, h / nh);
        ctx.drawImage(srcEl, (w - nw * sc) / 2, (h - nh * sc) / 2, nw * sc, nh * sc);
      }
    }
  }

  if (coverTemplate === "cinema") {
    const grad = ctx.createLinearGradient(0, h * 0.45, 0, h);
    grad.addColorStop(0, "rgba(0,0,0,0)");
    grad.addColorStop(1, "rgba(0,0,0,0.85)");
    ctx.fillStyle = grad;
    ctx.fillRect(0, h * 0.45, w, h * 0.55);
  }

  const title = (document.getElementById("cover-title") as HTMLTextAreaElement).value.trim();
  const subtitle = (document.getElementById("cover-subtitle") as HTMLInputElement).value.trim();
  const color = (document.getElementById("cover-color") as HTMLInputElement).value;
  const accent = (document.getElementById("cover-accent") as HTMLInputElement).value;
  const font = (document.getElementById("cover-font") as HTMLSelectElement).value;
  const size = parseInt((document.getElementById("cover-size") as HTMLInputElement).value, 10);
  const tiltDeg = parseInt((document.getElementById("cover-tilt") as HTMLInputElement).value, 10);

  const cx = w * coverTextX;
  const cy = h * coverTextY;

  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate((tiltDeg * Math.PI) / 180);
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  const lines = title ? title.split("\n").filter((l) => l.trim().length > 0) : [];
  const lineH = size * 1.15;
  const startY = -((lines.length - 1) * lineH) / 2;

  if (lines.length > 0) {
    ctx.font = `900 ${size}px ${font}`;
    const maxLineW = Math.min(w - 48, Math.max(...lines.map((l) => ctx.measureText(l).width)));
    const totalH = lines.length * lineH + 22;

    if (coverTemplate === "pill") {
      ctx.fillStyle = accent;
      drawRoundedRect(ctx, -(maxLineW + 44) / 2, -totalH / 2, maxLineW + 44, totalH, 16);
      ctx.fill();
    } else if (coverTemplate === "impact") {
      ctx.fillStyle = accent;
      ctx.fillRect(-(maxLineW + 40) / 2, -totalH / 2, maxLineW + 40, totalH);
      ctx.lineWidth = 4;
      ctx.strokeStyle = "#000000";
      ctx.strokeRect(-(maxLineW + 40) / 2, -totalH / 2, maxLineW + 40, totalH);
    }

    lines.forEach((line, idx) => {
      const ly = startY + idx * lineH;
      if (coverTemplate === "neon") {
        ctx.shadowColor = accent;
        ctx.shadowBlur = 22;
        ctx.lineWidth = 4;
        ctx.strokeStyle = accent;
        ctx.strokeText(line, 0, ly, w - 50);
      } else if (coverTemplate === "classic" || coverTemplate === "cinema") {
        ctx.shadowColor = "rgba(0,0,0,0.85)";
        ctx.shadowBlur = 10;
        ctx.lineWidth = Math.max(5, Math.round(size * 0.14));
        ctx.strokeStyle = "#000000";
        ctx.strokeText(line, 0, ly, w - 50);
      }
      ctx.fillStyle = color;
      ctx.fillText(line, 0, ly, w - 50);
      ctx.shadowBlur = 0;
    });
  }

  if (subtitle) {
    const subSize = Math.max(18, Math.round(size * 0.45));
    const subY = (lines.length * lineH) / 2 + subSize * 0.85;
    ctx.font = `700 ${subSize}px ${font}`;
    const sw = Math.min(w - 60, ctx.measureText(subtitle).width + 26);
    ctx.fillStyle = "rgba(0,0,0,0.72)";
    drawRoundedRect(ctx, -sw / 2, subY - subSize * 0.7, sw, subSize * 1.4, 8);
    ctx.fill();
    ctx.fillStyle = accent;
    ctx.fillText(subtitle, 0, subY, w - 70);
  }

  ctx.restore();
}

async function openCoverModal(): Promise<void> {
  coverSourceImg = null;
  coverTextX = 0.5;
  coverTextY = 0.5;

  const slider = document.getElementById("cover-frame-slider") as HTMLInputElement;
  const clip = getSelectedOrPrimaryVideoClip();
  const maxDur = clip ? clip.endTime : Math.max(1, getTotalVideoDuration());
  slider.min = clip ? String(clip.startTime) : "0";
  slider.max = String(maxDur);
  slider.value = String(playheadTime);
  document.getElementById("cover-time-val")!.textContent = formatTime(playheadTime);

  drawCoverCanvas();
  modalCover.classList.remove("hidden");
}

async function runCarouselExport(): Promise<void> {
  const clip = getSelectedOrPrimaryVideoClip();
  if (!clip || clip.mediaType !== "video") {
    alert("Adicione ou selecione um vídeo primeiro.");
    return;
  }
  const dir = await open({ directory: true, title: "Escolha a pasta para salvar os slides" });
  if (!dir || Array.isArray(dir)) return;

  const count = parseInt((document.getElementById("carousel-count") as HTMLSelectElement).value || "5", 10);
  const resVal = (document.getElementById("export-resolution") as HTMLSelectElement).value || "1080p";
  const statusEl = document.getElementById("carousel-status") as HTMLParagraphElement;
  const previewEl = document.getElementById("carousel-preview") as HTMLDivElement;

  statusEl.textContent = "Extraindo slides com FFmpeg...";
  previewEl.innerHTML = "";

  try {
    const files = await invoke<string[]>("export_carousel", {
      path: clip.path,
      count,
      aspectRatio: state.aspectRatio,
      customW: state.customAspectW,
      customH: state.customAspectH,
      resolution: resVal,
      outputDir: dir,
    });
    statusEl.textContent = `${files.length} slides salvos em: ${dir}`;
    for (const f of files) {
      const img = document.createElement("img");
      img.src = convertFileSrc(f);
      previewEl.appendChild(img);
    }
  } catch (err) {
    statusEl.textContent = `Erro: ${String(err)}`;
  }
}

// --- Export ---
async function exportVideo(): Promise<void> {
  if (state.videoClips.length === 0) {
    alert("Adicione pelo menos um vídeo ou imagem na timeline antes de exportar.");
    return;
  }

  const outputPath = await save({
    defaultPath: "toktuja-export.mp4",
    filters: [{ name: "Vídeo MP4", extensions: ["mp4"] }],
  });
  if (!outputPath) return;

  modalExport.classList.remove("hidden");
  btnCloseExport.classList.add("hidden");
  exportFill.style.width = "0%";
  exportStatus.textContent = "Iniciando renderização com FFmpeg...";

  try {
    const resVal = (document.getElementById("export-resolution") as HTMLSelectElement).value || "1080p";
    const fpsVal = parseInt((document.getElementById("export-fps") as HTMLSelectElement).value || "30", 10);

    const resultPath = await invoke<string>("export_project", {
      request: {
        video_clips: state.videoClips.map((c) => ({
          path: c.path,
          media_type: c.mediaType,
          start_time: c.startTime,
          end_time: c.endTime,
          timeline_start: c.timelineStart,
          track_index: c.trackIndex,
          speed: c.speed,
          volume: c.volume,
          muted: c.muted,
          has_audio: c.hasAudio,
          crop_x: c.cropX,
          crop_y: c.cropY,
          zoom: c.zoom,
          flip_h: c.flipH,
          flip_v: c.flipV,
          bg_remove_enabled: c.bgRemoveEnabled,
          bg_remove_color: c.bgRemoveColor,
          bg_remove_similarity: c.bgRemoveSimilarity,
          bg_remove_blend: c.bgRemoveBlend,
        })),
        audio_clips: state.audioClips.map((a) => ({
          path: a.path,
          start_time: a.startTime,
          end_time: a.endTime,
          timeline_start: a.timelineStart,
          volume: a.volume,
          muted: a.muted,
        })),
        subtitles: state.subtitles,
        burn_subtitles: state.burnSubtitles,
        aspect_ratio: state.aspectRatio,
        custom_aspect_w: state.customAspectW,
        custom_aspect_h: state.customAspectH,
        resolution: resVal,
        fps: fpsVal,
        fit_mode: state.fitMode,
        video_volume: state.videoVolume,
        video_muted: state.videoMuted,
        output_path: outputPath,
      },
    });
    exportFill.style.width = "100%";
    exportStatus.textContent = `Concluído! Salvo em: ${resultPath}`;
    hasUnsavedChanges = false;
  } catch (err) {
    exportStatus.textContent = `Erro: ${String(err)}`;
  } finally {
    btnCloseExport.classList.remove("hidden");
  }
}

// --- Event Wiring ---
function initEvents(): void {
  // Sidebar Tabs
  document.querySelectorAll<HTMLButtonElement>("#sidebar-tabs .tab-btn").forEach((btn) => {
    btn.onclick = () => switchTab(btn.dataset.tab as "media" | "edit" | "tools");
  });

  document.getElementById("btn-open-draft")!.onclick = () => void openDraftDialog();
  document.getElementById("btn-save-draft")!.onclick = () => void saveDraft();
  document.getElementById("btn-add-video")!.onclick = openVideoDialog;
  document.getElementById("btn-add-image")!.onclick = openImageDialog;
  document.getElementById("btn-add-audio")!.onclick = openAudioDialog;
  document.getElementById("btn-split")!.onclick = splitAtPlayhead;
  document.getElementById("btn-trim-start")!.onclick = trimStartAtPlayhead;
  document.getElementById("btn-trim-end")!.onclick = trimEndAtPlayhead;
  document.getElementById("btn-join-all")!.onclick = joinAllGaps;
  document.getElementById("btn-delete")!.onclick = deleteSelectedClip;
  document.getElementById("btn-undo")!.onclick = undo;
  document.getElementById("btn-redo")!.onclick = redo;
  document.getElementById("btn-export")!.onclick = exportVideo;

  // Tools Tab
  document.getElementById("tool-captions")!.onclick = () => void runTranscription(true);
  document.getElementById("tool-transcribe")!.onclick = () => {
    transcriptStatus.textContent = "Selecione o idioma e clique em Iniciar Transcrição.";
    modalTranscript.classList.remove("hidden");
  };
  document.getElementById("tool-bgremove")!.onclick = openBgRemoveModal;
  document.getElementById("tool-cover")!.onclick = () => void openCoverModal();
  document.getElementById("tool-carousel")!.onclick = () => {
    (document.getElementById("carousel-status") as HTMLParagraphElement).textContent = "";
    (document.getElementById("carousel-preview") as HTMLDivElement).innerHTML = "";
    modalCarousel.classList.remove("hidden");
  };

  chkBurnSubs.onchange = () => {
    state.burnSubtitles = chkBurnSubs.checked;
    hasUnsavedChanges = true;
  };

  // Transcript Modal
  document.getElementById("btn-close-transcript")!.onclick = () => modalTranscript.classList.add("hidden");
  document.getElementById("btn-run-transcribe")!.onclick = () => void runTranscription(false);
  document.getElementById("btn-copy-transcript")!.onclick = () => {
    void navigator.clipboard.writeText(transcriptText.value);
    transcriptStatus.textContent = "Texto copiado para a área de transferência!";
  };
  document.getElementById("btn-save-transcript")!.onclick = async () => {
    const p = await save({ defaultPath: "transcricao.txt", filters: [{ name: "Texto", extensions: ["txt"] }] });
    if (p) await invoke("save_project_file", { path: p, content: transcriptText.value });
  };
  document.getElementById("btn-apply-captions")!.onclick = () => {
    if (lastSegments.length === 0) return;
    pushUndo();
    state.subtitles = lastSegments;
    renderSubtitlesPanel();
    updateSubtitleOverlay();
    modalTranscript.classList.add("hidden");
  };

  // Background Remover Modal
  document.getElementById("btn-close-bgremove")!.onclick = () => modalBgRemove.classList.add("hidden");
  document.querySelectorAll<HTMLButtonElement>(".color-dot").forEach((dot) => {
    dot.onclick = () => {
      (document.getElementById("bg-color") as HTMLInputElement).value = dot.dataset.color || "#00ff00";
    };
  });
  (document.getElementById("bg-sim") as HTMLInputElement).oninput = (e) => {
    const v = parseFloat((e.target as HTMLInputElement).value);
    document.getElementById("bg-sim-val")!.textContent = `${Math.round(v * 100)}%`;
  };
  (document.getElementById("bg-blend") as HTMLInputElement).oninput = (e) => {
    const v = parseFloat((e.target as HTMLInputElement).value);
    document.getElementById("bg-blend-val")!.textContent = `${Math.round(v * 100)}%`;
  };
  document.getElementById("btn-smart-cutout")!.onclick = () => void runSmartImageCutout();
  document.getElementById("btn-done-bgremove")!.onclick = () => {
    const clip = getSelectedOrPrimaryVideoClip();
    if (clip) {
      pushUndo();
      clip.bgRemoveEnabled = (document.getElementById("bg-enable") as HTMLInputElement).checked;
      clip.bgRemoveColor = (document.getElementById("bg-color") as HTMLInputElement).value;
      clip.bgRemoveSimilarity = parseFloat((document.getElementById("bg-sim") as HTMLInputElement).value);
      clip.bgRemoveBlend = parseFloat((document.getElementById("bg-blend") as HTMLInputElement).value);
      renderTimeline();
    }
    modalBgRemove.classList.add("hidden");
  };

  // Cover Creator Modal (CapCut style)
  document.getElementById("btn-close-cover")!.onclick = () => modalCover.classList.add("hidden");
  ["cover-title", "cover-subtitle", "cover-color", "cover-accent", "cover-font", "cover-size", "cover-tilt"].forEach((id) => {
    document.getElementById(id)!.oninput = () => {
      document.getElementById("cover-size-val")!.textContent = `${(document.getElementById("cover-size") as HTMLInputElement).value}px`;
      document.getElementById("cover-tilt-val")!.textContent = `${(document.getElementById("cover-tilt") as HTMLInputElement).value}°`;
      drawCoverCanvas();
    };
  });

  document.querySelectorAll<HTMLButtonElement>("#cover-templates .tpl-btn").forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll("#cover-templates .tpl-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      coverTemplate = (btn.dataset.tpl as typeof coverTemplate) || "classic";
      drawCoverCanvas();
    };
  });

  document.querySelectorAll<HTMLButtonElement>("#cover-bg-modes .tpl-btn").forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll("#cover-bg-modes .tpl-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      coverBgMode = (btn.dataset.bgmode as typeof coverBgMode) || "blur";
      drawCoverCanvas();
    };
  });

  const coverSlider = document.getElementById("cover-frame-slider") as HTMLInputElement;
  coverSlider.oninput = () => {
    const t = parseFloat(coverSlider.value);
    document.getElementById("cover-time-val")!.textContent = formatTime(t);
    coverSourceImg = null;
    const clip = getSelectedOrPrimaryVideoClip();
    if (clip && clip.mediaType === "video") {
      const el = visualPlayers.get(clip.id);
      if (el instanceof HTMLVideoElement) {
        el.currentTime = t;
        el.addEventListener("seeked", () => drawCoverCanvas(), { once: true });
      }
    }
  };

  document.getElementById("btn-cover-upload")!.onclick = async () => {
    const res = await open({
      multiple: false,
      filters: [{ name: "Imagem para Capa", extensions: ["png", "jpg", "jpeg", "webp"] }],
    });
    if (!res) return;
    const imgPath = Array.isArray(res) ? res[0] : res;
    const img = new Image();
    img.onload = () => {
      coverSourceImg = img;
      drawCoverCanvas();
    };
    img.src = convertFileSrc(imgPath);
  };

  document.getElementById("btn-cover-refresh")!.onclick = () => {
    coverSourceImg = null;
    drawCoverCanvas();
  };

  // Drag text directly on cover canvas
  coverCanvas.addEventListener("mousedown", (e) => {
    e.preventDefault();
    const rect = coverCanvas.getBoundingClientRect();
    const startX = e.clientX;
    const startY = e.clientY;
    const origX = coverTextX;
    const origY = coverTextY;

    const onMove = (ev: MouseEvent) => {
      coverTextX = Math.max(0.1, Math.min(0.9, origX + (ev.clientX - startX) / rect.width));
      coverTextY = Math.max(0.1, Math.min(0.9, origY + (ev.clientY - startY) / rect.height));
      drawCoverCanvas();
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  });

  document.getElementById("btn-cover-save")!.onclick = async () => {
    const p = await save({ defaultPath: "capa-toktuja.png", filters: [{ name: "PNG", extensions: ["png"] }] });
    if (!p) return;
    await invoke("save_base64_file", { path: p, base64Data: coverCanvas.toDataURL("image/png") });
  };
  document.getElementById("btn-cover-insert")!.onclick = async () => {
    const p = await save({ defaultPath: "capa-toktuja.png", filters: [{ name: "PNG", extensions: ["png"] }] });
    if (!p) return;
    await invoke("save_base64_file", { path: p, base64Data: coverCanvas.toDataURL("image/png") });
    await importFiles([p]);
    modalCover.classList.add("hidden");
  };

  // Carousel Modal
  document.getElementById("btn-close-carousel")!.onclick = () => modalCarousel.classList.add("hidden");
  document.getElementById("btn-run-carousel")!.onclick = () => void runCarouselExport();

  // Transport
  btnPlay.onclick = togglePlay;
  document.getElementById("btn-step-back")!.onclick = () => seekTo(playheadTime - 0.5);
  document.getElementById("btn-step-forward")!.onclick = () => seekTo(playheadTime + 0.5);

  btnMuteMaster.onclick = () => {
    state.videoMuted = !state.videoMuted;
    updateMuteButtonIcon();
    syncMediaToPlayhead(false);
  };
  masterVolInput.oninput = () => {
    state.videoVolume = parseFloat(masterVolInput.value);
    syncMediaToPlayhead(false);
  };

  document.getElementById("btn-zoom-in")!.onclick = () => {
    pxPerSec = Math.min(160, pxPerSec * 1.3);
    renderTimeline();
  };
  document.getElementById("btn-zoom-out")!.onclick = () => {
    pxPerSec = Math.max(2, pxPerSec / 1.3);
    renderTimeline();
  };
  document.getElementById("btn-zoom-fit")!.onclick = fitTimelineZoom;

  // Timeline mouse-wheel scroll / zoom & middle-mouse pan
  timelineScroll.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      if (e.ctrlKey) {
        const factor = e.deltaY < 0 ? 1.2 : 1 / 1.2;
        pxPerSec = Math.max(2, Math.min(160, pxPerSec * factor));
        renderTimeline();
      } else {
        timelineScroll.scrollLeft += e.deltaY * 1.15 + e.deltaX;
      }
    },
    { passive: false }
  );

  timelineContainer.addEventListener("mousedown", (e) => {
    if (e.button !== 1) return; // Middle mouse button (wheel click)
    e.preventDefault();
    timelineScroll.classList.add("panning");
    const startX = e.clientX;
    const startY = e.clientY;
    const origLeft = timelineScroll.scrollLeft;
    const origTop = timelineContainer.scrollTop;

    const onMove = (ev: MouseEvent) => {
      timelineScroll.scrollLeft = origLeft - (ev.clientX - startX);
      timelineContainer.scrollTop = origTop - (ev.clientY - startY);
    };
    const onUp = () => {
      timelineScroll.classList.remove("panning");
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  });

  new ResizeObserver(() => updatePreviewStageStyle()).observe(previewWrapper);

  // Aspect & Fit Selectors
  document.querySelectorAll<HTMLButtonElement>("#aspect-selector button").forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll("#aspect-selector button").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.aspectRatio = btn.dataset.aspect as AspectRatio;
      customAspectBox.classList.toggle("hidden", state.aspectRatio !== "custom");
      hasUnsavedChanges = true;
      updatePreviewStageStyle();
    };
  });

  customWInput.oninput = () => {
    state.customAspectW = Math.max(1, parseInt(customWInput.value || "16", 10));
    hasUnsavedChanges = true;
    updatePreviewStageStyle();
  };
  customHInput.oninput = () => {
    state.customAspectH = Math.max(1, parseInt(customHInput.value || "10", 10));
    hasUnsavedChanges = true;
    updatePreviewStageStyle();
  };

  document.querySelectorAll<HTMLButtonElement>("#fit-selector button").forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll("#fit-selector button").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.fitMode = btn.dataset.fit as FitMode;
      hasUnsavedChanges = true;
      updatePreviewStageStyle();
    };
  });

  // Ruler scrubbing
  const scrubFromClientX = (clientX: number) => {
    const rect = timeRuler.getBoundingClientRect();
    const x = Math.max(0, clientX - rect.left);
    seekTo(x / pxPerSec);
  };

  timeRuler.addEventListener("mousedown", (e) => {
    scrubFromClientX(e.clientX);
    const onMove = (ev: MouseEvent) => scrubFromClientX(ev.clientX);
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  });

  // Shortcuts Modal
  document.getElementById("btn-shortcuts")!.onclick = () => {
    recordingAction = null;
    renderShortcutsModal();
    modalShortcuts.classList.remove("hidden");
  };
  document.getElementById("btn-close-shortcuts")!.onclick = () => {
    recordingAction = null;
    modalShortcuts.classList.add("hidden");
  };
  document.getElementById("btn-done-shortcuts")!.onclick = () => {
    recordingAction = null;
    modalShortcuts.classList.add("hidden");
  };
  document.getElementById("btn-reset-shortcuts")!.onclick = () => {
    shortcuts = { ...DEFAULT_SHORTCUTS };
    saveShortcuts(shortcuts);
    recordingAction = null;
    renderShortcutsModal();
    renderShortcutBadges();
  };

  btnCloseExport.onclick = () => modalExport.classList.add("hidden");

  // Keyboard shortcuts handler
  window.addEventListener("keydown", (e) => {
    if (recordingAction) {
      e.preventDefault();
      const combo = eventToShortcutString(e);
      if (!combo) return;
      shortcuts[recordingAction] = combo;
      saveShortcuts(shortcuts);
      recordingAction = null;
      renderShortcutsModal();
      renderShortcutBadges();
      return;
    }

    const activeTag = document.activeElement?.tagName;
    if ((activeTag === "INPUT" && (document.activeElement as HTMLInputElement).type !== "range") || activeTag === "TEXTAREA") {
      return;
    }

    const combo = eventToShortcutString(e);
    if (!combo) return;

    const actionMap: Record<ShortcutAction, () => void> = {
      playPause: togglePlay,
      split: splitAtPlayhead,
      addVideo: () => void openVideoDialog(),
      addImage: () => void openImageDialog(),
      addAudio: () => void openAudioDialog(),
      trimStart: trimStartAtPlayhead,
      trimEnd: trimEndAtPlayhead,
      deleteClip: deleteSelectedClip,
      stepBack: () => seekTo(playheadTime - 0.2),
      stepForward: () => seekTo(playheadTime + 0.2),
      undo,
      redo,
      exportVideo: () => void exportVideo(),
    };

    for (const [act, keyCombo] of Object.entries(shortcuts) as [ShortcutAction, string][]) {
      if (keyCombo.toLowerCase() === combo.toLowerCase()) {
        e.preventDefault();
        actionMap[act]();
        return;
      }
    }
  });

  // Drag & Drop via Tauri webview
  getCurrentWebview()
    .onDragDropEvent((event) => {
      if (event.payload.type === "drop") {
        void importFiles(event.payload.paths);
      }
    })
    .catch(() => {});

  // Close confirmation when unexported changes exist
  const appWindow = getCurrentWindow();
  appWindow
    .onCloseRequested((event) => {
      if (hasUnsavedChanges && (state.videoClips.length > 0 || state.audioClips.length > 0)) {
        event.preventDefault();
        modalCloseDraft.classList.remove("hidden");
      }
    })
    .catch(() => {});

  document.getElementById("btn-close-cancel")!.onclick = () => {
    modalCloseDraft.classList.add("hidden");
  };
  document.getElementById("btn-close-discard")!.onclick = () => {
    hasUnsavedChanges = false;
    modalCloseDraft.classList.add("hidden");
    void appWindow.destroy();
  };
  document.getElementById("btn-close-save")!.onclick = async () => {
    const saved = await saveDraft();
    if (saved) {
      modalCloseDraft.classList.add("hidden");
      void appWindow.destroy();
    }
  };

  // Direct mouse transform on preview
  transformBox.addEventListener("mousedown", (e) => {
    const active = findActiveVideoClipsAtTime(playheadTime);
    const clip = getTargetTransformClip(active);
    if (!clip || state.fitMode !== "fit") return;
    e.preventDefault();
    e.stopPropagation();

    selectedClip = { type: "video", id: clip.id };
    const handle = (e.target as HTMLElement).dataset.handle;
    const rect = previewStage.getBoundingClientRect();
    const centerX = rect.left + rect.width / 2 + clip.cropX * (rect.width / 2);
    const centerY = rect.top + rect.height / 2 + clip.cropY * (rect.height / 2);

    pushUndo();

    if (handle) {
      const initDist = Math.max(10, Math.hypot(e.clientX - centerX, e.clientY - centerY));
      const origZoom = clip.zoom;

      const onMove = (ev: MouseEvent) => {
        const dist = Math.max(10, Math.hypot(ev.clientX - centerX, ev.clientY - centerY));
        clip.zoom = Math.max(0.2, Math.min(3.0, origZoom * (dist / initDist)));
        updatePreviewStageStyle();
        renderInspector();
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    } else {
      const startX = e.clientX;
      const startY = e.clientY;
      const origCX = clip.cropX;
      const origCY = clip.cropY;

      const onMove = (ev: MouseEvent) => {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        clip.cropX = Math.max(-1.5, Math.min(1.5, origCX + dx / (rect.width / 2)));
        clip.cropY = Math.max(-1.5, Math.min(1.5, origCY + dy / (rect.height / 2)));
        updatePreviewStageStyle();
        renderInspector();
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    }
  });

  previewStage.addEventListener(
    "wheel",
    (e) => {
      const active = findActiveVideoClipsAtTime(playheadTime);
      const clip = getTargetTransformClip(active);
      if (!clip || (state.fitMode !== "fit" && state.fitMode !== "crop")) return;
      e.preventDefault();
      const delta = e.deltaY < 0 ? 0.08 : -0.08;
      const minZ = state.fitMode === "crop" ? 1.0 : 0.2;
      clip.zoom = Math.max(minZ, Math.min(3.0, clip.zoom + delta));
      hasUnsavedChanges = true;
      updatePreviewStageStyle();
      renderInspector();
    },
    { passive: false }
  );

  window.addEventListener("resize", () => updatePreviewStageStyle());

  listen<{ percent: number; status: string }>("export-progress", (event) => {
    exportFill.style.width = `${event.payload.percent}%`;
    exportStatus.textContent = event.payload.status;
  }).catch(() => {});
}

// --- Boot ---
initEvents();
renderAll();
syncMediaToPlayhead(true);

invoke<string | null>("get_startup_draft")
  .then((draftPath) => {
    if (draftPath) void loadDraft(draftPath);
  })
  .catch(() => {});
