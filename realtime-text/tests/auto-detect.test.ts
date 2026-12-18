import { afterEach, describe, expect, it, vi } from 'vitest';
import { AUTO_DIRECTION, AUTO_LABEL, type PrecisionSegment, type ServerMessage } from '../shared/protocol';
import { choiceLabel, choicePair, defaultDirection, isLanguageChoice, LANGUAGE_CHOICES, languageName } from '../src/lib/languages';
import { AUTO_TRANSLATION_SCHEMA, parseTranslationResult, translationSchema } from '../src/lib/structured';
import { streamTranslation, translationPrompt } from '../src/lib/translator';
import { reviewAudio, reviewPrompt, type ReviewOptions } from '../src/lib/audio-review';
import { RecentAudio } from '../src/audio/recent-audio';
import { PrecisionTranslationSession } from '../src/lib/precision-session';
import { BrowserTranslationSession } from '../src/lib/session';
import { captionHistory } from '../src/lib/history';
import { exportParagraphs, groupCaptions } from '../src/lib/paragraphs';
import { loadCaptions, saveCaptions } from '../src/lib/history-store';
import { pairPreference } from '../src/lib/preferences';
import { sourceLang, targetLang } from '../src/lib/chinese';
import { TranslationLanguageError } from '../src/lib/translation-language';
import type { Caption } from '../src/lib/types';

function memory() {
  const data = new Map<string, string>();
  return { data, getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); } };
}
function options(): ReviewOptions {
  const buffer = new RecentAudio(); buffer.append(new Int16Array(16000 * 13).fill(5).buffer);
  return { audio: buffer.snapshot()!, startSeconds: 0, endSeconds: 12,
    settings: { apiKey: 'test-review-key', direction: AUTO_DIRECTION, mode: 'saving' },
    signal: new AbortController().signal, beforeRequest: vi.fn(() => true), onUsage: vi.fn() };
}
function respond(segments: unknown[] = [], previousSegments?: unknown[]) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ candidates: [{
    content: { parts: [{ text: JSON.stringify({ segments, previousSegments }) }] }, finishReason: 'STOP' }] }))));
}
const requestBody = () => JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string);
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('自動偵測語言 → 繁體中文：選項與偏好', () => {
  it('排在三組雙向配對之後，是單向、沒有配對的選項', () => {
    expect(LANGUAGE_CHOICES.map(item => item.value)).toEqual(['zh-ja', 'zh-en', 'ja-en', AUTO_DIRECTION]);
    expect(LANGUAGE_CHOICES.at(-1)!.label).toBe(AUTO_LABEL);
    expect(choicePair(AUTO_DIRECTION)).toBeUndefined(); expect(choicePair('zh-en')).toBe('zh-en');
    expect(choiceLabel(AUTO_DIRECTION)).toBe('自動偵測語言 → 繁體中文'); expect(choiceLabel('ja-en')).toBe('日本語 ↔ English');
    expect(defaultDirection(AUTO_DIRECTION)).toBe('xx-zh');
    expect(isLanguageChoice('xx-zh')).toBe(true); expect(isLanguageChoice('xx-ja')).toBe(false);
  });
  it('選擇會記住；儲存的值不合法時回到預設配對', () => {
    const storage = memory();
    pairPreference.save(AUTO_DIRECTION, storage); expect(pairPreference.load(storage)).toBe(AUTO_DIRECTION);
    storage.setItem('realtime-translator.pair.v1', 'xx-en'); expect(pairPreference.load(storage)).toBe('zh-ja');
  });
  it('原文不標語言屬性，譯文一律是繁體中文', () => {
    expect(sourceLang(AUTO_DIRECTION)).toBeUndefined(); expect(targetLang(AUTO_DIRECTION)).toBe('zh-Hant-TW');
    expect(sourceLang('ja-zh')).toBe('ja'); expect(sourceLang('en-ja')).toBe('en');
  });
  it('語言名稱只當標籤：轉成繁體、限制長度，未知或不是文字時不顯示', () => {
    expect(languageName(' 韩语 ')).toBe('韓語'); expect(languageName('泰語')).toBe('泰語');
    expect(languageName('未知')).toBeUndefined(); expect(languageName('Unknown')).toBeUndefined();
    expect(languageName('')).toBeUndefined(); expect(languageName(3)).toBeUndefined();
    expect(languageName('語'.repeat(40))).toHaveLength(16);
  });
});

