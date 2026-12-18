import { AUTO_DIRECTION, AUTO_LABEL, LANGUAGE_PAIRS, type Direction, type Language, type LanguageChoice, type LanguagePair } from '../../shared/protocol';
import { traditionalChinese } from './chinese';

export const LANGUAGE_LABELS: Record<Language, string> = { zh: '繁體中文', ja: '日本語', en: 'English' };
export const directionSource = (direction: Direction) => direction.slice(0, 2) as Language;
export const defaultDirection = (choice: LanguageChoice) => choice as Direction;

// 「翻譯語言」選單：雙向配對在前，自動偵測排在最後。
export const LANGUAGE_CHOICES: readonly { value: LanguageChoice; label: string }[] = [
  ...(Object.keys(LANGUAGE_PAIRS) as LanguagePair[]).map(value => ({ value, label: LANGUAGE_PAIRS[value].label })),
  { value: AUTO_DIRECTION, label: AUTO_LABEL },
];
export const isLanguageChoice = (value: unknown): value is LanguageChoice =>
  typeof value === 'string' && (value === AUTO_DIRECTION || value in LANGUAGE_PAIRS);
/** 自動偵測沒有配對：整場固定翻成繁體中文，不做雙向判斷。 */
export const choicePair = (choice: LanguageChoice): LanguagePair | undefined => choice === AUTO_DIRECTION ? undefined : choice;
export const choiceLabel = (choice: LanguageChoice) => choice === AUTO_DIRECTION ? AUTO_LABEL : LANGUAGE_PAIRS[choice].label;

/** AI 回報的語言名稱只當作標籤顯示：整理空白、限制長度；空白或「未知」不顯示。 */
export function languageName(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const name = traditionalChinese(value.replace(/\s+/gu, ' ').trim()).slice(0, 16);
  return name && !/^(未知|不明|無法判斷|unknown|und)$/iu.test(name) ? name : undefined;
}
export const isChineseName = (name?: string) => Boolean(name && /中文|華語|國語|普通話|漢語/u.test(name));

export function languageFromCode(code?: string): Language | undefined {
  const language = code?.trim().toLowerCase().replace(/_/g, '-').split('-')[0];
  if (language === 'zh' || language === 'cmn') return 'zh';
  if (language === 'ja' || language === 'en') return language;
}
export function isPairLanguage(value: unknown, pair: LanguagePair): value is Language {
  return typeof value === 'string' && (LANGUAGE_PAIRS[pair].languages as readonly string[]).includes(value);
}
export function directionFor(pair: LanguagePair, source: Language): Direction {
  if (!isPairLanguage(source, pair)) throw new Error('AI 回傳的語言不在所選語言配對內。');
  const target = LANGUAGE_PAIRS[pair].languages.find(language => language !== source)!;
  return `${source}-${target}` as Direction;
}

// 僅供即時草稿與分段預覽。正式方向由同一次 Gemini 翻譯回覆判定。
export function previewDirection(text: string, pair: LanguagePair, previous: Language): Direction {
  const has = (language: Language) => isPairLanguage(language, pair);
  if (has('ja') && /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return directionFor(pair, 'ja');
  if (/\p{Script=Han}/u.test(text)) {
    if (has('zh') && (previous !== 'ja' || /[这個們们嗎吗謝谢請请會会與与為为說说]/u.test(text))) return directionFor(pair, 'zh');
    if (has('ja')) return directionFor(pair, 'ja');
  }
  if (has('en') && /\p{Script=Latin}/u.test(text)) return directionFor(pair, 'en');
  return directionFor(pair, has(previous) ? previous : LANGUAGE_PAIRS[pair].languages[0]);
}
