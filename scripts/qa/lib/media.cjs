"use strict";

/**
 * Independent media/disk verification helpers. These never call an upstream
 * model service; they only inspect files produced by the tested desktop app.
 */
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { readJson, sha256File } = require("./common.cjs");

const MIME_EXT = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
  "image/svg+xml": "svg",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/ogg": "ogg",
  "audio/mp4": "m4a",
  "audio/webm": "weba",
};

function extFromMime(mime) {
  return MIME_EXT[String(mime || "").toLowerCase().split(";")[0].trim()] || null;
}

function listRecords(dataDir, kind) {
  const dir = path.join(dataDir, "records", kind);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith(".json"))) {
    const file = path.join(dir, name);
    try {
      const row = readJson(file);
      out.push({ id: String(row.key || name.slice(0, -5)), file, row, value: row.value || {} });
    } catch {
      /* a concurrently-written temporary is not expected for JSON records, skip bad file */
    }
  }
  return out.sort((a, b) => Number(b.value.createdAt || 0) - Number(a.value.createdAt || 0));
}

function findRecordMatching(dataDir, kind, runId) {
  return listRecords(dataDir, kind).find((rec) => {
    const v = rec.value || {};
    return typeof v.prompt === "string" && v.prompt.includes(runId);
  }) || null;
}

function storageKeyOf(kind, recordValue) {
  if (!recordValue) return null;
  if (kind === "image") return recordValue.images?.[0]?.storageKey || null;
  if (kind === "video") return recordValue.video?.storageKey || null;
  if (kind === "audio") return recordValue.audio?.storageKey || null;
  return null;
}

function listAssetMetadata(dataDir, collection) {
  const dir = path.join(dataDir, "assets", collection);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith(".json"))) {
    try {
      const file = path.join(dir, name);
      const row = readJson(file);
      out.push({ file, base: file.slice(0, -5), key: row.key, value: row.value || {} });
    } catch {
      /* ignore */
    }
  }
  return out;
}

function resolveAssetBinary(dataDir, kind, storageKey) {
  const collection = kind === "image" ? "images" : "media";
  const metas = listAssetMetadata(dataDir, collection);
  const meta = metas.find((m) => m.key === storageKey) || null;
  if (!meta) return { found: false, collection, storageKey: String(storageKey || ""), reason: "METADATA_NOT_FOUND" };
  const ext = extFromMime(meta.value.mime);
  const candidates = [];
  try {
    for (const name of fs.readdirSync(path.dirname(meta.file))) {
      if (!name.startsWith(`${path.basename(meta.base)}.`) || name.endsWith(".json")) continue;
      candidates.push(path.join(path.dirname(meta.file), name));
    }
  } catch { /* ignore */ }
  let binary = ext ? candidates.find((p) => path.extname(p).toLowerCase() === `.${ext}`) : null;
  if (!binary && candidates.length === 1) binary = candidates[0];
  if (!binary) binary = candidates[0] || null;
  if (!binary) return { found: false, collection, storageKey: String(storageKey || ""), mime: meta.value.mime || null, metadataFile: meta.file, reason: "BINARY_NOT_FOUND" };
  const stat = fs.statSync(binary);
  return {
    found: true,
    collection,
    storageKey: String(storageKey || ""),
    mime: meta.value.mime || null,
    metadataFile: meta.file,
    binary,
    binaryName: path.basename(binary),
    bytes: stat.size,
    sha256: sha256File(binary),
  };
}

function ffprobeVersion() {
  const r = spawnSync("ffprobe", ["-version"], { encoding: "utf8", timeout: 10000, windowsHide: true });
  return r.status === 0 ? String(r.stdout || "").split(/\r?\n/)[0] : null;
}

function ffmpegVersion() {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-version"], { encoding: "utf8", timeout: 10000, windowsHide: true });
  return r.status === 0 ? String(r.stdout || "").split(/\r?\n/)[0] : null;
}

