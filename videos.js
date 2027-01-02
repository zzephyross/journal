'use strict';
// Journal – videos. A video belongs to an entry like a photo: its still picture is stored with the
// photos, under the same id, so lists, calendar and map treat it like any photo. The video itself is
// stored in pieces, because a phone cannot encrypt a large file in one go.
// photoInfo[id].video = { seconds, size, type, parts } tells that a photo is the picture of a video.

const VIDEO_PART = 8e6;      // bytes per piece
const VIDEO_MAX = 200e6;     // larger ones could fill the memory of the phone
const isVideoFile = f => /^video\//i.test(f.type) || (!f.type && /\.(mov|mp4|m4v|webm)$/i.test(f.name));
const videoOf = (e, id) => (e && e.photoInfo[id] && e.photoInfo[id].video) || null;
const partId = (id, n, parts) => `${id}:${n}:${parts}`;
const videoTime = v => (v.seconds ? `${Math.floor(v.seconds / 60)}:${pad(Math.round(v.seconds) % 60)}` : '');

function cleanVideo(v) {
  if (!v || !Number.isInteger(v.parts) || v.parts < 1 || v.parts > 1000) return null;
  return { parts: v.parts, seconds: Number.isFinite(v.seconds) ? v.seconds : 0, size: Number.isFinite(v.size) ? v.size : 0,
    type: /^video\/[a-z0-9.+-]+$/i.test(v.type) ? v.type : 'video/mp4' };
}

// ---- Counting: photos and videos that belong to entries, as one list of names
const videoKey = id => 'video:' + id;
const isVideoKey = key => key.startsWith('video:');
const mediaOf = e => e.photos.flatMap(p => (videoOf(e, p) ? [p, videoKey(p)] : [p]));
const packMedia = pack => [...pack.photos, ...(pack.videos || []).map(videoKey)];
// Everything stored on this device. A video counts only if all of its pieces are there.
async function storedMedia() {
  const have = new Set(await DB.keys('photos'));
  const pieces = new Map();
  for (const key of await DB.keys('videos')) {
    const [, id, , parts] = key.match(/^(.*):(\d+):(\d+)$/);
    const name = id + ':' + parts;
    pieces.set(name, (pieces.get(name) || 0) + 1);
    if (pieces.get(name) === Number(parts)) have.add(videoKey(id));
  }
  return have;
}
// "3 photos and 1 video". The still picture of a counted video is not counted as a photo.
function countMedia(keys) {
  const list = [...keys], videos = list.filter(isVideoKey).length, all = new Set(list);
  const photos = list.filter(k => !isVideoKey(k) && !all.has(videoKey(k))).length;
  return [photos || !videos ? plural(photos, 'photo', 'photos') : '', videos ? plural(videos, 'video', 'videos') : ''].filter(Boolean).join(' and ');
}
const countOf = (ids, info) => countMedia(mediaOf({ photos: ids, photoInfo: info || {} }));
const areMedia = keys => `${countMedia(keys)} ${/^1 \w+$/.test(countMedia(keys)) ? 'is' : 'are'}`;

// ---------------------------------------------------------------------
// Adding a video
// ---------------------------------------------------------------------

// Holds off the cleaning in other windows while pieces are written that no entry or draft knows yet.
const whileAdding = fn => (navigator.locks ? navigator.locks.request('journal-videos', { mode: 'shared' }, fn) : fn());

// Stores a video and its still picture. Returns what the entry has to remember, or null if it was cancelled.
async function storeVideo(id, file, cancelled) {
  if (file.size > VIDEO_MAX) throw new Error(`“${file.name}” is too large (${sizeText(file.size)}). A video can have up to ${sizeText(VIDEO_MAX)}. It was not added and stays in your Photos app.`);
  const space = navigator.storage && navigator.storage.estimate ? await navigator.storage.estimate().catch(() => null) : null;
  if (space && space.quota && space.quota - space.usage < file.size * 1.2) throw new Error(`There is not enough free space for “${file.name}” (${sizeText(file.size)}).`);
  const { picture, seconds, unknown } = await stillPicture(file);
  const parts = Math.max(1, Math.ceil(file.size / VIDEO_PART));
  const type = /\.mov$/i.test(file.name) ? 'video/quicktime' : file.type || 'video/mp4';
  try {
    for (let n = 0; n < parts; n++) {
      if (cancelled()) { await DB.delMedia(id); return null; }
      if (parts > 1) toast(`Adding the video… ${Math.round(n / parts * 100)} %`);
      const piece = await file.slice(n * VIDEO_PART, (n + 1) * VIDEO_PART).arrayBuffer();
      await DB.put('videos', { id: partId(id, n, parts), blob: new Blob([piece], { type }) });
    }
    await DB.put('photos', { id, blob: picture });
  } catch (e) {
    await DB.delMedia(id).catch(() => {});
    throw e;
  }
  if (unknown) alert(`“${file.name}” was added, but this device cannot play it.`);
  return { ...(await readVideoInfo(file)), video: cleanVideo({ seconds, size: file.size, type, parts }) };
}

