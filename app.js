'use strict';

const STORE = 'neurotrack.v1';
const HOUR = 3600e3;
const DAY = 24 * HOUR;

// `sided` symptoms ask which ear.
const GROUPS = [
  ['Ears', [
    ['ear-pressure', 'Ear pressure', true], ['ear-pain', 'Ear pain', true],
    ['ear-fullness', 'Ear fullness', true], ['hearing-loss', 'Hearing loss', true],
    ['tinnitus', 'Tinnitus (ringing)', true],
  ]],
  ['Balance', [
    ['dizziness', 'Dizziness'], ['vertigo', 'Vertigo (spinning)'],
    ['unsteady', 'Unsteady or off balance'], ['nausea', 'Nausea'],
  ]],
  ['Head and senses', [
    ['headache', 'Headache'], ['light', 'Sensitivity to light'], ['sound', 'Sensitivity to sound'],
    ['vision', 'Vision changes'], ['brain-fog', 'Brain fog'], ['fatigue', 'Fatigue'],
  ]],
];
const SIDES = ['Left', 'Right', 'Both'];
const SIDED = new Set(GROUPS.flatMap(([, list]) => list.filter(s => s[2]).map(s => s[0])));

const $ = id => document.getElementById(id);
const esc = value => String(value).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, '0')).join('');

// ---------- Storage (this browser only) ----------

const emptyData = () => ({ entries: [], custom: [], place: null, patient: '' });
let storageBroken = false;
let data = load();

function load() {
  let raw = null;
  try {
    raw = localStorage.getItem(STORE);
    return raw ? { ...emptyData(), ...JSON.parse(raw) } : emptyData();
  } catch {
    // Never overwrite something we could not read.
    storageBroken = true;
    return emptyData();
  }
}

function persist() {
  if (storageBroken) return false;
  try {
    localStorage.setItem(STORE, JSON.stringify(data));
    return true;
  } catch {
    return false;
  }
}

const sorted = () => [...data.entries].sort((a, b) => b.at - a.at);

// ---------- Formatting ----------

const pad = n => String(n).padStart(2, '0');
function toInput(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
const fmtDate = ms => new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
const fmtWhen = ms => new Date(ms).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
const symptomText = s => s.side ? `${s.name}: ${s.side.toLowerCase()}` : s.name;
const inHg = hPa => (hPa * 0.02953).toFixed(2);

function change(value, digits, unit) {
  const size = Math.abs(value).toFixed(digits);
  if (Number(size) === 0) return 'no change in 24 h';
  return `${value > 0 ? 'up' : 'down'} ${size}${unit} in 24 h`;
}
const pressureChange = w => change(w.pressureChange * 0.02953, 2, ' inHg');
const tempChange = w => change(w.tempChange, 0, '°F');
const weatherLine = w => `${inHg(w.pressure)} inHg (${pressureChange(w)}), ${Math.round(w.temp)}°F (${tempChange(w)}), ${w.sky.toLowerCase()}, ${w.humidity}% humidity`;

// ---------- Weather ----------

const SKY = {
  0: 'Clear', 1: 'Mostly clear', 2: 'Partly cloudy', 3: 'Overcast', 45: 'Fog', 48: 'Freezing fog',
  51: 'Light drizzle', 53: 'Drizzle', 55: 'Heavy drizzle', 56: 'Freezing drizzle', 57: 'Freezing drizzle',
  61: 'Light rain', 63: 'Rain', 65: 'Heavy rain', 66: 'Freezing rain', 67: 'Freezing rain',
  71: 'Light snow', 73: 'Snow', 75: 'Heavy snow', 77: 'Snow grains',
  80: 'Light showers', 81: 'Showers', 82: 'Heavy showers', 85: 'Snow showers', 86: 'Heavy snow showers',
  95: 'Thunderstorm', 96: 'Thunderstorm with hail', 99: 'Thunderstorm with hail',
};

async function getJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw new Error(`Weather service returned ${res.status}`);
  return res.json();
}

