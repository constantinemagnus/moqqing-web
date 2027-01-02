// Night mode and volume boost for the native <video> output.
//
// Nothing is created until the viewer turns it on: until then the element plays straight to the speakers. Once a
// media element is tapped by Web Audio it can't be untapped, so turning it off again rewires the tap directly to the
// output. The tap belongs to the element, not to its source, so MediaSource rebuilds and codec switches keep working.

const INPUT_GAIN = { on: 1.0, boost: 2.0 };
const START_TIMEOUT_MS = 1500;

export class AudioBoost {
  #video;
  #ctx = null;
  #source = null;
  #gain = null;

  mode = "off"; // off | on | boost

  constructor(video) {
    this.#video = video;
  }

  // Call from a user gesture. Resolves to whether the mode is now active.
  async setMode(mode) {
    if (mode !== "off" && !(await this.#ensureGraph())) return false;
    this.mode = mode;
    if (!this.#source) return true;

    this.#source.disconnect();
    if (mode === "off") {
      this.#source.connect(this.#ctx.destination);
    } else {
      this.#gain.gain.value = INPUT_GAIN[mode];
      this.#source.connect(this.#gain);
    }
    return true;
  }

  async #ensureGraph() {
    if (this.#source) {
      this.#resume();
      return true;
    }
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return false;
    const ctx = new Ctor({ latencyHint: "interactive" });
    // Tapping the element hands its audio to the context for good, so only do it once the context really runs.
    await Promise.race([
      ctx.resume().catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, START_TIMEOUT_MS)),
    ]);
    if (this.#source || ctx.state !== "running") {
      ctx.close().catch(() => {});
      return Boolean(this.#source);
    }

    // Evens out loud and quiet parts. The boost goes in front of the compressor, so quiet passages get the full 200%
    // while peaks are held below full scale; behind it, loud scenes would clip.
    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -24;
    compressor.knee.value = 30;
    compressor.ratio.value = 12;
    compressor.attack.value = 0.003;
    compressor.release.value = 0.25;
    const gain = ctx.createGain();
    gain.connect(compressor).connect(ctx.destination);

    this.#ctx = ctx;
    this.#gain = gain;
    this.#source = ctx.createMediaElementSource(this.#video);

    // The browser may suspend the context later (phone call, output device change), which would silence the player.
    const resume = () => this.#resume();
    this.#video.addEventListener("play", resume);
    for (const type of ["pointerdown", "keydown"]) document.addEventListener(type, resume, { capture: true, passive: true });
    document.addEventListener("visibilitychange", resume);
    return true;
  }

  #resume() {
    if (this.#ctx && this.#ctx.state !== "running") this.#ctx.resume().catch(() => {});
  }
}
