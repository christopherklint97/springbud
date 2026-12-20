// MediaRecorder with voice-activity auto-stop. Safari (iOS) records audio/mp4 (AAC); Chrome and
// Firefox record WebM or Ogg with Opus.

export type Recording = {
	blob: Blob;
	mime: string;
	durationMs: number;
	heardSpeech: boolean;
};

export type RecorderOptions = {
	/** Stop after this much silence once speech was heard. */
	silenceMs?: number;
	/** Give up when nothing is said for this long. */
	noSpeechMs?: number;
	maxMs?: number;
	onLevel?: (level: number) => void;
};

const MIME_CANDIDATES = [
	"audio/mp4",
	"audio/webm;codecs=opus",
	"audio/webm",
	"audio/ogg;codecs=opus",
];

export function recorderSupported(): boolean {
	return (
		typeof MediaRecorder !== "undefined" &&
		Boolean(navigator.mediaDevices?.getUserMedia)
	);
}

export class VoiceRecorder {
	private rec: MediaRecorder | null = null;
	private stream: MediaStream | null = null;
	private ctx: AudioContext | null = null;
	private timer = 0;
	private chunks: Blob[] = [];
	private started = 0;
	private heard = false;
	private done: ((r: Recording) => void) | null = null;

	get recording(): boolean {
		return this.rec?.state === "recording";
	}

	/** Starts recording; resolves when it stops (by tap, silence or the time limit). */
	async start(opts: RecorderOptions = {}): Promise<Recording> {
		const silenceMs = opts.silenceMs ?? 2500;
		const noSpeechMs = opts.noSpeechMs ?? 8000;
		const maxMs = opts.maxMs ?? 120_000;
		this.stream = await navigator.mediaDevices.getUserMedia({
			audio: {
				channelCount: 1,
				echoCancellation: true,
				noiseSuppression: true,
				autoGainControl: true,
			},
		});
		const mime =
			MIME_CANDIDATES.find((m) => MediaRecorder.isTypeSupported(m)) ?? "";
		this.rec = new MediaRecorder(
			this.stream,
			mime ? { mimeType: mime, audioBitsPerSecond: 32_000 } : undefined,
		);
		this.chunks = [];
		this.heard = false;
		this.rec.ondataavailable = (e) => {
			if (e.data.size) this.chunks.push(e.data);
		};
		const finished = new Promise<Recording>((resolve) => {
			this.done = resolve;
		});
		this.rec.onstop = () => {
			const type = this.rec?.mimeType || mime || "audio/webm";
			const result: Recording = {
				blob: new Blob(this.chunks, { type }),
				mime: type,
				durationMs: Date.now() - this.started,
				heardSpeech: this.heard,
			};
			this.cleanup();
			this.done?.(result);
		};
		this.rec.start(1000);
		this.started = Date.now();
		this.watchLevel(silenceMs, noSpeechMs, maxMs, opts.onLevel);
		return finished;
	}

	stop(): void {
		if (this.rec && this.rec.state !== "inactive") this.rec.stop();
	}

	private watchLevel(
		silenceMs: number,
		noSpeechMs: number,
		maxMs: number,
		onLevel?: (level: number) => void,
	): void {
		if (!this.stream) return;
		const Ctx =
			window.AudioContext ??
			(window as unknown as { webkitAudioContext: typeof AudioContext })
				.webkitAudioContext;
		this.ctx = new Ctx();
		void this.ctx.resume();
		const source = this.ctx.createMediaStreamSource(this.stream);
		const analyser = this.ctx.createAnalyser();
		analyser.fftSize = 1024;
		source.connect(analyser);
		const buf = new Float32Array(analyser.fftSize);
		let lastVoice = Date.now();
		// Calibrate against the room for the first half second, then speech is clearly louder.
		let floor = 0.01;
		const calibrateUntil = Date.now() + 500;
		const tick = () => {
			if (!this.recording) return;
			analyser.getFloatTimeDomainData(buf);
			let sum = 0;
			for (const v of buf) sum += v * v;
			const rms = Math.sqrt(sum / buf.length);
			const now = Date.now();
			if (now < calibrateUntil) floor = Math.max(floor, rms);
			else if (rms > Math.max(0.02, floor * 2.5)) {
				this.heard = true;
				lastVoice = now;
			}
			onLevel?.(Math.min(1, rms * 8));
			const elapsed = now - this.started;
			if (
				elapsed >= maxMs ||
				(this.heard && now - lastVoice >= silenceMs) ||
				(!this.heard && elapsed >= noSpeechMs)
			) {
				this.stop();
			}
		};
		// A timer rather than animation frames, which pause when the screen dims.
		this.timer = window.setInterval(tick, 100);
	}

	private cleanup(): void {
		clearInterval(this.timer);
		for (const t of this.stream?.getTracks() ?? []) t.stop();
		void this.ctx?.close();
		this.stream = null;
		this.ctx = null;
	}
}
