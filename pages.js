'use strict';
// Journal – the screens. One idea holds them together: a movable line.
// Above the line is what you look at (photos, earlier years, the calendar, the map),
// below it are the words. Uses helpers from app.js, which is loaded after this file.

const limit = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const MONTHS = Array.from({ length: 12 }, (_, i) => new Date(2024, i, 1).toLocaleString('en-GB', { month: 'long' }));
const dayMonth = d => fmt(d, { day: 'numeric', month: 'long' });
const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

// What an entry is called in lists.
function nameOf(e) {
  const line = e.title.trim() || e.text.trim().split('\n')[0];
  if (line) return line;
  if (e.photos.length) return countOf(e.photos, e.photoInfo);
  return e.videos.length ? plural(e.videos.length, 'video', 'videos') : 'Untitled';
}

// ---------------------------------------------------------------------
// The movable line
// ---------------------------------------------------------------------

const lineHTML = name => `<div class="line" role="slider" tabindex="0" aria-orientation="vertical" aria-label="${name}"><i></i></div>`;

// stops(): the heights at which the line may rest, smallest first. Tapping the line goes to the next one.
// onUp(y): may take over when the finger is lifted (returns true).
function movable(root, line, { stops, start, onMove = () => {}, onUp = () => false }) {
  let y = start, from = null;
  const set = (v, glide) => {
    y = v;
    root.classList.toggle('glide', !!glide);
    root.style.setProperty('--y', v + 'px');
    const s = stops();
    line.setAttribute('aria-valuemin', Math.round(s[0]));
    line.setAttribute('aria-valuemax', Math.round(s[s.length - 1]));
    line.setAttribute('aria-valuenow', Math.round(v));
    onMove(v);
  };
  const nearest = v => stops().reduce((a, b) => (Math.abs(b - v) < Math.abs(a - v) ? b : a));
  const next = () => { const s = stops(); return s[(s.indexOf(nearest(y)) + 1) % s.length]; };
  line.addEventListener('pointerdown', ev => {
    from = { y, at: ev.clientY, last: ev.clientY, t: ev.timeStamp, speed: 0, moved: false };
    try { line.setPointerCapture(ev.pointerId); } catch (e) { /* not possible for this pointer */ }
  });
  line.addEventListener('pointermove', ev => {
    if (!from) return;
    const by = ev.clientY - from.at;
    if (Math.abs(by) > 5) from.moved = true;
    from.speed = (ev.clientY - from.last) / Math.max(1, ev.timeStamp - from.t);
    from.last = ev.clientY; from.t = ev.timeStamp;
    const s = stops();
    if (from.moved) set(limit(from.y + by, Math.max(0, s[0] - 60), s[s.length - 1]), false);
  });
  const end = ev => {
    if (!from) return;
    const { moved, speed } = from;
    from = null;
    if (!moved) { if (ev.type === 'pointerup') set(next(), true); return; }
    if (ev.type === 'pointerup' && onUp(y)) return;
    const s = stops();
    const quick = speed > 0.4 ? s.find(v => v > y) || s[s.length - 1] : speed < -0.4 ? [...s].reverse().find(v => v < y) || s[0] : null;
    set(quick || nearest(y), true);
  };
  line.addEventListener('pointerup', end);
  line.addEventListener('pointercancel', end);
  line.addEventListener('keydown', ev => {
    const s = stops(), i = s.indexOf(nearest(y));
    const to = { ArrowDown: s[Math.min(i + 1, s.length - 1)], ArrowUp: s[Math.max(i - 1, 0)], Enter: next(), ' ': next() }[ev.key];
    if (to === undefined) return;
    ev.preventDefault();
    set(to, true);
  });
  set(y, false);
  return { set, get y() { return y; } };
}

// Runs fn when the screen size changes, as long as the page is there.
function whenResized(root, fn) {
  const go = () => { if (root.isConnected) fn(); else window.removeEventListener('resize', go); };
  window.addEventListener('resize', go);
}

// ---------------------------------------------------------------------
// Lists of entries
// ---------------------------------------------------------------------

function rowHTML(e, withDate = true) {
  const { title, body } = splitTitle(e);
  const place = savedPlaceName(e.place).split(',')[0];
  return `<a class="row" data-action="open" href="#/entry/${encodeURIComponent(e.id)}"><span>
    <small>${withDate ? fmt(e.date, { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric' }) : fmtTime(e.date)}${place ? ', ' + esc(place) : ''}</small>
    <b>${esc((title === 'Photo' || title === 'Untitled' ? nameOf(e) : title).slice(0, 240))}</b>
    ${body ? `<span class="snippet">${esc(body.slice(0, 200))}</span>` : ''}</span>
    ${e.photos.length ? `<img data-thumb="${esc(e.photos[0])}" alt="">` : ''}</a>`;
}

// Long lists grow while scrolling.
const PAGE = 30;
function longList(box, before, list, trail) {
  let n = 0;
  box.innerHTML = before + '<div class="rows"></div>';
  const rows = $('.rows', box);
  rows.trail = trail;
  const more = () => {
    rows.insertAdjacentHTML('beforeend', list.slice(n, n + PAGE).map(e => rowHTML(e)).join(''));
    n += PAGE;
    hydratePhotos(box);
  };
  box.onscroll = () => { if (n < list.length && box.scrollTop + box.clientHeight > box.scrollHeight - 900) more(); };
  box.scrollTop = 0;
  more();
}

// ---------------------------------------------------------------------
// Today: earlier years above the line, today's page below it
// ---------------------------------------------------------------------

