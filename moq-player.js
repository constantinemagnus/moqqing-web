import {
  Connection,
  Path,
  watchCatalog,
  resolveTrackName,
  CatalogVideo,
  CatalogAudio,
  CatalogAac,
  PRIORITY,
  ContainerConsumer,
  Legacy,
  Loc,
  Raw,
  Cts,
  delaySubscription,
  Duration,
  Effect,
  Signal,
} from "./vendor/moq-transport.js";

import {
  buildVideoInitSegment,
  buildAudioInitSegment,
  buildMediaSegment,
  classifyVideoCodec,
  classifyAudioCodec,
  normalizeAacCodec,
  getVideoSampleEntryType,
  sanitizeAv1Sample,
  normalizeNaluSample,
  extractAacAccessUnits,
  opusPacketSamples,
  parseAv1Dimensions,
  parseAv1SequenceHeader,
  parseAv1CodecStringColor,
  mergeColorMetadata,
  parseHevcDimensionsFromHvcC,
  parseAvcDimensionsFromAvcC,
  parseCmafInit,
  decodeCmafSegment,
  hexToBytes,
  SAMPLE_FLAGS_SYNC,
  SAMPLE_FLAGS_NON_SYNC,
} from "./fmp4.js";

// targetSec: how far playback sits behind the newest buffered media.
// relayMinMs / relayMaxMs: how far back a subscription starts, and how long the jitter buffer waits for a late group.
// cushionSec: what has to be buffered again after running dry before playback resumes.
const LATENCY_MODES = {
  sync: { targetSec: 0.5, relayMinMs: 500, relayMaxMs: 2500, cushionSec: 0.25 },
  smooth: { targetSec: 1.0, relayMinMs: 1000, relayMaxMs: 4000, cushionSec: 0.4 },
};
// "Low" in the menu. Smooth is the fallback for networks that freeze for more than about half a second.
const DEFAULT_LATENCY_MODE = "sync";

// Outages: keep the last frame up for this long before giving up on it.
const OUTAGE_HOLD_MS = 60_000; // relay unreachable
const OFFLINE_GRACE_MS = 6_000; // relay reachable, but the broadcast is gone
const REJOIN_TIMEOUT_MS = 15_000; // broadcast is back, but no playable media arrived
const STALL_NOTICE_MS = 1500;
const TRACK_CATCH_UP_SEC = 0.4; // steady streams stay below ~0.25s between the ends of audio and video
const UNDERRUN_SEC = 0.15; // browsers stop shortly before the very last frame
const REBUFFER_MAX_MS = 1500; // from the moment there is something to play again
const REJOIN_GAP_SEC = 0.5; // keeps rejoined media in its own buffered range

const AUDIO_BATCH_SIZE = 3;
const PAUSE_SUSPEND_DELAY_MS = 3000;
const MAX_RESTARTS_WINDOW_MS = 20_000;
const MAX_RESTARTS_IN_WINDOW = 4;
const RESTART_BACKOFF_MS = [0, 1200, 2500, 4500];

class StaleOperationError extends Error {
  constructor() {
    super("Stale MSE operation");
    this.name = "StaleOperationError";
  }
}

