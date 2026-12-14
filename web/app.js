/*
 * Steganographer front end.
 *
 * Plain ES module: no build step, no dependencies. Images and messages stay in this tab.
 * Anything that came from a file or a decoded message is written with textContent or
 * .value, never innerHTML.
 */
import {
  MODES,
  StegoError,
  capacity,
  decode,
  encode,
  generateKey,
  measure,
  parseKey,
  peek,
} from './stego-core.js';

const MAX_PIXELS = 50_000_000;
const SHORT_PASSWORD = 10;
const COUNTER_DEBOUNCE_MS = 150;
const FEEDBACK_MS = 1500;

const MODE_NAMES = {
  [MODES.PUBLIC]: 'Public',
  [MODES.PASSWORD]: 'Password',
  [MODES.KEY]: 'Secret key',
};

const NO_MESSAGE_TEXT =
  'No hidden message found. If it was sent as a photo through a chat app, it was likely destroyed by compression. Ask for the original file.';
const UNSUPPORTED_TEXT = 'Made with a newer version of this app.';

const ERROR_TEXT = {
  BAD_SECRET: 'Wrong password or key.',
  BAD_KEY_FORMAT: "That key doesn't look right (it should be 32 characters).",
  CORRUPT: 'The hidden data is damaged.',
  EMPTY: 'Write a message first.',
  NO_MESSAGE: NO_MESSAGE_TEXT,
  NEEDS_PASSWORD: 'Enter the password.',
  NEEDS_KEY: 'Enter the key.',
  UNSUPPORTED_VERSION: UNSUPPORTED_TEXT,
};

// ---------------------------------------------------------------- shared helpers

const $ = (id) => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`index.html is missing #${id}`);
  return el;
};

const fmt = (n) => Number(n).toLocaleString();

function friendlyError(err) {
  if (err instanceof StegoError) {
    if (err.code === 'TOO_LARGE') {
      const { needed, available } = err.details ?? {};
      if (Number.isFinite(needed) && Number.isFinite(available)) {
        return `Message too big for this image: needs ${needed} bytes, room for ${available}. Use a bigger image or a shorter message.`;
      }
      return 'Message too big for this image. Use a bigger image or a shorter message.';
    }
    if (Object.hasOwn(ERROR_TEXT, err.code)) return ERROR_TEXT[err.code];
  }
  return err?.message || 'Something went wrong. Try again.';
}

function showNotice(el, text) {
  el.textContent = text;
  el.hidden = !text;
}

const hasFiles = (event) => Array.from(event.dataTransfer?.types ?? []).includes('Files');

const isJpeg = (file) => /^image\/jpe?g$/i.test(file.type) || /\.jpe?g$/i.test(file.name);

function outputName(sourceName) {
  const base = sourceName.replace(/\.[^.]*$/, '').trim() || 'image';
  return `${base}-hidden.png`;
}

function checkIsImage(file, errorEl) {
  if (file.type && !file.type.startsWith('image/')) {
    showNotice(errorEl, "That file isn't an image.");
    return false;
  }
  return true;
}

/** Decode a picked file to RGBA bytes. Colour conversion and premultiplication are off so values stay exact. */
async function loadPixels(file) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(file, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
  } catch {
    throw new Error("Couldn't read that image. Try a PNG, JPEG or WebP file.");
  }
  try {
    const { width, height } = bitmap;
    if (width * height > MAX_PIXELS) throw new Error('Image too large (max 50 megapixels)');
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0);
    const { data } = ctx.getImageData(0, 0, width, height);
    return { pixels: data, width, height };
  } finally {
    bitmap.close();
  }
}

/** Put RGBA bytes back on a canvas and export a PNG. */
function rgbaToPngBlob(rgba, width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.getContext('2d').putImageData(new ImageData(rgba, width, height), 0, 0);
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("Couldn't build the PNG file. Try a smaller image."))),
      'image/png',
    );
  });
}

// ---------------------------------------------------------------- copy + announcements

const announcer = $('announcer');
const flashTimers = new WeakMap();

