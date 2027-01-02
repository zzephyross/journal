'use strict';
// Journal – showing, adding and changing the place of a photo or an entry.
// Towns and borders come from map-data.json (see map.js). No map service is asked.

// Other names for well-known towns: the map data has only one name for each.
const TOWN_ALIASES = {
  münchen: 'Munich', munique: 'Munich', colônia: 'Köln', cologne: 'Köln', nürnberg: 'Nuremberg', nuremberga: 'Nuremberg', nuremberg: 'Nuremberg', frankfurt: 'Frankfurt am Main',
  hanover: 'Hannover', hamburgo: 'Hamburg', berlim: 'Berlin', wien: 'Vienna', viena: 'Vienna', zurique: 'Zürich', genève: 'Geneva', genf: 'Geneva', geneva: 'Geneva', genebra: 'Geneva',
  basileia: 'Basel', bern: 'Bern', lissabon: 'Lisbon', lisboa: 'Lisbon', oporto: 'Porto', rom: 'Rome', roma: 'Rome', mailand: 'Milan', milano: 'Milan', milão: 'Milan',
  venedig: 'Venice', venezia: 'Venice', veneza: 'Venice', florenz: 'Florence', firenze: 'Florence', florença: 'Florence', napoli: 'Naples', neapel: 'Naples', naples: 'Naples', nápoles: 'Naples',
  turin: 'Turin', torino: 'Turin', turim: 'Turin', prag: 'Prague', praha: 'Prague', praga: 'Prague', warschau: 'Warsaw', warszawa: 'Warsaw', varsóvia: 'Warsaw', krakau: 'Kraków', cracow: 'Kraków',
  danzig: 'Gdańsk', breslau: 'Wrocław', budapeste: 'Budapest', bukarest: 'Bucharest', belgrad: 'Belgrade', beograd: 'Belgrade', athen: 'Athens', atenas: 'Athens',
  kopenhagen: 'Copenhagen', københavn: 'Copenhagen', copenhague: 'Copenhagen', estocolmo: 'Stockholm', göteborg: 'Gothenburg', gothenburg: 'Gothenburg', brüssel: 'Brussels', bruxelles: 'Brussels', bruxelas: 'Brussels',
  antwerpen: 'Antwerp', antwerp: 'Antwerp', amsterdã: 'Amsterdam', 'den haag': 'The Hague', haia: 'The Hague', luxemburg: 'Luxembourg', luxemburgo: 'Luxembourg',
  straßburg: 'Strasbourg', estrasburgo: 'Strasbourg', nizza: 'Nice', marselha: 'Marseille', londres: 'London', edinburg: 'Edinburgh', dublim: 'Dublin',
  sevilla: 'Sevilla', seville: 'Sevilla', sevilha: 'Sevilla', barcelona: 'Barcelona', moskau: 'Moscow', moscou: 'Moscow', kiew: 'Kyiv', kiev: 'Kyiv', kairo: 'Cairo',
  'nova york': 'New York City', 'new york': 'New York City', 'são paulo': 'São Paulo', havanna: 'Havana', peking: 'Beijing', pequim: 'Beijing', tokio: 'Tokyo', tóquio: 'Tokyo', singapur: 'Singapore',
};
const foldName = s => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/ß/g, 'ss').replace(/ø/g, 'o').replace(/ł/g, 'l').replace(/đ/g, 'd').replace(/æ/g, 'ae').replace(/['’\-]/g, ' ');

// Towns that fit the typed text, the largest first.
function findTowns(data, typed, most = 6) {
  const { towns } = data;
  const [name, land = ''] = foldName(typed).split(',').map(s => s.trim());
  if (name.length < 2) return [];
  if (!towns.folded) towns.folded = towns.names.map(foldName);
  const aliases = new Set(Object.keys(TOWN_ALIASES).filter(a => foldName(a).startsWith(name)).map(a => foldName(TOWN_ALIASES[a])));
  const groups = [[], [], []]; // exactly this name, starts with it, a later word starts with it
  const seen = new Set();
  towns.folded.forEach((t, i) => {
    let g = t === name ? 0 : t.startsWith(name) ? 1 : t.includes(' ' + name) ? 2 : -1;
    // Another name means the largest town of that name only.
    if (aliases.has(t) && !seen.has(t)) { seen.add(t); g = 0; }
    if (g < 0 || (groups[g].length >= most && !land)) return;
    if (land && !foldName(data.nameOf(towns.code(i))).startsWith(land)) return;
    groups[g].push(i);
  });
  const found = groups.flat().slice(0, most).map(i => ({ i, lat: towns.lat[i], lon: towns.lon[i],
    text: [towns.names[i], data.nameOf(towns.code(i))].filter(Boolean).join(', ') }));
  // Towns with the same name: say which larger town is close.
  for (const f of found) {
    if (found.filter(x => x.text === f.text).length < 2) continue;
    for (let j = 0; j < towns.names.length; j++) {
      if (j !== f.i && Math.abs(towns.lat[j] - f.lat) < 1 && kmBetween(f.lat, f.lon, towns.lat[j], towns.lon[j]) < 60) {
        f.hint = 'near ' + towns.names[j];
        break;
      }
    }
  }
  return found;
}

// The phone's own position.
async function currentPosition() {
  if (!navigator.geolocation) throw new Error('This device cannot tell its location.');
  let pos;
  try {
    pos = await new Promise((resolve, reject) =>
      navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: true, timeout: 20000, maximumAge: 60000 }));
  } catch (e) {
    throw new Error(e && e.code === 1
      ? 'The app may not use your location. On the iPhone you can allow it in Settings → Privacy & Security → Location Services → Safari Websites.'
      : 'Your location could not be found. Please try again.');
  }
  const lat = +pos.coords.latitude.toFixed(6), lon = +pos.coords.longitude.toFixed(6);
  if (!validPlace(lat, lon)) throw new Error('Your location could not be found. Please try again.');
  return { lat, lon };
}

