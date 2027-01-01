'use strict';
// Journal – a private diary web app.
// Everything you write is stored only on this device (in the browser's IndexedDB).
// Nothing is ever sent to a server. Backups are files you save yourself.
// With a password set, entries, photos and drafts are stored encrypted (see "Protection").

const $ = (sel, el = document) => el.querySelector(sel);
const view = $('#view');
const topbar = $('#topbar');
const overlay = $('#overlay');

const APP_ID = 'my-journal';
const DRAFT_PREFIX = 'journal-draft:';     // drafts of versions 2 to 4, moved to the database at the start
const OLD_DRAFT_KEY = 'journal-draft';     // used by version 1
const LAST_BACKUP_KEY = 'journal-last-backup';
const BACKUP_REMIND_DAYS = 7;
const LOCK_AFTER_MINUTES = 5;              // in the background
const MIN_PASSWORD = 12;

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
const state = { query: '', calMonth: null, calDay: null, today: null, map: null };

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
// Protection: everything is encrypted with a random key (AES-256-GCM). That key is
// stored only in a locked form (the "vault"), which opens with the password.
// The open key lives in memory only, so closing or reloading the app locks it.
// ---------------------------------------------------------------------

let session = null;    // { vid, key, passKey, salt, rounds } while a protected journal is open
let locked = false;    // the journal is protected and the password was not entered yet
let busy = 0;          // backup, restore or encryption is running: do not lock now
let unreadable = 0;    // stored entries that could not be decrypted

const PBKDF2_ROUNDS = 600000;
const MAX_ROUNDS = 5000000;
const bytes = text => new TextEncoder().encode(text);
const randomBytes = n => crypto.getRandomValues(new Uint8Array(n));
const normalPassword = p => p.normalize('NFKC'); // the same letters on every keyboard

async function deriveKey(password, salt, rounds) {
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > MAX_ROUNDS) throw new Error('unknown password settings');
  const base = await crypto.subtle.importKey('raw', bytes(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: rounds, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
const importKey = raw => crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);

// Each record is tied to its place (store and id), so records cannot be swapped unnoticed.
const label = (store, id) => bytes(`journal:${store}:${id}`);
async function seal(store, value, key = session && session.key) {
  if (!key) return value;
  const plain = store === 'photos' ? await value.blob.arrayBuffer() : bytes(JSON.stringify(value));
  const iv = randomBytes(12);
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: label(store, value.id) }, key, plain);
  return { id: value.id, iv, data, ...(store === 'photos' ? { type: value.blob.type } : {}) };
}
async function unseal(store, rec) {
  if (!rec || !rec.iv) return rec; // not encrypted
  if (!session) throw new Error('The journal is locked.');
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: rec.iv, additionalData: label(store, rec.id) }, session.key, rec.data);
  return store === 'photos' ? { id: rec.id, blob: new Blob([plain], { type: rec.type || 'image/jpeg' }) }
    : JSON.parse(new TextDecoder().decode(plain));
}

// ---------------------------------------------------------------------
// Database (IndexedDB): "entries", "photos", "drafts" and "meta" (the vault)
// ---------------------------------------------------------------------

const DB = (() => {
  let opening;
  function open() {
    if (!opening) opening = new Promise((resolve, reject) => {
      const req = indexedDB.open('journal', 2);
      req.onupgradeneeded = () => {
        const db = req.result;
        for (const name of ['entries', 'photos', 'drafts', 'meta']) {
          if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: 'id' });
        }
      };
      req.onblocked = () => {
        view.innerHTML = `<div class="empty"><div class="empty-icon">🪟</div><b>Journal is open in another window</b>
          <p class="muted">Please close the other window, so this one can finish the update.</p></div>`;
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => { db.close(); opening = null; }; // let a newer version update
        resolve(db);
      };
      req.onerror = () => { opening = null; reject(req.error); };
    });
    return opening;
  }
  async function read(stores, fn) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(stores, 'readonly');
      const reqs = [].concat(fn(tx));
      tx.oncomplete = () => resolve(reqs.map(r => r.result));
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  }
  // Every change first checks that the protection is still the one this window knows.
  // Otherwise a second window could write readable text into a protected journal.
  async function write(stores, fn) {
    const db = await open();
    const mine = session ? session.vid : null;
    return new Promise((resolve, reject) => {
      const tx = db.transaction([...stores, 'meta'], 'readwrite');
      let changed = false;
      const check = tx.objectStore('meta').get('vault');
      check.onsuccess = () => {
        if ((check.result ? check.result.vid : null) !== mine) { changed = true; tx.abort(); } else fn(tx);
      };
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(changed
        ? new Error('The protection was changed in another window. Please close the app and open it again.') : tx.error);
    });
  }
  return {
    // All readable records, plus how many could not be decrypted.
    async all(store) {
      const [recs] = await read([store], tx => tx.objectStore(store).getAll());
      const done = await Promise.allSettled(recs.map(r => unseal(store, r)));
      const list = done.filter(d => d.status === 'fulfilled').map(d => d.value);
      return { list, failed: recs.length - list.length };
    },
    async get(store, id) { return unseal(store, (await read([store], tx => tx.objectStore(store).get(id)))[0]); },
    async raw(store, id) { return (await read([store], tx => tx.objectStore(store).get(id)))[0]; },
    async put(store, value) {
      const rec = await seal(store, value);
      return write([store], tx => tx.objectStore(store).put(rec));
    },
    del: (store, id) => write([store], tx => tx.objectStore(store).delete(id)),
    async keys(store) { return (await read([store], tx => tx.objectStore(store).getAllKeys()))[0]; },
    // Write everything or nothing (for restoring).
    async putAll(entryList, photoList) {
      const p = await Promise.all(photoList.map(x => seal('photos', x)));
      const e = await Promise.all(entryList.map(x => seal('entries', x)));
      return write(['entries', 'photos'], tx => {
        for (const x of p) tx.objectStore('photos').put(x);
        for (const x of e) tx.objectStore('entries').put(x);
      });
    },
    async vault() { return (await read(['meta'], tx => tx.objectStore('meta').get('vault')))[0] || null; },
    putVault: vault => write([], tx => tx.objectStore('meta').put(vault)),
    // Only changes the mark, so a password changed at the same moment is kept.
    markConverted: () => write([], tx => {
      const s = tx.objectStore('meta');
      const now = s.get('vault');
      now.onsuccess = () => s.put({ ...now.result, converted: true });
    }),
    // Replace a readable record by its encrypted copy, unless it was deleted or replaced meanwhile.
    async lockRecord(store, rec) {
      return write([store], tx => {
        const s = tx.objectStore(store);
        const now = s.get(rec.id);
        now.onsuccess = () => { if (now.result && !now.result.iv) s.put(rec); };
      });
    },
  };
})();

async function makeVault(password, rawKey, vid, converted) {
  const salt = randomBytes(16), iv = randomBytes(12);
  const passKey = await deriveKey(normalPassword(password), salt, PBKDF2_ROUNDS);
  const wrapped = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: label('meta', vid) }, passKey, rawKey);
  return { id: 'vault', vid, kdf: 'PBKDF2-SHA256', rounds: PBKDF2_ROUNDS, salt, iv, wrapped, converted };
}
// Opens the vault. Returns null if the password is wrong.
async function openVault(vault, password) {
  const passKey = await deriveKey(normalPassword(password), vault.salt, vault.rounds);
  let raw;
  try {
    raw = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: vault.iv, additionalData: label('meta', vault.vid) }, passKey, vault.wrapped);
  } catch (e) { return null; }
  return { raw, session: { vid: vault.vid, key: await importKey(raw), passKey, salt: vault.salt, rounds: vault.rounds } };
}

// Encrypt everything that is still readable. Goes record by record, so it can be
// interrupted at any time and carries on at the next unlock. Returns how many are left.
async function encryptStored(progress = () => {}) {
  const todo = [];
  for (const store of ['entries', 'drafts', 'meta', 'photos']) for (const id of await DB.keys(store)) todo.push([store, id]);
  let left = 0, n = 0;
  for (const [store, id] of todo) {
    try {
      const rec = await DB.raw(store, id);
      if (rec && !rec.iv) {
        const closed = await seal(store, rec);
        await unseal(store, closed); // only replace the original if the copy really opens again
        await DB.lockRecord(store, closed);
      }
    } catch (e) { left++; }
    progress(++n, todo.length);
  }
  if (!left) await DB.markConverted();
  return left;
}

const channel = 'BroadcastChannel' in window ? new BroadcastChannel('journal') : null;
// The protection was changed in another window: start again with the new one.
if (channel) channel.onmessage = reloadSafely;

// Reloading removes the key and everything readable from memory. Drafts are kept.
function lockNow() { if (session) reloadSafely(); }
async function reloadSafely() {
  document.body.classList.add('covered');
  const settled = (async () => { await photoWork; await draftWork; })().catch(() => {});
  await Promise.race([settled, new Promise(r => setTimeout(r, 15000))]);
  location.reload();
}

