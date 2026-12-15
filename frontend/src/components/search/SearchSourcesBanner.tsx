import React, { useMemo } from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { useTheme } from '../../theme/ThemeContext';
import { useLocale } from '../../context/LocaleContext';
import { AppIcon } from '../AppIcon';
import type { ProviderSearchStats, ProviderSiteStat } from '../../types';

function formatRelativeAge(ms: number | undefined): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return '';
  const ageSec = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (ageSec < 60) return `${ageSec}s ago`;
  const ageMin = Math.round(ageSec / 60);
  if (ageMin < 60) return `${ageMin}m ago`;
  const ageHr = Math.round(ageMin / 60);
  return `${ageHr}h ago`;
}

function formatSkyGovernorStatus(site: ProviderSiteStat): string | null {
  const status = (site.status || '').toLowerCase();
  if (!status) return null;
  const last = formatRelativeAge(site.lastUpdatedAt || site.fetchedAt);
  const waitSec =
    site.waitMs && site.waitMs > 0 ? Math.ceil(site.waitMs / 1000) : 0;
  if (status === 'cached' || status === 'stale') {
    const n = site.results ?? 0;
    if (last) return `${status}: ${n} offers, last updated ${last}`;
    return `${status}: ${n} offers`;
  }
  if (status === 'cold_chrome') {
    if (waitSec > 0) return `warming up — next update ~${waitSec}s`;
    return 'warming up after Chrome restart';
  }
  if (status === 'paced' || status === 'queued' || status === 'quiet') {
    if (last && (site.results ?? 0) > 0) {
      return `updating (${status}), last updated ${last}`;
    }
    if (waitSec > 0) return `queued — next update ~${waitSec}s`;
    return 'queued — updating soon';
  }
  return null;
}

/** User-visible slice of backend providerStats.error (ops detail without VPS jargon). */
function formatProviderError(raw: string): string {
  let s = raw.trim();
  if (!s) return '';
  const lower = s.toLowerCase();
  // Hold / cold_chrome recovery must win over captcha wording — never show
  // "bot protection" while Sky is warming after a Chrome restart.
  if (
    /\bcold_chrome\b/.test(lower) ||
    lower.includes('hold recovering') ||
    lower.includes('refused_post_restart_quarantine') ||
    lower.includes('post_restart') ||
    lower.includes('refused_untouched_home') ||
    lower.includes('refused_unreloaded_home') ||
    lower.includes('refused_cold_chrome') ||
    lower.includes('refused_fresh_park')
  ) {
    const wait = lower.match(/~(\d+)s/);
    if (wait) return `warming up — next update ~${wait[1]}s`;
    return 'warming up after Chrome restart';
  }
  // Combined multisite "no offers (kiwi:…; skyscanner: perimeterx…)" — keep
  // per-site wording instead of labeling the whole chip as bot protection.
  s = s.replace(/^multisite scraper:\s*/i, '');
  const noOffers = s.match(/no offers \((.+)\)$/i);
  if (noOffers) {
    const inner = noOffers[1]
      .replace(/skyscanner:/gi, 'Skyscanner')
      .replace(/kiwi:/gi, 'Kiwi');
    const parts = inner.split(/\s*;\s*/).map((p) => {
      const low = p.toLowerCase();
      if (low.includes('perimeterx') || low.includes('captcha')) {
        const who = /^skyscanner/i.test(p) ? 'Skyscanner' : /^kiwi/i.test(p) ? 'Kiwi' : '';
        return who ? `${who}: blocked by bot protection` : 'blocked by bot protection';
      }
      if (/no offers|0 offers|empty/i.test(p) || /:\s*0\b/.test(p)) {
        return p.replace(/:\s*.*/i, ': no offers for this route');
      }
      return p.slice(0, 80);
    });
    return parts.join(' · ').slice(0, 160);
  }
  if (lower.includes('perimeterx') || lower.includes('captcha')) {
    return 'blocked by bot protection';
  }
  if (/\b(paced|queued|quiet)\b/.test(lower)) {
    const wait = lower.match(/~(\d+)s/);
    if (wait) return `queued — next update ~${wait[1]}s`;
    return 'queued — updating soon';
  }
  if (lower.includes('price calendar') || lower.includes('dates stripped')) {
    return 'dates not accepted (calendar)';
  }
  if (lower.includes('past departure')) {
    return 'departure date is in the past';
  }
  if (lower.includes('site time budget')) return 'timed out';
  if (lower.includes('context deadline')) return 'timed out';
  if (
    lower.includes('aborted due to timeout') ||
    lower.includes('the operation was aborted') ||
    lower.includes('timeouterror') ||
    /\bmcp:\s*timed out\b/.test(lower) ||
    /\btimed out\b/.test(lower)
  ) {
    return 'timed out';
  }
  // Ship / compose recreate of flight-scraper — never show raw Post "…": EOF.
  if (
    lower.includes('multisite scraper request') ||
    lower.includes('connection refused') ||
    lower.includes('connection reset') ||
    /:\s*eof\b/.test(lower) ||
    lower.endsWith('eof') ||
    lower.includes('broken pipe') ||
    (lower.includes('post "') && lower.includes('flight-scraper'))
  ) {
    return 'temporarily unavailable (restarting)';
  }
  if (lower.includes('gf2_empty_upstream')) return 'no Google Flights offers for this route';
  if (/^no offers\b/i.test(s) || /no offers parsed/i.test(s)) {
    return 'no offers for this route';
  }
  // Strip noisy MCP prefixes once known cases are mapped.
  s = s.replace(/^world airfares mcp:\s*/i, '').replace(/^kiwi mcp:\s*/i, '');
  return s.length > 120 ? `${s.slice(0, 117)}…` : s;
}

