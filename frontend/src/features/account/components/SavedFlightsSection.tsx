import React, { useCallback, useEffect, useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, ActivityIndicator } from 'react-native';
import { useTheme } from '../../../theme/ThemeContext';
import { useLocale } from '../../../context/LocaleContext';
import { useAuth } from '../../../context/AuthContext';
import { SettingsSection } from '../../settings/components/SettingsSection';
import {
  deleteSavedFlight,
  fetchSavedFlights,
  type SavedFlight,
} from '../../../api/account';
import { buildSearchString } from '../../../hooks/useSearchParams';
import { openUrlInNewTab } from '../../../utils/openUrl';
import { getCurrencySymbol } from '../../../utils/exchangeRates';

export function SavedFlightsSection() {
  const { theme } = useTheme();
  const { t, currency } = useLocale();
  const { token } = useAuth();
  const [flights, setFlights] = useState<SavedFlight[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);

  const reload = useCallback(async () => {
    if (!token) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const list = await fetchSavedFlights(token);
      setFlights(list);
    } catch {
      setError(t('account_saved_flights_load_error'));
    } finally {
      setLoading(false);
    }
  }, [token, t]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const handleRemove = async (flight: SavedFlight) => {
    if (!token) return;
    setBusyId(flight.id);
    try {
      await deleteSavedFlight(token, { id: flight.id });
      setFlights((prev) => prev.filter((f) => f.id !== flight.id));
    } catch {
      setError(t('account_saved_flights_remove_error'));
    } finally {
      setBusyId(null);
    }
  };

  const handleOpen = (flight: SavedFlight) => {
    if (!flight.origin || !flight.destination || !flight.departureDate) return;
    const q = buildSearchString({
      origin: flight.origin,
      destination: flight.destination,
      departureDate: flight.departureDate,
      returnDate: flight.returnDate || undefined,
      currency,
    });
    const origin =
      typeof window !== 'undefined' && window.location?.origin
        ? window.location.origin
        : 'https://fly-fix.com';
    void openUrlInNewTab(`${origin}/search/results?${q}`);
  };

  return (
    <SettingsSection
      icon="heart-outline"
      title={t('settings_favorites_title')}
      subtitle={t('settings_favorites_subtitle')}
    >
      {loading ? (
        <ActivityIndicator color={theme.primary} />
      ) : flights.length === 0 ? (
        <Text style={[styles.empty, { color: theme.textMuted }]}>{t('account_saved_flights_empty')}</Text>
      ) : (
        <View style={styles.list}>
          {flights.map((flight) => {
            const route =
              flight.summary ||
              (flight.origin && flight.destination
                ? `${flight.origin} → ${flight.destination}`
                : t('account_saved_flight_untitled'));
            const dates = [flight.departureDate, flight.returnDate].filter(Boolean).join(' · ');
            const price =
              flight.priceAmount != null
                ? `${getCurrencySymbol(flight.priceCurrency || currency)} ${Math.round(flight.priceAmount)}`
                : null;
            return (
              <View
                key={flight.id}
                style={[styles.row, { borderColor: theme.cardBorder, backgroundColor: theme.screenBg }]}
              >
                <View style={styles.rowMain}>
                  <Text style={[styles.route, { color: theme.text }]}>{route}</Text>
                  {dates ? <Text style={[styles.meta, { color: theme.textMuted }]}>{dates}</Text> : null}
                  {price ? <Text style={[styles.price, { color: theme.price }]}>{price}</Text> : null}
                </View>
                <View style={styles.actions}>
                  {flight.origin && flight.destination && flight.departureDate ? (
                    <TouchableOpacity onPress={() => handleOpen(flight)} style={styles.linkBtn}>
                      <Text style={{ color: theme.primary, fontWeight: '600' }}>{t('account_saved_flights_open')}</Text>
                    </TouchableOpacity>
                  ) : null}
                  <TouchableOpacity
                    onPress={() => handleRemove(flight)}
                    disabled={busyId === flight.id}
                    style={styles.linkBtn}
                  >
                    <Text style={{ color: theme.error, fontWeight: '600' }}>
                      {busyId === flight.id ? '…' : t('account_saved_flights_remove')}
                    </Text>
                  </TouchableOpacity>
                </View>
              </View>
            );
          })}
        </View>
      )}
      {error ? <Text style={{ color: theme.error, marginTop: 8 }}>{error}</Text> : null}
    </SettingsSection>
  );
}

const styles = StyleSheet.create({
  empty: { fontSize: 14, lineHeight: 20, textAlign: 'center', paddingVertical: 12 },
  list: { gap: 10 },
  row: {
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    gap: 8,
  },
  rowMain: { gap: 4 },
  route: { fontSize: 15, fontWeight: '700' },
  meta: { fontSize: 13 },
  price: { fontSize: 14, fontWeight: '700' },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  linkBtn: { paddingVertical: 4 },
});