describe('自動偵測語言 → 繁體中文：按住說話的文字翻譯', () => {
  it('提示詞不指定來源語言，要求寫出語言名稱並一律翻成繁體中文；不帶日文語體規則', () => {
    const prompt = translationPrompt('안녕하세요', '', AUTO_DIRECTION, [], '', [], undefined, undefined, { register: 'honorific' });
    expect(prompt).toContain('ANY language'); expect(prompt).toContain('韓語');
    expect(prompt).toContain('ALWAYS Taiwan Traditional Chinese'); expect(prompt).toContain('never translate, transliterate or romanize');
    expect(prompt).not.toContain('BIDIRECTIONAL'); expect(prompt).not.toContain('JAPANESE REGISTER');
    // 既有的單向與雙向提示詞不受影響。
    expect(translationPrompt('你好', '', 'zh-ja')).toContain('Source: 繁體中文; target: 日本語.');
    expect(translationPrompt('你好', '', 'zh-ja', [], '', [], 'zh-ja')).toContain('BIDIRECTIONAL');
  });
  it('回覆格式：來源語言是自由文字、目標固定 zh，兩者必填；其他模式的格式不變', () => {
    const schema = AUTO_TRANSLATION_SCHEMA;
    expect(schema.properties.sourceLanguage).not.toHaveProperty('enum');
    expect(schema.properties.targetLanguage.enum).toEqual(['zh']);
    expect(schema.required).toEqual(expect.arrayContaining(['sourceLanguage', 'targetLanguage', 'original', 'translation']));
    expect(schema.properties.corrections.items.properties.sourceLanguage).toEqual({ type: 'string' });
    expect(translationSchema().properties.sourceLanguage.enum).toEqual(['zh', 'ja', 'en']);
    expect(translationSchema('zh-ja').properties.sourceLanguage.enum).toEqual(['zh', 'ja']);
  });
  it('解析回覆：帶出語言名稱、不改變方向；未知語言不帶標籤', () => {
    const reply = (extra: object) => JSON.stringify({ sourceLanguage: '韩语', targetLanguage: 'zh', original: '안녕하세요', translation: '你好', corrections: [], ...extra });
    const result = parseTranslationResult(reply({}), undefined, undefined, AUTO_DIRECTION);
    expect(result).toMatchObject({ original: '안녕하세요', text: '你好', language: '韓語' }); expect(result.direction).toBeUndefined();
    expect(parseTranslationResult(reply({ sourceLanguage: '未知' }), undefined, undefined, AUTO_DIRECTION).language).toBeUndefined();
    // 沒有指定自動偵測時，不會多出語言標籤。
    expect(parseTranslationResult(reply({}), undefined, undefined, 'ja-zh').language).toBeUndefined();
  });
  it('譯文不是中文（日文原文被照抄，或宣告的目標語言不對）時不當成完成的翻譯', () => {
    const echo = JSON.stringify({ sourceLanguage: '日語', targetLanguage: 'zh', original: '来週は青森に行きます。', translation: '来週は青森に行きます。', corrections: [] });
    expect(() => parseTranslationResult(echo, undefined, undefined, AUTO_DIRECTION)).toThrow(TranslationLanguageError);
    const wrongTarget = JSON.stringify({ sourceLanguage: '法語', targetLanguage: 'en', original: 'Bonjour', translation: '你好', corrections: [] });
    expect(() => parseTranslationResult(wrongTarget, undefined, undefined, AUTO_DIRECTION)).toThrow(TranslationLanguageError);
  });
  it('譯文語言不對時重試一次，重試的提示要求改成繁體中文', async () => {
    const replies = [
      { sourceLanguage: '日語', targetLanguage: 'zh', original: '来週は青森に行きます。', translation: '来週は青森に行きます。', corrections: [] },
      { sourceLanguage: '日語', targetLanguage: 'zh', original: '来週は青森に行きます。', translation: '下周要去青森。', corrections: [] },
    ];
    vi.stubGlobal('fetch', vi.fn(async () => new Response(`data: ${JSON.stringify({ candidates: [{
      content: { parts: [{ text: JSON.stringify(replies[vi.mocked(fetch).mock.calls.length - 1]) }] }, finishReason: 'STOP' }] })}\n\n`)));
    const chunks: string[] = [];
    const result = await streamTranslation({ apiKey: 'fake', text: '来週は青森に行きます。', context: '', direction: AUTO_DIRECTION,
      signal: new AbortController().signal, onChunk: text => chunks.push(text), onUsage: vi.fn() });
    expect(result).toMatchObject({ original: '来週は青森に行きます。', text: '下週要去青森。', language: '日語' });
    expect(fetch).toHaveBeenCalledTimes(2);
    const bodies = vi.mocked(fetch).mock.calls.map(call => JSON.parse(call[1]!.body as string));
    expect(bodies[0].contents[0].parts[0].text).not.toContain('LANGUAGE REPAIR');
    expect(bodies[1].contents[0].parts[0].text).toContain('did not put the translation in Taiwan Traditional Chinese');
    expect(bodies[0].generationConfig.responseJsonSchema.properties.targetLanguage.enum).toEqual(['zh']);
    // 日文原文沒有被當成譯文顯示過。
    expect(chunks).toEqual(['下週要去青森。']);
  });
  it('按住說話的場次：聽寫不指定語言，翻譯不帶配對，定稿時帶出語言標籤', async () => {
    vi.useFakeTimers();
    const events: ServerMessage[] = [];
    let callbacks!: { onInterim: (text: string, languageCode?: string) => void; onFinal: (text: string, languageCode?: string) => void };
    const capture = { prepare: vi.fn(async () => {}), start: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
    const stt = { connect: vi.fn(async () => {}), sendAudio: vi.fn(() => true), startActivity: vi.fn(() => true), endActivity: vi.fn(() => true), endAudio: vi.fn(), close: vi.fn() };
    const translate = vi.fn(async request => {
      request.onUsage('提示', '你好', 10, 2); request.onChunk('你好');
      return { text: '你好', original: request.text, corrections: [], language: '韓語' };
    });
    const session = new BrowserTranslationSession({ apiKey: 'fake-key', direction: AUTO_DIRECTION, mode: 'saving', listeningMode: 'push-to-talk' },
      event => events.push(event), { capture, createSTT: next => { callbacks = next; return stt; }, translate });
    await session.start();
    expect(stt.connect).toHaveBeenCalledWith('fake-key', [], undefined, true);
    expect(session.pressTalk()).toBe(true);
    callbacks.onFinal('안녕하세요', 'ko-KR'); await vi.advanceTimersByTimeAsync(20);
    const task = translate.mock.calls[0][0];
    expect(task.direction).toBe(AUTO_DIRECTION); expect(task.pair).toBeUndefined(); expect(task.audioLanguage).toBeUndefined();
    const history = events.reduce((items, event) => captionHistory(items, { type: 'message', event, direction: AUTO_DIRECTION }), [] as Caption[]);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ direction: AUTO_DIRECTION, original: '안녕하세요', translation: '你好', language: '韓語', translationFinal: true });
    session.dispose();
  });
});

