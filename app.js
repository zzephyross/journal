'use strict';
// Journal – a private diary web app.
// Everything you write is stored only on this device (in the browser's IndexedDB).
// Nothing is ever sent to a server. Backups are files you save yourself.

const $ = (sel, el = document) => el.querySelector(sel);
const view = $('#view');
const topbar = $('#topbar');
const overlay = $('#overlay');

const APP_ID = 'my-journal';
const DRAFT_KEY = 'journal-draft';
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
const state = { query: '', calMonth: null, calDay: null };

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
function storageSet(key, val) { try { localStorage.setItem(key, val); } catch (e) { /* ignore */ } }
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
    count: store => run(store, 'readonly', s => s.count()),
  };
})();

async function loadEntries() {
  entries = (await DB.all('entries')).map(normalize);
  sortEntries();
}
function normalize(e) {
  return {
    id: e.id, date: e.date, title: e.title || '', text: e.text || '',
    mood: e.mood || null, tags: Array.isArray(e.tags) ? e.tags : [],
    photos: Array.isArray(e.photos) ? e.photos : [],
    created: e.created || e.date, updated: e.updated || e.date,
  };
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
  }
}
function forgetPhoto(id) {
  const url = photoURLs.get(id);
  if (url) URL.revokeObjectURL(url);
  photoURLs.delete(id);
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
  document.body.classList.toggle('no-fab', tab === 'settings' || tab === 'entry');
}