// Conditions at the nearest hour, compared with 24 hours earlier.
async function fetchWeather(place, at) {
  const hour = Math.round(at / HOUR) * HOUR;
  const day = ms => new Date(ms).toISOString().slice(0, 10);
  const host = Date.now() - at > 80 * DAY ? 'archive-api.open-meteo.com/v1/archive' : 'api.open-meteo.com/v1/forecast';
  const query = new URLSearchParams({
    latitude: place.lat, longitude: place.lon,
    hourly: 'temperature_2m,relative_humidity_2m,pressure_msl,weather_code',
    temperature_unit: 'fahrenheit', timeformat: 'unixtime',
    start_date: day(hour - DAY), end_date: day(hour),
  });
  const { hourly: h } = await getJson(`https://${host}?${query}`);
  const now = h.time.indexOf(hour / 1000);
  const before = h.time.indexOf((hour - DAY) / 1000);
  const needed = [h.pressure_msl[now], h.pressure_msl[before], h.temperature_2m[now], h.temperature_2m[before], h.relative_humidity_2m[now]];
  if (needed.some(v => typeof v !== 'number')) throw new Error('No reading for that time');
  return {
    place: place.name,
    pressure: h.pressure_msl[now], pressureChange: h.pressure_msl[now] - h.pressure_msl[before],
    temp: h.temperature_2m[now], tempChange: h.temperature_2m[now] - h.temperature_2m[before],
    humidity: h.relative_humidity_2m[now], sky: SKY[h.weather_code[now]] || 'Unknown',
  };
}

// Entries saved offline get their weather the next time it can be fetched.
let filling = false;
async function fillMissingWeather() {
  if (filling) return;
  filling = true;
  try {
    for (const { id, at, place } of data.entries.filter(e => !e.weather && e.place)) {
      const weather = await fetchWeather(place, at);
      const entry = data.entries.find(e => e.id === id);
      if (entry && entry.at === at && !entry.weather) {
        entry.weather = weather;
        persist();
        renderLog();
        renderReport();
      }
    }
  } catch { /* try again on next load or reconnect */ }
  filling = false;
}

// ---------- Entry form ----------

let form;
let weatherRequest = 0;
let weatherTimer;

function resetForm(entry) {
  form = entry
    ? { id: entry.id, touched: true, picked: new Map(entry.symptoms.map(s => [s.id, { ...s }])), place: entry.place || data.place, weather: entry.weather }
    : { id: null, touched: false, picked: new Map(), place: data.place, weather: null };
  $('entry-title').textContent = entry ? 'Edit entry' : 'How are you feeling?';
  $('save').textContent = entry ? 'Save changes' : 'Save entry';
  $('cancel-edit').hidden = !entry;
  $('when').value = toInput(entry ? entry.at : Date.now());
  $('when').max = toInput(Date.now());
  $('notes').value = entry ? entry.notes : '';
  $('custom').value = '';
  $('form-error').textContent = '';
  $('place-picker').hidden = true;
  renderSymptoms();
  weatherRequest++;
  if (form.weather) renderWeather(); else loadFormWeather();
}

function renderSymptoms() {
  const known = new Set(GROUPS.flatMap(([, list]) => list.map(s => s[0])));
  const extra = new Map(data.custom.map(c => [c.id, c.name]));
  for (const s of form.picked.values()) if (!known.has(s.id) && !extra.has(s.id)) extra.set(s.id, s.name);
  const groups = extra.size ? [...GROUPS, ['Yours', [...extra]]] : GROUPS;

  $('symptoms').innerHTML = groups.map(([title, list]) => `<fieldset><legend>${title}</legend>${list.map(([id, name, sided]) => {
    const picked = form.picked.get(id);
    return `<div class="symptom${picked ? ' on' : ''}">
      <div class="symptom-head">
        <label class="check"><input type="checkbox" data-id="${esc(id)}" data-name="${esc(name)}"${picked ? ' checked' : ''}>${esc(name)}</label>
        ${title === 'Yours' && !picked ? `<button type="button" class="remove" data-remove="${esc(id)}" aria-label="Remove ${esc(name)} from the list">Remove</button>` : ''}
      </div>
      ${picked && sided ? `<div class="sides" role="group" aria-label="${esc(name)}: which ear?">${SIDES.map(side =>
        `<button type="button" data-side="${side}" data-for="${esc(id)}" aria-pressed="${picked.side === side}">${side}</button>`).join('')}</div>` : ''}
    </div>`;
  }).join('')}</fieldset>`).join('');
}

