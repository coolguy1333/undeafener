/*
 * Copyright (c) 2026 Lawson Fingland (https://github.com/coolguy1333)
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * VoiceLeveler core: measures every remote voice in the call and moves that person's
 * Discord user volume so everyone ends up about equally loud.
 *
 * Nothing in here knows about Vencord or Discord's modules: it gets a Host with the call's
 * audio outputs and a way to read and set user volumes, so it can be tested on its own.
 *
 * How it measures: Discord web/Vesktop gives each remote user an Output with a
 * MediaStreamAudioSourceNode of their (decoded, pre-volume) audio. We hang a high-pass
 * filter and an AnalyserNode off it and look at it every TICK_MS. Only frames where the
 * person is speaking count. Because we measure before the user volume is applied, changing
 * the volume never feeds back into the measurement.
 */

export interface LevelerSettings {
    /** speech loudness everyone is brought to, dBFS RMS (plain RMS, a full-scale sine is -3) */
    target: number;
    /** most a voice may be raised above 100 %, dB */
    maxBoost: number;
    /** most a voice may be lowered below 100 %, dB */
    maxCut: number;
    /** seconds of speech it takes to follow a change */
    speed: number;
    /** a slider you move yourself becomes an offset for that person */
    respectManual: boolean;
    /** put a limiter after each person's volume so big boosts cannot clip */
    limiter: boolean;
}

/** The parts of Discord's per-user Output object (web media engine) that we use. */
export interface OutputLike {
    id: string;
    audioContext: AudioContext;
    streamSourceNode: AudioNode | null;
    mute?: boolean;
    /** VolumeBooster's playback gain (source -> gainNode -> destination); absent without it */
    gainNode?: GainNode;
}

export interface Host {
    settings(): LevelerSettings;
    /** remote users in the voice call (default context), with their audio outputs */
    outputs(): Iterable<[string, OutputLike]>;
    selfId(): string | null | undefined;
    /** the user volume, percent (100 = unchanged) */
    getVolume(userId: string): number;
    setVolume(userId: string, volume: number): void;
    /** the highest user volume that is really played, percent */
    maxVolume(): number;
    /** Discord's own speaking indicator, if available */
    isSpeaking?(userId: string): boolean | undefined;
    trims(): Record<string, number>;
    saveTrim(userId: string, db: number): void;
    /** remember a user's volume from before we first touched it */
    saveOriginal(userId: string, volume: number): void;
    now?(): number;
}

export const TICK_MS = 50;
const GATE_DB = -55;            // frames quieter than this are never speech
const BELOW_EST_DB = 20;        // frames this far under the estimate are pauses/breaths
const CLAMP_DB = 12;            // one frame moves the estimate by at most this much
const WARM_FRAMES = 16;         // 0.8 s of speech before the first decision
const SHORT_TAU_S = 0.4;        // short-term level for the shout guard
const GUARD_DB = 8;             // short-term this much over the estimate = cut now
const DEADBAND_DB = 1.5;        // smaller corrections are not worth a write (stops flutter)
const MIN_WRITE_MS = 1000;      // at most this often per user (Discord syncs volumes)
const TRIM_LIMIT_DB = 15;

export interface VoiceInfo {
    userId: string;
    speaking: boolean;
    /** measured speech loudness, dBFS (null while warming up) */
    level: number | null;
    /** last frame, dBFS */
    frame: number;
    /** gain we want, dB relative to 100 % */
    gain: number | null;
    /** the wanted volume was above what can be played */
    capped: boolean;
    trim: number;
    volume: number;
    /** what really plays, percent (VolumeBooster's gain), null if unknown */
    playing: number | null;
    /** measured speech loudness after the volume, dBFS */
    out: number | null;
    /** how much the limiter is pulling down right now, dB (0 = not at all) */
    limiting: number;
}

const db2pow = (db: number) => Math.pow(10, db / 10);
const pow2db = (p: number) => 10 * Math.log10(Math.max(p, 1e-12));
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

class Voice {
    readonly userId: string;
    output: OutputLike;
    source: AudioNode;
    private hp: BiquadFilterNode;
    private analyser: AnalyserNode;
    private sink: GainNode;
    private buf: Float32Array<ArrayBuffer>;

    warm: number[] = [];
    power: number | null = null;   // long-term speech power
    short: number | null = null;   // short-term speech power
    frame = -120;
    speaking = false;
    lastWritten: number | null = null;
    lastWriteAt = -Infinity;
    gain: number | null = null;
    capped = false;
    outPower: number | null = null;  // speech power after the volume
    private post: AnalyserNode | null = null;
    private postGain: GainNode | null = null;
    private limiter: DynamicsCompressorNode | null = null;