// ---------------------------------------------------------------------
// The place below the date of an entry
// ---------------------------------------------------------------------

function entryPlaceButton(e) {
  const known = e.place || placedPhotos(e).length;
  return `<button id="eplace" data-action="${known ? 'aboutPlace' : 'setEntryPlace'}" data-id="${esc(e.id)}">${
    known ? esc(savedPlaceName(e.place)) || '…' : 'Add a place'}</button>`;
}
// What can be done with the place of an entry.
async function aboutPlace(id) {
  const e = entries.find(x => x.id === id);
  if (!e) return;
  const spots = e.place ? [e.place] : placedPhotos(e).map(p => e.photoInfo[p]);
  const p = e.place, exact = p && p.name && p.name !== p.city ? p.name : '';
  openSheet(`<h3>${esc($('#eplace').textContent)}</h3>
    ${exact ? `<p>${esc(exact)}</p>` : ''}<p>${formatPlace(spots[0])}</p>
    <button class="keep" data-action="showOnMap" data-id="${esc(id)}"><span>Show on my map</span></button>
    ${streetMapLink(spots[0], 'keep')}<p class="hint">${STREET_MAP_NOTE}</p>
    <button class="keep" data-action="setEntryPlace" data-id="${esc(id)}"><span>${p || e.photos.length === 1 ? 'Change place' : 'Set a place for the whole entry'}</span></button>
    <button class="secondary" data-action="closeSheet">Close</button>`);
}
const savedPlaceName = p => (p ? [...new Set([p.city || p.name, p.country].filter(Boolean))].join(', ') : '');

// Without a saved name, the closest town comes from the map inside the app.
async function nameEntryPlace(e) {
  const button = $('#eplace');
  if (!button || savedPlaceName(e.place)) return;
  const spots = e.place ? [e.place] : placedPhotos(e).map(p => e.photoInfo[p]);
  if (!spots.length) return;
  let names = [];
  try {
    const data = await loadMapData();
    names = [...new Set(spots.map(s => placeText(describePlace(data, s.lat, s.lon))).filter(Boolean))];
  } catch (err) { /* the position is shown instead */ }
  if (button.isConnected) button.textContent = (names[0] || formatPlace(spots[0])) + (names.length > 1 ? ` + ${names.length - 1} more` : '');
}