function memories() {
  const now = new Date(), year = now.getFullYear(), md = dayKey(now).slice(5);
  const old = entries.filter(e => new Date(e.date).getFullYear() < year);
  const same = old.filter(e => dayKey(e.date).slice(5) === md);
  if (same.length) return { list: same.reverse(), exact: true };
  // Nothing was written on this day: the closest photo from the same time of year.
  const apart = e => {
    const d = new Date(e.date), t = new Date(now);
    t.setFullYear(d.getFullYear());
    const days = Math.abs(d - t) / 864e5;
    return Math.min(days, 365 - days);
  };
  let best = null;
  for (const e of old) if (e.photos.length && (!best || apart(e) < apart(best))) best = e;
  return { list: best ? [best] : [], exact: false };
}

// Short lines above today's page: entries of today, unfinished texts and reminders.
function todayNotes(ed) {
  const today = entries.filter(e => dayKey(e.date) === dayKey(new Date()));
  const here = ed.draftKey;
  const open = listDrafts().filter(d => d.key !== here).map(d => {
    const name = d.title.trim() || d.text.trim().split('\n')[0] || (d.photos.length ? countOf(d.photos, d.photoInfo) : 'No text yet');
    return `<a class="note" href="${d.key.startsWith('new:') ? '#/draft/' : '#/edit/'}${encodeURIComponent(d.key)}"><span>${esc(name.slice(0, 80))}</span>
      <small>Not saved yet, ${fmt(d.date, { day: 'numeric', month: 'short', year: 'numeric' })}</small></a>`;
  });
  const own = here && hasContent(ed) ? [`<p class="note"><small>Not saved yet${ed.title.trim() ? ': ' + esc(ed.title.trim().slice(0, 60)) : ''}${
    ed.photos.length ? `, ${countOf(ed.photos, ed.photoInfo)}` : ''}</small></p>`] : [];
  return [
    ...today.map(e => `<a class="note" data-action="open" href="#/entry/${encodeURIComponent(e.id)}"><span>${esc(nameOf(e))}</span><small>${fmtTime(e.date)}</small></a>`),
    ...open, ...reminders(), ...own].join('');
}
function reminders() {
  const out = [];
  if (unreadable) out.push(`<p class="note stop">${plural(unreadable, 'entry', 'entries')} could not be opened. Nothing was deleted. Keep your older backups: restoring one can bring the text back.</p>`);
  if (!entries.length) return out;
  if (!session && crypto.subtle) out.push('<button class="note" data-action="protect"><span>Your journal has no password</span><small>Set one</small></button>');
  const last = storageGet(LAST_BACKUP_KEY), changed = changedSinceBackup();
  const days = last ? Math.floor((Date.now() - new Date(last)) / 864e5) : null;
  if (days === null || (days >= BACKUP_REMIND_DAYS && changed)) {
    out.push(`<button class="note" data-action="backup"><span>${days === null ? 'No backup on this device yet' : `Last backup ${days} days ago`}</span><small>Save one</small></button>`);
  }
  return out;
}

let waiting = null; // today's page before writing has started

function renderToday(ed, writing) {
  setTab(writing ? 'editor' : 'today');
  const { list, exact } = writing ? { list: [] } : memories();
  const ids = list.map(e => e.id).reverse();
  view.innerHTML = `<section class="today${writing ? ' writing' : ''}" aria-label="${writing ? 'Writing' : 'Today'}">
    <div class="bar write-bar"><button data-action="closeEditor">Close</button><b id="ed-day"></b><button class="strong" data-action="saveEntry">Save</button></div>
    <div class="strip" id="ed-photos"></div>
    <div class="above years">${list.map(bandHTML(exact)).join('')
      || '<p class="nothing">Your photos and words from this day in earlier years will appear here.</p>'}</div>
    ${lineHTML('Line between earlier years and today')}
    <div class="below">
      <div class="head"><h1>${dayMonth(new Date())}</h1>${list.length > 1
        ? `<button data-do="years">${plural(new Set(list.map(e => new Date(e.date).getFullYear())).size, 'earlier year', 'earlier years')}</button>` : ''}</div>
      <div class="notes">${writing ? '' : todayNotes(ed)}</div>
      <div class="tools"><button id="ed-extras" data-action="more"></button><button class="strong" data-action="more">More</button></div>
      <input class="title" id="ed-title" placeholder="Title" autocomplete="off" aria-label="Title" value="${esc(ed.title)}">
      <textarea class="page" id="ed-text" aria-label="Text">${esc(ed.text)}</textarea>
      <input type="file" class="file" id="ed-file" accept="image/*,video/*" multiple aria-label="Add photos or videos">
      <div class="two"><label class="solid" for="ed-file">Add photos or videos</label><button class="plain" data-do="write">Write</button></div>
    </div></section>`;
  const root = $('.today'), line = $('.line', root), bands = [...root.querySelectorAll('.band')];
  $('.years', root).trail = ids;
  waiting = writing ? null : ed;

  const text = $('#ed-text'), title = $('#ed-title');
  for (const el of [title, text]) {
    el.addEventListener('focus', beginWriting);
    el.addEventListener('input', () => { beginWriting(); readEditor(); editor.dirty = true; saveDraft(); });
  }
  title.addEventListener('keydown', ev => { if (ev.key === 'Enter' && !ev.isComposing) { ev.preventDefault(); text.focus(); } });
  $('#ed-file').addEventListener('change', ev => { if (ev.target.files.length) { beginWriting(); addPhotos(ev); } });
  showEditorDetails(ed);
  if (writing) { renderEditorPhotos(); return; }

  // ---- The line: rest, and pulled down to all years
  let at = bands.length - 1;
  for (let i = list.length - 1; i >= 0; i--) if (list[i].photos.length) { at = i; break; }
  let H = view.clientHeight;
  const rest = () => Math.round(Math.max(80, Math.min(H * (list.length ? 0.54 : 0.24), H - 210))); // the buttons always fit
  const full = () => (list.length > 1 ? H - 74 : rest());
  const open = () => mover && mover.y > rest() + 5;
  const spread = y => {
    const p = full() === rest() ? 0 : limit((y - rest()) / (full() - rest()), 0, 1);
    root.classList.toggle('open', p > 0.3);
    const many = p === 1 && bands.length * 84 > full();
    if (many !== root.classList.contains('many')) {
      root.classList.toggle('many', many);
      if (many) requestAnimationFrame(() => { const box = $('.years', root); box.scrollTop = box.scrollHeight; }); // the newest first
    }
    bands.forEach((b, i) => {
      b.style.flexGrow = i === at ? 1 : p;
      b.classList.toggle('shut', p < 0.02 && i !== at);
      b.tabIndex = p < 0.02 && i !== at ? -1 : 0;
    });
  };
  let mover = null;
  mover = movable(root, line, {
    stops: () => (full() === rest() ? [rest()] : [rest(), full()]), start: rest(), onMove: spread,
    onUp: y => {
      if (y > rest() - 45) return false;
      beginWriting();
      text.focus(); // straight from the finger, so that the iPhone opens the keyboard
      return true;
    },
  });
  root.addEventListener('click', ev => {
    const what = ev.target.closest('[data-do]');
    if (!what) return;
    if (what.dataset.do === 'years') mover.set(open() ? rest() : full(), true);
    if (what.dataset.do === 'write') { beginWriting(); text.focus(); }
  });
  // Sideways on the picture: another year.
  const years = $('.years', root);
  let x = null, swiped = false;
  years.addEventListener('pointerdown', ev => { x = ev.clientX; swiped = false; });
  years.addEventListener('pointermove', ev => {
    if (x === null || open() || Math.abs(ev.clientX - x) < 40) return;
    at = limit(at + (ev.clientX < x ? 1 : -1), 0, bands.length - 1);
    x = null; swiped = true;
    root.classList.add('glide');
    spread(mover.y);
  });
  for (const name of ['pointerup', 'pointercancel']) years.addEventListener(name, () => { x = null; });
  years.addEventListener('click', ev => { if (swiped) { swiped = false; ev.stopPropagation(); ev.preventDefault(); } }, true);
  years.addEventListener('dragstart', ev => ev.preventDefault());
  whenResized(root, () => {
    if (root.classList.contains('writing')) return;
    const wide = open();
    H = view.clientHeight;
    mover.set(wide ? full() : rest(), false);
  });
  const pictures = bands.map(b => $('img', b));
  showPhotos([pictures[at], ...pictures.filter((_, i) => i !== at)].filter(Boolean));
}

