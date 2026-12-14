# Steganographer
A project centered around encoding and decoding messages embedded into media formats

## Webapp

**Live:** https://ari-gay-tor.github.io/Steganographer/

Hide a text message inside an image, then reveal it later. Everything runs in your browser. Your images and messages are never uploaded.

The app is plain HTML, CSS and JavaScript: no build step, no CDN, no external fonts or libraries, so it works offline once it has loaded. The page also sets a Content-Security-Policy that blocks any network request.

### Modes

| Mode | Who can read it | How it is protected |
|---|---|---|
| Public | Anyone who opens the image in this app | Not secret: anyone with the app can read it. It also detects corruption. Encrypted with a key built into the app. |
| Password | Whoever knows the password | AES-256-GCM. Key derived with PBKDF2-SHA256 (600,000 iterations) from the password and a random salt. |
| Secret key | Whoever has the generated key | AES-256-GCM. Key derived with HKDF-SHA256 from 20 random bytes. Share the key separately from the image. |

### Run it

The app uses ES modules, which browsers only load over HTTP. Opening `web/index.html` straight from disk (`file://`) will not work.

Option A, Python's built-in server (no install needed):

    python -m http.server 8765 --directory web

Then open http://localhost:8765

Option B, the optional Flask server:

    pip install -r requirements.txt
    python app.py

Then open http://localhost:5000

### Deploy as a static site

Only the `web/` folder is needed. Nothing runs on a server.

- **GitHub Pages (set up):** `.github/workflows/pages.yml` runs the core tests and then publishes `web/` on every push to `main`.
- **Netlify:** set the publish directory to `web` with no build command, or drag the `web/` folder onto Netlify Drop.

The Copy buttons use the Clipboard API, which browsers allow only on `https://` or `localhost`. Elsewhere the app falls back to a manual copy: select the text and copy it by hand.

### Delivery warning

The output is a PNG. Any app that recompresses images destroys the hidden message. WhatsApp, Instagram, Facebook and X recompress photos, and most "send as photo" options do the same.

Send the PNG as a **file or document**: an email attachment, Discord, Telegram "send as file", Google Drive, or WhatsApp "Document".

If someone reports "No hidden message found", ask for the original file, not a screenshot or a photo.

### Limits

- Images up to 50 megapixels.
- Only fully opaque pixels carry data. Transparent areas are skipped, so the usable room can be smaller than the image size suggests.
- Password mode stores a salt and an iteration count, so it has slightly less room than Public mode.

### Tests

The core library is `web/stego-core.js`. Its tests run with:

    npm test

This needs Node 20 or newer.

### Files

- `web/`: the app (`index.html`, `styles.css`, `app.js`, `stego-core.js`)
- `app.py`: optional Flask server for `web/`
- `SPEC.md`: the file format and the core API
- `Steganographer.py`, `Code-Snippets/`: the original Python command-line version (see below)

## Python command-line version (original)

`Steganographer.py` hides a message in a PNG's alpha channel or in the last digits of its RGB values. Its format is separate from the webapp's: images made by one can't be read by the other.

### Prerequisites
- PILLOW
