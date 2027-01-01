'use strict';
// Journal – the map of places.
// The map is part of the app (map-data.json: borders from Natural Earth, towns from GeoNames).
// No map service is asked, so nobody learns which places are in the journal.
// Uses helpers from app.js, which is loaded after this file.

const MAP_MAX = 1500000;       // closest zoom: pixels for the whole world, about 10 km on a phone
const MAP_GROUP = 34;          // places closer than this (in pixels) share one dot
const MAP_PAGE = 30;           // entries shown at once below the map

// ---------------------------------------------------------------------
// Map data
// ---------------------------------------------------------------------

// Position on the flat map (Mercator): x and y from 0 to 1.
const worldX = lon => (lon + 180) / 360;
const worldY = lat => {
  const s = Math.sin(Math.max(-85, Math.min(85, lat)) * Math.PI / 180);
  return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
};

let mapLoading = null;
function loadMapData() {
  if (!mapLoading) {
    mapLoading = fetch('map-data.json?v=1')
      .then(r => { if (!r.ok) throw new Error('map data not found'); return r.json(); })
      .then(prepareMapData)
      .catch(e => { mapLoading = null; throw e; });
  }
  return mapLoading;
}

function prepareMapData(d) {
  let names = null;
  try { names = new Intl.DisplayNames(['en'], { type: 'region' }); } catch (e) { /* use the names in the data */ }
  const nameOf = (code, other) => { try { return (code && names && names.of(code)) || other || code; } catch (e) { return other || code; } };
  const countries = d.countries.map(([code, name, labelLon, labelLat, rank, rings]) => {
    const box = [Infinity, Infinity, -Infinity, -Infinity]; // in degrees
    const shapes = rings.map(r => {
      const points = new Float32Array(r.length);
      let x = 0, y = 0;
      for (let i = 0; i < r.length; i += 2) {
        x += r[i]; y += r[i + 1];
        const lon = x / 100, lat = y / 100;
        points[i] = lon; points[i + 1] = lat;
        box[0] = Math.min(box[0], lon); box[1] = Math.min(box[1], lat);
        box[2] = Math.max(box[2], lon); box[3] = Math.max(box[3], lat);
      }
      return points;
    });
    return { code, name: nameOf(code, name), rank, shapes, box, paths: [], labelX: worldX(labelLon), labelY: worldY(labelLat),
      left: worldX(box[0]), right: worldX(box[2]), top: worldY(box[3]), bottom: worldY(box[1]) };
  });
  const { codes, at } = d.towns;
  const townNames = d.towns.names.split('\n');
  const n = townNames.length;
  const towns = { names: townNames, lat: new Float64Array(n), lon: new Float64Array(n), x: new Float64Array(n), y: new Float64Array(n),
    code: i => codes.slice(i * 2, i * 2 + 2).trim(), cells: new Map() };
  for (let i = 0; i < n; i++) {
    const lat = at[i * 2] / 1000, lon = at[i * 2 + 1] / 1000;
    towns.lat[i] = lat; towns.lon[i] = lon;
    towns.x[i] = worldX(lon); towns.y[i] = worldY(lat);
    const cell = townCell(lat, lon);
    if (!towns.cells.has(cell)) towns.cells.set(cell, []);
    towns.cells.get(cell).push(i);
  }
  return { countries, towns, nameOf };
}
const townCell = (lat, lon) => (Math.floor(lat) + 90) * 360 + ((Math.floor(lon) + 540) % 360);

