/** Rotating status copy shared by progress banners, submit buttons, and overlays. */
/** "Almost done" is intentionally excluded — show it only via SEARCH_ALMOST_DONE when nearComplete. */
import type { ProviderSearchStats, SearchProgress } from '../../types';

export const SEARCH_PROGRESS_PHRASES: Record<string, string[]> = {
  en: [
    'Searching hundreds of airlines…',
    'Comparing prices across providers…',
    'Checking direct and connecting flights…',
    'Finding the best fares…',
  ],
  he: [
    'מחפש מאות חברות תעופה…',
    'משווה מחירים בין ספקים…',
    'בודק טיסות ישירות ועם עצירות…',
    'מוצא את המחירים הטובים…',
  ],
  ru: [
    'Ищем сотни авиакомпаний…',
    'Сравниваем цены у провайдеров…',
    'Проверяем прямые и стыковочные рейсы…',
    'Ищем лучшие тарифы…',
  ],
};

/**
 * Default user-visible sources for loading copy.
 * Mirrors scraper defaults after PR #364: GF2 + Kiwi + World Airfares (Sky is opt-in).
 */
export const DEFAULT_SEARCH_SOURCE_IDS = [
  'googleflights2',
  'kiwi',
  'worldairfares',
] as const;

const SOURCE_LABELS: Record<string, Record<string, string>> = {
  en: {
    googleflights2: 'Google Flights',
    gf2: 'Google Flights',
    kiwi: 'Kiwi',
    worldairfares: 'World Airfares',
    world_airfares: 'World Airfares',
    'world-airfares': 'World Airfares',
    skyscanner: 'Skyscanner',
  },
  he: {
    googleflights2: 'Google Flights',
    gf2: 'Google Flights',
    kiwi: 'Kiwi',
    worldairfares: 'World Airfares',
    world_airfares: 'World Airfares',
    'world-airfares': 'World Airfares',
    skyscanner: 'Skyscanner',
  },
  ru: {
    googleflights2: 'Google Flights',
    gf2: 'Google Flights',
    kiwi: 'Kiwi',
    worldairfares: 'World Airfares',
    world_airfares: 'World Airfares',
    'world-airfares': 'World Airfares',
    skyscanner: 'Skyscanner',
  },
};

/** Fallback templates when a language has no builder (should not happen for en/he/ru). */
export const SEARCH_PROVIDER_PHRASES: Record<string, Record<string, string>> = {
  en: {
    parallel: 'Searching Google Flights, Kiwi & World Airfares in parallel…',
    gf2: 'Still checking Kiwi & World Airfares…',
    ota: 'Still loading Google Flights…',
    both: 'Comparing prices across providers…',
  },
  he: {
    parallel: 'מחפש במקביל ב-Google Flights, Kiwi ו-World Airfares…',
    gf2: 'עדיין בודק Kiwi ו-World Airfares…',
    ota: 'עדיין טוען Google Flights…',
    both: 'משווה מחירים בין הספקים…',
  },
  ru: {
    parallel: 'Ищем параллельно в Google Flights, Kiwi и World Airfares…',
    gf2: 'Ещё проверяем Kiwi и World Airfares…',
    ota: 'Ещё загружаем Google Flights…',
    both: 'Сравниваем цены у провайдеров…',
  },
};

/** Locked copy when searchProgress.phase === 'finalizing' (results are imminent). */
export const SEARCH_ALMOST_DONE: Record<string, string> = {
  en: 'Almost done…',
  he: 'עוד רגע…',
  ru: 'Почти готово…',
};

export const SEARCH_BUTTON_PHRASES: Record<string, string[]> = {
  en: [
    'Searching hundreds of airlines…',
    'Comparing prices…',
    'Checking direct flights…',
    'Looking for the best deals…',
  ],
  he: [
    'מחפש מאות חברות תעופה…',
    'משווה מחירים…',
    'בודק טיסות ישירות…',
    'מחפש את הדילים הטובים…',
  ],
  ru: [
    'Ищем сотни авиакомпаний…',
    'Сравниваем цены…',
    'Проверяем прямые рейсы…',
    'Ищем лучшие предложения…',
  ],
};

export const SEARCH_BUTTON_ALMOST_DONE: Record<string, string> = {
  en: 'Almost there…',
  he: 'עוד רגע…',
  ru: 'Почти готово…',
};

