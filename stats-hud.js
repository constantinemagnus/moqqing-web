// Stats card (the `I` key). The page calls tick() twice a second. While the card is closed that only stores a few
// numbers, so the 30s sparklines are filled as soon as it opens; frame callbacks, RTT polling and DOM updates only
// run while it is open.

const HISTORY_MS = 30_000;
const RATE_WINDOW_MS = 2000;
const RTT_POLL_MS = 1000;
const SKEW_WARN_SEC = 0.08;
const SKEW_BAD_SEC = 0.25;
const SPARK_W = 72;
const SPARK_H = 16;
const SVG_NS = "http://www.w3.org/2000/svg";

const sec = (v) => (v === null ? "—" : `${v.toFixed(2)}s`);

// Change per second of `key` across the samples of the last RATE_WINDOW_MS, or null without enough of them.
function rateOf(samples, key) {
  const last = samples.at(-1);
  if (!last) return null;
  const first = samples.find((s) => s.at >= last.at - RATE_WINDOW_MS - 100);
  const dt = last.at - first.at;
  return dt >= 900 ? ((last[key] - first[key]) * 1000) / dt : null;
}

export class StatsHud {
  #root;
  #player;
  #video;
  #formatBitrate;
  #extras;
  #rows = new Map();
  #copyBtn;
  #copyTimer = null;

  #history = []; // { at, bytes, bitrate, lag, skew }
  #drops = []; // { at, dropped }, only while the tab is visible
  #visibleSince = 0;
  #frames = []; // { at, presented }, on the compositor's clock
  #lastFrameAt = 0;
  #frameDoc = null;
  #frameHandle = null;
  #rttMs = null;
  #rttAskedAt = -Infinity;
  #latest = null;

