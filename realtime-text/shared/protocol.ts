export const DIRECTIONS = {
  'zh-ja': { source: 'cmn-Hans-CN', sourceLabel: '繁體中文', target: 'ja', targetLabel: '日本語' },
  'ja-zh': { source: 'ja-JP', sourceLabel: '日本語', target: 'zh-Hant', targetLabel: '繁體中文' },
  'zh-en': { source: 'cmn-Hans-CN', sourceLabel: '繁體中文', target: 'en', targetLabel: 'English' },
  'en-zh': { source: 'en-US', sourceLabel: 'English', target: 'zh-Hant', targetLabel: '繁體中文' },
  'ja-en': { source: 'ja-JP', sourceLabel: '日本語', target: 'en', targetLabel: 'English' },
  'en-ja': { source: 'en-US', sourceLabel: 'English', target: 'ja', targetLabel: '日本語' },
  // 不指定來源語言：聽到什麼語言都翻成繁體中文（單向）。「xx」不是語言代碼，只代表「由 AI 判斷」。
  'xx-zh': { source: 'auto', sourceLabel: '自動偵測語言', target: 'zh-Hant', targetLabel: '繁體中文' },
} as const;

export type Direction = keyof typeof DIRECTIONS;
export const AUTO_DIRECTION = 'xx-zh' as const;
export const AUTO_LABEL = '自動偵測語言 → 繁體中文';
export type Language = 'zh' | 'ja' | 'en';
export const LANGUAGE_PAIRS = {
  'zh-ja': { languages: ['zh', 'ja'], label: '繁體中文 ↔ 日本語' },
  'zh-en': { languages: ['zh', 'en'], label: '繁體中文 ↔ English' },
  'ja-en': { languages: ['ja', 'en'], label: '日本語 ↔ English' },
} as const;
export type LanguagePair = keyof typeof LANGUAGE_PAIRS;
/** 畫面上的「翻譯語言」選項：三組雙向配對，加上單向的自動偵測。 */
export type LanguageChoice = LanguagePair | typeof AUTO_DIRECTION;
export type Mode = 'saving' | 'fast';
export type AudioSource = 'microphone' | 'display';
export type ListeningMode = 'automatic' | 'push-to-talk';
export type TranslationMode = 'precision' | 'push-to-talk' | 'face-to-face';
export type TalkState = 'idle' | 'speaking' | 'tail' | 'finishing' | 'closed';

/** 精準模式的講者標示（試作）：最多分辨兩個人的聲音。 */
export type Speaker = 'A' | 'B';
export const isSpeaker = (value: unknown): value is Speaker => value === 'A' || value === 'B';

export interface PrecisionSegment {
  direction: Direction;
  original: string;
  translation: string;
  speaker?: Speaker;
  /** 自動偵測語言時，AI 判斷出的原文語言名稱（繁體中文，例如「韓語」）。 */
  language?: string;
}
export interface PrecisionWindow {
  id: string;
  sessionId: string;
  startSeconds: number;
  endSeconds: number;
  segments: PrecisionSegment[];
  revision?: number;
}

export type ClientMessage =
  | { type: 'start'; sessionId: string; direction: Direction; mode: Mode; budgetUsd?: number }
  | { type: 'stop'; sessionId: string };

export interface UsageSnapshot {
  audioSeconds: number;
  translationRequests: number;
  inputTokens: number | null;
  outputTokens: number | null;
  estimatedUsd: number;
  isEstimate: boolean;
  tokenEstimate?: boolean;
  reviewRequests?: number;
  reviewAudioSeconds?: number;
  reviewEstimatedUsd?: number;
}

export type ServerMessage =
  | { type: 'talk-state'; sessionId: string; state: TalkState }
  | { type: 'precision-result'; sessionId: string; window: PrecisionWindow }
  | { type: 'precision-status'; sessionId: string; state: 'waiting' | 'working' | 'stopped' | 'error'; message: string }
  // 這段原音經重試後仍無法翻譯；收音不中斷，紀錄中留下看得見的缺口。
  | { type: 'precision-gap'; sessionId: string; gapId: string; startSeconds: number; endSeconds: number; message: string; receivedAt: number }
  | { type: 'status'; sessionId: string; status: 'connecting' | 'ready' | 'listening' | 'finishing' | 'stopped'; message?: string }
  | { type: 'audio-level'; sessionId: string; level: number }
  | { type: 'transcript'; sessionId: string; captionId: string; paragraphId?: string; direction?: Direction; origin?: 'precision' | 'live'; speaker?: Speaker; language?: string; rawText?: string; revision: number; text: string; final: boolean; receivedAt: number }
  | { type: 'translation'; sessionId: string; captionId: string; revision: number; requestId: string; direction?: Direction; text: string; final: boolean; firstTokenAt?: number }
  | { type: 'caption-correction'; sessionId: string; captionId: string; revision: number; direction?: Direction; speaker?: Speaker; language?: string; original: string; translation: string; final: boolean; corrected: boolean }
  | { type: 'usage'; sessionId: string; usage: UsageSnapshot }
  | { type: 'remove-captions'; sessionId: string; captionIds: string[] }
  | { type: 'warning'; sessionId: string; message: string }
  | { type: 'error'; sessionId: string; code: string; message: string; recoverable: boolean };

export function isDirection(value: unknown): value is Direction {
  return typeof value === 'string' && value in DIRECTIONS;
}