    constructor(userId: string, output: OutputLike) {
        this.userId = userId;
        this.output = output;
        this.source = output.streamSourceNode!;
        const ctx = output.audioContext;
        this.hp = ctx.createBiquadFilter();
        this.hp.type = "highpass";
        this.hp.frequency.value = 100;
        this.analyser = ctx.createAnalyser();
        this.analyser.fftSize = 2048;
        // Chromium only runs nodes that lead somewhere: send it on, silenced
        this.sink = ctx.createGain();
        this.sink.gain.value = 0;
        this.source.connect(this.hp);
        this.hp.connect(this.analyser);
        this.analyser.connect(this.sink);
        this.sink.connect(ctx.destination);
        this.buf = new Float32Array(this.analyser.fftSize);
    }

    measure(): number {
        this.analyser.getFloatTimeDomainData(this.buf);
        let sum = 0;
        for (let i = 0; i < this.buf.length; i++) sum += this.buf[i] * this.buf[i];
        return pow2db(sum / this.buf.length);
    }

    get level(): number | null {
        return this.power == null ? null : pow2db(this.power);
    }

    get gainNode(): GainNode | null {
        return this.output.gainNode ?? null;
    }

    get limiting(): number {
        return this.limiter?.reduction ?? 0;
    }

    // what comes out after the user volume (VolumeBooster's gain node), to show it really got louder
    measureOut(): number | null {
        const g = this.gainNode;
        if (g == null) return null;
        if (this.postGain !== g) {
            try { this.post?.disconnect(); this.postGain?.disconnect(this.post!); } catch { }
            this.post = this.output.audioContext.createAnalyser();
            this.post.fftSize = 2048;
            g.connect(this.post);
            this.post.connect(this.sink);
            this.postGain = g;
        }
        this.post!.getFloatTimeDomainData(this.buf);
        let sum = 0;
        for (let i = 0; i < this.buf.length; i++) sum += this.buf[i] * this.buf[i];
        return pow2db(sum / this.buf.length);
    }

    // gainNode -> limiter -> destination instead of gainNode -> destination
    setLimiter(on: boolean) {
        const g = this.gainNode;
        const ctx = this.output.audioContext;
        if (on && g != null && this.limiter == null) {
            const c = ctx.createDynamicsCompressor();
            c.threshold.value = -3;
            c.knee.value = 3;
            c.ratio.value = 20;
            c.attack.value = 0.002;
            c.release.value = 0.2;
            try { g.disconnect(ctx.destination); } catch { }
            g.connect(c);
            c.connect(ctx.destination);
            this.limiter = c;
            this.limited = g;
        } else if ((!on || g !== this.limited) && this.limiter != null) {
            try { this.limited!.disconnect(this.limiter); } catch { }
            try { this.limiter.disconnect(); } catch { }
            if (this.limited === g && g != null) g.connect(ctx.destination);
            this.limiter = null;
            this.limited = null;
        }
    }
    private limited: GainNode | null = null;

    dispose() {
        this.setLimiter(false);
        try { this.source.disconnect(this.hp); } catch { }
        try { this.postGain?.disconnect(this.post!); } catch { }
        try { this.hp.disconnect(); this.analyser.disconnect(); this.post?.disconnect(); this.sink.disconnect(); } catch { }
    }
}

export class Leveler {
    private host: Host;
    private voices = new Map<string, Voice>();
    private timer: ReturnType<typeof setInterval> | null = null;

    constructor(host: Host) {
        this.host = host;
    }

    start() {
        if (this.timer != null) return;
        this.timer = setInterval(() => {
            try { this.tick(); } catch (e) { console.error("[VoiceLeveler]", e); }
        }, TICK_MS);
    }

    stop() {
        if (this.timer != null) clearInterval(this.timer);
        this.timer = null;
        for (const v of this.voices.values()) v.dispose();
        this.voices.clear();
    }

    get running() {
        return this.timer != null;
    }

    /** forget what was learned (after settings change), keep running */
    reset() {
        for (const v of this.voices.values()) {
            v.warm = [];
            v.power = v.short = null;
            v.gain = null;
        }
    }

    info(): VoiceInfo[] {
        const trims = this.host.trims();
        return [...this.voices.values()].map(v => ({
            userId: v.userId,
            speaking: v.speaking,
            level: v.level,
            frame: v.frame,
            gain: v.gain,
            capped: v.capped,
            trim: trims[v.userId] ?? 0,
            volume: this.host.getVolume(v.userId),
            playing: v.gainNode != null ? Math.round(v.gainNode.gain.value * 100) : null,
            out: v.outPower == null ? null : pow2db(v.outPower),
            limiting: v.limiting,
        }));
    }

