# Talawolk

A private journal with one page per day. You can type in Markdown, write by hand with a
pen, and add photos. The whole journal is a single encrypted file (`.talawolk`) that you keep
wherever you like: OneDrive, iCloud Drive, Dropbox or a USB stick.

The same app runs as:

- **Windows desktop app**: `Talawolk.exe`. It's portable, so there's nothing to install. It opens and saves the file directly.
- **Installable web app** for iPad (Safari) and Samsung/Android (Chrome), with Apple Pencil and S Pen pressure.

---

## Windows

1. Put `Talawolk.exe` anywhere you like, for example `Documents\Apps`.
2. Double-click it. The app isn't code-signed, so Windows SmartScreen may show a warning. Click
   **More info → Run anyway**.
3. Choose **Create a new journal**, pick a password, then choose where to save the file. Put it
   inside your OneDrive (or iCloud Drive for Windows) folder if you also want it on your tablet.

Every change saves straight to the file. On the first save of each session, the app copies the
previous version to `YourJournal.talawolk.bak`, in case something goes wrong.

Keyboard shortcuts:

| Shortcut | Action |
|---|---|
| Ctrl+S | Save now |
| Ctrl+L | Lock |
| Alt+← / Alt+→ | Previous / next day |
| Ctrl+Z / Ctrl+Y | Undo / redo handwriting |
| Ctrl+B / Ctrl+I | Bold / italic while typing |
| Esc | Finish editing text |

A Surface pen's eraser end erases, and so does the S Pen side button.

## iPad and Samsung tablets

Browsers only install web apps from a secure (https) address, so the `web` folder has to be
hosted once. It's just static files. Your journal is never uploaded: it stays in the
`.talawolk` file and on the device.

**Free hosting with GitHub Pages (about 5 minutes, done once from a PC):**

1. Create a free GitHub account, then a new repository, for example `journal-app`. It can be
   private if you have GitHub Pro; otherwise it's public. That's fine, because it holds only
   the app's code and never your entries.
2. Upload everything inside the `web` folder to the repository (**Add file → Upload files**).
3. Go to **Settings → Pages**, set *Source* to `main` branch, `/ (root)`, and save.
4. After a minute, your app is at `https://<your-name>.github.io/journal-app/`.

Cloudflare Pages, Netlify Drop or any other static host works the same way.

**Install it:**

- **iPad (Safari):** open the address, tap **Share → Add to Home Screen**.
- **Samsung (Chrome or Samsung Internet):** open the address, then **⋮ → Add to Home screen / Install app**.

After that it opens full-screen and works offline.

**Using it on a tablet:**

- **Open a journal file…**: pick your `.talawolk` file from Files / iCloud Drive / OneDrive / Google Drive.
- As you write, changes save to an encrypted copy on the tablet straight away. The status turns to
  *Saved on this device* and a **Save file** button appears.
- **Save file** opens the share sheet. Choose **Save to Files** (iPad) or your cloud app, and
  replace the old file. That puts your changes back where your PC can see them.
- Next time, **Unlock** reopens the tablet's copy, even offline.

The pen draws and fingers scroll. If you'd rather draw with a finger, turn on the ✋ button
in the pen toolbar.

## OneDrive sync (recommended)

Talawolk can keep the journal in your OneDrive and sync it between all your devices
automatically. It uses only its own folder: *OneDrive › Apps › Talawolk*. Setting it up needs a
free *App ID* from Microsoft, a one-time job of about 15 minutes. **See ONEDRIVE-SETUP.md.**

Once it's set up:

- **New journal:** leave **Keep it in OneDrive** switched on.
- **Existing journal:** go to **Settings › OneDrive sync › Sync with OneDrive**.
- **Another device:** use **Open from OneDrive…** on the start screen.

Each device keeps an encrypted working copy, so you can write offline. When you're back
online, edits from different devices are merged: for each block, the newest version wins.

## Using more than one device without OneDrive

The simplest way is to edit on one device at a time and move the file through your cloud folder:

