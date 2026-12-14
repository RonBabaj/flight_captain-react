'use strict';

const { kiwiPlaceSlug } = require('./kiwiPlaces');

function kiwiSearchUrl(req) {
  const o = kiwiPlaceSlug(req.origin, { cityName: req.originCity, countryCode: req.originCountry });
  const d = kiwiPlaceSlug(req.destination, {
    cityName: req.destinationCity,
    countryCode: req.destinationCountry,
  });
  const dep = req.departureDate;
  const ret = req.returnDate || '';
  // Current Kiwi SPA ignores bare IATA path segments — needs city-country slugs + no-return.
  if (ret) {
    return `https://www.kiwi.com/en/search/results/${o}/${d}/${dep}/${ret}/`;
  }
  return `https://www.kiwi.com/en/search/results/${o}/${d}/${dep}/no-return/`;
}

function kiwiPathLooksCorrect(href, req) {
  const path = String(href || '').split('?')[0].toLowerCase();
  if (!/\/search\/results\//.test(path)) return false;
  const o = String(req.origin || '').toLowerCase();
  const d = String(req.destination || '').toLowerCase();
  // Accept either IATA or city slug presence (slug maps change; path still names the cities).
  const originCity = String(req.originCity || '').toLowerCase().replace(/[^a-z]+/g, '-');
  const destCity = String(req.destinationCity || '').toLowerCase().replace(/[^a-z]+/g, '-');
  const originOk =
    path.includes(`/${o}/`) ||
    (o === 'tlv' && path.includes('tel-aviv')) ||
    (originCity.length >= 4 && path.includes(originCity.slice(0, 6)));
  const destOk =
    path.includes(`/${d}/`) ||
    (d === 'prg' && path.includes('prague')) ||
    (destCity.length >= 4 && path.includes(destCity.slice(0, 6)));
  // Prefer mapped slugs when present.
  const mappedO = kiwiPlaceSlug(req.origin, { cityName: req.originCity, countryCode: req.originCountry });
  const mappedD = kiwiPlaceSlug(req.destination, {
    cityName: req.destinationCity,
    countryCode: req.destinationCountry,
  });
  if (path.includes(`/${mappedO}/`) && path.includes(`/${mappedD}/`)) return true;
  return !!(originOk && destOk);
}

/** Kiwi SPA bounced results → homepage search form (`/?origin=&destination=`). */
function kiwiHrefIsSearchForm(href) {
  const raw = String(href || '');
  if (/\/search\/results\//i.test(raw)) return false;
  return /kiwi\.com\/[^?]+\?[^#]*origin=/i.test(raw) || /[?&]destination=/i.test(raw);
}

module.exports = {
  kiwiSearchUrl,
  kiwiPathLooksCorrect,
  kiwiHrefIsSearchForm,
};