async function loadEntries() {
  const { list, failed } = await DB.all('entries');
  entries = list.map(normalize);
  unreadable = failed;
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

// The place of the whole entry (from Day One): position and names.
function cleanPlace(p) {
  if (!p || !validPlace(p.lat, p.lon)) return null;
  const out = { lat: p.lat, lon: p.lon };
  for (const k of ['name', 'city', 'region', 'country']) if (typeof p[k] === 'string' && p[k]) out[k] = p[k].slice(0, 200);
  return out;
}
// Videos are not stored in Journal yet, only which ones belong to the entry.
function cleanVideos(list) {
  return (Array.isArray(list) ? list : []).filter(v => v && typeof v.file === 'string').map(v => ({
    file: v.file.slice(0, 200), seconds: Number.isFinite(v.seconds) ? v.seconds : 0,
    ...(validPlace(v.lat, v.lon) ? { lat: v.lat, lon: v.lon } : {}),
  }));
}
// Where an imported entry comes from: its original time and time zone, and when it was imported.
function cleanOrigin(o) {
  if (!o || o.from !== 'dayone') return null;
  const text = v => (typeof v === 'string' ? v.slice(0, 60) : '');
  return { from: 'dayone', date: text(o.date), zone: text(o.zone), imported: text(o.imported) };
}

function normalize(e) {
  const photos = Array.isArray(e.photos) ? e.photos : [];
  return {
    id: e.id, date: e.date, title: e.title || '', text: e.text || '',
    mood: e.mood || null, tags: Array.isArray(e.tags) ? e.tags : [],
    photos, photoInfo: cleanPhotoInfo(e.photoInfo, photos),
    created: e.created || e.date, updated: e.updated || e.date,
    place: cleanPlace(e.place), videos: cleanVideos(e.videos), origin: cleanOrigin(e.origin),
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
    const p = await DB.get('photos', id).catch(() => null);
    photoURLs.set(id, p ? URL.createObjectURL(p.blob) : '');
  }
  return photoURLs.get(id);
}
// Photos are opened only when they come close to the screen: a long journal has hundreds.
let photoWatch = null;
function hydratePhotos(root = view) {
  const images = [...root.querySelectorAll('img[data-photo]:not([src])')];
  if (!('IntersectionObserver' in window)) { showPhotos(images); return; }
  if (!photoWatch) {
    photoWatch = new IntersectionObserver(seen => {
      const near = seen.filter(s => s.isIntersecting || !s.target.isConnected).map(s => s.target);
      near.forEach(img => photoWatch.unobserve(img));
      showPhotos(near.filter(img => img.isConnected));
    }, { rootMargin: '800px 0px' });
  }
  // The cards beside the screen are ready before they are swiped in.
  const beside = images.filter(img => img.classList.contains('memory-photo'));
  showPhotos(beside);
  images.filter(img => !beside.includes(img)).forEach(img => photoWatch.observe(img));
}
async function showPhotos(images) {
  for (const img of images) {
    if (!img.isConnected) continue;
    const url = await photoURL(img.dataset.photo);
    if (url) img.src = url;
    else if (img.classList.contains('memory-photo')) img.remove(); // the coloured card stays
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
  if (locked) { renderLock(); return; }
  const [name = '', a = '', ] = location.hash.replace(/^#\/?/, '').split('/');
  window.scrollTo(0, 0);
  if (!['new', 'edit', 'draft'].includes(name)) editor = null;
  // A new day has started since the last page: the calendar goes back to today.
  const today = dayKey(new Date());
  if (state.today !== today) { state.today = today; state.calMonth = null; state.calDay = null; }
  if (name === 'calendar') renderCalendar();
  else if (name === 'map') renderMap();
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
  return last ? entries.filter(e => new Date(e.updated) > new Date(last)
    || (e.origin && new Date(e.origin.imported) > new Date(last))).length : entries.length;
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

function protectBanner() {
  const warn = unreadable ? `<div class="banner warn"><b>${plural(unreadable, 'entry', 'entries')} could not be opened</b>
    <span class="small">The stored data is damaged. Nothing was deleted. Keep your older backups: restoring one can bring the text back.</span></div>` : '';
  if (session || !crypto.subtle) return warn;
  return `${warn}<div class="banner"><b>Lock your journal</b>
    <span class="small">Set a password, so nobody else can read your entries and photos.</span>
    <button class="primary" data-action="protect">Set a password</button></div>`;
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
  const cards = old.map(e => {
    const ago = year - new Date(e.date).getFullYear();
    const { title, body } = splitTitle(e);
    const town = e.place ? e.place.city || e.place.name || '' : '';
    // Without any text, the place says more than the word "Photo".
    const named = e.title.trim() || e.text.trim();
    const more = [new Date(e.date).getFullYear(), named ? town : '',
      e.photos.length > 1 ? plural(e.photos.length, 'photo', 'photos') : ''].filter(Boolean).join(' · ');
    return `<a class="memory-card${e.photos.length ? '' : ' plain'}" href="#/entry/${encodeURIComponent(e.id)}">
      ${e.photos.length ? `<img class="memory-photo" data-photo="${esc(e.photos[0])}" alt="">` : ''}
      <span class="memory-ago">${plural(ago, 'year', 'years')} ago</span>
      <span class="memory-text">
        <b>${esc(named ? title : town || title)}</b>
        ${body && !e.photos.length ? `<span class="memory-body">${esc(body.slice(0, 240))}</span>` : ''}
        <small>${esc(more)}</small>
      </span></a>`;
  }).join('');
  return `<section class="memories" aria-label="On this day">
    <div class="memories-head"><b>On this day</b><span>${fmt(today, { day: 'numeric', month: 'long' })}</span></div>
    <div class="memory-row${old.length === 1 ? ' single' : ''}">${cards}</div></section>`;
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
  $('#extras').innerHTML = q ? '' : unfinished() + protectBanner() + backupBanner() + onThisDay();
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
      ${entryPlaceButton(e)}
      ${e.title ? `<h2>${esc(e.title)}</h2>` : ''}
      ${m ? `<span class="mood-chip">${m.e} ${m.l}</span>` : ''}
      ${photos}
      ${e.text ? `<div class="etext">${esc(e.text)}</div>` : ''}
      ${e.tags.length ? `<div class="tags">${e.tags.map(t =>
        `<button class="tag" data-action="tag" data-tag="${esc(t)}">#${esc(t)}</button>`).join('')}</div>` : ''}
    </article>
    ${entryPlace(e)}${placeLine(e)}${mapButton(e)}${streetMapLine(e)}${videoLine(e)}
    <p class="section-foot">${wordCount(e.title + ' ' + e.text)} words${e.updated && e.updated !== e.created
      ? ` · edited ${fmt(e.updated, { day: 'numeric', month: 'short', year: 'numeric' })}` : ''}</p>
    <button class="danger-btn" data-action="deleteEntry" data-id="${esc(e.id)}">Delete entry</button>`;
  hydratePhotos();
  nameEntryPlace(e);
}

// The exact place, if more is known than the town below the date.
function entryPlace(e) {
  const p = e.place;
  if (!p || !p.name || !p.city || p.name === p.city) return '';
  const names = [...new Set([p.name, p.city, p.country].filter(Boolean))];
  return `<p class="section-foot">📍 ${esc(names.join(', ') || formatPlace(p))}</p>`;
}
function mapButton(e) {
  return e.place || placedPhotos(e).length
    ? `<button class="tb map-open" data-action="showOnMap" data-id="${esc(e.id)}">Show on my map</button>` : '';
}
function streetMapLine(e) {
  return e.place ? `${streetMapLink(e.place, 'tb map-open')}<p class="section-foot street-note">${STREET_MAP_NOTE}</p>` : '';
}
function videoLine(e) {
  if (!e.videos.length) return '';
  const length = s => `${Math.floor(s / 60)}:${pad(Math.round(s) % 60)}`;
  return `<p class="section-foot">🎬 ${plural(e.videos.length, 'video', 'videos')} (${e.videos.map(v => length(v.seconds)).join(', ')}).
    Videos are not in Journal yet. Please keep your Day One files.</p>`;
}

function placeLine(e) {
  const n = placedPhotos(e).length, all = e.photos.length;
  if (!all) return '';
  return `<p class="section-foot">${n && n < all ? `${n} of ${all} photos have a location. ` : ''}Tap a photo to ${
    n ? 'see or change where it was taken' : 'add where it was taken'}.</p>`;
}
const formatPlace = ({ lat, lon }) =>
  `${Math.abs(lat).toFixed(4)}° ${lat < 0 ? 'S' : 'N'}, ${Math.abs(lon).toFixed(4)}° ${lon < 0 ? 'W' : 'E'}`;

// Opens one place on openstreetmap.org, with streets. Nothing is sent before the link is tapped.
const STREET_MAP_NOTE = '“Show streets” sends this one place to OpenStreetMap.';
function streetMapLink({ lat, lon }, look) {
  const at = [lat, lon].map(n => Number(n).toFixed(5)); // about one metre
  return `<a class="${look}" href="https://www.openstreetmap.org/?mlat=${at[0]}&amp;mlon=${at[1]}#map=17/${at[0]}/${at[1]}" target="_blank" rel="noopener noreferrer">Show streets</a>`;
}

// Where and when a photo was taken, shown below the opened photo.
function photoCaption(id) {
  const e = entries.find(x => x.photos.includes(id));
  const info = (e && e.photoInfo[id]) || {};
  const placed = 'lat' in info;
  // The time is shown as it was at the place of the photo, so the time zone is left out.
  const taken = info.taken ? fmt(info.taken.slice(0, 19), { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
  return `<div class="caption">
    ${taken ? `<div>${taken}</div>` : ''}
    <div>${placed ? `📍 <span id="caption-place">${formatPlace(info)}</span>` : 'No location saved'}</div>
    ${placed ? `${streetMapLink(info, 'map-link')}
      <small>${STREET_MAP_NOTE}</small>` : ''}
    ${e ? `<button class="map-link" data-action="setPhotoPlace" data-id="${esc(e.id)}" data-place="${esc(id)}">${placed ? 'Change location' : 'Add location'}</button>` : ''}
  </div>`;
}

async function deleteEntry(id) {
  const e = entries.find(x => x.id === id);
  if (!e || !confirm('Delete this entry? This cannot be undone.')) return;
  for (const p of e.photos) { await DB.del('photos', p); forgetPhoto(p); }
  await DB.del('entries', id);
  const draft = readDraft(id);
  if (draft) for (const p of draft.added) { await DB.del('photos', p); forgetPhoto(p); }
  storeDraft(id, null);
  entries = entries.filter(x => x.id !== id);
  toast('Entry deleted');
  goBack();
}

// ---------------------------------------------------------------------
// Editor (new entry / edit entry)
// ---------------------------------------------------------------------

// Drafts: text and photo ids that are not saved yet. They survive closing the app.
// A new entry has its own draft ("new:..."), an edited entry uses the entry's id.
// They are kept in memory and written to the database (encrypted, if protected) right away.
const drafts = new Map();
const draftQueue = new Map();
let draftWork = Promise.resolve();
let draftWriting = false;
let draftWarned = false;

function storeDraft(key, draft) {
  const copy = draft && JSON.parse(JSON.stringify(draft));
  if (copy) drafts.set(key, copy); else drafts.delete(key);
  draftQueue.set(key, copy);
  if (!draftWriting) { draftWriting = true; draftWork = writeDrafts(); }
}
async function writeDrafts() {
  while (draftQueue.size) {
    const [key, draft] = draftQueue.entries().next().value;
    draftQueue.delete(key);
    try {
      if (draft) await DB.put('drafts', { id: key, draft });
      else await DB.del('drafts', key);
    } catch (e) {
      if (!draftWarned) { draftWarned = true; toast('This text cannot be kept as a draft. Please save it before leaving.'); }
    }
  }
  draftWriting = false;
}
async function loadDrafts() {
  await draftWork;
  const { list } = await DB.all('drafts');
  drafts.clear();
  for (const d of list) drafts.set(d.id, d.draft);
}
function readDraft(key) {
  const d = drafts.get(key);
  if (!d) return null;
  const list = v => (Array.isArray(v) ? v : []);
  return {
    ...d, key, date: d.date || toLocalInput(new Date()), title: d.title || '', text: d.text || '', tags: d.tags || '',
    mood: d.mood || null, photos: Array.isArray(d.photos) ? d.photos : null, added: list(d.added), removed: list(d.removed),
  };
}
const hasContent = d => !!(d.title.trim() || d.text.trim() || d.tags.trim() || d.mood || (d.photos || []).length);

function listDrafts() {
  return [...drafts.keys()].map(readDraft)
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
  if (ed.isNew && !ed.loading && !hasContent(ed)) { if (drafts.has(ed.key)) storeDraft(ed.key, null); return; }
  storeDraft(ed.key, {
    session, id, date: date || ed.startDate, title, text, mood, tags, photos, photoInfo, added: [...ed.added], removed: [...ed.removed],
  });
}
// Earlier versions kept drafts in the browser's simple storage, which cannot be encrypted.
async function moveOldDrafts() {
  const move = async (from, key, draft) => {
    await DB.put('drafts', { id: key, draft });
    storageDel(from); // only after the copy is safe
  };
  const names = [];
  try { for (let i = 0; i < localStorage.length; i++) names.push(localStorage.key(i)); } catch (e) { return; }
  for (const name of names) {
    if (name !== OLD_DRAFT_KEY && !name.startsWith(DRAFT_PREFIX)) continue;
    let d = null;
    try { d = JSON.parse(storageGet(name) || 'null'); } catch (e) { /* a broken draft */ }
    if (!d || typeof d !== 'object') { storageDel(name); continue; }
    if (name !== OLD_DRAFT_KEY) { await move(name, name.slice(DRAFT_PREFIX.length), d); continue; }
    if (!d.key) { storageDel(name); continue; }
    const number = newId(); // version 1 had a single draft
    await move(name, d.key === 'new' ? 'new:' + number : d.key, { ...d, session: number });
  }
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
        You can also choose a place after saving: tap the photo.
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
  button.disabled = true;
  button.textContent = 'Finding your location…';
  try {
    const { lat, lon } = await currentPosition();
    if (editor !== ed || ed.saving) return; // the editor was left in the meantime
    for (const p of ed.photos) {
      if (ed.added.has(p) && !('lat' in (ed.photoInfo[p] || {}))) ed.photoInfo[p] = { ...ed.photoInfo[p], lat, lon };
    }
    ed.dirty = true;
    saveDraft(ed);
    renderEditorPhotos();
    toast('Location added');
  } catch (e) {
    if (editor !== ed) return;
    alert(e.message);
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
    const { place, videos, origin } = entries.find(x => x.id === ed.id) || {}; // not editable here
    const entry = normalize({
      place, videos, origin,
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
  storeDraft(ed.key, null);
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
  storeDraft(ed.key, null);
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
  const record = await backupRecord();
  const inBackup = new Set(record.packs.flatMap(p => p.photos));
  const newPhotos = new Set(refs.filter(p => stored.has(p) && !inBackup.has(p))).size;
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
      <button class="row action" data-action="backup">⬆︎ Save a backup</button>
      <label class="row action">⬇︎ Restore from backup files<input type="file" id="restore-file" multiple hidden></label>
      ${record.packs.length ? '<button class="row action" data-action="backupAll">↻ Save all photos again</button>' : ''}
    </div>
    <p class="section-foot">${last
      ? `Last backup: ${fmtLong(last)}, ${fmtTime(last)}. ${changed ? `${plural(changed, 'entry has', 'entries have')} been added or edited since.` : 'Nothing was added or edited since.'}`
      : 'You have not saved a backup on this device yet.'}<br>
      ${newPhotos ? `${plural(newPhotos, 'photo is', 'photos are')} not in a backup yet.<br>` : ''}
      A backup has one text file with all entries, and photo files with only the photos that are new.
      <b>Keep all photo files:</b> each one has different photos. Of the text files, the newest is enough.
      Store them outside this device, and check that they arrived. ${session
      ? 'They are locked with your journal password.' : 'Without a password, anyone who gets the files can read them.'}
      Restoring never removes entries, and the newer version of an entry is kept.</p>

    <div class="section-head">Import</div>
    <div class="card">
      <label class="row action">📥 Import from Day One<input type="file" id="dayone-file" accept=".zip,application/zip" multiple hidden></label>
    </div>
    <p class="section-foot">Choose the JSON export files (.zip) from Day One, best on a computer. Nothing is uploaded, and your files are not changed.
      Entries that are already here are not imported twice.</p>

    <div class="section-head">Protection</div>
    <div class="card">${session ? `
      <button class="row action" data-action="lock">🔒 Lock now</button>
      <button class="row action" data-action="changePassword">Change password</button>` : crypto.subtle ? `
      <button class="row action" data-action="protect">🔒 Set a password</button>` : ''}
      <div class="row small">${session
        ? `Your entries, photos and drafts are stored encrypted on this device and are not sent to any server.
           The app locks when it is closed, and after ${LOCK_AFTER_MINUTES} minutes in the background.`
        : `Your journal is stored on this device, in this app. It is not sent to any server.
           It is not locked yet: anyone who can use this device unlocked can read it.`}</div>
    </div>
    ${session ? '<p class="section-foot">If you forget the password, nobody can open your journal or its locked backups.</p>' : ''}
    <p class="section-foot">⚠️ Deleting the app icon or clearing the website data deletes the journal.
      Without a backup it cannot be brought back. Updates install themselves.<br>
      Protected from automatic clean-up by the browser: ${persisted ? 'yes' : 'no'}.</p>`;

  $('#restore-file').addEventListener('change', ev => {
    const files = [...ev.target.files];
    ev.target.value = '';
    if (files.length) whileBusy(restoreFiles)(files);
  });
  $('#dayone-file').addEventListener('change', ev => {
    const files = [...ev.target.files];
    ev.target.value = '';
    if (files.length) whileBusy(importDayOne)(files);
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

// Backups made before version 6: a single text file with everything in it.
async function unlockText(obj, key) {
  const iv = new Uint8Array(await b64ToBuf(obj.iv));
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, await b64ToBuf(obj.data)));
}
async function decryptText(obj, password) {
  const salt = new Uint8Array(await b64ToBuf(obj.salt));
  const rounds = obj.rounds || 310000;
  try { return await unlockText(obj, await deriveKey(normalPassword(password), salt, rounds)); } catch (e) {
    if (normalPassword(password) === password) throw e;
    return unlockText(obj, await deriveKey(password, salt, rounds)); // files from before version 5
  }
}

// Bottom sheet helpers
function openSheet(html) {
  overlay.className = 'open';
  overlay.innerHTML = `<div class="sheet">${html}</div>`;
}
let sheetClosed = null; // tells a waiting question that its sheet was closed
function closeSheet() {
  overlay.className = '';
  overlay.innerHTML = '';
  if (sheetClosed) { const tell = sheetClosed; sheetClosed = null; tell(); }
}
overlay.addEventListener('click', ev => {
  if (ev.target.closest('.caption')) return; // the map link and the text stay usable
  if (ev.target === overlay || overlay.classList.contains('viewer')) closeSheet();
});

function askBackupPassword() {
  return new Promise(resolve => {
    openSheet(`<form id="pw-form">
      <h3>Save a backup</h3>
      <p>Choose a password for this backup. Without it nobody – not even you – can open the files,
        so write it down somewhere safe.</p>
      <input type="password" id="pw1" placeholder="Password" autocomplete="new-password">
      <input type="password" id="pw2" placeholder="Repeat password" autocomplete="new-password">
      <button class="primary" type="submit">Create locked backup</button>
      <button class="secondary" type="button" id="pw-open">Save without a password</button>
      <button class="secondary" type="button" id="pw-cancel">Cancel</button>
    </form>`);
    sheetClosed = () => resolve(null);
    $('#pw-cancel').onclick = closeSheet;
    $('#pw-form').onsubmit = ev => {
      ev.preventDefault();
      const a = $('#pw1').value, b = $('#pw2').value;
      if (!a) { toast('Please enter a password'); return; }
      if (a !== b) { toast('The two passwords are different'); return; }
      resolve(a);
    };
    $('#pw-open').onclick = () => {
      if (confirm('Anyone who gets these files can read your journal. Save it without a password?')) resolve('');
    };
  });
}

function askRestorePassword(name) {
  return new Promise(resolve => {
    openSheet(`<form id="pw-form">
      <h3>This backup is locked</h3>
      <p>Enter the password you chose when you saved it.${name ? `<br>${esc(name)}` : ''}</p>
      <input type="password" id="pw1" placeholder="Password" autocomplete="current-password">
      <button class="primary" type="submit">Unlock</button>
      <button class="secondary" type="button" id="pw-cancel">Cancel</button>
    </form>`);
    $('#pw1').focus();
    sheetClosed = () => resolve(null);
    $('#pw-cancel').onclick = closeSheet;
    $('#pw-form').onsubmit = ev => { ev.preventDefault(); resolve($('#pw1').value); };
  });
}

// While this runs, the app does not lock itself.
const whileBusy = fn => async (...args) => {
  busy++;
  try { return await fn(...args); } finally { busy--; }
};

// What is already in a backup: one item per photo file, with its key and the photos in it.
// The key is repeated in every text file, so old photo files still open after a password change.
async function backupRecord() {
  const r = await DB.get('meta', 'backup').catch(() => null); // unreadable: all photos are saved again
  return { id: 'backup', packs: r && Array.isArray(r.packs) ? r.packs : [] };
}

// Backup files (version 6 and later), all numbers are 32 bit:
//   "JRNLBAK2" | length + header (JSON) | then for each part: length, iv (12 bytes), data
// Every file has its own random key, which is stored in the header locked with the password.
// Each part is tied to the header and its position, so missing or swapped parts are noticed.
const MAGIC = bytes('JRNLBAK2');
const PACK_SIZE = 40e6;
const MAX_HEADER = 10000;
function number32(n) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n);
  return b;
}
function partLabel(head, index) {
  const b = new Uint8Array(head.length + 4);
  b.set(head);
  b.set(number32(index), head.length);
  return b;
}

// What a new backup is locked with: the journal password, a password just for this backup, or nothing.
async function backupLock(password) {
  if (session) return { key: session.passKey, salt: session.salt, rounds: session.rounds };
  if (!password) return null;
  const salt = randomBytes(16);
  return { key: await deriveKey(normalPassword(password), salt, PBKDF2_ROUNDS), salt, rounds: PBKDF2_ROUNDS };
}

async function writeBackupFile(kind, name, lock, exported, parts) {
  const id = newId();
  const raw = lock && randomBytes(32);
  const key = lock && await importKey(raw);
  const header = { app: APP_ID, format: 2, kind, file: id, exported, parts: parts.length };
  if (lock) {
    const iv = randomBytes(12);
    const wrapped = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: label('backup', id) }, lock.key, raw);
    header.lock = { cipher: 'AES-256-GCM', kdf: 'PBKDF2-SHA256', rounds: lock.rounds,
      salt: await bufToB64(lock.salt), iv: await bufToB64(iv), key: await bufToB64(wrapped) };
  }
  const head = bytes(JSON.stringify(header));
  const out = [MAGIC, number32(head.length), head];
  for (let i = 0; i < parts.length; i++) {
    const plain = parts[i] instanceof Blob ? await parts[i].arrayBuffer() : parts[i];
    const iv = lock ? randomBytes(12) : new Uint8Array(12);
    const data = lock ? await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: partLabel(head, i) }, key, plain) : plain;
    out.push(number32(data.byteLength), iv, data);
  }
  return { id, name, key: raw ? await bufToB64(raw) : null, file: new File(out, name, { type: 'application/octet-stream' }) };
}