function isSkyGovernorInformational(site: ProviderSiteStat): boolean {
  const status = (site.status || '').toLowerCase();
  return (
    status === 'paced' ||
    status === 'queued' ||
    status === 'quiet' ||
    status === 'cold_chrome' ||
    status === 'cached' ||
    status === 'stale'
  );
}

function labelForProvider(provider: string, t: (key: string) => string): string {
  const p = provider.toLowerCase();
  if (p === 'googleflights2' || p === 'gf2') return t('source_googleflights2');
  if (p === 'multisite') return t('source_multisite');
  if (p === 'kiwi') return t('source_kiwi');
  if (p === 'skyscanner') return t('source_skyscanner');
  if (p === 'worldairfares' || p === 'world_airfares' || p === 'world-airfares') {
    return t('source_worldairfares');
  }
  return provider;
}

function hasSiteDegradation(siteStats: ProviderSiteStat[] | undefined): boolean {
  if (!siteStats?.length) return false;
  const hasSuccess = siteStats.some(
    (s) => (s.results ?? 0) > 0 && !s.error?.trim() && !isSkyGovernorInformational(s),
  );
  const hasFailure = siteStats.some((s) => {
    if (isSkyGovernorInformational(s)) return false;
    return !!s.error?.trim() || (s.results ?? 0) === 0;
  });
  const hasGovernorInfo = siteStats.some((s) => isSkyGovernorInformational(s));
  // Show banner when Sky is paced/cached even if Kiwi succeeded (honesty, not failure).
  return (hasSuccess && hasFailure) || hasGovernorInfo;
}

function summarizeSiteStats(siteStats: ProviderSiteStat[], t: (key: string) => string): string {
  return siteStats
    .map((s) => {
      const label = labelForProvider(s.provider, t);
      const gov = formatSkyGovernorStatus(s);
      if (gov) return `${label}: ${gov}`;
      const err = s.error?.trim();
      if (err) return `${label}: ${formatProviderError(err)}`;
      return `${label}: ${s.results}`;
    })
    .join(' · ');
}

type ProviderChip = {
  id: string;
  label: string;
  tone: 'ok' | 'warn' | 'fail';
  line: string;
};

function siteToChip(site: ProviderSiteStat, t: (key: string) => string): ProviderChip {
  const label = labelForProvider(site.provider, t);
  const gov = formatSkyGovernorStatus(site);
  if (gov) {
    return { id: site.provider, label, tone: 'warn', line: gov };
  }
  const err = site.error?.trim();
  if (err) {
    return {
      id: site.provider,
      label,
      tone: 'fail',
      line: formatProviderError(err) || t('search_source_failed'),
    };
  }
  if ((site.results ?? 0) > 0) {
    return { id: site.provider, label, tone: 'ok', line: String(site.results) };
  }
  const note = site.note?.trim() ? formatProviderError(site.note) : '';
  return {
    id: site.provider,
    label,
    tone: 'warn',
    line: note || t('search_source_failed'),
  };
}

function providerChips(stats: ProviderSearchStats[], t: (key: string) => string): ProviderChip[] {
  const chips: ProviderChip[] = [];
  for (const s of stats) {
    // Expand multisite into one chip per OTA — avoids a single merged
    // "Kiwi + World Airfares" chip when only one source failed.
    if (s.provider === 'multisite' && s.siteStats?.length) {
      for (const site of s.siteStats) {
        chips.push(siteToChip(site, t));
      }
      continue;
    }
    const label = labelForProvider(s.provider, t);
    // Prefer per-site lines when present — a top-level multisite error like
    // "…perimeterx captcha" otherwise collapses to "Kiwi + Skyscanner blocked by
    // bot protection" even when Kiwi only returned an empty route.
    if (hasSiteDegradation(s.siteStats)) {
      chips.push({
        id: s.provider,
        label,
        tone: 'warn',
        line: summarizeSiteStats(s.siteStats!, t),
      });
      continue;
    }
    if (s.error?.trim()) {
      const detail = formatProviderError(s.error);
      chips.push({
        id: s.provider,
        label,
        tone: 'fail',
        line: detail || t('search_source_failed'),
      });
      continue;
    }
    if ((s.results ?? 0) > 0) {
      chips.push({
        id: s.provider,
        label,
        tone: 'ok',
        line: String(s.results),
      });
      continue;
    }
    const note = s.note?.trim() ? formatProviderError(s.note) : '';
    chips.push({
      id: s.provider,
      label,
      tone: 'warn',
      line: note || t('search_source_failed'),
    });
  }
  return chips;
}