- PC → tablet: the PC saves to OneDrive or iCloud. On the tablet, use **Open a journal file…**.
- Tablet → PC: on the tablet, tap **Save file** and replace the file in OneDrive or iCloud.

If you edited on both before syncing, use **Settings → Merge another copy…** and pick the other
file. Every text, handwriting and photo block has its own ID and edit time. For each block, the
most recent version wins, and deletions merge too.

## Security

- The whole SQLite database is compressed with gzip, then encrypted with **AES-256-GCM**. The key comes from your password
  through **PBKDF2-SHA256 with 600,000 iterations** and a random salt. A fresh IV is used on every
  save, and the header is authenticated, so tampering is detected.
- **There is no password recovery.** If you forget it, the journal can't be opened by you,
  by me or by anyone else. Keep the password in a password manager.
- The app locks itself after 15 minutes of inactivity (change this in Settings), and on demand with 🔒.
  While it's locked, nothing readable stays in memory.
- The app makes no network requests (a strict Content-Security-Policy blocks them), so even
  web links to images in Markdown won't load.
- **Settings → Export unencrypted** writes a plain `.sqlite` copy, for example to open in
  *DB Browser for SQLite*. Treat that file carefully.

### File format

```
bytes 0–7    "TALAWOLK"
bytes 8–11   PBKDF2 iterations (uint32, big-endian)
bytes 12–27  salt
bytes 28–39  AES-GCM IV
bytes 40–…   AES-256-GCM(gzip(SQLite database)), with bytes 0–39 as additional authenticated data
```

Inside the database:

- `blocks(id, day, pos, kind, content, created_at, updated_at, deleted)` holds the entries.
  `kind` is `md` (Markdown text), `ink` (a standalone SVG) or `img` (JSON `{imageId, caption}`).
- `images(id, mime, data, width, height, created_at)` holds the photos as blobs. Markdown refers
  to them as `![](img:<id>)`.
- Handwriting SVGs open in any browser or vector editor. Each `<path>` also carries its raw
  pen points (`data-p`), so strokes stay editable.
- Compression uses the browser's built-in gzip (`CompressionStream`), so no extra library is
  needed. Text and handwriting shrink to roughly a third of their size or less. Photos are
  already compressed, so they don't shrink further. Older files without compression still open:
  after decryption, gzip data starts with `1F 8B`, while an uncompressed database starts with
  `SQLite format 3`.
- Photos:
  - **Large photos** (longest side over 2400 px, or file over 1.5 MB) are scaled down and saved as
    JPEG at 86% quality.
  - **Smaller photos** are kept at full quality, but their hidden details are removed: EXIF (GPS
    location, camera, date), XMP, IPTC, comments and phone "trailer" data. Only those sections are
    cut out; the picture data isn't re-compressed.
  - **Photos with an EXIF rotation** are redrawn upright instead, because dropping the rotation
    would leave them sideways.
  - **Settings › Tidy up photos** applies the same cleaning to photos added before this was
    introduced.

`tools/decrypt.py` decrypts a journal into a plain SQLite file without the app
(`pip install cryptography`).

## Building from source

```
desktop/   Electron shell for Windows (main.js, preload.js)
web/       The app itself: plain HTML/CSS/JS, no build step
  js/app.js      user interface
  js/store.js    SQLite schema, blocks, images, merge
  js/crypto.js   file encryption
  js/files.js    open/save on Windows, PC browsers and tablets
  js/ink.js      pen input → SVG
  vendor/        sql.js (SQLite in WebAssembly), marked, DOMPurify, perfect-freehand
```

- Try it in a browser: `cd web && python -m http.server 8000`, then open http://localhost:8000.
- Run the desktop app: `cd desktop && npm install && npm start`.
- Build `Talawolk.exe`: `cd desktop && npm run dist`. The exe ends up in `desktop/dist/`.

Edge or Chrome on a PC can also install the hosted web app (**⋯ → Apps → Install**), and it saves
the file in place there too. The exe is mainly for running fully offline without hosting anything.