function announce(text) {
  announcer.textContent = text;
}

function flashButton(button, text) {
  if (!button.dataset.label) button.dataset.label = button.textContent;
  clearTimeout(flashTimers.get(button));
  button.textContent = text;
  flashTimers.set(
    button,
    setTimeout(() => {
      button.textContent = button.dataset.label;
    }, FEEDBACK_MS),
  );
}

/** Fallback for browsers that block the Clipboard API (plain http on a LAN address, old browsers). */
function legacyCopy(text) {
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.append(area);
  area.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  area.remove();
  return ok;
}

async function copyToClipboard(text, button) {
  if (!text) return;
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch {
    ok = legacyCopy(text);
  }
  flashButton(button, ok ? 'Copied' : 'Copy failed');
  announce(ok ? 'Copied to clipboard.' : 'Copy failed. Select the text and copy it by hand.');
}

// ---------------------------------------------------------------- tabs

const tabs = [...document.querySelectorAll('[role="tab"]')];

function selectTab(tab, moveFocus = false) {
  for (const t of tabs) {
    const selected = t === tab;
    t.setAttribute('aria-selected', String(selected));
    t.tabIndex = selected ? 0 : -1;
    $(t.getAttribute('aria-controls')).hidden = !selected;
  }
  if (moveFocus) tab.focus();
}

tabs.forEach((tab, index) => {
  tab.addEventListener('click', () => selectTab(tab));
  tab.addEventListener('keydown', (event) => {
    const targets = {
      ArrowRight: tabs[(index + 1) % tabs.length],
      ArrowLeft: tabs[(index - 1 + tabs.length) % tabs.length],
      Home: tabs[0],
      End: tabs[tabs.length - 1],
    };
    const target = targets[event.key];
    if (!target) return;
    event.preventDefault();
    selectTab(target, true);
  });
});

// ---------------------------------------------------------------- image pickers

/** Click, Enter/Space, file input and drag-and-drop all feed onFile(file). */
function setupPicker(zone, input, onFile) {
  zone.addEventListener('click', () => input.click());
  zone.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      input.click();
    }
  });
  input.addEventListener('change', () => {
    const file = input.files?.[0];
    input.value = ''; // so picking the same file again still fires "change"
    if (file) onFile(file);
  });
  zone.addEventListener('dragenter', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    zone.classList.add('is-dragover');
  });
  zone.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  });
  zone.addEventListener('dragleave', (event) => {
    if (!zone.contains(event.relatedTarget)) zone.classList.remove('is-dragover');
  });
  zone.addEventListener('drop', (event) => {
    zone.classList.remove('is-dragover');
    if (!hasFiles(event)) return;
    event.preventDefault();
    const file = event.dataTransfer.files[0];
    if (file) onFile(file);
  });
}

// A file dropped outside a drop zone would otherwise open in this tab and replace the app.
window.addEventListener('dragover', (event) => {
  if (hasFiles(event)) event.preventDefault();
});
window.addEventListener('drop', (event) => {
  if (hasFiles(event)) event.preventDefault();
});

// ================================================================ Hide a message

const hideZone = $('hideZone');
const hideZoneTitle = $('hideZoneTitle');
const hideInput = $('hideInput');
const hideImageError = $('hideImageError');
const hideInfo = $('hideInfo');
const hideThumb = $('hideThumb');
const hideFileName = $('hideFileName');
const hideDims = $('hideDims');
const hideCap = $('hideCap');
const modeInputs = [...document.querySelectorAll('input[name="hideMode"]')];
const passwordPanel = $('passwordPanel');
const keyPanel = $('keyPanel');
const hidePw = $('hidePw');
const hidePw2 = $('hidePw2');
const togglePw = $('togglePw');
const hidePwShort = $('hidePwShort');
const hidePwMatch = $('hidePwMatch');
const genKeyBtn = $('genKey');
const copyKeyBtn = $('copyKey');
const hideKeyValue = $('hideKeyValue');
const hideMessage = $('hideMessage');
const hideCounter = $('hideCounter');
const hideMeter = $('hideMeter');
const hideMeterFill = $('hideMeterFill');
const hideBtn = $('hideBtn');
const hideHint = $('hideHint');
const hideError = $('hideError');
const hideResult = $('hideResult');
const resultImg = $('resultImg');
const downloadBtn = $('downloadBtn');
const downloadName = $('downloadName');
const resultReminder = $('resultReminder');
const jpegNote = $('jpegNote');

