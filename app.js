'use strict';
// Journal – a private diary web app.
// Everything you write is stored only on this device (in the browser's IndexedDB).
// Nothing is ever sent to a server. Backups are files you save yourself.
// With a password set, entries, photos and drafts are stored encrypted (see "Protection").

const $ = (sel, el = document) => el.querySelector(sel);
const app = $('#app');
const view = $('#stage');
const overlay = $('#overlay');

const APP_ID = 'my-journal';
const DRAFT_PREFIX = 'journal-draft:';     // drafts of versions 2 to 4, moved to the database at the start
const OLD_DRAFT_KEY = 'journal-draft';     // used by version 1
const LAST_BACKUP_KEY = 'journal-last-backup';
const BACKUP_REMIND_DAYS = 7;
const LOCK_AFTER_MINUTES = 5;              // in the background
const MIN_PASSWORD = 12;

const MOODS = ['Awful', 'Bad', 'Okay', 'Good', 'Great'].map((l, i) => ({ v: i + 1, l }));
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
// calDay: the chosen day, calMonth: its month is open, trail: the list an entry was opened from
const state = { query: '', calMonth: false, calDay: null, today: null, map: null, trail: null };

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
const isMedia = store => store === 'photos' || store === 'videos'; // files, not text
async function seal(store, value, key = session && session.key) {
  if (!key) return value;
  const plain = isMedia(store) ? await value.blob.arrayBuffer() : bytes(JSON.stringify(value));
  const iv = randomBytes(12);
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: label(store, value.id) }, key, plain);
  return { id: value.id, iv, data, ...(isMedia(store) ? { type: value.blob.type } : {}) };
}
async function unseal(store, rec) {
  if (!rec || !rec.iv) return rec; // not encrypted
  if (!session) throw new Error('The journal is locked.');
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: rec.iv, additionalData: label(store, rec.id) }, session.key, rec.data);
  return isMedia(store) ? { id: rec.id, blob: new Blob([plain], { type: rec.type || 'image/jpeg' }) }
    : JSON.parse(new TextDecoder().decode(plain));
}

// ---------------------------------------------------------------------
// Database (IndexedDB): "entries", "photos", "videos" (in pieces), "drafts" and "meta" (the vault)
// ---------------------------------------------------------------------