function render() {
  const [name = '', a = '', ] = location.hash.replace(/^#\/?/, '').split('/');
  window.scrollTo(0, 0);
  if (name !== 'new' && name !== 'edit') editor = null;
  if (name === 'calendar') renderCalendar();
  else if (name === 'settings') renderSettings();
  else if (name === 'entry') renderEntry(decodeURIComponent(a));
  else if (name === 'new') renderEditor(null, a);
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

function backupBanner() {
  if (!entries.length) return '';
  const last = storageGet(LAST_BACKUP_KEY);
  const days = last ? Math.floor((Date.now() - new Date(last)) / 86400000) : null;
  if (days !== null && days < BACKUP_REMIND_DAYS) return '';
  const text = days === null ? 'You have not saved a backup yet.' : `Your last backup was ${days} days ago.`;
  return `<div class="banner warn"><b>Keep your journal safe</b>
    <span class="small">${text} Your entries live only on this phone – save a backup file to iCloud Drive.</span>
    <button class="primary" data-action="backup">Save a backup now</button></div>`;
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
  $('#extras').innerHTML = q ? '' : backupBanner() + onThisDay();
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
    <p class="section-foot">${wordCount(e.title + ' ' + e.text)} words${e.updated && e.updated !== e.created
      ? ` · edited ${fmt(e.updated, { day: 'numeric', month: 'short', year: 'numeric' })}` : ''}</p>
    <button class="danger-btn" data-action="deleteEntry" data-id="${esc(e.id)}">Delete entry</button>`;
  hydratePhotos();
}

async function deleteEntry(id) {
  const e = entries.find(x => x.id === id);
  if (!e || !confirm('Delete this entry? This cannot be undone.')) return;
  for (const p of e.photos) { await DB.del('photos', p); forgetPhoto(p); }
  await DB.del('entries', id);
  entries = entries.filter(x => x.id !== id);
  toast('Entry deleted');
  goBack();
}

// ---------------------------------------------------------------------
// Editor (new entry / edit entry)
// ---------------------------------------------------------------------

function renderEditor(id, dayParam) {
  const existing = id ? entries.find(x => x.id === id) : null;
  if (id && !existing) { location.replace('#/'); return; }

  const routeKey = existing ? existing.id : 'new/' + (dayParam || '');
  if (!editor || editor.routeKey !== routeKey) {
    let date = new Date();
    if (!existing && /^\d{4}-\d{2}-\d{2}$/.test(dayParam || '')) {
      const [y, mo, d] = dayParam.split('-').map(Number);
      date = new Date(y, mo - 1, d, date.getHours(), date.getMinutes());
    }
    const src = existing || { id: newId(), date: date.toISOString(), title: '', text: '', mood: null, tags: [], photos: [] };
    editor = {
      routeKey, id: src.id, isNew: !existing, created: existing ? existing.created : null,
      date: toLocalInput(src.date), title: src.title, text: src.text, mood: src.mood,
      tags: src.tags.join(', '), photos: [...src.photos],
      added: new Map(), removed: new Set(), dirty: false,
    };
    // Bring back text that was not saved last time (e.g. the app was closed).
    try {
      const draft = JSON.parse(storageGet(DRAFT_KEY) || 'null');
      if (draft && draft.key === (existing ? existing.id : 'new')) {
        Object.assign(editor, { date: draft.date, title: draft.title, text: draft.text, mood: draft.mood, tags: draft.tags, dirty: true });
        setTimeout(() => toast('Your unsaved text was restored'), 300);
      }
    } catch (e) { /* ignore a broken draft */ }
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

function saveDraft() {
  const { date, title, text, mood, tags } = editor;
  storageSet(DRAFT_KEY, JSON.stringify({ key: editor.isNew ? 'new' : editor.id, date, title, text, mood, tags }));
}

function renderEditorPhotos() {
  const box = $('#ed-photos');
  box.innerHTML = editor.photos.map(p =>
    `<div><img data-photo="${esc(p)}" alt=""><button type="button" data-action="removePhoto" data-id="${esc(p)}" aria-label="Remove photo">✕</button></div>`).join('');
  hydratePhotos(box);
}

async function addPhotos(ev) {
  const files = [...ev.target.files];
  ev.target.value = '';
  if (!files.length) return;
  toast(files.length > 1 ? `Adding ${files.length} photos…` : 'Adding photo…');
  for (const f of files) {
    try {
      const blob = await shrinkImage(f);
      if (!blob) continue;
      const pid = newId();
      editor.added.set(pid, blob);
      photoURLs.set(pid, URL.createObjectURL(blob));
      editor.photos.push(pid);
    } catch (e) {
      toast('A photo could not be read');
    }
  }
  editor.dirty = true;
  renderEditorPhotos();
}

function removePhoto(pid) {
  editor.photos = editor.photos.filter(p => p !== pid);
  if (editor.added.has(pid)) { editor.added.delete(pid); forgetPhoto(pid); }
  else editor.removed.add(pid);
  editor.dirty = true;
  renderEditorPhotos();
}

async function saveEntry() {
  readEditor();
  const ed = editor;
  if (!ed.title.trim() && !ed.text.trim() && !ed.photos.length) { toast('Write something first'); return; }
  let date = new Date(ed.date);
  if (isNaN(date)) date = new Date();
  try {
    for (const [pid, blob] of ed.added) await DB.put('photos', { id: pid, blob });
    for (const pid of ed.removed) { await DB.del('photos', pid); forgetPhoto(pid); }
    const now = new Date().toISOString();
    const entry = normalize({
      id: ed.id, date: date.toISOString(), title: ed.title.trim(), text: ed.text.replace(/\s+$/, ''),
      mood: ed.mood, tags: parseTags(ed.tags), photos: ed.photos,
      created: ed.created || now, updated: now,
    });
    await DB.put('entries', entry);
    entries = entries.filter(x => x.id !== entry.id);
    entries.push(entry);
    sortEntries();
  } catch (e) {
    alert('Saving failed: ' + (e && e.message ? e.message : e) + '\nYour text is still here – please try again.');
    return;
  }
  storageDel(DRAFT_KEY);
  askPersist();
  editor = null;
  toast('Saved');
  if (ed.isNew) location.replace('#/entry/' + encodeURIComponent(ed.id));
  else goBack();
}

function cancelEdit() {
  readEditor();
  if (editor.dirty && !confirm('Discard your changes?')) return;
  for (const pid of editor.added.keys()) forgetPhoto(pid);
  storageDel(DRAFT_KEY);
  editor = null;
  goBack();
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
    <div class="day-head">${fmt(selDate, { weekday: 'long', day: 'numeric', month: 'long' })}</div>
    ${sel.length ? sel.map(entryCard).join('')
      : `<p class="muted center small">No entry on this day.</p>
         <a class="primary" href="#/new/${state.calDay}">Write about this day</a>`}`;
  hydratePhotos();
}

// ---------------------------------------------------------------------
// Backup & restore (optionally locked with a password)
// ---------------------------------------------------------------------

async function renderSettings() {
  setTab('settings');
  setTop('', 'Backup', '');
  const photoCount = await DB.count('photos');
  const words = entries.reduce((n, e) => n + wordCount(e.title + ' ' + e.text), 0);
  const last = storageGet(LAST_BACKUP_KEY);
  const persisted = navigator.storage && navigator.storage.persisted ? await navigator.storage.persisted().catch(() => false) : false;
  const first = entries.length ? entries[entries.length - 1] : null;
  if (location.hash !== '#/settings') return; // the user moved on while we were counting

  view.innerHTML = `
    <div class="section-head">Your journal</div>
    <div class="card">
      <div class="row"><span class="grow">Entries</span><span class="value">${entries.length}</span></div>
      <div class="row"><span class="grow">Photos</span><span class="value">${photoCount}</span></div>
      <div class="row"><span class="grow">Words written</span><span class="value">${words.toLocaleString('en-GB')}</span></div>
      ${first ? `<div class="row"><span class="grow">Writing since</span><span class="value">${fmt(first.date, { day: 'numeric', month: 'short', year: 'numeric' })}</span></div>` : ''}
    </div>

    <div class="section-head">Backup</div>
    <div class="card">
      <button class="row action" data-action="backup">⬆︎ Save a backup file</button>
      <label class="row action">⬇︎ Restore from a backup file<input type="file" id="restore-file" accept=".json,application/json" hidden></label>
    </div>
    <p class="section-foot">Last backup: ${last ? fmtLong(last) : 'never'}.<br>
      Save it to iCloud Drive (or anywhere you like). You can lock the file with a password.
      Restoring adds the entries from the file – nothing on this device is removed.</p>

    <div class="section-head">Privacy</div>
    <div class="card"><div class="row small">
      Your journal is stored only on this device. It is never uploaded anywhere – the website only delivers the app itself.
      Nobody else can read your entries, and nothing is shared unless you save a backup file yourself.
    </div></div>
    <p class="section-foot">⚠️ Never delete the app icon from your home screen – that deletes the journal too.
      Updates install themselves. Protected storage: ${persisted ? 'on' : 'not yet (turns on after you save entries)'}.</p>`;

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
  if (!entries.length) { toast('There is nothing to back up yet'); return; }
  const password = await askBackupPassword();
  if (password === null) return;
  openSheet(`<h3>Preparing backup…</h3><p>Packing ${entries.length} entries and their photos.</p>`);
  let file;
  try {
    const photos = await DB.all('photos');
    const used = new Set(entries.flatMap(e => e.photos));
    const payload = {
      entries,
      photos: await Promise.all(photos.filter(p => used.has(p.id))
        .map(async p => ({ id: p.id, data: await blobToDataURL(p.blob) }))),
    };
    const head = { app: APP_ID, format: 1, exported: new Date().toISOString() };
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
  openSheet(`<h3>Backup ready</h3>
    <p>${esc(file.name)} (${size})${password ? ' – locked with your password' : ''}.<br>
      Choose “Save to Files” and pick iCloud Drive.</p>
    <button class="primary" id="share-btn">Save backup file</button>
    <button class="secondary" id="share-cancel">Cancel</button>`);
  $('#share-cancel').onclick = closeSheet;
  $('#share-btn').onclick = async () => {
    if (await saveFile(file)) {
      storageSet(LAST_BACKUP_KEY, new Date().toISOString());
      closeSheet();
      toast('Backup saved');
      render();
    }
  };
}

async function saveFile(file) {
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      // No title: iOS would save it as an extra "Text.txt" file.
      await navigator.share({ files: [file] });
      return true;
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
  return true;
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
  const known = new Set(entries.map(e => e.id));
  const fresh = payload.entries.filter(e => !known.has(e.id)).length;
  if (!confirm(`This backup has ${payload.entries.length} entries (${fresh} not on this device yet).\n\n`
    + 'Restore them? Entries that exist in both places are replaced by the backup version. Nothing else is removed.')) return;
  openSheet(`<h3>Restoring…</h3><p>Please keep the app open.</p>`);
  try {
    for (const p of payload.photos) {
      const blob = await (await fetch(p.data)).blob();
      await DB.put('photos', { id: p.id, blob });
      forgetPhoto(p.id);
    }
    for (const e of payload.entries) await DB.put('entries', normalize(e));
    await loadEntries();
    askPersist();
    closeSheet();
    toast(`Restored ${payload.entries.length} entries`);
    render();
  } catch (e) {
    closeSheet();
    alert('Restoring stopped with an error: ' + (e && e.message ? e.message : e));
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
    overlay.innerHTML = `<img src="${el.src}" alt="">`;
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
  render();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