describe('自動偵測語言 → 繁體中文：精準原音翻譯', () => {
  it('請求不限定來源語言，要求寫出語言名稱；目標語言固定為 zh', async () => {
    respond([{ sourceLanguage: '韩语', targetLanguage: 'zh', original: '안녕하세요, 반갑습니다.', translation: '你好，很高兴认识你。' }]);
    const { segments } = await reviewAudio(options());
    const body = requestBody(); const items = body.generationConfig.responseJsonSchema.properties.segments.items;
    expect(items.properties.sourceLanguage).toEqual({ type: 'string' });
    expect(items.properties.targetLanguage.enum).toEqual(['zh']);
    expect(items.required).toEqual(['sourceLanguage', 'targetLanguage', 'original', 'translation']);
    const prompt = body.contents[0].parts[0].text as string;
    expect(prompt).toContain('NOT known in advance'); expect(prompt).toContain('Translate every segment to Taiwan Traditional Chinese');
    expect(prompt).not.toContain('sourceLanguage must be'); expect(prompt).not.toContain('JAPANESE REGISTER');
    // 原文保留原本的文字，譯文轉成台灣繁體，並帶著語言名稱。
    expect(segments).toEqual([{ direction: AUTO_DIRECTION, original: '안녕하세요, 반갑습니다.', translation: '你好，很高興認識你。', language: '韓語' }]);
  });
  it('既有的雙向配對請求不變', () => {
    const o = options(); o.settings = { ...o.settings, direction: 'zh-ja', pair: 'zh-ja' };
    const prompt = reviewPrompt(o, o.settings);
    expect(prompt).toContain('sourceLanguage must be zh or ja. Split segments when the spoken language changes. Translate each segment into the OTHER language');
    expect(prompt).not.toContain('NOT known in advance');
  });
  it('日文漢字原文不轉成中文字形；判斷為中文的原文轉成台灣繁體', async () => {
    respond([{ sourceLanguage: '日語', targetLanguage: 'zh', original: '来週は青森の大学に行きます。', translation: '下周要去青森的大学。' },
      { sourceLanguage: '中文', targetLanguage: 'zh', original: '下周二去青森。', translation: '下周二去青森。' }]);
    const { segments } = await reviewAudio(options());
    expect(segments[0]).toMatchObject({ original: '来週は青森の大学に行きます。', translation: '下週要去青森的大學。', language: '日語' });
    expect(segments[1]).toMatchObject({ original: '下週二去青森。', translation: '下週二去青森。', language: '中文' });
  });
  it('語言名稱缺少或未知時照常保留翻譯，只是不標示', async () => {
    respond([{ targetLanguage: 'zh', original: 'Guten Morgen.', translation: '早安。' },
      { sourceLanguage: '未知', targetLanguage: 'zh', original: 'Bom dia.', translation: '早安。' }]);
    const { segments } = await reviewAudio(options());
    expect(segments).toHaveLength(2); expect(segments.map(segment => segment.language)).toEqual([undefined, undefined]);
  });
  it('日文原文被照抄成譯文時拒絕；重試的提示要求改成繁體中文', async () => {
    respond([{ sourceLanguage: '日語', targetLanguage: 'zh', original: '青森に行きます。', translation: '青森に行きます。' }]);
    await expect(reviewAudio(options())).rejects.toThrow(TranslationLanguageError);
    respond([{ sourceLanguage: '日語', targetLanguage: 'zh', original: '青森に行きます。', translation: '要去青森。' }]);
    await reviewAudio({ ...options(), languageRetry: true });
    expect(requestBody().contents[0].parts[0].text).toContain('write every translation in Taiwan Traditional Chinese');
  });
});

