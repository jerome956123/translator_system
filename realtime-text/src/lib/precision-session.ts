import type { Direction, PrecisionSegment, PrecisionWindow, ServerMessage, Speaker } from '../../shared/protocol';
import { AudioCapture, pcmLevel } from '../audio/capture';
import { RecentAudio } from '../audio/recent-audio';
import type { SessionSettings } from './types';
import { PrecisionReviewer } from './precision-review';
import { reviewAudio, reviewCost } from './audio-review';
import { PACES, pricesFor, readableError } from './config';
import { recentPairs } from './guidance';
import { UsageTracker } from './usage';

interface Capture {
  prepare(): Promise<void>;
  start(onChunk: (chunk: ArrayBuffer) => void, onError?: (message: string) => void): Promise<void>;
  stop(flush?: boolean): Promise<void>;
}

/** 講者最近說的話：語言加上原文結尾的片段，給下一次請求當作接續標籤的線索。 */
export const speakerNote = (direction: Direction, original: string, language?: string) => `${language ?? direction.slice(0, 2)}: ${original.slice(-80)}`;

/** The original-audio pass is the sole translator. No Live WebSocket or text SSE pipeline. */
export class PrecisionTranslationSession {
  readonly id = crypto.randomUUID();
  private capture: Capture;
  private reviewer: PrecisionReviewer;
  private recent = new RecentAudio();
  private usage: UsageTracker;
  private started = false;
  private stopping = false;
  private disposed = false;
  private lastLevel = -Infinity;
  private lastUsage = 0;
  private finishing?: Promise<void>;
  private paragraph = 1;
  private paragraphChars = 0;
  private published = new Map<string, { revision: number; paragraphs: string[]; segments: PrecisionSegment[]; corrected: boolean[] }>();
  private contextWindows = new Map<string, PrecisionWindow>();
  private initialContext: string;
  private initialRecent: [string, string][];
  private initialSpeakerNotes: Partial<Record<Speaker, string>>;

  constructor(private settings: SessionSettings, private emit: (event: ServerMessage) => void,
    dependencies: { capture?: Capture; reviewAudio?: typeof reviewAudio } = {}) {
    this.initialContext = settings.context ?? '';
    this.initialRecent = settings.recent ?? [];
    this.initialSpeakerNotes = settings.speakerNotes ?? {};
    const prices = pricesFor(settings.quality);
    this.usage = new UsageTracker(prices);
    this.capture = dependencies.capture ?? new AudioCapture(settings.audioSource);
    this.reviewer = new PrecisionReviewer(this.id, settings, {
      emit: event => this.reviewEvent(event), onError: message => this.fail(message),
      beforeRequest: estimate => !this.disposed && (!settings.budgetUsd
        || this.usage.snapshot().estimatedUsd + reviewCost(estimate, prices) < settings.budgetUsd),
      onUsage: (id, seconds, usage) => {
        if (this.disposed) return;
        this.usage.recordReview(id, seconds, usage); this.sendUsage();
        if (settings.budgetUsd && this.usage.snapshot().estimatedUsd >= settings.budgetUsd)
          this.fail('估算費用已達本場上限，已停止收音與新請求。');
      },
    }, dependencies.reviewAudio, true);
  }