interface SearchSourcesBannerProps {
  stats: ProviderSearchStats[] | null | undefined;
  loadedCount: number;
  totalCount?: number;
}

/** Compact provider status on results — warnings in a small card; pagination count stays inline. */
export function SearchSourcesBanner({
  stats,
  loadedCount,
  totalCount,
}: SearchSourcesBannerProps) {
  const { theme } = useTheme();
  const { t } = useLocale();

  const meta = useMemo(() => {
    if (!stats?.length) return null;
    const multisite = stats.find((s) => s.provider === 'multisite');
    const gf2 = stats.find((s) => s.provider === 'googleflights2');
    const gf2Only = !!(gf2 && gf2.results > 0 && multisite && multisite.results === 0);
    const otaFailed = !!(multisite?.error && multisite.results === 0);
    const partialSourceFailure = stats.some((s) => hasSiteDegradation(s.siteStats));
    return {
      chips: providerChips(stats, t),
      gf2Only,
      otaFailed,
      partialSourceFailure,
    };
  }, [stats, t]);

  if (!meta) return null;

  const hasProviderErrors = stats?.some((s) => Boolean(s.error?.trim())) ?? false;
  const showWarning = (meta.gf2Only && meta.otaFailed) || hasProviderErrors || meta.partialSourceFailure;
  const showPaginationHint =
    !showWarning && totalCount != null && totalCount > loadedCount && loadedCount > 0;

  if (!showWarning && !showPaginationHint) return null;

  const countLabel =
    showPaginationHint
      ? t('results_loaded_of_total')
          .replace('{loaded}', String(loadedCount))
          .replace('{total}', String(totalCount))
      : t('results_count').replace('{n}', String(loadedCount));

  if (showPaginationHint && !showWarning) {
    return (
      <Text
        style={[
          styles.inlineCount,
          { color: theme.textMuted, fontFamily: theme.fontBody, marginBottom: 8 },
        ]}
        accessibilityRole="text"
      >
        {countLabel}
      </Text>
    );
  }

  const warnBg = meta.gf2Only && meta.otaFailed ? theme.warningBg : theme.cardBg;

  return (
    <View
      style={[
        styles.wrap,
        {
          backgroundColor: warnBg,
          borderColor: hasProviderErrors ? theme.warning : theme.cardBorder,
        },
      ]}
      accessibilityRole="summary"
    >
      <View style={styles.headerRow}>
        {hasProviderErrors ? (
          <AppIcon name="alert-circle-outline" size={18} color={theme.warning} fallbackText="!" />
        ) : (
          <AppIcon name="information-circle-outline" size={18} color={theme.textMuted} fallbackText="i" />
        )}
        <Text style={[styles.count, { color: theme.text, fontFamily: theme.fontBody, flex: 1 }]} numberOfLines={2}>
          {countLabel}
        </Text>
      </View>

      <View style={styles.chipRow} accessibilityRole="text">
        {meta.chips.map((chip) => {
          const borderColor =
            chip.tone === 'fail' || chip.tone === 'warn' ? theme.warning : theme.cardBorder;
          const bg =
            chip.tone === 'fail'
              ? theme.warningBg
              : chip.tone === 'ok'
                ? theme.controlBg
                : theme.screenBg;
          const lineColor =
            chip.tone === 'fail' || chip.tone === 'warn' ? theme.warning : theme.textMuted;
          return (
            <View
              key={chip.id}
              style={[styles.chip, { backgroundColor: bg, borderColor }]}
            >
              <Text style={[styles.chipLabel, { color: theme.text, fontFamily: theme.fontBody }]} numberOfLines={1}>
                {chip.label}
              </Text>
              <Text style={[styles.chipLine, { color: lineColor, fontFamily: theme.fontBody }]} numberOfLines={2}>
                {chip.line}
              </Text>
            </View>
          );
        })}
      </View>

      {meta.gf2Only && meta.otaFailed ? (
        <Text style={[styles.warn, { color: theme.textMuted, fontFamily: theme.fontBody }]}>
          {t('search_ota_unavailable')}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    marginBottom: 10,
    paddingVertical: 10,
    paddingHorizontal: 12,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  headerRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  count: { fontSize: 13, fontWeight: '600', lineHeight: 18 },
  inlineCount: { fontSize: 12, fontWeight: '500', lineHeight: 16 },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: {
    minWidth: 108,
    maxWidth: '100%',
    flexGrow: 1,
    flexBasis: 108,
    paddingVertical: 6,
    paddingHorizontal: 8,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 2,
  },
  chipLabel: { fontSize: 11, fontWeight: '700', letterSpacing: 0.2 },
  chipLine: { fontSize: 11, lineHeight: 14, fontWeight: '500' },
  warn: { fontSize: 11, lineHeight: 15 },
});