const bandHTML = exact => e => {
  const named = e.title.trim() || e.text.trim();
  const words = e.text.trim() || e.title.trim();
  return `<a class="band" data-action="open" href="#/entry/${encodeURIComponent(e.id)}">
    ${words ? `<q>${esc(words.slice(0, 400))}</q>` : ''}
    ${e.photos.length ? `<img data-photo="${esc(e.photos[0])}" data-gone="quiet" alt="">` : ''}
    <span class="label"><b>${new Date(e.date).getFullYear()}</b><span>${
      esc(exact ? (named ? nameOf(e) : savedPlaceName(e.place).split(',')[0] || nameOf(e)).slice(0, 120) : dayMonth(e.date))}</span></span></a>`;
};

// Today's page turns into the editor in place. The text field stays the same one,
// so the first tap already opens the keyboard.
function beginWriting() {
  if (editor || !waiting) return;
  editor = waiting;
  waiting = null;
  editor.routeKey = '#/new';
  if (editor.isNew && !editor.draftKey) editor.date = editor.startDate = toLocalInput(new Date());
  history.pushState(null, '', '#/new');
  navCount++;
  $('.today').classList.add('writing');
  setTab('editor');
  showEditorDetails(editor);
  renderEditorPhotos();
}

// The day in the bar, and what is set behind "More".
function showEditorDetails(ed) {
  const day = (ed.date || ed.startDate).slice(0, 10);
  const isToday = day === dayKey(new Date());
  $('#ed-day').textContent = isToday ? 'Today' : fmt(day + 'T12:00', { day: 'numeric', month: 'long', year: 'numeric' });
  const text = $('#ed-text');
  if (!PROMPTS.includes(text.placeholder)) text.placeholder = isToday ? 'Write about today' : 'Write about this day';
  const placed = ed.photos.filter(p => ed.photoInfo[p] && 'lat' in ed.photoInfo[p]).length;
  const m = moodOf(ed.mood);
  $('#ed-extras').textContent = [
    ed.place ? savedPlaceName(ed.place) || 'Place added' : placed ? `${placed === ed.photos.length ? countOf(ed.photos, ed.photoInfo) : `${placed} of ${ed.photos.length}`} with a place`
      : ed.photos.length ? 'No place yet' : '',
    m ? m.l : '', parseTags(ed.tags).map(t => '#' + t).join(' ')].filter(Boolean).join(', ');
}

function renderEditorPhotos() {
  const box = $('#ed-photos');
  if (!box || !editor) return;
  const x = box.scrollLeft;
  box.classList.toggle('has', editor.photos.length > 0);
  box.innerHTML = editor.photos.map((p, i) =>
    `<button data-action="viewOwn" data-n="${i}" aria-label="${videoOf(editor, p) ? 'Video' : 'Photo'} ${i + 1}"><img data-photo="${esc(p)}" alt="">${videoMark(editor, p)}</button>`).join('')
    + `<label class="add" for="ed-file">${editor.photos.length ? 'Add more' : 'Add photos or videos'}</label>`;
  box.scrollLeft = x;
  showPhotos([...box.querySelectorAll('img')]);
  showEditorDetails(editor);
}

// Tells a video from a photo, with its length.
function videoMark(e, id, word = 'Play') {
  const v = videoOf(e, id);
  return v ? `<span class="mark">${[word, videoTime(v)].filter(Boolean).join(' ')}</span>` : '';
}