$('symptoms').addEventListener('change', e => {
  const { id, name } = e.target.dataset;
  if (e.target.checked) form.picked.set(id, { id, name, side: null });
  else form.picked.delete(id);
  $('form-error').textContent = '';
  renderSymptoms();
  $('symptoms').querySelector(`[data-id="${CSS.escape(id)}"]`)?.focus();
});

$('symptoms').addEventListener('click', e => {
  const side = e.target.closest('[data-side]');
  const remove = e.target.closest('[data-remove]');
  if (side) {
    const picked = form.picked.get(side.dataset.for);
    picked.side = picked.side === side.dataset.side ? null : side.dataset.side;
    renderSymptoms();
    $('symptoms').querySelector(`[data-for="${CSS.escape(picked.id)}"][data-side="${side.dataset.side}"]`).focus();
  } else if (remove) {
    data.custom = data.custom.filter(c => c.id !== remove.dataset.remove);
    persist();
    renderSymptoms();
    toast('Removed from the list. Past entries keep it.');
  }
});

function addCustom() {
  const name = $('custom').value.trim();
  if (!name) return $('custom').focus();
  const all = [...GROUPS.flatMap(([, list]) => list.map(([id, n]) => ({ id, name: n }))), ...data.custom];
  let symptom = all.find(s => s.name.toLowerCase() === name.toLowerCase());
  if (!symptom) {
    symptom = { id: `custom-${newId()}`, name };
    data.custom.push(symptom);
    persist();
  }
  if (!form.picked.has(symptom.id)) form.picked.set(symptom.id, { id: symptom.id, name: symptom.name, side: null });
  $('custom').value = '';
  renderSymptoms();
}
$('add-custom').addEventListener('click', addCustom);
$('custom').addEventListener('keydown', e => {
  if (e.key === 'Enter') { e.preventDefault(); addCustom(); }
});

$('when').addEventListener('change', () => {
  form.touched = true;
  form.weather = null;
  clearTimeout(weatherTimer);
  weatherRequest++;
  weatherTimer = setTimeout(loadFormWeather, 400);
});

async function loadFormWeather() {
  const request = ++weatherRequest;
  const at = new Date($('when').value).getTime();
  form.weather = null;
  if (!form.place || !at || at > Date.now() + HOUR) return renderWeather();
  renderWeather('loading');
  try {
    const weather = await fetchWeather(form.place, at);
    if (request !== weatherRequest) return;
    form.weather = weather;
    renderWeather();
  } catch {
    if (request === weatherRequest) renderWeather('failed');
  }
}

function renderWeather(status) {
  const w = form.weather;
  const changeButton = '<button type="button" class="link" data-weather="place">Change location</button>';
  let html;
  if (w) {
    html = `<dl class="readings">
      <div><dt>Barometric pressure</dt><dd>${inHg(w.pressure)} inHg<small>${pressureChange(w)}</small></dd></div>
      <div><dt>Temperature</dt><dd>${Math.round(w.temp)}°F<small>${tempChange(w)}</small></dd></div>
      <div><dt>Conditions</dt><dd>${esc(w.sky)}<small>${w.humidity}% humidity</small></dd></div>
    </dl><p class="hint">${esc(w.place)}. Weather from Open-Meteo.</p>${changeButton}`;
  } else if (status === 'loading') {
    html = `<p>Getting the weather for ${esc(form.place.name)}…</p>`;
  } else if (status === 'failed') {
    html = `<p>Couldn't get the weather. You can still save; it will be added later.</p><button type="button" class="link" data-weather="retry">Try again</button> ${changeButton}`;
  } else if (form.place) {
    html = `<p>Choose a date and time that isn't in the future.</p>${changeButton}`;
  } else {
    html = '<p>Set your location once and each entry gets the weather and barometric pressure automatically.</p><button type="button" data-weather="place">Set location</button>';
  }
  $('weather').innerHTML = html;
}

