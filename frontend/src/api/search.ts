/**
 * Flight search session API. Endpoints per backend contract.
 * Session results are cached in memory and localStorage for persistence across refresh.
 */

import {
  CreateSearchSessionRequest,
  SearchSession,
  SearchSessionResultsResponse,
} from '../types';
import { getRuntimeConfig } from '../config/runtimeConfigStore';
import { sanitizeStandardSearchPayload } from '../utils/skyscanner';
import { apiGet, apiPost } from './client';

const SESSIONS_PATH = '/api/search/sessions';

interface CachedResult {
  data: SearchSessionResultsResponse;
  at: number;
}

const resultsCache = new Map<string, CachedResult>();

/** v2: after airport-absolute time migration — ignore pre-fix localStorage snapshots. */
const STORAGE_PREFIX = 'flight_captain_results_v2_';
const LEGACY_STORAGE_PREFIXES = ['flight_captain_results_'];

const MIN_TRUSTED_TIME_SCHEMA = 1;

function getStorage(): Storage | null {
  try {
    if (typeof globalThis !== 'undefined' && (globalThis as any).window?.localStorage)
      return (globalThis as any).window.localStorage;
  } catch {}
  return null;
}

/** Drop legacy v1 result keys so old shared-link Z-times cannot keep showing. */
function purgeLegacyResultKeys(storage: Storage): void {
  try {
    const toRemove: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (!key) continue;
      for (const prefix of LEGACY_STORAGE_PREFIXES) {
        if (key.startsWith(prefix) && !key.startsWith(STORAGE_PREFIX)) {
          toRemove.push(key);
          break;
        }
      }
    }
    toRemove.forEach((k) => storage.removeItem(k));
  } catch {
    // ignore
  }
}

let legacyPurgeAttempted = false;

function ensureLegacyPurge(): void {
  if (legacyPurgeAttempted) return;
  legacyPurgeAttempted = true;
  const storage = getStorage();
  if (storage) purgeLegacyResultKeys(storage);
}

/** Cached snapshots without timeSchemaVersion>=1 still have wall-clock-as-Z times. */
export function isTrustedTimeSchema(
  data: { session?: { timeSchemaVersion?: number } } | null | undefined
): boolean {
  const v = data?.session?.timeSchemaVersion;
  return typeof v === 'number' && v >= MIN_TRUSTED_TIME_SCHEMA;
}

function getFromStorage(sessionId: string): SearchSessionResultsResponse | null {
  ensureLegacyPurge();
  const storage = getStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(STORAGE_PREFIX + sessionId);
    if (!raw) return null;
    const { data, at }: { data: SearchSessionResultsResponse; at: number } = JSON.parse(raw);
    if (!data || Date.now() - at > getRuntimeConfig().resultsStorageTtlMs) return null;
    if (!isTrustedTimeSchema(data)) {
      storage.removeItem(STORAGE_PREFIX + sessionId);
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

function setToStorage(sessionId: string, data: SearchSessionResultsResponse): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.setItem(STORAGE_PREFIX + sessionId, JSON.stringify({ data, at: Date.now() }));
  } catch {}
}

/** Create-session runs GF2 + multisite CDP scrapes; must outlive nginx/default API timeouts. */
const CREATE_SEARCH_SESSION_TIMEOUT_MS = 320_000;

/** Create a new search session. */
export async function createSearchSession(
  params: CreateSearchSessionRequest
): Promise<SearchSession> {
  const session = await apiPost<SearchSession>(
    SESSIONS_PATH,
    sanitizeStandardSearchPayload(params),
    CREATE_SEARCH_SESSION_TIMEOUT_MS
  );
  return session;
}

function isTransientSearchError(message: string): boolean {
  return /temporarily unavailable|rate limit|try again|timed out|timeout|gateway|502|503|504|all providers failed|flight search failed|outbound search failed|outbound leg|load failed|failed to fetch|could not reach|connection refused|connection reset|\beof\b|restarting/i.test(
    message
  );
}

function searchRetryDelayMs(attempt: number): number {
  return 2000 * (attempt + 1);
}

/** Create a search session with automatic retries on transient provider / gateway failures. */
export async function createSearchSessionWithRetry(
  params: CreateSearchSessionRequest,
  maxAttempts = 5
): Promise<SearchSession> {
  let lastErr: Error | undefined;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await createSearchSession(params);
    } catch (e) {
      lastErr = e instanceof Error ? e : new Error(String(e));
      const transient = isTransientSearchError(lastErr.message);
      if (!transient || attempt === maxAttempts - 1) {
        throw lastErr;
      }
      await new Promise((r) => setTimeout(r, searchRetryDelayMs(attempt)));
    }
  }
  throw lastErr ?? new Error('Search failed');
}