function kmBetween(lat1, lon1, lat2, lon2) {
  const turn = Math.PI / 180;
  const a = Math.sin((lat2 - lat1) * turn / 2) ** 2
    + Math.cos(lat1 * turn) * Math.cos(lat2 * turn) * Math.sin((lon2 - lon1) * turn / 2) ** 2;
  return 12742 * Math.asin(Math.min(1, Math.sqrt(a)));
}
// The closest town within 50 km.
function nearestTown({ towns }, lat, lon) {
  const wide = Math.min(10, Math.ceil(50 / (111 * Math.max(0.05, Math.cos(lat * Math.PI / 180)))));
  let best = null;
  for (let a = -1; a <= 1; a++) for (let o = -wide; o <= wide; o++) {
    for (const i of towns.cells.get(townCell(lat + a, lon + o)) || []) {
      const km = kmBetween(lat, lon, towns.lat[i], towns.lon[i]);
      if (km <= 50 && (!best || km < best.km)) best = { i, km };
    }
  }
  return best;
}
function countryAt({ countries }, lat, lon) {
  for (const c of countries) {
    if (lon < c.box[0] || lon > c.box[2] || lat < c.box[1] || lat > c.box[3]) continue;
    let inside = false;
    for (const p of c.shapes) {
      for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2) {
        if ((p[i + 1] > lat) !== (p[j + 1] > lat)
          && lon < (p[j] - p[i]) * (lat - p[i + 1]) / (p[j + 1] - p[i + 1]) + p[i]) inside = !inside;
      }
    }
    if (inside) return c;
  }
  return null;
}
// What is at this position: the closest town and the country.
function describePlace(data, lat, lon) {
  const town = nearestTown(data, lat, lon);
  const country = countryAt(data, lat, lon);
  // The borders are drawn a little roughly, so in a town the town decides. At the coast as well.
  const code = town && (town.km < 3 || !country) ? data.towns.code(town.i) : country ? country.code : '';
  return { town: town ? data.towns.names[town.i] : '', townId: town ? town.i : -1, km: town ? town.km : 0, code,
    country: code ? data.nameOf(code) : country ? country.name : '' };
}
function placeText(p) {
  if (!p.town) return p.country;
  return [(p.km < 2 ? '' : 'Near ') + p.town, p.country].filter(Boolean).join(', ');
}

// ---------------------------------------------------------------------
// Map page
// ---------------------------------------------------------------------

// Every known position in the journal: places of entries and of photos.
function journalPoints(data) {
  const points = [];
  for (const e of entries) {
    const spots = [e.place, ...placedPhotos(e).map(p => e.photoInfo[p])].filter(Boolean);
    const seen = new Set();
    for (const { lat, lon } of spots) {
      const key = lat.toFixed(3) + '|' + lon.toFixed(3); // about 100 m
      if (seen.has(key)) continue;
      seen.add(key);
      points.push({ id: e.id, lat, lon, x: worldX(lon), y: worldY(lat), ...describePlace(data, lat, lon) });
    }
  }
  return points;
}

let worldMap = null; // the map on screen

async function renderMap() {
  setTab('map');
  setTop('', 'Map', '');
  view.innerHTML = `
    <div class="card map-box">
      <canvas id="map" role="img" aria-label="Map of the places in your journal"></canvas>
      <div class="map-buttons">
        <button data-action="mapZoom" data-by="2" aria-label="Zoom in">+</button>
        <button data-action="mapZoom" data-by="0.5" aria-label="Zoom out">−</button>
        <button data-action="mapAll" aria-label="Show all places">⤢</button>
      </div>
      <p class="map-note" id="map-note">Loading the map…</p>
    </div>
    <div id="map-list"></div>
    <div id="map-info"></div>
    <p class="section-foot">The map is inside the app. No map service learns your places.<br>
      Borders: Natural Earth. Towns: GeoNames (CC BY 4.0).</p>`;
  const canvas = $('#map');
  let data;
  try { data = await loadMapData(); } catch (e) {
    if (canvas.isConnected) $('#map-note').textContent = 'The map could not be loaded. Please connect to the internet once and try again.';
    return;
  }
  if (!canvas.isConnected) return; // another page was opened meanwhile
  const points = journalPoints(data);
  $('#map-note').hidden = points.length > 0;
  $('#map-note').textContent = 'No places yet. Photos with a location appear here.';
  worldMap = createMap(canvas, data, points);
  const old = state.map;
  if (old && old.show) worldMap.show(old.show);
  else if (old) worldMap.restore(old);
  else worldMap.fit(points);
  renderMapInfo(points);
  const ids = old && old.ids ? old.ids.filter(id => entries.some(e => e.id === id)) : [];
  if (ids.length) selectPlaces(points.filter(p => ids.includes(p.id) && (!old.spots || old.spots.includes(p.x + '|' + p.y))));
}