  // extras() adds page-level fields (room, audio mode, ...) to the copied snapshot.
  constructor({ root, player, video, formatBitrate, extras }) {
    this.#root = root;
    this.#player = player;
    this.#video = video;
    this.#formatBitrate = formatBitrate;
    this.#extras = extras;

    const head = document.createElement("div");
    head.className = "stats-head";
    const title = document.createElement("span");
    title.textContent = "Stats";
    this.#copyBtn = document.createElement("button");
    this.#copyBtn.type = "button";
    this.#copyBtn.className = "stats-copy";
    this.#copyBtn.textContent = "Copy";
    this.#copyBtn.addEventListener("click", () => this.#copy());
    head.append(title, this.#copyBtn);

    const grid = document.createElement("dl");
    grid.className = "stats-grid";
    for (const label of ["Transport", "Video", "Color", "Bitrate", "Audio", "Health", "Buffer", "Live lag", "Dropped"]) {
      const dt = document.createElement("dt");
      dt.textContent = label;
      const dd = document.createElement("dd");
      const row = { dd, text: document.createElement("span"), line: null };
      if (label === "Bitrate" || label === "Live lag") {
        const svg = document.createElementNS(SVG_NS, "svg");
        svg.setAttribute("viewBox", `0 0 ${SPARK_W} ${SPARK_H}`);
        svg.setAttribute("class", "stats-spark");
        svg.setAttribute("aria-hidden", "true");
        row.line = svg.appendChild(document.createElementNS(SVG_NS, "path"));
        dd.append(svg);
      }
      dd.append(row.text);
      grid.append(dt, dd);
      this.#rows.set(label, row);
    }
    root.replaceChildren(head, grid);

    // Browsers skip frames of hidden tabs on purpose. Start counting afresh once the tab has settled again.
    document.addEventListener("visibilitychange", () => {
      this.#drops = [];
      this.#frames = [];
      this.#visibleSince = performance.now();
    });
  }

  get visible() {
    return !this.#root.hidden;
  }

  setVisible(visible) {
    this.#root.hidden = !visible;
    this.#frames = [];
    if (visible) {
      this.#lastFrameAt = performance.now();
      this.#watchFrames();
      this.tick();
    } else {
      this.#unwatchFrames();
    }
  }

  // Returns the player stats it sampled, so the page doesn't have to collect them twice.
  tick() {
    const s = this.#player.getStats();
    const now = performance.now();
    this.#sample(s, now);
    if (this.visible && !document.hidden) {
      this.#pollRtt(now);
      // A frame callback can get lost when the element reloads or moves to the picture-in-picture window.
      if (!s.paused && now - this.#lastFrameAt > 2000) this.#watchFrames();
      this.#latest = this.#derive(s, now);
      this.#render(this.#latest);
    }
    return s;
  }

  #sample(s, now) {
    const last = this.#history.at(-1);
    if (s.status !== "live" || (last && s.videoBytes < last.bytes)) {
      this.#history = [];
    }
    if (s.status === "live") {
      const skew = s.videoBufSec !== null && s.audioBufSec !== null ? s.videoBufSec - s.audioBufSec : null;
      const point = { at: now, bytes: s.videoBytes, bitrate: null, lag: s.latencySec, skew };
      this.#history.push(point);
      const bytesPerSec = rateOf(this.#history, "bytes");
      point.bitrate = bytesPerSec === null ? null : bytesPerSec * 8;
      while (now - this.#history[0].at > HISTORY_MS) this.#history.shift();
    }

    if (document.hidden || now - this.#visibleSince < 1000) return;
    if (this.#drops.length > 0 && s.droppedFrames < this.#drops.at(-1).dropped) this.#drops = [];
    this.#drops.push({ at: now, dropped: s.droppedFrames });
    if (this.#drops.length > 8) this.#drops.shift();
  }

  #watchFrames() {
    this.#unwatchFrames();
    if (typeof this.#video.requestVideoFrameCallback !== "function") return;
    const onFrame = (_now, meta) => {
      const doc = this.#video.ownerDocument;
      const last = this.#frames.at(-1);
      // Each document has its own clock, and a reloaded element counts from zero.
      if (doc !== this.#frameDoc || (last && meta.presentedFrames < last.presented)) this.#frames = [];
      this.#frameDoc = doc;
      this.#lastFrameAt = performance.now();
      if (this.#frames.length === 0 || meta.presentationTime - this.#frames.at(-1).at >= 200) {
        this.#frames.push({ at: meta.presentationTime, presented: meta.presentedFrames });
        if (this.#frames.length > 12) this.#frames.shift();
      }
      this.#frameHandle = this.#video.requestVideoFrameCallback(onFrame);
    };
    this.#frameHandle = this.#video.requestVideoFrameCallback(onFrame);
  }

  #unwatchFrames() {
    if (this.#frameHandle !== null) this.#video.cancelVideoFrameCallback(this.#frameHandle);
    this.#frameHandle = null;
  }

  #pollRtt(now) {
    if (now - this.#rttAskedAt < RTT_POLL_MS) return;
    this.#rttAskedAt = now;
    this.#player.getRttMs().then((ms) => {
      this.#rttMs = ms;
    });
  }

  #derive(s, now) {
    const stillPlaying = !s.paused && now - this.#lastFrameAt < 1000;
    if (!stillPlaying) this.#frames = [];
    // Averaged: audio arrives in small batches, so a single reading jumps by several frames.
    const skews = this.#history.slice(-5).map((p) => p.skew).filter((v) => v !== null);
    const dropRate = rateOf(this.#drops, "dropped");
    return {
      ...s,
      rttMs: this.#rttMs,
      fps: rateOf(this.#frames, "presented"),
      bitrate: this.#history.at(-1)?.bitrate ?? null,
      skewSec: skews.length > 0 ? skews.reduce((a, b) => a + b, 0) / skews.length : null,
      dropsPerSec: dropRate === null ? 0 : Math.ceil(dropRate),
    };
  }

  #render(d) {
    const r = d.rendition;
    const rtt = d.rttMs === null ? "" : ` · ${d.rttMs < 10 ? d.rttMs.toFixed(1) : Math.round(d.rttMs)}ms RTT`;
    this.#set("Transport", `${d.transport}${rtt}`);
    this.#set(
      "Video",
      r ? `${d.videoWidth}×${d.videoHeight}${d.fps === null ? "" : ` @ ${d.fps.toFixed(1)} fps`} · ${r.codec}` : "—"
    );
    this.#set("Color", d.colorDetail);
    this.#set("Bitrate", this.#formatBitrate(d.bitrate) || this.#formatBitrate(r?.bitrate) || "—");
    this.#set("Audio", d.audioConfig ? `${d.audioConfig.codec} · ${d.audioConfig.sampleRate / 1000}kHz` : "—");
    this.#set(
      "Health",
      `GOP ${d.gopSec === null ? "—" : `${d.gopSec.toFixed(1)}s`} · ${d.stalls} ${d.stalls === 1 ? "stall" : "stalls"}`
    );

    const skew = Math.abs(d.skewSec ?? 0);
    const level = skew > SKEW_BAD_SEC ? "bad" : skew > SKEW_WARN_SEC ? "warn" : "";
    this.#set(
      "Buffer",
      `V ${sec(d.videoBufSec)} / A ${sec(d.audioBufSec)}${level ? ` · ${Math.round(skew * 1000)}ms apart` : ""}`,
      level
    );
    this.#set(
      "Live lag",
      d.latencySec === null ? "—" : `${d.latencySec.toFixed(2)}s of ${d.targetLatencySec}s (${d.playbackRate.toFixed(2)}x)`
    );
    this.#set("Dropped", `${d.droppedFrames} / ${d.totalFrames} (+${d.dropsPerSec}/s)`);

    this.#drawLine("Bitrate", "bitrate", 1);
    this.#drawLine("Live lag", "lag", d.targetLatencySec * 2);
  }

  #set(label, text, level = "") {
    const row = this.#rows.get(label);
    if (row.text.textContent !== text) row.text.textContent = text;
    if (row.dd.dataset.level !== level) row.dd.dataset.level = level;
  }

  // Zero-based, newest sample at the right edge, broken where there was nothing to measure.
  #drawLine(label, key, minTop) {
    const end = this.#history.at(-1)?.at ?? 0;
    const top = this.#history.reduce((max, p) => Math.max(max, p[key] ?? 0), minTop);
    let d = "";
    let pen = "M";
    for (const p of this.#history) {
      if (p[key] === null) {
        pen = "M";
        continue;
      }
      const x = SPARK_W - 1 - ((end - p.at) / HISTORY_MS) * (SPARK_W - 2);
      const y = SPARK_H - 1 - (p[key] / top) * (SPARK_H - 2);
      d += `${pen}${x.toFixed(1)} ${y.toFixed(1)}`;
      pen = "L";
    }
    this.#rows.get(label).line.setAttribute("d", d);
  }

