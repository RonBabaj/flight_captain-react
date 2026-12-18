import { apiRequest } from './client';
import type { FlightOption } from '../types';
import type { SearchFilters } from '../store/searchStore';
import type { CreateSearchSessionRequest } from '../types';

function authHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

export type AccountProfile = {
  email: string;
  displayName: string;
  homeAirport: string;
  role: string;
};

export type SavedFilters = {
  adults: number;
  children: number;
  infants: number;
  cabinClass: CreateSearchSessionRequest['cabinClass'];
  filters?: Partial<SearchFilters> | Record<string, unknown>;
};

export type SavedFlight = {
  id: number;
  fingerprint: string;
  origin?: string;
  destination?: string;
  departureDate?: string;
  returnDate?: string;
  priceAmount?: number;
  priceCurrency?: string;
  summary?: string;
  snapshot: FlightOption | Record<string, unknown>;
  createdAt: number;
};

export async function fetchAccountProfile(token: string): Promise<AccountProfile> {
  return apiRequest<AccountProfile>('/api/account/profile', {
    method: 'GET',
    headers: authHeaders(token),
    timeoutMs: 15_000,
  });
}

export async function updateAccountProfile(
  token: string,
  patch: { displayName?: string; homeAirport?: string },
): Promise<AccountProfile> {
  return apiRequest<AccountProfile>('/api/account/profile', {
    method: 'PATCH',
    headers: authHeaders(token),
    body: JSON.stringify(patch),
    timeoutMs: 15_000,
  });
}

export async function fetchSavedFilters(token: string): Promise<SavedFilters> {
  return apiRequest<SavedFilters>('/api/account/saved-filters', {
    method: 'GET',
    headers: authHeaders(token),
    timeoutMs: 15_000,
  });
}

export async function putSavedFilters(token: string, defaults: SavedFilters): Promise<SavedFilters> {
  return apiRequest<SavedFilters>('/api/account/saved-filters', {
    method: 'PUT',
    headers: authHeaders(token),
    body: JSON.stringify(defaults),
    timeoutMs: 15_000,
  });
}

export async function fetchSavedFlights(token: string): Promise<SavedFlight[]> {
  const res = await apiRequest<{ flights: SavedFlight[] }>('/api/account/saved-flights', {
    method: 'GET',
    headers: authHeaders(token),
    timeoutMs: 15_000,
  });
  return res.flights ?? [];
}

export type SaveFlightPayload = {
  fingerprint?: string;
  origin?: string;
  destination?: string;
  departureDate?: string;
  returnDate?: string;
  summary?: string;
  priceAmount?: number;
  priceCurrency?: string;
  snapshot: FlightOption;
};

export function flightFingerprint(option: FlightOption): string {
  return (
    option.canonicalFingerprint ||
    option.itineraryFingerprint ||
    option.id ||
    ''
  );
}

export async function saveFlight(token: string, payload: SaveFlightPayload): Promise<{ id: number; fingerprint: string }> {
  const fp = payload.fingerprint || flightFingerprint(payload.snapshot);
  return apiRequest<{ ok: boolean; id: number; fingerprint: string }>('/api/account/saved-flights', {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({ ...payload, fingerprint: fp }),
    timeoutMs: 15_000,
  });
}

export async function deleteSavedFlight(
  token: string,
  opts: { id?: number; fingerprint?: string },
): Promise<void> {
  const q = new URLSearchParams();
  if (opts.id != null) q.set('id', String(opts.id));
  if (opts.fingerprint) q.set('fingerprint', opts.fingerprint);
  await apiRequest<{ ok: boolean }>(`/api/account/saved-flights?${q.toString()}`, {
    method: 'DELETE',
    headers: authHeaders(token),
    timeoutMs: 15_000,
  });
}