function renderMapInfo(points) {
  if (!points.length) return;
  const byCountry = new Map();
  for (const p of points) {
    if (!p.country) continue;
    if (!byCountry.has(p.country)) byCountry.set(p.country, new Set());
    byCountry.get(p.country).add(p.id);
  }
  const towns = new Set(points.filter(p => p.townId >= 0).map(p => p.townId)).size;
  const list = [...byCountry].sort((a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0]));
  $('#map-info').innerHTML = `
    <div class="stats">
      <div class="card stat"><b>${byCountry.size}</b><span>${byCountry.size === 1 ? 'country' : 'countries'}</span></div>
      <div class="card stat"><b>${towns}</b><span>${towns === 1 ? 'town' : 'towns'}</span></div>
      <div class="card stat"><b>${new Set(points.map(p => p.id)).size}</b><span>entries</span></div>
    </div>
    <div class="tags">${list.map(([name, ids]) =>
      `<button class="tag" data-action="mapCountry" data-country="${esc(name)}">${esc(name)} ${ids.size}</button>`).join('')}</div>`;
}

// Shows the entries of the chosen dot below the map.
function selectPlaces(points, count = MAP_PAGE) {
  const ids = new Set(points.map(p => p.id));
  const list = entries.filter(e => ids.has(e.id));
  worldMap.select(points);
  const names = [...new Set(points.map(placeText))];
  const lands = [...new Set(points.map(p => p.country).filter(Boolean))];
  const title = names.length === 1 ? names[0] || 'Somewhere at sea'
    : `${names.length} places${lands.length && lands.length < 4 ? ' in ' + lands.join(', ') : ''}`;
  const spread = Math.max(...points.map(p => p.x)) - Math.min(...points.map(p => p.x))
    + Math.max(...points.map(p => p.y)) - Math.min(...points.map(p => p.y));
  $('#map-list').innerHTML = `
    <div class="day-head"><span>${esc(title)}</span>
      <div class="map-actions">${spread * MAP_MAX > MAP_GROUP * 2 ? '<button class="tb" data-action="mapCloser">Zoom in</button>' : ''}
        <button class="tb" data-action="mapClose" aria-label="Close the list">✕</button></div></div>
    <p class="muted small map-count">${plural(list.length, 'entry', 'entries')}</p>
    ${list.slice(0, count).map(entryCard).join('')}
    ${list.length > count ? '<button class="secondary" data-action="mapMore">Show more</button>' : ''}`;
  $('#map-info').hidden = true; // the entries are right below the map
  worldMap.shown = { points, count };
  hydratePhotos($('#map-list'));
}

const mapActions = {
  mapZoom: el => worldMap && worldMap.zoom(Number(el.dataset.by)),
  mapAll: () => worldMap && worldMap.fit(worldMap.points),
  mapCloser: () => worldMap.fit(worldMap.shown.points),
  mapClose() {
    worldMap.select([]);
    $('#map-list').innerHTML = '';
    $('#map-info').hidden = false;
  },
  mapMore: () => selectPlaces(worldMap.shown.points, worldMap.shown.count + MAP_PAGE),
  mapCountry(el) {
    const points = worldMap.points.filter(p => p.country === el.dataset.country);
    worldMap.fit(points);
    selectPlaces(points);
    window.scrollTo(0, 0);
  },
  showOnMap(el) {
    const e = entries.find(x => x.id === el.dataset.id);
    const spots = [e.place, ...placedPhotos(e).map(p => e.photoInfo[p])].filter(Boolean);
    state.map = { ids: [e.id], show: spots.map(s => ({ x: worldX(s.lon), y: worldY(s.lat) })) };
    location.hash = '#/map';
  },
};

// ---------------------------------------------------------------------
// Drawing, moving and zooming
// ---------------------------------------------------------------------