// A mood is one line, bent down or up.
const moodLine = v => {
  const bend = (v - 3) * 5;
  return `<svg viewBox="0 0 30 18" aria-hidden="true"><path d="M4 ${9 - bend * 0.45}Q15 ${9 + bend * 0.9} 26 ${9 - bend * 0.45}"/></svg>`;
};

function moreSheet() {
  const ed = editor;
  if (!ed || ed.saving) return;
  const noPlace = ed.photos.filter(p => ed.added.has(p) && !(ed.photoInfo[p] && 'lat' in ed.photoInfo[p])).length;
  openSheet(`<h3>More</h3>
    <button class="keep" data-action="editorPlace"><span>Place</span><small>${ed.place ? esc(savedPlaceName(ed.place)) || 'Added' : 'Add'}</small></button>
    ${noPlace ? `<button class="keep" data-action="placeHere"><span>${ed.photos.some(p => videoOf(ed, p)) ? plural(noPlace, 'new item has', 'new items have') : plural(noPlace, 'new photo has', 'new photos have')} no place</span><small>Use where I am now</small></button>
      <p class="hint">For photos from your library, tap Options in the photo picker and turn on Location.</p>` : ''}
    <h4>Mood</h4><div class="moods">${MOODS.map(m =>
      `<button type="button" data-action="mood" data-mood="${m.v}" aria-pressed="${ed.mood === m.v}">${moodLine(m.v)}${m.l}</button>`).join('')}</div>
    <h4><label for="ed-tags">Tags, with commas</label></h4>
    <input id="ed-tags" value="${esc(ed.tags)}" placeholder="family, travel" autocomplete="off" autocapitalize="off">
    <h4><label for="ed-date">Date and time</label></h4>
    <input type="datetime-local" id="ed-date" value="${esc(ed.date)}">
    <button class="keep" data-action="prompt"><span>Give me an idea</span></button>
    <button class="keep stop" data-action="discardEdit"><span>Discard ${ed.isNew ? 'this entry' : 'these changes'}</span></button>
    <button class="primary" data-action="closeSheet">Done</button>`);
  for (const id of ['#ed-tags', '#ed-date']) {
    $(id).addEventListener('input', () => { if (editor !== ed) return; readEditor(); ed.dirty = true; saveDraft(); showEditorDetails(ed); });
  }
}

// ---------------------------------------------------------------------
// Reading an entry
// ---------------------------------------------------------------------

const ratios = new Map(); // height : width of photos that were already shown

// Photos side by side. Only those close to the visible one are loaded.
function startPager(pager, count, onChange) {
  const images = [...pager.querySelectorAll('img')];
  let last = -1;
  const look = () => {
    const i = limit(Math.round(pager.scrollLeft / Math.max(1, pager.clientWidth)), 0, count - 1);
    onChange(pager.scrollLeft / Math.max(1, pager.clientWidth), i);
    if (i === last) return;
    last = i;
    const near = [i, i + 1, i - 1, i + 2].map(n => images[n]).filter(x => x && x.isConnected && !x.src);
    showPhotos(near);
  };
  pager.addEventListener('scroll', look, { passive: true });
  pager.addEventListener('keydown', ev => {
    const by = { ArrowRight: 1, ArrowLeft: -1 }[ev.key];
    if (!by) return;
    ev.preventDefault();
    pager.scrollBy({ left: by * pager.clientWidth, behavior: calm() ? 'auto' : 'smooth' });
  });
  look();
  return look;
}