const sizeText = n => (n > 1e6 ? (n / 1e6).toFixed(1) + ' MB' : Math.ceil(n / 1e3) + ' KB');

async function createBackup(all) {
  if (!(await DB.keys('entries')).length) { toast('There is nothing to back up yet'); return; }
  if (session) {
    const vault = await DB.vault(); // the password may have been changed in another window
    if (!vault || String(vault.salt) !== String(session.salt)) { lockNow(); return; }
  }
  const password = session ? null : await askBackupPassword();
  if (!session && password === null) return;
  openSheet(`<h3>Preparing backup…</h3><p>Reading your entries.</p>`);
  try {
    const now = new Date();
    const lock = await backupLock(password);
    // Always read what is really stored, not what this screen happens to show.
    const { list, failed } = await DB.all('entries');
    const record = all === true ? { id: 'backup', packs: [] } : await backupRecord();
    const saved = new Set(record.packs.flatMap(p => p.photos));
    const stored = new Set(await DB.keys('photos'));
    const entryList = list.map(normalize);
    const used = [...new Set(entryList.flatMap(e => e.photos))];
    const todo = used.filter(p => stored.has(p) && !saved.has(p));
    await backupStep({
      lock, record, todo, failed, entryList, takenAt: now.toISOString(), total: todo.length, number: 0,
      stamp: `${dayKey(now)}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`,
      missing: used.filter(p => !stored.has(p) && !saved.has(p)).length,
    });
  } catch (e) { backupFailed(e); }
}
function backupFailed(e) {
  closeSheet();
  alert('The backup could not be created: ' + (e && e.message ? e.message : e));
}

