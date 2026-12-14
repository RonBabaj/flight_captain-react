'use strict';

/**
 * Visible Fingerprint interstitial only.
 * The `_fs-ch` script tag stays in the document after the challenge passes, so
 * a script-src check never goes false and a results navigation used to fire
 * mid-challenge (search XHR never starts).
 */
function softChallengeVisible({ text = '', frames = [] } = {}) {
  if (/verifying your browser|checking your browser|just a moment/i.test(String(text || ''))) {
    return true;
  }
  return (frames || []).some(
    (f) => /_fs-ch/i.test(String((f && f.src) || '')) && !!(f && f.visible),
  );
}

module.exports = { softChallengeVisible };