// keep: stay at the same place (after a change to the entry on screen).
function renderEntry(id, keep = false) {
  const e = entries.find(x => x.id === id);
  if (!e) { location.replace('#/'); return; }
  const box = $('#entry');
  const was = keep && !box.hidden ? { top: $('.read', box).scrollTop, left: $('.pager', box) ? $('.pager', box).scrollLeft : 0, y: box.style.getPropertyValue('--y') } : null;
  setTab('entry');
  const trail = (state.trail || []).filter(x => entries.some(y => y.id === x));
  const inTrail = trail.includes(id);
  const ids = inTrail ? trail : entries.map(x => x.id), at = ids.indexOf(id);
  const near = (other, word) => {
    const x = entries.find(y => y.id === other);
    return x ? `<button data-action="near" data-id="${esc(x.id)}"><small>${word}</small>${fmt(x.date, { day: 'numeric', month: 'short', year: 'numeric' })}</button>` : '<span></span>';
  };
  const n = e.photos.length, m = moodOf(e.mood);
  box.hidden = false;
  box.innerHTML = `<div class="bar"><button data-action="back">Back</button><b id="count"></b><button data-action="edit" data-id="${esc(e.id)}">Edit</button></div>
    <div class="read scroll">${n ? `<div class="pager" tabindex="0" aria-label="Photos">${e.photos.map((p, i) =>
      `<button data-action="viewPhoto" data-id="${esc(e.id)}" data-n="${i}" aria-label="${videoOf(e, p) ? 'Play video' : 'Open photo'} ${i + 1}"><img data-photo="${esc(p)}" alt="">${videoMark(e, p)}</button>`).join('')}</div>` : ''}
    ${lineHTML('Line between photos and words')}
    <article class="body">
      <div class="when"><span>${fmtLong(e.date)}</span><span>${fmtTime(e.date)}</span></div>
      ${readDraft(e.id) ? `<a class="note" href="#/edit/${encodeURIComponent(e.id)}"><span>You have changes that are not saved yet</span><small>Continue</small></a>` : ''}
      ${e.title ? `<h1>${esc(e.title)}</h1>` : ''}
      ${e.text ? `<div class="etext">${esc(e.text)}</div>` : ''}
      <div class="extras">${entryPlaceButton(e)}
        ${m ? `<span class="mood">${moodLine(m.v)}${m.l}</span>` : ''}
        ${e.tags.map(t => `<button data-action="tag" data-tag="${esc(t)}">#${esc(t)}</button>`).join('')}</div>
      ${videoLine(e)}
      <div class="near">${near(ids[at + 1], 'Earlier')}${near(ids[at - 1], 'Later')}</div>
      <p class="hint">${plural(wordCount(e.title + ' ' + e.text), 'word', 'words')}${e.updated && e.updated !== e.created
        ? `, edited ${fmt(e.updated, { day: 'numeric', month: 'short', year: 'numeric' })}` : ''}</p>
      <button class="stop" data-action="deleteEntry" data-id="${esc(e.id)}">Delete entry</button>
    </article></div>`;
  nameEntryPlace(e);
  const line = $('.line', box), pager = $('.pager', box), read = $('.read', box);
  if (!pager) { line.classList.add('still'); line.tabIndex = -1; if (was) read.scrollTop = was.top; return; }

  const H = () => box.clientHeight;
  const first = () => Math.round(limit(pager.clientWidth * (ratios.get(e.photos[0]) || 0.75), 180, H() * 0.58));
  const mover = movable(box, line, {
    stops: () => [...new Set([Math.round(H() * 0.24), first(), Math.round(H() - 122)])].sort((a, b) => a - b), start: first(),
  });
  // The thick part of the line shows which photo is in view.
  const mark = $('i', line), count = $('#count');
  const look = startPager(pager, n, (exact, i) => {
    if (n < 2) return;
    mark.style.margin = '0';
    mark.style.width = 100 / n + '%';
    mark.style.left = exact * 100 / n + '%';
    count.textContent = `${i + 1} of ${n}`;
  });
  const image = $('img', pager);
  image.addEventListener('load', () => {
    const known = ratios.has(e.photos[0]), before = first();
    ratios.set(e.photos[0], image.naturalHeight / image.naturalWidth);
    if (!known && Math.abs(mover.y - before) < 2) mover.set(first(), false);
  });
  if (was) {
    if (was.y) mover.set(parseFloat(was.y), false);
    pager.scrollLeft = was.left;
    read.scrollTop = was.top;
    look();
  }
  whenResized(box.firstElementChild, () => mover.set(first(), false));
}
function closeEntry() {
  const box = $('#entry');
  box.hidden = true;
  box.innerHTML = '';
}

function videoLine(e) {
  if (!e.videos.length) return '';
  const length = s => `${Math.floor(s / 60)}:${pad(Math.round(s) % 60)}`;
  return `<p class="hint">${plural(e.videos.length, 'video', 'videos')} (${e.videos.map(v => length(v.seconds)).join(', ')}).
    ${e.videos.length === 1 ? 'It is' : 'They are'} only in your Day One files. Please keep them.</p>`;
}

const formatPlace = ({ lat, lon }) =>
  `${Math.abs(lat).toFixed(4)}° ${lat < 0 ? 'S' : 'N'}, ${Math.abs(lon).toFixed(4)}° ${lon < 0 ? 'W' : 'E'}`;

// Opens one place on openstreetmap.org, with streets. Nothing is sent before the link is tapped.
const STREET_MAP_NOTE = '“Show streets” sends this one place to OpenStreetMap.';
function streetMapLink({ lat, lon }, look = '') {
  const at = [lat, lon].map(n => Number(n).toFixed(5)); // about one metre
  return `<a class="${look}" href="https://www.openstreetmap.org/?mlat=${at[0]}&amp;mlon=${at[1]}#map=17/${at[0]}/${at[1]}" target="_blank" rel="noopener noreferrer">Show streets</a>`;
}

// ---------------------------------------------------------------------
// Photos in full size
// ---------------------------------------------------------------------

let viewer = null; // { ids, entry, at }

// entryId null: the photos of the entry that is being written.
function openViewer(ids, at, entryId) {
  const box = $('#viewer'), e = entryId === null ? editor : entries.find(x => x.id === entryId);
  viewer = { ids, entry: entryId, at };
  box.hidden = false;
  box.innerHTML = `<div class="bar"><button data-action="closeViewer">Close</button><b id="v-count"></b><span></span></div>
    <div class="pager" tabindex="0" aria-label="Photos">${ids.map(p => `<div><img data-photo="${esc(p)}" alt="">${videoOf(e, p)
      ? `<button class="play" data-action="playVideo" data-id="${esc(p)}">${['Play', videoTime(videoOf(e, p))].filter(Boolean).join(' ')}</button>` : ''}</div>`).join('')}</div>
    <div class="under" id="v-under"></div>`;
  const pager = $('.pager', box);
  pager.scrollLeft = at * pager.clientWidth;
  let shown = -1;
  startPager(pager, ids.length, (exact, i) => {
    if (i === shown) return;
    if (shown >= 0) stopVideo(); // moved on to another one
    shown = i;
    viewer.at = i;
    $('#v-count').textContent = ids.length > 1 ? `${i + 1} of ${ids.length}` : '';
    showCaption();
  });
  pager.focus({ preventScroll: true });
  if (videoOf(e, ids[at])) playVideo(ids[at]);
}
function closeViewer() {
  stopVideo();
  viewer = null;
  const box = $('#viewer');
  box.hidden = true;
  box.innerHTML = '';
}
// Where and when the photo was taken.
function showCaption() {
  if (!viewer) return;
  const id = viewer.ids[viewer.at], own = viewer.entry === null;
  const e = own ? editor : entries.find(x => x.id === viewer.entry);
  const info = (e && e.photoInfo[id]) || {}, placed = 'lat' in info;
  // The time is shown as it was at the place of the photo, so the time zone is left out.
  const taken = info.taken ? fmt(info.taken.slice(0, 19), { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
  $('#v-under').innerHTML = `<p><span id="v-place">${placed ? formatPlace(info) : 'No place saved'}</span>${taken ? `<br>${taken}` : ''}</p>
    <div><button data-action="setPhotoPlace" data-id="${own ? 'editor' : esc(e.id)}" data-place="${esc(id)}">${placed ? 'Change place' : 'Add place'}</button>
    ${own ? `<button data-action="removePhoto" data-id="${esc(id)}">Remove</button>` : placed ? streetMapLink(info) : ''}</div>
    ${!own && placed ? `<small>${STREET_MAP_NOTE}</small>` : ''}`;
  if (!placed) return;
  const spot = $('#v-place');
  loadMapData().then(data => {
    const text = placeText(describePlace(data, info.lat, info.lon));
    if (text && spot.isConnected) spot.textContent = `${text} (${formatPlace(info)})`;
  }).catch(() => {}); // the position alone stays
}

// ---------------------------------------------------------------------
// Days: a year is twelve lines
// ---------------------------------------------------------------------

const dayOf = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
function pagesByDay() {
  const days = new Map();
  for (const e of entries) {
    const k = dayKey(e.date);
    if (!days.has(k)) days.set(k, []);
    days.get(k).push(e);
  }
  return days;
}

function renderDays() {
  setTab('days');
  const byDay = pagesByDay(), today = dayKey(new Date()), thisYear = new Date().getFullYear();
  if (!state.calDay) {
    // Early in January the new year is still empty: start with the year before.
    const inYear = y => entries.filter(e => new Date(e.date).getFullYear() === y);
    const early = inYear(thisYear).length < 8 && inYear(thisYear - 1)[0];
    state.calDay = early ? dayKey(early.date) : entries.length && dayKey(entries[0].date) <= today ? dayKey(entries[0].date) : today;
  }
  const years = [];
  const firstYear = entries.length ? Math.min(thisYear, new Date(entries[entries.length - 1].date).getFullYear()) : thisYear;
  const lastYear = entries.length ? Math.max(thisYear, new Date(entries[0].date).getFullYear()) : thisYear;
  for (let y = lastYear; y >= firstYear; y--) years.push(y);
  view.innerHTML = `<section class="days" aria-label="Days"><div class="above"></div>${lineHTML('Line between the calendar and the entries')}
    <div class="below"><div class="head"></div><div class="scroll"></div></div></section>`;
  const root = $('.days'), above = $('.above', root);
  const parts = () => state.calDay.split('-').map(Number);
  const reachable = k => k <= today || byDay.has(k);

  function drawMonth() {
    const [y, m, d] = parts();
    const offset = (new Date(y, m - 1, 1).getDay() + 6) % 7; // weeks start on Monday
    let cells = '<span></span>'.repeat(offset);
    for (let i = 1; i <= new Date(y, m, 0).getDate(); i++) {
      const k = dayOf(y, m, i), list = byDay.get(k), photo = list && list.flatMap(e => e.photos)[0];
      cells += `<button class="day${photo ? ' pic' : ''}${list ? ' has' : ''}" data-day="${k}" aria-pressed="${i === d}" aria-label="${i} ${MONTHS[m - 1]}${list ? ', written' : ''}"${
        reachable(k) ? '' : ' disabled'}>${photo ? `<img data-thumb="${esc(photo)}" data-gone="quiet" alt="">` : ''}<span>${i}</span></button>`;
    }
    above.innerHTML = `<div class="month"><div class="bar"><button data-step="-1" aria-label="Month before">Before</button>
      <button data-do="year" aria-label="${MONTHS[m - 1]} ${y}, back to the whole year"><b>${MONTHS[m - 1]} ${y}</b></button><button data-step="1" aria-label="Month after">After</button></div>
      <div class="week" aria-hidden="true">${['M', 'T', 'W', 'T', 'F', 'S', 'S'].map(w => `<span>${w}</span>`).join('')}</div><div class="grid">${cells}</div></div>`;
    hydratePhotos(above);
  }
  function drawYear() {
    const [y, m, d] = parts(), W = 310;
    const X = i => 4 + (i - 1) * (W - 8) / 30;
    let base = '', words = '', pictures = '';
    for (let mo = 1; mo <= 12; mo++) {
      const at = mo * 30 - 8, last = new Date(y, mo, 0).getDate();
      base += `M${X(1)} ${at}H${X(last)}`;
      for (let i = 1; i <= last; i++) {
        const list = byDay.get(dayOf(y, mo, i));
        if (!list) continue;
        if (list.some(e => e.photos.length)) pictures += `M${X(i)} ${at}v-17`; else words += `M${X(i)} ${at}v-8`;
      }
    }
    const mark = (mo, day) => `M${X(day)} ${mo * 30 - 6}v-22`;
    above.innerHTML = `<div class="yearbar">${years.map(v => `<button data-year="${v}" aria-pressed="${v === y}">${v}</button>`).join('')}</div>
      <div class="year"><div class="names">${MONTHS.map((name, i) => `<button data-month="${i + 1}" aria-label="Open ${name}">${name.slice(0, 3)}</button>`).join('')}</div>
      <svg class="ticks" viewBox="0 0 ${W} 360" preserveAspectRatio="none" role="img" aria-label="${y}: tall marks are days with photos, short marks are days with words">
      <path class="base" d="${base}"/><path d="${words}"/><path d="${pictures}"/><path class="now" d="${mark(m, d)}"/></svg></div>`;
    const svg = $('.ticks', above), bar = $('.yearbar', above), on = $('[aria-pressed=true]', bar);
    if (on) bar.scrollLeft = on.offsetLeft - bar.clientWidth / 2 + on.offsetWidth / 2;
    const scrub = ev => {
      const r = svg.getBoundingClientRect();
      const mo = limit(Math.floor((ev.clientY - r.top) / r.height * 12), 0, 11) + 1, last = new Date(y, mo, 0).getDate();
      let day = limit(Math.round(((ev.clientX - r.left) / r.width * W - 4) / (W - 8) * 30) + 1, 1, last);
      // A finger is wider than a day, so a written day close by is taken.
      for (const by of [0, 1, -1, 2, -2, 3, -3]) if (byDay.has(dayOf(y, mo, day + by))) { day += by; break; }
      const k = dayOf(y, mo, day);
      if (k === state.calDay || !reachable(k)) return;
      state.calDay = k;
      $('.now', svg).setAttribute('d', mark(mo, day));
      drawBelow();
    };
    let down = false;
    svg.addEventListener('pointerdown', ev => { down = true; try { svg.setPointerCapture(ev.pointerId); } catch (e) { /* fine without */ } scrub(ev); });
    svg.addEventListener('pointermove', ev => { if (down) scrub(ev); });
    for (const name of ['pointerup', 'pointercancel']) svg.addEventListener(name, () => { down = false; });
  }
  const drawAbove = () => (state.calMonth ? drawMonth() : drawYear());
  function drawBelow() {
    const [y, m, d] = parts(), list = byDay.get(state.calDay) || [];
    const draft = draftForDay(state.calDay);
    $('.head', root).innerHTML = `<h1>${d} ${MONTHS[m - 1]}</h1><button data-action="writeDay" data-day="${state.calDay}">${
      draft ? 'Go on writing' : state.calDay === today ? 'Write' : 'Write for this day'}</button>`;
    const before = entries.filter(e => dayKey(e.date) < state.calDay);
    longList($('.scroll', root), (list.map(e => rowHTML(e, false)).join('') || '<p class="quiet">Nothing written on this day.</p>')
      + (before.length ? '<p class="quiet before">Before that</p>' : ''), before, null);
  }
  const H = () => view.clientHeight;
  const stops = () => [Math.round(H() * 0.3), Math.round(H() * 0.6), H() - 74];
  const mover = movable(root, $('.line', root), { stops, start: state.daysLine ? stops()[state.daysLine] : stops()[1],
    onMove: y => { const i = stops().indexOf(Math.round(y)); if (i >= 0) state.daysLine = i; } });
  whenResized(root, () => mover.set(stops()[state.daysLine ?? 1], false));
  drawAbove();
  drawBelow();

  const jump = k => { state.calDay = k; drawAbove(); drawBelow(); };
  // The newest written day of a year or month, otherwise its first day.
  const openAt = (prefix, first) => {
    const written = entries.map(e => dayKey(e.date)).find(k => k.startsWith(prefix));
    if (!written && first > today) { toast('These days are still to come'); return false; }
    jump(written || first);
    return true;
  };
  root.addEventListener('click', ev => {
    const b = ev.target.closest('button');
    if (!b) return;
    const [y, m] = parts(), { year, month, step, day } = b.dataset;
    if (year) openAt(year + '-', dayOf(year, 1, 1));
    else if (month) { const was = state.calMonth; state.calMonth = true; if (!openAt(dayOf(y, month, 1).slice(0, 7), dayOf(y, month, 1))) state.calMonth = was; }
    else if (step) { const t = new Date(y, m - 1 + Number(step), 1); openAt(dayKey(t).slice(0, 7), dayKey(t)); }
    else if (day && !b.dataset.action) jump(day);
    else if (b.dataset.do === 'year') { state.calMonth = false; drawAbove(); }
  });
}

// ---------------------------------------------------------------------
// Find: search, tags, and everything that keeps the journal safe
// ---------------------------------------------------------------------

const townsOf = new Map(); // names from the map, for entries whose place has no name of its own
function matches(e, q) {
  if (q.startsWith('#')) return e.tags.some(tag => tag.toLowerCase().startsWith(q.slice(1)));
  const p = e.place || {};
  return [e.title, e.text, e.tags.join(' '), p.name, p.city, p.region, p.country, townsOf.get(e.id)].filter(Boolean).join('\n').toLowerCase().includes(q);
}
async function learnTowns() {
  const todo = entries.filter(e => !townsOf.has(e.id) && !(e.place && e.place.city) && (e.place || placedPhotos(e).length));
  if (!todo.length) return false;
  const data = await loadMapData();
  for (const e of todo) {
    const spots = e.place ? [e.place] : placedPhotos(e).map(p => e.photoInfo[p]);
    townsOf.set(e.id, [...new Set(spots.map(s => placeText(describePlace(data, s.lat, s.lon))))].join('\n'));
  }
  return true;
}

function renderFind() {
  setTab('find');
  townsOf.clear(); // places may have been changed
  view.innerHTML = `<section class="find" aria-label="Find"><div class="ask"><input id="q" type="search" placeholder="Find a word, place or tag" value="${esc(state.query)}"
    autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="Find"></div><div class="rule"></div><div class="scroll" id="found"></div></section>`;
  const q = $('#q');
  q.addEventListener('input', () => { state.query = q.value; drawFound(); });
  q.addEventListener('keydown', ev => { if (ev.key === 'Enter') q.blur(); });
  drawFound();
  learnTowns().then(more => { if (more && q.isConnected && state.query.trim()) drawFound(); }).catch(() => {});
}
function drawFound() {
  const box = $('#found'), q = state.query.trim().toLowerCase();
  if (q) {
    const hits = entries.filter(e => matches(e, q));
    longList(box, `<p class="quiet">${hits.length ? plural(hits.length, 'entry', 'entries') : `Nothing found for “${esc(state.query.trim())}”.`}</p>`, hits, hits.map(e => e.id));
    return;
  }
  box.onscroll = null;
  const tags = new Map();
  for (const e of entries) for (const t of e.tags) tags.set(t, (tags.get(t) || 0) + 1);
  const list = [...tags].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(t => t[0]);
  const tagHTML = t => `<button data-action="tag" data-tag="${esc(t)}">#${esc(t)}</button>`;
  box.innerHTML = `${list.length ? `<h2>Tags</h2><div class="words">${list.slice(0, 24).map(tagHTML).join('')}${
    list.length > 24 ? '<button class="strong" id="all-tags">All tags</button>' : ''}</div>` : ''}<div id="safe"></div>`;
  if (list.length > 24) $('#all-tags').onclick = ev => { ev.target.parentNode.innerHTML = list.map(tagHTML).join(''); };
  drawSafe();
}

