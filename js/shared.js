/*
 * Plnty — shared logic used by both the page (app.js) and the service worker (sw.js).
 * Classic script (no modules) so the service worker can load it with importScripts().
 *
 * Data comes from OpenStreetMap via the Overpass API. Places are tagged by the
 * community with `diet:vegan=only|yes|limited|no`, which is what lets us tell
 * fully vegan places apart from places with vegan options — and notice when a
 * place stops offering vegan food or disappears from the map (closed).
 */
(function (global) {
  'use strict';

  const OVERPASS_ENDPOINTS = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  ];

  // Shop types we treat as "where to buy vegan groceries".
  const GROCERY_SHOPS = new Set([
    'supermarket', 'health_food', 'organic', 'convenience', 'greengrocer',
    'wholesale', 'deli', 'farm', 'frozen_food',
  ]);
  // Grocery types we list even if nobody has tagged their vegan range yet:
  // supermarkets virtually always stock plant milks, tofu, etc.
  const ALWAYS_LIST_SHOPS = new Set(['supermarket', 'health_food', 'organic']);

  const CATEGORY_LABELS = {
    restaurant: 'Restaurant', cafe: 'Café', fast_food: 'Fast food', bar: 'Bar',
    pub: 'Pub', ice_cream: 'Ice cream', food_court: 'Food court', bakery: 'Bakery',
    pastry: 'Pastry shop', confectionery: 'Sweets', supermarket: 'Supermarket',
    health_food: 'Health food store', organic: 'Organic store',
    convenience: 'Convenience store', greengrocer: 'Greengrocer', deli: 'Deli',
    farm: 'Farm shop', wholesale: 'Wholesale', frozen_food: 'Frozen food',
    juice_bar: 'Juice bar', coffee: 'Coffee shop', biergarten: 'Beer garden',
  };

  function buildQuery(lat, lon, radiusKm) {
    const r = Math.round(radiusKm * 1000);
    const a = `(around:${r},${lat.toFixed(5)},${lon.toFixed(5)})`;
    return `[out:json][timeout:30];
(
  nwr["diet:vegan"~"^(only|yes|limited|no)$"]${a};
  nwr["shop"~"^(supermarket|health_food|organic)$"]${a};
);
out center tags;`;
  }

  function veganLevel(diet) {
    if (diet === 'only') return 'only';
    if (diet === 'yes' || diet === 'limited') return 'options';
    if (diet === 'no') return 'none';
    return 'unknown';
  }

  function formatAddress(t) {
    const street = [t['addr:housenumber'], t['addr:street']].filter(Boolean).join(' ');
    const parts = [street || t['addr:place'], t['addr:city'] || t['addr:suburb']].filter(Boolean);
    return parts.join(', ') || t['addr:full'] || '';
  }

  function normalize(el) {
    const t = el.tags || {};
    const lat = el.lat ?? (el.center && el.center.lat);
    const lon = el.lon ?? (el.center && el.center.lon);
    if (lat == null || lon == null) return null;

    const shop = t.shop;
    const isGrocery = !!shop && GROCERY_SHOPS.has(shop);
    const vegan = veganLevel(t['diet:vegan']);
    if (isGrocery && vegan === 'unknown' && !ALWAYS_LIST_SHOPS.has(shop)) return null;
    if (!isGrocery && vegan === 'unknown') return null;

    const category = t.amenity || t.shop || t.craft || 'place';
    const name = t.name || t.brand || CATEGORY_LABELS[category] || 'Unnamed place';
    return {
      id: el.type[0] + el.id,
      osmType: el.type,
      osmId: el.id,
      name,
      lat, lon,
      kind: isGrocery ? 'grocery' : 'food',
      vegan,
      category,
      categoryLabel: CATEGORY_LABELS[category] || category.replace(/_/g, ' '),
      cuisine: (t.cuisine || '').split(';').map((c) => c.trim().replace(/_/g, ' ')).filter(Boolean),
      address: formatAddress(t),
      hours: t.opening_hours || '',
      website: t.website || t['contact:website'] || '',
      phone: t.phone || t['contact:phone'] || '',
      veganNote: t['diet:vegan:description'] || t['note:diet:vegan'] || '',
      organic: t.organic || '',
      vegetarian: t['diet:vegetarian'] || '',
      checkDate: t['check_date:diet:vegan'] || t.check_date || t.survey_date || '',
      brand: t.brand || '',
    };
  }

  async function fetchPlaces(lat, lon, radiusKm, { signal } = {}) {
    const body = 'data=' + encodeURIComponent(buildQuery(lat, lon, radiusKm));
    let lastErr;
    for (const url of OVERPASS_ENDPOINTS) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body,
          signal,
        });
        if (!res.ok) throw new Error(`Map data server answered ${res.status}`);
        const json = await res.json();
        const seen = new Set();
        const out = [];
        for (const el of json.elements || []) {
          const p = normalize(el);
          if (p && !seen.has(p.id)) { seen.add(p.id); out.push(p); }
        }
        return out;
      } catch (err) {
        if (err.name === 'AbortError') throw err;
        lastErr = err;
      }
    }
    throw lastErr || new Error('Could not reach map data servers');
  }

  function distanceKm(aLat, aLon, bLat, bLon) {
    const R = 6371;
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(bLat - aLat);
    const dLon = toRad(bLon - aLon);
    const h = Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  /* ---------- Tiny IndexedDB key/value store (usable from the service worker) ---------- */
  let dbPromise;
  function db() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open('plnty', 1);
        req.onupgradeneeded = () => req.result.createObjectStore('kv');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return dbPromise;
  }
  async function kvGet(key) {
    const d = await db();
    return new Promise((resolve, reject) => {
      const req = d.transaction('kv').objectStore('kv').get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function kvSet(key, value) {
    const d = await db();
    return new Promise((resolve, reject) => {
      const tx = d.transaction('kv', 'readwrite');
      tx.objectStore('kv').put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  /* ---------- Google Places (optional — needs a Google Maps Platform API key) ----------
   * Google's terms allow keeping only place IDs (and coordinates for up to 30 days), so
   * Google results are fetched live and never written to storage beyond those.
   */
  const GOOGLE_PLACE_FIELDS = [
    'id', 'displayName', 'location', 'types', 'primaryType', 'primaryTypeDisplayName',
    'shortFormattedAddress', 'formattedAddress', 'businessStatus', 'rating', 'userRatingCount',
    'googleMapsUri', 'websiteUri', 'nationalPhoneNumber', 'regularOpeningHours.weekdayDescriptions',
    'currentOpeningHours.openNow', 'editorialSummary',
  ];
  const GOOGLE_FOOD_TYPES = new Set([
    'restaurant', 'cafe', 'coffee_shop', 'bakery', 'bar', 'pub', 'meal_takeaway', 'meal_delivery',
    'food_court', 'ice_cream_shop', 'juice_shop', 'sandwich_shop', 'dessert_shop', 'tea_house',
    'cafeteria', 'deli', 'bagel_shop', 'donut_shop', 'confectionery', 'acai_shop', 'chocolate_shop',
  ]);
  const GOOGLE_GROCERY_TYPES = new Set([
    'supermarket', 'grocery_store', 'health_food_store', 'convenience_store', 'food_store',
    'market', 'asian_grocery_store', 'farmers_market', 'organic_store', 'discount_supermarket',
    'hypermarket', 'warehouse_store',
  ]);
  const GOOGLE_CATEGORY = {
    cafe: 'cafe', coffee_shop: 'cafe', tea_house: 'cafe', bakery: 'bakery', bar: 'bar', pub: 'pub',
    ice_cream_shop: 'ice_cream', juice_shop: 'juice_bar', fast_food_restaurant: 'fast_food',
    meal_takeaway: 'fast_food', sandwich_shop: 'fast_food', dessert_shop: 'pastry',
    supermarket: 'supermarket', grocery_store: 'supermarket', hypermarket: 'supermarket',
    discount_supermarket: 'supermarket', health_food_store: 'health_food', organic_store: 'organic',
    convenience_store: 'convenience', farmers_market: 'greengrocer', market: 'greengrocer',
  };

  function googleKind(types) {
    if (types.some((t) => t.endsWith('_restaurant') || GOOGLE_FOOD_TYPES.has(t))) return 'food';
    if (types.some((t) => GOOGLE_GROCERY_TYPES.has(t))) return 'grocery';
    return null;
  }

  function normalizeGoogle(g, hint = {}) {
    const types = g.types || [];
    const kind = hint.kind && types.some((t) => GOOGLE_GROCERY_TYPES.has(t)) ? hint.kind : googleKind(types);
    if (!kind || !g.location) return null;
    const isVeganRestaurant = g.primaryType === 'vegan_restaurant' || types.includes('vegan_restaurant');
    const vegan = isVeganRestaurant ? 'only' : (hint.vegan || 'options');
    const category = GOOGLE_CATEGORY[g.primaryType] || (kind === 'food' ? 'restaurant' : 'supermarket');
    return {
      id: 'g:' + g.id,
      googleId: g.id,
      source: 'google',
      name: (g.displayName && g.displayName.text) || 'Unnamed place',
      lat: g.location.latitude,
      lon: g.location.longitude,
      kind,
      vegan: kind === 'grocery' && !isVeganRestaurant ? (hint.vegan || 'unknown') : vegan,
      category,
      categoryLabel: (g.primaryTypeDisplayName && g.primaryTypeDisplayName.text) || CATEGORY_LABELS[category] || 'Place',
      cuisine: [],
      address: g.shortFormattedAddress || g.formattedAddress || '',
      hours: '', website: '', phone: '', veganNote: '', checkDate: '', brand: '',
      google: googleInfo(g),
    };
  }

  function googleInfo(g) {
    return {
      id: g.id,
      status: g.businessStatus || 'OPERATIONAL',
      rating: g.rating || null,
      ratingCount: g.userRatingCount || 0,
      mapsUri: g.googleMapsUri || '',
      website: g.websiteUri || '',
      phone: g.nationalPhoneNumber || '',
      address: g.shortFormattedAddress || g.formattedAddress || '',
      openNow: g.currentOpeningHours ? g.currentOpeningHours.openNow : null,
      weekdayHours: (g.regularOpeningHours && g.regularOpeningHours.weekdayDescriptions) || [],
      summary: (g.editorialSummary && g.editorialSummary.text) || '',
      typeLabel: (g.primaryTypeDisplayName && g.primaryTypeDisplayName.text) || '',
    };
  }

  async function googleRequest(key, path, { body, fieldMask, signal }) {
    const res = await fetch('https://places.googleapis.com/v1/' + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': key,
        'X-Goog-FieldMask': fieldMask,
      },
      body: body ? JSON.stringify(body) : undefined,
      signal,
    });
    if (!res.ok) {
      let msg = `error ${res.status}`;
      try { msg = (await res.json()).error.message || msg; } catch { /* not JSON */ }
      throw new Error('Google Places: ' + msg);
    }
    return res.json();
  }

  const VEGAN_RANK = { only: 3, options: 2, unknown: 1, none: 0 };

  async function fetchGooglePlaces(key, lat, lon, radiusKm, { signal } = {}) {
    const circle = { center: { latitude: lat, longitude: lon }, radius: Math.min(radiusKm * 1000, 50000) };
    const fieldMask = GOOGLE_PLACE_FIELDS.map((f) => 'places.' + f).join(',');
    const text = (q) => ({ textQuery: q, pageSize: 20, locationBias: { circle } });
    const jobs = [
      ['places:searchNearby', { includedTypes: ['vegan_restaurant'], maxResultCount: 20, locationRestriction: { circle } }, { vegan: 'only' }],
      ['places:searchText', text('vegan food'), { vegan: 'options' }],
      ['places:searchText', text('vegan cafe'), { vegan: 'options' }],
      ['places:searchText', text('vegan grocery store'), { vegan: 'options', kind: 'grocery' }],
      ['places:searchText', text('health food store'), { vegan: 'unknown', kind: 'grocery' }],
    ];
    const settled = await Promise.allSettled(jobs.map(([path, body]) =>
      googleRequest(key, path, { body, fieldMask, signal })));
    if (settled.every((r) => r.status === 'rejected')) throw settled[0].reason;

    const byId = new Map();
    settled.forEach((r, i) => {
      if (r.status !== 'fulfilled') return;
      for (const g of r.value.places || []) {
        const p = normalizeGoogle(g, jobs[i][2]);
        if (!p || distanceKm(lat, lon, p.lat, p.lon) > radiusKm * 1.05) continue;
        const prev = byId.get(p.id);
        if (!prev || VEGAN_RANK[p.vegan] > VEGAN_RANK[prev.vegan]) byId.set(p.id, p);
      }
    });
    return [...byId.values()];
  }

  /** Details for one place (used for saved places and feed entries; only the ID is stored). */
  async function fetchGooglePlace(key, placeId, hint, { signal } = {}) {
    const g = await googleRequest(key, 'places/' + encodeURIComponent(placeId),
      { fieldMask: GOOGLE_PLACE_FIELDS.join(','), signal });
    return normalizeGoogle(g, hint);
  }

  /* ---------- Matching the same place across OpenStreetMap and Google ---------- */
  const STOP_WORDS = new Set(['the', 'and', 'restaurant', 'cafe', 'café', 'bar', 'kitchen', 'vegan', 'store', 'shop', 'ltd', 'co']);
  function nameTokens(name) {
    return (name || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
      .replace(/&/g, ' and ').split(/[^a-z0-9]+/).filter((t) => t && !STOP_WORDS.has(t));
  }
  function sameName(a, b) {
    const ta = nameTokens(a); const tb = nameTokens(b);
    if (!ta.length || !tb.length) return false;
    const ja = ta.join(''); const jb = tb.join('');
    if (ja.includes(jb) || jb.includes(ja)) return true;
    const sb = new Set(tb);
    const shared = ta.filter((t) => sb.has(t)).length;
    return shared / Math.min(ta.length, tb.length) >= 0.6;
  }

  /**
   * Attach live Google info to matching OpenStreetMap places, and add Google-only places.
   * OSM's explicit vegan tags win over Google's looser "found by a vegan search".
   */
  function mergeSources(osmPlaces, googlePlaces) {
    const out = osmPlaces.map((p) => ({ ...p }));
    for (const g of googlePlaces) {
      let best = null; let bestD = Infinity;
      for (const p of out) {
        if (p.googleId || p.kind !== g.kind) continue;
        const d = distanceKm(p.lat, p.lon, g.lat, g.lon) * 1000;
        if (d < 120 && d < bestD && sameName(p.name, g.name)) { best = p; bestD = d; }
      }
      if (best) {
        best.google = g.google;
        best.googleId = g.googleId;
        if (best.vegan === 'unknown' && g.vegan !== 'unknown') best.vegan = g.vegan;
      } else {
        out.push(g);
      }
    }
    return out;
  }

  /** Remove live Google content before anything is persisted. */
  function stripGoogle(p) {
    if (!p) return p;
    if (p.source === 'google') {
      return { id: p.id, googleId: p.googleId, source: 'google', kind: p.kind, vegan: p.vegan };
    }
    const { google, ...rest } = p;
    return rest;
  }

  /* ---------- New-place alerts ---------- */
  function areaKey(a) {
    return `${a.lat.toFixed(3)},${a.lon.toFixed(3)},${a.radius},${a.includeGroceries ? 1 : 0}`;
  }

  /**
   * Fetch the alert area, compare against places we already know about there,
   * and return the new ones. The first check for an area only records what is
   * there (so you don't get 80 notifications on day one).
   */
  async function checkForNewPlaces() {
    const alerts = await kvGet('alerts');
    if (!alerts || !alerts.enabled) return { skipped: true, newPlaces: [] };
    const googleKey = await kvGet('googleKey');
    const [osm, google] = await Promise.allSettled([
      fetchPlaces(alerts.lat, alerts.lon, alerts.radius),
      googleKey ? fetchGooglePlaces(googleKey, alerts.lat, alerts.lon, alerts.radius) : Promise.resolve([]),
    ]);
    if (osm.status === 'rejected' && (google.status === 'rejected' || !googleKey)) throw osm.reason;
    const places = mergeSources(osm.status === 'fulfilled' ? osm.value : [],
      google.status === 'fulfilled' ? google.value : [])
      .filter((p) => p.vegan !== 'none')
      .filter((p) => !p.google || p.google.status !== 'CLOSED_PERMANENTLY')
      .filter((p) => alerts.includeGroceries || p.kind === 'food')
      // A plain supermarket appearing isn't news; one tagged with vegan products is.
      .filter((p) => p.kind === 'food' || p.vegan !== 'unknown');

    const key = areaKey(alerts);
    const known = (await kvGet('alertKnown')) || {};
    const firstRun = known.key !== key;
    const knownIds = new Set(firstRun ? [] : known.ids);
    // A place can be known by its OSM id, its Google id, or both (once matched).
    const idsOf = (p) => [p.id, p.googleId && 'g:' + p.googleId].filter(Boolean);
    const newPlaces = firstRun ? [] : places.filter((p) => !idsOf(p).some((id) => knownIds.has(id)));

    // Note: if one source failed this time, keep what we knew so its places don't look "new" later.
    await kvSet('alertKnown', {
      key,
      ids: Array.from(new Set([...knownIds, ...places.flatMap(idsOf)])),
    });
    const now = Date.now();
    // Google content can't be stored: keep only its ID and (for at most 30 days) its location.
    const log = ((await kvGet('alertLog')) || [])
      .filter((e) => !e.googleId || now - e.at < 30 * 86400000);
    for (const p of newPlaces) {
      const entry = { id: p.id, vegan: p.vegan, kind: p.kind, lat: p.lat, lon: p.lon, at: now };
      if (p.source === 'google') entry.googleId = p.googleId;
      else Object.assign(entry, { name: p.name, categoryLabel: p.categoryLabel });
      log.unshift(entry);
    }
    await kvSet('alertLog', log.slice(0, 50));
    await kvSet('alertLastCheck', now);
    return { firstRun, newPlaces, total: places.length };
  }

  function notificationsFor(newPlaces) {
    const label = (p) => (p.vegan === 'only' ? '100% vegan ' : p.kind === 'grocery' ? 'vegan-friendly ' : 'vegan options · ')
      + p.categoryLabel.toLowerCase() + (p.source === 'google' ? ' · via Google Maps' : '');
    if (newPlaces.length === 0) return [];
    if (newPlaces.length <= 3) {
      return newPlaces.map((p) => ({
        title: `🌱 New near you: ${p.name}`,
        options: { body: label(p), tag: 'plnty-' + p.id, data: { placeId: p.id },
          icon: 'icons/icon-192.png', badge: 'icons/badge.png' },
      }));
    }
    return [{
      title: `🌱 ${newPlaces.length} new vegan-friendly places near you`,
      options: { body: newPlaces.slice(0, 4).map((p) => p.name).join(', ') + '…',
        tag: 'plnty-batch', data: {}, icon: 'icons/icon-192.png', badge: 'icons/badge.png' },
    }];
  }

  global.Plnty = {
    fetchPlaces, normalize, buildQuery, distanceKm, kvGet, kvSet,
    fetchGooglePlaces, fetchGooglePlace, mergeSources, stripGoogle, sameName,
    checkForNewPlaces, notificationsFor, areaKey, CATEGORY_LABELS,
  };
})(typeof self !== 'undefined' ? self : globalThis);
