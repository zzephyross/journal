# Journal

A private diary web app (like Day One). Entries and photos are stored only on your device (IndexedDB).
With a password set, entries, photos and drafts are encrypted on the device (AES-256-GCM, key from PBKDF2-SHA256).
Backups are files you save yourself, locked with the same password: a small text file each time, and photo files with only the new photos. A forgotten password cannot be reset.

After changing a file, raise `?v=` in index.html and `CACHE` + `FILES` in sw.js.