async function drawSafe() {
  const box = $('#safe');
  const stored = await storedMedia();
  const refs = entries.flatMap(mediaOf);
  const films = new Set(refs.filter(isVideoKey).map(k => k.slice(6)));
  const have = { photos: 0, videos: 0 }, gone = { photos: 0, videos: 0 };
  for (const k of refs) if (!films.has(k)) (stored.has(k) ? have : gone)[isVideoKey(k) ? 'videos' : 'photos']++;
  const amount = kind => have[kind].toLocaleString('en-GB') + (gone[kind] ? ` (${gone[kind]} missing)` : '');
  const changed = changedSinceBackup();
  const record = await backupRecord();
  const inBackup = new Set(record.packs.flatMap(packMedia));
  const fresh = new Set(refs.filter(p => stored.has(p) && !inBackup.has(p)));
  const words = entries.reduce((n, e) => n + wordCount(e.title + ' ' + e.text), 0);
  const last = storageGet(LAST_BACKUP_KEY);
  const persisted = navigator.storage && navigator.storage.persisted ? await navigator.storage.persisted().catch(() => false) : false;
  const first = entries[entries.length - 1];
  if (!box.isConnected) return; // the user moved on while we were counting

  const row = (action, text, more = '') => `<button class="keep" data-action="${action}"><span>${text}</span><small>${more}</small></button>`;
  const fact = (text, value) => `<div class="keep"><span>${text}</span><small>${value}</small></div>`;
  box.innerHTML = `<h2>Keep it safe</h2>
    ${row('backup', 'Save a backup', last ? fmt(last, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : 'None yet')}
    <p class="hint">${last ? changed ? `${plural(changed, 'entry was', 'entries were')} added or edited since the last backup.` : 'Nothing was added or edited since the last backup.'
      : 'You have not saved a backup on this device yet.'}
      ${fresh.size ? `${areMedia(fresh)} not in a backup yet.` : ''}</p>
    <label class="keep"><span>Restore from backup files</span><input type="file" class="file" id="restore-file" multiple></label>
    ${session ? row('lock', 'Lock now') + row('changePassword', 'Change password') : crypto.subtle ? row('protect', 'Set a password', 'None yet') : ''}
    <label class="keep"><span>Import from Day One</span><input type="file" class="file" id="dayone-file" accept=".zip,application/zip" multiple></label>
    ${record.packs.length ? row('backupAll', 'Save all photos and videos again') : ''}

    <h2>Your journal</h2>
    ${fact('Entries', entries.length.toLocaleString('en-GB'))}
    ${fact('Photos', amount('photos'))}
    ${films.size ? fact('Videos', amount('videos')) : ''}
    ${fact('Words', words.toLocaleString('en-GB'))}
    ${first ? fact('Writing since', fmt(first.date, { day: 'numeric', month: 'long', year: 'numeric' })) : ''}

    <h2>Good to know</h2>
    <p class="hint">${session
      ? `Your entries, photos, videos and drafts are stored encrypted on this device and are not sent to any server. The app locks when it is closed, and after ${LOCK_AFTER_MINUTES} minutes in the background. If you forget the password, nobody can open your journal or its locked backups.`
      : 'Your journal is stored on this device, in this app. It is not sent to any server. It is not locked yet: anyone who can use this device unlocked can read it.'}</p>
    <p class="hint">A backup has one text file with all entries, and photo and video files with only what is new. <b>Keep all photo and video files:</b> each one holds something different.
      Of the text files, the newest is enough. Store them outside this device, and check that they arrived. ${session
      ? 'They are locked with your journal password.' : 'Without a password, anyone who gets the files can read them.'}
      Restoring never removes entries, and the newer version of an entry is kept.</p>
    <p class="hint">Day One: choose the JSON export files (.zip), best on a computer. Nothing is uploaded, and your files are not changed. Entries that are already here are not imported twice.</p>
    <p class="hint"><b>Deleting the app icon or clearing the website data deletes the journal.</b> Without a backup it cannot be brought back. Updates install themselves.
      Protected from automatic clean-up by the browser: ${persisted ? 'yes' : 'no'}.</p>`;
  const choose = (id, work) => $(id).addEventListener('change', ev => {
    const files = [...ev.target.files];
    ev.target.value = '';
    if (files.length) whileBusy(work)(files);
  });
  choose('#restore-file', restoreFiles);
  choose('#dayone-file', importDayOne);
}