$('weather').addEventListener('click', e => {
  const action = e.target.dataset.weather;
  if (action === 'retry') loadFormWeather();
  if (action === 'place') {
    $('place-picker').hidden = false;
    $('place-results').textContent = '';
    $('place').focus();
  }
});

function choosePlace(place) {
  data.place = place;
  form.place = place;
  persist();
  $('place-picker').hidden = true;
  $('place').value = '';
  $('place-results').textContent = '';
  loadFormWeather();
}

async function findPlace() {
  const name = $('place').value.trim();
  if (!name) return $('place').focus();
  const out = $('place-results');
  out.textContent = 'Searching…';
  try {
    // The service wants just the city, so "Austin, TX" is searched as "Austin".
    const { results = [] } = await getJson(`https://geocoding-api.open-meteo.com/v1/search?${new URLSearchParams({ name: name.split(',')[0].trim(), count: 8 })}`);
    out.textContent = results.length ? '' : 'No match. Try just the city name or ZIP code.';
    for (const r of results) {
      const button = document.createElement('button');
      button.type = 'button';
      const label = [r.name, r.admin1, r.country_code === 'US' ? '' : r.country].filter(Boolean).join(', ');
      button.textContent = label;
      button.onclick = () => choosePlace({ name: label, lat: r.latitude.toFixed(1), lon: r.longitude.toFixed(1) });
      out.append(button);
    }
  } catch {
    out.textContent = "Couldn't search. Check your connection and try again.";
  }
}
$('find-place').addEventListener('click', findPlace);
$('place').addEventListener('keydown', e => {
  if (e.key === 'Enter') { e.preventDefault(); findPlace(); }
});
$('use-gps').addEventListener('click', () => {
  const out = $('place-results');
  const failed = () => { out.textContent = "Couldn't get your location. Search for your city instead."; };
  if (!navigator.geolocation) return failed();
  out.textContent = 'Finding you…';
  navigator.geolocation.getCurrentPosition(
    ({ coords }) => choosePlace({ name: 'Saved device location', lat: coords.latitude.toFixed(1), lon: coords.longitude.toFixed(1) }),
    failed, { timeout: 15000, maximumAge: HOUR });
});

$('entry-form').addEventListener('submit', e => {
  e.preventDefault();
  const error = message => { $('form-error').textContent = message; };
  const notes = $('notes').value.trim();
  const at = form.touched ? new Date($('when').value).getTime() : Date.now();
  if (!at) return error('Choose a date and time.');
  if (at > Date.now() + 60e3) return error('That time is in the future. Choose an earlier one.');
  if (!form.picked.size && !notes) return error('Check at least one symptom or write a note.');

  const old = data.entries;
  const entry = { id: form.id || newId(), at, symptoms: [...form.picked.values()], notes, place: form.place, weather: form.weather };
  data.entries = [...old.filter(x => x.id !== entry.id), entry];
  if (!persist()) {
    data.entries = old;
    return error("This browser wouldn't save the entry. Private browsing or full storage can cause this. Copy your notes before closing the page.");
  }
  navigator.storage?.persist?.();
  toast(form.id ? 'Changes saved' : 'Entry saved');
  resetForm();
  show('log');
  fillMissingWeather();
});
$('cancel-edit').addEventListener('click', () => { resetForm(); show('log'); });

// ---------- Log ----------

function renderLog() {
  const entries = sorted();
  $('log-list').innerHTML = entries.length ? entries.map(e => `<article class="entry">
    <h3>${fmtWhen(e.at)}</h3>
    ${e.symptoms.length ? `<ul>${e.symptoms.map(s => `<li>${esc(symptomText(s))}</li>`).join('')}</ul>` : ''}
    ${e.notes ? `<p>${esc(e.notes)}</p>` : ''}
    <p class="wx">${e.weather ? esc(weatherLine(e.weather)) : e.place ? 'Weather will be added when it is available.' : 'No weather recorded.'}</p>
    <div class="actions"><button type="button" class="link" data-edit="${esc(e.id)}">Edit</button><button type="button" class="link" data-delete="${esc(e.id)}">Delete</button></div>
  </article>`).join('') : '<p class="empty">Nothing logged yet. Saved entries show up here, newest first.</p>';
}

