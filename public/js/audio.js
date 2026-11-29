/**
 * Web Audio API sound effects for realistic Japanese vending machine feedback.
 * Muted gracefully if user toggles sound off or browser hasn't unlocked audio yet.
 */
class VendingAudio {
  constructor() {
    this.ctx = null;
    this.enabled = true;
  }

  _ensure() {
    if (!this.enabled) return null;
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      this.ctx = new AC();
    }
    if (this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  setEnabled(flag) {
    this.enabled = Boolean(flag);
  }

  playPlaceDrink() {
    const ctx = this._ensure();
    if (!ctx) return;
    const now = ctx.currentTime;

    // Soft shelf thud
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(175, now);
    osc.frequency.exponentialRampToValueAtTime(62, now + 0.085);
    gain.gain.setValueAtTime(0.18, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.095);
    osc.connect(gain).connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.1);

    // Subtle crisp confirmation ping
    const ping = ctx.createOscillator();
    const pg = ctx.createGain();
    ping.type = "sine";
    ping.frequency.setValueAtTime(880, now + 0.03);
    ping.frequency.exponentialRampToValueAtTime(1174, now + 0.11);
    pg.gain.setValueAtTime(0.06, now + 0.03);
    pg.gain.exponentialRampToValueAtTime(0.001, now + 0.14);
    ping.connect(pg).connect(ctx.destination);
    ping.start(now + 0.03);
    ping.stop(now + 0.15);
  }

  playButtonPress() {
    const ctx = this._ensure();
    if (!ctx) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "square";
    osc.frequency.setValueAtTime(520, now);
    osc.frequency.exponentialRampToValueAtTime(180, now + 0.035);
    gain.gain.setValueAtTime(0.08, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.04);
    osc.connect(gain).connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.045);
  }

  playCoinInsert() {
    const ctx = this._ensure();
    if (!ctx) return;
    const now = ctx.currentTime;
    const freqs = [2450, 3280, 4120];
    freqs.forEach((f, idx) => {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(f, now + idx * 0.025);
      g.gain.setValueAtTime(0.075 / (idx + 1), now + idx * 0.025);
      g.gain.exponentialRampToValueAtTime(0.0008, now + idx * 0.025 + 0.22);
      osc.connect(g).connect(ctx.destination);
      osc.start(now + idx * 0.025);
      osc.stop(now + idx * 0.025 + 0.24);
    });
  }

  playBillInsert() {
    const ctx = this._ensure();
    if (!ctx) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = "sawtooth";
    osc.frequency.setValueAtTime(140, now);
    osc.frequency.linearRampToValueAtTime(195, now + 0.28);
    const filter = ctx.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.setValueAtTime(480, now);
    g.gain.setValueAtTime(0.05, now);
    g.gain.linearRampToValueAtTime(0.06, now + 0.2);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.34);
    osc.connect(filter).connect(g).connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.35);
  }

  playIcTouch() {
    const ctx = this._ensure();
    if (!ctx) return;
    const now = ctx.currentTime;
    // Authentic Japanese IC card double-chirp "ピピッ"
    [0, 0.085].forEach((offset) => {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(2093, now + offset);
      g.gain.setValueAtTime(0.09, now + offset);
      g.gain.exponentialRampToValueAtTime(0.001, now + offset + 0.07);
      osc.connect(g).connect(ctx.destination);
      osc.start(now + offset);
      osc.stop(now + offset + 0.075);
    });
  }

  playVendDrop() {
    const ctx = this._ensure();
    if (!ctx) return;
    const now = ctx.currentTime;

    // 1. Mechanical solenoid release click
    const click = ctx.createOscillator();
    const cg = ctx.createGain();
    click.type = "square";
    click.frequency.setValueAtTime(320, now);
    click.frequency.exponentialRampToValueAtTime(95, now + 0.05);
    cg.gain.setValueAtTime(0.09, now);
    cg.gain.exponentialRampToValueAtTime(0.001, now + 0.06);
    click.connect(cg).connect(ctx.destination);
    click.start(now);
    click.stop(now + 0.065);

    // 2. Heavy bottle impact ("ガコン！") at +0.26s
    const impacts = [
      { t: 0.24, f0: 130, f1: 42, vol: 0.26, dur: 0.14 },
      { t: 0.39, f0: 110, f1: 48, vol: 0.15, dur: 0.11 },
    ];
    impacts.forEach((imp) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = "triangle";
      o.frequency.setValueAtTime(imp.f0, now + imp.t);
      o.frequency.exponentialRampToValueAtTime(imp.f1, now + imp.t + imp.dur);
      g.gain.setValueAtTime(imp.vol, now + imp.t);
      g.gain.exponentialRampToValueAtTime(0.001, now + imp.t + imp.dur);
      o.connect(g).connect(ctx.destination);
      o.start(now + imp.t);
      o.stop(now + imp.t + imp.dur + 0.02);

      // Filtered noise burst for chute rattle
      const bufLen = Math.floor(ctx.sampleRate * 0.09);
      const buf = ctx.createBuffer(1, bufLen, ctx.sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < bufLen; i++) {
        data[i] = (Math.random() * 2 - 1) * Math.exp(-i / (bufLen * 0.35));
      }
      const noise = ctx.createBufferSource();
      noise.buffer = buf;
      const bp = ctx.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.setValueAtTime(420, now + imp.t);
      const ng = ctx.createGain();
      ng.gain.setValueAtTime(imp.vol * 0.75, now + imp.t);
      noise.connect(bp).connect(ng).connect(ctx.destination);
      noise.start(now + imp.t);
    });
  }

  playCompleteFanfare() {
    const ctx = this._ensure();
    if (!ctx) return;
    const now = ctx.currentTime;
    const notes = [523.25, 659.25, 783.99, 1046.5];
    notes.forEach((freq, i) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = "triangle";
      o.frequency.setValueAtTime(freq, now + i * 0.085);
      g.gain.setValueAtTime(0.09, now + i * 0.085);
      g.gain.exponentialRampToValueAtTime(0.001, now + i * 0.085 + 0.42);
      o.connect(g).connect(ctx.destination);
      o.start(now + i * 0.085);
      o.stop(now + i * 0.085 + 0.45);
    });
  }
}

export const vendingAudio = new VendingAudio();
