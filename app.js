'use strict';
// Journal – a private diary web app.
// Everything you write is stored only on this device (in the browser's IndexedDB).
// Nothing is ever sent to a server. Backups are files you save yourself.

const $ = (sel, el = document) => el.querySelector(sel);
const view = $('#view');
const topbar = $('#topbar');
const overlay = $('#overlay');

const APP_ID = 'my-journal';
const DRAFT_PREFIX = 'journal-draft:';     // one draft per entry, plus one for a new entry
const OLD_DRAFT_KEY = 'journal-draft';     // used by version 1
const LAST_BACKUP_KEY = 'journal-last-backup';
const BACKUP_REMIND_DAYS = 7;

const MOODS = [
  { v: 1, e: '😞', l: 'Awful' },
  { v: 2, e: '😕', l: 'Bad' },
  { v: 3, e: '😐', l: 'Okay' },
  { v: 4, e: '🙂', l: 'Good' },
  { v: 5, e: '😄', l: 'Great' },
];
const moodOf = v => MOODS.find(m => m.v === v);

const PROMPTS = [
  'What made you smile today?',
  'What are three things you are grateful for?',
  'What is on your mind right now?',
  'What did you learn today?',
  'Who did you spend time with, and how was it?',
  'What would make tomorrow a good day?',
  'What was the hardest part of today?',
  'Describe a moment from today in detail.',
  'What are you looking forward to?',
  'How did your body feel today?',
  'What would you tell yourself one year ago?',
  'What do you want to remember about this week?',
];

let entries = [];          // all entries, newest first
let editor = null;         // the entry being written or edited
let navCount = 0;          // how many pages we moved inside the app (for "back")
const state = { query: '', calMonth: null, calDay: null, today: null };

// ---------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------