const hideState = {
  image: null, // { pixels, width, height, name, jpeg, caps: Map(mode -> capacity), thumbUrl }
  mode: MODES.PUBLIC,
  key: '',
  needed: 0, // bytes the current message needs, from the newest measure(); null if unknown
  gen: 0, // bumps on every change, so an encode started before a change is dropped
  seq: 0, // bumps on every measure(), so only the newest one is applied
  timer: 0,
  loads: 0, // bumps on every picked file, so only the newest load is applied
  busy: false,
  resultUrl: '',
};

function paintHideZone(loading) {
  hideZone.setAttribute('aria-busy', String(loading));
  if (loading) {
    hideZoneTitle.textContent = 'Loading image…';
  } else {
    hideZoneTitle.textContent = hideState.image ? 'Drop a different image here' : 'Drop an image here';
  }
}

/** Capacity depends on the mode and the image's opaque pixels. Cache it per image and mode. */
function capacityFor(mode) {
  const img = hideState.image;
  if (!img) return 0;
  if (!img.caps.has(mode)) img.caps.set(mode, capacity(img.pixels, mode));
  return img.caps.get(mode);
}

function renderCapacity() {
  hideCap.textContent = hideState.image
    ? `Capacity: ${fmt(capacityFor(hideState.mode))} bytes in ${MODE_NAMES[hideState.mode]} mode`
    : '';
}

function renderCounter() {
  if (!hideState.image) {
    hideCounter.textContent = '— / — bytes';
    hideCounter.classList.remove('is-over');
    hideMeter.classList.remove('is-over');
    hideMeterFill.style.width = '0%';
    return;
  }
  const cap = capacityFor(hideState.mode);
  const { needed } = hideState;
  const over = needed !== null && needed > cap;
  hideCounter.textContent = `${needed === null ? '—' : fmt(needed)} / ${fmt(cap)} bytes`;
  hideCounter.classList.toggle('is-over', over);
  hideMeter.classList.toggle('is-over', over);
  const pct = needed === null || cap === 0 ? 0 : Math.min(100, (needed / cap) * 100);
  hideMeterFill.style.width = `${pct}%`;
}

/** The first reason the Hide button cannot run, or '' when it can. */
function blockingReason() {
  const { image, mode } = hideState;
  if (!image) return 'Choose an image first.';
  const cap = capacityFor(mode);
  if (cap === 0) return 'This image has no room for a message. Try a larger image with no transparent areas.';
  if (hideMessage.value.trim() === '') return 'Write a message first.';
  if (mode === MODES.PASSWORD) {
    if (hidePw.value === '') return 'Enter a password.';
    if (hidePw2.value === '') return 'Re-enter the password to confirm it.';
    if (hidePw2.value !== hidePw.value) return "The passwords don't match.";
  }
  if (mode === MODES.KEY && hideState.key === '') return 'Generate a key first.';
  if (hideState.needed !== null && hideState.needed > cap) {
    return 'Too long for this image. Shorten the message or use a bigger image.';
  }
  return '';
}

function refreshHideState() {
  const { busy, mode, key } = hideState;
  const reason = busy ? '' : blockingReason();
  // aria-disabled (not disabled) keeps the button focusable so a click can still explain why it is blocked.
  hideBtn.setAttribute('aria-disabled', String(busy || reason !== ''));
  hideHint.textContent = reason;
  const inPassword = mode === MODES.PASSWORD;
  hidePwShort.hidden = !(inPassword && hidePw.value.length > 0 && hidePw.value.length < SHORT_PASSWORD);
  hidePwMatch.hidden = !(inPassword && hidePw2.value !== '' && hidePw2.value !== hidePw.value);
  copyKeyBtn.setAttribute('aria-disabled', String(key === ''));
}