// ---------------------------------------------------------------------
// Choosing a place
// ---------------------------------------------------------------------

// photo: the id of a photo, or null for the entry itself.
async function choosePlace(entryId, photo) {
  // "editor" is the entry that is being written and not saved yet.
  const e = entryId === 'editor' ? editor && { ...editor, photos: [...editor.photos] } : entries.find(x => x.id === entryId);
  if (!e) return;
  const old = photo ? (validPlace((e.photoInfo[photo] || {}).lat, (e.photoInfo[photo] || {}).lon) ? e.photoInfo[photo] : null) : e.place;
  const others = e.photos.filter(p => p !== photo && !placedPhotos(e).includes(p)).length;
  openSheet(`<div class="picker">
    <h3>${old ? 'Change place' : 'Add a place'}</h3>
    <input type="search" id="pick-search" placeholder="Search for a town" autocomplete="off" autocorrect="off" spellcheck="false">
    <div id="pick-found"></div>
    <div class="map-box">
      <canvas id="pick-map" role="img" aria-label="Map for choosing a place"></canvas>
      <div class="pick-pin" aria-hidden="true"></div>
    </div>
    <p class="pick-name" id="pick-name" role="status">Loading the map…</p>
    <button type="button" class="secondary" id="pick-here">Use my current location</button>
    ${others ? `<label class="pick-more"><input type="checkbox" id="pick-others"> Also for ${photo
      ? plural(others, 'other one', 'other ones') : countOf(e.photos.filter(p => !placedPhotos(e).includes(p)), e.photoInfo)} without a place</label>` : ''}
    ${photo && e.place ? `<label class="pick-more"><input type="checkbox" id="pick-entry"${e.photos.length === 1 ? ' checked' : ''}> Also for the entry itself</label>` : ''}
    <button type="button" class="primary" id="pick-save" disabled>Save place</button>
    ${old ? '<button type="button" class="keep stop" id="pick-remove">Remove place</button>' : ''}
    <button type="button" class="secondary" data-action="closeSheet">Cancel</button>
  </div>`);
  const canvas = $('#pick-map'), label = $('#pick-name'), save = $('#pick-save'), search = $('#pick-search');
  const open = () => canvas.isConnected;
  if (old) $('#pick-remove').onclick = () => {
    if (confirm('Remove this place?')) savePlace(entryId, photo, null, {});
  };
  let data;
  try { data = await loadMapData(); } catch (err) {
    if (open()) label.textContent = 'The map could not be loaded. Please connect to the internet once and try again.';
    return;
  }
  if (!open()) return;

  // Without a place, start where the closest entry in time was written. It has to be moved before it can be saved.
  const near = old || e.place || placedPhotos(e).map(p => e.photoInfo[p])[0] || closestKnownPlace(e);
  let spot = null, chosen = false, first = null;
  const map = createMap(canvas, data, [], (x, y) => {
    if (!first) first = { x, y };
    if (Math.abs(x - first.x) + Math.abs(y - first.y) > 1e-9) chosen = true;
    spot = { lat: +latOf(y).toFixed(6), lon: +(x * 360 - 180).toFixed(6) };
    save.disabled = !chosen || !validPlace(spot.lat, spot.lon);
    label.textContent = chosen || old ? placeText(describePlace(data, spot.lat, spot.lon)) || formatPlace(spot)
      : 'Search, or move the map until the mark stands at the right place.';
  });
  const go = (p, zoom) => map.restore({ cx: worldX(p.lon), cy: worldY(p.lat), k: zoom });
  if (near) go(near, old ? 200000 : 25000); else map.restore({ cx: 0.52, cy: 0.35, k: 900 });

  let results = [];
  const choose = p => { chosen = true; go(p, 200000); };
  search.oninput = () => {
    results = findTowns(data, search.value);
    $('#pick-found').innerHTML = results.map((r, n) =>
      `<button type="button" data-n="${n}">${esc(r.text)}${r.hint ? ` <small>${esc(r.hint)}</small>` : ''}</button>`).join('')
      || (search.value.trim().length > 1 ? '<p class="hint">No town found. For a small village, move the map.</p>' : '');
  };
  const pick = r => {
    search.value = r.text;
    $('#pick-found').innerHTML = '';
    search.blur();
    choose(r);
  };
  $('#pick-found').onclick = ev => { const b = ev.target.closest('button'); if (b) pick(results[b.dataset.n]); };
  search.onkeydown = ev => { if (ev.key === 'Enter') { ev.preventDefault(); if (results.length) pick(results[0]); } };

  $('#pick-here').onclick = async ev => {
    const button = ev.currentTarget, text = button.textContent;
    button.disabled = true;
    button.textContent = 'Finding your location…';
    try {
      const here = await currentPosition();
      if (open()) choose(here);
    } catch (err) { if (open()) alert(err.message); }
    button.disabled = false;
    button.textContent = text;
  };
  save.onclick = async () => {
    save.disabled = true;
    const ticked = id => !!($(id) && $(id).checked);
    const d = describePlace(data, spot.lat, spot.lon);
    await savePlace(entryId, photo, spot, { others: ticked('#pick-others'), entry: ticked('#pick-entry'),
      names: d.km < 10 ? { city: d.town, country: d.country } : {} });
    if (open()) save.disabled = false;
  };
}
const latOf = y => Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180 / Math.PI;

