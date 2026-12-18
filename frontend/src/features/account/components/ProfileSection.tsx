import React, { useCallback, useEffect, useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, ActivityIndicator } from 'react-native';
import { useTheme } from '../../../theme/ThemeContext';
import { useLocale } from '../../../context/LocaleContext';
import { useAuth } from '../../../context/AuthContext';
import { ClearableTextInput } from '../../../components/ClearableTextInput';
import { SettingsSection } from '../../settings/components/SettingsSection';
import { fetchAccountProfile, updateAccountProfile } from '../../../api/account';

export function ProfileSection() {
  const { theme } = useTheme();
  const { t } = useLocale();
  const { token } = useAuth();
  const [displayName, setDisplayName] = useState('');
  const [homeAirport, setHomeAirport] = useState('');
  const [email, setEmail] = useState('');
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
        const p = await fetchAccountProfile(token);
        if (cancelled) return;
        setEmail(p.email);
        setDisplayName(p.displayName ?? '');
        setHomeAirport(p.homeAirport ?? '');
      } catch {
        if (!cancelled) setError(t('account_profile_load_error'));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [token, t]);

  const handleSave = useCallback(async () => {
    if (!token) return;
    setSaving(true);
    setError(null);
    setMessage(null);
    try {
      const p = await updateAccountProfile(token, {
        displayName: displayName.trim(),
        homeAirport: homeAirport.trim().toUpperCase(),
      });
      setDisplayName(p.displayName ?? '');
      setHomeAirport(p.homeAirport ?? '');
      setMessage(t('account_profile_saved'));
    } catch {
      setError(t('account_profile_save_error'));
    } finally {
      setSaving(false);
    }
  }, [token, displayName, homeAirport, t]);

  return (
    <SettingsSection
      icon="person-outline"
      title={t('settings_profile_title')}
      subtitle={t('settings_profile_subtitle')}
    >
      {loading ? (
        <ActivityIndicator color={theme.primary} />
      ) : (
        <View style={styles.form}>
          <Text style={[styles.label, { color: theme.textMuted }]}>{t('auth_email_label')}</Text>
          <Text style={[styles.email, { color: theme.text }]}>{email}</Text>

          <Text style={[styles.label, { color: theme.textMuted }]}>{t('account_display_name_label')}</Text>
          <ClearableTextInput
            style={[styles.input, { color: theme.text, borderColor: theme.cardBorder, backgroundColor: theme.screenBg }]}
            containerStyle={styles.inputContainer}
            value={displayName}
            onChangeText={setDisplayName}
            placeholder={t('account_display_name_placeholder')}
            placeholderTextColor={theme.textMuted}
            autoCapitalize="words"
          />

          <Text style={[styles.label, { color: theme.textMuted }]}>{t('account_home_airport_label')}</Text>
          <ClearableTextInput
            style={[styles.input, { color: theme.text, borderColor: theme.cardBorder, backgroundColor: theme.screenBg }]}
            containerStyle={styles.inputContainer}
            value={homeAirport}
            onChangeText={(v) => setHomeAirport(v.toUpperCase().slice(0, 3))}
            placeholder={t('account_home_airport_placeholder')}
            placeholderTextColor={theme.textMuted}
            autoCapitalize="characters"
            maxLength={3}
          />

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
  form: { gap: 8 },
  label: { fontSize: 12, fontWeight: '600', marginTop: 4 },
  email: { fontSize: 15, fontWeight: '600', marginBottom: 4 },
  inputContainer: { width: '100%' },
  input: {
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 15,
  },
  saveBtn: {
    marginTop: 8,
    paddingVertical: 12,
    alignItems: 'center',
  },
  saveBtnText: { fontWeight: '700', fontSize: 15 },
});