  private send(event: ServerMessage) { if (!this.disposed) this.emit(event); }
  private status(status: 'connecting' | 'listening' | 'finishing' | 'stopped', message: string) {
    this.send({ type: 'status', sessionId: this.id, status, message });
  }
  private reviewEvent(event: ServerMessage) {
    if (this.disposed) return;
    if (event.type === 'precision-result') {
      const old = this.published.get(event.window.id);
      const revision = event.window.revision ?? 1;
      if (old && old.revision >= revision) return;
      const paragraphs: string[] = [];
      const corrected: boolean[] = [];
      event.window.segments.forEach((segment, index) => {
        const captionId = `${event.window.id}-${index}`;
        let paragraphId = old?.paragraphs[index] ?? old?.paragraphs.at(-1);
        if (!paragraphId) {
          if (this.paragraphChars >= 180) { this.paragraph++; this.paragraphChars = 0; }
          paragraphId = `${this.id}-precision-${this.paragraph}`;
          this.paragraphChars += Array.from(segment.original).length;
        }
        paragraphs.push(paragraphId);
        // Publish completed original and translation together in the main transcript history.
        // 講者與偵測到的語言都是標籤：跟著每段一起送，校對後也跟著更新。
        const speaker = { ...(segment.speaker ? { speaker: segment.speaker } : {}), ...(segment.language ? { language: segment.language } : {}) };
        this.send({ type: 'transcript', sessionId: this.id, captionId, paragraphId,
          origin: 'precision', direction: segment.direction, ...speaker, revision, text: segment.original,
          rawText: segment.original, final: true, receivedAt: Date.now() });
        this.send({ type: 'translation', sessionId: this.id, captionId, requestId: event.window.id,
          direction: segment.direction, revision, text: segment.translation, final: true });
        // 前段每次都會整段重送；只有內容真的不同才標示為「已校正」。
        const before = old?.segments[index];
        const changed = Boolean(old) && (Boolean(old!.corrected[index]) || !before || before.original !== segment.original
          || before.translation !== segment.translation || before.direction !== segment.direction);
        corrected.push(changed);
        // 只改了講者標籤不算文字校正，但標籤要跟著更新。
        if (old) this.send({ type: 'caption-correction', sessionId: this.id, captionId, revision,
          direction: segment.direction, ...speaker, original: segment.original, translation: segment.translation,
          corrected: changed, final: true });
      });
      if (old && old.paragraphs.length > paragraphs.length) this.send({ type: 'remove-captions', sessionId: this.id,
        captionIds: old.paragraphs.slice(paragraphs.length).map((_, index) => `${event.window.id}-${paragraphs.length + index}`) });
      this.published.set(event.window.id, { revision, paragraphs, segments: event.window.segments, corrected });
      this.contextWindows.set(event.window.id, event.window);
      // Only the immediately preceding interval is revised; keep bounded, deduplicated text context.
      while (this.contextWindows.size > 8) this.contextWindows.delete(this.contextWindows.keys().next().value!);
      this.settings.context = [this.initialContext, ...[...this.contextWindows.values()]
        .flatMap(window => window.segments.map(segment => segment.original))].join('\n').slice(-1024);
      // 帶著先前的譯文，讓人名、術語與語氣在整場對話中前後一致。
      this.settings.recent = recentPairs([...this.initialRecent, ...[...this.contextWindows.values()]
        .flatMap(window => window.segments.map(segment => [segment.original, segment.translation] as [string, string]))]);
      // 記下每位講者最近說的話：下一段沒有前段聲音可比對（中間安靜或補翻）時，標籤仍接得上。
      if (this.settings.speakers) {
        const notes = { ...this.initialSpeakerNotes };
        for (const window of this.contextWindows.values()) for (const segment of window.segments)
          if (segment.speaker) notes[segment.speaker] = speakerNote(segment.direction, segment.original, segment.language);
        this.settings.speakerNotes = notes;
      }
    } else this.send(event);
  }

  async start() {
    if (this.started || this.stopping || this.disposed) return;
    this.started = true;
    this.status('connecting', '正在準備精準原音翻譯…');
    try {
      await this.capture.prepare();
      if (this.stopping || this.disposed) return;
      await this.capture.start(chunk => this.audio(chunk), message => { if (!this.stopping) this.fail(message); });
      const pace = PACES[this.settings.pace ?? 'standard'];
      if (!this.stopping && !this.disposed)
        this.status('listening', `持續收音中；約 ${pace.minSeconds}–${pace.maxSeconds} 秒優先在停頓處分段，再等 ${pace.lookaheadSeconds} 秒後文後翻譯。前段會隨新內容校對。`);
    } catch (error) {
      if (!this.stopping && !this.disposed) this.fail(error instanceof DOMException && error.name === 'NotAllowedError'
        ? '無法使用音訊來源。請確認 HTTPS、麥克風或分享音訊權限。' : readableError(error));
    }
  }

  private audio(chunk: ArrayBuffer) {
    if (this.disposed) return;
    this.recent.append(chunk);
    this.usage.addAudioBytes(chunk.byteLength, false);
    const now = Date.now();
    if (now - this.lastLevel >= 200) {
      this.lastLevel = now; this.send({ type: 'audio-level', sessionId: this.id, level: pcmLevel(chunk) });
    }
    this.reviewer.append(chunk);
    if (now - this.lastUsage >= 1000) this.sendUsage();
  }

  get recentAudioSeconds() { return this.recent.durationSeconds; }
  /** 這一段已收進、尚未送出翻譯的秒數。 */
  get pendingSeconds() { return this.disposed ? 0 : this.reviewer.pendingSeconds; }
  snapshotAudio() { return this.recent.snapshot(); }
  private sendUsage() { this.lastUsage = Date.now(); this.send({ type: 'usage', sessionId: this.id, usage: this.usage.snapshot() }); }

  stop(message = '正在翻譯最後一段原音…') {
    if (this.finishing) return this.finishing;
    if (this.disposed) return Promise.resolve();
    this.stopping = true; this.status('finishing', message);
    return this.finishing = this.finish().catch(error => this.fail(readableError(error)));
  }
  private async finish() {
    await this.capture.stop(true);
    if (this.disposed) return;
    await this.reviewer.finish();
    if (this.disposed) return;
    this.sendUsage(); this.status('stopped', '已停止，精準翻譯已保留，可複製或下載。'); this.dispose();
  }
  private fail(message: string) {
    if (this.disposed) return;
    this.sendUsage(); this.send({ type: 'error', sessionId: this.id, code: 'PRECISION_ERROR', message, recoverable: false }); this.dispose();
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true; this.stopping = true; this.reviewer.close(); void this.capture.stop(false);
  }
}