    tick() {
        const host = this.host;
        const now = host.now?.() ?? performance.now();
        const self = host.selfId();
        const seen = new Set<string>();

        for (const [userId, out] of host.outputs()) {
            if (userId === self || out.streamSourceNode == null) continue;
            seen.add(userId);
            let v = this.voices.get(userId);
            if (v != null && (v.output !== out || v.source !== out.streamSourceNode)) {
                v.dispose();
                v = undefined;
            }
            if (v == null) {
                v = new Voice(userId, out);
                this.voices.set(userId, v);
            }
            this.step(v, now);
        }

        for (const [userId, v] of this.voices) {
            if (!seen.has(userId)) {
                v.dispose();
                this.voices.delete(userId);
            }
        }
    }

    private step(v: Voice, now: number) {
        const host = this.host;
        const s = host.settings();
        v.setLimiter(s.limiter);
        const frame = v.frame = v.measure();
        const outFrame = v.measureOut();

        // the user moved the slider: keep that as an offset for this person
        const current = host.getVolume(v.userId);
        if (v.lastWritten != null && Math.abs(current - v.lastWritten) > 1) {
            if (s.respectManual && v.lastWritten > 0 && current > 0) {
                const trims = host.trims();
                const trim = clamp((trims[v.userId] ?? 0) + 20 * Math.log10(current / v.lastWritten), -TRIM_LIMIT_DB, TRIM_LIMIT_DB);
                host.saveTrim(v.userId, Math.round(trim * 10) / 10);
            }
            v.lastWritten = current;
            v.lastWriteAt = now;
        }

        const discordSays = host.isSpeaking?.(v.userId);
        const est = v.level;
        v.speaking = !v.output.mute
            && discordSays !== false
            && frame > GATE_DB
            && (est == null || frame > est - BELOW_EST_DB);
        if (!v.speaking) return;

        if (outFrame != null && outFrame > GATE_DB) {
            const po = db2pow(outFrame);
            v.outPower = v.outPower == null ? po : v.outPower + (po - v.outPower) * Math.min(1, TICK_MS / 1000 / Math.max(0.5, s.speed));
        }

        const p = db2pow(frame);
        if (v.power == null) {
            v.warm.push(frame);
            if (v.warm.length < WARM_FRAMES) return;
            // start from the median so one cough does not set the level
            const sorted = [...v.warm].sort((a, b) => a - b);
            const med = sorted[sorted.length >> 1];
            const kept = v.warm.filter(f => Math.abs(f - med) <= CLAMP_DB);
            v.power = kept.reduce((a, f) => a + db2pow(f), 0) / kept.length;
            v.short = v.power;
            v.warm = [];
        } else {
            const lvl = pow2db(v.power);
            const pc = db2pow(clamp(frame, lvl - CLAMP_DB, lvl + CLAMP_DB));
            const speed = Math.max(0.5, s.speed);
            // getting louder is followed twice as fast as getting quieter
            const tau = pc > v.power ? speed / 2 : speed;
            v.power += (pc - v.power) * Math.min(1, TICK_MS / 1000 / tau);
            v.short = v.short! + (p - v.short!) * Math.min(1, TICK_MS / 1000 / SHORT_TAU_S);
            // a shout: catch up at once instead of over a few seconds
            const shortDb = pow2db(v.short);
            if (shortDb > pow2db(v.power) + GUARD_DB) v.power = db2pow(shortDb - GUARD_DB / 2);
        }

        // a manual offset is added after the limits, so it is always honoured
        const trim = s.respectManual ? (host.trims()[v.userId] ?? 0) : 0;
        const gain = clamp(s.target - pow2db(v.power), -s.maxCut, s.maxBoost) + trim;
        v.gain = gain;

        const max = host.maxVolume();
        const wanted = 100 * Math.pow(10, gain / 20);
        v.capped = wanted > max;
        const want = Math.round(clamp(wanted, 1, max));
        const have = current > 0 ? current : 1;
        const diff = 20 * Math.log10(want / have);
        if (Math.abs(diff) < DEADBAND_DB || want === current) return;
        // cuts of 3 dB or more go through at once, everything else is paced
        if (now - v.lastWriteAt < MIN_WRITE_MS && diff > -3) return;

        if (v.lastWritten == null) host.saveOriginal(v.userId, current);
        host.setVolume(v.userId, want);
        // Discord may snap values near 100 %: remember what it really stored
        v.lastWritten = host.getVolume(v.userId) || want;
        v.lastWriteAt = now;
    }
}
