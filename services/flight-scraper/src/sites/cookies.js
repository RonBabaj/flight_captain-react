'use strict';

const ACCEPT_SELECTORS = [
  '[data-test="CookiesPopup-Accept"]',
  '#onetrust-accept-btn-handler',
  '[id*="accept" i][role="button"]',
  'button[aria-label*="Accept" i]',
  'button[aria-label*="Accepter" i]',
  '[class*="ConsentBanner"] button',
  '#modal-container [class*="ConsentBanner"] button',
];
// Any button inside a known consent dialog, only when no accept button matched.
const DIALOG_SELECTORS = [
  '[data-testid="cookie-policy-manage-dialog"] button',
  '[data-test="CookiesPopup"] button',
];

/**
 * Best-effort dismiss cookie / privacy overlays so search UI can load.
 * Finds the button in one page round trip; probing selectors one by one cost ~5s per load.
 * FR Skyscanner shows ConsentBanner_consent-banner which blocks Voir/Select clicks → partners=0.
 */
async function dismissCookieBanners(page) {
  for (let round = 0; round < 3; round++) {
    let handle;
    try {
      handle = await page.evaluateHandle(
        ([accept, dialog]) => {
          const visible = (el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
          };
          const first = (selectors) => {
            for (const sel of selectors) {
              const el = document.querySelector(sel);
              if (el && visible(el)) return el;
            }
            return null;
          };
          const label =
            /^(accept|accepter|j['’]accepte|tout accepter|accept all|i agree|agree|ok|got it|compris)\b/i;
          const byLabel = () => {
            for (const el of document.querySelectorAll('button, [role="button"]')) {
              if (visible(el) && label.test((el.textContent || '').trim())) return el;
            }
            return null;
          };
          // Prefer primary CTA inside consent banner when multiple buttons exist.
          const banner = document.querySelector(
            '[class*="ConsentBanner"], #modal-container [class*="consent" i]',
          );
          if (banner) {
            const btns = [...banner.querySelectorAll('button, [role="button"]')].filter(visible);
            const preferred = btns.find((b) => label.test((b.textContent || '').trim()));
            if (preferred) return preferred;
            if (btns.length) return btns[btns.length - 1];
          }
          return first(accept) || byLabel() || first(dialog);
        },
        [ACCEPT_SELECTORS, DIALOG_SELECTORS],
      );
      const el = handle.asElement();
      if (!el) return;
      await el.click({ timeout: 3000, force: true });
      await page.waitForTimeout(600);
    } catch {
      return;
    } finally {
      if (handle) await handle.dispose().catch(() => {});
    }
  }
}

module.exports = { dismissCookieBanners };