function scheduleCounter(delay = COUNTER_DEBOUNCE_MS) {
  clearTimeout(hideState.timer);
  hideState.timer = setTimeout(updateCounter, delay);
}

async function updateCounter() {
  const seq = ++hideState.seq;
  const text = hideMessage.value;
  let needed = 0;
  if (hideState.image && text.trim() !== '') {
    try {
      needed = await measure(text, hideState.mode);
    } catch (err) {
      console.warn('Could not measure the message', err);
      needed = null;
    }
  }
  if (seq !== hideState.seq) return; // a newer edit has started and will paint instead
  hideState.needed = needed;
  renderCounter();
  refreshHideState();
}

function revokeResultUrl() {
  if (hideState.resultUrl) {
    URL.revokeObjectURL(hideState.resultUrl);
    hideState.resultUrl = '';
  }
}

/** Any change makes the current PNG stale, so hide it rather than let it download with old settings. */
function invalidateResult() {
  hideState.gen += 1;
  hideResult.hidden = true;
  revokeResultUrl();
  downloadBtn.removeAttribute('href');
  resultImg.removeAttribute('src');
}

function showResult(blob, image, mode) {
  revokeResultUrl();
  hideState.resultUrl = URL.createObjectURL(blob);
  resultImg.src = hideState.resultUrl;
  const name = outputName(image.name);
  downloadBtn.href = hideState.resultUrl;
  downloadBtn.download = name;
  downloadName.textContent = name;
  resultReminder.hidden = mode === MODES.PUBLIC;
  hideResult.hidden = false;
  hideResult.scrollIntoView({ block: 'nearest' });
}

function setHideImage(loaded, file) {
  invalidateResult();
  if (hideState.image) URL.revokeObjectURL(hideState.image.thumbUrl);
  const thumbUrl = URL.createObjectURL(file);
  hideState.image = {
    ...loaded,
    name: file.name || 'image',
    jpeg: isJpeg(file),
    caps: new Map(),
    thumbUrl,
  };
  hideThumb.src = thumbUrl;
  hideFileName.textContent = hideState.image.name;
  hideDims.textContent = `${loaded.width} × ${loaded.height} px`;
  hideInfo.hidden = false;
  jpegNote.hidden = !hideState.image.jpeg;
  renderCapacity();
  scheduleCounter(0);
  refreshHideState();
}

async function onHideFile(file) {
  if (!checkIsImage(file, hideImageError)) return;
  const token = ++hideState.loads;
  showNotice(hideImageError, '');
  paintHideZone(true);
  try {
    const loaded = await loadPixels(file);
    if (token === hideState.loads) setHideImage(loaded, file);
  } catch (err) {
    if (token === hideState.loads) showNotice(hideImageError, err.message);
  } finally {
    if (token === hideState.loads) paintHideZone(false);
  }
}

function setHideMode(mode) {
  hideState.mode = mode;
  for (const input of modeInputs) {
    input.closest('.mode-card').classList.toggle('is-selected', input.checked);
  }
  passwordPanel.hidden = mode !== MODES.PASSWORD;
  keyPanel.hidden = mode !== MODES.KEY;
  invalidateResult();
  renderCapacity();
  scheduleCounter(0);
  refreshHideState();
}

async function runHide() {
  if (hideState.busy) return;
  const reason = blockingReason();
  if (reason) {
    hideHint.textContent = reason;
    return;
  }
  const image = hideState.image;
  const mode = hideState.mode;
  const gen = hideState.gen;
  const options = { mode };
  if (mode === MODES.PASSWORD) options.password = hidePw.value;
  if (mode === MODES.KEY) options.key = hideState.key;

  hideState.busy = true;
  hideBtn.setAttribute('aria-busy', 'true');
  hideBtn.textContent = 'Hiding…';
  showNotice(hideError, '');
  refreshHideState();
  try {
    const bytes = await encode(image.pixels, hideMessage.value, options);
    const blob = await rgbaToPngBlob(bytes, image.width, image.height);
    if (gen !== hideState.gen) {
      showNotice(hideError, 'Your settings changed while hiding. Click Hide message again.');
      return;
    }
    showResult(blob, image, mode);
  } catch (err) {
    showNotice(hideError, friendlyError(err));
  } finally {
    hideState.busy = false;
    hideBtn.removeAttribute('aria-busy');
    hideBtn.textContent = 'Hide message';
    refreshHideState();
  }
}