$('log-list').addEventListener('click', e => {
  const { edit, delete: del } = e.target.dataset;
  const entry = data.entries.find(x => x.id === (edit || del));
  if (!entry) return;
  if (edit) {
    resetForm(entry);
    show('entry');
  } else {
    data.entries = data.entries.filter(x => x !== entry);
    if (form.id === entry.id) resetForm();
    persist();
    renderLog();
    toast('Entry deleted', () => { data.entries.push(entry); persist(); renderLog(); renderReport(); });
  }
});

// ---------- Report and downloads ----------

function inRange() {
  const range = $('range').value;
  if (range === 'all') return sorted();
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - Number(range));
  return sorted().filter(e => e.at >= start.getTime());
}

function renderReport() {
  const entries = inRange();
  const counts = new Map();
  for (const e of entries) for (const s of e.symptoms) {
    const c = counts.get(s.id) || { name: s.name, total: 0, Left: 0, Right: 0, Both: 0 };
    c.total++;
    if (s.side) c[s.side]++;
    counts.set(s.id, c);
  }
  const rows = [...counts].sort((a, b) => b[1].total - a[1].total);
  const name = data.patient.trim();
  $('report').innerHTML = `<h2>Symptom log${name ? `: ${esc(name)}` : ''}</h2>
    ${entries.length ? `<p>${fmtDate(entries.at(-1).at)} to ${fmtDate(entries[0].at)}, ${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}</p>` : '<p>No entries in this period.</p>'}
    ${rows.length ? `<h3>How often</h3><table><thead><tr><th>Symptom</th><th>Entries</th><th>Which ear</th></tr></thead><tbody>${rows.map(([id, c]) =>
      `<tr><td>${esc(c.name)}</td><td>${c.total}</td><td>${SIDED.has(id) ? SIDES.filter(s => c[s]).map(s => `${s} ${c[s]}`).join(', ') || 'Not noted' : ''}</td></tr>`).join('')}</tbody></table>` : ''}
    ${entries.length ? `<h3>Entries</h3><table class="log-table"><thead><tr><th>When</th><th>Symptoms and notes</th><th>Weather</th></tr></thead><tbody>${entries.map(e =>
      `<tr><td>${fmtWhen(e.at)}</td><td>${e.symptoms.map(s => esc(symptomText(s))).join('<br>')}${e.notes ? `<div class="notes">${e.symptoms.length ? 'Notes: ' : ''}${esc(e.notes)}</div>` : ''}</td><td>${e.weather
        ? `${inHg(e.weather.pressure)} inHg, ${pressureChange(e.weather)}<br>${Math.round(e.weather.temp)}°F, ${esc(e.weather.sky.toLowerCase())}` : 'Not recorded'}</td></tr>`).join('')}</tbody></table>
    <p>Self-reported. Pressure is adjusted to sea level. Weather from Open-Meteo.</p>` : ''}`;
  $('csv').disabled = $('print').disabled = !entries.length;
}

function buildCsv(entries) {
  // A leading apostrophe stops spreadsheets from running text as a formula.
  const cell = v => {
    const text = typeof v === 'string' && /^[=+\-@\t\r]/.test(v) ? `'${v}` : String(v ?? '');
    return `"${text.replace(/"/g, '""')}"`;
  };
  const head = ['Date', 'Time', 'Symptoms', 'Notes', 'Pressure (inHg)', '24 h pressure change (inHg)', 'Temperature (F)', '24 h temperature change (F)', 'Humidity (%)', 'Conditions', 'Location'];
  const rows = entries.map(e => {
    const w = e.weather;
    const [date, time] = toInput(e.at).split('T');
    // Semicolons separate symptoms, so one inside a name becomes a comma.
    return [date, time, e.symptoms.map(s => symptomText(s).replace(/;/g, ',')).join('; '), e.notes,
      ...(w ? [Number(inHg(w.pressure)), Number(inHg(w.pressureChange)), w.temp, Number(w.tempChange.toFixed(1)), w.humidity, w.sky, w.place] : Array(7).fill(''))];
  });
  return '\ufeff' + [head, ...rows].map(r => r.map(cell).join(',')).join('\r\n');
}

