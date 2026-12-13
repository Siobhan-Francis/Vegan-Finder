/* Plnty — page logic. Depends on shared.js (Plnty) and maps.js (PlntyMaps). */
(function () {
  'use strict';

  const S = window.Plnty;
  const $ = (sel) => document.querySelector(sel);
  const DAY = 86400000;
  const notifPermission = () => ('Notification' in window ? Notification.permission : 'unsupported');

  /* ---------- Persistence (localStorage) ---------- */
  const store = {
    get(key, fallback) {
      try { const v = localStorage.getItem('plnty.' + key); return v ? JSON.parse(v) : fallback; }
      catch { return fallback; }
    },
    set(key, value) {
      try { localStorage.setItem('plnty.' + key, JSON.stringify(value)); } catch { /* quota */ }
    },
  };

  /* ---------- State ---------- */
  const state = {
    center: store.get('center', null),         // { lat, lon, label }
    radius: store.get('radius', 3),
    places: [],
    tab: 'food',
    level: 'all',
    gfilter: 'all',
    query: '',
    showClosed: false,
    selectedId: null,
    loading: false,
    me: null,
  };
  const CONFIG = window.PLNTY_CONFIG || {};
  // Key entered in the app wins over the one baked into config.js.
  const googleKey = store.get('googleKey', '') || CONFIG.googleMapsApiKey || '';
  let googleOn = false;                         // true only when the Google map loaded with the key
  let googleError = '';
  const googleCache = new Map();                // id -> place, this session only (Google content isn't stored)
  const googleTried = new Set();

  let reports = store.get('reports', {});      // id -> [{ type, note, at }]
  let saved = store.get('saved', {});          // id -> place
  let changes = store.get('changes', []);      // [{ id, name, type, source, at, lat, lon }]
  let abortCtl = null;

  /* ---------- Helpers ---------- */
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtDate = (t) => new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  const fmtDist = (km) => (km < 1 ? `${Math.round(km * 1000)} m` : `${km.toFixed(1)} km`);
  const safeUrl = (u) => {
    if (!u) return '';
    const url = /^https?:\/\//i.test(u) ? u : 'https://' + u;
    try { return new URL(url).href; } catch { return ''; }
  };

  function toast(msg, ms = 3200) {
    const t = $('#toast');
    t.textContent = msg; t.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { t.hidden = true; }, ms);
  }

  function setStatus(msg, isError = false) {
    const el = $('#status');
    el.textContent = msg;
    el.classList.toggle('error', isError);
  }

  /* ---------- Effective status: map data + your own reports ---------- */
  const POSITIVE = new Set(['confirmed', 'fully-vegan', 'options', 'good-range']);

  function effective(p) {
    const reps = reports[p.id] || [];
    const last = reps[reps.length - 1];
    const autoAt = p.missing ? p.missingSince : (p.changeType ? p.changedAt : 0);
    let status = 'active';
    let vegan = p.vegan;
    const gStatus = p.google && p.google.status;
    if (p.missing && gStatus !== 'OPERATIONAL') status = 'missing';   // Google still lists it as open
    else if (p.vegan === 'none') status = 'no-vegan';
    if (gStatus === 'CLOSED_PERMANENTLY') status = 'closed-google';

    if (last && last.at >= (autoAt || 0)) {
      switch (last.type) {
        case 'closed': status = 'closed'; break;
        case 'no-vegan': case 'no-range': status = 'no-vegan'; break;
        case 'fully-vegan': status = 'active'; vegan = 'only'; break;
        case 'options': case 'good-range': status = 'active'; vegan = 'options'; break;
        case 'confirmed': status = 'active'; if (vegan === 'none') vegan = 'options'; break;
      }
    }
    const lastPositive = [...reps].reverse().find((r) => POSITIVE.has(r.type));
    return { status, vegan, last, verifiedAt: lastPositive ? lastPositive.at : null };
  }

  const STATUS_LABEL = {
    missing: 'Possibly closed',
    closed: 'Closed',
    'closed-google': 'Closed permanently',
    'no-vegan': 'No longer vegan',
  };

  function isNewPlace(p) { return p.isNewDetected && Date.now() - p.firstSeen < 30 * DAY; }

  /* ---------- Reconcile fresh map data with what we saw before ---------- */
  const CHANGE_TEXT = {
    new: 'New vegan-friendly place',
    missing: 'Removed from the map — possibly closed',
    'no-vegan': 'No longer lists vegan food',
    'now-only': 'Now fully vegan',
    'now-options': 'No longer fully vegan (still has options)',
    'vegan-again': 'Offers vegan food again',
    'vegan-tagged': 'Vegan range confirmed',
    back: 'Back on the map',
    // your reports
    closed: 'You reported: closed',
    'fully-vegan': 'You reported: now 100% vegan',
    options: 'You reported: has vegan options',
    confirmed: 'You confirmed: still open & vegan-friendly',
    'good-range': 'You confirmed: good vegan range',
    'no-range': 'You reported: no vegan products',
    'r-no-vegan': 'You reported: no longer vegan',
  };
  const CHANGE_ICON = {
    new: '🌱', missing: '❓', 'no-vegan': '🚫', 'now-only': '💚', 'now-options': '🥗',
    'vegan-again': '🌿', 'vegan-tagged': '🛒', back: '↩️', closed: '🔒', 'fully-vegan': '💚',
    options: '🥗', confirmed: '✅', 'good-range': '✅', 'no-range': '🚫', 'r-no-vegan': '🚫',
  };

  function logChange(entry) {
    changes.unshift({ ...entry, at: entry.at || Date.now() });
    changes = changes.slice(0, 80);
    store.set('changes', changes);
  }

  function reconcile(fetched, center, radius) {
    const snap = store.get('snapshot', {});
    const areas = store.get('areas', []);
    const now = Date.now();
    const seenIds = new Set();
    const result = [];
    let newlyFound = 0;

    for (const p of fetched) {
      seenIds.add(p.id);
      const prev = snap[p.id];
      if (!prev) {
        if (p.vegan === 'none') continue; // never known as vegan-friendly — ignore
        const covered = areas.some((a) => S.distanceKm(a.lat, a.lon, p.lat, p.lon) <= a.radius);
        p.firstSeen = now;
        p.isNewDetected = covered && p.kind === 'food' || (covered && p.vegan !== 'unknown');
        if (p.isNewDetected) {
          newlyFound++;
          logChange({ id: p.id, name: p.name, type: 'new', source: 'map', lat: p.lat, lon: p.lon });
        }
      } else {
        p.firstSeen = prev.firstSeen;
        p.isNewDetected = prev.isNewDetected;
        p.changedAt = prev.changedAt;
        p.changeType = prev.changeType;
        if (prev.missingSince) {
          logChange({ id: p.id, name: p.name, type: 'back', source: 'map', lat: p.lat, lon: p.lon });
        }
        if (prev.vegan && prev.vegan !== p.vegan) {
          let type;
          if (p.vegan === 'none') type = 'no-vegan';
          else if (p.vegan === 'only') type = 'now-only';
          else if (prev.vegan === 'none') type = 'vegan-again';
          else if (prev.vegan === 'only') type = 'now-options';
          else if (prev.vegan === 'unknown') type = 'vegan-tagged';
          if (type) {
            p.changedAt = now; p.changeType = type;
            logChange({ id: p.id, name: p.name, type, source: 'map', lat: p.lat, lon: p.lon });
          }
        }
      }
      p.lastSeen = now;
      snap[p.id] = { ...p, missingSince: undefined, missing: undefined };
      result.push(p);
    }

    // Places we knew about in this area that the map no longer has → possibly closed.
    for (const [id, prev] of Object.entries(snap)) {
      if (seenIds.has(id)) continue;
      if (S.distanceKm(center.lat, center.lon, prev.lat, prev.lon) > radius) continue;
      if (!prev.missingSince) {
        prev.missingSince = now;
        logChange({ id, name: prev.name, type: 'missing', source: 'map', lat: prev.lat, lon: prev.lon });
      }
      if (now - prev.missingSince > 120 * DAY) { delete snap[id]; continue; }
      result.push({ ...prev, missing: true });
    }

    // Keep the snapshot bounded.
    const entries = Object.entries(snap);
    if (entries.length > 4000) {
      entries.sort((a, b) => (b[1].lastSeen || 0) - (a[1].lastSeen || 0));
      for (const [id] of entries.slice(4000)) delete snap[id];
    }
    store.set('snapshot', snap);
    areas.unshift({ lat: center.lat, lon: center.lon, radius, at: now });
    store.set('areas', areas.slice(0, 40));
    return { places: result, newlyFound };
  }

  /* ---------- Map (Google Maps or Leaflet — see maps.js) ---------- */
  let mapApi = null;
  let pendingPins = [];
  function glyphFor(p, eff) {
    if (p.kind === 'grocery') return p.category === 'health_food' || p.category === 'organic' ? '🥬' : '🛒';
    if (eff.vegan === 'only') return '🌱';
    return { cafe: '☕', coffee: '☕', ice_cream: '🍦', bakery: '🥐', pastry: '🧁', bar: '🍹', pub: '🍺',
      fast_food: '🌯', juice_bar: '🥤' }[p.category] || '🍽️';
  }
  function avatarClass(p, eff) {
    if (eff.status !== 'active') return '';
    return p.kind === 'grocery' ? 'grocery' : eff.vegan === 'only' ? 'only' : 'options';
  }

  function pinHtml(p, eff) {
    const inactive = eff.status !== 'active';
    const cls = inactive ? 'inactive' : p.kind === 'grocery' ? 'grocery' : eff.vegan === 'only' ? 'only' : 'options';
    const glyph = inactive ? '✕' : glyphFor(p, eff);
    return `<div class="pin ${cls}${p.id === state.selectedId ? ' selected' : ''}">${glyph}</div>`;
  }

  function drawArea() {
    if (mapApi && state.center) mapApi.setArea(state.center.lat, state.center.lon, state.radius);
  }

  // Space covered by the floating panels, so results don't land underneath them.
  const isMobile = () => window.matchMedia('(max-width: 820px)').matches;
  function mapPadding(forDetail = false) {
    if (isMobile()) {
      return { top: forDetail ? 100 : 120, left: 20, right: 20,
        bottom: Math.round(window.innerHeight * (forDetail ? 0.62 : 0.56)) + 16 };
    }
    return forDetail
      ? { top: 110, left: 410 + 60, right: 420 + 60, bottom: 60 }
      : { top: 100, left: 410 + 48, right: 40, bottom: 40 };
  }

  // Offer "Search this area" only after the user drags the map away from the searched area.
  function onDragEnd() {
    if (!state.center) return;
    const c = mapApi.getCenter();
    const moved = S.distanceKm(c.lat, c.lon, state.center.lat, state.center.lon);
    $('#searchAreaBtn').hidden = moved < state.radius * 0.4;
  }
  $('#searchAreaBtn').addEventListener('click', () => {
    const c = mapApi.getCenter();
    setCenter({ lat: c.lat, lon: c.lon, label: 'Map area' }, { fit: false });
  });

  /* ---------- Loading places ---------- */
  async function setCenter(center, { fit = true } = {}) {
    state.center = center;
    store.set('center', center);
    $('#searchAreaBtn').hidden = true;
    drawArea();
    if (fit && mapApi) mapApi.fitArea(mapPadding());
    await loadPlaces();
  }

  async function loadPlaces() {
    if (!state.center) return;
    if (abortCtl) abortCtl.abort();
    abortCtl = new AbortController();
    const { signal } = abortCtl;
    const c = state.center;
    state.loading = true;
    setStatus(`Looking for vegan food within ${state.radius} km of ${c.label || 'here'}…`);

    const [osm, google] = await Promise.allSettled([
      S.fetchPlaces(c.lat, c.lon, state.radius, { signal }),
      googleOn ? S.fetchGooglePlaces(googleKey, c.lat, c.lon, state.radius, { signal }) : Promise.resolve([]),
    ]);
    if (signal.aborted) return;
    state.loading = false;

    const problems = [];
    let osmPlaces;
    let newlyFound = 0;
    if (osm.status === 'fulfilled') {
      ({ places: osmPlaces, newlyFound } = reconcile(osm.value, c, state.radius));
    } else {
      // Fall back to what we saw last time so the app still works offline.
      osmPlaces = Object.values(store.get('snapshot', {}))
        .filter((p) => S.distanceKm(c.lat, c.lon, p.lat, p.lon) <= state.radius);
      problems.push(`OpenStreetMap is unreachable (${osm.reason.message})${osmPlaces.length ? ' — showing saved results' : ''}`);
    }
    let googlePlaces = [];
    if (google.status === 'fulfilled') googlePlaces = google.value;
    else problems.push(google.reason.message);

    state.places = S.mergeSources(osmPlaces, googlePlaces);
    for (const p of state.places) if (p.source === 'google') googleCache.set(p.id, p);
    render();
    renderUpdates();
    if (problems.length) setStatus(problems.join(' · '), true);
    if (newlyFound) toast(`🌱 ${newlyFound} new place${newlyFound > 1 ? 's' : ''} since your last visit`);
  }

  async function geocode(q) {
    const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=${encodeURIComponent(q)}`;
    const res = await fetch(url, { headers: { 'Accept-Language': navigator.language || 'en' } });
    if (!res.ok) throw new Error('Search failed');
    const [hit] = await res.json();
    if (!hit) return null;
    return { lat: +hit.lat, lon: +hit.lon, label: hit.display_name.split(',').slice(0, 2).join(',') };
  }

  function locate({ quiet = false } = {}) {
    if (!navigator.geolocation) { if (!quiet) toast('Location is not available in this browser'); return; }
    if (!quiet) setStatus('Finding your location…');
    navigator.geolocation.getCurrentPosition((pos) => {
      const { latitude: lat, longitude: lon } = pos.coords;
      state.me = { lat, lon };
      if (mapApi) mapApi.setMe(lat, lon);
      setCenter({ lat, lon, label: 'your location' });
    }, (err) => {
      if (!quiet) setStatus(err.code === 1 ? 'Location permission was denied — search for a place instead.' : 'Could not get your location.', true);
    }, { enableHighAccuracy: false, timeout: 12000, maximumAge: 300000 });
  }

  /* ---------- Rendering ---------- */
  function visiblePlaces() {
    const q = state.query.trim().toLowerCase();
    let list;
    if (state.tab === 'saved') {
      list = Object.keys(saved).map((id) => resolvePlace(id)).filter(Boolean);
    } else {
      list = state.places.filter((p) => p.kind === state.tab);
    }
    const c = state.center;
    return list
      .map((p) => ({ p, eff: effective(p), dist: c ? S.distanceKm(c.lat, c.lon, p.lat, p.lon) : 0 }))
      .filter(({ p, eff }) => {
        if (!state.showClosed && eff.status !== 'active' && state.tab !== 'saved') return false;
        if (state.tab === 'food' && state.level !== 'all' && eff.vegan !== state.level) return false;
        if (state.tab === 'grocery') {
          if (state.gfilter === 'tagged' && !(eff.vegan === 'only' || eff.vegan === 'options')) return false;
          if (state.gfilter === 'health' && !['health_food', 'organic'].includes(p.category)) return false;
        }
        if (q) {
          const hay = [p.name, p.categoryLabel, ...(p.cuisine || []), p.address, p.brand].join(' ').toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => (a.eff.status === 'active' ? 0 : 1) - (b.eff.status === 'active' ? 0 : 1) || a.dist - b.dist);
  }

  function badgesHtml(p, eff) {
    const b = [];
    if (eff.status !== 'active') b.push(`<span class="badge b-closed">${STATUS_LABEL[eff.status]}</span>`);
    if (eff.status === 'no-vegan') {
      // Don't contradict the warning with a vegan-level badge.
    } else if (p.kind === 'food') {
      b.push(eff.vegan === 'only'
        ? '<span class="badge b-only">100% vegan</span>'
        : '<span class="badge b-options">Vegan options</span>');
    } else if (eff.vegan === 'only' || eff.vegan === 'options') {
      const label = eff.vegan === 'only' ? 'Fully vegan store'
        : p.source === 'google' && !eff.verifiedAt ? 'Vegan products listed' : 'Vegan range confirmed';
      b.push(`<span class="badge b-grocery">${label}</span>`);
    } else {
      b.push('<span class="badge b-unknown">Plant-based basics likely</span>');
    }
    if (isNewPlace(p)) b.push('<span class="badge b-new">New</span>');
    const g = p.google;
    if (g && eff.status === 'active') {
      if (g.status === 'CLOSED_TEMPORARILY') b.push('<span class="badge b-closed">Temporarily closed</span>');
      else if (g.openNow === true) b.push('<span class="badge b-open">Open now</span>');
      else if (g.openNow === false) b.push('<span class="badge b-shut">Closed now</span>');
      if (g.rating) b.push(`<span class="badge b-rating">★ ${g.rating.toFixed(1)}<small>(${g.ratingCount})</small></span>`);
    }
    if (eff.verifiedAt && eff.status === 'active') b.push(`<span class="badge b-verified">✓ You checked ${fmtDate(eff.verifiedAt)}</span>`);
    if (saved[p.id]) b.push('<span class="badge b-saved">★ Saved</span>');
    return b.join('');
  }

  function render() {
    const isList = state.tab !== 'updates';
    $('#list').hidden = !isList;
    $('#controls').hidden = !isList;
    $('#updatesView').hidden = isList;
    $('#levelChips').hidden = state.tab !== 'food';
    $('#groceryChips').hidden = state.tab !== 'grocery';
    if (!isList) { setStatus(''); renderUpdates(); drawMarkers([]); return; }

    const items = visiblePlaces();
    drawMarkers(items);
    const list = $('#list');

    if (!state.center && state.tab !== 'saved') {
      list.innerHTML = `<li class="empty"><span class="leaf">🌱</span>
        <strong>Plant-based, wherever you are</strong>Tap <em>Near me</em> or search a city to find vegan spots and stores nearby.</li>`;
      setStatus('');
      return;
    }
    if (state.loading) return;

    const label = { food: 'places to eat', grocery: 'stores', saved: 'saved places' }[state.tab];
    const hidden = state.tab === 'saved' ? 0 : state.places.filter((p) => p.kind === state.tab && effective(p).status !== 'active').length;
    setStatus(`${items.length} ${label}` + (state.tab !== 'saved' ? ` within ${state.radius} km` : '') +
      (!state.showClosed && hidden ? ` · ${hidden} closed or changed hidden` : ''));

    if (!items.length) {
      const msg = state.tab === 'saved'
        ? 'Tap ☆ Save on any place to keep it here.'
        : 'Nothing here yet — try a bigger radius or another filter.';
      list.innerHTML = `<li class="empty"><span class="leaf">🍃</span>${msg}</li>`;
      return;
    }

    list.innerHTML = items.map(({ p, eff, dist }) => `
      <li class="place${eff.status !== 'active' ? ' inactive' : ''}${p.id === state.selectedId ? ' selected' : ''}"
          tabindex="0" data-id="${esc(p.id)}">
        <div class="avatar ${avatarClass(p, eff)}" aria-hidden="true">${glyphFor(p, eff)}</div>
        <h3>${esc(p.name)}</h3>
        <span class="dist">${state.center ? fmtDist(dist) : ''}</span>
        <div class="meta">${esc([p.categoryLabel, (p.cuisine || []).slice(0, 3).join(', '), p.address || p.google?.address].filter(Boolean).join(' · '))}</div>
        <div class="badges">${badgesHtml(p, eff)}</div>
      </li>`).join('');
  }

  function drawMarkers(items) {
    pendingPins = items.map(({ p, eff }) => ({
      id: p.id, lat: p.lat, lon: p.lon, title: p.name, selected: p.id === state.selectedId,
      html: pinHtml(p, eff), onClick: () => openDetail(p.id),
    }));
    if (mapApi) mapApi.setPins(pendingPins);
  }

  /** Find a place in the current results, the session's Google cache, saved places or the OSM snapshot. */
  function resolvePlace(id) {
    const live = state.places.find((p) => p.id === id) || googleCache.get(id);
    if (live) return live;
    const s1 = saved[id];
    if (s1 && s1.source !== 'google') return s1;
    if (s1 && s1.source === 'google') {
      // Only the ID is stored — show a placeholder until details are fetched.
      return { ...s1, name: googleOn ? 'Loading…' : 'Google Maps place', lat: s1.lat ?? 0, lon: s1.lon ?? 0,
        categoryLabel: googleOn ? '' : 'Details need Google Maps to be switched on', cuisine: [], placeholder: true };
    }
    return store.get('snapshot', {})[id] || null;
  }

  /** Fetch details for Google places we only have IDs for (saved places, feed entries). */
  async function hydrateGoogle(entries) {
    if (!googleOn) return;
    const todo = entries.filter((e) => e.googleId && !googleCache.has('g:' + e.googleId) && !googleTried.has(e.googleId)).slice(0, 10);
    if (!todo.length) return;
    todo.forEach((e) => googleTried.add(e.googleId));
    await Promise.allSettled(todo.map(async (e) => {
      const p = await S.fetchGooglePlace(googleKey, e.googleId, { vegan: e.vegan, kind: e.kind });
      if (p) googleCache.set(p.id, p);
    }));
    render();
    renderUpdates();
  }

  const findPlace = resolvePlace;

  function openDetail(id) {
    const p = findPlace(id);
    if (!p) return;
    state.selectedId = id;
    if (p.placeholder) { hydrateGoogle([saved[id]]).then(() => { if (state.selectedId === id && !findPlace(id).placeholder) openDetail(id); }); }
    const eff = effective(p);
    const reps = reports[id] || [];
    const g = p.google || null;
    const isOsm = !!p.osmType;
    const dist = state.center && !p.placeholder ? S.distanceKm(state.center.lat, state.center.lon, p.lat, p.lon) : null;
    const web = safeUrl(p.website || (g && g.website));
    const phone = p.phone || (g && g.phone) || '';
    const address = p.address || (g && g.address) || '';
    const osmEdit = isOsm ? `https://www.openstreetmap.org/edit?${p.osmType}=${p.osmId}` : '';
    const osmView = isOsm ? `https://www.openstreetmap.org/${p.osmType}/${p.osmId}` : '';
    const directions = `https://www.google.com/maps/dir/?api=1&destination=${p.lat},${p.lon}` +
      (p.googleId ? `&destination_place_id=${encodeURIComponent(p.googleId)}` : '');

    let warn = '';
    if (eff.status === 'missing') warn = `This place was removed from OpenStreetMap on ${fmtDate(p.missingSince)} — it has probably closed. Been there recently? Let us know below.`;
    else if (eff.status === 'closed-google') warn = 'Google Maps lists this place as permanently closed.';
    else if (eff.status === 'closed') warn = `You reported this place as closed on ${fmtDate(eff.last.at)}.`;
    else if (eff.status === 'no-vegan') warn = eff.last && eff.last.at >= (p.changedAt || 0)
      ? `You reported this place no longer offers vegan food (${fmtDate(eff.last.at)}).`
      : 'OpenStreetMap now says this place has no vegan options.';
    if (g && g.status === 'CLOSED_TEMPORARILY' && eff.status === 'active') warn = 'Google Maps lists this place as temporarily closed.';

    const reportBtns = p.kind === 'food'
      ? [['confirmed', '✓ Still open & vegan-friendly', 'ghost'], ['fully-vegan', '🌱 It’s 100% vegan', 'ghost'],
         ['options', '🥗 Only some vegan options', 'ghost'], ['no-vegan', '✕ No longer vegan', 'warn'],
         ['closed', '🔒 Closed permanently', 'warn']]
      : [['good-range', '✓ Good vegan range', 'ghost'], ['no-range', '✕ Hardly any vegan products', 'warn'],
         ['closed', '🔒 Closed permanently', 'warn']];

    const sources = [isOsm ? 'OpenStreetMap' : '', g ? 'Google Maps' : ''].filter(Boolean).join(' + ');
    const fixLinks = [
      osmEdit ? `<a href="${osmEdit}" target="_blank" rel="noopener">edit it on OpenStreetMap</a>` : '',
      g && g.mapsUri ? `<a href="${esc(g.mapsUri)}" target="_blank" rel="noopener">suggest an edit on Google Maps</a>` : '',
    ].filter(Boolean).join(' or ');

    $('#sheetInner').innerHTML = `
      <div class="hero ${eff.status !== 'active' ? 'inactive' : p.kind === 'grocery' ? 'grocery' : ''}">
        <div class="sheet-head">
          <div>
            <h2 id="sheetTitle">${esc(p.name)}</h2>
            <div class="muted">${esc([p.categoryLabel, dist != null ? fmtDist(dist) + ' away' : ''].filter(Boolean).join(' · '))}</div>
          </div>
          <button class="close-x" data-close aria-label="Close">×</button>
        </div>
        <div class="badges">${badgesHtml(p, eff)}</div>
      </div>
      ${warn ? `<div class="note warn">${esc(warn)}</div>` : ''}
      ${p.veganNote ? `<div class="note">🌱 ${esc(p.veganNote)}</div>` : ''}
      ${g && g.summary ? `<div class="note quiet">${esc(g.summary)}</div>` : ''}
      ${p.kind === 'grocery' && !(eff.vegan === 'only' || eff.vegan === 'options')
        ? '<div class="note">Most supermarkets stock plant milks, tofu, legumes and fresh produce. Nobody has confirmed this store’s vegan range yet — let others know below.</div>' : ''}
      ${p.source === 'google' && p.kind === 'food' && eff.vegan !== 'only'
        ? '<div class="note quiet">Found by a Google search for vegan food — check the menu for what’s on offer.</div>' : ''}
      <ul class="facts">
        ${address ? `<li><span>📍</span><span>${esc(address)}</span></li>` : ''}
        ${p.cuisine && p.cuisine.length ? `<li><span>🍽️</span><span>${esc(p.cuisine.join(', '))}</span></li>` : ''}
        ${g && g.weekdayHours.length
          ? `<li><span>🕒</span><span><details><summary>${g.openNow === true ? 'Open now' : g.openNow === false ? 'Closed now' : 'Opening hours'}</summary>${g.weekdayHours.map((h) => `<div>${esc(h)}</div>`).join('')}</details></span></li>`
          : p.hours ? `<li><span>🕒</span><span>${esc(p.hours)}</span></li>` : ''}
        ${phone ? `<li><span>📞</span><span><a href="tel:${esc(phone.replace(/[^+\d]/g, ''))}">${esc(phone)}</a></span></li>` : ''}
        ${web ? `<li><span>🔗</span><span><a href="${esc(web)}" target="_blank" rel="noopener">${esc(web.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, ''))}</a></span></li>` : ''}
        ${g && g.rating ? `<li><span>⭐</span><span>${g.rating.toFixed(1)} from ${g.ratingCount.toLocaleString()} Google reviews</span></li>` : ''}
        ${p.checkDate ? `<li><span>🗓️</span><span>Last checked on OpenStreetMap: ${esc(p.checkDate)}</span></li>` : ''}
      </ul>
      <div class="actions">
        <a class="btn btn-primary" href="${directions}" target="_blank" rel="noopener">Directions</a>
        <button class="btn btn-ghost" data-save>${saved[id] ? '★ Saved' : '☆ Save'}</button>
        ${g && g.mapsUri
          ? `<a class="btn btn-ghost" href="${esc(g.mapsUri)}" target="_blank" rel="noopener">Google Maps</a>`
          : osmView ? `<a class="btn btn-ghost" href="${osmView}" target="_blank" rel="noopener">View on map</a>` : ''}
      </div>
      ${sources ? `<p class="source-line">Info from ${sources}</p>` : ''}

      <section class="report">
        <h3>Is this still right?</h3>
        <p class="muted small">Your update shows straight away on this device.${fixLinks ? ` To fix it for everyone, ${fixLinks} — Plnty picks up the change on everyone’s next search.` : ''}</p>
        <textarea id="reportNote" placeholder="Optional note, e.g. “new vegan menu”, “oat milk at no extra cost”, “closed since May”"></textarea>
        <div class="report-grid">
          ${reportBtns.map(([type, label, style]) => `<button class="btn btn-${style}" data-report="${type}">${label}</button>`).join('')}
        </div>
        ${reps.length ? `<ul class="history">${reps.slice().reverse().map((r, i) => `
            <li>${esc(CHANGE_ICON[r.type === 'no-vegan' ? 'r-no-vegan' : r.type] || '•')} ${fmtDate(r.at)} — ${esc(CHANGE_TEXT[r.type === 'no-vegan' ? 'r-no-vegan' : r.type] || r.type)}${r.note ? `: “${esc(r.note)}”` : ''}
            ${i === 0 ? ' · <a href="#" data-undo>undo</a>' : ''}</li>`).join('')}</ul>` : ''}
      </section>`;
    $('#sheet').hidden = false;
    render();
    if (mapApi && !p.placeholder) mapApi.reveal(id, mapPadding(true));
  }

  function closeDetail() {
    $('#sheet').hidden = true;
    state.selectedId = null;
    render();
  }

  function addReport(id, type, note) {
    const p = findPlace(id);
    reports[id] = [...(reports[id] || []), { type, note: note || '', at: Date.now() }];
    store.set('reports', reports);
    const entry = { id, type: type === 'no-vegan' ? 'r-no-vegan' : type, source: 'you', note };
    // Google content can't be stored — keep only the place ID for Google-only places.
    if (p.source === 'google') Object.assign(entry, { googleId: p.googleId, kind: p.kind, vegan: p.vegan });
    else Object.assign(entry, { name: p.name, lat: p.lat, lon: p.lon });
    logChange(entry);
    if (saved[id]) { saved[id] = S.stripGoogle(p); store.set('saved', saved); }
    toast('Thanks! Update saved 🌿');
    openDetail(id);
  }

  /* ---------- Updates tab: alerts + change feed ---------- */
  async function renderUpdates() {
    const alerts = (await S.kvGet('alerts').catch(() => null)) || {};
    const enabled = !!alerts.enabled && notifPermission() === 'granted';
    $('#alertsEnabled').checked = enabled;
    $('#alertConfig').classList.toggle('disabled', !enabled);
    $('#alertArea').textContent = alerts.lat != null
      ? `${alerts.label || 'Saved area'} · ${alerts.radius} km` : 'not set';
    if (alerts.radius) $('#alertRadius').value = String(alerts.radius);
    $('#alertGroceries').checked = alerts.includeGroceries !== false;
    const last = await S.kvGet('alertLastCheck').catch(() => null);
    $('#lastCheck').textContent = last ? `Last checked ${new Date(last).toLocaleString()}` : '';

    const bg = await backgroundSupport();
    $('#bgSupport').textContent = bg
      ? 'Background checks are on: we look for new places about twice a day, even when Plnty is closed.'
      : 'Plnty checks for new places whenever you open it (and every 30 minutes while it’s open). Install it to your home screen in Chrome/Edge to get checks in the background too.';

    const log = (await S.kvGet('alertLog').catch(() => null)) || [];
    hydrateGoogle([...log.slice(0, 20), ...changes.slice(0, 30)]);
    $('#alertFeed').innerHTML = log.length
      ? log.slice(0, 20).map((e) => `<li data-goto="${esc(e.id)}" data-lat="${e.lat}" data-lon="${e.lon}">
          <span>🌱</span><span><strong>${esc(entryName(e))}</strong> — ${esc(e.vegan === 'only' ? '100% vegan' : e.kind === 'grocery' ? 'vegan products' : 'vegan options')}${entryType(e) ? ' · ' + esc(entryType(e)) : ''}
          <time>${new Date(e.at).toLocaleString()}</time></span></li>`).join('')
      : '<li class="static"><span>🍃</span><span class="muted">No new places yet. We’ll let you know when one opens nearby.</span></li>';

    $('#changeFeed').innerHTML = changes.length
      ? changes.slice(0, 30).map((c) => `<li data-goto="${esc(c.id)}" data-lat="${c.lat}" data-lon="${c.lon}">
          <span>${CHANGE_ICON[c.type] || '•'}</span><span><strong>${esc(entryName(c))}</strong> — ${esc(CHANGE_TEXT[c.type] || c.type)}${c.note ? `: “${esc(c.note)}”` : ''}
          <time>${fmtDate(c.at)} · ${c.source === 'you' ? 'your report' : 'map update'}</time></span></li>`).join('')
      : '<li class="static"><span>🍃</span><span class="muted">No changes spotted yet. Changes show up here as you search the same areas over time.</span></li>';

    const seen = store.get('updatesSeenAt', 0);
    const latest = Math.max(changes[0]?.at || 0, log[0]?.at || 0);
    $('#updatesDot').hidden = !(latest > seen) || state.tab === 'updates';
    if (state.tab === 'updates') store.set('updatesSeenAt', Date.now());
  }

  function entryName(e) {
    if (e.name) return e.name;
    const p = googleCache.get(e.id) || state.places.find((x) => x.id === e.id);
    return p ? p.name : 'A place from Google Maps';
  }
  function entryType(e) {
    if (e.categoryLabel) return e.categoryLabel;
    const p = googleCache.get(e.id);
    return p ? p.categoryLabel : '';
  }

  async function backgroundSupport() {
    try {
      const reg = await navigator.serviceWorker?.getRegistration();
      if (!reg || !('periodicSync' in reg)) return false;
      const tags = await reg.periodicSync.getTags();
      return tags.includes('plnty-new-places');
    } catch { return false; }
  }

  async function saveAlerts(patch) {
    const cur = (await S.kvGet('alerts')) || {};
    const next = { ...cur, ...patch };
    await S.kvSet('alerts', next);
    return next;
  }

  async function enableAlerts() {
    if (!('Notification' in window)) { toast('Notifications are not supported in this browser'); return false; }
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') { toast('Notifications are blocked — allow them in your browser settings'); return false; }
    const cur = (await S.kvGet('alerts')) || {};
    const area = cur.lat != null ? {} : state.center
      ? { lat: state.center.lat, lon: state.center.lon, label: state.center.label }
      : null;
    if (!area) { toast('Search for your area first, then turn on alerts'); return false; }
    await saveAlerts({ enabled: true, radius: +$('#alertRadius').value, includeGroceries: $('#alertGroceries').checked, ...area });
    await registerPeriodicSync();
    await runAlertCheck({ manual: true });
    return true;
  }

  async function registerPeriodicSync() {
    try {
      const reg = await navigator.serviceWorker?.ready;
      if (!reg || !('periodicSync' in reg)) return;
      const status = await navigator.permissions.query({ name: 'periodic-background-sync' });
      if (status.state !== 'granted') return;
      await reg.periodicSync.register('plnty-new-places', { minInterval: 12 * 60 * 60 * 1000 });
    } catch { /* not supported */ }
  }

  async function showNotifications(newPlaces) {
    if (notifPermission() !== 'granted') return;
    const reg = await navigator.serviceWorker?.getRegistration();
    for (const n of S.notificationsFor(newPlaces)) {
      try {
        if (reg) await reg.showNotification(n.title, n.options);
        else new Notification(n.title, n.options);
      } catch { /* blocked by the browser — the place still shows in the Updates feed */ }
    }
  }

  let checking = false;
  async function runAlertCheck({ manual = false } = {}) {
    if (checking) return;
    checking = true;
    if (manual) $('#checkNowBtn').disabled = true;
    try {
      const r = await S.checkForNewPlaces();
      if (r.skipped) return;
      if (r.newPlaces.length) await showNotifications(r.newPlaces);
      if (manual) {
        toast(r.firstRun
          ? `All set! Watching ${r.total} places — we’ll notify you about new ones.`
          : r.newPlaces.length ? `🌱 ${r.newPlaces.length} new place${r.newPlaces.length > 1 ? 's' : ''} found` : 'No new places since last check');
      }
    } catch (err) {
      if (manual) toast(`Couldn’t check right now (${err.message})`);
    } finally {
      checking = false;
      $('#checkNowBtn').disabled = false;
      renderUpdates();
    }
  }

  async function maybeAutoCheck() {
    const alerts = await S.kvGet('alerts').catch(() => null);
    if (!alerts?.enabled || notifPermission() !== 'granted') return;
    const last = (await S.kvGet('alertLastCheck')) || 0;
    if (Date.now() - last > 30 * 60 * 1000) runAlertCheck();
  }

  async function gotoEntry(id, lat, lon) {
    const known = state.places.find((p) => p.id === id) || googleCache.get(id);
    if (known) { switchTab(known.kind); openDetail(id); return; }
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
    await setCenter({ lat, lon, label: 'that area' });
    const p = findPlace(id);
    if (p) { switchTab(p.kind); openDetail(id); }
  }

  /* ---------- Events ---------- */
  function switchTab(tab) {
    state.tab = tab;
    if (tab === 'saved') hydrateGoogle(Object.values(saved));
    document.querySelectorAll('.tab').forEach((t) => {
      const on = t.dataset.tab === tab;
      t.classList.toggle('active', on);
      t.setAttribute('aria-selected', on);
    });
    render();
  }

  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => switchTab(t.dataset.tab)));
  $('#levelChips').addEventListener('click', (e) => {
    const b = e.target.closest('.chip'); if (!b) return;
    state.level = b.dataset.level;
    $('#levelChips').querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c === b));
    render();
  });
  $('#groceryChips').addEventListener('click', (e) => {
    const b = e.target.closest('.chip'); if (!b) return;
    state.gfilter = b.dataset.gfilter;
    $('#groceryChips').querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c === b));
    render();
  });
  $('#filterInput').addEventListener('input', (e) => { state.query = e.target.value; render(); });
  $('#showClosed').addEventListener('change', (e) => { state.showClosed = e.target.checked; render(); });
  $('#radiusSelect').value = String(state.radius);
  $('#radiusSelect').addEventListener('change', (e) => {
    state.radius = +e.target.value;
    store.set('radius', state.radius);
    if (state.center) setCenter(state.center);
  });

  $('#list').addEventListener('click', (e) => {
    const li = e.target.closest('.place'); if (li) openDetail(li.dataset.id);
  });
  $('#list').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const li = e.target.closest('.place'); if (li) { e.preventDefault(); openDetail(li.dataset.id); }
  });

  $('#searchForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = $('#searchInput').value.trim();
    if (!q) return;
    setStatus(`Searching for “${q}”…`);
    try {
      const hit = await geocode(q);
      if (!hit) { setStatus(`Couldn’t find “${q}”. Try a city name or postcode.`, true); return; }
      setCenter(hit);
    } catch {
      setStatus('Search is unavailable right now — try “Near me”.', true);
    }
  });
  $('#locateBtn').addEventListener('click', () => locate());

  $('#sheet').addEventListener('click', (e) => {
    if (e.target === $('#sheet') || e.target.closest('[data-close]')) { closeDetail(); return; }
    const id = state.selectedId;
    const rep = e.target.closest('[data-report]');
    if (rep) { addReport(id, rep.dataset.report, $('#reportNote').value.trim()); return; }
    if (e.target.closest('[data-save]')) {
      if (saved[id]) delete saved[id]; else saved[id] = S.stripGoogle(findPlace(id));
      store.set('saved', saved);
      openDetail(id);
      return;
    }
    if (e.target.closest('[data-undo]')) {
      e.preventDefault();
      reports[id] = (reports[id] || []).slice(0, -1);
      if (!reports[id].length) delete reports[id];
      store.set('reports', reports);
      const idx = changes.findIndex((c) => c.id === id && c.source === 'you');
      if (idx >= 0) { changes.splice(idx, 1); store.set('changes', changes); }
      openDetail(id);
    }
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#sheet').hidden) closeDetail(); });

  $('#alertsEnabled').addEventListener('change', async (e) => {
    if (e.target.checked) {
      const ok = await enableAlerts();
      if (!ok) e.target.checked = false;
    } else {
      await saveAlerts({ enabled: false });
      try { (await navigator.serviceWorker?.ready)?.periodicSync?.unregister('plnty-new-places'); } catch { /* ignore */ }
      toast('Alerts turned off');
    }
    renderUpdates();
  });
  $('#setAreaBtn').addEventListener('click', async () => {
    const c = mapApi.getCenter();
    await saveAlerts({ lat: c.lat, lon: c.lon, label: state.center && S.distanceKm(c.lat, c.lon, state.center.lat, state.center.lon) < 0.5 ? state.center.label : 'Map area' });
    toast('Alert area updated');
    runAlertCheck({ manual: true });
  });
  $('#alertRadius').addEventListener('change', async (e) => { await saveAlerts({ radius: +e.target.value }); runAlertCheck({ manual: true }); });
  $('#alertGroceries').addEventListener('change', async (e) => { await saveAlerts({ includeGroceries: e.target.checked }); runAlertCheck({ manual: true }); });
  $('#checkNowBtn').addEventListener('click', () => runAlertCheck({ manual: true }));
  document.querySelectorAll('#alertFeed, #changeFeed').forEach((el) => el.addEventListener('click', (e) => {
    const li = e.target.closest('[data-goto]'); if (!li) return;
    gotoEntry(li.dataset.goto, parseFloat(li.dataset.lat), parseFloat(li.dataset.lon));
  }));

  /* ---------- Mobile bottom sheet: tap the handle to cycle collapsed → normal → expanded ---------- */
  const panel = $('#panel');
  $('#panelHandle').addEventListener('click', () => {
    if (panel.classList.contains('expanded')) { panel.classList.remove('expanded'); panel.classList.add('collapsed'); }
    else if (panel.classList.contains('collapsed')) panel.classList.remove('collapsed');
    else panel.classList.add('expanded');
  });
  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => panel.classList.remove('collapsed')));

  /* ---------- Startup ---------- */
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (e.data?.type === 'open-place') gotoEntry(e.data.placeId, e.data.lat, e.data.lon);
      if (e.data?.type === 'alerts-updated') renderUpdates();
    });
  }

  /* ---------- Data sources: Google Maps key ---------- */
  function renderSources() {
    const st = $('#googleStatus');
    if (googleOn) { st.textContent = 'On'; st.className = 'pill pill-on'; }
    else if (googleError) { st.textContent = 'Not working'; st.className = 'pill pill-err'; }
    else { st.textContent = 'Off'; st.className = 'pill'; }
    $('#googleHelp').textContent = googleOn
      ? 'Plnty adds Google Maps places, ratings, opening hours and live open/closed status to every search, and shows them on a Google map.'
      : googleError
        ? `Google Maps couldn’t be used: ${googleError}. Check the key, that the Maps JavaScript API and Places API (New) are enabled, and that this site is allowed.`
        : 'Add a Google Maps Platform API key to include Google Maps places, ratings, opening hours and live open/closed status.';
    $('#googleKeyInput').value = store.get('googleKey', '') ? '••••••••••••' : '';
    $('#googleKeyInput').placeholder = CONFIG.googleMapsApiKey && !store.get('googleKey', '') ? 'Using the key from config.js' : 'Paste your API key';
    $('#googleRemoveBtn').hidden = !store.get('googleKey', '');
  }
  $('#googleSaveBtn').addEventListener('click', () => {
    const v = $('#googleKeyInput').value.trim();
    if (!v || v.startsWith('••')) { toast('Paste a Google Maps API key first'); return; }
    store.set('googleKey', v);
    toast('Saved — reloading with Google Maps…');
    setTimeout(() => location.reload(), 600);
  });
  $('#googleRemoveBtn').addEventListener('click', async () => {
    store.set('googleKey', '');
    await S.kvSet('googleKey', '').catch(() => {});
    toast('Google Maps turned off — reloading…');
    setTimeout(() => location.reload(), 600);
  });

  async function initMap() {
    mapApi = await window.PlntyMaps.create($('#map'), {
      googleKey,
      onDragEnd,
      onGoogleError: (err) => { googleError = err.message; },
      onAuthFailure: () => {
        googleError = 'the key was rejected';
        googleOn = false;
        S.kvSet('googleKey', '').catch(() => {});
        renderSources();
        setStatus('Your Google Maps key was rejected — see Updates → Data sources.', true);
      },
    });
    googleOn = mapApi.engine === 'google';
    document.body.classList.toggle('engine-google', googleOn);
    // The service worker needs the key for background alert checks (only when Google is in use).
    await S.kvSet('googleKey', googleOn ? googleKey : '').catch(() => {});
    renderSources();
    if (state.me) mapApi.setMe(state.me.lat, state.me.lon);
    if (pendingPins.length) mapApi.setPins(pendingPins);
  }

  (async function start() {
    await initMap();
    render();
    renderUpdates();
    const params = new URLSearchParams(location.search);
    if (state.center) {
      await setCenter(state.center);
    } else {
      // Only auto-locate if the user already granted permission; otherwise wait for a tap.
      try {
        const perm = await navigator.permissions?.query({ name: 'geolocation' });
        if (perm?.state === 'granted') locate({ quiet: true });
      } catch { /* ignore */ }
    }
    const placeId = params.get('place');
    if (placeId) gotoEntry(placeId, parseFloat(params.get('lat')), parseFloat(params.get('lon')));
    if (params.get('tab')) switchTab(params.get('tab'));
    maybeAutoCheck();
    setInterval(maybeAutoCheck, 5 * 60 * 1000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) maybeAutoCheck(); });
  })();
})();