export function getMediaSourceCtor() {
  if (typeof window === "undefined") return null;
  if ("MediaSource" in window && typeof window.MediaSource?.isTypeSupported === "function") {
    return { Ctor: window.MediaSource, managed: false };
  }
  if ("ManagedMediaSource" in window && typeof window.ManagedMediaSource?.isTypeSupported === "function") {
    return { Ctor: window.ManagedMediaSource, managed: true };
  }
  return null;
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

// Custom CMAF container format preserving full init metadata (M1/C3), multi-moof (M6), and true DTS (C2).
class CmafTrackFormat {
  constructor(initInfo, timingMap) {
    this.kind = initInfo.kind;
    this.initInfo = initInfo;
    this.timingMap = timingMap;
  }

  decode(payload, timestamp) {
    const samples = decodeCmafSegment(payload, this.initInfo, timestamp);
    return samples.map((s) => {
      this.timingMap.set(s.data, { dtsUs: s.dtsUs, durationUs: s.durationUs });
      return {
        payload: s.data,
        timestamp: Duration.micros(Math.max(0, s.ptsUs)),
        keyframe: s.keyframe,
        duration: s.durationUs > 0 ? Duration.micros(s.durationUs) : undefined,
      };
    });
  }
}

function createContainerFormat(config, kind, cmafInit, cmafTimingMap) {
  const container = config?.container ?? { kind: "legacy" };
  switch (container.kind) {
    case "legacy":
      return new Legacy.Format(config);
    case "loc":
      return new Loc.Format(config);
    case "raw":
      return new Raw.Format(config);
    case "cts":
      return new Cts.Format(config);
    case "cmaf":
      return new CmafTrackFormat(cmafInit, cmafTimingMap);
    default:
      throw new Error(`Unsupported container format for ${kind}: ${container.kind}`);
  }
}

const SUPPORTED_CONTAINERS = new Set(["legacy", "loc", "raw", "cts", "cmaf"]);

function isSupportedContainer(cfg) {
  const kind = cfg?.container?.kind ?? "legacy";
  if (!SUPPORTED_CONTAINERS.has(kind)) return false;
  if (kind === "cmaf") {
    if (!cfg.container?.init) return false;
    try {
      parseOptionalCmafInit(cfg);
    } catch {
      return false;
    }
  }
  return true;
}

// L2: compare only decode-relevant config fields so bitrate/jitter/label updates don't force re-subscribe.
function videoDecodeKey(cfg) {
  if (!cfg) return "";
  return JSON.stringify({
    codec: cfg.codec ?? null,
    description: cfg.description ?? null,
    codedWidth: cfg.codedWidth ?? null,
    codedHeight: cfg.codedHeight ?? null,
    displayAspectWidth: cfg.displayAspectWidth ?? null,
    displayAspectHeight: cfg.displayAspectHeight ?? null,
    framerate: cfg.framerate ?? null,
    reorder: cfg.reorder ?? null,
    color: cfg.color ?? null,
    container: cfg.container ?? null,
    track: cfg.track ?? null,
  });
}

function audioDecodeKey(cfg) {
  if (!cfg) return "";
  return JSON.stringify({
    codec: cfg.codec ?? null,
    description: cfg.description ?? null,
    sampleRate: cfg.sampleRate ?? null,
    numberOfChannels: cfg.numberOfChannels ?? null,
    container: cfg.container ?? null,
    track: cfg.track ?? null,
    warmup: cfg.warmup ?? null,
  });
}

function parseOptionalCmafInit(config) {
  if (config?.container?.kind !== "cmaf" || !config.container.init) return null;
  return parseCmafInit(base64ToBytes(config.container.init));
}

export function formatBitrateLabel(bps) {
  if (!Number.isFinite(bps) || bps <= 0) return null;
  if (bps >= 1_000_000) {
    const rounded = Math.round((bps / 1_000_000) * 10) / 10;
    return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)} Mbps`;
  }
  return `${Math.round(bps / 1000)} kbps`;
}

// M6: unified field-by-field color metadata merger shared with fmp4.js init builder.
export function resolveEffectiveVideoColor(config, cmafInit = null) {
  let seqColor = null;
  if (config?.codec?.startsWith("av01")) {
    const descBytes = hexToBytes(config.description) || cmafInit?.description || null;
    if (descBytes && descBytes.length > 4 && descBytes[0] === 0x81) {
      seqColor = parseAv1SequenceHeader(descBytes.subarray(4))?.color || null;
    }
  }
  return mergeColorMetadata(
    config?.color,
    cmafInit?.color,
    config?.codec?.startsWith("av01") ? parseAv1CodecStringColor(config.codec) : null,
    seqColor
  );
}

export function isHdrColor(color) {
  return color?.transfer === 16 || color?.transfer === 18;
}

export function describeColorSpace(color) {
  if (!color) return "SDR";
  if (color.transfer === 16) return "HDR10 (PQ)";
  if (color.transfer === 18) return "HDR (HLG)";
  if (color.primaries === 9) return "BT.2020";
  if (color.primaries === 1) return "BT.709";
  return "SDR";
}

const PRIMARIES_LABELS = { 1: "BT.709", 9: "BT.2020", 12: "P3" };

// Bits per sample as far as the codec string states it.
function codecBitDepth(codec) {
  const parts = String(codec || "").split(".");
  switch (classifyVideoCodec(codec)) {
    case "av1":
      return Number.parseInt(parts[3], 10) || null;
    case "hevc":
      return { 1: 8, 2: 10 }[parts[1]] ?? null; // Main, Main 10
    case "h264":
      return parts[1]?.toLowerCase().startsWith("6e") ? 10 : 8; // High 10
    default:
      return null;
  }
}

// MaxCLL / MaxFALL in nits from a raw `clli` box: 8 header bytes, then two 16-bit values.
function parseClliBox(raw) {
  if (!raw || raw.byteLength < 12) return null;
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  return { maxCll: view.getUint16(8, false), maxFall: view.getUint16(10, false) };
}

// Like describeColorSpace(), with everything that is known about an HDR stream.
export function describeColorDetail(color, bitDepth = null, contentLight = null) {
  if (!isHdrColor(color)) return describeColorSpace(color);
  const parts = [color.transfer === 16 ? "PQ" : "HLG"];
  if (PRIMARIES_LABELS[color.primaries]) parts.push(PRIMARIES_LABELS[color.primaries]);
  if (bitDepth) parts.push(`${bitDepth}-bit`);
  // Zero means "unknown" in this metadata.
  const { maxCll = 0, maxFall = 0 } = contentLight ?? {};
  if (maxCll > 0 && maxFall > 0) parts.push(`MaxCLL/FALL ${Math.round(maxCll)}/${Math.round(maxFall)} nits`);
  else if (maxCll > 0) parts.push(`MaxCLL ${Math.round(maxCll)} nits`);
  return parts.join(" · ");
}

export function getRenditionMeta(name, config) {
  let cmafInit = null;
  try {
    cmafInit = parseOptionalCmafInit(config);
  } catch {
    // Validated when subscribing
  }

  let width = config?.codedWidth || cmafInit?.width || 0;
  let height = config?.codedHeight || cmafInit?.height || 0;
  const desc = config?.description || cmafInit?.description || null;
  if ((!width || !height) && desc) {
    const family = classifyVideoCodec(config?.codec);
    const parsed = family === "av1"
      ? parseAv1Dimensions(desc)
      : family === "hevc"
        ? parseHevcDimensionsFromHvcC(desc)
        : family === "h264"
          ? parseAvcDimensionsFromAvcC(desc)
          : null;
    if (parsed) {
      width = parsed.width;
      height = parsed.height;
    }
  }

  const effectiveColor = resolveEffectiveVideoColor(config, cmafInit);
  const bitrate = config?.bitrate ?? 0;
  const bitrateLabel = formatBitrateLabel(bitrate);
  const hdr = isHdrColor(effectiveColor);
  const shortLabel = height ? `${height}p${hdr ? " HDR" : ""}` : name;
  const baseTitle = height ? `${height}p${hdr ? " HDR" : ""}` : name;
  const title = bitrateLabel ? `${baseTitle} · ${bitrateLabel}` : baseTitle;

  const subParts = [];
  if (width && height) subParts.push(`${width}×${height}`);
  if (config?.framerate) {
    const rounded = Math.round(config.framerate * 100) / 100;
    subParts.push(`${Number.isInteger(rounded) ? rounded : rounded.toFixed(2).replace(/\.00$/, "")}fps`);
  }
  if (config?.codec) subParts.push(config.codec);
  const subtitle = subParts.join(" · ");
  const area = width && height ? width * height : 0;

  return {
    name,
    width,
    height,
    area,
    bitrate,
    framerate: config?.framerate || 0,
    codec: config?.codec || "",
    hdr,
    color: effectiveColor,
    bitDepth: codecBitDepth(config?.codec),
    contentLight: effectiveColor?.contentLight ?? parseClliBox(cmafInit?.extraBoxes?.clli),
    shortLabel,
    title,
    subtitle,
    config,
  };
}

// Compute exact multi-range intersection of two TimeRanges / sorted [start, end] arrays (H6).
export function extractTimeRanges(timeRanges) {
  if (!timeRanges || typeof timeRanges.length !== "number") return [];
  const out = [];
  for (let i = 0; i < timeRanges.length; i++) {
    const s = timeRanges.start(i);
    const e = timeRanges.end(i);
    if (e > s) out.push([s, e]);
  }
  return out;
}

export function intersectRanges(a, b) {
  const out = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const start = Math.max(a[i][0], b[j][0]);
    const end = Math.min(a[i][1], b[j][1]);
    if (end > start) out.push([start, end]);
    if (a[i][1] < b[j][1]) i++;
    else j++;
  }
  return out;
}

// PTS-only B-frame / non-reordered video decode timestamp reconstructor (C2 + H1 drift-free).
export class VideoDecodeScheduler {
  constructor({ nominalDurUs, hasExplicitFramerate = false, explicitReorder = false }) {
    this.nominalDurUs = Math.max(1000, Math.round(nominalDurUs || 33_333));
    this.hasExplicitFramerate = Boolean(hasExplicitFramerate);
    this.reordered = Boolean(explicitReorder);
    this.decodeClockUs = null;
    this.lookahead = [];
    this.recentPts = [];
    this.lastKfPtsUs = null;
    this.framesSinceKf = 0;
    this.pendingCmafJoin = null;
  }

  reset() {
    this.decodeClockUs = null;
    this.lookahead = [];
    this.recentPts = [];
    this.lastKfPtsUs = null;
    this.framesSinceKf = 0;
    this.pendingCmafJoin = null;
  }

  #observePts(relPtsUs) {
    if (this.hasExplicitFramerate) return;
    this.recentPts.push(relPtsUs);
    if (this.recentPts.length > 24) this.recentPts.shift();
    if (this.recentPts.length >= 4) {
      const sorted = Array.from(new Set(this.recentPts)).sort((a, b) => a - b);
      const deltas = [];
      for (let i = 1; i < sorted.length; i++) {
        const d = sorted[i] - sorted[i - 1];
        if (d >= 4000 && d <= 200_000) deltas.push(d);
      }
      if (deltas.length >= 2) {
        deltas.sort((a, b) => a - b);
        // Use lower-quartile / minimum consistent PTS spacing as true frame cadence (handles 24/25/30/50/60/120fps)
        this.nominalDurUs = deltas[Math.floor(deltas.length * 0.25)];
      }
    }
  }

  // Push a frame; returns 0..3 ready frames with { ...frame, dtsUs, ctoUs, durationUs }.
  push(frame) {
    // True CMAF DTS path: bypass PTS-only reconstruction, while closing any DTS hole left by dropped open-GOP RASL frames.
    if (frame.trueDtsUs !== undefined && frame.trueDtsUs !== null) {
      const durUs = frame.explicitDurUs && frame.explicitDurUs > 0 ? frame.explicitDurUs : this.nominalDurUs;
      const cur = {
        ...frame,
        dtsUs: frame.trueDtsUs,
        ctoUs: frame.relPtsUs - frame.trueDtsUs,
        durationUs: durUs,
      };
      if (frame.isJoinKeyframe) {
        const prev = this.pendingCmafJoin;
        this.pendingCmafJoin = cur;
        return prev ? [prev] : [];
      }
      if (this.pendingCmafJoin) {
        const kf = this.pendingCmafJoin;
        this.pendingCmafJoin = null;
        if (cur.dtsUs > kf.dtsUs + kf.durationUs + 1000) {
          const shiftedDts = Math.max(kf.dtsUs, cur.dtsUs - kf.durationUs);
          kf.dtsUs = shiftedDts;
          kf.ctoUs = kf.relPtsUs - shiftedDts;
        }
        return [kf, cur];
      }
      return [cur];
    }

    this.#observePts(frame.relPtsUs);

    if (this.reordered) {
      return [this.#emitReordered(frame)];
    }

    const ready = [];
    if (this.lookahead.length === 0) {
      this.lookahead.push(frame);
      return ready;
    }

    if (this.lookahead.length === 1) {
      const f0 = this.lookahead[0];
      const delta = frame.relPtsUs - f0.relPtsUs;
      if (delta < 0) {
        this.reordered = true;
        this.decodeClockUs = f0.relPtsUs;
        this.lookahead = [];
        ready.push(this.#emitReordered(f0));
        ready.push(this.#emitReordered(frame));
        return ready;
      }
      if (delta > Math.round(this.nominalDurUs * 1.5) && delta <= this.nominalDurUs * 16) {
        this.lookahead.push(frame);
        return ready;
      }
      const durUs = f0.explicitDurUs || (delta >= 1000 && delta <= 2_000_000 ? delta : this.nominalDurUs);
      ready.push({ ...f0, dtsUs: f0.relPtsUs, ctoUs: 0, durationUs: durUs });
      this.lookahead = [frame];
      return ready;
    }

    const [f0, f1] = this.lookahead;
    this.lookahead = [];
    if (frame.relPtsUs < f1.relPtsUs) {
      this.reordered = true;
      // Refine cadence immediately from the 3 observed PTS points (e.g. 0, 50ms, 16.67ms -> 16.67ms!)
      if (!this.hasExplicitFramerate) {
        const pts3 = [f0.relPtsUs, f1.relPtsUs, frame.relPtsUs].sort((a, b) => a - b);
        const minStep = Math.min(pts3[1] - pts3[0], pts3[2] - pts3[1]);
        if (minStep >= 4000 && minStep <= 200_000) this.nominalDurUs = minStep;
      }
      this.decodeClockUs = f0.relPtsUs;
      ready.push(this.#emitReordered(f0));
      ready.push(this.#emitReordered(f1));
      ready.push(this.#emitReordered(frame));
      return ready;
    }
    const d0 = f0.explicitDurUs || Math.min(2_000_000, Math.max(1000, f1.relPtsUs - f0.relPtsUs));
    const d1 = f1.explicitDurUs || Math.min(2_000_000, Math.max(1000, frame.relPtsUs - f1.relPtsUs));
    ready.push({ ...f0, dtsUs: f0.relPtsUs, ctoUs: 0, durationUs: d0 });
    ready.push({ ...f1, dtsUs: f1.relPtsUs, ctoUs: 0, durationUs: d1 });
    this.lookahead = [frame];
    return ready;
  }

  flush() {
    if (this.pendingCmafJoin) {
      const kf = this.pendingCmafJoin;
      this.pendingCmafJoin = null;
      return [kf];
    }
    if (this.lookahead.length === 0) return [];
    const items = this.lookahead.splice(0);
    if (this.reordered) {
      return items.map((f) => this.#emitReordered(f));
    }
    const out = [];
    for (let i = 0; i < items.length; i++) {
      const cur = items[i];
      const next = items[i + 1];
      const delta = next ? next.relPtsUs - cur.relPtsUs : 0;
      const durUs = cur.explicitDurUs || (delta >= 1000 && delta <= 2_000_000 ? delta : this.nominalDurUs);
      out.push({ ...cur, dtsUs: cur.relPtsUs, ctoUs: 0, durationUs: durUs });
    }
    return out;
  }

  #emitReordered(frame) {
    // H1: refine frame cadence at GOP boundaries and bound drift in both directions while keeping DTS monotonic.
    if (frame.keyframe) {
      if (!this.hasExplicitFramerate && this.lastKfPtsUs !== null && this.framesSinceKf >= 4) {
        const avgStep = Math.round((frame.relPtsUs - this.lastKfPtsUs) / this.framesSinceKf);
        if (avgStep >= 4000 && avgStep <= 200_000) {
          this.nominalDurUs = avgStep;
        }
      }
      this.lastKfPtsUs = frame.relPtsUs;
      this.framesSinceKf = 0;
    }

    let durUs = frame.explicitDurUs && frame.explicitDurUs > 0 ? frame.explicitDurUs : this.nominalDurUs;
    if (this.decodeClockUs === null) {
      this.decodeClockUs = frame.relPtsUs;
    } else if (frame.keyframe && frame.relPtsUs - this.decodeClockUs > Math.max(500_000, this.nominalDurUs * 16)) {
      // Real forward gap: snap decode clock up to keyframe PTS
      this.decodeClockUs = frame.relPtsUs;
    } else if (this.decodeClockUs > frame.relPtsUs + this.nominalDurUs * 2) {
      // Decode clock ran ahead of PTS: gently compress step while keeping strictly monotonic DTS
      const excess = this.decodeClockUs - frame.relPtsUs;
      durUs = Math.max(1000, durUs - Math.min(Math.round(durUs * 0.5), Math.round(excess * 0.25)));
    } else if (frame.keyframe && frame.relPtsUs > this.decodeClockUs + this.nominalDurUs * 2) {
      // H2: catch up decode clock by extending duration rather than jumping DTS forward (avoids Chrome buffer holes).
      const deficit = frame.relPtsUs - this.decodeClockUs;
      durUs += Math.min(deficit, this.nominalDurUs);
    }

    const dtsUs = this.decodeClockUs;
    this.decodeClockUs += durUs;
    this.framesSinceKf++;
    return {
      ...frame,
      dtsUs,
      ctoUs: frame.relPtsUs - dtsUs,
      durationUs: durUs,
    };
  }
}

// Serialized MSE SourceBuffer wrapper that propagates async/sync errors properly (H1, H2, H3, H8).
export class QueuedSourceBuffer {
  constructor(mediaSource, sourceBuffer, videoEl, mimeType, { getSafePruneEnd = null, onBufferError = null } = {}) {
    this.mediaSource = mediaSource;
    this.sb = sourceBuffer;
    this.video = videoEl;
    this.mimeType = mimeType;
    this.getSafePruneEnd = getSafePruneEnd;
    this.onBufferError = onBufferError;
    this.queue = [];
    this.busy = false;
    this.closed = false;
    this.lastPruneAt = 0;
  }

  enqueue(op, isValid = null) {
    if (this.closed) return Promise.reject(new StaleOperationError());
    return new Promise((resolve, reject) => {
      this.queue.push({ op, isValid, resolve, reject });
      this.#drain();
    });
  }

  append(bytes, isValid = null) {
    return this.enqueue({ kind: "append", bytes }, isValid);
  }

  remove(start, end, isValid = null) {
    return this.enqueue({ kind: "remove", start, end }, isValid);
  }

  changeType(mimeType, isValid = null) {
    return this.enqueue({ kind: "changeType", mimeType }, isValid);
  }

  maybePrune(isValid = null) {
    const now = performance.now();
    if (now - this.lastPruneAt < 4000) return;
    this.lastPruneAt = now;
    if (this.closed || this.mediaSource.readyState !== "open") return;
    try {
      const b = this.sb.buffered;
      if (!b || b.length === 0) return;
      const start0 = b.start(0);
      const end = this.getSafePruneEnd
        ? this.getSafePruneEnd(6.0)
        : Math.max(0, this.video.currentTime - 10.0);
      if (end > start0 + 1.0) {
        this.remove(0, end, isValid).catch(() => {});
      }
    } catch {
      // Ignore transient buffered access errors
    }
  }

  getBufferedRanges() {
    if (this.closed) return [];
    try {
      return extractTimeRanges(this.sb.buffered);
    } catch {
      return [];
    }
  }

  close() {
    this.closed = true;
    const pending = this.queue.splice(0);
    for (const item of pending) {
      item.reject(new StaleOperationError());
    }
  }

  #waitUpdateResult() {
    if (!this.sb.updating) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let failed = null;
      const onError = () => {
        failed = new Error("SourceBuffer async update error");
      };
      const onAbort = () => {
        failed = new StaleOperationError();
      };
      const onEnd = () => {
        this.sb.removeEventListener("error", onError);
        this.sb.removeEventListener("abort", onAbort);
        this.sb.removeEventListener("updateend", onEnd);
        if (failed) reject(failed);
        else resolve();
      };
      this.sb.addEventListener("error", onError, { once: true });
      this.sb.addEventListener("abort", onAbort, { once: true });
      this.sb.addEventListener("updateend", onEnd, { once: true });
    });
  }

  async #drain() {
    if (this.busy || this.closed) return;
    this.busy = true;
    try {
      while (this.queue.length > 0 && !this.closed) {
        const item = this.queue.shift();
        if (item.isValid && !item.isValid()) {
          item.reject(new StaleOperationError());
          continue;
        }
        if (this.mediaSource.readyState !== "open") {
          item.reject(new StaleOperationError());
          this.close();
          break;
        }
        try {
          if (this.sb.updating) {
            await this.#waitUpdateResult();
          }
          if (this.closed || (item.isValid && !item.isValid()) || this.mediaSource.readyState !== "open") {
            item.reject(new StaleOperationError());
            continue;
          }
          const { op } = item;
          if (op.kind === "changeType") {
            if (typeof this.sb.changeType !== "function") {
              throw new Error("SourceBuffer.changeType() unsupported");
            }
            this.sb.changeType(op.mimeType);
            this.mimeType = op.mimeType;
          } else if (op.kind === "remove") {
            if (op.end > op.start) {
              this.sb.remove(op.start, op.end);
              await this.#waitUpdateResult();
            }
          } else if (op.kind === "append") {
            try {
              this.sb.appendBuffer(op.bytes);
              await this.#waitUpdateResult();
            } catch (err) {
              if (err?.name === "QuotaExceededError" && !this.closed && this.mediaSource.readyState === "open") {
                const pruneEnd = this.getSafePruneEnd
                  ? this.getSafePruneEnd(0.05)
                  : Math.max(0, this.video.currentTime - 2.0);
                if (pruneEnd > 0) {
                  this.sb.remove(0, pruneEnd);
                  await this.#waitUpdateResult();
                }
                if (this.closed || (item.isValid && !item.isValid()) || this.mediaSource.readyState !== "open") {
                  throw new StaleOperationError();
                }
                this.sb.appendBuffer(op.bytes);
                await this.#waitUpdateResult();
              } else {
                throw err;
              }
            }
          }
          item.resolve();
        } catch (err) {
          item.reject(err);
          // H2: notify the MediaSource epoch even if the initiating rendition runner was already superseded!
          if (err?.name !== "StaleOperationError") {
            this.onBufferError?.(err);
          }
        }
      }
    } finally {
      this.busy = false;
    }
  }
}

const STALL_MIN_MS = 100; // shorter waits are not visible
const STALL_SEEK_MS = 500; // every seek makes the element wait for a moment
const STALL_LOG_SIZE = 8;

// Counts real freezes and keeps what the buffers looked like when each one began. `waiting` alone proves little:
// browsers also fire it around seeks and for dips too short to see.
//   underrun  a track ran out of data (the network or the publisher was late)
//   gap       data was there, but behind a hole in the timeline (gapMs is also set if a hole only shows up later)
//   decode    data was there and contiguous, so the browser itself fell behind
//   phantom   over before STALL_MIN_MS; logged, not counted
class StallLog {
  count = 0;
  #video;
  #probe;
  #closed = [];
  #open = null;
  #openedAt = 0;
  #counted = false;
  #timer = null;
  #lastSeekAt = -Infinity;
  #listeners;

  // probe() returns null while playback isn't supposed to run, else { video, audio, targetLagSec }, the first two
  // being sorted [start, end] ranges or null for a missing track.
  constructor(video, probe) {
    this.#video = video;
    this.#probe = probe;
    const end = () => this.#end();
    // While the player holds playback to rebuffer (rate 0), data coming back doesn't end the stall; moving again does.
    const endIfMoving = () => {
      if (video.playbackRate > 0 && video.readyState >= 3 && !video.seeking) this.#end();
    };
    this.#listeners = {
      waiting: () => this.#begin(),
      seeking: () => {
        this.#lastSeekAt = performance.now();
        this.#findGap();
      },
      playing: endIfMoving,
      ratechange: endIfMoving,
      pause: end,
      emptied: end,
    };
    for (const [type, fn] of Object.entries(this.#listeners)) video.addEventListener(type, fn);
  }

  // Oldest first, including one that is still going on.
  get events() {
    if (!this.#open) return this.#closed;
    return [...this.#closed, { ...this.#open, durationMs: Math.round(performance.now() - this.#openedAt), ongoing: true }];
  }

  reset() {
    this.#drop();
    this.#closed = [];
    this.count = 0;
  }

  destroy() {
    this.#drop();
    for (const [type, fn] of Object.entries(this.#listeners)) this.#video.removeEventListener(type, fn);
  }

  #begin() {
    const v = this.#video;
    const now = performance.now();
    if (this.#open || v.paused || v.seeking || now - this.#lastSeekAt < STALL_SEEK_MS) return;
    const state = this.#probe();
    if (!state) return;
    const at = v.currentTime;
    const ahead = (ranges) => {
      const current = ranges?.find(([start, end]) => at >= start - 0.05 && at <= end + 0.05);
      return ranges ? Number(Math.max(0, (current?.[1] ?? at) - at).toFixed(3)) : null;
    };
    const tracks = [ahead(state.video), ahead(state.audio)];
    this.#open = {
      time: new Date().toISOString(),
      positionSec: Number(at.toFixed(3)),
      durationMs: 0,
      kind: null,
      readyState: v.readyState,
      bufferAheadSec: Math.min(...tracks.filter((t) => t !== null)),
      videoAheadSec: tracks[0],
      audioAheadSec: tracks[1],
      bufferedRangesCount: v.buffered.length,
      gapMs: null,
      targetLagSec: state.targetLagSec,
      playbackRate: v.playbackRate,
      hidden: document.hidden,
    };
    this.#openedAt = now;
    this.#counted = false;
    this.#findGap();
    this.#open.kind = this.#open.gapMs !== null ? "gap" : this.#open.bufferAheadSec < UNDERRUN_SEC ? "underrun" : "decode";
    this.#timer = window.setTimeout(() => this.#countOnce(), STALL_MIN_MS);
  }

  // A hole right after the playhead. Checked again when the player jumps, because its far side may arrive later.
  #findGap() {
    if (!this.#open || this.#open.gapMs !== null) return;
    const at = this.#open.positionSec;
    const { buffered } = this.#video;
    let end = at;
    for (let i = 0; i < buffered.length; i++) {
      if (buffered.start(i) <= at + 0.05) end = Math.max(end, buffered.end(i));
      else if (end - at < 0.15) {
        this.#open.gapMs = Math.round((buffered.start(i) - end) * 1000);
        return;
      } else return;
    }
  }

  #countOnce() {
    if (this.#counted) return;
    this.#counted = true;
    this.count++;
  }

  #end() {
    const event = this.#open;
    if (!event) return;
    const durationMs = performance.now() - this.#openedAt;
    this.#drop();
    if (durationMs >= STALL_MIN_MS) this.#countOnce();
    event.durationMs = Math.round(durationMs);
    if (durationMs < STALL_MIN_MS) event.kind = "phantom";
    this.#closed = [...this.#closed, event].slice(-STALL_LOG_SIZE);
  }

  #drop() {
    window.clearTimeout(this.#timer);
    this.#open = null;
  }
}

export class MoqMsePlayer extends EventTarget {
  constructor(videoEl, { relayUrl, broadcastName, latencyMode = DEFAULT_LATENCY_MODE } = {}) {
    super();
    this.video = videoEl;
    this.relayUrl = relayUrl;
    this.broadcastName = broadcastName;
    this.latencyMode = Object.hasOwn(LATENCY_MODES, latencyMode) ? latencyMode : DEFAULT_LATENCY_MODE;
    // Live consumers watch this signal, so a preset change applies without re-subscribing.
    this.relayDelay = new Signal(this.#relayDelayFor(this.latencyMode));
    this.relocating = false;
    this.telemetry = { videoBytes: 0, gopSec: null };
    this.#stalls = new StallLog(videoEl, () => {
      const session = this.#activeSession;
      if (!session?.startedPlayback) return null;
      return {
        video: session.videoSb?.getBufferedRanges() ?? null,
        audio: session.audioSb?.getBufferedRanges() ?? null,
        targetLagSec: this.targetLatencySec,
      };
    });

    this.state = {
      status: "connecting", // connecting | loading | live | offline | error | unsupported
      error: null,
      renditions: [],
      activeRendition: null,
      manualRendition: null,
      audioConfig: null,
      isHdr: false,
      colorLabel: "SDR",
      autoplayMuted: false,
      autoplayBlocked: false,
      reconnecting: false, // last frame is held while media is interrupted
      transport: null,
    };

    this.#conn = null;
    this.#rootEffect = null;
    this.#broadcastSignal = new Signal(broadcastName || null);
    this.#following = null;
    this.#activeBroadcast = null;
    this.#sessionGen = 0;
    this.#activeSession = null;
    this.#destroyed = false;
    this.userPaused = false;

    this.video.playsInline = true;
    try {
      this.video.preservesPitch = true;
    } catch {
      // Ignore if unsupported
    }

    this.#onVideoWaiting = (ev) => {
      if (ev.type === "waiting") this.#activeSession?.beginRebuffer();
      this.#activeSession?.tickPlayback(true);
    };
    this.#onVideoCanPlay = () => this.#activeSession?.tickPlayback(false);
    this.#onVideoPause = () => this.#activeSession?.onVideoPause();
    this.#onVideoPlay = () => this.#activeSession?.onVideoPlay();
    this.#onVideoError = () => {
      const mediaErr = this.video.error;
      if (!mediaErr || !this.#activeSession || this.#activeSession.destroyed) return;
      const msg = mediaErr.message || `Media decode error (code ${mediaErr.code})`;
      this.#setState({ status: "error", error: new Error(msg) });
    };

    this.#onVisibilityChange = () => {
      if (!this.inBackground) this.#activeSession?.onForeground();
    };
    document.addEventListener("visibilitychange", this.#onVisibilityChange);

    this.video.addEventListener("waiting", this.#onVideoWaiting);
    this.video.addEventListener("stalled", this.#onVideoWaiting);
    this.video.addEventListener("canplay", this.#onVideoCanPlay);
    this.video.addEventListener("pause", this.#onVideoPause);
    this.video.addEventListener("play", this.#onVideoPlay);
    this.video.addEventListener("error", this.#onVideoError);
  }

  #conn;
  #rootEffect;
  #broadcastSignal;
  #following;
  #activeBroadcast;
  #sessionGen;
  #activeSession;
  #destroyed;
  #stalls;
  #onVideoWaiting;
  #onVideoCanPlay;
  #onVideoPause;
  #onVideoPlay;
  #onVideoError;
  #onVisibilityChange;

  get targetLatencySec() {
    return LATENCY_MODES[this.latencyMode].targetSec;
  }

  get rebufferCushionSec() {
    return LATENCY_MODES[this.latencyMode].cushionSec;
  }

  // A hidden tab whose video is in a picture-in-picture window is still being watched.
  get inBackground() {
    const doc = this.video.ownerDocument;
    return doc.hidden && doc.pictureInPictureElement !== this.video;
  }

  #relayDelayFor(mode) {
    const { relayMinMs, relayMaxMs } = LATENCY_MODES[mode];
    return { min: Duration.millis(relayMinMs), max: Duration.millis(relayMaxMs) };
  }

  setLatencyMode(mode) {
    if (!Object.hasOwn(LATENCY_MODES, mode) || mode === this.latencyMode) return;
    this.latencyMode = mode;
    this.relayDelay.set(this.#relayDelayFor(mode));
    const session = this.#activeSession;
    if (session?.startedPlayback && !this.video.paused) session.seekToLive();
  }

  start() {
    if (this.#destroyed) return;
    const msInfo = getMediaSourceCtor();
    if (!msInfo) {
      this.#setState({
        status: "unsupported",
        error: new Error("This browser does not support Media Source Extensions (MSE)."),
      });
      return;
    }

    try {
      this.#conn = new Connection({ url: new URL(this.relayUrl) });
      this.#rootEffect = new Effect();
    } catch (err) {
      this.#setState({
        status: "unsupported",
        error: err instanceof Error ? err : new Error(String(err)),
      });
      return;
    }

    this.#rootEffect.run((effect) => {
      const connErr = effect.get(this.#conn.error);
      const failure = effect.get(this.#conn.failure);
      const status = effect.get(this.#conn.status);
      const transport = effect.get(this.#conn.transport);

      const transportName = transport === "webtransport"
        ? "WebTransport"
        : transport === "websocket"
          ? "WebSocket"
          : null;
      if (transportName !== this.state.transport) {
        this.#setState({ transport: transportName });
      }

      if (connErr) {
        this.#setState({ status: "error", error: connErr });
      } else if (failure && status === "disconnected" && !this.#activeSession) {
        this.#setState({ status: "error", error: failure });
      }
    });

    this.#rootEffect.run((effect) => {
      const origin = effect.get(this.#conn.origin);
      const name = effect.get(this.#broadcastSignal);
      if (!origin || !name) return;
      this.#attachFollow(origin, name, effect);
    });
  }

  setBroadcast(broadcastName, { preservePause = false } = {}) {
    if (this.#destroyed || broadcastName === this.broadcastName) return;
    this.broadcastName = broadcastName;
    if (!preservePause) {
      this.userPaused = false;
    }
    this.state.manualRendition = null;
    this.#activeBroadcast = null;
    this.telemetry = { videoBytes: 0, gopSec: null };
    this.#stalls.reset();
    this.#teardownSession();
    this.#setState({
      status: "connecting",
      error: null,
      renditions: [],
      activeRendition: null,
      manualRendition: null,
      audioConfig: null,
      isHdr: false,
      colorLabel: "SDR",
      reconnecting: false,
    });
    this.#broadcastSignal.set(broadcastName || null);
  }

  setManualRendition(name) {
    const next = name || null;
    if (next === this.state.manualRendition && !this.#activeSession?.failed) return;
    this.#setState({ manualRendition: next });
    if (this.#activeSession) {
      this.#activeSession.selectVideoRendition(next);
    }
  }

  // Deliberate pause. Pauses the browser makes on its own (hidden muted tab) don't come through here.
  pause() {
    this.userPaused = true;
    this.video.pause();
  }

  jumpToLive() {
    this.userPaused = false;
    const session = this.#activeSession;
    if (!session) return;
    if (this.state.autoplayBlocked) {
      this.#setState({ autoplayBlocked: false });
    }
    if (session.suspendedForPause) {
      session.resumeFromPause();
    } else {
      session.seekToLive();
    }
    // M4: invoke play() synchronously inside the user gesture so gesture-gated browsers unlock playback.
    this.video.play().catch(() => {});
  }

  // Moves the <video> element to another place or document without that counting as a pause.
  async relocateVideo(move) {
    const wasPlaying = !this.video.paused;
    this.relocating = true;
    try {
      move();
      // Removing a media element from its document pauses it asynchronously.
      await new Promise((resolve) => setTimeout(resolve, 50));
      if (wasPlaying && this.video.paused) await this.video.play();
    } catch {
      // Autoplay refused after the move; the controls show it as paused
    } finally {
      this.relocating = false;
    }
  }

  // Round trip to the relay, or null where the browser doesn't report it.
  async getRttMs() {
    try {
      const ms = (await this.#conn?.stats())?.rtt?.asMillis();
      return ms > 0 ? ms : null;
    } catch {
      return null;
    }
  }

  getStats() {
    const session = this.#activeSession;
    const vq = typeof this.video.getVideoPlaybackQuality === "function"
      ? this.video.getVideoPlaybackQuality()
      : null;
    const vRanges = session?.videoSb?.getBufferedRanges() ?? [];
    const aRanges = session?.audioSb?.getBufferedRanges() ?? [];
    const vEnd = vRanges.length > 0 ? vRanges[vRanges.length - 1][1] : null;
    const aEnd = aRanges.length > 0 ? aRanges[aRanges.length - 1][1] : null;
    const common = session?.getCommonBuffered();
    const ct = this.video.currentTime || 0;
    const rendition = this.state.activeRendition;

    return {
      ...this.telemetry,
      stalls: this.#stalls.count,
      recentStalls: this.#stalls.events,
      status: this.state.status,
      reconnecting: this.state.reconnecting,
      paused: this.video.paused,
      transport: this.state.transport || "connecting",
      rendition,
      videoWidth: this.video.videoWidth || this.state.activeRendition?.width || 0,
      videoHeight: this.video.videoHeight || this.state.activeRendition?.height || 0,
      isHdr: this.state.isHdr,
      colorLabel: this.state.colorLabel,
      colorDetail: describeColorDetail(
        mergeColorMetadata(rendition?.color, session?.detectedVideoColor),
        rendition?.bitDepth,
        rendition?.contentLight ?? session?.detectedVideoColor?.contentLight
      ),
      audioConfig: this.state.audioConfig,
      latencySec: common ? Math.max(0, common.end - ct) : null,
      videoBufSec: vEnd !== null ? Math.max(0, vEnd - ct) : null,
      audioBufSec: aEnd !== null ? Math.max(0, aEnd - ct) : null,
      targetLatencySec: this.targetLatencySec,
      playbackRate: this.video.playbackRate,
      droppedFrames: vq?.droppedVideoFrames ?? 0,
      totalFrames: vq?.totalVideoFrames ?? 0,
      videoFramesAppended: session?.videoFramesAppended ?? 0,
      audioFramesAppended: session?.audioFramesAppended ?? 0,
    };
  }

  destroy() {
    this.#destroyed = true;
    this.#activeBroadcast = null;
    this.#teardownSession();
    this.#following?.close();
    this.#following = null;
    this.#rootEffect?.close();
    this.#rootEffect = null;
    this.#conn?.close();
    this.#conn = null;
    document.removeEventListener("visibilitychange", this.#onVisibilityChange);
    this.#stalls.destroy();
    this.video.removeEventListener("waiting", this.#onVideoWaiting);
    this.video.removeEventListener("stalled", this.#onVideoWaiting);
    this.video.removeEventListener("canplay", this.#onVideoCanPlay);
    this.video.removeEventListener("pause", this.#onVideoPause);
    this.video.removeEventListener("play", this.#onVideoPlay);
    this.video.removeEventListener("error", this.#onVideoError);
  }

  // M11 fix: only read following.synced when broadcast is absent, and key session lifetime on broadcast identity.
  #attachFollow(origin, broadcastName, effect) {
    this.#following?.close();
    const following = origin.follow(Path.from(broadcastName));
    this.#following = following;
    effect.cleanup(() => {
      following.close();
      if (this.#following === following) this.#following = null;
      this.#activeBroadcast = null;
      this.#teardownSession();
    });

    effect.run((inner) => {
      const broadcast = inner.get(following.active);
      if (broadcast) {
        if (this.#activeBroadcast !== broadcast) {
          this.#activeBroadcast = broadcast;
          if (this.#activeSession?.canHold) this.#activeSession.rebind(broadcast);
          else this.#startSession(broadcast);
        }
        return;
      }

      const synced = inner.get(following.synced);
      const offline = synced && inner.get(this.#conn.status) === "connected";
      this.#activeBroadcast = null;
      const session = this.#activeSession;
      if (session?.canHold) {
        // Keep the last frame up. A relay that is back gets a fresh grace period to announce the broadcast again.
        session.beginOutage();
        const waitMs = offline ? OFFLINE_GRACE_MS : OUTAGE_HOLD_MS - (performance.now() - session.outageAt);
        const timer = window.setTimeout(() => this.#showUnavailable(offline), Math.max(0, waitMs));
        inner.cleanup(() => window.clearTimeout(timer));
        return;
      }
      if (synced) {
        this.#showUnavailable(true);
      } else {
        this.#teardownSession();
        this.#setState({ status: "connecting", error: null });
      }
    });
  }

  #showUnavailable(offline) {
    this.#teardownSession();
    this.#setState({
      status: offline ? "offline" : "error",
      error: offline ? null : new Error("Could not reach the relay. Still trying to reconnect."),
      renditions: [],
      activeRendition: null,
      audioConfig: null,
      isHdr: false,
      colorLabel: "SDR",
    });
  }

  #startSession(broadcast) {
    this.#teardownSession();
    const gen = ++this.#sessionGen;
    const msInfo = getMediaSourceCtor();
    if (!msInfo) return;

    this.#setState({ status: "loading", error: null });

    const session = new BroadcastMseSession({
      player: this,
      video: this.video,
      broadcast,
      msInfo,
      isCurrent: () => !this.#destroyed && gen === this.#sessionGen,
      onState: (patch) => {
        if (!this.#destroyed && gen === this.#sessionGen) {
          this.#setState(patch);
        }
      },
    });
    this.#activeSession = session;
    session.start();
  }

  #teardownSession() {
    this.#sessionGen++;
    const session = this.#activeSession;
    this.#activeSession = null;
    this.state.reconnecting = false;
    if (session) {
      session.destroy();
    }
  }

  #setState(patch) {
    Object.assign(this.state, patch);
    this.dispatchEvent(new CustomEvent("statechange", { detail: { ...this.state } }));
  }
}

export class BroadcastMseSession {
  constructor({ player, video, broadcast, msInfo, isCurrent, onState }) {
    this.player = player;
    this.video = video;
    this.broadcast = broadcast;
    this.msInfo = msInfo;
    this.isCurrent = isCurrent;
    this.onState = onState;

    this.destroyed = false;
    this.mediaSource = null;
    this.objectUrl = null;
    this.videoSb = null;
    this.audioSb = null;
    this.epochGen = 0;
    this.buffersReadyPromise = null;
    this.topology = { videoMime: null, audioMime: null };

    this.catalog = null;
    this.renditionMetas = [];
    this.activeVideoName = null;
    this.activeVideoConfig = null;
    this.activeAudioName = null;
    this.activeAudioConfig = null;

    this.videoGen = 0;
    this.audioGen = 0;
    this.videoRunnerAbort = null;
    this.audioRunnerAbort = null;
    this.activeAudioRunner = null;
    this.videoSeq = 1;
    this.audioSeq = 1;
    this.videoFramesAppended = 0;
    this.audioFramesAppended = 0;
    this.videoKeyframesSec = [];

    this.baseTimeUs = null;
    this.hasVideoTrack = false;
    this.hasAudioTrack = false;
    this.startedPlayback = false;
    this.firstFrameAt = 0;
    this.waitingSince = 0;
    this.paceTimer = null;

    // H7 pause suspension, M3 player-scoped pause intent, M1 terminal failure latch & H1/H2 restart guard
    this.pauseSuspendTimer = null;
    this.restartTimer = null;
    this.suspendedForPause = false;
    this.internalPause = false;
    this.failed = false;
    this.detectedVideoColor = null;
    this.detectedVideoKey = null;
    this.restartTimestamps = [];

    // Outage & rejoin: the MediaSource (and so the last frame) stays while tracks are re-subscribed
    this.catalogGen = 0;
    this.outageAt = 0;
    this.rejoinStartedAt = 0;
    this.rejoinFloorSec = 0;
    this.edgeProbe = null;
    this.rebuffering = false;
    this.refilledAt = 0;
    this.lastAppendAt = 0;
    this.lastSeenTime = -1;
    this.pausedByBrowser = false;
  }

  get targetLatencySec() {
    return this.player.targetLatencySec;
  }

  // Worth keeping on screen through an interruption: something has been shown and the buffers still work.
  get canHold() {
    return (
      !this.destroyed &&
      !this.failed &&
      !this.restartTimer &&
      (this.startedPlayback || this.rejoinStartedAt > 0) &&
      this.mediaSource?.readyState === "open"
    );
  }

  get userPaused() {
    return Boolean(this.player?.userPaused);
  }

  set userPaused(val) {
    if (this.player) this.player.userPaused = Boolean(val);
  }

  start() {
    this.paceTimer = window.setInterval(() => {
      this.tickPlayback(false);
      this.#checkInterruption();
    }, 350);
    this.#watchCatalogLoop();
  }

  // The broadcast went away (network drop, relay restart, publisher hiccup). Play out what is buffered, then freeze.
  beginOutage() {
    if (this.outageAt) return;
    this.outageAt = performance.now();
    this.#abortTrackRunners();
    this.onState({ reconnecting: true });
  }

  // The broadcast is back, possibly as a new publisher instance: continue in the same MediaSource.
  rebind(broadcast) {
    this.broadcast = broadcast;
    this.outageAt = 0;
    this.catalog = null;
    if (!this.suspendedForPause) this.#beginRejoin();
    this.onState({ reconnecting: !this.suspendedForPause });
    this.#watchCatalogLoop();
  }

  // Re-subscribe at the live edge without touching what is on screen. The first new keyframe is placed right
  // behind the old media, so neither a long gap nor a restarted publisher clock matters.
  #beginRejoin() {
    this.#clearRestartTimer();
    this.#abortTrackRunners();
    const ranges = [this.videoSb, this.audioSb].flatMap((sb) => sb?.getBufferedRanges() ?? []);
    this.rejoinFloorSec = Math.max(this.video.currentTime || 0, ...ranges.map(([, end]) => end)) + REJOIN_GAP_SEC;
    this.rejoinStartedAt = performance.now();
    this.baseTimeUs = null;
    this.startedPlayback = false;
    this.rebuffering = false;
    this.firstFrameAt = 0;
    this.edgeProbe = null;
    this.waitingSince = 0;
    this.activeVideoName = null;
    this.activeVideoConfig = null;
    this.activeAudioName = null;
    this.activeAudioConfig = null;
  }

  #resetRejoin() {
    this.rebuffering = false;
    this.rejoinStartedAt = 0;
    this.rejoinFloorSec = 0;
    this.edgeProbe = null;
  }

  #anchorTimeline(firstUs) {
    this.baseTimeUs = firstUs - Math.round(this.rejoinFloorSec * 1_000_000);
  }

  #checkInterruption() {
    if (this.destroyed || !this.isCurrent() || this.failed || this.suspendedForPause || this.outageAt) return;
    const now = performance.now();
    if (this.rejoinStartedAt) {
      if (now - this.rejoinStartedAt > REJOIN_TIMEOUT_MS) {
        // Nothing playable came back into the old buffers: start over from whatever the catalog says now.
        this.#resetRejoin();
        this.onState({ status: "loading", reconnecting: false });
        if (this.catalog) this.#applyCatalog(this.catalog, true);
        else this.#clearActiveTracks();
      }
      return;
    }
    // Packets can stop long before the transport notices. Only worth mentioning once the picture stands still.
    const time = this.video.currentTime;
    const frozen = time === this.lastSeenTime;
    this.lastSeenTime = time;
    if (
      frozen &&
      this.startedPlayback &&
      !this.video.paused &&
      !this.player.state.reconnecting &&
      now - this.lastAppendAt > STALL_NOTICE_MS
    ) {
      this.onState({ reconnecting: true });
    }
  }

  #noteAppend() {
    this.lastAppendAt = performance.now();
    if (!this.firstFrameAt) this.firstFrameAt = this.lastAppendAt;
    if (this.startedPlayback && this.player.state.reconnecting) this.onState({ reconnecting: false });
  }

  // Ran dry. Hold the frame instead of letting the browser resume on every sliver that arrives, which turns one
  // late stretch of video into a series of stutters. tickPlayback() ends it.
  beginRebuffer() {
    if (!this.startedPlayback || this.rebuffering || this.failed || this.video.paused || this.video.seeking) return;
    const common = this.getCommonBuffered();
    if (!common || common.end - this.video.currentTime > UNDERRUN_SEC) return;
    this.rebuffering = true;
    this.refilledAt = 0;
    this.edgeProbe = null;
    this.video.playbackRate = 0;
  }

  #tickRebuffer(common) {
    const now = performance.now();
    const ct = this.video.currentTime;
    const ahead = common.end - Math.max(common.start, ct);
    // Nothing to play yet, so there is nothing to hang on either. The clock for giving up starts with new media.
    if (ahead <= UNDERRUN_SEC && !this.refilledAt) return;
    this.refilledAt ||= now;
    const atLiveEdge = this.#liveEdgeReached(common, now);
    if (!(ahead >= this.player.rebufferCushionSec && atLiveEdge) && now - this.refilledAt < REBUFFER_MAX_MS) return;

    this.rebuffering = false;
    this.edgeProbe = null;
    this.waitingSince = 0;
    // Once, forward only: skip what came too late, but never replay what was already shown.
    if (common.end - this.targetLatencySec > ct + 0.05 || common.start > ct) this.seekToLive();
    else this.video.playbackRate = 1.0;
  }

  // Both tracks are there and only growing in real time, so the end of the buffer is where live is.
  #liveEdgeReached(common, now) {
    const probe = this.edgeProbe;
    let settled = false;
    if (!probe || now - probe.at >= 150) {
      settled = Boolean(probe) && common.end - probe.end < ((now - probe.at) / 1000) * 1.5 + 0.1;
      this.edgeProbe = { at: now, end: common.end };
    }
    return settled && !this.#tracksApart();
  }

  // Audio is small and arrives first on a slow link; while video trails it, more video is on its way.
  #tracksApart() {
    const ends = [this.videoSb, this.audioSb].flatMap((sb) => sb?.getBufferedRanges().at(-1)?.[1] ?? []);
    return Math.max(...ends) - Math.min(...ends) > TRACK_CATCH_UP_SEC;
  }

  seekToLive() {
    const bounds = this.startedPlayback ? this.getCommonBuffered() : null;
    if (!bounds) return;
    this.rebuffering = false;
    const rawTarget = bounds.end - this.targetLatencySec;
    try {
      this.video.currentTime = Math.min(Math.max(bounds.start, rawTarget), Math.max(bounds.start, bounds.end - 0.05));
      this.video.playbackRate = 1.0;
    } catch {
      // Ignore seek failures
    }
  }

  // Back from a hidden tab: audio kept playing untouched, so only jump when real drift built up.
  onForeground() {
    if (this.destroyed || !this.isCurrent()) return;
    if (this.pausedByBrowser) {
      this.pausedByBrowser = false;
      if (this.video.paused && !this.userPaused) this.player.jumpToLive();
      return;
    }
    const common = this.startedPlayback && !this.video.paused ? this.getCommonBuffered() : null;
    if (common && common.end - this.video.currentTime > this.targetLatencySec * 1.85) this.seekToLive();
  }

  // C1 fix: synchronously create ALL required SourceBuffers on sourceopen BEFORE any init append!
  #initMediaSourceForTopology(videoMime, audioMime, { keepRunners = false } = {}) {
    this.#clearRestartTimer();
    if (!keepRunners) {
      this.#abortTrackRunners();
    }
    this.#cleanupMediaSource();

    const myEpoch = ++this.epochGen;
    this.#resetRejoin();
    this.failed = false;
    this.topology = { videoMime, audioMime };
    this.baseTimeUs = null;
    this.startedPlayback = false;
    this.firstFrameAt = 0;
    this.waitingSince = 0;
    this.videoSeq = 1;
    this.audioSeq = 1;
    this.videoKeyframesSec = [];

    if (!videoMime && !audioMime) {
      this.buffersReadyPromise = Promise.resolve(false);
      return myEpoch;
    }

    const { Ctor, managed } = this.msInfo;
    const ms = new Ctor();
    this.mediaSource = ms;

    this.buffersReadyPromise = new Promise((resolve, reject) => {
      const onOpen = () => {
        if (this.destroyed || !this.isCurrent() || myEpoch !== this.epochGen || ms.readyState !== "open") {
          resolve(false);
          return;
        }
        try {
          const onBufErr = (err) => this.#onEpochBufferError(myEpoch, err);
          if (videoMime) {
            const vSb = ms.addSourceBuffer(videoMime);
            vSb.mode = "segments";
            this.videoSb = new QueuedSourceBuffer(ms, vSb, this.video, videoMime, {
              getSafePruneEnd: (keepSec) => this.getSafeVideoPruneEnd(keepSec),
              onBufferError: onBufErr,
            });
          }
          if (audioMime) {
            const aSb = ms.addSourceBuffer(audioMime);
            aSb.mode = "segments";
            this.audioSb = new QueuedSourceBuffer(ms, aSb, this.video, audioMime, {
              onBufferError: onBufErr,
            });
          }
          resolve(true);
        } catch (err) {
          reject(err);
        }
      };

      if (ms.readyState === "open") {
        onOpen();
      } else {
        ms.addEventListener("sourceopen", onOpen, { once: true });
      }
    });
    this.buffersReadyPromise.catch(() => {});

    // Attach to <video>; Safari/iOS ManagedMediaSource REQUIRES disableRemotePlayback = true beforehand!
    if (managed) {
      this.video.disableRemotePlayback = true;
      try {
        this.video.srcObject = ms;
      } catch {
        this.objectUrl = URL.createObjectURL(ms);
        this.video.src = this.objectUrl;
      }
    } else {
      this.objectUrl = URL.createObjectURL(ms);
      this.video.src = this.objectUrl;
    }
    return myEpoch;
  }

  #abortTrackRunners() {
    this.videoGen++;
    this.audioGen++;
    this.videoRunnerAbort?.abort();
    this.audioRunnerAbort?.abort();
    this.videoRunnerAbort = null;
    this.audioRunnerAbort = null;
    this.activeAudioRunner = null;
  }

  #cleanupMediaSource() {
    this.videoSb?.close();
    this.audioSb?.close();
    this.videoSb = null;
    this.audioSb = null;

    if (this.mediaSource && this.mediaSource.readyState === "open") {
      try {
        this.mediaSource.endOfStream();
      } catch {
        // Ignore
      }
    }
    this.mediaSource = null;

    try {
      this.internalPause = true;
      this.video.pause();
      if (this.video.srcObject) this.video.srcObject = null;
      this.video.removeAttribute("src");
      this.video.load();
      this.video.playbackRate = 1.0;
    } catch {
      // Ignore
    } finally {
      this.internalPause = false;
    }
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
  }

  #clearRestartTimer() {
    if (this.restartTimer) {
      window.clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
  }

  destroy() {
    this.destroyed = true;
    this.epochGen++;
    if (this.paceTimer) {
      window.clearInterval(this.paceTimer);
      this.paceTimer = null;
    }
    if (this.pauseSuspendTimer) {
      window.clearTimeout(this.pauseSuspendTimer);
      this.pauseSuspendTimer = null;
    }
    this.#clearRestartTimer();
    this.#abortTrackRunners();
    this.#cleanupMediaSource();
  }

  // H2: handle async SourceBuffer error at the MediaSource epoch level (covers quality-switch race).
  #onEpochBufferError(epochGen, err) {
    if (this.destroyed || !this.isCurrent() || epochGen !== this.epochGen) return;
    this.#restartFromActiveCatalog(err instanceof Error ? err : new Error(String(err)));
  }

  #schedulePauseSuspend() {
    if (this.destroyed || this.suspendedForPause) return;
    if (this.pauseSuspendTimer) window.clearTimeout(this.pauseSuspendTimer);
    this.pauseSuspendTimer = window.setTimeout(() => {
      this.pauseSuspendTimer = null;
      if (this.destroyed || !this.isCurrent() || !this.video.paused) return;
      this.suspendedForPause = true;
      this.#abortTrackRunners();
    }, PAUSE_SUSPEND_DELAY_MS);
  }

  // M1: mark session terminally failed so tickPlayback() never overwrites status:"error" with "live".
  #fail(err) {
    this.#clearRestartTimer();
    this.failed = true;
    this.#abortTrackRunners();
    this.onState({
      status: "error",
      error: err instanceof Error ? err : new Error(String(err)),
      reconnecting: false,
    });
  }

  // H7 + M3 + H1: track explicit user pause intent, ignoring internal teardown pauses and video decode errors.
  onVideoPause() {
    if (this.destroyed || this.internalPause || this.player.relocating || this.failed || this.video.error) return;
    if (!this.startedPlayback && !this.rejoinStartedAt) return;
    if (this.rebuffering) {
      this.rebuffering = false;
      this.video.playbackRate = 1.0;
    }
    // Browsers pause hidden tabs without audible sound to save power; that is not the viewer's choice.
    if (!this.userPaused && this.player.inBackground && (this.video.muted || !this.hasAudioTrack)) {
      this.pausedByBrowser = true;
    } else {
      this.userPaused = true;
    }
    this.#schedulePauseSuspend();
  }

  onVideoPlay() {
    if (this.player.relocating) return;
    const resuming = this.userPaused;
    this.userPaused = false;
    this.pausedByBrowser = false;
    if (this.player.state.autoplayBlocked) {
      this.onState({ autoplayBlocked: false });
    }
    if (this.pauseSuspendTimer) {
      window.clearTimeout(this.pauseSuspendTimer);
      this.pauseSuspendTimer = null;
    }
    if (this.suspendedForPause) {
      this.resumeFromPause();
    } else if (resuming) {
      // Resumed by something other than our own controls: skip the media that piled up during the pause.
      this.seekToLive();
    }
  }

  // M8: on resume, reconcile against the latest catalog rather than blindly reviving removed tracks.
  resumeFromPause() {
    if (this.destroyed || !this.isCurrent()) return;
    this.#clearRestartTimer();
    this.userPaused = false;
    this.suspendedForPause = false;
    this.restartTimestamps = [];
    if (this.outageAt) {
      this.onState({ reconnecting: true });
      return;
    }
    if (this.canHold) {
      this.#beginRejoin();
      // Keep showing the paused frame instead of playing out what was buffered before the pause.
      this.video.playbackRate = 0;
      if (this.catalog) this.#applyCatalog(this.catalog);
      return;
    }
    if (this.catalog) {
      this.#applyCatalog(this.catalog, true);
    } else {
      this.#restartFromActiveCatalog();
    }
  }

  // H8: keyframe-aware pruning boundary strictly behind the currently playing GOP.
  getSafeVideoPruneEnd(keepBehindSec) {
    const ct = this.video.currentTime || 0;
    const kfs = this.videoKeyframesSec;
    if (kfs.length < 2) return 0;

    // Find start of the currently playing GOP (latest keyframe <= currentTime + small epsilon)
    let activeGopIdx = -1;
    for (let i = kfs.length - 1; i >= 0; i--) {
      if (kfs[i] <= ct + 0.05) {
        activeGopIdx = i;
        break;
      }
    }
    if (activeGopIdx <= 0) return 0;

    const activeGopStart = kfs[activeGopIdx];
    const cutoff = activeGopStart - keepBehindSec;
    let pruneIdx = -1;
    for (let i = activeGopIdx - 1; i >= 0; i--) {
      if (kfs[i] <= cutoff) {
        pruneIdx = i;
        break;
      }
    }
    if (pruneIdx < 0) return 0;
    const boundary = kfs[pruneIdx];
    // Trim history entries strictly before the chosen boundary (keep boundary itself)
    if (pruneIdx > 0) {
      kfs.splice(0, pruneIdx);
    }
    return boundary;
  }

  #recordVideoKeyframe(ptsSec) {
    const kfs = this.videoKeyframesSec;
    if (kfs.length === 0 || ptsSec > kfs[kfs.length - 1] + 0.001) {
      kfs.push(ptsSec);
    }
  }

  async #watchCatalogLoop() {
    const broadcast = this.broadcast;
    const gen = ++this.catalogGen;
    const isCurrent = () => !this.destroyed && this.isCurrent() && gen === this.catalogGen;
    try {
      for await (const item of watchCatalog(broadcast)) {
        if (!isCurrent()) return;
        this.#applyCatalog(item.value);
      }
    } catch (err) {
      this.#failUnlessOutage(err, () => isCurrent() && !broadcast.closed.peek());
    }
  }

  // A dropped connection errors its tracks a moment before the broadcast itself is reported gone.
  #failUnlessOutage(err, stillRelevant) {
    window.setTimeout(() => {
      if (!this.destroyed && !this.outageAt && stillRelevant()) this.#fail(err);
    }, 1000);
  }

  #videoMimeFor(cfg) {
    if (!cfg?.codec) return null;
    if (classifyVideoCodec(cfg.codec) === "unknown") return null;
    let cmafInit = null;
    try {
      cmafInit = parseOptionalCmafInit(cfg);
    } catch {
      // Validated when subscribing
    }
    const entryType = getVideoSampleEntryType(cfg.codec, cmafInit);
    const outCodec =
      entryType === "avc3" && cfg.codec.startsWith("avc1")
        ? `avc3${cfg.codec.slice(4)}`
        : entryType === "hev1" && cfg.codec.startsWith("hvc1")
          ? `hev1${cfg.codec.slice(4)}`
          : cfg.codec;
    return `video/mp4; codecs="${outCodec}"`;
  }

  #audioMimeFor(cfg) {
    if (!cfg?.codec) return null;
    const fam = classifyAudioCodec(cfg.codec);
    if (fam === "unknown") return null;
    return `audio/mp4; codecs="${fam === "opus" ? "opus" : normalizeAacCodec(cfg.codec)}"`;
  }

  #isVideoSupported(cfg) {
    if (!isSupportedContainer(cfg)) return false;
    const mime = this.#videoMimeFor(cfg);
    if (!mime) return false;
    try {
      return this.msInfo.Ctor.isTypeSupported(mime);
    } catch {
      return false;
    }
  }

  #isAudioSupported(cfg) {
    if (!isSupportedContainer(cfg)) return false;
    const mime = this.#audioMimeFor(cfg);
    if (!mime) return false;
    try {
      return this.msInfo.Ctor.isTypeSupported(mime);
    } catch {
      return false;
    }
  }

  #applyCatalog(catalog, forceRebuild = false) {
    this.catalog = catalog;
    const rawVideo = catalog?.video?.renditions ?? {};
    const rawAudio = catalog?.audio?.renditions ?? {};

    // H12 fix: exclude disabled (enabled === false) & unrouted cross-broadcast renditions before ranking.
    const eligibleVideo = {};
    for (const [id, cfg] of Object.entries(rawVideo)) {
      if (cfg && cfg.enabled !== false && !cfg.broadcast) eligibleVideo[id] = cfg;
    }
    const eligibleAudio = {};
    for (const [id, cfg] of Object.entries(rawAudio)) {
      if (cfg && cfg.enabled !== false && !cfg.broadcast) eligibleAudio[id] = cfg;
    }

    const rankedVideo = CatalogVideo.ranked(eligibleVideo);
    const allMetas = rankedVideo.map(([name, cfg]) => ({
      ...getRenditionMeta(name, cfg),
      supported: this.#isVideoSupported(cfg),
    }));
    const supportedVideo = allMetas.filter((m) => m.supported);
    this.renditionMetas = supportedVideo;

    const rankedAudio = CatalogAudio.ranked(eligibleAudio);
    const bestAudioEntry = rankedAudio.find(([, cfg]) => this.#isAudioSupported(cfg)) ?? null;

    // A restarting publisher fills its catalog step by step. Keep the held frame until the same kinds of track are back.
    if (this.rejoinStartedAt) {
      const videoMissing = this.topology.videoMime && supportedVideo.length === 0;
      const audioMissing = this.topology.audioMime && !bestAudioEntry;
      if (videoMissing || audioMissing) return;
    }

    // M8: clear active selections/topology when catalog has unsupported-only or zero playable tracks.
    if (allMetas.length > 0 && supportedVideo.length === 0) {
      this.#clearActiveTracks();
      this.onState({
        status: "unsupported",
        error: new Error(`Browser MSE cannot decode stream codec (${allMetas[0].codec}).`),
        renditions: [],
        activeRendition: null,
        audioConfig: null,
        isHdr: false,
        colorLabel: "SDR",
        reconnecting: false,
      });
      return;
    }

    if (supportedVideo.length === 0 && !bestAudioEntry) {
      this.#clearActiveTracks();
      this.onState({
        status: "loading",
        error: null,
        renditions: [],
        activeRendition: null,
        audioConfig: null,
        isHdr: false,
        colorLabel: "SDR",
      });
      return;
    }

    // L4: when no manual rendition is pinned, Highest mode always chooses the top-ranked supported rendition.
    const manual = this.player.state.manualRendition;
    const chosenVideo = (manual ? supportedVideo.find((m) => m.name === manual) : null) ?? supportedVideo[0] ?? null;

    const nextVideoName = chosenVideo?.name ?? null;
    const nextVideoConfig = chosenVideo?.config ?? null;
    const nextAudioName = bestAudioEntry?.[0] ?? null;
    const nextAudioConfig = bestAudioEntry?.[1] ?? null;

    // L3: preserve in-band bitstream HDR detection across unrelated catalog updates while video decode config is unchanged.
    const nextVideoKey = chosenVideo ? `${chosenVideo.name}|${videoDecodeKey(chosenVideo.config)}` : null;
    if (nextVideoKey !== this.detectedVideoKey) {
      this.detectedVideoColor = null;
      this.detectedVideoKey = null;
    }
    const effectiveColor = mergeColorMetadata(chosenVideo?.color, this.detectedVideoColor);

    this.onState({
      renditions: supportedVideo,
      activeRendition: chosenVideo,
      audioConfig: nextAudioConfig,
      isHdr: isHdrColor(effectiveColor),
      colorLabel: describeColorSpace(effectiveColor),
    });

    if (this.suspendedForPause) {
      this.activeVideoName = nextVideoName;
      this.activeVideoConfig = nextVideoConfig;
      this.activeAudioName = nextAudioName;
      this.activeAudioConfig = nextAudioConfig;
      return;
    }

    this.#reconcileTracks(nextVideoName, nextVideoConfig, nextAudioName, nextAudioConfig, forceRebuild);
  }

  #clearActiveTracks() {
    this.#clearRestartTimer();
    this.#abortTrackRunners();
    this.#cleanupMediaSource();
    this.#resetRejoin();
    this.topology = { videoMime: null, audioMime: null };
    this.hasVideoTrack = false;
    this.hasAudioTrack = false;
    this.activeVideoName = null;
    this.activeVideoConfig = null;
    this.activeAudioName = null;
    this.activeAudioConfig = null;
    this.detectedVideoColor = null;
    this.detectedVideoKey = null;
    this.startedPlayback = false;
  }

  // H4 + H5 + M5 + C1 + L2: check pending topology and decode-only config equality before launching runners.
  #reconcileTracks(nextVideoName, nextVideoConfig, nextAudioName, nextAudioConfig, forceRebuild = false) {
    const nextVideoMime = this.#videoMimeFor(nextVideoConfig);
    const nextAudioMime = this.#audioMimeFor(nextAudioConfig);

    const videoChanged =
      nextVideoName !== this.activeVideoName ||
      videoDecodeKey(nextVideoConfig) !== videoDecodeKey(this.activeVideoConfig);
    const audioChanged =
      nextAudioName !== this.activeAudioName ||
      audioDecodeKey(nextAudioConfig) !== audioDecodeKey(this.activeAudioConfig);

    const hadVideo = Boolean(this.topology.videoMime);
    const hadAudio = Boolean(this.topology.audioMime);
    const hasVideo = Boolean(nextVideoMime);
    const hasAudio = Boolean(nextAudioMime);

    const curVideoMime = this.videoSb ? this.videoSb.mimeType : this.topology.videoMime;
    const curAudioMime = this.audioSb ? this.audioSb.mimeType : this.topology.audioMime;

    const videoNeedsRebuild =
      hasVideo &&
      curVideoMime &&
      nextVideoMime !== curVideoMime &&
      (!this.videoSb || typeof this.videoSb.sb.changeType !== "function");
    const audioNeedsRebuild =
      hasAudio &&
      curAudioMime &&
      nextAudioMime !== curAudioMime &&
      (!this.audioSb || typeof this.audioSb.sb.changeType !== "function");

    const recoveringFromFailure = this.failed && !forceRebuild;
    const needsMediaSourceRebuild =
      forceRebuild ||
      this.failed ||
      !this.mediaSource ||
      hadVideo !== hasVideo ||
      hadAudio !== hasAudio ||
      videoNeedsRebuild ||
      audioNeedsRebuild;

    if (recoveringFromFailure) {
      this.restartTimestamps = [];
    }

    this.hasVideoTrack = hasVideo;
    this.hasAudioTrack = hasAudio;
    this.activeVideoName = nextVideoName;
    this.activeVideoConfig = nextVideoConfig;
    this.activeAudioName = nextAudioName;
    this.activeAudioConfig = nextAudioConfig;

    if (needsMediaSourceRebuild) {
      this.#initMediaSourceForTopology(nextVideoMime, nextAudioMime);
      if (nextVideoName && nextVideoConfig) {
        this.#startVideoTrack(nextVideoName, nextVideoConfig);
      }
      if (nextAudioName && nextAudioConfig) {
        this.#startAudioTrack(nextAudioName, nextAudioConfig);
      }
      return;
    }

    if (videoChanged && nextVideoName && nextVideoConfig) {
      this.#startVideoTrack(nextVideoName, nextVideoConfig);
    }
    if (audioChanged && nextAudioName && nextAudioConfig) {
      this.#startAudioTrack(nextAudioName, nextAudioConfig);
    }
  }

  selectVideoRendition(manualName) {
    // Nothing to switch yet during an interruption; the next catalog picks up the new choice.
    if (this.outageAt || !this.catalog) return;
    const chosen = manualName
      ? this.renditionMetas.find((m) => m.name === manualName)
      : this.renditionMetas[0];
    if (!chosen || (chosen.name === this.activeVideoName && !this.failed)) return;
    this.detectedVideoColor = null;
    this.detectedVideoKey = null;
    this.onState({
      activeRendition: chosen,
      isHdr: chosen.hdr,
      colorLabel: describeColorSpace(chosen.color),
    });
    if (this.suspendedForPause) {
      this.activeVideoName = chosen.name;
      this.activeVideoConfig = chosen.config;
      return;
    }
    this.#reconcileTracks(chosen.name, chosen.config, this.activeAudioName, this.activeAudioConfig);
  }

  // H2 + H1 + M1 recovery: cleanly rebuild MediaSource + restart both tracks with progressive backoff
  // so corrupt frames early in 2s-4s GOPs wait for the next clean GOP instead of exhausting retries immediately.
  #restartFromActiveCatalog(reasonErr = null) {
    if (this.destroyed || !this.isCurrent()) return false;
    const now = performance.now();
    this.restartTimestamps = this.restartTimestamps.filter((t) => now - t < MAX_RESTARTS_WINDOW_MS);
    const attemptIdx = this.restartTimestamps.length;
    if (attemptIdx >= MAX_RESTARTS_IN_WINDOW) {
      if (reasonErr) {
        this.#fail(reasonErr);
      }
      return false;
    }
    this.restartTimestamps.push(now);
    const delayMs = RESTART_BACKOFF_MS[Math.min(attemptIdx, RESTART_BACKOFF_MS.length - 1)] ?? 0;

    if (delayMs <= 0) {
      this.#reconcileTracks(
        this.activeVideoName,
        this.activeVideoConfig,
        this.activeAudioName,
        this.activeAudioConfig,
        true
      );
      return true;
    }

    this.#clearRestartTimer();
    this.#abortTrackRunners();
    this.#cleanupMediaSource();
    this.epochGen++;
    this.onState({ status: "loading", error: null });
    this.restartTimer = window.setTimeout(() => {
      this.restartTimer = null;
      if (this.destroyed || !this.isCurrent() || this.suspendedForPause || this.failed) return;
      this.#reconcileTracks(
        this.activeVideoName,
        this.activeVideoConfig,
        this.activeAudioName,
        this.activeAudioConfig,
        true
      );
    }, delayMs);
    return true;
  }

  // H4: audio-only same-group rewind rebuilds MediaSource in-place without re-subscribing to the same group.
  #rebuildMediaSourceForAudioRewind() {
    if (this.destroyed || !this.isCurrent() || this.hasVideoTrack || !this.topology.audioMime) {
      return null;
    }
    const now = performance.now();
    this.restartTimestamps = this.restartTimestamps.filter((t) => now - t < MAX_RESTARTS_WINDOW_MS);
    if (this.restartTimestamps.length >= MAX_RESTARTS_IN_WINDOW) {
      this.#fail(new Error("Audio timeline reset"));
      return null;
    }
    this.restartTimestamps.push(now);
    return this.#initMediaSourceForTopology(null, this.topology.audioMime, { keepRunners: true });
  }

  #startVideoTrack(renditionName, config) {
    this.videoRunnerAbort?.abort();
    const ac = new AbortController();
    this.videoRunnerAbort = ac;
    const myVideoGen = ++this.videoGen;
    const myEpochGen = this.epochGen;

    let cmafInit = null;
    try {
      cmafInit = parseOptionalCmafInit(config);
    } catch (err) {
      this.#fail(err);
      return;
    }
    const cmafTimingMap = new WeakMap();

    const trackName = resolveTrackName(config, renditionName);
    const delay = this.player.relayDelay;
    const sub = this.broadcast.track(trackName).subscribe(
      delaySubscription(delay.peek(), { ranges: [{ priority: PRIORITY.video }] })
    );

    let consumer;
    try {
      const format = createContainerFormat(config, "video", cmafInit, cmafTimingMap);
      consumer = new ContainerConsumer(sub, { format, delay });
    } catch (err) {
      sub.close();
      this.#fail(err);
      return;
    }

    ac.signal.addEventListener("abort", () => {
      consumer.close();
      sub.close();
    }, { once: true });

    const isRunnerValid = () =>
      !ac.signal.aborted &&
      !this.destroyed &&
      this.isCurrent() &&
      myVideoGen === this.videoGen &&
      myEpochGen === this.epochGen;

    this.#runVideoLoop(consumer, renditionName, config, cmafInit, cmafTimingMap, isRunnerValid);
  }

  async #runVideoLoop(consumer, renditionName, config, cmafInit, cmafTimingMap, isRunnerValid) {
    const family = classifyVideoCodec(config.codec);
    const preferAnnexB = !config.description && !cmafInit;
    const hasExplicitFramerate = Boolean(config.framerate && config.framerate > 0);
    const nominalDurUs = hasExplicitFramerate
      ? Math.round(1_000_000 / config.framerate)
      : 33_333;
    const scheduler = new VideoDecodeScheduler({
      nominalDurUs,
      hasExplicitFramerate,
      explicitReorder: (config.reorder ?? 0) > 0,
    });

    let awaitingKeyframe = true;
    let joinKeyframePtsUs = null;
    let initSent = false;
    let sampleEntryType = getVideoSampleEntryType(config.codec, cmafInit);
    let naluLengthSize = 4;
    let lastKeyframePtsUs = null;

    const emitReadyFrames = async (readyList) => {
      for (const f of readyList) {
        if (!isRunnerValid() || !this.videoSb) return;
        const seg = buildMediaSegment({
          sequenceNumber: this.videoSeq++,
          trackId: 1,
          baseDecodeTime: f.dtsUs,
          samples: [{
            data: f.data,
            duration: Math.max(1000, Math.min(2_000_000, Math.round(f.durationUs))),
            flags: f.keyframe ? SAMPLE_FLAGS_SYNC : SAMPLE_FLAGS_NON_SYNC,
            cto: f.ctoUs,
          }],
        });
        await this.videoSb.append(seg, isRunnerValid);
        if (!isRunnerValid()) return;
        this.videoFramesAppended++;
        this.player.telemetry.videoBytes += f.data.byteLength;
        if (f.keyframe) {
          this.#recordVideoKeyframe(f.relPtsUs / 1_000_000);
        }
        this.videoSb.maybePrune(isRunnerValid);
        this.#noteAppend();
        this.tickPlayback(false);
      }
    };

    try {
      const ready = await this.buffersReadyPromise;
      if (!ready || !isRunnerValid()) return;

      for (;;) {
        const item = await consumer.next();
        if (!item || !isRunnerValid()) break;

        if (item.kind === "gap" || item.kind === "end") {
          await emitReadyFrames(scheduler.flush());
          scheduler.reset();
          awaitingKeyframe = true;
          joinKeyframePtsUs = null;
          continue;
        }

        const { frame } = item;
        if (!frame.payload || frame.payload.byteLength === 0) continue;

        if (awaitingKeyframe && !frame.keyframe) {
          continue;
        }

        const ptsUs = Math.round(frame.timestamp.asMicros());

        // H2 (open-GOP): discard RASL leading B-frames displaying before the keyframe we joined on.
        if (awaitingKeyframe) {
          joinKeyframePtsUs = ptsUs;
        } else if (frame.keyframe) {
          joinKeyframePtsUs = null;
        } else if (joinKeyframePtsUs !== null && ptsUs < joinKeyframePtsUs) {
          continue;
        }

        // H2 fix: detect clock restart against recent keyframes (handles 0 -> 90m -> 0!)
        if (frame.keyframe && lastKeyframePtsUs !== null && ptsUs < lastKeyframePtsUs - 500_000) {
          this.#restartFromActiveCatalog(new Error("Publisher timeline reset"));
          return;
        }
        if (frame.keyframe) {
          // Only between neighbouring groups: after a gap the distance says nothing about the encoder.
          if (lastKeyframePtsUs !== null && !awaitingKeyframe && ptsUs > lastKeyframePtsUs) {
            this.player.telemetry.gopSec = (ptsUs - lastKeyframePtsUs) / 1_000_000;
          }
          lastKeyframePtsUs = ptsUs;
        }

        const cmafTiming = cmafTimingMap.get(frame.payload);

        // Establish shared A/V timeline anchor on first video keyframe (for CMAF B-frames, anchor on min(pts, dts) so dts >= 0!)
        if (this.baseTimeUs === null) {
          this.#anchorTimeline(cmafTiming ? Math.min(ptsUs, cmafTiming.dtsUs) : ptsUs);
          this.activeAudioRunner?.onAnchorReady();
        } else if (ptsUs < this.baseTimeUs - 500_000) {
          this.#restartFromActiveCatalog(new Error("Video timeline moved before session anchor"));
          return;
        }

        const relPtsUs = Math.max(0, ptsUs - this.baseTimeUs);
        const trueDtsUs = cmafTiming ? Math.max(0, cmafTiming.dtsUs - this.baseTimeUs) : null;
        const explicitDurUs = cmafTiming?.durationUs
          || (frame.duration ? Math.round(frame.duration.asMicros()) : 0);

        if (!initSent) {
          const initResult = buildVideoInitSegment({
            trackId: 1,
            timescale: 1_000_000,
            codec: config.codec,
            description: config.description,
            codedWidth: config.codedWidth,
            codedHeight: config.codedHeight,
            displayAspectWidth: config.displayAspectWidth,
            displayAspectHeight: config.displayAspectHeight,
            color: config.color,
            firstKeyframe: frame.payload,
            cmafInit,
          });
          if (!isRunnerValid() || !this.videoSb) return;
          sampleEntryType = initResult.sampleEntryType;
          naluLengthSize = initResult.naluLengthSize;

          if (initResult.color) {
            this.detectedVideoColor = initResult.color;
            this.detectedVideoKey = `${renditionName}|${videoDecodeKey(config)}`;
            if (!this.player.state.isHdr && isHdrColor(initResult.color)) {
              this.onState({ isHdr: true, colorLabel: describeColorSpace(initResult.color) });
            }
          }

          if (this.videoSb.mimeType !== initResult.mimeType) {
            await this.videoSb.changeType(initResult.mimeType, isRunnerValid);
          }
          await this.videoSb.append(initResult.initSegment, isRunnerValid);
          if (!isRunnerValid()) return;
          initSent = true;
        }

        // Normalize bitstream to ISOBMFF sample format (M3: policy keyed on sampleEntryType; L4: prefer Annex-B if no desc)
        let sampleData = frame.payload;
        if (family === "av1") {
          sampleData = sanitizeAv1Sample(sampleData);
        } else if (family === "hevc" || family === "h264") {
          sampleData = normalizeNaluSample(sampleData, family, sampleEntryType, naluLengthSize, preferAnnexB);
        }

        const wasAwaitingKeyframe = awaitingKeyframe;
        awaitingKeyframe = false;

        const readyFrames = scheduler.push({
          data: sampleData,
          relPtsUs,
          trueDtsUs,
          explicitDurUs,
          keyframe: frame.keyframe,
          isJoinKeyframe: wasAwaitingKeyframe && frame.keyframe,
        });
        await emitReadyFrames(readyFrames);
      }

      await emitReadyFrames(scheduler.flush());
    } catch (err) {
      if (err?.name === "StaleOperationError" || !isRunnerValid()) return;
      const msg = String(err?.message || err || "");
      // H2: recover cleanly if ContainerConsumer rejects a publisher timestamp rewind
      if (/below the previous group start|rewind|backwards/i.test(msg)) {
        this.#restartFromActiveCatalog(err instanceof Error ? err : new Error(msg));
        return;
      }
      // H1: attempt single coordinated recovery on SourceBuffer error, else surface error
      if (/SourceBuffer/i.test(msg)) {
        if (this.#restartFromActiveCatalog(err instanceof Error ? err : new Error(msg))) return;
      }
      this.#failUnlessOutage(err instanceof Error ? err : new Error(msg), isRunnerValid);
    }
  }

  #startAudioTrack(renditionName, config) {
    this.audioRunnerAbort?.abort();
    const ac = new AbortController();
    this.audioRunnerAbort = ac;
    const myAudioGen = ++this.audioGen;
    const myEpochGen = this.epochGen;

    let cmafInit = null;
    try {
      cmafInit = parseOptionalCmafInit(config);
    } catch (err) {
      this.#fail(err);
      return;
    }
    const cmafTimingMap = new WeakMap();

    const trackName = resolveTrackName(config, renditionName);
    const warmup = config.warmup ? Duration.millis(config.warmup) : Duration.ZERO;
    const delay = this.player.relayDelay;
    const sub = this.broadcast.track(trackName).subscribe(
      delaySubscription(delay.peek(), { ranges: [{ priority: PRIORITY.audio }] })
    );

    let consumer;
    try {
      const format = createContainerFormat(config, "audio", cmafInit, cmafTimingMap);
      consumer = new ContainerConsumer(sub, { format, delay, warmup });
    } catch (err) {
      sub.close();
      this.#fail(err);
      return;
    }

    ac.signal.addEventListener("abort", () => {
      consumer.close();
      sub.close();
    }, { once: true });

    this.#runAudioLoop(consumer, config, cmafInit, ac.signal, myAudioGen, myEpochGen);
  }

  async #runAudioLoop(consumer, config, cmafInit, abortSignal, myAudioGen, initialEpochGen) {
    let myEpochGen = initialEpochGen;
    const isRunnerValid = () =>
      !abortSignal.aborted &&
      !this.destroyed &&
      this.isCurrent() &&
      myAudioGen === this.audioGen &&
      myEpochGen === this.epochGen;
    const family = classifyAudioCodec(config.codec);
    const hasExplicitAudioDesc = Boolean(config.description || cmafInit?.description);
    let initResult = hasExplicitAudioDesc || family !== "aac"
      ? buildAudioInitSegment({
          trackId: 1,
          codec: config.codec,
          description: config.description,
          sampleRate: config.sampleRate,
          numberOfChannels: config.numberOfChannels,
          bitrate: config.bitrate,
          cmafInit,
        })
      : null;

    const computeAacSamples = (res) => {
      let samples = 1024;
      if (res && res.family === "aac" && res.ascBytes) {
        try {
          const parsed = CatalogAac.parseConfig(res.ascBytes);
          if (parsed?.frameSamples && parsed.coreSampleRate > 0) {
            samples = Math.round((parsed.frameSamples * res.timescale) / parsed.coreSampleRate);
          }
        } catch {
          // Keep 1024 fallback
        }
      }
      return samples;
    };

    let aacParsedSamples = computeAacSamples(initResult);
    let lastAcceptedAudioPtsUs = null;

    // H11 fix: per-runner pre-anchor queue & serialized state (never shared across audio codec switches!)
    const runner = {
      initSent: false,
      nextSamplePos: null,
      batch: [],
      batchBaseSample: 0,
      pendingBeforeAnchor: [],
      chain: Promise.resolve(),
      onAnchorReady: () => {},
    };
    this.activeAudioRunner = runner;

    const flushBatch = async () => {
      if (runner.batch.length === 0 || !this.audioSb || !isRunnerValid()) return;
      const samples = runner.batch;
      const baseSample = runner.batchBaseSample;
      runner.batch = [];
      const seg = buildMediaSegment({
        sequenceNumber: this.audioSeq++,
        trackId: 1,
        baseDecodeTime: baseSample,
        samples,
      });
      await this.audioSb.append(seg, isRunnerValid);
      if (!isRunnerValid()) return;
      this.audioFramesAppended += samples.length;
      this.audioSb.maybePrune(isRunnerValid);
      this.#noteAppend();
      this.tickPlayback(false);
    };

    const appendDecodedAudioFrame = async (payload, ptsUs, frameDurUs) => {
      if (!isRunnerValid() || !this.audioSb || this.baseTimeUs === null) return;

      // H3: defer AAC init when description is absent so ADTS header / HE-AAC profile can build exact ASC
      if (!initResult) {
        initResult = buildAudioInitSegment({
          trackId: 1,
          codec: config.codec,
          description: config.description,
          sampleRate: config.sampleRate,
          numberOfChannels: config.numberOfChannels,
          bitrate: config.bitrate,
          cmafInit,
          firstFrame: payload,
        });
        aacParsedSamples = computeAacSamples(initResult);
      }

      const timescale = initResult.timescale;

      // M1 fix: split concatenated ADTS FIRST, then filter individual access units against baseTimeUs!
      const units = initResult.family === "aac" ? extractAacAccessUnits(payload) : [payload];
      if (units.length === 0) return;

      const toleranceSamples = Math.round(timescale * 0.005);
      let unitPtsUs = ptsUs;

      for (let i = 0; i < units.length; i++) {
        const unit = units[i];
        let durSamples;
        if (units.length === 1 && frameDurUs > 0) {
          durSamples = Math.max(1, Math.round((frameDurUs * timescale) / 1_000_000));
        } else if (initResult.family === "opus") {
          durSamples = opusPacketSamples(unit);
        } else {
          durSamples = aacParsedSamples;
        }
        const unitDurUs = Math.round((durSamples * 1_000_000) / timescale);

        // H4 fix: detect backward clock jumps after audio startup (covers audio-only same-group restarts!)
        if (lastAcceptedAudioPtsUs !== null && unitPtsUs < lastAcceptedAudioPtsUs - 500_000) {
          if (!this.hasVideoTrack) {
            runner.batch = [];
            runner.batchBaseSample = 0;
            const nextEpoch = this.#rebuildMediaSourceForAudioRewind();
            if (nextEpoch === null) return;
            myEpochGen = nextEpoch;
            runner.initSent = false;
            runner.nextSamplePos = null;
            lastAcceptedAudioPtsUs = null;
            const ready = await this.buffersReadyPromise;
            if (!ready || !isRunnerValid() || !this.audioSb) return;
            this.baseTimeUs = unitPtsUs;
          } else {
            this.#restartFromActiveCatalog(new Error("Audio timeline reset"));
            return;
          }
        }

        // H10 + M1: discard individual access units starting before baseTimeUs (never clamping to 0!)
        const unitRelUs = unitPtsUs - this.baseTimeUs;
        if (unitRelUs < 0) {
          unitPtsUs += unitDurUs;
          continue;
        }

        if (!runner.initSent) {
          if (this.audioSb.mimeType !== initResult.mimeType) {
            await this.audioSb.changeType(initResult.mimeType, isRunnerValid);
          }
          await this.audioSb.append(initResult.initSegment, isRunnerValid);
          if (!isRunnerValid()) return;
          runner.initSent = true;
        }

        const targetSample = Math.round((unitRelUs * timescale) / 1_000_000);
        if (runner.nextSamplePos === null || Math.abs(targetSample - runner.nextSamplePos) > toleranceSamples) {
          await flushBatch();
          runner.nextSamplePos = targetSample;
        }

        if (runner.batch.length === 0) {
          runner.batchBaseSample = runner.nextSamplePos;
        }
        runner.batch.push({
          data: unit,
          duration: durSamples,
          flags: SAMPLE_FLAGS_SYNC,
        });
        runner.nextSamplePos += durSamples;
        lastAcceptedAudioPtsUs = unitPtsUs;
        unitPtsUs += unitDurUs;

        if (runner.batch.length >= AUDIO_BATCH_SIZE) {
          await flushBatch();
        }
      }
    };

    const enqueueAudioOp = (fn) => {
      const next = runner.chain.then(fn);
      // Keep chain alive after rejection so subsequent cleanup doesn't hang, while surfacing errors to caller
      runner.chain = next.catch(() => {});
      return next;
    };

    runner.onAnchorReady = () => {
      if (!isRunnerValid() || runner.pendingBeforeAnchor.length === 0) return;
      const queued = runner.pendingBeforeAnchor.splice(0);
      enqueueAudioOp(async () => {
        for (const item of queued) {
          if (!isRunnerValid()) return;
          await appendDecodedAudioFrame(item.payload, item.ptsUs, item.frameDurUs);
        }
        await flushBatch();
      }).catch((err) => {
        if (err?.name !== "StaleOperationError" && isRunnerValid()) {
          this.#restartFromActiveCatalog(err instanceof Error ? err : new Error(String(err)));
        }
      });
    };

    try {
      const ready = await this.buffersReadyPromise;
      if (!ready || !isRunnerValid()) return;

      for (;;) {
        const item = await consumer.next();
        if (!item || !isRunnerValid()) break;

        if (item.kind === "gap" || item.kind === "end") {
          await enqueueAudioOp(async () => {
            await flushBatch();
            runner.nextSamplePos = null;
          });
          continue;
        }

        const { frame } = item;
        if (!frame.payload || frame.payload.byteLength === 0) continue;
        const ptsUs = Math.round(frame.timestamp.asMicros());
        const frameDurUs = frame.duration ? Math.round(frame.duration.asMicros()) : 0;

        if (this.baseTimeUs === null) {
          if (!this.hasVideoTrack) {
            this.#anchorTimeline(ptsUs);
          } else {
            runner.pendingBeforeAnchor.push({ payload: frame.payload, ptsUs, frameDurUs });
            if (runner.pendingBeforeAnchor.length > 100) {
              runner.pendingBeforeAnchor.shift();
            }
            continue;
          }
        }

        await enqueueAudioOp(() => appendDecodedAudioFrame(frame.payload, ptsUs, frameDurUs));
      }

      await enqueueAudioOp(() => flushBatch());
    } catch (err) {
      if (err?.name === "StaleOperationError" || !isRunnerValid()) return;
      const msg = String(err?.message || err || "");
      if (/below the previous group start|rewind|backwards|SourceBuffer/i.test(msg)) {
        if (this.#restartFromActiveCatalog(err instanceof Error ? err : new Error(msg))) return;
      }
      this.#failUnlessOutage(err instanceof Error ? err : new Error(msg), isRunnerValid);
    } finally {
      if (this.activeAudioRunner === runner) {
        this.activeAudioRunner = null;
      }
    }
  }

  // H6 fix: true multi-range A/V intersection; never invents playable media across gaps or disjoint A/V.
  getCommonBufferedRanges() {
    const vRanges = this.videoSb ? this.videoSb.getBufferedRanges() : [];
    const aRanges = this.audioSb ? this.audioSb.getBufferedRanges() : [];
    if (this.hasVideoTrack && this.hasAudioTrack) {
      if (vRanges.length === 0 || aRanges.length === 0) return [];
      return intersectRanges(vRanges, aRanges);
    }
    return this.hasVideoTrack ? vRanges : aRanges;
  }

  getCommonBuffered() {
    const ranges = this.getCommonBufferedRanges();
    if (ranges.length === 0) return null;
    const newest = ranges[ranges.length - 1];
    return { start: newest[0], end: newest[1] };
  }

  tickPlayback(fromWaiting) {
    if (this.destroyed || !this.isCurrent() || this.suspendedForPause || this.failed) return;
    const common = this.getCommonBuffered();
    if (!common) return;

    // 1. Start (or rejoin): wait for ~0.35s of buffer and for the join burst to finish, so that the chosen start
    // position really is the target distance from the live edge. Audio arrives first on a slow link, and while video
    // still trails it the burst isn't over, however slowly it grows. Never wait longer than 1.2s, or 2.5s for that.
    if (!this.startedPlayback) {
      if (common.start < this.rejoinFloorSec - 0.1) return;
      const now = performance.now();
      const atLiveEdge = this.#liveEdgeReached(common, now);
      const waited = this.firstFrameAt > 0 ? now - this.firstFrameAt : 0;
      const ready = (common.end - common.start >= 0.35 && atLiveEdge) || waited > (this.#tracksApart() ? 2500 : 1200);
      if (!ready) return;

      this.#resetRejoin();
      this.startedPlayback = true;
      this.seekToLive();
      this.onState({ status: "live", error: null, reconnecting: false });
      // M3: respect explicit user pause across MediaSource rebuilds
      if (!this.userPaused) {
        this.#attemptPlay();
      } else {
        this.#schedulePauseSuspend();
      }
      return;
    }

    if (this.video.paused) return;

    if (this.rebuffering) {
      this.#tickRebuffer(common);
      return;
    }

    const ct = this.video.currentTime;
    const now = performance.now();

    // M2 fix: duration-aware gap recovery strictly inside the next playable common range!
    const ranges = this.getCommonBufferedRanges();
    if (ranges.length > 0) {
      const safeTargetIn = (s, e) => s + Math.min(0.02, (e - s) / 2);
      if (ct < ranges[0][0] - 0.05) {
        try {
          this.video.currentTime = safeTargetIn(ranges[0][0], ranges[0][1]);
        } catch {
          // Ignore
        }
        return;
      }
      const insidePlayable = ranges.some(([s, e]) => ct >= s - 0.01 && ct <= e - 0.04);
      if (fromWaiting || this.video.readyState < 3 || !insidePlayable) {
        if (!this.waitingSince) this.waitingSince = now;
        if (now - this.waitingSince > 350) {
          for (let i = 0; i < ranges.length; i++) {
            if (ranges[i][0] > ct) {
              try {
                this.video.currentTime = safeTargetIn(ranges[i][0], ranges[i][1]);
                this.waitingSince = 0;
              } catch {
                // Ignore
              }
              return;
            }
          }
        }
      } else {
        this.waitingSince = 0;
      }
    }

    // 3. Gentle live-edge pacing around the target: 4% faster when behind, 4% slower when the buffer runs thin.
    // Far behind it seeks, but a background tab keeps its audio unbroken for longer and catches up on return.
    const latency = common.end - ct;
    const target = this.targetLatencySec;
    const rate = this.video.playbackRate;
    if (latency > target + (this.player.inBackground ? 10 : Math.max(1.5, target * 3))) {
      this.seekToLive();
    } else if (latency > target * 1.85) {
      if (rate !== 1.04) this.video.playbackRate = 1.04;
    } else if (latency < target * 0.5) {
      if (rate !== 0.96) this.video.playbackRate = 0.96;
    } else if (rate > 1 ? latency <= target * 1.25 : rate < 1 && latency >= target * 0.9) {
      this.video.playbackRate = 1.0;
    }
  }

  async #attemptPlay() {
    const myEpoch = this.epochGen;
    try {
      await this.video.play();
      if (this.destroyed || !this.isCurrent() || myEpoch !== this.epochGen) return;
      if (!this.video.muted && this.player.state.autoplayMuted) {
        this.onState({ autoplayMuted: false, autoplayBlocked: false });
      } else if (this.player.state.autoplayBlocked) {
        this.onState({ autoplayBlocked: false });
      }
    } catch (err) {
      if (this.destroyed || !this.isCurrent() || myEpoch !== this.epochGen || err?.name === "AbortError") {
        return;
      }
      if (err?.name === "NotAllowedError" && !this.video.muted) {
        this.video.muted = true;
        this.onState({ autoplayMuted: true });
        try {
          await this.video.play();
          return;
        } catch (mutedErr) {
          if (
            this.destroyed ||
            !this.isCurrent() ||
            myEpoch !== this.epochGen ||
            mutedErr?.name === "AbortError"
          ) {
            return;
          }
          // Fall through to M4 blocked-autoplay suspension below
        }
      }
      // M4: if even muted autoplay is blocked, pause-suspend ingestion so quota cannot leak indefinitely.
      this.onState({ autoplayBlocked: true });
      this.#schedulePauseSuspend();
    }
  }
}