// The first picture of the video and its length.
async function stillPicture(file) {
  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  const canvas = document.createElement('canvas');
  const happens = (name, ms) => new Promise(done => {
    const end = ok => { clearTimeout(timer); done(ok); };
    const timer = setTimeout(() => end(false), ms);
    video.addEventListener(name, () => end(true), { once: true });
    video.addEventListener('error', () => end(false), { once: true });
  });
  try {
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    const ready = happens('loadeddata', 8000);
    video.src = url;
    video.load();
    video.play().then(() => video.pause(), () => {}); // the iPhone shows pictures only after starting
    if (await ready && video.videoWidth) {
      const there = happens('seeked', 3000);
      video.currentTime = Math.min(0.1, (video.duration || 0) / 2);
      await there;
      const scale = Math.min(1, 1600 / Math.max(video.videoWidth, video.videoHeight));
      canvas.width = Math.round(video.videoWidth * scale);
      canvas.height = Math.round(video.videoHeight * scale);
      canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
    } else { // no picture to be had: a plain one, the video itself is still fine
      canvas.width = 1280; canvas.height = 720;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#566064';
      ctx.fillRect(0, 0, 1280, 720);
    }
    const picture = await new Promise(res => canvas.toBlob(res, 'image/jpeg', 0.82));
    if (!picture) throw new Error(`“${file.name}” could not be read.`);
    return { picture, unknown: !!video.error, seconds: Number.isFinite(video.duration) ? video.duration : 0 };
  } finally {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
  }
}

// Place and time, as the iPhone writes them into the description ("moov") of a video.
async function readVideoInfo(file) {
  const out = {};
  try {
    for (let at = 0; at + 16 <= file.size;) {
      const v = new DataView(await file.slice(at, at + 16).arrayBuffer());
      let size = v.getUint32(0);
      if (size === 1) size = v.getUint32(8) * 2 ** 32 + v.getUint32(12);
      if (size === 0) size = file.size - at;
      if (size < 8) break;
      if (v.getUint32(4) === 0x6d6f6f76 && size < 20e6) { // "moov"
        const text = new TextDecoder('latin1').decode(await file.slice(at, at + size).arrayBuffer());
        const place = text.match(/([+-]\d\d\.\d+)([+-]\d{3}\.\d+)(?:[+-][\d.]+)?\//);
        if (place && validPlace(+place[1], +place[2])) { out.lat = +(+place[1]).toFixed(6); out.lon = +(+place[2]).toFixed(6); }
        const taken = text.match(/(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)([+-]\d\d):?(\d\d)/);
        if (taken) out.taken = `${taken[1]}${taken[2]}:${taken[3]}`;
        break;
      }
      at += size;
    }
  } catch (e) { /* unusual description: the video itself is still fine */ }
  return out;
}

// Pieces can be left over if the app was closed while a video was being added. Nothing is removed
// unless every entry and draft can be read, and no window is adding something.
async function cleanVideos() {
  if (!navigator.locks) return;
  await navigator.locks.request('journal-videos', { ifAvailable: true }, async lock => {
    if (!lock) return;
    const keys = await DB.keys('videos'); // first the pieces, then the drafts, then the entries
    if (!keys.length) return;
    const unsaved = await DB.all('drafts'), saved = await DB.all('entries');
    if (unsaved.failed || saved.failed) return;
    const used = new Set([...saved.list.flatMap(e => e.photos || []), ...unsaved.list.flatMap(d => [...(d.draft.photos || []), ...(d.draft.added || [])])]);
    for (const id of new Set(keys.map(k => k.replace(/:\d+:\d+$/, '')))) if (!used.has(id)) await DB.delMedia(id);
  });
}

// ---------------------------------------------------------------------
// Playing
// ---------------------------------------------------------------------

let playing = null; // { element, url, slide }
async function playVideo(id) {
  stopVideo();
  const e = viewer && (viewer.entry === null ? editor : entries.find(x => x.id === viewer.entry));
  const info = videoOf(e, id), slide = viewer && $('#viewer .pager').children[viewer.ids.indexOf(id)];
  if (!info || !slide) return;
  const button = $('.play', slide), label = button.textContent;
  const mine = playing = { element: null, url: '', slide };
  const stopped = () => playing !== mine || !slide.isConnected;
  button.disabled = true;
  const pieces = [];
  let problem = '';
  try {
    for (let n = 0; n < info.parts && !problem; n++) {
      button.textContent = info.parts > 2 ? `Opening… ${Math.round(n / info.parts * 100)} %` : 'Opening…';
      const rec = await DB.get('videos', partId(id, n, info.parts));
      if (stopped()) break;
      if (rec) pieces.push(rec.blob); else problem = 'This video is missing';
    }
  } catch (err) { problem = 'This video could not be opened'; }
  button.disabled = false;
  button.textContent = problem || label;
  if (stopped() || problem) { if (playing === mine) playing = null; return; }
  const video = document.createElement('video');
  mine.url = URL.createObjectURL(new Blob(pieces, { type: info.type }));
  mine.element = video;
  video.controls = true;
  video.playsInline = true;
  video.addEventListener('error', () => {
    if (playing !== mine) return;
    stopVideo();
    button.textContent = 'This device cannot play this video';
  });
  video.src = mine.url;
  slide.classList.add('on');
  slide.append(video);
  video.play().catch(() => {}); // not allowed any more after a long wait: the controls are there
}
function stopVideo() {
  if (!playing) return;
  const { element, url, slide } = playing;
  playing = null;
  slide.classList.remove('on');
  if (!element) return;
  element.pause();
  element.removeAttribute('src');
  element.load();
  element.remove();
  URL.revokeObjectURL(url);
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' && playing && playing.element) playing.element.pause();
});