describe('自動偵測語言 → 繁體中文：場次與紀錄', () => {
  const settle = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
  function harness(replies: { segments: PrecisionSegment[]; previousSegments?: PrecisionSegment[] }[]) {
    const events: ServerMessage[] = [];
    let audio!: (chunk: ArrayBuffer) => void;
    const capture = { prepare: vi.fn(async () => {}), start: vi.fn(async (next: typeof audio) => { audio = next; }), stop: vi.fn(async () => {}) };
    let calls = 0;
    const reviewAudioMock = vi.fn(async request => {
      const usage = { inputTokens: 516, audioTokens: 416, outputTokens: 20, estimated: false };
      request.beforeRequest(usage); request.onUsage(usage);
      const reply = replies[Math.min(calls++, replies.length - 1)];
      return { segments: reply.segments, ...(request.previous ? { previousSegments: reply.previousSegments ?? request.previous.segments } : {}) };
    });
    const session = new PrecisionTranslationSession({ apiKey: 'fake', direction: AUTO_DIRECTION, mode: 'saving' },
      event => events.push(event), { capture, reviewAudio: reviewAudioMock });
    const history = () => events.reduce((items, event) => captionHistory(items, { type: 'message', event, direction: AUTO_DIRECTION }), [] as Caption[]);
    return { session, history, reviewAudioMock, audio: (seconds: number) => audio(new Int16Array(Math.round(seconds * 16000)).fill(1000).buffer) };
  }

  it('每段字幕帶著語言名稱；語言換了另起一格；下一段校對更正語言時畫面跟著更新', async () => {
    const first: PrecisionSegment[] = [
      { direction: AUTO_DIRECTION, original: '안녕하세요.', translation: '你好。', language: '韓語' },
      { direction: AUTO_DIRECTION, original: 'Bonjour.', translation: '你好。', language: '法語' }];
    const h = harness([{ segments: first },
      { segments: [{ direction: AUTO_DIRECTION, original: 'Merci.', translation: '謝謝。', language: '法語' }],
        previousSegments: [{ ...first[0], language: '朝鮮語' }, first[1]] }]);
    await h.session.start(); h.audio(23); await settle();
    expect(h.reviewAudioMock.mock.calls[0][0].settings.pair).toBeUndefined();
    expect(h.history().map(item => [item.language, item.direction])).toEqual([['韓語', AUTO_DIRECTION], ['法語', AUTO_DIRECTION]]);
    expect(groupCaptions(h.history()).map(item => [item.language, item.original])).toEqual([['韓語', '안녕하세요.'], ['法語', 'Bonjour.']]);
    h.audio(20); await settle();
    const history = h.history();
    expect(history.map(item => item.language)).toEqual(['朝鮮語', '法語', '法語']);
    // 只改了語言標籤不算文字校正。
    expect(history[0].corrected).toBe(false);
    h.session.dispose();
  });

  it('紀錄分格、匯出與瀏覽器保存都保留語言名稱；沒有標籤的草稿不被切開', () => {
    const caption = (id: string, original: string, translation: string, language?: string): Caption => ({ id, sessionId: 's', direction: AUTO_DIRECTION,
      receivedAt: 1, paragraphId: 'p1', revision: 1, original, translation, translationRevision: 1, originalFinal: true, translationFinal: true,
      ...(language ? { language } : {}) });
    const captions = [caption('a', '안녕하세요.', '你好。', '韓語'), caption('b', '반갑습니다.', '很高興認識你。'), caption('c', 'Merci.', '謝謝。', '法語')];
    const paragraphs = groupCaptions(captions);
    expect(paragraphs.map(item => [item.language, item.captions.length])).toEqual([['韓語', 2], ['法語', 1]]);
    const text = exportParagraphs(paragraphs, true);
    expect(text).toContain('【自動偵測語言 → 繁體中文】'); expect(text).toContain('〔原文語言：韓語〕'); expect(text).toContain('〔原文語言：法語〕');
    const storage = memory(); saveCaptions(captions, storage);
    expect(loadCaptions(storage).captions.map(item => item.language)).toEqual(['韓語', undefined, '法語']);
    // 語言欄位不是文字的紀錄視為損壞，不還原。
    storage.setItem('realtime-translator.history.v1', JSON.stringify({ savedAt: 1, captions: [{ ...captions[0], language: 5 }] }));
    expect(loadCaptions(storage).captions).toEqual([]);
  });
});