// onMove(x, y): for choosing a place. It gets the centre of the map after every change.
function createMap(canvas, data, points, onMove = null) {
  const ctx = canvas.getContext('2d');
  const visited = new Set(points.map(p => p.code).filter(Boolean));
  let W = 0, H = 0, ratio = 1;
  let cx = 0.5, cy = 0.4, k = 400;   // centre and zoom (pixels for the whole world)
  let groups = [], groupedAt = 0, chosen = new Set(), waiting = false;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  function measure() {
    W = canvas.clientWidth; H = canvas.clientHeight;
    ratio = Math.min(3, window.devicePixelRatio || 1);
    canvas.width = Math.round(W * ratio); canvas.height = Math.round(H * ratio);
  }
  function changed() {
    k = clamp(k, W, MAP_MAX); // at most the whole world
    const h = H / 2 / k;
    cx = clamp(cx, W / 2 / k, 1 - W / 2 / k);
    cy = clamp(cy, Math.min(h, 1 - h), Math.max(h, 1 - h));
    if (!waiting) { waiting = true; requestAnimationFrame(() => { waiting = false; if (canvas.isConnected) draw(); }); }
  }

  // Places that are close together on screen become one dot.
  function group() {
    if (Math.abs(k / groupedAt - 1) < 0.01) return;
    groupedAt = k;
    const size = MAP_GROUP / k;
    const cells = new Map();
    groups = [];
    for (const p of points) {
      const gx = Math.floor(p.x / size), gy = Math.floor(p.y / size);
      let best = null, near = size;
      for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
        for (const g of cells.get((gx + a) + '|' + (gy + b)) || []) {
          const far = Math.hypot(g.seedX - p.x, g.seedY - p.y);
          if (far < near) { near = far; best = g; }
        }
      }
      if (!best) {
        best = { seedX: p.x, seedY: p.y, points: [] };
        groups.push(best);
        const key = gx + '|' + gy;
        if (!cells.has(key)) cells.set(key, []);
        cells.get(key).push(best);
      }
      best.points.push(p);
    }
    for (const g of groups) {
      g.x = g.points.reduce((n, p) => n + p.x, 0) / g.points.length;
      g.y = g.points.reduce((n, p) => n + p.y, 0) / g.points.length;
      g.count = new Set(g.points.map(p => p.id)).size;
      g.r = g.count === 1 ? 8 : Math.min(24, 11 + Math.log2(g.count) * 1.5);
    }
  }

  // Far away, fine details of the borders are left out. That keeps moving the map smooth.
  function pathOf(c) {
    const level = k < 3000 ? 0 : k < 20000 ? 1 : 2;
    if (!c.paths[level]) {
      const step = [0.7 / 3000, 0.7 / 20000, 0][level];
      const path = new Path2D();
      for (const p of c.shapes) {
        let x0 = worldX(p[0]), y0 = worldY(p[1]);
        path.moveTo(x0, y0);
        for (let i = 2; i < p.length; i += 2) {
          const x = worldX(p[i]), y = worldY(p[i + 1]);
          if (Math.abs(x - x0) + Math.abs(y - y0) < step) continue;
          path.lineTo(x, y);
          x0 = x; y0 = y;
        }
        path.closePath();
      }
      c.paths[level] = path;
    }
    return c.paths[level];
  }

  function draw() {
    group();
    const css = getComputedStyle(document.documentElement);
    const color = name => css.getPropertyValue(name).trim();
    const left = cx - W / 2 / k, right = cx + W / 2 / k, top = cy - H / 2 / k, bottom = cy + H / 2 / k;
    const sx = x => (x - cx) * k + W / 2, sy = y => (y - cy) * k + H / 2;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.fillStyle = color('--map-sea');
    ctx.fillRect(0, 0, W, H);

    ctx.setTransform(ratio * k, 0, 0, ratio * k, ratio * (W / 2 - cx * k), ratio * (H / 2 - cy * k));
    ctx.lineWidth = 0.8 / k;
    ctx.lineJoin = 'round';
    ctx.strokeStyle = color('--map-line');
    const land = color('--map-land'), been = color('--map-visited');
    const inView = data.countries.filter(c => (c.code !== 'AQ' || visited.has('AQ')) // Antarctica only takes up space
      && c.right >= left && c.left <= right && c.bottom >= top && c.top <= bottom);
    for (const c of inView) {
      ctx.fillStyle = visited.has(c.code) ? been : land;
      const path = pathOf(c);
      ctx.fill(path, 'evenodd');
      ctx.stroke(path);
    }

    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    const shown = groups.filter(g => g.x > left - 30 / k && g.x < right + 30 / k && g.y > top - 30 / k && g.y < bottom + 30 / k);
    // Names, the most important first. They never cover a dot or each other.
    const taken = shown.map(g => [sx(g.x) - g.r, sy(g.y) - g.r, sx(g.x) + g.r, sy(g.y) + g.r]);
    const write = (text, x, y, size, strong, dot) => {
      ctx.font = `${strong ? 600 : 400} ${size}px -apple-system, system-ui, "Segoe UI", sans-serif`;
      const w = ctx.measureText(text).width;
      const ty = dot ? y - 9 : y;
      const box = [x - w / 2 - 3, ty - size / 2 - 2, x + w / 2 + 3, (dot ? y + 3 : ty + size / 2 + 2)];
      if (box[0] < 2 || box[2] > W - 2 || box[1] < 2 || box[3] > H - 2) return false;
      if (taken.some(t => box[0] < t[2] && box[2] > t[0] && box[1] < t[3] && box[3] > t[1])) return false;
      taken.push(box);
      ctx.strokeText(text, x, ty);
      ctx.fillText(text, x, ty);
      if (dot) { ctx.beginPath(); ctx.arc(x, y, 1.8, 0, 7); ctx.fill(); }
      return true;
    };
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 3;
    ctx.strokeStyle = color('--map-halo');
    ctx.fillStyle = color('--map-text');
    if (k < 12000) {
      const rank = k < 900 ? 2 : k < 2000 ? 3 : k < 4000 ? 4 : 9;
      for (const c of inView.filter(x => x.rank <= rank).sort((a, b) => a.rank - b.rank)) write(c.name, sx(c.labelX), sy(c.labelY), 12, true, false);
    }
    if (k > 3000) {
      const { towns } = data;
      const most = Math.min(towns.names.length, 300 * (k / 3000) ** 2);
      for (let i = 0, n = 0; i < most && n < 24; i++) {
        if (towns.x[i] < left || towns.x[i] > right || towns.y[i] < top || towns.y[i] > bottom) continue;
        if (write(towns.names[i], sx(towns.x[i]), sy(towns.y[i]), 11, false, true)) n++;
      }
    }

    ctx.textAlign = 'center';
    for (const g of [...shown].sort((a, b) => a.count - b.count)) {
      const on = g.points.some(p => chosen.has(p));
      ctx.beginPath();
      ctx.arc(sx(g.x), sy(g.y), g.r, 0, 7);
      ctx.fillStyle = color(on ? '--map-chosen' : '--accent');
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#fff';
      ctx.stroke();
      if (g.count > 1) {
        ctx.fillStyle = '#fff';
        ctx.font = '600 12px -apple-system, system-ui, "Segoe UI", sans-serif';
        ctx.fillText(g.count, sx(g.x), sy(g.y) + 0.5);
      }
    }
    if (onMove) { onMove(cx, cy); return; }
    state.map = { cx, cy, k, ids: [...new Set([...chosen].map(p => p.id))], spots: [...chosen].map(p => p.x + '|' + p.y) };
  }

  // Zoom, while the point under the finger stays where it is.
  function zoomAt(by, px, py) {
    const before = k;
    k = clamp(k * by, W, MAP_MAX);
    cx += (px - W / 2) * (1 / before - 1 / k);
    cy += (py - H / 2) * (1 / before - 1 / k);
    changed();
  }
  function fit(list, closest = 60000) {
    if (list.length) {
      const xs = list.map(p => p.x), ys = list.map(p => p.y);
      const x1 = Math.min(...xs), x2 = Math.max(...xs), y1 = Math.min(...ys), y2 = Math.max(...ys);
      k = Math.min((W - 80) / Math.max(x2 - x1, 1e-9), (H - 80) / Math.max(y2 - y1, 1e-9));
      // A small area may be shown closer than usual, otherwise its dots could not be separated.
      k = Math.min(k, (x2 - x1 + y2 - y1) * closest > MAP_GROUP * 2 ? MAP_MAX : closest);
      cx = (x1 + x2) / 2; cy = (y1 + y2) / 2;
    }
    changed();
  }

  // Fingers and mouse
  const fingers = new Map();
  let moved = 0, started = 0, lastTap = 0, several = false;
  const where = ev => { const b = canvas.getBoundingClientRect(); return { x: ev.clientX - b.left, y: ev.clientY - b.top }; };
  canvas.addEventListener('pointerdown', ev => {
    try { canvas.setPointerCapture(ev.pointerId); } catch (e) { /* not possible for this pointer */ }
    fingers.set(ev.pointerId, where(ev));
    if (fingers.size === 1) { moved = 0; started = Date.now(); several = false; } else several = true;
  });
  canvas.addEventListener('pointermove', ev => {
    const from = fingers.get(ev.pointerId);
    if (!from) return;
    const to = where(ev);
    if (fingers.size === 1) {
      moved += Math.hypot(to.x - from.x, to.y - from.y);
      if (moved > 6) { cx -= (to.x - from.x) / k; cy -= (to.y - from.y) / k; changed(); }
    } else if (fingers.size === 2) {
      const other = [...fingers].find(([id]) => id !== ev.pointerId)[1];
      const apart = Math.hypot(from.x - other.x, from.y - other.y), now = Math.hypot(to.x - other.x, to.y - other.y);
      cx -= (to.x - from.x) / 2 / k; cy -= (to.y - from.y) / 2 / k;
      if (apart > 10 && now > 10) zoomAt(now / apart, (to.x + other.x) / 2, (to.y + other.y) / 2);
      else changed();
    }
    fingers.set(ev.pointerId, to);
  });
  const lift = ev => {
    if (!fingers.delete(ev.pointerId) || fingers.size || several || ev.type !== 'pointerup') return;
    if (moved > 6 || Date.now() - started > 600) return;
    const at = where(ev);
    if (Date.now() - lastTap < 320) { lastTap = 0; if (onMove) zoomAt(2, W / 2, H / 2); else zoomAt(2, at.x, at.y); return; }
    lastTap = Date.now();
    if (onMove) { cx += (at.x - W / 2) / k; cy += (at.y - H / 2) / k; changed(); return; }
    let best = null, near = Infinity;
    for (const g of groups) {
      const far = Math.hypot((g.x - cx) * k + W / 2 - at.x, (g.y - cy) * k + H / 2 - at.y) - g.r;
      if (far < 14 && far < near) { near = far; best = g; }
    }
    if (best) selectPlaces(best.points);
    else if (chosen.size) mapActions.mapClose();
  };
  canvas.addEventListener('pointerup', lift);
  canvas.addEventListener('pointercancel', lift);
  canvas.addEventListener('wheel', ev => {
    ev.preventDefault();
    const at = where(ev);
    zoomAt(Math.exp(-clamp(ev.deltaY, -120, 120) / 300), at.x, at.y);
  }, { passive: false });

  measure();
  new ResizeObserver((_, watcher) => {
    if (!canvas.isConnected) { watcher.disconnect(); return; }
    if (canvas.clientWidth !== W || canvas.clientHeight !== H) { measure(); changed(); }
  }).observe(canvas);

  return {
    points, fit,
    show: list => fit(list, 25000),
    zoom: by => zoomAt(by, W / 2, H / 2),
    restore(s) { cx = s.cx; cy = s.cy; k = s.k; changed(); },
    select(list) { chosen = new Set(list); changed(); },
    groups: () => groups.map(g => ({ x: (g.x - cx) * k + W / 2, y: (g.y - cy) * k + H / 2, count: g.count, r: g.r })),
    get zoomLevel() { return k; },
  };
}