// ---------------------------------------------------------------------
// Taps
// ---------------------------------------------------------------------

// Opens a page within the tap itself: only then does the iPhone show the keyboard.
function openPage(hash) {
  history.pushState(null, '', hash);
  navCount++;
  closeSheet();
  closeViewer();
  render();
}

const pageActions = {
  open(el) {
    const from = el.closest('.rows, .years');
    state.trail = from && from.trail ? from.trail : null;
    location.hash = el.getAttribute('href');
  },
  near(el) { location.replace('#/entry/' + encodeURIComponent(el.dataset.id)); },
  edit: el => openPage('#/edit/' + encodeURIComponent(el.dataset.id)),
  writeDay(el) {
    openPage('#/new/' + el.dataset.day);
    const text = $('#ed-text');
    if (text && !text.value) text.focus();
  },
  more: moreSheet,
  editorPlace: () => choosePlace('editor', null),
  viewPhoto: el => { const e = entries.find(x => x.id === el.dataset.id); if (e) openViewer([...e.photos], Number(el.dataset.n), e.id); },
  viewOwn: el => { if (editor) openViewer([...editor.photos], Number(el.dataset.n), null); },
  closeViewer,
  playVideo: el => playVideo(el.dataset.id),
  tag(el) {
    state.query = '#' + el.dataset.tag;
    if (location.hash === '#/find') renderFind(); else location.hash = '#/find';
  },
};