async function download(name, text, type) {
  // On phones the share sheet can save the file or send it, and it works from the Home Screen app.
  if (matchMedia('(pointer: coarse)').matches) {
    const files = [new File([text], name, { type })];
    if (navigator.canShare?.({ files })) {
      try {
        return await navigator.share({ files });
      } catch (err) {
        if (err.name === 'AbortError') return;
      }
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
const today = () => toInput(Date.now()).slice(0, 10);

$('range').addEventListener('change', renderReport);
$('patient').addEventListener('input', () => { data.patient = $('patient').value; persist(); renderReport(); });
$('print').addEventListener('click', () => window.print());
const downloadCsv = entries => download(`symptom-log-${today()}.csv`, buildCsv(entries), 'text/csv');
$('csv').addEventListener('click', () => downloadCsv(inRange()));

// ---------- Import and export ----------

const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;

function renderFiles() {
  const n = data.entries.length;
  $('export-count').textContent = n ? `${count(n, 'entry', 'entries')} to export.` : 'Nothing to export yet. Log or import an entry first.';
  $('backup').disabled = $('csv-all').disabled = !n;
}

$('backup').addEventListener('click', () => download(`neurotrack-backup-${today()}.json`, JSON.stringify(data, null, 2), 'application/json'));
$('csv-all').addEventListener('click', () => downloadCsv(sorted()));
$('import').addEventListener('click', () => $('import-file').click());

// Rebuild each entry field by field so a damaged file can't break the app.
function cleanEntry(e) {
  if (!e || typeof e.id !== 'string' || !Number.isFinite(e.at) || !Array.isArray(e.symptoms)) return null;
  const w = e.weather;
  const goodWeather = w && ['pressure', 'pressureChange', 'temp', 'tempChange', 'humidity'].every(k => Number.isFinite(w[k]));
  return {
    id: e.id, at: e.at, notes: String(e.notes ?? ''), place: cleanPlace(e.place),
    symptoms: e.symptoms.filter(s => s && typeof s.id === 'string').map(s => ({ id: s.id, name: String(s.name), side: SIDES.includes(s.side) ? s.side : null })),
    weather: goodWeather ? { pressure: w.pressure, pressureChange: w.pressureChange, temp: w.temp, tempChange: w.tempChange, humidity: w.humidity, sky: String(w.sky), place: String(w.place) } : null,
  };
}
const cleanPlace = p => p && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lon)) ? { name: String(p.name), lat: String(p.lat), lon: String(p.lon) } : null;

// Problems worth explaining to the person, as opposed to bugs.
class ImportError extends Error {}

function readBackup(text) {
  let file;
  try { file = JSON.parse(text); } catch { /* reported below */ }
  if (!Array.isArray(file?.entries)) throw new ImportError("That file isn't a Neurotrack backup.");
  const entries = file.entries.map(cleanEntry);
  return {
    entries: entries.filter(Boolean), unread: entries.filter(e => !e).length,
    custom: (Array.isArray(file.custom) ? file.custom : [])
      .filter(c => c && typeof c.id === 'string' && typeof c.name === 'string').map(({ id, name }) => ({ id, name })),
    place: cleanPlace(file.place), patient: String(file.patient ?? ''),
  };
}

function parseCsv(text) {
  text = text.replace(/^\ufeff/, '');
  // Some spreadsheet apps save with semicolons or tabs instead of commas.
  const separator = /^"?Date"?([,;\t])/i.exec(text)?.[1] || ',';
  const rows = [];
  let row = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') { cell += c; i++; }
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === separator) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      rows.push([...row, cell]);
      row = []; cell = '';
    } else cell += c;
  }
  rows.push([...row, cell]);
  return rows.filter(r => r.some(v => v.trim()));
}