function normPax(value: unknown): string {
  const n = String(value ?? '').trim();
  if (n === '' || n === '0') return '0';
  return n;
}

function normRoute(value: unknown): string {
  return String(value ?? '').trim().toUpperCase();
}

/** True when session params match the active in-app search (ignores unset expected fields). */
export function searchParamsMatch(
  cached: CreateSearchSessionRequest | undefined,
  expected: Partial<CreateSearchSessionRequest> | null | undefined
): boolean {
  if (!expected || !cached) return true;
  const routeKeys: (keyof CreateSearchSessionRequest)[] = [
    'origin', 'destination', 'departureDate', 'returnDate',
    'returnOrigin', 'returnDestination',
  ];
  for (const k of routeKeys) {
    const c = cached[k];
    const e = expected[k];
    if (e === undefined || e === '') continue;
    if (k === 'returnDate' && !String(c ?? '').trim() && !String(e ?? '').trim()) continue;
    if (normRoute(c) !== normRoute(e)) return false;
  }
  const paxKeys: (keyof CreateSearchSessionRequest)[] = ['adults', 'children', 'infants'];
  for (const k of paxKeys) {
    const c = cached[k];
    const e = expected[k];
    if (e === undefined) continue;
    if (normPax(c) !== normPax(e)) return false;
  }
  if (expected.extraLegs !== undefined) {
    const extraKey = (legs?: { origin?: string; destination?: string; date?: string }[]) =>
      (legs ?? []).map((l) => `${l.origin ?? ''}|${l.destination ?? ''}|${l.date ?? ''}`).join(';');
    if (extraKey(cached.extraLegs) !== extraKey(expected.extraLegs)) return false;
  }
  return true;
}

export type SearchSessionPageOpts = { offset?: number; limit?: number };

/** Get session status and results. Uses memory + localStorage cache for COMPLETE snapshots (first page only). */
export async function getSearchSessionResults(
  sessionId: string,
  paramsMatchExpected?: Partial<CreateSearchSessionRequest> | null,
  page?: SearchSessionPageOpts
): Promise<SearchSessionResultsResponse> {
  if ((page?.offset ?? 0) > 0) {
    return fetchFresh(sessionId, page);
  }
  ensureLegacyPurge();
  const now = Date.now();

  const memHit = resultsCache.get(sessionId);
  if (memHit && now - memHit.at < getRuntimeConfig().resultsCacheTtlMs) {
    if (!isTrustedTimeSchema(memHit.data)) {
      resultsCache.delete(sessionId);
    } else if (!searchParamsMatch(memHit.data.session?.params, paramsMatchExpected)) {
      return await fetchFresh(sessionId);
    } else if (isEmptyCompleteSession(memHit.data)) {
      return await fetchFresh(sessionId);
    } else if (isIncompleteSession(memHit.data)) {
      return await fetchFresh(sessionId);
    } else {
      return memHit.data;
    }
  }

  const storageHit = getFromStorage(sessionId);
  if (storageHit) {
    if (!searchParamsMatch(storageHit.session?.params, paramsMatchExpected)) return await fetchFresh(sessionId);
    if (isEmptyCompleteSession(storageHit)) return await fetchFresh(sessionId);
    if (isIncompleteSession(storageHit)) return await fetchFresh(sessionId);
    resultsCache.set(sessionId, { data: storageHit, at: now });
    return storageHit;
  }

  return fetchFresh(sessionId);
}

function isEmptyCompleteSession(data: SearchSessionResultsResponse): boolean {
  return data.session?.status === 'COMPLETE' && (data.results?.length ?? 0) === 0;
}

function isIncompleteSession(data: SearchSessionResultsResponse): boolean {
  const st = data.session?.status;
  return st === 'PARTIAL' || st === 'PENDING';
}

/** Drop cached snapshots for a session (e.g. before re-searching an empty session). */
export function invalidateSearchSessionResultsCache(sessionId: string): void {
  resultsCache.delete(sessionId);
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.removeItem(STORAGE_PREFIX + sessionId);
  } catch {}
}

async function fetchFresh(
  sessionId: string,
  page?: SearchSessionPageOpts
): Promise<SearchSessionResultsResponse> {
  const qs = new URLSearchParams();
  if (page?.offset != null) qs.set('offset', String(page.offset));
  if (page?.limit != null) qs.set('limit', String(page.limit));
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const data = await apiGet<SearchSessionResultsResponse>(`${SESSIONS_PATH}/${sessionId}${suffix}`);
  if ((page?.offset ?? 0) === 0) {
    resultsCache.set(sessionId, { data, at: Date.now() });
    if (data.session?.status === 'COMPLETE') {
      setToStorage(sessionId, data);
    }
  }
  return data;
}