// One step: a photo file, if photos are left, and at the very end the text file.
// A finished photo file is remembered, so an interrupted backup carries on from there.
async function backupStep(job) {
  const done = job.total - job.todo.length;
  openSheet(`<h3>Preparing backup…</h3><p>${job.total ? `${done} of ${plural(job.total, 'new photo', 'new photos')} saved. ` : ''}Please keep the app open.</p>`);
  const photos = [];
  let size = 0, pack = null;
  while (job.todo.length && size < PACK_SIZE) {
    const id = job.todo.shift();
    const p = await DB.get('photos', id).catch(() => null);
    if (!p) { job.missing++; continue; }
    photos.push(p);
    size += p.blob.size;
  }
  if (photos.length) {
    job.number++;
    const index = bytes(JSON.stringify(photos.map(p => ({ id: p.id, type: p.blob.type }))));
    const made = await writeBackupFile('photos', `journal-photos-${job.stamp}-${job.number}.journal`, job.lock, job.takenAt,
      [index, ...photos.map(p => p.blob)]);
    pack = { file: made.file, info: { file: made.id, name: made.name, key: made.key, photos: photos.map(p => p.id) } };
  }
  // Browsers may block a second download, so there the text file gets a step of its own.
  const last = !job.todo.length && (!pack || canShare([pack.file]));
  const files = pack ? [pack.file] : [];
  const packs = pack ? [...job.record.packs, pack.info] : job.record.packs;
  if (last) {
    const text = await writeBackupFile('text', `journal-text-${job.stamp}.journal`, job.lock, job.takenAt,
      [bytes(JSON.stringify({ entries: job.entryList, packs }))]);
    files.push(text.file);
  }

  // iPhone only allows sharing right after a tap, so ask for one more tap.
  const unsaved = last ? listDrafts().length : 0;
  openSheet(`<h3>${!last ? `Photo file ${job.number} is ready` : job.missing || job.failed ? 'Backup ready, but not complete' : 'Backup ready'}</h3>
    <p>${last ? `${plural(job.entryList.length, 'entry', 'entries')}${photos.length ? ' and ' : ''}` : ''}${photos.length ? plural(photos.length, 'photo', 'photos') : ''}
      · ${plural(files.length, 'file', 'files')} · ${sizeText(files.reduce((n, f) => n + f.size, 0))}
      · ${session ? 'locked with your journal password' : job.lock ? 'locked with your password' : 'not locked'}</p>
    ${last ? '' : job.todo.length ? `<p>${plural(job.todo.length, 'more photo follows', 'more photos follow')}. You can stop at any time and continue later.</p>`
      : '<p><b>One more step:</b> the text file with all your entries comes next. Without it, the photos cannot be restored.</p>'}
    ${last && job.missing ? `<p>⚠️ ${plural(job.missing, 'photo is', 'photos are')} missing on this device and not in this backup. Keep your older backups.</p>` : ''}
    ${last && job.failed ? `<p>⚠️ ${plural(job.failed, 'entry', 'entries')} could not be opened and ${job.failed === 1 ? 'is' : 'are'} not in this backup. Keep your older backups.</p>` : ''}
    ${unsaved ? `<p>${plural(unsaved, 'unsaved draft is', 'unsaved drafts are')} not included.</p>` : ''}
    <p>Save everything in one private folder outside this device, for example in Proton Drive.
      ${packs.length ? '<b>Keep the older photo files</b>, each one has different photos.' : ''}</p>
    <button class="primary" id="share-btn">${files.length > 1 ? 'Save backup files' : 'Save backup file'}</button>
    <button class="secondary" id="share-cancel">${last ? 'Cancel' : 'Continue later'}</button>`);
  $('#share-cancel').onclick = closeSheet;
  $('#share-btn').onclick = whileBusy(async () => {
    const button = $('#share-btn');
    if (button.disabled) return;
    button.disabled = true;
    const how = await saveFiles(files);
    if (!how) { button.disabled = false; return; }
    try {
      if (pack) {
        job.record.packs = packs;
        await DB.put('meta', job.record);
      }
      if (!last) { await backupStep(job); return; }
    } catch (e) { backupFailed(e); return; }
    storageSet(LAST_BACKUP_KEY, job.takenAt);
    closeSheet();
    toast(how === 'shared' ? 'Files handed over. Please check that they arrived.' : 'Download started. Please check that it arrived.');
    await refreshEntries();
    render();
  });
}