// ---- Hide: wiring

setupPicker(hideZone, hideInput, onHideFile);

for (const input of modeInputs) {
  input.addEventListener('change', () => {
    if (input.checked) setHideMode(Number(input.value));
  });
}

for (const input of [hidePw, hidePw2]) {
  input.addEventListener('input', () => {
    invalidateResult();
    refreshHideState();
  });
}

togglePw.addEventListener('click', () => {
  const showing = hidePw.type === 'password';
  hidePw.type = showing ? 'text' : 'password';
  hidePw2.type = hidePw.type;
  togglePw.setAttribute('aria-pressed', String(showing));
});

genKeyBtn.addEventListener('click', () => {
  hideState.key = generateKey();
  hideKeyValue.textContent = hideState.key;
  hideKeyValue.classList.remove('is-placeholder');
  genKeyBtn.textContent = 'Regenerate key';
  invalidateResult();
  refreshHideState();
});

copyKeyBtn.addEventListener('click', () => copyToClipboard(hideState.key, copyKeyBtn));

hideMessage.addEventListener('input', () => {
  invalidateResult();
  refreshHideState();
  scheduleCounter();
});

hideBtn.addEventListener('click', runHide);

// ================================================================ Reveal a message

const revealZone = $('revealZone');
const revealZoneTitle = $('revealZoneTitle');
const revealInput = $('revealInput');
const revealImageError = $('revealImageError');
const revealInfo = $('revealInfo');
const revealThumb = $('revealThumb');
const revealFileName = $('revealFileName');
const revealDims = $('revealDims');
const revealNotice = $('revealNotice');
const revealError = $('revealError');
const revealBusy = $('revealBusy');
const revealForm = $('revealForm');
const revealPwField = $('revealPwField');
const revealPw = $('revealPw');
const toggleRevealPw = $('toggleRevealPw');
const revealKeyField = $('revealKeyField');
const revealKey = $('revealKey');
const revealBtn = $('revealBtn');
const revealResult = $('revealResult');
const revealBadge = $('revealBadge');
const revealOutput = $('revealOutput');
const copyRevealBtn = $('copyReveal');

const revealState = {
  image: null, // { pixels, width, height }
  mode: null, // mode from peek() for the current image
  thumbUrl: '',
  loads: 0, // bumps on every picked file, so stale decodes are dropped
  busy: false,
};

function paintRevealZone(loading) {
  revealZone.setAttribute('aria-busy', String(loading));
  if (loading) {
    revealZoneTitle.textContent = 'Loading image…';
  } else {
    revealZoneTitle.textContent = revealState.image ? 'Drop a different image here' : 'Drop an image here';
  }
}

function setRevealBusy(busy) {
  revealState.busy = busy;
  revealBusy.hidden = !busy;
  revealBtn.setAttribute('aria-busy', String(busy));
  revealBtn.textContent = busy ? 'Revealing…' : 'Reveal message';
}

function resetReveal() {
  setRevealBusy(false);
  revealState.mode = null;
  showNotice(revealNotice, '');
  showNotice(revealError, '');
  revealForm.hidden = true;
  revealResult.hidden = true;
  revealOutput.value = '';
  revealPw.value = '';
  revealPw.type = 'password';
  toggleRevealPw.setAttribute('aria-pressed', 'false');
  revealKey.value = '';
}

