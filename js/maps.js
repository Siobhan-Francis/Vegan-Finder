/*
 * Plnty — map engines behind one small interface.
 *
 *  - Google Maps (when a Google Maps Platform key is configured). Google's terms say Places
 *    results shown on a map must be on a Google map, so Google data is only used with this engine.
 *  - Leaflet + OpenStreetMap/CARTO tiles otherwise (free, no key).
 *
 * Interface: { engine, getCenter(), setArea(lat, lon, km), fitArea(pad), setPins(pins), reveal(id, pad), setMe(lat, lon) }
 * pad = { top, right, bottom, left } in pixels (space covered by floating panels).
 */
(function (global) {
  'use strict';

  const AREA_STYLE = { stroke: '#4d7a55', fill: '#6f8f5b' };

  /* ---------- Leaflet ---------- */
  function leafletMap(el, { onDragEnd }) {
    const map = L.map(el, { zoomControl: false }).setView([51.505, -0.09], 3);
    L.control.zoom({ position: 'bottomright' }).addTo(map);
    L.tileLayer('https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png', {
      maxZoom: 19, subdomains: 'abcd',
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://carto.com/attributions">CARTO</a>',
    }).addTo(map);
    const layer = L.layerGroup().addTo(map);
    const markers = new Map();
    let circle = null;
    let me = null;
    map.on('dragend', () => onDragEnd && onDragEnd());
    const toPad = (p) => ({ paddingTopLeft: [p.left, p.top], paddingBottomRight: [p.right, p.bottom] });

    return {
      engine: 'leaflet',
      getCenter() { const c = map.getCenter(); return { lat: c.lat, lon: c.lng }; },
      setArea(lat, lon, km) {
        if (circle) circle.remove();
        circle = L.circle([lat, lon], {
          radius: km * 1000, color: AREA_STYLE.stroke, weight: 1.5, opacity: 0.55, dashArray: '5 7',
          fillColor: AREA_STYLE.fill, fillOpacity: 0.06, interactive: false,
        }).addTo(map);
      },
      fitArea(pad) { if (circle) map.fitBounds(circle.getBounds(), toPad(pad)); },
      setPins(pins) {
        layer.clearLayers();
        markers.clear();
        for (const p of pins) {
          const m = L.marker([p.lat, p.lon], {
            icon: L.divIcon({ className: '', html: p.html, iconSize: [34, 34], iconAnchor: [17, 17] }),
            title: p.title, riseOnHover: true, zIndexOffset: p.selected ? 1000 : 0,
          }).on('click', p.onClick);
          m.addTo(layer);
          markers.set(p.id, m);
        }
      },
      reveal(id, pad) { const m = markers.get(id); if (m) map.panInside(m.getLatLng(), toPad(pad)); },
      setMe(lat, lon) {
        if (me) me.remove();
        me = L.marker([lat, lon], {
          icon: L.divIcon({ className: '', html: '<div class="me-dot"></div>', iconSize: [18, 18], iconAnchor: [9, 9] }),
          interactive: false,
        }).addTo(map);
      },
    };
  }

  /* ---------- Google Maps ---------- */
  // A soft, earthy style: warm land, sage parks, muted water; Google's own POIs hidden so our pins stand out.
  const GOOGLE_STYLE = [
    { elementType: 'geometry', stylers: [{ color: '#f1ece1' }] },
    { elementType: 'labels.text.fill', stylers: [{ color: '#6b6252' }] },
    { elementType: 'labels.text.stroke', stylers: [{ color: '#f8f4ec' }] },
    { featureType: 'poi', stylers: [{ visibility: 'off' }] },
    { featureType: 'poi.park', elementType: 'geometry', stylers: [{ visibility: 'on' }, { color: '#d6e0c6' }] },
    { featureType: 'landscape.natural', elementType: 'geometry', stylers: [{ color: '#e9e4d3' }] },
    { featureType: 'road', elementType: 'geometry', stylers: [{ color: '#fffdf8' }] },
    { featureType: 'road', elementType: 'labels.icon', stylers: [{ visibility: 'off' }] },
    { featureType: 'road.highway', elementType: 'geometry', stylers: [{ color: '#eadfc8' }] },
    { featureType: 'transit', stylers: [{ visibility: 'off' }] },
    { featureType: 'water', elementType: 'geometry', stylers: [{ color: '#c8dad3' }] },
    { featureType: 'administrative', elementType: 'geometry.stroke', stylers: [{ color: '#d3c8b4' }] },
  ];

  function loadGoogle(key) {
    return new Promise((resolve, reject) => {
      if (global.google && global.google.maps && global.google.maps.Map) { resolve(); return; }
      const timer = setTimeout(() => reject(new Error('Google Maps took too long to load')), 15000);
      global.__plntyGmapsReady = () => { clearTimeout(timer); resolve(); };
      const s = document.createElement('script');
      s.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(key)}&v=weekly&loading=async&callback=__plntyGmapsReady`;
      s.async = true;
      s.onerror = () => { clearTimeout(timer); reject(new Error('Google Maps could not be loaded')); };
      document.head.appendChild(s);
    });
  }

  async function googleMap(el, key, { onDragEnd, onAuthFailure }) {
    // Called by Google if the key is invalid or not allowed for this site.
    global.gm_authFailure = () => onAuthFailure && onAuthFailure();
    await loadGoogle(key);
    const g = global.google.maps;
    const map = new g.Map(el, {
      center: { lat: 51.505, lng: -0.09 }, zoom: 3,
      disableDefaultUI: true, zoomControl: true,
      zoomControlOptions: { position: g.ControlPosition.RIGHT_BOTTOM },
      gestureHandling: 'greedy', clickableIcons: false, styles: GOOGLE_STYLE, backgroundColor: '#f1ece1',
    });

    class HtmlPin extends g.OverlayView {
      constructor(pos, html, title, onClick, z) {
        super();
        this.pos = pos;
        this.div = document.createElement('div');
        this.div.className = 'gpin';
        this.div.innerHTML = html;
        this.div.title = title || '';
        this.div.style.zIndex = z;
        if (onClick) this.div.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
      }
      onAdd() { this.getPanes().overlayMouseTarget.appendChild(this.div); }
      draw() {
        const pt = this.getProjection().fromLatLngToDivPixel(this.pos);
        if (pt) { this.div.style.left = pt.x + 'px'; this.div.style.top = pt.y + 'px'; }
      }
      onRemove() { this.div.remove(); }
    }

    // An empty overlay gives us access to the map projection for reveal().
    const helper = new g.OverlayView();
    helper.onAdd = () => {}; helper.draw = () => {}; helper.onRemove = () => {};
    helper.setMap(map);

    const markers = new Map();
    let circle = null;
    let me = null;
    map.addListener('dragend', () => onDragEnd && onDragEnd());

    return {
      engine: 'google',
      getCenter() { const c = map.getCenter(); return { lat: c.lat(), lon: c.lng() }; },
      setArea(lat, lon, km) {
        if (circle) circle.setMap(null);
        circle = new g.Circle({
          map, center: { lat, lng: lon }, radius: km * 1000, clickable: false,
          strokeColor: AREA_STYLE.stroke, strokeOpacity: 0.55, strokeWeight: 1.5,
          fillColor: AREA_STYLE.fill, fillOpacity: 0.06,
        });
      },
      fitArea(pad) { if (circle) map.fitBounds(circle.getBounds(), pad); },
      setPins(pins) {
        for (const m of markers.values()) m.setMap(null);
        markers.clear();
        for (const p of pins) {
          const m = new HtmlPin(new g.LatLng(p.lat, p.lon), p.html, p.title, p.onClick, p.selected ? 1000 : 1);
          m.setMap(map);
          markers.set(p.id, m);
        }
      },
      reveal(id, pad) {
        const m = markers.get(id);
        const proj = helper.getProjection();
        if (!m || !proj) return;
        const pt = proj.fromLatLngToContainerPixel(m.pos);
        const w = el.clientWidth; const h = el.clientHeight;
        let dx = 0; let dy = 0;
        if (pt.x < pad.left) dx = pt.x - pad.left; else if (pt.x > w - pad.right) dx = pt.x - (w - pad.right);
        if (pt.y < pad.top) dy = pt.y - pad.top; else if (pt.y > h - pad.bottom) dy = pt.y - (h - pad.bottom);
        if (dx || dy) map.panBy(dx, dy);
      },
      setMe(lat, lon) {
        if (me) me.setMap(null);
        me = new HtmlPin(new g.LatLng(lat, lon), '<div class="me-dot"></div>', 'You are here', null, 2000);
        me.setMap(map);
      },
    };
  }

  async function create(el, opts) {
    if (opts.googleKey) {
      try { return await googleMap(el, opts.googleKey, opts); }
      catch (err) { if (opts.onGoogleError) opts.onGoogleError(err); }
    }
    return leafletMap(el, opts);
  }

  global.PlntyMaps = { create };
})(window);
