# Journal

A private diary web app (like Day One). Entries and photos are stored only on your device (IndexedDB).
With a password set, entries, photos and drafts are encrypted on the device (AES-256-GCM, key from PBKDF2-SHA256).
Backups are files you save yourself, locked with the same password: a small text file each time, and photo files with only the new photos. A forgotten password cannot be reset.

After changing a file, raise `?v=` in index.html and `CACHE` + `FILES` in sw.js.

The map works without a map service: `map-data.json` holds borders from Natural Earth (public domain) and towns from GeoNames (CC BY 4.0), made with `tools/make-map-data.py`. "Show streets" opens a single place on openstreetmap.org, only when it is tapped.

Files: `app.js` holds storage, encryption, drafts, backup and import; `pages.js` the screens; `map.js` the map; `place.js` choosing a place; `videos.js` videos (stored in pieces, up to 200 MB each). The design has one idea: a movable line with pictures above and words below. Colour comes only from the photos.
