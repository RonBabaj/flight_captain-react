import React, { useCallback, useEffect, useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, ActivityIndicator } from 'react-native';
import { useTheme } from '../../../theme/ThemeContext';
import { useLocale } from '../../../context/LocaleContext';
import { useAuth } from '../../../context/AuthContext';
import { SettingsSection } from '../../settings/components/SettingsSection';
import { fetchSavedFilters, putSavedFilters, type SavedFilters } from '../../../api/account';
import type { CreateSearchSessionRequest } from '../../../types';

const CABINS: Array<CreateSearchSessionRequest['cabinClass']> = [
  'ECONOMY',
  'PREMIUM_ECONOMY',
  'BUSINESS',
  'FIRST',
];

function cabinLabel(t: (k: string) => string, c: string) {
  switch (c) {
    case 'PREMIUM_ECONOMY':
      return t('cabin_premium_economy');
    case 'BUSINESS':
      return t('cabin_business');
    case 'FIRST':
      return t('cabin_first');
    default:
      return t('cabin_economy');
  }
}

function Stepper({
  label,
  value,
  onChange,
  min,
  max,
}: {
  label: string;
  value: number;
  onChange: (n: number) => void;
  min: number;
  max: number;
}) {
  const { theme } = useTheme();
  return (
    <View style={styles.stepperRow}>
      <Text style={[styles.stepperLabel, { color: theme.text }]}>{label}</Text>
      <View style={styles.stepperControls}>
        <TouchableOpacity
          style={[styles.stepBtn, { borderColor: theme.cardBorder }]}
          onPress={() => onChange(Math.max(min, value - 1))}
          disabled={value <= min}
        >
          <Text style={{ color: theme.text, fontWeight: '700' }}>−</Text>
        </TouchableOpacity>
        <Text style={[styles.stepValue, { color: theme.text }]}>{value}</Text>
        <TouchableOpacity
          style={[styles.stepBtn, { borderColor: theme.cardBorder }]}
          onPress={() => onChange(Math.min(max, value + 1))}
          disabled={value >= max}
        >
          <Text style={{ color: theme.text, fontWeight: '700' }}>+</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

export function SavedFiltersSection() {
  const { theme } = useTheme();
  const { t } = useLocale();
  const { token } = useAuth();
  const [data, setData] = useState<SavedFilters>({
    adults: 1,
    children: 0,
    infants: 0,
    cabinClass: 'ECONOMY',
    filters: {},
  });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!token) {
        setLoading(false);
        return;
      }
      try {
        const d = await fetchSavedFilters(token);
        if (cancelled) return;
        setData({
          adults: d.adults ?? 1,
          children: d.children ?? 0,
          infants: d.infants ?? 0,
          cabinClass: d.cabinClass || 'ECONOMY',
          filters: d.filters ?? {},
        });
      } catch {
        if (!cancelled) setError(t('account_saved_filters_load_error'));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [token, t]);

  const maxStops = (data.filters as { maxStops?: number | null } | undefined)?.maxStops ?? null;

  const setMaxStops = (max: number | null) => {
    setData((prev) => ({
      ...prev,
      filters: { ...(prev.filters ?? {}), maxStops: max },
    }));
  };

  const handleSave = useCallback(async () => {
    if (!token) return;
    setSaving(true);
    setError(null);
    setMessage(null);
    try {
      const saved = await putSavedFilters(token, data);
      setData(saved);
      setMessage(t('account_saved_filters_saved'));
    } catch {
      setError(t('account_saved_filters_save_error'));
    } finally {
      setSaving(false);
    }
  }, [token, data, t]);

  return (
    <SettingsSection
      icon="options-outline"
      title={t('settings_saved_filters_title')}
      subtitle={t('settings_saved_filters_subtitle')}
    >
      {loading ? (
        <ActivityIndicator color={theme.primary} />
      ) : (
        <View style={styles.form}>
          <Stepper
            label={t('adults_label')}
            value={data.adults}
            min={1}
            max={9}
            onChange={(adults) => setData((p) => ({ ...p, adults }))}
          />
          <Stepper
            label={t('children_label')}
            value={data.children}
            min={0}
            max={8}
            onChange={(children) => setData((p) => ({ ...p, children }))}
          />
          <Stepper
            label={t('infants_label')}
            value={data.infants}
            min={0}
            max={Math.min(4, data.adults)}
            onChange={(infants) => setData((p) => ({ ...p, infants }))}
          />

          <Text style={[styles.label, { color: theme.textMuted }]}>{t('cabin_class')}</Text>
          <View style={styles.chipRow}>
            {CABINS.map((c) => {
              const active = data.cabinClass === c;
              return (
                <TouchableOpacity
                  key={c}
                  style={[
                    styles.chip,
                    {
                      borderColor: active ? theme.primary : theme.cardBorder,
                      backgroundColor: active ? theme.primary + '18' : theme.screenBg,
                    },
                  ]}
                  onPress={() => setData((p) => ({ ...p, cabinClass: c }))}
                >
                  <Text style={{ color: active ? theme.primary : theme.text, fontWeight: '600', fontSize: 13 }}>
                    {cabinLabel(t, c!)}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>

          <Text style={[styles.label, { color: theme.textMuted }]}>{t('stops_section')}</Text>
          <View style={styles.chipRow}>
            {([null, 0, 1, 2] as const).map((max) => {
              const active = maxStops === max;
              const label =
                max === null ? t('filter_any') : max === 0 ? t('direct') : max === 1 ? t('stops_1') : t('stops_2_plus');
              return (
                <TouchableOpacity
                  key={String(max)}
                  style={[
                    styles.chip,
                    {
                      borderColor: active ? theme.primary : theme.cardBorder,
                      backgroundColor: active ? theme.primary + '18' : theme.screenBg,
                    },
                  ]}
                  onPress={() => setMaxStops(max)}
                >
                  <Text style={{ color: active ? theme.primary : theme.text, fontWeight: '600', fontSize: 13 }}>
                    {label}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>

          <Text style={[styles.hint, { color: theme.textMuted }]}>{t('account_saved_filters_hint')}</Text>

          {error ? <Text style={{ color: theme.error }}>{error}</Text> : null}
          {message ? <Text style={{ color: theme.primary }}>{message}</Text> : null}

          <TouchableOpacity
            style={[styles.saveBtn, { backgroundColor: theme.buttonBg, borderRadius: theme.radiusMd }]}
            onPress={handleSave}
            disabled={saving}
          >
            {saving ? (
              <ActivityIndicator color={theme.buttonText} />
            ) : (
              <Text style={[styles.saveBtnText, { color: theme.buttonText }]}>{t('common_save')}</Text>
            )}
          </TouchableOpacity>
        </View>
      )}
    </SettingsSection>
  );
}

const styles = StyleSheet.create({
  form: { gap: 10 },
  label: { fontSize: 12, fontWeight: '600', marginTop: 4 },
  hint: { fontSize: 12, lineHeight: 16 },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: {
    borderWidth: 1,
    borderRadius: 999,
    paddingVertical: 8,
    paddingHorizontal: 12,
  },
  stepperRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  stepperLabel: { fontSize: 14, fontWeight: '600' },
  stepperControls: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  stepBtn: {
    width: 32,
    height: 32,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepValue: { minWidth: 20, textAlign: 'center', fontWeight: '700' },
  saveBtn: {
    marginTop: 4,
    paddingVertical: 12,
    alignItems: 'center',
  },
  saveBtnText: { fontWeight: '700', fontSize: 15 },
});