function ffprobeFile(file) {
  const r = spawnSync("ffprobe", ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file], {
    encoding: "utf8",
    timeout: 30000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
  if (r.status !== 0) return { ok: false, exitCode: r.status, error: String(r.stderr || "").trim().split(/\r?\n/).slice(0, 3).join(" | ").slice(0, 400) };
  try {
    const parsed = JSON.parse(r.stdout);
    const format = parsed.format || {};
    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const vstreams = streams.filter((s) => s.codec_type === "video");
    return {
      ok: true,
      formatName: format.format_name || null,
      durationSec: Number(format.duration) || null,
      sizeBytes: Number(format.size) || null,
      bitRate: Number(format.bit_rate) || null,
      streams: streams.map((s) => ({
        type: s.codec_type || null,
        codec: s.codec_name || null,
        width: s.width ?? null,
        height: s.height ?? null,
        pixFmt: s.pix_fmt || null,
        durationSec: Number(s.duration) || null,
        dispositionDefault: s.disposition?.default ?? null,
      })),
      videoStreamCount: vstreams.length,
      width: vstreams[0]?.width ?? null,
      height: vstreams[0]?.height ?? null,
      hasAudio: streams.some((s) => s.codec_type === "audio"),
    };
  } catch {
    return { ok: false, error: "ffprobe JSON parse failed" };
  }
}

function decodeEntireFile(file) {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-v", "error", "-nostdin", "-i", file, "-f", "null", "-"], {
    encoding: "utf8",
    timeout: 90000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
  const errorLines = String(r.stderr || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  return { ok: r.status === 0 && errorLines.length === 0, exitCode: r.status, errorLineCount: errorLines.length, errorExcerpt: errorLines.slice(0, 5).join(" | ").slice(0, 500) };
}

function nodeHasStorageKey(value, storageKey) {
  if (!storageKey) return false;
  try {
    return JSON.stringify(value || {}).includes(storageKey);
  } catch {
    return false;
  }
}

function findProjectNodesUsingKey(projectValue, storageKey) {
  const nodes = Array.isArray(projectValue?.nodes) ? projectValue.nodes : [];
  return nodes.filter((n) => {
    if (!n || typeof n !== "object") return false;
    if (nodeHasStorageKey(n.metadata, storageKey)) return true;
    return nodeHasStorageKey(n, storageKey);
  }).map((n) => ({ id: n.id, type: n.type, title: n.title || "", storageKeyInMetadata: nodeHasStorageKey(n.metadata, storageKey) }));
}

function describeRecords(root, kind) {
  const dataDir = path.join(root, "data-v11");
  return listRecords(dataDir, kind).map((rec) => {
    const v = rec.value || {};
    const key = storageKeyOf(kind, v);
    return {
      id: rec.id,
      file: path.relative(dataDir, rec.file).replace(/\\/g, "/"),
      kind: v.kind || kind,
      status: v.status || null,
      model: v.model || null,
      createdAt: v.createdAt ?? null,
      hasPrompt: typeof v.prompt === "string" && v.prompt.length > 0,
      promptLength: typeof v.prompt === "string" ? v.prompt.length : null,
      error: typeof v.error === "string" ? v.error.slice(0, 200) : null,
      storageKey: key,
      config: v.config || null,
      images: kind === "image" ? (v.images || []).map((x) => ({ id: x.id, storageKey: x.storageKey, bytes: x.bytes, mimeType: x.mimeType, width: x.width, height: x.height })) : undefined,
      video: kind === "video" && v.video ? { storageKey: v.video.storageKey, bytes: v.video.bytes, mimeType: v.video.mimeType, width: v.video.width, height: v.video.height } : undefined,
    };
  });
}

module.exports = {
  extFromMime,
  listRecords,
  findRecordMatching,
  storageKeyOf,
  listAssetMetadata,
  resolveAssetBinary,
  ffprobeVersion,
  ffmpegVersion,
  ffprobeFile,
  decodeEntireFile,
  nodeHasStorageKey,
  findProjectNodesUsingKey,
  describeRecords,
};