function setRevealImage(loaded, file) {
  if (revealState.thumbUrl) URL.revokeObjectURL(revealState.thumbUrl);
  revealState.thumbUrl = URL.createObjectURL(file);
  revealState.image = loaded;
  revealThumb.src = revealState.thumbUrl;
  revealFileName.textContent = file.name || 'image';
  revealDims.textContent = `${loaded.width} × ${loaded.height} px`;
  revealInfo.hidden = false;
}

/** Decode with the given secret (or none, for Public). Only the newest image's result is shown. */
async function revealWith(options) {
  const token = revealState.loads;
  const { pixels } = revealState.image;
  setRevealBusy(true);
  showNotice(revealError, '');
  try {
    const { mode, message } = await decode(pixels, options);
    if (token !== revealState.loads) return;
    revealBadge.textContent = `${MODE_NAMES[mode]} mode`;
    revealOutput.value = message;
    revealResult.hidden = false;
  } catch (err) {
    if (token === revealState.loads) showNotice(revealError, friendlyError(err));
  } finally {
    if (token === revealState.loads) setRevealBusy(false);
  }
}

/** Runs peek() on a freshly loaded image and decides what to ask the user for. */
async function examineReveal() {
  let info;
  try {
    info = peek(revealState.image.pixels);
  } catch (err) {
    showNotice(revealError, friendlyError(err));
    return;
  }
  if (!info.found) {
    showNotice(revealNotice, NO_MESSAGE_TEXT);
    return;
  }
  if (info.version !== 1 || !Object.hasOwn(MODE_NAMES, info.mode)) {
    showNotice(revealError, UNSUPPORTED_TEXT);
    return;
  }
  revealState.mode = info.mode;
  if (info.mode === MODES.PUBLIC) {
    await revealWith({});
    return;
  }
  revealPwField.hidden = info.mode !== MODES.PASSWORD;
  revealKeyField.hidden = info.mode !== MODES.KEY;
  revealForm.hidden = false;
  (info.mode === MODES.PASSWORD ? revealPw : revealKey).focus();
}

async function onRevealFile(file) {
  if (!checkIsImage(file, revealImageError)) return;
  const token = ++revealState.loads;
  showNotice(revealImageError, '');
  resetReveal();
  paintRevealZone(true);
  try {
    const loaded = await loadPixels(file);
    if (token !== revealState.loads) return;
    setRevealImage(loaded, file);
    await examineReveal();
  } catch (err) {
    if (token === revealState.loads) showNotice(revealImageError, err.message);
  } finally {
    if (token === revealState.loads) paintRevealZone(false);
  }
}

// ---- Reveal: wiring

setupPicker(revealZone, revealInput, onRevealFile);

revealForm.addEventListener('submit', (event) => {
  event.preventDefault(); // Enter in either field submits here
  if (revealState.busy || !revealState.image) return;
  if (revealState.mode === MODES.PASSWORD) {
    if (revealPw.value === '') {
      showNotice(revealError, ERROR_TEXT.NEEDS_PASSWORD);
      return;
    }
    void revealWith({ password: revealPw.value });
  } else if (revealState.mode === MODES.KEY) {
    if (revealKey.value.trim() === '') {
      showNotice(revealError, ERROR_TEXT.NEEDS_KEY);
      return;
    }
    try {
      parseKey(revealKey.value); // catch a malformed key before running the slow path
    } catch (err) {
      showNotice(revealError, friendlyError(err));
      return;
    }
    void revealWith({ key: revealKey.value });
  }
});

toggleRevealPw.addEventListener('click', () => {
  const showing = revealPw.type === 'password';
  revealPw.type = showing ? 'text' : 'password';
  toggleRevealPw.setAttribute('aria-pressed', String(showing));
});

copyRevealBtn.addEventListener('click', () => copyToClipboard(revealOutput.value, copyRevealBtn));

// ================================================================ start

function init() {
  selectTab(tabs[0]);
  const checked = modeInputs.find((input) => input.checked) ?? modeInputs[0];
  checked.checked = true;
  setHideMode(Number(checked.value));
  paintHideZone(false);
  paintRevealZone(false);
  renderCounter();
  refreshHideState();
}

init();