const DB = (() => {
  let opening;
  function open() {
    if (!opening) opening = new Promise((resolve, reject) => {
      const req = indexedDB.open('journal', 3);
      req.onupgradeneeded = () => {
        const db = req.result;
        for (const name of ['entries', 'photos', 'videos', 'drafts', 'meta']) {
          if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: 'id' });
        }
      };
      req.onblocked = () => {
        view.innerHTML = `<div class="empty"><h1>Journal is open in another window</h1>
          <p>Please close the other window, so this one can finish the update.</p></div>`;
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
    // A photo, or a video with its still picture and all pieces.
    delMedia: id => write(['photos', 'videos'], tx => {
      tx.objectStore('photos').delete(id);
      tx.objectStore('videos').delete(IDBKeyRange.bound(id + ':', id + ':\uffff'));
    }),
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
  for (const store of ['entries', 'drafts', 'meta', 'photos', 'videos']) for (const id of await DB.keys(store)) todo.push([store, id]);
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
    const video = cleanVideo(i.video);
    if (video) keep.video = video;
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
// Videos from Day One that are not in Journal, only which ones belong to the entry.
function cleanVideoNotes(list) {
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
    place: cleanPlace(e.place), videos: cleanVideoNotes(e.videos), origin: cleanOrigin(e.origin),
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
const MAX_OPEN_PHOTOS = 120;
const photoURLs = new Map();
async function photoURL(id) {
  if (!photoURLs.has(id)) {
    const p = await DB.get('photos', id).catch(() => null);
    photoURLs.set(id, p ? URL.createObjectURL(p.blob) : '');
    if (photoURLs.size > MAX_OPEN_PHOTOS) closeOldPhotos();
  }
  return photoURLs.get(id);
}
// Frees the memory of photos that were opened long ago and are not on screen.
function closeOldPhotos() {
  const used = new Set([...document.querySelectorAll('img[src]')].map(i => i.src));
  const old = [...photoURLs].slice(0, -30).filter(([, url]) => !used.has(url));
  for (const [id, url] of old.slice(0, 40)) { if (url) URL.revokeObjectURL(url); photoURLs.delete(id); }
}

// Lists and the calendar show small copies, otherwise many large photos would fill the memory.
// They are made when needed and never stored.
const THUMB_SIZE = 330;
const thumbURLs = new Map();
function thumbURL(id) {
  if (!thumbURLs.has(id)) thumbURLs.set(id, makeThumb(id).catch(() => ''));
  return thumbURLs.get(id);
}
async function makeThumb(id) {
  const p = await DB.get('photos', id);
  if (!p) return '';
  const url = URL.createObjectURL(p.blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const scale = Math.min(1, THUMB_SIZE / Math.min(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.naturalWidth * scale);
    canvas.height = Math.round(img.naturalHeight * scale);
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    const small = await new Promise(res => canvas.toBlob(res, 'image/jpeg', 0.8));
    canvas.width = canvas.height = 0; // gives the memory back at once
    return small ? URL.createObjectURL(small) : '';
  } finally { URL.revokeObjectURL(url); }
}

// Small copies are made only when they come close to the screen: a long journal has hundreds.
const photoWatchers = new WeakMap();
function hydratePhotos(root) {
  const box = root.closest('.scroll') || root;
  let watch = photoWatchers.get(box);
  if (!watch) {
    watch = new IntersectionObserver(seen => {
      const near = seen.filter(s => s.isIntersecting || !s.target.isConnected).map(s => s.target);
      near.forEach(img => watch.unobserve(img));
      showPhotos(near);
    }, { root: box, rootMargin: '700px 0px' });
    photoWatchers.set(box, watch);
  }
  root.querySelectorAll('img[data-thumb]:not([src])').forEach(img => watch.observe(img));
}
async function showPhotos(images) {
  for (const img of images) {
    if (!img.isConnected || img.src) continue;
    const url = await (img.dataset.thumb ? thumbURL(img.dataset.thumb) : photoURL(img.dataset.photo));
    if (!img.isConnected) continue;
    if (url) img.src = url;
    else if (img.dataset.gone === 'quiet') img.remove(); // the words or the day stay
    else {
      const gone = document.createElement('span');
      gone.className = 'photo-missing';
      gone.textContent = 'This photo is missing';
      img.replaceWith(gone);
    }
  }
}
function forgetPhoto(id) {
  const url = photoURLs.get(id);
  if (url) URL.revokeObjectURL(url);
  photoURLs.delete(id);
  const small = thumbURLs.get(id);
  thumbURLs.delete(id);
  if (small) small.then(u => { if (u) URL.revokeObjectURL(u); });
}
const forgetPhotos = () => new Set([...photoURLs.keys(), ...thumbURLs.keys()]).forEach(forgetPhoto);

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

// Shows where we are: one of the four pages, or an entry or the editor, which have no tabs.
function setTab(tab) {
  document.querySelectorAll('#nav a').forEach(a => {
    if (a.dataset.tab === tab) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  app.classList.toggle('editing', tab === 'editor');
  view.inert = $('#nav').inert = tab === 'entry';
}

let stageKey = ''; // what the page behind an open entry shows
// keep: coming back from an entry, the page behind it stays as it was, with its scroll position.
function render(keep = false) {
  if (locked) { renderLock(); return; }
  const [name = '', a = ''] = location.hash.replace(/^#\/?/, '').split('/');
  if (!['new', 'edit', 'draft'].includes(name)) editor = null;
  closeViewer();
  // A new day has started since the last page: the calendar goes back to the newest day.
  const today = dayKey(new Date());
  if (state.today !== today) { state.today = today; state.calMonth = false; state.calDay = null; }
  if (name === 'entry') { renderEntry(decodeURIComponent(a)); return; }
  closeEntry();
  const key = [location.hash, today, ...entries.map(e => e.id + e.updated), ...listDrafts().map(d => d.key)].join();
  if (keep === true && key === stageKey && ['calendar', 'map', 'find'].includes(name)
    && (name !== 'find' || ($('#q') && $('#q').value === state.query))) { setTab({ calendar: 'days', map: 'places', find: 'find' }[name]); return; }
  stageKey = key;
  waiting = null;
  if (name === 'calendar') renderDays();
  else if (name === 'map') renderMap();
  else if (name === 'find' || name === 'settings') renderFind();
  else if (name === 'new') renderEditor(null, a);
  else if (name === 'draft') renderEditor(null, '', decodeURIComponent(a));
  else if (name === 'edit') renderEditor(decodeURIComponent(a));
  else renderToday(makeEditor(null, today), false);
}

// Entries written or edited after the last backup.
function changedSinceBackup() {
  const last = storageGet(LAST_BACKUP_KEY);
  return last ? entries.filter(e => new Date(e.updated) > new Date(last)
    || (e.origin && new Date(e.origin.imported) > new Date(last))).length : entries.length;
}

// ---------------------------------------------------------------------
// Deleting an entry
// ---------------------------------------------------------------------

async function deleteEntry(id) {
  const e = entries.find(x => x.id === id);
  if (!e || !confirm('Delete this entry? This cannot be undone.')) return;
  for (const p of e.photos) { await DB.delMedia(p); forgetPhoto(p); }
  await DB.del('entries', id);
  const draft = readDraft(id);
  if (draft) for (const p of draft.added) { await DB.delMedia(p); forgetPhoto(p); }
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
  const { session, id, date, title, text, mood, tags, photos, photoInfo, place, placeSet } = ed;
  if (ed.isNew && !ed.loading && !hasContent(ed)) { if (drafts.has(ed.key)) storeDraft(ed.key, null); return; }
  storeDraft(ed.key, {
    session, id, date: date || ed.startDate, title, text, mood, tags, photos, photoInfo,
    added: [...ed.added], removed: [...ed.removed], ...(placeSet ? { place, placeSet } : {}),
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

// The entry to write on: an existing one, an unfinished draft, or a new one for a certain day.
function makeEditor(existing, dayParam, draftKey) {
  let date = new Date();
  if (!existing && /^\d{4}-\d{2}-\d{2}$/.test(dayParam || '')) {
    const [y, mo, d] = dayParam.split('-').map(Number);
    date = new Date(y, mo - 1, d, date.getHours(), date.getMinutes());
  }
  // Bring back what was not saved last time, but only if it belongs to this day or entry.
  const draft = existing ? readDraft(existing.id) : draftKey ? readDraft(draftKey) : draftForDay(dayKey(date));
  if (draftKey && !draft) return null;

  const src = existing || { id: newId(), date: date.toISOString(), title: '', text: '', mood: null, tags: [], photos: [] };
  const session = newId();
  const ed = {
    routeKey: location.hash, key: existing ? existing.id : 'new:' + session, session, saving: false, loading: 0,
    id: src.id, isNew: !existing, created: existing ? existing.created : null, draftKey: draft ? draft.key : null,
    date: toLocalInput(src.date), startDate: toLocalInput(src.date), title: src.title, text: src.text, mood: src.mood,
    tags: src.tags.join(', '), photos: [...src.photos], photoInfo: { ...src.photoInfo }, place: src.place || null, placeSet: false,
    added: new Set(), removed: new Set(), dirty: false,
  };
  if (draft) {
    Object.assign(ed, {
      key: draft.key, date: draft.date, title: draft.title, text: draft.text, mood: draft.mood, tags: draft.tags, dirty: true,
      added: new Set(draft.added), removed: new Set(draft.removed),
    });
    if (draft.session) ed.session = draft.session;
    if (!existing) { ed.startDate = draft.date; if (draft.id) ed.id = draft.id; }
    if (draft.photos) ed.photos = [...draft.photos];
    if (draft.photoInfo) ed.photoInfo = { ...draft.photoInfo };
    if (draft.placeSet) { ed.placeSet = true; ed.place = cleanPlace(draft.place); }
  }
  return ed;
}

function renderEditor(id, dayParam, draftKey) {
  const existing = id ? entries.find(x => x.id === id) : null;
  if (id && !existing) { location.replace('#/'); return; }
  if (!editor || editor.routeKey !== location.hash) {
    editor = makeEditor(existing, dayParam, draftKey);
    if (!editor) { location.replace('#/'); return; }
    if (editor.draftKey) setTimeout(() => toast('Your unsaved text is back'), 300);
  }
  renderToday(editor, true);
}

function readEditor() {
  if (!editor) return;
  const value = (id, old) => ($(id) ? $(id).value : old); // date and tags are only there while "More" is open
  editor.date = value('#ed-date', editor.date);
  editor.title = value('#ed-title', editor.title);
  editor.text = value('#ed-text', editor.text);
  editor.tags = value('#ed-tags', editor.tags);
}

function addPhotos(ev) {
  const files = [...ev.target.files];
  ev.target.value = '';
  if (!files.length) return;
  const what = files.every(isVideoFile) ? ['video', 'videos'] : files.some(isVideoFile) ? ['item', 'items'] : ['photo', 'photos'];
  toast(`Adding ${files.length > 1 ? plural(files.length, ...what) : what[0]}…`);
  const ed = editor;
  // Remember the draft now, so the photos find it even if the editor is left meanwhile.
  readEditor();
  ed.loading++;
  busy++; // the app does not lock while a video is being stored
  saveDraft(ed);
  photoWork = photoWork.then(() => whileAdding(async () => { await storePhotos(ed, files); await draftWork; })).finally(() => {
    busy--;
    const live = editor && editor.key === ed.key ? editor : ed;
    ed.loading--;
    if (closedSessions.has(ed.session)) return;
    saveDraft(live);
    if (!editor && waiting) render(); // today's page shows the new photos
  });
}

// Photos are stored right away and belong to the draft until the entry is saved.
async function storePhotos(ed, files) {
  let failed = 0;
  const problems = [];
  for (const f of files) {
    if (closedSessions.has(ed.session)) return;
    const pid = newId();
    let info = null;
    try {
      if (isVideoFile(f)) {
        info = await storeVideo(pid, f, () => closedSessions.has(ed.session));
        if (!info) return;
      } else {
        info = readPhotoInfo(await f.arrayBuffer());
        const blob = await shrinkImage(f);
        if (!blob) throw new Error('empty photo');
        await DB.put('photos', { id: pid, blob });
      }
    } catch (e) {
      if (isVideoFile(f)) problems.push(e && e.message ? e.message : `“${f.name}” could not be added.`); else failed++;
      continue;
    }
    if (closedSessions.has(ed.session)) { await DB.delMedia(pid); return; }
    // The editor may have been left and opened again in the meantime.
    const live = editor && editor.key === ed.key ? editor : ed;
    live.added.add(pid);
    live.photos.push(pid);
    if (info) live.photoInfo[pid] = info;
    live.dirty = true;
    saveDraft(live);
    if (live === editor) renderEditorPhotos();
  }
  if (files.some(isVideoFile) && !problems.length) toast('Added');
  if (problems.length) alert(problems.join('\n\n'));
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
    closeSheet();
  } catch (e) {
    if (editor !== ed) return;
    alert(e.message);
    if (button.isConnected) moreSheet();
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
  if (wasNew) { await DB.delMedia(pid); forgetPhoto(pid); }
}

async function saveEntry() {
  const ed = editor;
  if (!ed || ed.saving) return; // a second tap on Save does nothing
  ed.saving = true;
  try {
    // Wait until every chosen photo is ready, so none gets left out.
    if (ed.loading) toast('Saving as soon as everything is added…');
    let work;
    do { work = photoWork; await work; } while (work !== photoWork);
    if (editor === ed) readEditor();
    if (!ed.title.trim() && !ed.text.trim() && !ed.photos.length) {
      ed.saving = false;
      toast('Write something or add a photo first');
      return;
    }
    let date = new Date(ed.date);
    if (isNaN(date)) date = new Date(ed.startDate); // date field was cleared: keep the day it was opened with
    const now = new Date().toISOString();
    const stored = entries.find(x => x.id === ed.id) || {};
    const { videos, origin } = stored; // not editable here
    const place = ed.placeSet ? ed.place : stored.place;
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
  for (const pid of ed.removed) { await DB.delMedia(pid).catch(() => {}); forgetPhoto(pid); }
  toast('Saved');
  if (editor !== ed) { if (!editor) render(); return; } // the user already moved on
  editor = null;
  if (ed.isNew) location.replace('#/entry/' + encodeURIComponent(ed.id));
  else goBack();
}

// Leaves the editor. What was written stays as a draft.
function closeEditor() {
  const ed = editor;
  if (!ed || ed.saving) return;
  readEditor();
  if (ed.dirty) saveDraft(ed);
  if (document.activeElement) document.activeElement.blur();
  const kept = ed.dirty && (!ed.isNew || hasContent(ed));
  editor = null;
  goBack();
  if (kept) toast('Kept. You can go on writing any time.');
}

async function cancelEdit() {
  const ed = editor;
  if (!ed || ed.saving) return;
  readEditor();
  if (ed.dirty && !confirm(ed.isNew ? 'Discard this entry?' : 'Discard your changes?')) return;
  closedSessions.add(ed.session);
  storeDraft(ed.key, null);
  editor = null;
  goBack();
  for (const pid of ed.added) { await DB.delMedia(pid); forgetPhoto(pid); }
}

// ---------------------------------------------------------------------
// Backup & restore (optionally locked with a password)
// ---------------------------------------------------------------------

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
  if (ev.target === overlay) closeSheet();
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
    const part = typeof parts[i] === 'function' ? await parts[i]() : parts[i]; // large ones are read one by one
    const plain = part instanceof Blob ? await part.arrayBuffer() : part;
    const iv = lock ? randomBytes(12) : new Uint8Array(12);
    const data = lock ? await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: partLabel(head, i) }, key, plain) : plain;
    out.push(number32(data.byteLength), iv, new Blob([data])); // the browser may keep it outside the memory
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
    const saved = new Set(record.packs.flatMap(packMedia));
    const stored = await storedMedia();
    const entryList = list.map(normalize);
    const used = [...new Set(entryList.flatMap(mediaOf))];
    const videoInfo = new Map(entryList.flatMap(e => e.photos.filter(p => videoOf(e, p)).map(p => [p, videoOf(e, p)])));
    const left = used.filter(p => stored.has(p) && !saved.has(p));
    const todo = left.filter(p => !isVideoKey(p)), videos = left.filter(isVideoKey).map(p => p.slice(6));
    await backupStep({
      lock, record, todo, videos, videoInfo, failed, entryList, takenAt: now.toISOString(), all: left, number: 0,
      stamp: `${dayKey(now)}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`,
      missing: new Set(used.filter(p => !stored.has(p) && !saved.has(p))),
    });
  } catch (e) { backupFailed(e); }
}
function backupFailed(e) {
  closeSheet();
  alert('The backup could not be created: ' + (e && e.message ? e.message : e));
}

// One step: a photo or video file, if something is left, and at the very end the text file.
// A finished file is remembered, so an interrupted backup carries on from there.
async function backupStep(job) {
  const waits = new Set([...job.todo, ...job.videos.flatMap(v => [v, videoKey(v)])]);
  const done = job.all.filter(k => !waits.has(k) && !job.missing.has(k));
  openSheet(`<h3>Preparing backup…</h3><p>${job.all.length ? `${done.length ? countMedia(done) : 'None'} of ${countMedia(job.all)} saved. ` : ''}Please keep the app open.</p>`);
  const photos = [];
  const packsNow = [];
  let size = 0;
  while (job.todo.length && size < PACK_SIZE) {
    const id = job.todo.shift();
    const p = await DB.get('photos', id).catch(() => null);
    if (!p) { job.missing.add(id); continue; }
    photos.push(p);
    size += p.blob.size;
  }
  if (photos.length) {
    job.number++;
    const index = bytes(JSON.stringify(photos.map(p => ({ id: p.id, type: p.blob.type }))));
    const made = await writeBackupFile('photos', `journal-photos-${job.stamp}-${job.number}.journal`, job.lock, job.takenAt,
      [index, ...photos.map(p => p.blob)]);
    packsNow.push({ file: made.file, info: { file: made.id, name: made.name, key: made.key, photos: photos.map(p => p.id) } });
  }
  // Videos get files of their own. Small ones are handed over together with the photos.
  const several = canShare([new File(['x'], 'a.journal'), new File(['x'], 'b.journal')]);
  const videos = [];
  while (!job.todo.length && job.videos.length && size < PACK_SIZE && (several || !packsNow.length)) {
    const next = job.videoInfo.get(job.videos[0]);
    if (size && size + next.size > PACK_SIZE) break;
    videos.push({ id: job.videos.shift(), ...next });
    size += next.size;
  }
  if (videos.length) {
    job.number++;
    const index = bytes(JSON.stringify(videos.map(v => ({ id: v.id, type: v.type, parts: v.parts }))));
    const made = await writeBackupFile('videos', `journal-videos-${job.stamp}-${job.number}.journal`, job.lock, job.takenAt,
      [index, ...videos.flatMap(v => Array.from({ length: v.parts }, (_, n) => async () => {
        const piece = await DB.get('videos', partId(v.id, n, v.parts));
        if (!piece) throw new Error('a video is not complete');
        return piece.blob;
      }))]);
    packsNow.push({ file: made.file, info: { file: made.id, name: made.name, key: made.key, photos: [], videos: videos.map(v => v.id) } });
  }
  // Browsers may block a second download, so there the text file gets a step of its own.
  const more = [...job.todo, ...job.videos.flatMap(v => [v, videoKey(v)])];
  const last = !more.length && (!packsNow.length || several);
  const files = packsNow.map(p => p.file);
  const packs = [...job.record.packs, ...packsNow.map(p => p.info)];
  const inside = packsNow.flatMap(p => packMedia(p.info)).filter(k => !videos.some(v => v.id === k)); // not their still pictures
  if (last) {
    const text = await writeBackupFile('text', `journal-text-${job.stamp}.journal`, job.lock, job.takenAt,
      [bytes(JSON.stringify({ entries: job.entryList, packs }))]);
    files.push(text.file);
  }

  // iPhone only allows sharing right after a tap, so ask for one more tap.
  const unsaved = last ? listDrafts().length : 0;
  openSheet(`<h3>${!last ? `${files.length > 1 ? 'The first files are' : `File ${job.number} is`} ready` : job.missing.size || job.failed ? 'Backup ready, but not complete' : 'Backup ready'}</h3>
    <p>${last ? `${plural(job.entryList.length, 'entry', 'entries')}${inside.length ? ', ' : ''}` : ''}${inside.length ? countMedia(inside) : ''}
      · ${plural(files.length, 'file', 'files')} · ${sizeText(files.reduce((n, f) => n + f.size, 0))}
      · ${session ? 'locked with your journal password' : job.lock ? 'locked with your password' : 'not locked'}</p>
    ${last ? '' : more.length ? `<p>More to follow: ${countMedia(more)}. You can stop at any time and continue later.</p>`
      : '<p><b>One more step:</b> the text file with all your entries comes next. Without it, photos and videos cannot be restored.</p>'}
    ${last && job.missing.size ? `<p class="stop">${areMedia(job.missing)} missing on this device and not in this backup. Keep your older backups.</p>` : ''}
    ${last && job.failed ? `<p class="stop">${plural(job.failed, 'entry', 'entries')} could not be opened and ${job.failed === 1 ? 'is' : 'are'} not in this backup. Keep your older backups.</p>` : ''}
    ${unsaved ? `<p>${plural(unsaved, 'unsaved draft is', 'unsaved drafts are')} not included.</p>` : ''}
    <p>Save everything in one private folder outside this device, for example in Proton Drive.
      ${packs.length ? '<b>Keep the older photo and video files</b>, each one holds something different.' : ''}</p>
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
      if (packsNow.length) {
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
      && data.packs.every(p => p && typeof p.file === 'string' && typeof p.name === 'string' && Array.isArray(p.photos)
        && (p.videos === undefined || Array.isArray(p.videos)));
    if (!good) { stop(`“${r.name}” is damaged or was changed. Nothing was restored.`); return; }
    for (const e of data.entries.map(normalize)) {
      const other = incoming.get(e.id);
      if (!other || new Date(e.updated) > new Date(other.updated)) incoming.set(e.id, e);
    }
    for (const p of data.packs) {
      if (p.key) known.set(p.file, p.key);
      if (!infos.some(i => i.file === p.file)) infos.push({ file: p.file, name: p.name, key: p.key || null, photos: p.photos.map(String),
        ...(p.videos ? { videos: p.videos.map(String) } : {}) });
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
  const have = await storedMedia();
  const wanted = new Set([...here.values()].flatMap(mediaOf).filter(p => !have.has(p)));

  // Look into the photo files: which of the photos we need are there?
  const packs = [];
  const broken = [];
  const found = new Set();
  for (const r of wanted.size ? readers.filter(x => x.header.kind === 'photos' || x.header.kind === 'videos') : []) {
    if (!(await findKey(r, known, passwords))) { closeSheet(); return; }
    try {
      const index = JSON.parse(new TextDecoder().decode(await r.next()));
      const film = r.header.kind === 'videos';
      if (!Array.isArray(index) || !index.every(p => p && typeof p.id === 'string' && (film
        ? /^video\/[a-z0-9.+-]+$/i.test(p.type) && Number.isInteger(p.parts) && p.parts > 0 : /^image\/[a-z0-9.+-]+$/i.test(p.type)))
        || index.reduce((n, p) => n + (film ? p.parts : 1), 0) !== r.header.parts - 1) throw new Error('damaged');
      const items = index.map(p => ({ ...p, film, key: film ? videoKey(p.id) : p.id }));
      items.forEach(p => { if (wanted.has(p.key)) found.add(p.key); });
      packs.push({ reader: r, index: items });
    } catch (e) { broken.push(r.name); }
  }
  if (!texts.length && !found.size && !broken.length) {
    const more = wanted.size ? whereAre(wanted, before) : '';
    stop('You chose only photo or video files. Nothing in them belongs to an entry on this device.\n\n'
      + 'Please also choose the text file that was saved with them. Its name starts with “journal-text”.' + (more && `\n\nMissing here:${more}`));
    return;
  }
  if (!use.length && !found.size) {
    await rememberPacks(infos);
    stop(broken.length ? `Damaged files: ${broken.join(', ')}`
      : wanted.size ? `${texts.length ? 'The entries are already on this device. ' : ''}${areMedia(wanted)} still missing here, but not in the chosen files.${whereAre(wanted, [...before, ...infos])}`
        : 'Everything in this backup is already on this device.');
    render();
    return;
  }
  closeSheet();
  const notFound = wanted.size - found.size;
  if (!confirm((texts.length ? `This backup has ${list.length} entries.\n\nNew: ${fresh.length}\nReplaced here by a newer version: ${newer.length}\nStay as they are: ${list.length - use.length}\n\n` : '')
    + `To bring back: ${countMedia(found)}\n`
    + (notFound ? `Not in the chosen files: ${countMedia([...wanted].filter(k => !found.has(k)))}. You can add them later.\n` : '')
    + '\nRestore now? Nothing on this device is removed.')) return;

  const progress = n => openSheet(`<h3>Restoring…</h3><p>${n} of ${found.size} done. Please keep the app open.</p>`);
  progress(0);
  let n = 0;
  const back = new Set();
  try {
    // Entries first: if this is interrupted, restoring again only brings what is missing.
    await DB.putAll(use, []);
    await rememberPacks(infos);
    for (const { reader, index } of packs) {
      for (const p of index) {
        const need = wanted.has(p.key);
        if (p.film) {
          let whole = need;
          for (let i = 0; i < p.parts; i++) {
            let piece;
            try { piece = await reader.next(!whole); } catch (e) { broken.push(reader.name); whole = false; continue; }
            if (whole) await DB.put('videos', { id: partId(p.id, i, p.parts), blob: new Blob([piece], { type: p.type }) });
          }
          if (whole) { wanted.delete(p.key); back.add(p.key); progress(++n); }
          continue;
        }
        let data;
        try { data = await reader.next(!need); } catch (e) { broken.push(reader.name); continue; }
        if (!need) continue;
        await DB.put('photos', { id: p.id, blob: new Blob([data], { type: p.type }) });
        wanted.delete(p.id);
        back.add(p.id);
        if (++n % 10 === 0) progress(n);
      }
    }
  } catch (e) {
    alert(`Restoring stopped: ${e && e.message ? e.message : e}\n\nWhat was restored so far is kept. You can start again with the same files.`);
  }
  forgetPhotos();
  await loadEntries();
  askPersist();
  render();
  openSheet(`<h3>${wanted.size || broken.length ? 'Restored, but not complete' : 'Backup restored'}</h3>
    <p>${plural(use.length, 'entry', 'entries')}${back.size ? `, ${countMedia(back)}` : ''} restored.</p>
    ${broken.length ? `<p class="stop">Damaged files: ${esc([...new Set(broken)].join(', '))}</p>` : ''}
    ${wanted.size ? `<p class="stop">${areMedia(wanted)} still missing. You can restore them later.${esc(whereAre(wanted, [...before, ...infos]))}</p>` : ''}
    <button class="primary" data-action="closeSheet">Done</button>`);
}
// Names the files that hold what is missing.
function whereAre(wanted, infos) {
  const names = [...new Set(infos.filter(i => packMedia(i).some(p => wanted.has(p))).map(i => i.name))];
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
    + (missing ? `${plural(missing, 'photo is', 'photos are')} missing from this file. The text comes back without ${missing === 1 ? 'it' : 'them'}.\n\n` : '')
    + 'Restore now? Nothing on this device is removed.')) return;
  openSheet(`<h3>Restoring…</h3><p>Please keep the app open.</p>`);
  try {
    const blobs = [];
    for (const p of usePhotos) blobs.push({ id: p.id, blob: await (await fetch(p.data)).blob() });
    await DB.putAll(use, blobs);
    forgetPhotos();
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
  forgetPhotos();
  await loadEntries();
  askPersist();
  render();
  openSheet(`<h3>${error || failed.length ? 'Import not complete' : 'Import finished'}</h3>
    <p>${plural(doneEntries, 'entry', 'entries')} and ${plural(donePhotos, 'photo', 'photos')} imported.
      ${videos ? `${plural(videos, 'video is', 'videos are')} only noted in the entries.` : ''}
      ${empty ? `${plural(empty, 'empty entry was', 'empty entries were')} left out.` : ''}</p>
    ${error ? `<p class="stop">The import stopped: ${esc(error)}<br>Choose the same files again to continue.</p>` : ''}
    ${failed.length ? `<p class="stop">${plural(failed.length, 'photo', 'photos')} could not be read. Choose the same files again to try once more.</p>` : ''}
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
  view.innerHTML = `<form id="unlock-form" class="lock">
    <h1>Journal</h1>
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
    ${left ? `<p class="stop">${plural(left, 'item', 'items')} could not be encrypted yet. The app tries again at the next unlock.</p>` : ''}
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
  ...pageActions,
  back: goBack,
  backup: whileBusy(() => createBackup()),
  backupAll() {
    if (confirm('Save all photos and videos again? This is only needed if older photo or video files were lost.')) whileBusy(createBackup)(true);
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
  closeEditor,
  discardEdit: cancelEdit,
  deleteEntry: el => deleteEntry(el.dataset.id),
  removePhoto(el) { closeViewer(); removePhoto(el.dataset.id); },
  placeHere,
  mood(el) {
    readEditor();
    const v = Number(el.dataset.mood);
    editor.mood = editor.mood === v ? null : v;
    editor.dirty = true;
    document.querySelectorAll('.moods button').forEach(b => b.setAttribute('aria-pressed', Number(b.dataset.mood) === editor.mood));
    saveDraft();
    showEditorDetails(editor);
  },
  prompt() {
    closeSheet();
    const t = $('#ed-text');
    const options = PROMPTS.filter(p => p !== t.placeholder);
    t.placeholder = options[Math.floor(Math.random() * options.length)];
    if (!t.value) t.focus();
    else toast(t.placeholder);
  },
};

document.addEventListener('click', ev => {
  const el = ev.target.closest('[data-action]');
  if (!el || !actions[el.dataset.action]) return;
  ev.preventDefault();
  actions[el.dataset.action](el);
});

// Tapping the tab of the page on screen starts it afresh.
$('#nav').addEventListener('click', ev => {
  const a = ev.target.closest('a');
  if (!a) return;
  if (a.dataset.tab === 'find') state.query = '';
  if (a.getAttribute('href') !== (location.hash || '#/')) return;
  ev.preventDefault();
  if (a.dataset.tab === 'days') { state.calDay = null; state.calMonth = false; }
  if (a.dataset.tab === 'places') state.map = null;
  render();
});
document.addEventListener('keydown', ev => {
  if (ev.key !== 'Escape') return;
  if (overlay.classList.contains('open')) closeSheet(); else if (viewer) closeViewer();
});

// The part of the screen above the keyboard: the editor and the sheets stay inside it.
if (window.visualViewport) {
  const fit = () => {
    const v = window.visualViewport;
    if (v.scale > 1.05) return; // the user is zooming into a page
    const keyboard = window.innerHeight - v.height > 120;
    document.documentElement.style.setProperty('--h', keyboard ? Math.round(v.height) + 'px' : '100%');
    document.body.classList.toggle('keyboard', keyboard);
    if (v.offsetTop || window.scrollY) window.scrollTo(0, 0);
  };
  window.visualViewport.addEventListener('resize', fit);
  window.visualViewport.addEventListener('scroll', fit);
  fit();
}

window.addEventListener('hashchange', () => { navCount++; closeSheet(); render(true); });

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
  cleanVideos().catch(() => {});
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
    view.innerHTML = `<div class="empty"><h1>The journal could not be opened</h1>
      <p>${esc(e && e.message ? e.message : e)}</p></div>`;
  }
})();