const esc = s => String(s ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = n => String(n).padStart(2, '0');
const dayKey = d => { d = new Date(d); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const toLocalInput = d => { d = new Date(d); return `${dayKey(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const fmt = (d, opts) => new Date(d).toLocaleString('en-GB', opts);
const fmtTime = d => fmt(d, { hour: '2-digit', minute: '2-digit' });
const fmtLong = d => fmt(d, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const newId = () => (crypto.randomUUID ? crypto.randomUUID()
  : Date.now().toString(36) + Math.random().toString(36).slice(2));
const parseTags = s => [...new Set(String(s).split(',')
  .map(t => t.trim().replace(/^#/, '')).filter(Boolean))];
const wordCount = s => (String(s).trim().match(/\S+/g) || []).length;

function splitTitle(e) {
  if (e.title) return { title: e.title, body: e.text };
  const lines = String(e.text).trim().split('\n');
  return { title: lines[0] || (e.photos.length ? 'Photo' : 'Untitled'), body: lines.slice(1).join('\n').trim() };
}

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
}

function goBack() {
  if (navCount > 0) history.back();
  else location.hash = '#/';
}

function storageGet(key) { try { return localStorage.getItem(key); } catch (e) { return null; } }
function storageSet(key, val) { try { localStorage.setItem(key, val); return true; } catch (e) { return false; } }
function storageDel(key) { try { localStorage.removeItem(key); } catch (e) { /* ignore */ } }

// ---------------------------------------------------------------------
// Database (IndexedDB): "entries" and "photos"
// ---------------------------------------------------------------------

const DB = (() => {
  let opening;
  function open() {
    if (!opening) opening = new Promise((resolve, reject) => {
      const req = indexedDB.open('journal', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore('entries', { keyPath: 'id' });
        db.createObjectStore('photos', { keyPath: 'id' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return opening;
  }
  async function run(store, mode, fn) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, mode);
      const req = fn(tx.objectStore(store));
      let result;
      if (req) req.onsuccess = () => { result = req.result; };
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }
  return {
    all: store => run(store, 'readonly', s => s.getAll()),
    get: (store, id) => run(store, 'readonly', s => s.get(id)),
    put: (store, value) => run(store, 'readwrite', s => s.put(value)),
    del: (store, id) => run(store, 'readwrite', s => s.delete(id)),
    keys: store => run(store, 'readonly', s => s.getAllKeys()),
    // Entries and photos from exactly the same moment (for backups).
    async snapshot() {
      const db = await open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(['entries', 'photos'], 'readonly');
        const e = tx.objectStore('entries').getAll();
        const p = tx.objectStore('photos').getAll();
        tx.oncomplete = () => resolve({ entries: e.result, photos: p.result });
        tx.onerror = tx.onabort = () => reject(tx.error);
      });
    },
    // Write everything or nothing (for restoring).
    async putAll(entryList, photoList) {
      const db = await open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(['entries', 'photos'], 'readwrite');
        for (const p of photoList) tx.objectStore('photos').put(p);
        for (const e of entryList) tx.objectStore('entries').put(e);
        tx.oncomplete = () => resolve();
        tx.onerror = tx.onabort = () => reject(tx.error);
      });
    },
  };
})();

async function loadEntries() {
  entries = (await DB.all('entries')).map(normalize);
  sortEntries();
}
// What we know about each photo: where (lat, lon) and when (taken) it was made.
// It is stored in the entry, so backups and restores carry it along.
function cleanPhotoInfo(info, photos) {
  const out = {};
  for (const p of photos) {
    const i = info && Object.prototype.hasOwnProperty.call(info, p) ? info[p] : null;
    if (!i) continue;
    const keep = {};
    if (validPlace(i.lat, i.lon)) { keep.lat = i.lat; keep.lon = i.lon; }
    if (typeof i.taken === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d([+-]\d\d:\d\d)?$/.test(i.taken)) keep.taken = i.taken;
    if (Object.keys(keep).length) out[p] = keep;
  }
  return out;
}
const validPlace = (lat, lon) => Number.isFinite(lat) && Number.isFinite(lon)
  && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && !(lat === 0 && lon === 0);
const placedPhotos = e => e.photos.filter(p => e.photoInfo[p] && 'lat' in e.photoInfo[p]);

function normalize(e) {
  const photos = Array.isArray(e.photos) ? e.photos : [];
  return {
    id: e.id, date: e.date, title: e.title || '', text: e.text || '',
    mood: e.mood || null, tags: Array.isArray(e.tags) ? e.tags : [],
    photos, photoInfo: cleanPhotoInfo(e.photoInfo, photos),
    created: e.created || e.date, updated: e.updated || e.date,
  };
}
// Read the entries again in case another window changed them. Tells whether anything is different.
async function refreshEntries() {
  const mark = () => entries.map(e => e.id + e.updated).join();
  const before = mark();
  await loadEntries();
  return mark() !== before;
}
function sortEntries() { entries.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)); }

// Ask the browser to keep our data even when the phone is low on space.
function askPersist() {
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
}

// Photos: kept as image blobs; shown through temporary object URLs.
const photoURLs = new Map();
async function photoURL(id) {
  if (!photoURLs.has(id)) {
    const p = await DB.get('photos', id);
    photoURLs.set(id, p ? URL.createObjectURL(p.blob) : '');
  }
  return photoURLs.get(id);
}
async function hydratePhotos(root = view) {
  for (const img of root.querySelectorAll('img[data-photo]')) {
    const url = await photoURL(img.dataset.photo);
    if (url) img.src = url;
    else {
      const gone = document.createElement('div');
      gone.className = 'photo-missing' + (img.classList.contains('thumb') ? ' thumb' : '');
      gone.textContent = img.classList.contains('thumb') ? '?' : 'This photo is missing';
      img.replaceWith(gone);
    }
  }
}
function forgetPhoto(id) {
  const url = photoURLs.get(id);
  if (url) URL.revokeObjectURL(url);
  photoURLs.delete(id);
}

// Read place and time from the original photo. This has to happen before the photo is
// made smaller, because that removes all camera details from the picture itself.
function readPhotoInfo(buffer) {
  try {
    const v = new DataView(buffer);
    const start = findExif(v);
    if (start < 0) return null;
    const little = v.getUint16(start) === 0x4949;
    const u16 = o => v.getUint16(start + o, little);
    const u32 = o => v.getUint32(start + o, little);
    const SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };
    const readDir = offset => {
      const tags = new Map();
      for (let i = 0, n = u16(offset); i < n; i++) {
        const at = offset + 2 + i * 12;
        const size = (SIZE[u16(at + 2)] || 1) * u32(at + 4);
        tags.set(u16(at), { at: size <= 4 ? at + 8 : u32(at + 8), count: u32(at + 4), value: u32(at + 8) });
      }
      return tags;
    };
    const text = t => {
      if (!t) return '';
      let out = '';
      for (let i = 0; i < Math.min(t.count, 40); i++) {
        const c = v.getUint8(start + t.at + i);
        if (!c) break;
        out += String.fromCharCode(c);
      }
      return out.trim();
    };
    const degrees = t => {
      if (!t || t.count !== 3) return NaN;
      const part = i => {
        const n = u32(t.at + i * 8), d = u32(t.at + i * 8 + 4);
        return d ? n / d : (n ? NaN : 0);
      };
      return part(0) + part(1) / 60 + part(2) / 3600;
    };
    const info = {};
    const main = readDir(u32(4));
    if (main.has(0x8825)) {
      const gps = readDir(main.get(0x8825).value);
      const lat = degrees(gps.get(2)) * (text(gps.get(1)) === 'S' ? -1 : 1);
      const lon = degrees(gps.get(4)) * (text(gps.get(3)) === 'W' ? -1 : 1);
      if (validPlace(lat, lon)) { info.lat = +lat.toFixed(6); info.lon = +lon.toFixed(6); }
    }
    if (main.has(0x8769)) {
      const exif = readDir(main.get(0x8769).value);
      const m = text(exif.get(0x9003)).match(/^(\d{4}):(\d\d):(\d\d) (\d\d:\d\d:\d\d)$/);
      const zone = text(exif.get(0x9011));
      if (m) info.taken = `${m[1]}-${m[2]}-${m[3]}T${m[4]}${/^[+-]\d\d:\d\d$/.test(zone) ? zone : ''}`;
    }
    return Object.keys(info).length ? info : null;
  } catch (e) { return null; } // unusual or damaged camera details: the photo itself is still fine
}
// Position of the camera details in a JPEG, or in other formats such as HEIC.
function findExif(v) {
  const isStart = o => o + 8 <= v.byteLength && (v.getUint32(o) === 0x49492a00 || v.getUint32(o) === 0x4d4d002a);
  const isExif = o => v.getUint32(o) === 0x45786966 && v.getUint16(o + 4) === 0 && isStart(o + 6);
  if (v.getUint16(0) === 0xffd8) {
    let o = 2;
    while (o + 10 < v.byteLength && v.getUint8(o) === 0xff) {
      const kind = v.getUint8(o + 1);
      if (kind === 0xda) return -1;
      if (kind === 0xe1 && isExif(o + 4)) return o + 10;
      o += 2 + v.getUint16(o + 2);
    }
    return -1;
  }
  for (let o = 0; o + 14 < v.byteLength; o++) if (v.getUint8(o) === 0x45 && isExif(o)) return o + 6;
  return -1;
}

// Make phone photos smaller (max 1600 px, JPEG) so the journal stays light.
async function shrinkImage(file, max = 1600) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.naturalWidth * scale);
    canvas.height = Math.round(img.naturalHeight * scale);
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    return await new Promise(res => canvas.toBlob(res, 'image/jpeg', 0.82));
  } finally {
    URL.revokeObjectURL(url);
  }
}

// ---------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------

function setTop(left, title, right) {
  topbar.innerHTML = `<div class="top-left">${left || ''}</div><h1>${esc(title)}</h1><div class="top-right">${right || ''}</div>`;
}
function setTab(tab) {
  document.querySelectorAll('#tabbar a').forEach(a => a.classList.toggle('active', a.dataset.tab === tab));
  document.body.classList.toggle('editing', tab === 'editor');
  document.body.classList.toggle('no-fab', tab !== 'journal');
}

function render() {
  const [name = '', a = '', ] = location.hash.replace(/^#\/?/, '').split('/');
  window.scrollTo(0, 0);
  if (!['new', 'edit', 'draft'].includes(name)) editor = null;
  // A new day has started since the last page: the calendar goes back to today.
  const today = dayKey(new Date());
  if (state.today !== today) { state.today = today; state.calMonth = null; state.calDay = null; }
  if (name === 'calendar') renderCalendar();
  else if (name === 'settings') renderSettings();
  else if (name === 'entry') renderEntry(decodeURIComponent(a));
  else if (name === 'new') renderEditor(null, a);
  else if (name === 'draft') renderEditor(null, '', decodeURIComponent(a));
  else if (name === 'edit') renderEditor(decodeURIComponent(a));
  else renderTimeline();
}

// ---------------------------------------------------------------------
// Journal (timeline)
// ---------------------------------------------------------------------

function entryCard(e) {
  const d = new Date(e.date);
  const { title, body } = splitTitle(e);
  const m = moodOf(e.mood);
  const meta = [fmtTime(d), m ? m.e : '', e.tags.map(t => '#' + esc(t)).join(' ')].filter(Boolean).join(' · ');
  return `<a class="card entry" href="#/entry/${encodeURIComponent(e.id)}">
    <div class="day"><b>${d.getDate()}</b><span>${fmt(d, { weekday: 'short' })}</span></div>
    <div class="body">
      <div class="etitle">${esc(title)}</div>
      ${body ? `<div class="snippet">${esc(body.slice(0, 240))}</div>` : ''}
      <div class="meta">${meta}</div>
    </div>
    ${e.photos.length ? `<img class="thumb" data-photo="${esc(e.photos[0])}" alt="">` : ''}
  </a>`;
}

function matches(e, q) {
  if (q.startsWith('#')) {
    const t = q.slice(1);
    return e.tags.some(tag => tag.toLowerCase().startsWith(t));
  }
  return `${e.title}\n${e.text}\n${e.tags.join(' ')}`.toLowerCase().includes(q);
}

// Entries written or edited after the last backup.
function changedSinceBackup() {
  const last = storageGet(LAST_BACKUP_KEY);
  return last ? entries.filter(e => new Date(e.updated) > new Date(last)).length : entries.length;
}

function backupBanner() {
  if (!entries.length) return '';
  const last = storageGet(LAST_BACKUP_KEY);
  const days = last ? Math.floor((Date.now() - new Date(last)) / 86400000) : null;
  const changed = changedSinceBackup();
  if (days !== null && (days < BACKUP_REMIND_DAYS || !changed)) return '';
  const text = days === null ? 'You have not saved a backup yet.'
    : `Your last backup was ${days} days ago. ${plural(changed, 'entry is', 'entries are')} not in it.`;
  return `<div class="banner warn"><b>Keep your journal safe</b>
    <span class="small">${text} Your journal exists only on this device.</span>
    <button class="primary" data-action="backup">Save a backup now</button></div>`;
}

// Writing that was started but not saved.
function unfinished() {
  const rows = listDrafts().map(d => {
    const name = d.title.trim() || d.text.trim().split('\n')[0]
      || (d.photos.length ? plural(d.photos.length, 'photo', 'photos') : 'No text yet');
    const href = d.key.startsWith('new:') ? '#/draft/' : '#/edit/';
    return `<a class="memory" href="${href}${encodeURIComponent(d.key)}">${esc(name.slice(0, 80))}
      <span>· ${d.key.startsWith('new:') ? '' : 'edit of '}${fmt(d.date, { day: 'numeric', month: 'short', year: 'numeric' })}</span></a>`;
  }).join('');
  return rows ? `<div class="banner"><b>Not saved yet – tap to continue</b>${rows}</div>` : '';
}

function onThisDay() {
  const today = new Date();
  const md = dayKey(today).slice(5);
  const year = today.getFullYear();
  const old = entries.filter(e => dayKey(e.date).slice(5) === md && new Date(e.date).getFullYear() < year);
  if (!old.length) return '';
  const rows = old.map(e => {
    const ago = year - new Date(e.date).getFullYear();
    return `<a class="memory" href="#/entry/${encodeURIComponent(e.id)}">${esc(splitTitle(e).title)}
      <span>· ${ago} year${ago > 1 ? 's' : ''} ago</span></a>`;
  }).join('');
  return `<div class="banner"><b>On this day</b>${rows}</div>`;
}

function renderTimeline() {
  setTab('journal');
  setTop('', 'Journal', '');
  view.innerHTML = `
    <div class="search"><input type="search" id="q" placeholder="Search, or #tag" value="${esc(state.query)}" autocomplete="off"></div>
    <div id="extras"></div>
    <div id="list"></div>`;
  $('#q').addEventListener('input', ev => { state.query = ev.target.value; renderList(); });
  renderList();
}

function renderList() {
  const q = state.query.trim().toLowerCase();
  $('#extras').innerHTML = q ? '' : unfinished() + backupBanner() + onThisDay();
  const list = q ? entries.filter(e => matches(e, q)) : entries;
  let html = '';
  if (!entries.length) {
    html = `<div class="empty"><div class="empty-icon">📖</div>
      <b>Your journal is empty</b><p class="muted">Tap + to write your first entry.<br>Everything stays on this device.</p></div>`;
  } else if (!list.length) {
    html = `<div class="empty"><div class="empty-icon">🔍</div><p class="muted">No entries match “${esc(state.query)}”.</p></div>`;
  } else {
    let month = '';
    for (const e of list) {
      const m = fmt(e.date, { month: 'long', year: 'numeric' });
      if (m !== month) { html += `<div class="month">${m}</div>`; month = m; }
      html += entryCard(e);
    }
  }
  $('#list').innerHTML = html;
  hydratePhotos();
}

// ---------------------------------------------------------------------
// Single entry
// ---------------------------------------------------------------------

function renderEntry(id) {
  const e = entries.find(x => x.id === id);
  if (!e) { location.replace('#/'); return; }
  setTab('entry');
  setTop(`<button class="tb" data-action="back">‹ Back</button>`, '',
    `<a class="tb bold" href="#/edit/${encodeURIComponent(e.id)}">Edit</a>`);
  const m = moodOf(e.mood);
  const photos = e.photos.length
    ? `<div class="photos ${e.photos.length === 1 ? 'one' : ''}">${e.photos.map(p =>
      `<img data-photo="${esc(p)}" data-action="viewPhoto" alt="">`).join('')}</div>` : '';
  view.innerHTML = `
    <article class="card full">
      <div class="edate">${fmtLong(e.date)} · ${fmtTime(e.date)}</div>
      ${e.title ? `<h2>${esc(e.title)}</h2>` : ''}
      ${m ? `<span class="mood-chip">${m.e} ${m.l}</span>` : ''}
      ${photos}
      ${e.text ? `<div class="etext">${esc(e.text)}</div>` : ''}
      ${e.tags.length ? `<div class="tags">${e.tags.map(t =>
        `<button class="tag" data-action="tag" data-tag="${esc(t)}">#${esc(t)}</button>`).join('')}</div>` : ''}
    </article>
    ${placeLine(e)}
    <p class="section-foot">${wordCount(e.title + ' ' + e.text)} words${e.updated && e.updated !== e.created
      ? ` · edited ${fmt(e.updated, { day: 'numeric', month: 'short', year: 'numeric' })}` : ''}</p>
    <button class="danger-btn" data-action="deleteEntry" data-id="${esc(e.id)}">Delete entry</button>`;
  hydratePhotos();
}

// For now only whether the place is known; the map comes later.
function placeLine(e) {
  const n = placedPhotos(e).length;
  if (!n) return '';
  const text = e.photos.length === 1 ? 'Location saved with this photo' : `Location saved for ${n} of ${e.photos.length} photos`;
  return `<p class="section-foot">📍 ${text}. Tap a photo to see where it was taken.</p>`;
}
const formatPlace = ({ lat, lon }) =>
  `${Math.abs(lat).toFixed(4)}° ${lat < 0 ? 'S' : 'N'}, ${Math.abs(lon).toFixed(4)}° ${lon < 0 ? 'W' : 'E'}`;

// Where and when a photo was taken, shown below the opened photo.
function photoCaption(id) {
  const e = entries.find(x => x.photos.includes(id));
  const info = (e && e.photoInfo[id]) || {};
  const placed = 'lat' in info;
  // The time is shown as it was at the place of the photo, so the time zone is left out.
  const taken = info.taken ? fmt(info.taken.slice(0, 19), { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
  return `<div class="caption">
    ${taken ? `<div>${taken}</div>` : ''}
    <div>${placed ? `📍 ${formatPlace(info)}` : 'No location saved'}</div>
    ${placed ? `<a class="map-link" href="https://maps.apple.com/?ll=${info.lat},${info.lon}&q=Photo" target="_blank" rel="noopener noreferrer">Show in Apple Maps</a>
      <small>This sends the place to Apple.</small>` : ''}
  </div>`;
}

async function deleteEntry(id) {
  const e = entries.find(x => x.id === id);
  if (!e || !confirm('Delete this entry? This cannot be undone.')) return;
  for (const p of e.photos) { await DB.del('photos', p); forgetPhoto(p); }
  await DB.del('entries', id);
  const draft = readDraft(id);
  if (draft) for (const p of draft.added) { await DB.del('photos', p); forgetPhoto(p); }
  storageDel(DRAFT_PREFIX + id);
  entries = entries.filter(x => x.id !== id);
  toast('Entry deleted');
  goBack();
}

// ---------------------------------------------------------------------
// Editor (new entry / edit entry)
// ---------------------------------------------------------------------

// Drafts: text and photo ids that are not saved yet. They survive closing the app.
// A new entry has its own draft ("new:..."), an edited entry uses the entry's id.
function readDraft(key) {
  try {
    const d = JSON.parse(storageGet(DRAFT_PREFIX + key) || 'null');
    if (!d) return null;
    const list = v => (Array.isArray(v) ? v : []);
    return {
      ...d, key, date: d.date || toLocalInput(new Date()), title: d.title || '', text: d.text || '', tags: d.tags || '',
      mood: d.mood || null, photos: Array.isArray(d.photos) ? d.photos : null, added: list(d.added), removed: list(d.removed),
    };
  } catch (e) { return null; }
}
const hasContent = d => !!(d.title.trim() || d.text.trim() || d.tags.trim() || d.mood || (d.photos || []).length);

function listDrafts() {
  const keys = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k.startsWith(DRAFT_PREFIX)) keys.push(k.slice(DRAFT_PREFIX.length));
    }
  } catch (e) { /* no storage */ }
  return keys.map(readDraft)
    .filter(d => d && (d.key.startsWith('new:') ? hasContent(d) : entries.some(e => e.id === d.key)))
    .map(d => ({ ...d, photos: d.photos || [] }))
    .sort((a, b) => (a.date < b.date ? 1 : -1));
}
// The unfinished new entry for a certain day, if there is one.
function draftForDay(day) {
  return listDrafts().find(d => d.key.startsWith('new:') && d.date.slice(0, 10) === day) || null;
}

function saveDraft(ed = editor) {
  const { session, id, date, title, text, mood, tags, photos, photoInfo } = ed;
  if (ed.isNew && !ed.loading && !hasContent(ed)) { storageDel(DRAFT_PREFIX + ed.key); return; }
  const ok = storageSet(DRAFT_PREFIX + ed.key, JSON.stringify({
    session, id, date: date || ed.startDate, title, text, mood, tags, photos, photoInfo, added: [...ed.added], removed: [...ed.removed],
  }));
  if (!ok && !ed.warned) { ed.warned = true; toast('This text cannot be kept as a draft. Please save it before leaving.'); }
}
// Version 1 kept a single draft; move it to the new place.
function moveOldDraft() {
  try {
    const old = JSON.parse(storageGet(OLD_DRAFT_KEY) || 'null');
    if (old && old.key) {
      const session = newId();
      const key = old.key === 'new' ? 'new:' + session : old.key;
      if (!storageGet(DRAFT_PREFIX + key) && !storageSet(DRAFT_PREFIX + key, JSON.stringify({ ...old, session }))) return;
    }
  } catch (e) { /* ignore a broken draft */ }
  storageDel(OLD_DRAFT_KEY);
}

let photoWork = Promise.resolve();   // photos that are still being prepared
const closedSessions = new Set();    // editors that were saved or cancelled

function renderEditor(id, dayParam, draftKey) {
  const existing = id ? entries.find(x => x.id === id) : null;
  if (id && !existing) { location.replace('#/'); return; }

  const routeKey = location.hash;
  if (!editor || editor.routeKey !== routeKey) {
    let date = new Date();
    if (!existing && /^\d{4}-\d{2}-\d{2}$/.test(dayParam || '')) {
      const [y, mo, d] = dayParam.split('-').map(Number);
      date = new Date(y, mo - 1, d, date.getHours(), date.getMinutes());
    }
    // Bring back what was not saved last time, but only if it belongs to this day or entry.
    const draft = existing ? readDraft(existing.id) : draftKey ? readDraft(draftKey) : draftForDay(dayKey(date));
    if (draftKey && !draft) { location.replace('#/'); return; }

    const src = existing || { id: newId(), date: date.toISOString(), title: '', text: '', mood: null, tags: [], photos: [] };
    const session = newId();
    editor = {
      routeKey, key: existing ? existing.id : 'new:' + session, session, saving: false, loading: 0,
      id: src.id, isNew: !existing, created: existing ? existing.created : null,
      date: toLocalInput(src.date), startDate: toLocalInput(src.date), title: src.title, text: src.text, mood: src.mood,
      tags: src.tags.join(', '), photos: [...src.photos], photoInfo: { ...src.photoInfo },
      added: new Set(), removed: new Set(), dirty: false,
    };
    if (draft) {
      Object.assign(editor, {
        key: draft.key, date: draft.date, title: draft.title, text: draft.text, mood: draft.mood, tags: draft.tags, dirty: true,
        added: new Set(draft.added), removed: new Set(draft.removed),
      });
      if (draft.session) editor.session = draft.session;
      if (!existing) { editor.startDate = draft.date; if (draft.id) editor.id = draft.id; }
      if (draft.photos) editor.photos = [...draft.photos];
      if (draft.photoInfo) editor.photoInfo = { ...draft.photoInfo };
      setTimeout(() => toast('Your unsaved entry was restored'), 300);
    }
  }

  setTab('editor');
  setTop(`<button class="tb" data-action="cancelEdit">Cancel</button>`,
    editor.isNew ? 'New Entry' : 'Edit Entry',
    `<button class="tb bold" data-action="saveEntry">Save</button>`);

  view.innerHTML = `
    <div class="card editor">
      <input type="datetime-local" class="ed-date" id="ed-date" value="${esc(editor.date)}">
      <div class="moods">${MOODS.map(m =>
        `<button type="button" data-action="mood" data-mood="${m.v}" class="${editor.mood === m.v ? 'on' : ''}">${m.e}<small>${m.l}</small></button>`).join('')}</div>
      <input class="ed-title" id="ed-title" placeholder="Title (optional)" value="${esc(editor.title)}">
      <textarea id="ed-text" placeholder="${esc(PROMPTS[0])}">${esc(editor.text)}</textarea>
      <div class="ed-photos" id="ed-photos"></div>
      <div class="ed-place" id="ed-place" hidden>
        <button type="button" data-action="placeHere">📍 Use my current location</button>
        For photos you have just taken here. For photos from your library, tap Options in the photo picker and turn on Location.
      </div>
      <div class="ed-tools">
        <label>📷 Add photos<input type="file" id="ed-file" accept="image/*" multiple hidden></label>
        <button type="button" data-action="prompt">💡 Give me an idea</button>
      </div>
      <input class="ed-tags" id="ed-tags" placeholder="Tags, separated by commas (e.g. family, travel)" value="${esc(editor.tags)}">
    </div>`;

  const text = $('#ed-text');
  const grow = () => { text.style.height = 'auto'; text.style.height = text.scrollHeight + 'px'; };
  text.addEventListener('input', grow);
  grow();
  for (const el of view.querySelectorAll('input:not([type=file]), textarea')) {
    el.addEventListener('input', () => { readEditor(); editor.dirty = true; saveDraft(); });
  }
  $('#ed-file').addEventListener('change', addPhotos);
  renderEditorPhotos();
  if (editor.isNew && !editor.text) text.focus();
}

function readEditor() {
  if (!editor) return;
  editor.date = $('#ed-date').value;
  editor.title = $('#ed-title').value;
  editor.text = $('#ed-text').value;
  editor.tags = $('#ed-tags').value;
}

function renderEditorPhotos() {
  const box = $('#ed-photos');
  const hasPlace = p => editor.photoInfo[p] && 'lat' in editor.photoInfo[p];
  box.innerHTML = editor.photos.map(p =>
    `<div><img data-photo="${esc(p)}" alt="">${hasPlace(p) ? '<span class="pin" title="Location saved">📍</span>' : ''}<button type="button" data-action="removePhoto" data-id="${esc(p)}" aria-label="Remove photo">✕</button></div>`).join('');
  const added = editor.photos.filter(p => editor.added.has(p));
  $('#ed-place').hidden = !added.some(p => !hasPlace(p));
  hydratePhotos(box);
}

function addPhotos(ev) {
  const files = [...ev.target.files];
  ev.target.value = '';
  if (!files.length) return;
  toast(files.length > 1 ? `Adding ${files.length} photos…` : 'Adding photo…');
  const ed = editor;
  // Remember the draft now, so the photos find it even if the editor is left meanwhile.
  readEditor();
  ed.loading++;
  saveDraft(ed);
  photoWork = photoWork.then(() => storePhotos(ed, files)).finally(() => {
    const live = editor && editor.key === ed.key ? editor : ed;
    ed.loading--;
    if (!closedSessions.has(ed.session)) saveDraft(live);
  });
}

// Photos are stored right away and belong to the draft until the entry is saved.
async function storePhotos(ed, files) {
  let failed = 0;
  for (const f of files) {
    if (closedSessions.has(ed.session)) return;
    const pid = newId();
    let info = null;
    try {
      info = readPhotoInfo(await f.arrayBuffer());
      const blob = await shrinkImage(f);
      if (!blob) throw new Error('empty photo');
      await DB.put('photos', { id: pid, blob });
    } catch (e) { failed++; continue; }
    if (closedSessions.has(ed.session)) { await DB.del('photos', pid); return; }
    // The editor may have been left and opened again in the meantime.
    const live = editor && editor.key === ed.key ? editor : ed;
    live.added.add(pid);
    live.photos.push(pid);
    if (info) live.photoInfo[pid] = info;
    live.dirty = true;
    saveDraft(live);
    if (live === editor) renderEditorPhotos();
  }
  if (failed) alert(failed > 1 ? `${failed} photos could not be added.` : 'A photo could not be added.');
}

// Photos taken directly in the app come without a location, so the phone's own position can be used.
async function placeHere(button) {
  const ed = editor;
  if (!navigator.geolocation) { alert('This device cannot tell its location.'); return; }
  button.disabled = true;
  button.textContent = 'Finding your location…';
  try {
    const pos = await new Promise((resolve, reject) =>
      navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: true, timeout: 20000, maximumAge: 60000 }));
    const lat = +pos.coords.latitude.toFixed(6), lon = +pos.coords.longitude.toFixed(6);
    if (editor !== ed || ed.saving) return; // the editor was left in the meantime
    if (!validPlace(lat, lon)) throw new Error('no position');
    for (const p of ed.photos) {
      if (ed.added.has(p) && !('lat' in (ed.photoInfo[p] || {}))) ed.photoInfo[p] = { ...ed.photoInfo[p], lat, lon };
    }
    ed.dirty = true;
    saveDraft(ed);
    renderEditorPhotos();
    toast('Location added');
  } catch (e) {
    if (editor !== ed) return;
    alert(e && e.code === 1
      ? 'The app may not use your location. On the iPhone you can allow it in Settings → Privacy & Security → Location Services → Safari Websites.'
      : 'Your location could not be found. Please try again.');
  } finally {
    button.disabled = false;
    button.textContent = '📍 Use my current location';
  }
}

async function removePhoto(pid) {
  const ed = editor;
  if (ed.saving) return;
  ed.photos = ed.photos.filter(p => p !== pid);
  delete ed.photoInfo[pid];
  const wasNew = ed.added.delete(pid);
  if (!wasNew) ed.removed.add(pid);
  ed.dirty = true;
  saveDraft(ed);
  renderEditorPhotos();
  if (wasNew) { await DB.del('photos', pid); forgetPhoto(pid); }
}

async function saveEntry() {
  const ed = editor;
  if (!ed || ed.saving) return; // a second tap on Save does nothing
  ed.saving = true;
  try {
    // Wait until every chosen photo is ready, so none gets left out.
    let work;
    do { work = photoWork; await work; } while (work !== photoWork);
    if (editor === ed) readEditor();
    if (!ed.title.trim() && !ed.text.trim() && !ed.photos.length) {
      ed.saving = false;
      toast('Add some text or a photo first');
      return;
    }
    let date = new Date(ed.date);
    if (isNaN(date)) date = new Date(ed.startDate); // date field was cleared: keep the day it was opened with
    const now = new Date().toISOString();
    const entry = normalize({
      id: ed.id, date: date.toISOString(), title: ed.title.trim(), text: ed.text.replace(/\s+$/, ''),
      mood: ed.mood, tags: parseTags(ed.tags), photos: ed.photos, photoInfo: ed.photoInfo,
      created: ed.created || now, updated: now,
    });
    await DB.put('entries', entry);
    entries = entries.filter(x => x.id !== entry.id);
    entries.push(entry);
    sortEntries();
  } catch (e) {
    ed.saving = false;
    alert('Saving failed: ' + (e && e.message ? e.message : e) + '\nYour text is still here – please try again.');
    return;
  }
  closedSessions.add(ed.session);
  storageDel(DRAFT_PREFIX + ed.key);
  askPersist();
  // Only now that the entry is safe, clean up the photos that were taken out.
  for (const pid of ed.removed) { await DB.del('photos', pid).catch(() => {}); forgetPhoto(pid); }
  toast('Saved');
  if (editor !== ed) { if (!editor) render(); return; } // the user already moved on
  editor = null;
  if (ed.isNew) location.replace('#/entry/' + encodeURIComponent(ed.id));
  else goBack();
}

async function cancelEdit() {
  const ed = editor;
  if (!ed || ed.saving) return;
  readEditor();
  if (ed.dirty && !confirm('Discard your changes?')) return;
  closedSessions.add(ed.session);
  storageDel(DRAFT_PREFIX + ed.key);
  editor = null;
  goBack();
  for (const pid of ed.added) { await DB.del('photos', pid); forgetPhoto(pid); }
}

// ---------------------------------------------------------------------
// Calendar
// ---------------------------------------------------------------------

function streakDays(byDay) {
  const d = new Date();
  if (!byDay.has(dayKey(d))) d.setDate(d.getDate() - 1);
  let n = 0;
  while (byDay.has(dayKey(d))) { n++; d.setDate(d.getDate() - 1); }
  return n;
}

function renderCalendar() {
  setTab('calendar');
  const now = new Date();
  if (!state.calMonth) state.calMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  if (!state.calDay) state.calDay = dayKey(now);
  const m = state.calMonth;
  const byDay = new Map();
  for (const e of entries) {
    const k = dayKey(e.date);
    if (!byDay.has(k)) byDay.set(k, []);
    byDay.get(k).push(e);
  }
  setTop(`<button class="tb big" data-action="month" data-step="-1" aria-label="Previous month">‹</button>`,
    fmt(m, { month: 'long', year: 'numeric' }),
    `<button class="tb big" data-action="month" data-step="1" aria-label="Next month">›</button>`);

  const offset = (m.getDay() + 6) % 7; // weeks start on Monday
  const days = new Date(m.getFullYear(), m.getMonth() + 1, 0).getDate();
  const today = dayKey(now);
  let grid = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(w => `<div class="wd">${w}</div>`).join('');
  grid += '<div></div>'.repeat(offset);
  for (let d = 1; d <= days; d++) {
    const k = `${m.getFullYear()}-${pad(m.getMonth() + 1)}-${pad(d)}`;
    const cls = [byDay.has(k) && 'has', k === today && 'today', k === state.calDay && 'sel'].filter(Boolean).join(' ');
    grid += `<button class="${cls}" data-action="pickDay" data-day="${k}">${d}</button>`;
  }

  const sel = byDay.get(state.calDay) || [];
  const [sy, sm, sd] = state.calDay.split('-').map(Number);
  const selDate = new Date(sy, sm - 1, sd);
  view.innerHTML = `
    <div class="stats">
      <div class="card stat"><b>${streakDays(byDay)}</b><span>day streak</span></div>
      <div class="card stat"><b>${byDay.size}</b><span>days written</span></div>
      <div class="card stat"><b>${entries.length}</b><span>entries</span></div>
    </div>
    <div class="card cal"><div class="cal-grid">${grid}</div></div>
    <div class="day-head"><span>${fmt(selDate, { weekday: 'long', day: 'numeric', month: 'long' })}</span>
      ${state.calDay === today ? '' : '<button class="tb" data-action="calToday">Today</button>'}</div>
    <a class="primary day-write" href="#/new/${state.calDay}">${draftForDay(state.calDay) ? 'Continue your unsaved entry'
      : `${sel.length ? 'Add another' : 'Write'} for ${state.calDay === today ? 'today' : fmt(selDate, { day: 'numeric', month: 'long' })}`}</a>
    ${sel.length ? sel.map(entryCard).join('') : '<p class="muted center small">No entry on this day.</p>'}`;
  hydratePhotos();
}

// ---------------------------------------------------------------------
// Backup & restore (optionally locked with a password)
// ---------------------------------------------------------------------

async function renderSettings() {
  setTab('settings');
  setTop('', 'Backup', '');
  const stored = new Set(await DB.keys('photos'));
  const refs = entries.flatMap(e => e.photos);
  const photoCount = refs.filter(p => stored.has(p)).length;
  const missing = refs.length - photoCount;
  const changed = changedSinceBackup();
  const words = entries.reduce((n, e) => n + wordCount(e.title + ' ' + e.text), 0);
  const last = storageGet(LAST_BACKUP_KEY);
  const persisted = navigator.storage && navigator.storage.persisted ? await navigator.storage.persisted().catch(() => false) : false;
  const first = entries.length ? entries[entries.length - 1] : null;
  if (location.hash !== '#/settings') return; // the user moved on while we were counting

  view.innerHTML = `
    <div class="section-head">Your journal</div>
    <div class="card">
      <div class="row"><span class="grow">Entries</span><span class="value">${entries.length}</span></div>
      <div class="row"><span class="grow">Photos</span><span class="value">${photoCount}${missing ? ` (${missing} missing)` : ''}</span></div>
      <div class="row"><span class="grow">Words written</span><span class="value">${words.toLocaleString('en-GB')}</span></div>
      ${first ? `<div class="row"><span class="grow">Writing since</span><span class="value">${fmt(first.date, { day: 'numeric', month: 'short', year: 'numeric' })}</span></div>` : ''}
    </div>

    <div class="section-head">Backup</div>
    <div class="card">
      <button class="row action" data-action="backup">⬆︎ Save a backup file</button>
      <label class="row action">⬇︎ Restore from a backup file<input type="file" id="restore-file" accept=".json,application/json" hidden></label>
    </div>
    <p class="section-foot">${last
      ? `Last backup: ${fmtLong(last)}, ${fmtTime(last)}. ${changed ? `${plural(changed, 'entry has', 'entries have')} been added or edited since.` : 'Nothing was added or edited since.'}`
      : 'You have not saved a backup on this device yet.'}<br>
      Keep the file somewhere other than this device, and check that it arrived. Without a password, anyone who gets the file can read it.
      Restoring never removes entries, and the newer version of an entry is kept.</p>

    <div class="section-head">Privacy</div>
    <div class="card"><div class="row small">
      Your journal is stored on this device, in this app. It is not sent to any server.
      It is not locked yet: anyone who can use this device unlocked can read it.
    </div></div>
    <p class="section-foot">⚠️ Deleting the app icon or clearing the website data deletes the journal.
      Without a backup it cannot be brought back. Updates install themselves.<br>
      Protected from automatic clean-up by the browser: ${persisted ? 'yes' : 'no'}.</p>`;

  $('#restore-file').addEventListener('change', ev => {
    const f = ev.target.files[0];
    ev.target.value = '';
    if (f) restoreBackup(f);
  });
}

// Converting between binary data and text (base64) for the backup file.
const blobToDataURL = blob => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(r.result);
  r.onerror = () => reject(r.error);
  r.readAsDataURL(blob);
});
const bufToB64 = async buf => (await blobToDataURL(new Blob([buf]))).split(',')[1];
const b64ToBuf = async b64 => (await fetch('data:application/octet-stream;base64,' + b64)).arrayBuffer();

const PBKDF2_ROUNDS = 310000;
async function deriveKey(password, salt, rounds) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: rounds, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function encryptText(text, password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt, PBKDF2_ROUNDS);
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(text));
  return { cipher: 'AES-256-GCM', kdf: 'PBKDF2-SHA256', rounds: PBKDF2_ROUNDS,
    salt: await bufToB64(salt), iv: await bufToB64(iv), data: await bufToB64(data) };
}
async function decryptText(obj, password) {
  const salt = new Uint8Array(await b64ToBuf(obj.salt));
  const iv = new Uint8Array(await b64ToBuf(obj.iv));
  const key = await deriveKey(password, salt, obj.rounds || PBKDF2_ROUNDS);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, await b64ToBuf(obj.data));
  return new TextDecoder().decode(plain);
}

// Bottom sheet helpers
function openSheet(html) {
  overlay.className = 'open';
  overlay.innerHTML = `<div class="sheet">${html}</div>`;
}
function closeSheet() {
  overlay.className = '';
  overlay.innerHTML = '';
}
overlay.addEventListener('click', ev => {
  if (ev.target.closest('.caption')) return; // the map link and the text stay usable
  if (ev.target === overlay || overlay.classList.contains('viewer')) closeSheet();
});

function askBackupPassword() {
  return new Promise(resolve => {
    openSheet(`<form id="pw-form">
      <h3>Save a backup</h3>
      <p>Optional: lock the file with a password. Without the password nobody – not even you – can open it,
        so write it down somewhere safe. Leave empty for a normal backup.</p>
      <input type="password" id="pw1" placeholder="Password (optional)" autocomplete="new-password">
      <input type="password" id="pw2" placeholder="Repeat password" autocomplete="new-password">
      <button class="primary" type="submit">Create backup</button>
      <button class="secondary" type="button" id="pw-cancel">Cancel</button>
    </form>`);
    $('#pw-cancel').onclick = () => { closeSheet(); resolve(null); };
    $('#pw-form').onsubmit = ev => {
      ev.preventDefault();
      const a = $('#pw1').value, b = $('#pw2').value;
      if (a !== b) { toast('The two passwords are different'); return; }
      resolve(a);
    };
  });
}

function askRestorePassword() {
  return new Promise(resolve => {
    openSheet(`<form id="pw-form">
      <h3>This backup is locked</h3>
      <p>Enter the password you chose when you saved it.</p>
      <input type="password" id="pw1" placeholder="Password" autocomplete="current-password">
      <button class="primary" type="submit">Unlock</button>
      <button class="secondary" type="button" id="pw-cancel">Cancel</button>
    </form>`);
    $('#pw1').focus();
    $('#pw-cancel').onclick = () => { closeSheet(); resolve(null); };
    $('#pw-form').onsubmit = ev => { ev.preventDefault(); resolve($('#pw1').value); };
  });
}

async function createBackup() {
  if (!(await DB.keys('entries')).length) { toast('There is nothing to back up yet'); return; }
  const password = await askBackupPassword();
  if (password === null) return;
  openSheet(`<h3>Preparing backup…</h3><p>Packing your entries and photos.</p>`);
  let file, count, missing;
  const takenAt = new Date().toISOString();
  try {
    // Always read what is really stored, not what this screen happens to show.
    const snap = await DB.snapshot();
    const all = snap.entries.map(normalize);
    const used = new Set(all.flatMap(e => e.photos));
    const photos = snap.photos.filter(p => used.has(p.id));
    count = all.length;
    missing = used.size - photos.length;
    const payload = {
      entries: all,
      photos: await Promise.all(photos.map(async p => ({ id: p.id, data: await blobToDataURL(p.blob) }))),
    };
    const head = { app: APP_ID, format: 1, exported: takenAt };
    const content = password
      ? { ...head, encrypted: true, ...(await encryptText(JSON.stringify(payload), password)) }
      : { ...head, encrypted: false, ...payload };
    const name = `journal-backup-${dayKey(new Date())}${password ? '-locked' : ''}.json`;
    file = new File([JSON.stringify(content)], name, { type: 'application/json' });
  } catch (e) {
    closeSheet();
    alert('The backup could not be created: ' + (e && e.message ? e.message : e));
    return;
  }
  // iPhone only allows sharing right after a tap, so ask for one more tap.
  const size = file.size > 1e6 ? (file.size / 1e6).toFixed(1) + ' MB' : Math.ceil(file.size / 1e3) + ' KB';
  const drafts = listDrafts().length;
  openSheet(`<h3>${missing ? 'Backup ready, but not complete' : 'Backup ready'}</h3>
    <p>${plural(count, 'entry', 'entries')} · ${size} · ${password ? 'locked with your password' : 'not locked'}<br>${esc(file.name)}</p>
    ${missing ? `<p>⚠️ ${plural(missing, 'photo is', 'photos are')} missing on this device and not in this file. Keep your older backups.</p>` : ''}
    ${drafts ? `<p>${plural(drafts, 'unsaved draft is', 'unsaved drafts are')} not included.</p>` : ''}
    <p>Save it in a private place outside this device, for example Proton Drive.</p>
    <button class="primary" id="share-btn">Save backup file</button>
    <button class="secondary" id="share-cancel">Cancel</button>`);
  $('#share-cancel').onclick = closeSheet;
  $('#share-btn').onclick = async () => {
    const how = await saveFile(file);
    if (how) {
      storageSet(LAST_BACKUP_KEY, takenAt);
      closeSheet();
      toast(how === 'shared' ? 'File handed over. Please check that it arrived.' : 'Download started. Please check that it arrived.');
      await refreshEntries();
      render();
    }
  };
}

async function saveFile(file) {
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      // No title: iOS would save it as an extra "Text.txt" file.
      await navigator.share({ files: [file] });
      return 'shared';
    } catch (e) {
      if (e.name === 'AbortError') return false;
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  return 'downloaded';
}

async function restoreBackup(file) {
  let obj;
  try { obj = JSON.parse(await file.text()); } catch (e) { obj = null; }
  if (!obj || obj.app !== APP_ID) { alert('This is not a Journal backup file.'); return; }
  let payload = obj;
  if (obj.encrypted) {
    const password = await askRestorePassword();
    if (password === null) return;
    openSheet('<h3>Unlocking…</h3>');
    try {
      payload = JSON.parse(await decryptText(obj, password));
    } catch (e) {
      closeSheet();
      alert('Wrong password – the backup could not be opened.');
      return;
    }
    closeSheet();
  }
  if (!Array.isArray(payload.entries) || !Array.isArray(payload.photos)) { alert('This backup file is damaged.'); return; }
  const incoming = payload.entries.filter(e => e && typeof e.id === 'string' && !isNaN(new Date(e.date))).map(normalize);
  // Photos must be inside the file itself. Web addresses are never opened.
  const photos = payload.photos.filter(p => p && typeof p.id === 'string'
    && /^data:image\/[a-z0-9.+-]+;base64,/i.test(p.data));
  if (incoming.length !== payload.entries.length || photos.length !== payload.photos.length) {
    alert('This backup file is damaged or was changed. Nothing was restored.');
    return;
  }
  await refreshEntries();
  // If an entry exists in both places, the newer version wins.
  const known = new Map(entries.map(e => [e.id, e]));
  const fresh = incoming.filter(e => !known.has(e.id));
  const newer = incoming.filter(e => known.has(e.id) && new Date(e.updated) > new Date(known.get(e.id).updated));
  const use = [...fresh, ...newer];
  // Also bring back photos that are missing on this device.
  const have = new Set(await DB.keys('photos'));
  const wanted = new Set(use.flatMap(e => e.photos));
  for (const e of entries) for (const p of e.photos) if (!have.has(p)) wanted.add(p);
  const usePhotos = photos.filter(p => wanted.has(p.id));
  if (!use.length && !usePhotos.length) { alert('Everything in this backup is already on this device.'); return; }
  const kept = incoming.length - use.length;
  const inFile = new Set(photos.map(p => p.id));
  const healed = usePhotos.filter(p => !use.some(e => e.photos.includes(p.id))).length;
  const missing = [...new Set(use.flatMap(e => e.photos))].filter(p => !inFile.has(p) && !have.has(p)).length;
  if (!confirm(`This backup has ${incoming.length} entries.\n\n`
    + `New: ${fresh.length}\nReplaced here by a newer version: ${newer.length}\nStay as they are: ${kept}\n\n`
    + (healed ? `Missing photos that come back: ${healed}\n\n` : '')
    + (missing ? `⚠️ ${plural(missing, 'photo is', 'photos are')} missing from this file. The text comes back without ${missing === 1 ? 'it' : 'them'}.\n\n` : '')
    + 'Restore now? Nothing on this device is removed.')) return;
  openSheet(`<h3>Restoring…</h3><p>Please keep the app open.</p>`);
  try {
    const blobs = [];
    for (const p of usePhotos) blobs.push({ id: p.id, blob: await (await fetch(p.data)).blob() });
    await DB.putAll(use, blobs);
    [...photoURLs.keys()].forEach(forgetPhoto);
    await loadEntries();
    askPersist();
    closeSheet();
    toast(`Restored ${[use.length && plural(use.length, 'entry', 'entries'), healed && plural(healed, 'missing photo', 'missing photos')].filter(Boolean).join(' and ')}`
      + (missing ? `, but ${plural(missing, 'photo is', 'photos are')} missing` : ''));
    render();
  } catch (e) {
    closeSheet();
    alert('Nothing was restored because of an error: ' + (e && e.message ? e.message : e));
  }
}

// ---------------------------------------------------------------------
// Taps
// ---------------------------------------------------------------------

const actions = {
  back: goBack,
  backup: createBackup,
  saveEntry,
  cancelEdit,
  deleteEntry: el => deleteEntry(el.dataset.id),
  removePhoto: el => removePhoto(el.dataset.id),
  placeHere,
  mood(el) {
    readEditor();
    const v = Number(el.dataset.mood);
    editor.mood = editor.mood === v ? null : v;
    editor.dirty = true;
    document.querySelectorAll('.moods button').forEach(b => b.classList.toggle('on', Number(b.dataset.mood) === editor.mood));
    saveDraft();
  },
  prompt() {
    const t = $('#ed-text');
    const options = PROMPTS.filter(p => p !== t.placeholder);
    t.placeholder = options[Math.floor(Math.random() * options.length)];
    if (!t.value) t.focus();
    else toast(t.placeholder);
  },
  tag(el) {
    state.query = '#' + el.dataset.tag;
    location.hash = '#/';
  },
  month(el) {
    const m = state.calMonth;
    state.calMonth = new Date(m.getFullYear(), m.getMonth() + Number(el.dataset.step), 1);
    // The selected day always belongs to the month on screen:
    // today, otherwise the newest day with an entry, otherwise the 1st.
    const first = dayKey(state.calMonth);
    const today = dayKey(new Date());
    const written = entries.map(e => dayKey(e.date)).find(k => k.slice(0, 7) === first.slice(0, 7));
    state.calDay = today.slice(0, 7) === first.slice(0, 7) ? today : written || first;
    renderCalendar();
  },
  calToday() {
    state.calMonth = null;
    state.calDay = null;
    renderCalendar();
  },
  pickDay(el) {
    state.calDay = el.dataset.day;
    const y = window.scrollY;
    renderCalendar();
    window.scrollTo(0, y);
  },
  viewPhoto(el) {
    if (!el.src) return;
    overlay.className = 'open viewer';
    overlay.innerHTML = `<button class="viewer-close" aria-label="Close">✕</button><img src="${el.src}" alt="">${photoCaption(el.dataset.photo)}`;
  },
};

document.addEventListener('click', ev => {
  const el = ev.target.closest('[data-action]');
  if (!el || !actions[el.dataset.action]) return;
  ev.preventDefault();
  actions[el.dataset.action](el);
});

// Tapping the active tab again clears the search.
$('#tabbar a[data-tab="journal"]').addEventListener('click', () => {
  if (location.hash === '#/' || location.hash === '') { state.query = ''; renderTimeline(); }
});

window.addEventListener('hashchange', () => { navCount++; closeSheet(); render(); });

// Coming back to the app: show the new day and anything another window has changed.
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState !== 'visible' || !state.today) return;
  const changed = await refreshEntries().catch(() => false);
  if (editor || overlay.classList.contains('open')) return;
  if (changed || state.today !== dayKey(new Date())) render();
});

// ---------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------

(async function start() {
  try {
    await loadEntries();
  } catch (e) {
    view.innerHTML = `<div class="empty"><div class="empty-icon">⚠️</div>
      <b>The journal could not be opened</b><p class="muted">${esc(e && e.message ? e.message : e)}</p></div>`;
    return;
  }
  moveOldDraft();
  render();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
