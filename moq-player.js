import {
  Connection,
  Path,
  watchCatalog,
  resolveTrackName,
  CatalogVideo,
  CatalogAudio,
  PRIORITY,
  ContainerConsumer,
  Legacy,
  Loc,
  Raw,
  Cts,
  delaySubscription,
  CmafFormat,
  decodeCmafInit,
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
  sanitizeAv1Sample,
  normalizeNaluSample,
  sanitizeAacSample,
  aacSamplesPerFrame,
  opusPacketSamples,
  parseAv1Dimensions,
  SAMPLE_FLAGS_SYNC,
  SAMPLE_FLAGS_NON_SYNC,
} from "./fmp4.js";

const DEFAULT_TARGET_LATENCY_SEC = 1.0;
const RELAY_DELAY_MIN_MS = 1000;
const RELAY_DELAY_MAX_MS = 4000;
const AUDIO_BATCH_SIZE = 3;

function getMediaSourceCtor() {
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

function createContainerFormat(config, kind) {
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
    case "cmaf": {
      const init = decodeCmafInit(base64ToBytes(container.init));
      return new CmafFormat(init);
    }
    default:
      throw new Error(`Unsupported container format for ${kind}: ${container.kind}`);
  }
}

export function formatBitrateLabel(bps) {
  if (!Number.isFinite(bps) || bps <= 0) return null;
  if (bps >= 1_000_000) {
    const rounded = Math.round((bps / 1_000_000) * 10) / 10;
    return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)} Mbps`;
  }
  return `${Math.round(bps / 1000)} kbps`;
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

export function getRenditionMeta(name, config) {
  let width = config?.codedWidth;
  let height = config?.codedHeight;
  if ((!width || !height) && config?.codec?.startsWith("av01") && config?.description) {
    const parsed = parseAv1Dimensions(config.description);
    if (parsed) {
      width = parsed.width;
      height = parsed.height;
    }
  }
  const bitrate = config?.bitrate ?? 0;
  const bitrateLabel = formatBitrateLabel(bitrate);
  const hdr = isHdrColor(config?.color);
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
    width: width || 0,
    height: height || 0,
    area,
    bitrate,
    framerate: config?.framerate || 0,
    codec: config?.codec || "",
    hdr,
    color: config?.color,
    shortLabel,
    title,
    subtitle,
    config,
  };
}

class QueuedSourceBuffer {
  constructor(mediaSource, sourceBuffer, videoEl, mimeType) {
    this.mediaSource = mediaSource;
    this.sb = sourceBuffer;
    this.video = videoEl;
    this.mimeType = mimeType;
    this.queue = [];
    this.busy = false;
    this.closed = false;
    this.lastPruneAt = 0;
    this.onError = null;
  }

  enqueue(op) {
    if (this.closed) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.queue.push({ op, resolve, reject });
      this.#drain();
    });
  }

  append(bytes) {
    return this.enqueue({ kind: "append", bytes });
  }

  remove(start, end) {
    return this.enqueue({ kind: "remove", start, end });
  }

  changeType(mimeType) {
    return this.enqueue({ kind: "changeType", mimeType });
  }

  maybePrune() {
    const now = performance.now();
    if (now - this.lastPruneAt < 4000) return;
    this.lastPruneAt = now;
    if (this.closed || this.mediaSource.readyState !== "open") return;
    try {
      const b = this.sb.buffered;
      if (b.length > 0 && this.video.currentTime - b.start(0) > 15) {
        const end = Math.max(0, this.video.currentTime - 10);
        if (end > b.start(0) + 1) {
          this.remove(0, end).catch(() => {});
        }
      }
    } catch {
      // Ignore transient buffered access errors
    }
  }

  getBufferedRange() {
    if (this.closed) return null;
    try {
      const b = this.sb.buffered;
      if (!b || b.length === 0) return null;
      return { start: b.start(0), end: b.end(b.length - 1), ranges: b };
    } catch {
      return null;
    }
  }

  close() {
    this.closed = true;
    const pending = this.queue.splice(0);
    for (const item of pending) {
      item.resolve();
    }
  }

  async #waitUpdateEnd() {
    if (!this.sb.updating) return;
    await new Promise((resolve) => {
      const done = () => {
        this.sb.removeEventListener("updateend", done);
        this.sb.removeEventListener("error", done);
        resolve();
      };
      this.sb.addEventListener("updateend", done, { once: true });
      this.sb.addEventListener("error", done, { once: true });
    });
  }

  async #drain() {
    if (this.busy || this.closed) return;
    this.busy = true;
    try {
      while (this.queue.length > 0 && !this.closed) {
        if (this.mediaSource.readyState !== "open") {
          this.close();
          break;
        }
        const item = this.queue.shift();
        try {
          await this.#waitUpdateEnd();
          if (this.closed || this.mediaSource.readyState !== "open") {
            item.resolve();
            break;
          }
          const { op } = item;
          if (op.kind === "changeType") {
            if (typeof this.sb.changeType === "function") {
              this.sb.changeType(op.mimeType);
              this.mimeType = op.mimeType;
            }
          } else if (op.kind === "remove") {
            if (op.end > op.start) {
              this.sb.remove(op.start, op.end);
              await this.#waitUpdateEnd();
            }
          } else if (op.kind === "append") {
            try {
              this.sb.appendBuffer(op.bytes);
              await this.#waitUpdateEnd();
            } catch (err) {
              if (err?.name === "QuotaExceededError" && this.mediaSource.readyState === "open") {
                const pruneEnd = Math.max(0, this.video.currentTime - 2);
                if (pruneEnd > 0) {
                  this.sb.remove(0, pruneEnd);
                  await this.#waitUpdateEnd();
                }
                if (!this.closed && this.mediaSource.readyState === "open") {
                  this.sb.appendBuffer(op.bytes);
                  await this.#waitUpdateEnd();
                }
              } else {
                throw err;
              }
            }
          }
          item.resolve();
        } catch (err) {
          if (!this.closed) {
            this.onError?.(err);
          }
          item.resolve();
        }
      }
    } finally {
      this.busy = false;
    }
  }
}

export class MoqMsePlayer extends EventTarget {
  constructor(videoEl, { relayUrl, broadcastName, targetLatencySec = DEFAULT_TARGET_LATENCY_SEC } = {}) {
    super();
    this.video = videoEl;
    this.relayUrl = relayUrl;
    this.broadcastName = broadcastName;
    this.targetLatencySec = targetLatencySec;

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
      transport: null,
    };

    this.#conn = null;
    this.#rootEffect = null;
    this.#broadcastSignal = new Signal(broadcastName || null);
    this.#following = null;
    this.#sessionGen = 0;
    this.#activeSession = null;
    this.#destroyed = false;

    this.video.playsInline = true;
    try {
      this.video.preservesPitch = true;
    } catch {
      // Ignore if unsupported
    }

    this.#onVideoWaiting = () => this.#checkPlayback(true);
    this.#onVideoCanPlay = () => this.#checkPlayback(false);
    this.#onVideoError = () => {
      const mediaErr = this.video.error;
      if (!mediaErr || !this.#activeSession) return;
      const msg = mediaErr.message || `Media decode error (code ${mediaErr.code})`;
      this.#setState({ status: "error", error: new Error(msg) });
    };
    this.video.addEventListener("waiting", this.#onVideoWaiting);
    this.video.addEventListener("stalled", this.#onVideoWaiting);
    this.video.addEventListener("canplay", this.#onVideoCanPlay);
    this.video.addEventListener("error", this.#onVideoError);
  }

  #conn;
  #rootEffect;
  #broadcastSignal;
  #following;
  #sessionGen;
  #activeSession;
  #destroyed;
  #onVideoWaiting;
  #onVideoCanPlay;
  #onVideoError;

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

    this.#conn = new Connection({ url: new URL(this.relayUrl) });
    this.#rootEffect = new Effect();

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

  setBroadcast(broadcastName) {
    if (this.#destroyed || broadcastName === this.broadcastName) return;
    this.broadcastName = broadcastName;
    this.state.manualRendition = null;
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
    });
    this.#broadcastSignal.set(broadcastName || null);
  }

  setManualRendition(name) {
    const next = name || null;
    if (next === this.state.manualRendition) return;
    this.#setState({ manualRendition: next });
    if (this.#activeSession) {
      this.#activeSession.selectVideoRendition(next);
    }
  }

  jumpToLive() {
    const session = this.#activeSession;
    if (!session) return;
    const bounds = session.getCommonBuffered();
    if (!bounds) return;
    const target = Math.max(bounds.start, bounds.end - this.targetLatencySec);
    try {
      this.video.currentTime = target;
      this.video.playbackRate = 1.0;
    } catch {
      // Ignore seek failures
    }
    this.video.play().catch(() => {});
  }

  getStats() {
    const session = this.#activeSession;
    const vq = typeof this.video.getVideoPlaybackQuality === "function"
      ? this.video.getVideoPlaybackQuality()
      : null;
    const vRange = session?.videoSb?.getBufferedRange();
    const aRange = session?.audioSb?.getBufferedRange();
    const common = session?.getCommonBuffered();
    const ct = this.video.currentTime || 0;

    return {
      status: this.state.status,
      transport: this.state.transport || "connecting",
      rendition: this.state.activeRendition,
      videoWidth: this.video.videoWidth || this.state.activeRendition?.width || 0,
      videoHeight: this.video.videoHeight || this.state.activeRendition?.height || 0,
      isHdr: this.state.isHdr,
      colorLabel: this.state.colorLabel,
      audioConfig: this.state.audioConfig,
      latencySec: common ? Math.max(0, common.end - ct) : null,
      videoBufSec: vRange ? Math.max(0, vRange.end - ct) : null,
      audioBufSec: aRange ? Math.max(0, aRange.end - ct) : null,
      playbackRate: this.video.playbackRate,
      droppedFrames: vq?.droppedVideoFrames ?? 0,
      totalFrames: vq?.totalVideoFrames ?? 0,
      videoFramesAppended: session?.videoFramesAppended ?? 0,
      audioFramesAppended: session?.audioFramesAppended ?? 0,
    };
  }

  destroy() {
    this.#destroyed = true;
    this.#teardownSession();
    this.#following?.close();
    this.#following = null;
    this.#rootEffect?.close();
    this.#rootEffect = null;
    this.#conn?.close();
    this.#conn = null;
    this.video.removeEventListener("waiting", this.#onVideoWaiting);
    this.video.removeEventListener("stalled", this.#onVideoWaiting);
    this.video.removeEventListener("canplay", this.#onVideoCanPlay);
    this.video.removeEventListener("error", this.#onVideoError);
  }

  #attachFollow(origin, broadcastName, effect) {
    this.#following?.close();
    const following = origin.follow(Path.from(broadcastName));
    this.#following = following;
    effect.cleanup(() => {
      following.close();
      if (this.#following === following) this.#following = null;
    });

    effect.run((inner) => {
      const broadcast = inner.get(following.active);
      const synced = inner.get(following.synced);

      if (!broadcast) {
        this.#teardownSession();
        if (synced) {
          this.#setState({
            status: "offline",
            error: null,
            renditions: [],
            activeRendition: null,
            audioConfig: null,
            isHdr: false,
            colorLabel: "SDR",
          });
        } else {
          this.#setState({ status: "connecting", error: null });
        }
        return;
      }

      this.#startSession(broadcast);
      inner.cleanup(() => {
        this.#teardownSession();
      });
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
      targetLatencySec: this.targetLatencySec,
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
    if (session) {
      session.destroy();
    }
  }

  #checkPlayback(fromWaiting) {
    this.#activeSession?.tickPlayback(fromWaiting);
  }

  #setState(patch) {
    Object.assign(this.state, patch);
    this.dispatchEvent(new CustomEvent("statechange", { detail: { ...this.state } }));
  }
}

class BroadcastMseSession {
  constructor({ player, video, broadcast, msInfo, targetLatencySec, isCurrent, onState }) {
    this.player = player;
    this.video = video;
    this.broadcast = broadcast;
    this.msInfo = msInfo;
    this.targetLatencySec = targetLatencySec;
    this.isCurrent = isCurrent;
    this.onState = onState;

    this.destroyed = false;
    this.mediaSource = null;
    this.objectUrl = null;
    this.videoSb = null;
    this.audioSb = null;

    this.catalog = null;
    this.renditionMetas = [];
    this.activeVideoName = null;
    this.activeVideoConfig = null;
    this.activeAudioName = null;
    this.activeAudioConfig = null;

    this.videoRunnerAbort = null;
    this.audioRunnerAbort = null;
    this.videoSeq = 1;
    this.audioSeq = 1;
    this.videoFramesAppended = 0;
    this.audioFramesAppended = 0;

    // Shared broadcast PTS epoch (in microseconds) so video & audio align at t=0.000s
    this.baseTimeUs = null;
    this.pendingAudioBeforeAnchor = [];
    this.hasVideoTrack = false;
    this.hasAudioTrack = false;
    this.startedPlayback = false;
    this.firstFrameAt = 0;
    this.waitingSince = 0;
    this.paceTimer = null;
    this.msOpenPromise = null;
  }

  start() {
    this.#initMediaSource();
    this.paceTimer = window.setInterval(() => this.tickPlayback(false), 350);
    this.#watchCatalogLoop();
  }

  #initMediaSource() {
    this.#cleanupMediaSource();
    const { Ctor, managed } = this.msInfo;
    const ms = new Ctor();
    this.mediaSource = ms;

    this.msOpenPromise = new Promise((resolve) => {
      if (ms.readyState === "open") {
        resolve(ms);
        return;
      }
      ms.addEventListener("sourceopen", () => resolve(ms), { once: true });
    });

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
      this.video.pause();
      if (this.video.srcObject) this.video.srcObject = null;
      this.video.removeAttribute("src");
      this.video.load();
    } catch {
      // Ignore
    }
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
  }

  destroy() {
    this.destroyed = true;
    if (this.paceTimer) {
      window.clearInterval(this.paceTimer);
      this.paceTimer = null;
    }
    this.videoRunnerAbort?.abort();
    this.audioRunnerAbort?.abort();
    this.videoRunnerAbort = null;
    this.audioRunnerAbort = null;
    this.#cleanupMediaSource();
  }

  async #watchCatalogLoop() {
    try {
      for await (const item of watchCatalog(this.broadcast)) {
        if (this.destroyed || !this.isCurrent()) return;
        this.#applyCatalog(item.value);
      }
    } catch (err) {
      if (this.destroyed || !this.isCurrent()) return;
      // Broadcast closure is handled by following.active becoming undefined.
      if (!this.broadcast.closed.peek()) {
        this.onState({ status: "error", error: err instanceof Error ? err : new Error(String(err)) });
      }
    }
  }

  #isVideoSupported(cfg) {
    const family = classifyVideoCodec(cfg?.codec);
    if (family === "unknown") return false;
    const mime = `video/mp4; codecs="${cfg.codec}"`;
    try {
      return this.msInfo.Ctor.isTypeSupported(mime);
    } catch {
      return false;
    }
  }

  #isAudioSupported(cfg) {
    const family = classifyAudioCodec(cfg?.codec);
    if (family === "unknown") return false;
    const mimeCodec = family === "opus" ? "opus" : cfg.codec;
    const mime = `audio/mp4; codecs="${mimeCodec}"`;
    try {
      return this.msInfo.Ctor.isTypeSupported(mime);
    } catch {
      return false;
    }
  }

  #applyCatalog(catalog) {
    this.catalog = catalog;
    const rawVideo = catalog?.video?.renditions ?? {};
    const rawAudio = catalog?.audio?.renditions ?? {};

    const rankedVideo = CatalogVideo.ranked(rawVideo);
    const allMetas = rankedVideo
      .map(([name, cfg]) => ({ ...getRenditionMeta(name, cfg), supported: this.#isVideoSupported(cfg) }))
      .sort((a, b) => (b.area - a.area) || (b.bitrate - a.bitrate));

    const supportedVideo = allMetas.filter((m) => m.supported);
    this.renditionMetas = supportedVideo;

    const rankedAudio = CatalogAudio.ranked(rawAudio);
    const bestAudioEntry = rankedAudio.find(([, cfg]) => this.#isAudioSupported(cfg)) ?? null;

    if (allMetas.length > 0 && supportedVideo.length === 0) {
      this.onState({
        status: "unsupported",
        error: new Error(`Browser MSE cannot decode stream codec (${allMetas[0].codec}).`),
        renditions: [],
      });
      return;
    }

    this.hasVideoTrack = supportedVideo.length > 0;
    this.hasAudioTrack = Boolean(bestAudioEntry);

    // Choose video rendition
    const manual = this.player.state.manualRendition;
    let chosenVideo = manual ? supportedVideo.find((m) => m.name === manual) : null;
    if (!chosenVideo && this.activeVideoName) {
      chosenVideo = supportedVideo.find((m) => m.name === this.activeVideoName) ?? null;
    }
    if (!chosenVideo) {
      chosenVideo = supportedVideo[0] ?? null;
    }

    const nextVideoName = chosenVideo?.name ?? null;
    const nextAudioName = bestAudioEntry?.[0] ?? null;
    const nextAudioConfig = bestAudioEntry?.[1] ?? null;

    this.onState({
      renditions: supportedVideo,
      activeRendition: chosenVideo,
      audioConfig: nextAudioConfig,
      isHdr: Boolean(chosenVideo?.hdr),
      colorLabel: describeColorSpace(chosenVideo?.color),
    });

    if (nextVideoName && (nextVideoName !== this.activeVideoName || JSON.stringify(chosenVideo.config) !== JSON.stringify(this.activeVideoConfig))) {
      this.#startVideoTrack(nextVideoName, chosenVideo.config);
    }

    if (nextAudioName && (nextAudioName !== this.activeAudioName || JSON.stringify(nextAudioConfig) !== JSON.stringify(this.activeAudioConfig))) {
      this.#startAudioTrack(nextAudioName, nextAudioConfig);
    }
  }

  selectVideoRendition(manualName) {
    const chosen = manualName
      ? this.renditionMetas.find((m) => m.name === manualName)
      : this.renditionMetas[0];
    if (!chosen || chosen.name === this.activeVideoName) return;
    this.onState({
      activeRendition: chosen,
      isHdr: chosen.hdr,
      colorLabel: describeColorSpace(chosen.color),
    });
    this.#startVideoTrack(chosen.name, chosen.config);
  }

  #startVideoTrack(renditionName, config) {
    this.videoRunnerAbort?.abort();
    const ac = new AbortController();
    this.videoRunnerAbort = ac;
    this.activeVideoName = renditionName;
    this.activeVideoConfig = config;

    const trackName = resolveTrackName(config, renditionName);
    const delay = {
      min: Duration.millis(RELAY_DELAY_MIN_MS),
      max: Duration.millis(RELAY_DELAY_MAX_MS),
    };
    const sub = this.broadcast.track(trackName).subscribe(
      delaySubscription(delay, { ranges: [{ priority: PRIORITY.video }] })
    );

    let consumer;
    try {
      const format = createContainerFormat(config, "video");
      consumer = new ContainerConsumer(sub, { format, delay });
    } catch (err) {
      sub.close();
      this.onState({ status: "error", error: err instanceof Error ? err : new Error(String(err)) });
      return;
    }

    ac.signal.addEventListener("abort", () => {
      consumer.close();
      sub.close();
    }, { once: true });

    this.#runVideoLoop(consumer, config, ac.signal);
  }

  async #ensureVideoSourceBuffer(initResult) {
    const ms = await this.msOpenPromise;
    if (this.destroyed || !this.isCurrent() || ms.readyState !== "open") return null;

    if (!this.videoSb) {
      const sb = ms.addSourceBuffer(initResult.mimeType);
      sb.mode = "segments";
      this.videoSb = new QueuedSourceBuffer(ms, sb, this.video, initResult.mimeType);
      this.videoSb.onError = (err) => {
        if (!this.destroyed && this.isCurrent()) {
          this.onState({ status: "error", error: err instanceof Error ? err : new Error(String(err)) });
        }
      };
    } else if (this.videoSb.mimeType !== initResult.mimeType) {
      if (typeof this.videoSb.sb.changeType === "function") {
        await this.videoSb.changeType(initResult.mimeType);
      } else {
        // Fallback: browsers without changeType need a clean MediaSource reset on codec change
        this.#resetEpoch();
        return this.#ensureVideoSourceBuffer(initResult);
      }
    }
    await this.videoSb.append(initResult.initSegment);
    return this.videoSb;
  }

  async #ensureAudioSourceBuffer(initResult) {
    const ms = await this.msOpenPromise;
    if (this.destroyed || !this.isCurrent() || ms.readyState !== "open") return null;

    if (!this.audioSb) {
      const sb = ms.addSourceBuffer(initResult.mimeType);
      sb.mode = "segments";
      this.audioSb = new QueuedSourceBuffer(ms, sb, this.video, initResult.mimeType);
      this.audioSb.onError = (err) => {
        if (!this.destroyed && this.isCurrent()) {
          this.onState({ status: "error", error: err instanceof Error ? err : new Error(String(err)) });
        }
      };
    } else if (this.audioSb.mimeType !== initResult.mimeType) {
      if (typeof this.audioSb.sb.changeType === "function") {
        await this.audioSb.changeType(initResult.mimeType);
      }
    }
    await this.audioSb.append(initResult.initSegment);
    return this.audioSb;
  }

  #resetEpoch() {
    this.baseTimeUs = null;
    this.pendingAudioBeforeAnchor = [];
    this.startedPlayback = false;
    this.firstFrameAt = 0;
    this.videoSeq = 1;
    this.audioSeq = 1;
    if (this.#audioState) {
      this.#audioState.initSent = false;
      this.#audioState.nextSamplePos = null;
      this.#audioState.batch = [];
    }
    this.#initMediaSource();
  }

  async #runVideoLoop(consumer, config, signal) {
    const family = classifyVideoCodec(config.codec);
    const nominalDurUs = config.framerate && config.framerate > 0
      ? Math.round(1_000_000 / config.framerate)
      : 33_333;
    const hasOutOfBandDesc = Boolean(config.description);

    let awaitingKeyframe = true;
    let initSent = false;
    let pending = null; // 1-frame lookahead for exact frame duration
    let lastDtsUs = null;

    const flushPending = async (durationUs) => {
      if (!pending || !this.videoSb || signal.aborted || this.destroyed) return;
      const frame = pending;
      pending = null;
      const seg = buildMediaSegment({
        sequenceNumber: this.videoSeq++,
        trackId: 1,
        baseDecodeTime: frame.dtsUs,
        samples: [{
          data: frame.data,
          duration: Math.max(1000, Math.min(2_000_000, Math.round(durationUs))),
          flags: frame.keyframe ? SAMPLE_FLAGS_SYNC : SAMPLE_FLAGS_NON_SYNC,
          cto: frame.ctoUs,
        }],
      });
      await this.videoSb.append(seg);
      this.videoFramesAppended++;
      this.videoSb.maybePrune();
      if (!this.firstFrameAt) this.firstFrameAt = performance.now();
      this.tickPlayback(false);
    };

    try {
      for (;;) {
        const item = await consumer.next();
        if (!item || signal.aborted || this.destroyed || !this.isCurrent()) break;

        if (item.kind === "gap" || item.kind === "end") {
          await flushPending(nominalDurUs);
          awaitingKeyframe = true;
          lastDtsUs = null;
          continue;
        }

        const { frame } = item;
        if (!frame.payload || frame.payload.byteLength === 0) continue;

        if (awaitingKeyframe && !frame.keyframe) {
          continue;
        }

        const ptsUs = Math.round(frame.timestamp.asMicros());

        // Establish shared A/V timeline anchor on first video keyframe
        if (this.baseTimeUs === null) {
          this.baseTimeUs = ptsUs;
          this.#flushPendingAudioAfterAnchor();
        } else if (ptsUs < this.baseTimeUs - 5_000_000) {
          // Publisher clock jumped backwards dramatically (e.g., encoder restart without re-announce)
          pending = null;
          initSent = false;
          lastDtsUs = null;
          this.#resetEpoch();
          this.baseTimeUs = ptsUs;
        }

        const relPtsUs = Math.max(0, ptsUs - this.baseTimeUs);

        // Normalize bitstream to ISOBMFF sample format
        let sampleData = frame.payload;
        if (family === "av1") {
          sampleData = sanitizeAv1Sample(sampleData);
        } else if (family === "hevc" || family === "h264") {
          sampleData = normalizeNaluSample(sampleData, family, hasOutOfBandDesc);
        }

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
          });
          const sb = await this.#ensureVideoSourceBuffer(initResult);
          if (!sb || signal.aborted || this.destroyed) break;
          initSent = true;
        }

        awaitingKeyframe = false;

        // Compute monotonic DTS + signed CTS offset (handles both bf=0 and B-frame streams)
        let dtsUs;
        if (lastDtsUs === null) {
          dtsUs = relPtsUs;
        } else if (relPtsUs > lastDtsUs) {
          dtsUs = relPtsUs;
        } else {
          dtsUs = lastDtsUs + nominalDurUs;
        }
        const ctoUs = relPtsUs - dtsUs;

        if (pending) {
          const delta = dtsUs - pending.dtsUs;
          const durUs = delta > 1000 && delta <= 2_000_000 ? delta : nominalDurUs;
          await flushPending(durUs);
        }

        lastDtsUs = dtsUs;
        pending = {
          data: sampleData,
          dtsUs,
          ctoUs,
          keyframe: frame.keyframe,
        };

        // If frame already carries explicit duration (e.g. CMAF), emit immediately
        if (frame.duration) {
          const d = Math.round(frame.duration.asMicros());
          if (d > 0) {
            await flushPending(d);
          }
        }
      }
      await flushPending(nominalDurUs);
    } catch (err) {
      if (!signal.aborted && !this.destroyed && this.isCurrent()) {
        this.onState({ status: "error", error: err instanceof Error ? err : new Error(String(err)) });
      }
    }
  }

  #startAudioTrack(renditionName, config) {
    this.audioRunnerAbort?.abort();
    const ac = new AbortController();
    this.audioRunnerAbort = ac;
    this.activeAudioName = renditionName;
    this.activeAudioConfig = config;

    const trackName = resolveTrackName(config, renditionName);
    const warmup = config.warmup ? Duration.millis(config.warmup) : Duration.ZERO;
    const delay = {
      min: Duration.millis(RELAY_DELAY_MIN_MS),
      max: Duration.millis(RELAY_DELAY_MAX_MS),
    };
    const sub = this.broadcast.track(trackName).subscribe(
      delaySubscription(delay, { ranges: [{ priority: PRIORITY.audio }] })
    );

    let consumer;
    try {
      const format = createContainerFormat(config, "audio");
      consumer = new ContainerConsumer(sub, { format, delay, warmup });
    } catch (err) {
      sub.close();
      this.onState({ status: "error", error: err instanceof Error ? err : new Error(String(err)) });
      return;
    }

    ac.signal.addEventListener("abort", () => {
      consumer.close();
      sub.close();
    }, { once: true });

    this.#runAudioLoop(consumer, config, ac.signal);
  }

  #audioState = null;

  async #runAudioLoop(consumer, config, signal) {
    const initResult = buildAudioInitSegment({
      trackId: 1,
      codec: config.codec,
      description: config.description,
      sampleRate: config.sampleRate,
      numberOfChannels: config.numberOfChannels,
      bitrate: config.bitrate,
    });

    const aacFrameSamples = initResult.family === "aac" ? aacSamplesPerFrame(initResult.ascBytes) : 0;
    const timescale = initResult.timescale;

    const state = {
      initResult,
      initSent: false,
      nextSamplePos: null,
      batch: [],
      batchBaseSample: 0,
      signal,
      aacFrameSamples,
      timescale,
      chain: Promise.resolve(),
    };
    this.#audioState = state;

    const flushBatch = async () => {
      if (state.batch.length === 0 || !this.audioSb || signal.aborted || this.destroyed) return;
      const samples = state.batch;
      const baseSample = state.batchBaseSample;
      state.batch = [];
      const seg = buildMediaSegment({
        sequenceNumber: this.audioSeq++,
        trackId: 1,
        baseDecodeTime: baseSample,
        samples,
      });
      await this.audioSb.append(seg);
      this.audioFramesAppended += samples.length;
      this.audioSb.maybePrune();
      if (!this.firstFrameAt) this.firstFrameAt = performance.now();
      this.tickPlayback(false);
    };

    const appendDecodedAudioFrame = async (payload, ptsUs) => {
      if (signal.aborted || this.destroyed || this.baseTimeUs === null) return;
      if (!state.initSent) {
        const sb = await this.#ensureAudioSourceBuffer(state.initResult);
        if (!sb || signal.aborted || this.destroyed) return;
        state.initSent = true;
      }

      const relUs = ptsUs - this.baseTimeUs;
      if (relUs < -40_000) return; // Drop pre-keyframe audio
      const clampedRelUs = Math.max(0, relUs);

      const data = state.initResult.family === "aac" ? sanitizeAacSample(payload) : payload;
      const durSamples = state.initResult.family === "opus"
        ? opusPacketSamples(data)
        : state.aacFrameSamples;

      const targetSample = Math.round((clampedRelUs * timescale) / 1_000_000);
      const toleranceSamples = Math.round(timescale * 0.05); // 50ms drift threshold

      if (state.nextSamplePos === null || Math.abs(targetSample - state.nextSamplePos) > toleranceSamples) {
        await flushBatch();
        state.nextSamplePos = targetSample;
      }

      if (state.batch.length === 0) {
        state.batchBaseSample = state.nextSamplePos;
      }
      state.batch.push({
        data,
        duration: durSamples,
        flags: SAMPLE_FLAGS_SYNC,
      });
      state.nextSamplePos += durSamples;

      if (state.batch.length >= AUDIO_BATCH_SIZE) {
        await flushBatch();
      }
    };

    const enqueueAudioOp = (fn) => {
      state.chain = state.chain.then(fn, fn);
      return state.chain;
    };

    state.enqueueFrame = (payload, ptsUs) => enqueueAudioOp(() => appendDecodedAudioFrame(payload, ptsUs));
    state.enqueueFlush = () => enqueueAudioOp(() => flushBatch());
    state.enqueueGap = () => enqueueAudioOp(async () => {
      await flushBatch();
      state.nextSamplePos = null;
    });

    try {
      for (;;) {
        const item = await consumer.next();
        if (!item || signal.aborted || this.destroyed || !this.isCurrent()) break;

        if (item.kind === "gap" || item.kind === "end") {
          await state.enqueueGap();
          continue;
        }

        const { frame } = item;
        if (!frame.payload || frame.payload.byteLength === 0) continue;
        const ptsUs = Math.round(frame.timestamp.asMicros());

        if (this.baseTimeUs === null) {
          if (!this.hasVideoTrack) {
            this.baseTimeUs = ptsUs;
          } else {
            this.pendingAudioBeforeAnchor.push({ payload: frame.payload, ptsUs });
            // Bound pre-anchor queue to ~2 seconds (~100 frames)
            if (this.pendingAudioBeforeAnchor.length > 100) {
              this.pendingAudioBeforeAnchor.shift();
            }
            continue;
          }
        }

        await state.enqueueFrame(frame.payload, ptsUs);
      }
      await state.enqueueFlush();
    } catch (err) {
      if (!signal.aborted && !this.destroyed && this.isCurrent()) {
        this.onState({ status: "error", error: err instanceof Error ? err : new Error(String(err)) });
      }
    }
  }

  #flushPendingAudioAfterAnchor() {
    const state = this.#audioState;
    if (!state || !state.enqueueFrame || this.pendingAudioBeforeAnchor.length === 0) return;
    const queued = this.pendingAudioBeforeAnchor.splice(0);
    for (const item of queued) {
      state.enqueueFrame(item.payload, item.ptsUs);
    }
    state.enqueueFlush();
  }

  getCommonBuffered() {
    const v = this.videoSb?.getBufferedRange();
    const a = this.audioSb?.getBufferedRange();
    if (v && a) {
      const start = Math.max(v.start, a.start);
      const end = Math.min(v.end, a.end);
      if (end > start) return { start, end };
      return v;
    }
    return v || a || null;
  }

  tickPlayback(fromWaiting) {
    if (this.destroyed || !this.isCurrent()) return;
    const common = this.getCommonBuffered();
    if (!common) return;

    const bufferedSpan = common.end - common.start;

    // 1. Initial start: wait until we have a comfortable startup buffer (~0.35s) or 1.2s elapsed
    if (!this.startedPlayback) {
      const ready = bufferedSpan >= 0.35 || (this.firstFrameAt > 0 && performance.now() - this.firstFrameAt > 1200);
      if (!ready) return;

      this.startedPlayback = true;
      const startPos = Math.max(common.start, common.end - this.targetLatencySec);
      try {
        this.video.currentTime = startPos;
      } catch {
        // Ignore
      }
      this.onState({ status: "live", error: null });
      this.#attemptPlay();
      return;
    }

    if (this.video.paused) return;

    const ct = this.video.currentTime;
    const now = performance.now();

    // 2. Recover from gaps in buffered ranges
    const ranges = this.video.buffered;
    if (ranges && ranges.length > 0) {
      if (ct < ranges.start(0) - 0.05) {
        try {
          this.video.currentTime = ranges.start(0) + 0.02;
        } catch {
          // Ignore
        }
        return;
      }
      if (fromWaiting || this.video.readyState < 3) {
        if (!this.waitingSince) this.waitingSince = now;
        if (now - this.waitingSince > 350) {
          for (let i = 0; i < ranges.length; i++) {
            if (ranges.start(i) > ct + 0.04) {
              try {
                this.video.currentTime = ranges.start(i) + 0.02;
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

    // 3. Gentle live-edge pacing (native 1.0x inside healthy band, 1.04x gentle catch-up, seek if >4s behind)
    const latency = common.end - ct;
    if (latency > this.targetLatencySec + 3.0) {
      try {
        this.video.currentTime = Math.max(common.start, common.end - this.targetLatencySec);
        this.video.playbackRate = 1.0;
      } catch {
        // Ignore
      }
    } else if (latency > this.targetLatencySec + 0.85) {
      if (this.video.playbackRate !== 1.04) {
        this.video.playbackRate = 1.04;
      }
    } else if (latency <= this.targetLatencySec + 0.25 && this.video.playbackRate !== 1.0) {
      this.video.playbackRate = 1.0;
    }
  }

  async #attemptPlay() {
    try {
      await this.video.play();
      if (!this.video.muted && this.player.state.autoplayMuted) {
        this.onState({ autoplayMuted: false });
      }
    } catch (err) {
      if (this.destroyed || !this.isCurrent()) return;
      if (err?.name === "NotAllowedError" && !this.video.muted) {
        this.video.muted = true;
        this.onState({ autoplayMuted: true });
        try {
          await this.video.play();
        } catch {
          // Wait for user interaction
        }
      }
    }
  }
}