const canShare = files => !!(navigator.canShare && navigator.canShare({ files }));
async function saveFiles(files) {
  if (canShare(files)) {
    try {
      // No title: iOS would save it as an extra "Text.txt" file.
      await navigator.share({ files });
      return 'shared';
    } catch (e) {
      if (e.name === 'AbortError') return false;
    }
  }
  for (const file of files) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file);
    a.download = file.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    await new Promise(r => setTimeout(r, 400)); // browsers drop downloads that start at the same time
  }
  return 'downloaded';
}

// ---- Restoring

async function restoreFiles(files) {
  const packs = [];
  for (const f of files) {
    const start = new Uint8Array(await f.slice(0, MAGIC.length).arrayBuffer());
    if (start.length === MAGIC.length && start.every((b, i) => b === MAGIC[i])) packs.push(f);
    else await restoreBackup(f);
  }
  if (packs.length) await restorePacks(packs);
}

// Reads a backup file part by part, so large files do not fill the memory.
async function openBackupFile(file) {
  const number = async at => new DataView(await file.slice(at, at + 4).arrayBuffer()).getUint32(0);
  const size = await number(MAGIC.length);
  if (size > MAX_HEADER) throw new Error('damaged');
  let pos = MAGIC.length + 4, index = 0;
  const head = new Uint8Array(await file.slice(pos, pos + size).arrayBuffer());
  const header = JSON.parse(new TextDecoder().decode(head));
  if (header.app !== APP_ID || header.format !== 2 || typeof header.file !== 'string' || !Number.isInteger(header.parts)) {
    throw new Error('unknown format');
  }
  pos += size;
  return {
    name: file.name, header, key: null,
    async next(skip) {
      if (index >= header.parts) throw new Error('damaged');
      const length = await number(pos);
      const from = pos + 16;
      if (from + length > file.size) throw new Error('damaged');
      const iv = new Uint8Array(await file.slice(pos + 4, from).arrayBuffer());
      pos = from + length;
      const aad = partLabel(head, index++);
      if (skip) return null;
      const data = await file.slice(from, pos).arrayBuffer();
      return header.lock ? crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad }, this.key, data) : data;
    },
  };
}

// Finds the key of a file: from the text file, with the journal password, or by asking.
// Returns false if the question was cancelled.
async function findKey(reader, known, passwords) {
  const { lock, file } = reader.header;
  if (!lock) return true;
  if (known.has(file)) { reader.key = await importKey(await b64ToBuf(known.get(file))); return true; }
  const salt = new Uint8Array(await b64ToBuf(lock.salt));
  const iv = new Uint8Array(await b64ToBuf(lock.iv));
  const wrapped = await b64ToBuf(lock.key);
  const attempt = async passKey => {
    try {
      reader.key = await importKey(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: label('backup', file) }, passKey, wrapped));
      return true;
    } catch (e) { return false; }
  };
  if (session && String(salt) === String(session.salt) && lock.rounds === session.rounds && await attempt(session.passKey)) return true;
  const withPassword = async p => {
    const id = `${lock.salt}|${lock.rounds}|${p}`;
    if (!passwords.has(id)) passwords.set(id, await deriveKey(p, salt, lock.rounds));
    return attempt(passwords.get(id));
  };
  for (const p of passwords.typed) if (await withPassword(p)) return true;
  for (;;) {
    const typed = await askRestorePassword(reader.name);
    if (typed === null) return false;
    openSheet('<h3>Unlocking…</h3>');
    const p = normalPassword(typed);
    if (await withPassword(p)) { passwords.typed.push(p); return true; }
    alert('This password does not open the file. Please try again.');
  }
}