// Reads our own 2026-12-29 and 17:05, and the 12/29/26 and 5:05 PM that Excel turns them into.
function parseWhen(date, time) {
  let y, mo, d;
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(date);
  if (m) [, y, mo, d] = m.map(Number);
  else if ((m = /^(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})$/.exec(date))) [, mo, d, y] = m.map(Number);
  else return NaN;
  if (y < 100) y += 2000;
  const t = /^(\d{1,2}):(\d{2})(?::\d{2})?\s*([ap]m)?$/i.exec(time);
  if (!t) return NaN;
  let h = Number(t[1]);
  if (t[3] ? h < 1 || h > 12 : h > 23) return NaN;
  if (t[3]) h = h % 12 + (t[3].toLowerCase() === 'pm' ? 12 : 0);
  const when = new Date(y, mo - 1, d, h, Number(t[2]));
  return when.getMonth() === mo - 1 && when.getDate() === d && Number(t[2]) < 60 ? when.getTime() : NaN;
}

function readCsv(text) {
  const [head = [], ...rows] = parseCsv(text);
  const columns = head.map(h => h.trim().toLowerCase());
  if (!['date', 'time', 'symptoms', 'notes'].every(c => columns.includes(c))) {
    throw new ImportError("That spreadsheet isn't from Neurotrack. It needs Date, Time, Symptoms and Notes columns.");
  }
  const key = name => name.replace(/;/g, ',').trim().toLowerCase();
  const known = new Map([...GROUPS.flatMap(([, list]) => list.map(([id, name]) => ({ id, name }))), ...data.custom].map(s => [key(s.name), s]));
  const custom = [];
  const readSymptom = label => {
    let symptom = known.get(key(label));
    if (symptom) return { ...symptom, side: null };
    const m = /^(.*): (left|right|both)$/i.exec(label);
    symptom = m && known.get(key(m[1]));
    if (symptom && SIDED.has(symptom.id)) return { ...symptom, side: SIDES.find(s => s.toLowerCase() === m[2].toLowerCase()) };
    symptom = { id: `custom-${newId()}`, name: label };
    known.set(key(label), symptom);
    custom.push(symptom);
    return { ...symptom, side: null };
  };

  const entries = [];
  let unread = 0;
  for (const row of rows) {
    // Undo the apostrophe that buildCsv puts before formula-like text.
    const get = name => (row[columns.indexOf(name)] ?? '').trim().replace(/^'(?=[=+\-@\t\r])/, '');
    const at = parseWhen(get('date'), get('time'));
    const labels = get('symptoms').split(';').map(s => s.trim()).filter(Boolean);
    const notes = get('notes');
    if (!at || (!labels.length && !notes)) { unread++; continue; }
    const symptoms = [...new Map(labels.map(readSymptom).map(s => [s.id, s])).values()];
    const readings = ['pressure (inhg)', '24 h pressure change (inhg)', 'temperature (f)', '24 h temperature change (f)', 'humidity (%)'].map(get);
    const [pressure, pressureChange, temp, tempChange, humidity] = readings.map(Number);
    const weather = readings.every(v => v !== '' && Number.isFinite(Number(v)))
      ? { pressure: pressure / 0.02953, pressureChange: pressureChange / 0.02953, temp, tempChange, humidity, sky: get('conditions') || 'Unknown', place: get('location') } : null;
    entries.push({ id: newId(), at, symptoms, notes, place: null, weather });
  }
  return { entries, unread, custom, place: null, patient: '' };
}

// Spreadsheets carry no ids, so entries also match on minute, symptoms and notes.
const signature = e => JSON.stringify([
  toInput(e.at), e.symptoms.map(s => symptomText(s).replace(/;/g, ',').trim().toLowerCase()).sort(), e.notes.replace(/\r\n?/g, '\n').trim(),
]);

function importFile(text, isCsv) {
  const file = isCsv ? readCsv(text) : readBackup(text);
  const ids = new Set(data.entries.map(e => e.id));
  const signatures = new Set(data.entries.map(signature));
  const added = file.entries.filter(e => !ids.has(e.id) && !signatures.has(signature(e)) && ids.add(e.id));
  const customIds = new Set(data.custom.map(c => c.id));
  // From a spreadsheet, list only symptoms that a newly added entry uses.
  const used = new Set(added.flatMap(e => e.symptoms.map(s => s.id)));
  const custom = file.custom.filter(c => !customIds.has(c.id) && (!isCsv || used.has(c.id)) && customIds.add(c.id));
  const old = data;
  data = {
    entries: [...old.entries, ...added], custom: [...old.custom, ...custom],
    place: old.place || file.place, patient: old.patient || file.patient,
  };
  if (!persist()) {
    data = old;
    throw new ImportError("This browser wouldn't save the imported entries. Private browsing or full storage can cause this.");
  }
  return { added, custom, skipped: file.entries.length - added.length, unread: file.unread };
}

function showImportResult(message, failed) {
  $('import-result').textContent = message;
  $('import-result').classList.toggle('error', Boolean(failed));
}

$('import-file').addEventListener('change', async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    if (!/\.(json|csv)$/i.test(file.name)) throw new ImportError('Choose a .json or .csv file. To import from Excel or Numbers, save the sheet as CSV first.');
    const { added, custom, skipped, unread } = importFile(await file.text(), /\.csv$/i.test(file.name));
    refresh();
    showImportResult([
      added.length ? `Imported ${count(added.length, 'entry', 'entries')}.` : 'No new entries to import.',
      skipped && `Skipped ${skipped} already here.`,
      unread && `${count(unread, 'entry', 'entries')} couldn't be read.`,
    ].filter(Boolean).join(' '));
    if (added.length) toast(`Imported ${count(added.length, 'entry', 'entries')}`, () => {
      const entryIds = new Set(added.map(x => x.id));
      const customIds = new Set(custom.map(x => x.id));
      data.entries = data.entries.filter(x => !entryIds.has(x.id));
      data.custom = data.custom.filter(x => !customIds.has(x.id));
      if (entryIds.has(form.id)) resetForm();
      persist();
      refresh();
      showImportResult('Import undone.');
    });
    fillMissingWeather();
  } catch (err) {
    showImportResult(err instanceof ImportError ? err.message : "Couldn't read that file. Nothing was changed.", true);
  }
});