export function getPhrasesForLanguage(
  map: Record<string, string[]>,
  language: string,
): string[] {
  return map[language] ?? map.en;
}

export function getAlmostDonePhrase(
  map: Record<string, string>,
  language: string,
): string {
  return map[language] ?? map.en;
}

function providerPhraseMap(language: string) {
  return SEARCH_PROVIDER_PHRASES[language] ?? SEARCH_PROVIDER_PHRASES.en;
}

function sourceLabel(id: string, language: string): string {
  const labels = SOURCE_LABELS[language] ?? SOURCE_LABELS.en;
  const key = id.toLowerCase();
  return labels[key] ?? id;
}

/** Locale-aware list join: "A, B & C" / "A, B ו-C" / "A, B и C". */
export function joinSourceNames(names: string[], language: string): string {
  const clean = names.map((n) => n.trim()).filter(Boolean);
  if (clean.length === 0) return '';
  if (clean.length === 1) return clean[0];
  const head = clean.slice(0, -1).join(', ');
  const last = clean[clean.length - 1];
  if (language === 'he') return `${head} ו-${last}`;
  if (language === 'ru') return `${head} и ${last}`;
  return `${head} & ${last}`;
}

/**
 * OTA site ids for this search: prefer live multisite siteStats when present
 * (includes opt-in Skyscanner), else the default Kiwi + World Airfares pair.
 */
export function resolveOtaSourceIds(stats: ProviderSearchStats[] | null | undefined): string[] {
  const multisite = (stats ?? []).find((s) => s.provider.toLowerCase() === 'multisite');
  if (multisite?.siteStats?.length) {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const site of multisite.siteStats) {
      const id = (site.provider || '').toLowerCase().trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    if (out.length) return out;
  }
  return ['kiwi', 'worldairfares'];
}

export function resolveSearchSourceIds(stats: ProviderSearchStats[] | null | undefined): string[] {
  return ['googleflights2', ...resolveOtaSourceIds(stats)];
}

function buildParallelPhrase(language: string, stats: ProviderSearchStats[] | null | undefined): string {
  const names = resolveSearchSourceIds(stats).map((id) => sourceLabel(id, language));
  const joined = joinSourceNames(names, language);
  if (language === 'he') return `מחפש במקביל ב-${joined}…`;
  if (language === 'ru') return `Ищем параллельно в ${joined}…`;
  return `Searching ${joined} in parallel…`;
}

function buildWaitingOtaPhrase(language: string, stats: ProviderSearchStats[] | null | undefined): string {
  const names = resolveOtaSourceIds(stats).map((id) => sourceLabel(id, language));
  const joined = joinSourceNames(names, language);
  if (language === 'he') return `עדיין בודק ${joined}…`;
  if (language === 'ru') return `Ещё проверяем ${joined}…`;
  return `Still checking ${joined}…`;
}

function statsHasProvider(stats: ProviderSearchStats[] | null | undefined, name: string) {
  return (stats ?? []).some((s) => s.provider.toLowerCase() === name.toLowerCase());
}

/**
 * Honest loading copy from live provider completion (still PENDING — no partial results).
 */
export function pickSearchStatusPhrase(
  language: string,
  progress: SearchProgress | null | undefined,
  stats: ProviderSearchStats[] | null | undefined,
  nearComplete: boolean,
  phraseIdx: number,
): string {
  if (nearComplete || progress?.phase === 'finalizing') {
    return getAlmostDonePhrase(SEARCH_ALMOST_DONE, language);
  }
  const pmap = providerPhraseMap(language);
  const total = progress?.providersTotal ?? 0;
  const done = progress?.providersDone ?? 0;
  if (total <= 0) {
    return getPhrasesForLanguage(SEARCH_PROGRESS_PHRASES, language)[phraseIdx] ?? pmap.gf2;
  }
  const gf2Finished = statsHasProvider(stats, 'googleflights2');
  const multisiteFinished = statsHasProvider(stats, 'multisite');
  if (total >= 2) {
    if (done === 0) return buildParallelPhrase(language, stats);
    if (gf2Finished && !multisiteFinished) return buildWaitingOtaPhrase(language, stats);
    if (multisiteFinished && !gf2Finished) return pmap.ota;
    if (done > 0 && done < total) return pmap.both;
  }
  const rotating = getPhrasesForLanguage(SEARCH_PROGRESS_PHRASES, language);
  return rotating[phraseIdx % rotating.length] ?? rotating[0];
}