async function restorePacks(files) {
  const stop = text => { closeSheet(); alert(text); };
  openSheet('<h3>Opening backup…</h3>');
  const readers = [];
  for (const f of files) {
    try { readers.push(await openBackupFile(f)); } catch (e) {
      stop(`“${f.name}” is damaged or was made by a newer version of Journal. Nothing was restored.`);
      return;
    }
  }
  const before = (await backupRecord()).packs;
  // Keys of photo files: those this device already knows, and later those from the text file.
  const known = new Map(before.filter(p => p.key).map(p => [p.file, p.key]));
  const passwords = new Map();  // opened passwords, so each one is asked for only once
  passwords.typed = [];
  const infos = [];             // photo files that belong to this backup
  const incoming = new Map();

  const texts = readers.filter(r => r.header.kind === 'text');
  for (const r of texts) {
    if (!(await findKey(r, known, passwords))) { closeSheet(); return; }
    let data;
    try { data = JSON.parse(new TextDecoder().decode(await r.next())); } catch (e) { data = null; }
    const good = data && Array.isArray(data.entries) && Array.isArray(data.packs)
      && data.entries.every(e => e && typeof e.id === 'string' && !isNaN(new Date(e.date)))
      && data.packs.every(p => p && typeof p.file === 'string' && typeof p.name === 'string' && Array.isArray(p.photos));
    if (!good) { stop(`“${r.name}” is damaged or was changed. Nothing was restored.`); return; }
    for (const e of data.entries.map(normalize)) {
      const other = incoming.get(e.id);
      if (!other || new Date(e.updated) > new Date(other.updated)) incoming.set(e.id, e);
    }
    for (const p of data.packs) {
      if (p.key) known.set(p.file, p.key);
      if (!infos.some(i => i.file === p.file)) infos.push({ file: p.file, name: p.name, key: p.key || null, photos: p.photos.map(String) });
    }
  }

  // If an entry exists in both places, the newer version wins.
  await refreshEntries();
  const here = new Map(entries.map(e => [e.id, e]));
  const list = [...incoming.values()];
  const fresh = list.filter(e => !here.has(e.id));
  const newer = list.filter(e => here.has(e.id) && new Date(e.updated) > new Date(here.get(e.id).updated));
  const use = [...fresh, ...newer];
  for (const e of use) here.set(e.id, e);
  const have = new Set(await DB.keys('photos'));
  const wanted = new Set([...here.values()].flatMap(e => e.photos).filter(p => !have.has(p)));

  // Look into the photo files: which of the photos we need are there?
  const packs = [];
  const broken = [];
  const found = new Set();
  for (const r of wanted.size ? readers.filter(x => x.header.kind === 'photos') : []) {
    if (!(await findKey(r, known, passwords))) { closeSheet(); return; }
    try {
      const index = JSON.parse(new TextDecoder().decode(await r.next()));
      if (!Array.isArray(index) || index.length !== r.header.parts - 1
        || !index.every(p => p && typeof p.id === 'string' && /^image\/[a-z0-9.+-]+$/i.test(p.type))) throw new Error('damaged');
      index.forEach(p => { if (wanted.has(p.id)) found.add(p.id); });
      packs.push({ reader: r, index });
    } catch (e) { broken.push(r.name); }
  }
  if (!texts.length && !found.size && !broken.length) {
    const more = wanted.size ? whereAre(wanted, before) : '';
    stop('You chose only photo files. None of their photos belong to an entry on this device.\n\n'
      + 'Please also choose the text file that was saved with them. Its name starts with “journal-text”.' + (more && `\n\nPhotos missing here:${more}`));
    return;
  }
  if (!use.length && !found.size) {
    await rememberPacks(infos);
    stop(broken.length ? `Damaged photo files: ${broken.join(', ')}`
      : wanted.size ? `${texts.length ? 'The entries are already on this device. ' : ''}${plural(wanted.size, 'photo is', 'photos are')} still missing here, but not in the chosen files.${whereAre(wanted, [...before, ...infos])}`
        : 'Everything in this backup is already on this device.');
    render();
    return;
  }
  closeSheet();
  const notFound = wanted.size - found.size;
  if (!confirm((texts.length ? `This backup has ${list.length} entries.\n\nNew: ${fresh.length}\nReplaced here by a newer version: ${newer.length}\nStay as they are: ${list.length - use.length}\n\n` : '')
    + `Photos to bring back: ${found.size}\n`
    + (notFound ? `Photos not in the chosen files: ${notFound}. You can add them later.\n` : '')
    + '\nRestore now? Nothing on this device is removed.')) return;

  const progress = n => openSheet(`<h3>Restoring…</h3><p>${n} of ${plural(found.size, 'photo', 'photos')}. Please keep the app open.</p>`);
  progress(0);
  let n = 0;
  try {
    // Entries first: if this is interrupted, restoring again only brings the missing photos.
    await DB.putAll(use, []);
    await rememberPacks(infos);
    for (const { reader, index } of packs) {
      for (const p of index) {
        const need = wanted.has(p.id);
        let data;
        try { data = await reader.next(!need); } catch (e) { broken.push(reader.name); continue; }
        if (!need) continue;
        await DB.put('photos', { id: p.id, blob: new Blob([data], { type: p.type }) });
        wanted.delete(p.id);
        if (++n % 10 === 0) progress(n);
      }
    }
  } catch (e) {
    alert(`Restoring stopped: ${e && e.message ? e.message : e}\n\nWhat was restored so far is kept. You can start again with the same files.`);
  }
  [...photoURLs.keys()].forEach(forgetPhoto);
  await loadEntries();
  askPersist();
  render();
  openSheet(`<h3>${wanted.size || broken.length ? 'Restored, but not complete' : 'Backup restored'}</h3>
    <p>${plural(use.length, 'entry', 'entries')} and ${plural(n, 'photo', 'photos')} restored.</p>
    ${broken.length ? `<p>⚠️ Damaged photo files: ${esc([...new Set(broken)].join(', '))}</p>` : ''}
    ${wanted.size ? `<p>⚠️ ${plural(wanted.size, 'photo is', 'photos are')} still missing. You can restore them later.${esc(whereAre(wanted, [...before, ...infos]))}</p>` : ''}
    <button class="primary" data-action="closeSheet">Done</button>`);
}
// Names the photo files that hold the missing photos.
function whereAre(wanted, infos) {
  const names = [...new Set(infos.filter(i => i.photos.some(p => wanted.has(p))).map(i => i.name))];
  return names.length ? ` Look for: ${names.slice(0, 5).join(', ')}${names.length > 5 ? ` and ${names.length - 5} more` : ''}.` : '';
}
// Photos in these files do not have to be saved again from this device.
async function rememberPacks(infos) {
  const record = await backupRecord();
  const add = infos.filter(i => (i.key || !session) && !record.packs.some(p => p.file === i.file));
  if (add.length) await DB.put('meta', { ...record, packs: [...record.packs, ...add] });
}