function closestKnownPlace(e) {
  const at = new Date(e.date);
  let best = null, away = Infinity;
  for (const x of entries) {
    const spot = x.place || placedPhotos(x).map(p => x.photoInfo[p])[0];
    const apart = Math.abs(new Date(x.date) - at);
    if (spot && apart < away) { away = apart; best = spot; }
  }
  return best;
}

// spot null: remove the location.
async function savePlace(entryId, photo, spot, { others = false, entry = false, names = {} }) {
  const own = entryId === 'editor';
  const e = own ? editor : entries.find(x => x.id === entryId); // as it is now, it may have changed meanwhile
  if (!e || e.saving) { closeSheet(); return; }
  const withPlace = (info, photos) => {
    const out = { ...info };
    for (const p of photos) {
      const isTarget = p === photo;
      if (!isTarget && !(others && !validPlace((out[p] || {}).lat, (out[p] || {}).lon))) continue;
      const { lat, lon, ...rest } = out[p] || {};
      out[p] = spot ? { ...rest, lat: spot.lat, lon: spot.lon } : rest;
    }
    return out;
  };
  const whole = !photo || entry; // the place of the entry itself changes as well
  const place = whole ? (spot ? { ...names, lat: spot.lat, lon: spot.lon } : null) : e.place;
  const done = () => { closeSheet(); showCaption(); toast(spot ? 'Place saved' : 'Place removed'); };
  if (own) {
    e.photoInfo = withPlace(e.photoInfo, e.photos);
    if (whole) { e.place = place; e.placeSet = true; }
    e.dirty = true;
    saveDraft(e);
    showEditorDetails(e);
    done();
    return;
  }
  const next = normalize({ ...e, photoInfo: withPlace(e.photoInfo, e.photos), updated: new Date().toISOString(), place });
  try { await DB.put('entries', next); } catch (err) {
    alert('Saving failed: ' + (err && err.message ? err.message : err));
    return;
  }
  entries = entries.map(x => (x.id === entryId ? next : x));
  // Changes to this entry that are not saved yet get the new place as well.
  const draft = drafts.get(entryId);
  if (draft && draft.photoInfo) storeDraft(entryId, { ...draft, photoInfo: withPlace(draft.photoInfo, draft.photos || e.photos),
    ...(whole && draft.placeSet ? { place: next.place } : {}) });
  if (location.hash === '#/entry/' + encodeURIComponent(entryId)) {
    renderEntry(entryId, true);
  }
  done();
}

const placeActions = {
  aboutPlace: el => aboutPlace(el.dataset.id),
  setPhotoPlace: el => choosePlace(el.dataset.id, el.dataset.place),
  setEntryPlace(el) {
    const e = entries.find(x => x.id === el.dataset.id);
    // With a single photo, its place is the place of the entry.
    choosePlace(e.id, !e.place && e.photos.length === 1 ? e.photos[0] : null);
  },
};