// ---------- App shell ----------

let toastTimer;
function toast(message, undo) {
  const [text, button] = $('toast').children;
  text.textContent = message;
  button.hidden = !undo;
  button.onclick = () => { $('toast').hidden = true; undo(); };
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, undo ? 8000 : 4000);
}

function show(view) {
  for (const name of ['entry', 'log', 'report', 'files']) $(`view-${name}`).hidden = name !== view;
  for (const b of document.querySelectorAll('nav button')) {
    if (b.dataset.view === view) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  }
  if (view === 'log') renderLog();
  if (view === 'report') renderReport();
  if (view === 'files') { renderFiles(); showImportResult(''); }
  window.scrollTo(0, 0);
}
document.querySelector('nav').addEventListener('click', e => { if (e.target.dataset.view) show(e.target.dataset.view); });

function refresh() {
  $('patient').value = data.patient;
  if (!form.id && !form.place) form.place = data.place;
  renderSymptoms();
  renderLog();
  renderReport();
  renderFiles();
}

// Keep "now" current if the page was left open, unless a time was chosen.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  $('when').max = toInput(Date.now());
  if (!form.touched && $('when').value !== toInput(Date.now())) {
    $('when').value = toInput(Date.now());
    loadFormWeather();
  }
});
// Stay in step with other tabs.
window.addEventListener('storage', e => { if (e.key === STORE) { data = load(); refresh(); } });
window.addEventListener('online', fillMissingWeather);

resetForm();
refresh();
if (storageBroken) $('form-error').textContent = "Your saved entries couldn't be read in this browser, so new ones can't be saved. Ask for help before clearing anything.";
fillMissingWeather();