async function restoreBackup(file) {
  let obj;
  try { obj = JSON.parse(await file.text()); } catch (e) { obj = null; }
  if (!obj || obj.app !== APP_ID) { alert('This is not a Journal backup file.'); return; }
  let payload = obj;
  if (obj.encrypted) {
    payload = null;
    // Saved with the password this journal uses now: no need to ask for it.
    if (session && obj.rounds === session.rounds && obj.salt === await bufToB64(session.salt)) {
      try { payload = JSON.parse(await unlockText(obj, session.passKey)); } catch (e) { /* ask below */ }
    }
    if (!payload) {
      const password = await askRestorePassword();
      if (password === null) return;
      openSheet('<h3>Unlocking…</h3>');
      try {
        payload = JSON.parse(await decryptText(obj, password));
      } catch (e) {
        closeSheet();
        alert('The backup could not be opened. The password is wrong or the file is damaged.');
        return;
      }
      closeSheet();
    }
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
// Import from Day One (JSON export, .zip)
// ---------------------------------------------------------------------

// Reads a ZIP file piece by piece, so files of several gigabytes are fine.
async function openZip(file) {
  const look = async (from, length) => new DataView(await file.slice(from, from + length).arrayBuffer());
  const big = (v, o) => v.getUint32(o, true) + v.getUint32(o + 4, true) * 2 ** 32;
  const tailStart = Math.max(0, file.size - 66000);
  const tail = await look(tailStart, file.size - tailStart);
  let end = tail.byteLength - 22;
  while (end >= 0 && tail.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error('This is not a complete ZIP file.');
  let count = tail.getUint16(end + 10, true), size = tail.getUint32(end + 12, true), start = tail.getUint32(end + 16, true);
  if (count === 0xffff || size === 0xffffffff || start === 0xffffffff) { // large file
    const where = await look(tailStart + end - 20, 20);
    if (where.getUint32(0, true) !== 0x07064b50) throw new Error('This ZIP file is damaged.');
    const more = await look(big(where, 8), 56);
    count = big(more, 32); size = big(more, 40); start = big(more, 48);
  }
  const dir = await look(start, size);
  const items = new Map();
  for (let i = 0, o = 0; i < count; i++) {
    if (o + 46 > dir.byteLength || dir.getUint32(o, true) !== 0x02014b50) throw new Error('This ZIP file is damaged.');
    const nameLength = dir.getUint16(o + 28, true), extraLength = dir.getUint16(o + 30, true);
    const item = { method: dir.getUint16(o + 10, true), crc: dir.getUint32(o + 16, true),
      packed: dir.getUint32(o + 20, true), size: dir.getUint32(o + 24, true), at: dir.getUint32(o + 42, true) };
    const name = new TextDecoder().decode(new Uint8Array(dir.buffer, o + 46, nameLength));
    for (let x = o + 46 + nameLength, stop = x + extraLength; x + 4 <= stop; x += 4 + dir.getUint16(x + 2, true)) {
      if (dir.getUint16(x, true) !== 1) continue;
      let n = x + 4; // only the values that did not fit above are listed here
      for (const k of ['size', 'packed', 'at']) if (item[k] === 0xffffffff) { item[k] = big(dir, n); n += 8; }
    }
    items.set(name, item);
    o += 46 + nameLength + extraLength + dir.getUint16(o + 32, true);
  }
  return {
    names: [...items.keys()],
    has: name => items.has(name),
    async read(name) {
      const item = items.get(name);
      if (!item) throw new Error('not in the file');
      const local = await look(item.at, 30);
      if (local.getUint32(0, true) !== 0x04034b50) throw new Error('damaged');
      const from = item.at + 30 + local.getUint16(26, true) + local.getUint16(28, true);
      const packed = file.slice(from, from + item.packed);
      let data;
      if (item.method === 0) data = await packed.arrayBuffer();
      else if (item.method === 8) data = await new Response(packed.stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer();
      else throw new Error('unknown compression');
      if (data.byteLength !== item.size || crc32(new Uint8Array(data)) !== item.crc) throw new Error('damaged');
      return data;
    },
  };
}
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
function crc32(data) {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// The clock time at the place of writing, e.g. "2026-08-15T14:30:00".
function clockTime(date, zone) {
  const parts = {};
  const options = { hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' };
  let format;
  try { format = new Intl.DateTimeFormat('en-GB', { ...options, timeZone: String(zone).replace(/\\/g, '') }); } catch (e) { format = new Intl.DateTimeFormat('en-GB', options); }
  for (const p of format.formatToParts(new Date(date))) parts[p.type] = p.value;
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
}

// Day One writes Markdown. Journal shows plain text, so the signs are taken out.
const MEDIA_MARK = /!\[[^\]]*\]\(dayone-moment:\/[^)]*\)/g;
function dayOneText(source) {
  let text = String(source || '').replace(/\r\n?/g, '\n').replace(MEDIA_MARK, '').trim();
  let title = '';
  const first = text.match(/^#{1,6} +(.+)(?:\n|$)/);
  if (first) { title = first[1].trim(); text = text.slice(first[0].length); }
  const plain = t => t.replace(/^#{1,6} +/gm, '').replace(/\\([\\`*_{}[\]()#+\-.!>~|])/g, '$1');
  return { title: plain(title), text: plain(text).replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim() };
}

function dayOneEntry(e, imported) {
  const at = l => (l && validPlace(l.latitude, l.longitude) ? { lat: +l.latitude.toFixed(6), lon: +l.longitude.toFixed(6) } : null);
  const list = v => (Array.isArray(v) ? v.filter(x => x && typeof x.identifier === 'string' && /^[0-9a-f]+$/i.test(x.md5)) : []);
  // Photos in the order in which they appear in the text.
  const order = (String(e.text || '').match(MEDIA_MARK) || []).map(m => m.toUpperCase());
  const rank = p => { const i = order.findIndex(m => m.includes(p.identifier.toUpperCase())); return i < 0 ? order.length : i; };
  const photos = list(e.photos).sort((a, b) => rank(a) - rank(b) || (a.orderInEntry || 0) - (b.orderInEntry || 0));
  const sources = photos.map(p => ({ id: 'dayone-' + p.identifier, file: `photos/${p.md5}.${p.type}` }));
  const photoInfo = {};
  photos.forEach((p, i) => {
    photoInfo[sources[i].id] = { ...at(p.location), ...(isNaN(new Date(p.date || NaN)) ? {} : { taken: clockTime(p.date, e.timeZone) }) };
  });
  const l = e.location;
  return {
    sources,
    entry: normalize({
      id: 'dayone-' + e.uuid,
      // The day and time as they were at the place of writing, so the entry stays on its day.
      date: new Date(clockTime(e.creationDate, e.timeZone)).toISOString(),
      ...dayOneText(e.text), tags: (Array.isArray(e.tags) ? e.tags : []).map(String), photos: sources.map(s => s.id), photoInfo,
      place: at(l) && { ...at(l), name: l.placeName, city: l.localityName, region: l.administrativeArea, country: l.country },
      videos: list(e.videos).map(v => ({ file: `${v.md5}.${v.type || 'mov'}`, seconds: v.duration, ...at(v.location) })),
      created: e.creationDate, updated: e.modifiedDate || e.creationDate,
      origin: { from: 'dayone', date: e.creationDate, zone: String(e.timeZone || '').replace(/\\/g, ''), imported },
    }),
  };
}

async function importDayOne(files) {
  const stop = text => { closeSheet(); alert(text); };
  if (!('DecompressionStream' in window)) { stop('This browser is too old for the import. Please use a current version of Edge, Chrome, Firefox or Safari.'); return; }
  openSheet('<h3>Reading your Day One files…</h3>');
  const imported = new Date().toISOString();
  const jobs = new Map();
  for (const f of files) {
    try {
      const zip = await openZip(f);
      let good = false;
      for (const name of zip.names.filter(n => /^[^/]+\.json$/i.test(n))) {
        const data = JSON.parse(new TextDecoder().decode(await zip.read(name)));
        if (!data || !Array.isArray(data.entries)) continue;
        good = true;
        for (const e of data.entries) {
          if (!e || typeof e.uuid !== 'string' || isNaN(new Date(e.creationDate || NaN))) throw new Error('an entry has no date');
          const old = jobs.get(e.uuid);
          const job = { ...dayOneEntry(e, imported), zip };
          if (!old || job.entry.updated > old.entry.updated) jobs.set(e.uuid, job);
        }
      }
      if (!good) throw new Error('no Day One entries found');
    } catch (e) {
      stop(`“${f.name}” could not be read: ${e && e.message ? e.message : e}\n\nNothing was imported. Please choose the JSON export from Day One (.zip).`);
      return;
    }
  }

  await refreshEntries();
  const here = new Map(entries.map(e => [e.id, e]));
  const have = new Set(await DB.keys('photos'));
  // Entries with nothing in them (no text, tags, photos or videos) are left out.
  const list = [...jobs.values()].filter(({ entry: e }) => e.title || e.text || e.tags.length || e.photos.length || e.videos.length);
  const empty = jobs.size - list.length;
  const fresh = list.filter(j => !here.has(j.entry.id));
  // For entries that are already here, only photos that are missing are added.
  const work = list.map(j => {
    const now = here.get(j.entry.id);
    return { ...j, fresh: !now, sources: j.sources.filter(s => !have.has(s.id) && (!now || now.photos.includes(s.id))) };
  }).filter(j => j.fresh || j.sources.length);
  const total = work.reduce((n, j) => n + j.sources.length, 0);
  const videos = fresh.reduce((n, j) => n + j.entry.videos.length, 0);
  if (!work.length) { stop(`All ${list.length} entries in these files are already here.${empty ? ` Empty entries left out: ${empty}.` : ''}`); return; }
  closeSheet();
  if (!confirm(`Your Day One files have ${jobs.size} entries.\n\n${empty ? `Empty, left out: ${empty}\n` : ''}New entries: ${fresh.length}\nAlready here: ${list.length - fresh.length}\nPhotos to import: ${total}\n`
    + (videos ? `Videos: ${videos} (only noted in the entry for now)\n` : '')
    + '\nImport now? This can take a few minutes.')) return;

  let doneEntries = 0, donePhotos = 0, error = '';
  const failed = [];
  const progress = () => openSheet(`<h3>Importing…</h3><p>${donePhotos} of ${plural(total, 'photo', 'photos')}, ${doneEntries} of ${plural(fresh.length, 'entry', 'entries')}.
    Please keep this window open and visible.</p>`);
  progress();
  try {
    for (const job of work) {
      const queue = [...job.sources];
      const worker = async () => {
        for (let s = queue.shift(); s; s = queue.shift()) {
          let blob;
          try {
            const data = await job.zip.read(s.file);
            const camera = readPhotoInfo(data); // the camera knows the local time best
            if (camera && camera.taken && job.entry.photoInfo[s.id]) job.entry.photoInfo[s.id].taken = camera.taken;
            blob = await shrinkImage(new Blob([data]));
            if (!blob) throw new Error('empty photo');
          } catch (e) { failed.push(s.file); continue; }
          await DB.put('photos', { id: s.id, blob });
          donePhotos++;
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      // The entry comes after its photos: an interrupted import simply continues next time.
      if (job.fresh) { await DB.put('entries', job.entry); doneEntries++; }
      progress();
    }
  } catch (e) { error = e && e.message ? e.message : String(e); }
  [...photoURLs.keys()].forEach(forgetPhoto);
  await loadEntries();
  askPersist();
  render();
  openSheet(`<h3>${error || failed.length ? 'Import not complete' : 'Import finished'}</h3>
    <p>${plural(doneEntries, 'entry', 'entries')} and ${plural(donePhotos, 'photo', 'photos')} imported.
      ${videos ? `${plural(videos, 'video is', 'videos are')} only noted in the entries.` : ''}
      ${empty ? `${plural(empty, 'empty entry was', 'empty entries were')} left out.` : ''}</p>
    ${error ? `<p>⚠️ The import stopped: ${esc(error)}<br>Choose the same files again to continue.</p>` : ''}
    ${failed.length ? `<p>⚠️ ${plural(failed.length, 'photo', 'photos')} could not be read. Choose the same files again to try once more.</p>` : ''}
    <p>Please keep your Day One files: they have the full-size photos and the videos.</p>
    <button class="primary" data-action="backup">Save a backup</button>
    <button class="secondary" data-action="closeSheet">Later</button>`);
}

// ---------------------------------------------------------------------
// Lock screen and password
// ---------------------------------------------------------------------

// The hidden name helps password managers to save and fill in the password.
const PASSWORD_NAME = '<input type="text" name="username" autocomplete="username" value="Journal" hidden>';
const passwordField = (id, text, kind) => `<input type="password" id="${id}" placeholder="${text}" autocomplete="${kind}"
  autocapitalize="off" autocorrect="off" spellcheck="false">`;
const SHOW_BUTTON = '<button class="show-pw" type="button" data-action="showPassword">Show password</button>';

function renderLock() {
  if ($('#unlock-form')) return;
  document.body.classList.add('locked');
  setTop('', 'Journal', '');
  view.innerHTML = `<form id="unlock-form" class="lock">
    <div class="empty-icon">🔒</div>
    <b>Your journal is locked</b>
    ${PASSWORD_NAME}
    ${passwordField('unlock-pw', 'Password', 'current-password')}
    <p class="lock-error" id="unlock-error" role="alert"></p>
    <button class="primary" type="submit">Unlock</button>
    ${SHOW_BUTTON}
  </form>`;
  $('#unlock-pw').focus();
  $('#unlock-form').addEventListener('submit', ev => { ev.preventDefault(); unlock(); });
}

async function unlock() {
  const field = $('#unlock-pw'), button = $('#unlock-form .primary'), error = $('#unlock-error');
  if (button.disabled || !field.value) return;
  button.disabled = true;
  button.textContent = 'Unlocking…';
  error.textContent = '';
  try {
    const opened = await openVault(await DB.vault(), field.value);
    if (opened) {
      session = opened.session;
      field.value = '';
      await openJournal();
      return;
    }
    error.textContent = 'Wrong password. Please try again.';
    field.select();
  } catch (e) {
    session = null;
    error.textContent = 'The journal could not be opened: ' + (e && e.message ? e.message : e);
  }
  button.disabled = false;
  button.textContent = 'Unlock';
}

function passwordProblem(a, b) {
  if ([...a].length < MIN_PASSWORD) return `Please use at least ${MIN_PASSWORD} characters, for example four or five random words`;
  if (new Set(a).size < 5) return 'This password is too easy to guess';
  if (a !== b) return 'The two passwords are different';
  return '';
}

// Ask for a new password. With "current", the present one is asked for as well.
function askNewPassword(title, text, buttonText, current, submit) {
  openSheet(`<form id="pw-form">
    <h3>${title}</h3>${text}
    ${PASSWORD_NAME}
    ${current ? passwordField('pw0', 'Current password', 'current-password') : ''}
    ${passwordField('pw1', 'New password', 'new-password')}
    ${passwordField('pw2', 'Repeat new password', 'new-password')}
    ${SHOW_BUTTON}
    <p class="lock-error" id="pw-error" role="alert"></p>
    <button class="primary" type="submit">${buttonText}</button>
    <button class="secondary" type="button" id="pw-cancel">Cancel</button>
  </form>`);
  $('#pw-cancel').onclick = closeSheet;
  $('#pw-form').onsubmit = async ev => {
    ev.preventDefault();
    const button = $('#pw-form .primary'), error = $('#pw-error');
    if (button.disabled) return;
    const problem = passwordProblem($('#pw1').value, $('#pw2').value);
    error.textContent = problem;
    if (problem) return;
    button.disabled = true;
    try {
      error.textContent = (await submit($('#pw1').value, current ? $('#pw0').value : '')) || '';
    } catch (e) {
      error.textContent = 'This did not work: ' + (e && e.message ? e.message : e);
    }
    button.disabled = false;
  };
}

const PASSWORD_ADVICE = `<p>Four or five random words are strong and easy to type. <b>Write the password on paper.</b>
  If you forget it, nobody can open your journal – there is no way to reset it.</p>`;

async function protect() {
  if (session) return;
  if (changedSinceBackup()) {
    openSheet(`<h3>First save a backup</h3>
      <p>Setting a password changes how everything is stored. A fresh backup keeps you safe if something goes wrong.</p>
      <button class="primary" data-action="backup">Save a backup</button>
      <button class="secondary" data-action="protectNow">Continue without</button>`);
  } else protectNow();
}

function protectNow() {
  askNewPassword('Lock your journal', PASSWORD_ADVICE, 'Lock my journal', false, whileBusy(async password => {
    await photoWork;
    await draftWork;
    if (await DB.vault()) { location.reload(); return ''; } // already set in another window
    const raw = randomBytes(32);
    const vault = await makeVault(password, raw, newId(), false);
    const opened = await openVault(vault, password); // make sure the password really opens it
    if (!opened) throw new Error('the password could not be checked');
    await DB.putVault(vault);
    session = opened.session;
    if (channel) channel.postMessage('changed');
    openSheet('<h3>Encrypting your journal…</h3><p id="enc-progress">Please keep the app open.</p>');
    const left = await encryptStored((n, all) => {
      const p = $('#enc-progress');
      if (p) p.textContent = `${n} of ${all} done. Please keep the app open.`;
    });
    // Photo files without a lock do not count any more: these photos are saved again, locked.
    const record = await backupRecord();
    if (record.packs.some(p => !p.key)) await DB.put('meta', { ...record, packs: record.packs.filter(p => p.key) });
    await loadEntries();
    askPersist();
    render();
    passwordDone('Your journal is locked', left);
    return '';
  }));
}

function changePassword() {
  askNewPassword('Change password', PASSWORD_ADVICE, 'Change password', true, whileBusy(async (password, current) => {
    const vault = await DB.vault();
    const opened = await openVault(vault, current);
    if (!opened) return 'The current password is wrong.';
    const next = await makeVault(password, opened.raw, vault.vid, vault.converted);
    const check = await openVault(next, password);
    if (!check) throw new Error('the password could not be checked');
    await DB.putVault(next);
    session = check.session;
    if (channel) channel.postMessage('changed');
    passwordDone('Password changed', 0);
    return '';
  }));
}

function passwordDone(title, left) {
  openSheet(`<h3>${title}</h3>
    ${left ? `<p>⚠️ ${plural(left, 'item', 'items')} could not be encrypted yet. The app tries again at the next unlock.</p>` : ''}
    <p>From now on, backups are locked with this password. Please save a new one now.
      Older backup files do not change: those without a password can still be read by anyone who has them.
      Your older locked photo files open together with the new text file.</p>
    <button class="primary" data-action="backup">Save a locked backup</button>
    <button class="secondary" data-action="closeSheet">Later</button>`);
}

// ---------------------------------------------------------------------
// Taps
// ---------------------------------------------------------------------

const actions = {
  ...mapActions,
  ...placeActions,
  back: goBack,
  backup: whileBusy(() => createBackup()),
  backupAll() {
    if (confirm('Save all photos again? This is only needed if older photo files were lost.')) whileBusy(createBackup)(true);
  },
  closeSheet,
  protect,
  protectNow,
  changePassword,
  lock: lockNow,
  showPassword(el) {
    const fields = el.closest('form').querySelectorAll('input[id]');
    const show = fields[0].type === 'password';
    fields.forEach(f => { f.type = show ? 'text' : 'password'; });
    el.textContent = show ? 'Hide password' : 'Show password';
  },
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
    // The name of the closest town comes from the map inside the app.
    const spot = $('#caption-place');
    const e = spot && entries.find(x => x.photos.includes(el.dataset.photo));
    if (e) {
      const { lat, lon } = e.photoInfo[el.dataset.photo];
      loadMapData().then(data => {
        const text = placeText(describePlace(data, lat, lon));
        if (text) spot.innerHTML = `${esc(text)}<small>${formatPlace({ lat, lon })}</small>`;
      }).catch(() => {}); // the position alone stays
    }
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
// A protected journal is covered while it is in the background, and locked after a while.
let hiddenSince = 0;
let hiddenTimer;
const lockIfIdle = () => { if (session && !busy) lockNow(); };
document.addEventListener('visibilitychange', async () => {
  clearTimeout(hiddenTimer);
  if (document.visibilityState !== 'visible') {
    hiddenSince = Date.now();
    if (session) {
      document.body.classList.add('covered');
      hiddenTimer = setTimeout(lockIfIdle, LOCK_AFTER_MINUTES * 60000);
    }
    return;
  }
  // The phone stops timers in the background, so the time is checked here as well.
  if (session && !busy && hiddenSince && Date.now() - hiddenSince >= LOCK_AFTER_MINUTES * 60000) { lockNow(); return; }
  document.body.classList.remove('covered');
  if (locked || !state.today) return;
  const changed = await refreshEntries().catch(() => false);
  if (editor || overlay.classList.contains('open')) return;
  await loadDrafts().catch(() => {});
  if (editor) return;
  if (changed || state.today !== dayKey(new Date())) render();
});

// ---------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------

async function openJournal() {
  if (session && !(await DB.vault()).converted) await encryptStored(); // was interrupted
  await moveOldDrafts();
  await loadEntries();
  await loadDrafts();
  locked = false;
  document.body.classList.remove('locked');
  render();
}

(async function start() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  try {
    locked = !!(await DB.vault());
    if (locked) renderLock();
    else await openJournal();
  } catch (e) {
    view.innerHTML = `<div class="empty"><div class="empty-icon">⚠️</div>
      <b>The journal could not be opened</b><p class="muted">${esc(e && e.message ? e.message : e)}</p></div>`;
  }
})();