  // Plain JSON, so it reads fine in a chat and can be parsed.
  snapshot() {
    const d = this.#latest;
    if (!d) return null;
    const round = (v, digits = 2) => (v === null || v === undefined ? null : Number(v.toFixed(digits)));
    return {
      time: new Date().toISOString(),
      ...this.#extras(),
      status: d.status,
      reconnecting: d.reconnecting,
      transport: d.transport,
      rttMs: round(d.rttMs, 1),
      video: d.rendition && {
        codec: d.rendition.codec,
        size: `${d.videoWidth}x${d.videoHeight}`,
        fps: round(d.fps, 1),
        color: d.colorDetail,
        bitrateKbps: d.bitrate === null ? null : Math.round(d.bitrate / 1000),
        declaredKbps: d.rendition.bitrate ? Math.round(d.rendition.bitrate / 1000) : null,
        gopSec: round(d.gopSec),
      },
      audio: d.audioConfig && { codec: d.audioConfig.codec, sampleRate: d.audioConfig.sampleRate },
      bufferSec: { video: round(d.videoBufSec), audio: round(d.audioBufSec), skew: round(d.skewSec, 3) },
      liveLagSec: round(d.latencySec),
      targetLagSec: d.targetLatencySec,
      playbackRate: d.playbackRate,
      paused: d.paused,
      dropped: d.droppedFrames,
      frames: d.totalFrames,
      dropsPerSec: d.dropsPerSec,
      stalls: d.stalls,
      recentStalls: d.recentStalls,
      hdrDisplay: window.matchMedia("(dynamic-range: high)").matches,
      browser: navigator.userAgent,
    };
  }

  async #copy() {
    const text = JSON.stringify(this.snapshot(), null, 2);
    let copied = false;
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch {
      // No clipboard API or permission: the old way still works from a click
      const area = document.createElement("textarea");
      area.value = text;
      area.style.cssText = "position:fixed;opacity:0";
      this.#root.append(area);
      area.select();
      copied = document.execCommand("copy");
      area.remove();
      this.#copyBtn.focus({ preventScroll: true });
    }
    this.#copyBtn.textContent = copied ? "Copied" : "Failed";
    window.clearTimeout(this.#copyTimer);
    this.#copyTimer = window.setTimeout(() => (this.#copyBtn.textContent = "Copy"), 1200);
  }
}
