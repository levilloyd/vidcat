"use strict";

const $ = (id) => document.getElementById(id);

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children) node.append(c);
  return node;
}

const state = {
  q: "", sort: "date", order: "desc", tags: new Set(), tagMode: "all", exts: new Set(), folder: "",
  dateFrom: "", dateTo: "", minDur: "", maxDur: "", bad: false, dup: false, hideCopies: true,
  page: 1, pageSize: 60, items: [], total: 0, current: -1, allTags: false, view: "grid",
  modalList: [], // what the detail view steps through: the grid's results, or the videos on the map
};
const COMMON_TAG = 10; // the tag list shows tags on more than this many videos until "Load more"
let requestId = 0;

// ---------- formatting
const fmtSize = (n) => {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return (i === 0 ? n : n.toFixed(1)) + " " + units[i];
};
const fmtDur = (s) => {
  if (!s) return "";
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
};
const fmtDate = (ts) => new Date(ts * 1000).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
const fmtDateTime = (ts) => new Date(ts * 1000).toLocaleString();
const fmtCoord = (deg, pos, neg) => `${Math.abs(deg).toFixed(4)}° ${deg < 0 ? neg : pos}`;
const stem = (name) => name.replace(/\.[^.]+$/, "");

async function api(path, options = {}) {
  const opts = { ...options };
  if (opts.body && typeof opts.body !== "string") {
    opts.body = JSON.stringify(opts.body);
    opts.headers = { "Content-Type": "application/json" };
  }
  const res = await fetch(path, opts);
  if (!res.ok) {
    let detail = res.statusText;
    try { detail = (await res.json()).detail || detail; } catch { /* ignore */ }
    throw new Error(detail);
  }
  return res.json();
}

// ---------- listing
function queryString(page) {
  const p = new URLSearchParams();
  if (state.q) p.set("q", state.q);
  p.set("sort", state.sort);
  p.set("order", state.order);
  p.set("page", page);
  p.set("page_size", state.pageSize);
  state.tags.forEach((t) => p.append("tag", t));
  if (state.tagMode !== "all") p.set("tag_mode", state.tagMode);
  state.exts.forEach((e) => p.append("ext", e));
  if (state.folder) p.set("folder", state.folder);
  if (state.dateFrom) p.set("date_from", state.dateFrom);
  if (state.dateTo) p.set("date_to", state.dateTo);
  if (state.minDur !== "") p.set("min_dur", String(parseFloat(state.minDur) * 60));
  if (state.maxDur !== "") p.set("max_dur", String(parseFloat(state.maxDur) * 60));
  if (state.bad) p.set("bad_name", "true");
  if (state.dup) p.set("duplicates", "true");
  if (state.hideCopies) p.set("hide_copies", "true");
  return p.toString();
}

async function load(reset) {
  const id = ++requestId;
  const page = reset ? 1 : state.page + 1;
  let data;
  try {
    data = await api("/api/videos?" + queryString(page));
  } catch (e) {
    $("summary").textContent = "Error: " + e.message;
    return;
  }
  if (id !== requestId) return; // a newer request superseded this one
  state.page = data.page;
  state.total = data.total;
  state.items = reset ? data.items : state.items.concat(data.items);
  renderGrid(reset ? 0 : state.items.length - data.items.length);
}

function renderGrid(fromIndex) {
  const grid = $("grid");
  if (fromIndex === 0) grid.replaceChildren();
  if (state.items.length === 0) {
    grid.append(el("div", { class: "empty" }, "No videos match. Try clearing filters, or run `vidcat scan` on a folder."));
  }
  for (let i = fromIndex; i < state.items.length; i++) grid.append(makeCard(state.items[i], i));
  $("summary").textContent = `${state.total.toLocaleString()} video${state.total === 1 ? "" : "s"}`;
  $("more").hidden = state.items.length >= state.total;
  $("saveAll").hidden = state.total === 0;
  $("saveAll").textContent = state.total === 1 ? "Save…" : `Save all ${state.total.toLocaleString()}…`;
}

// ---------- random page (/random): a new random pick of videos on every visit or reload
const RANDOM_PAGE = location.pathname === "/random";
const RANDOM_COUNT = 20;

async function loadRandom() {
  let data;
  try {
    data = await api(`/api/random?count=${RANDOM_COUNT}&hide_copies=true`);
  } catch (e) {
    $("summary").textContent = "Error: " + e.message;
    return;
  }
  state.items = data.items;
  state.total = data.items.length;
  renderGrid(0);
  $("saveAll").hidden = true;
  $("summary").textContent = data.total > data.items.length
    ? `${data.items.length} videos picked at random from ${data.total.toLocaleString()}`
    : `All ${data.items.length.toLocaleString()} video${data.items.length === 1 ? "" : "s"}, in random order`;
}

// Re-run the search for whichever view is showing.
function refresh() { return state.view === "map" ? loadMap() : load(true); }

function makeThumb(v) {
  const thumb = el("div", { class: "thumb" });
  const img = el("img", { class: "rot", "data-rot": String(v.rotation || 0), src: `/thumb/${v.id}?v=${v.rev}`, alt: "", loading: "lazy" });
  img.addEventListener("error", () => { img.remove(); thumb.prepend(el("div", { class: "noimg" }, "No preview")); });
  thumb.append(img);
  if (v.duration) thumb.append(el("span", { class: "badge" }, fmtDur(v.duration)));
  return thumb;
}

function makeCard(v, index) {
  const thumb = makeThumb(v);

  const info = el("div", { class: "info" }, el("div", { class: "name" }, v.name),
    el("div", { class: "sub" }, `${fmtDate(v.created_at)} · ${fmtSize(v.size)}`));
  const flags = el("div", { class: "flags" });
  if (v.bad_name) flags.append(el("span", { class: "flag" }, "Needs better name"));
  if (v.dup_count) flags.append(el("span", { class: "flag" }, `Possible duplicate (${v.dup_count})`));
  if (flags.children.length) info.append(flags);
  if (v.tags.length) info.append(el("div", { class: "chips" }, ...v.tags.map((t) => el("span", { class: "chip" }, t))));

  const card = el("button", { class: "card", type: "button", "data-id": v.id }, thumb, info);
  card.addEventListener("click", () => openModal(index));
  return card;
}

// ---------- filters
function toggleSet(set, value) { set.has(value) ? set.delete(value) : set.add(value); }

function chip(label, count, on, onClick) {
  const c = el("button", { class: "chip" + (on ? " on" : ""), type: "button", "aria-pressed": String(on) }, label);
  if (count != null) c.append(el("small", {}, String(count)));
  c.addEventListener("click", onClick);
  return c;
}

async function loadFacets() {
  const [tags, exts, folders] = await Promise.all([api("/api/tags"), api("/api/exts"), api("/api/folders")]);
  // Selected tags always stay visible, so they can be seen and unselected.
  const common = tags.filter((t) => t.count > COMMON_TAG || state.tags.has(t.name));
  const shown = state.allTags ? tags : common;
  const hidden = tags.length - common.length;
  $("tags").replaceChildren(...(tags.length ? shown.map((t) => chip(t.name, t.count, state.tags.has(t.name), () => {
    toggleSet(state.tags, t.name); loadFacets(); refresh();
  })) : [el("span", { class: "sub" }, "No tags yet")]));
  $("moreTags").hidden = hidden === 0;
  $("moreTags").textContent = state.allTags ? "Show fewer" : `Load more (${hidden.toLocaleString()})`;
  $("exts").replaceChildren(...exts.map((e) => chip("." + e.ext, e.count, state.exts.has(e.ext), () => {
    toggleSet(state.exts, e.ext); loadFacets(); refresh();
  })));
  const sel = $("folder");
  sel.replaceChildren(el("option", { value: "" }, "All folders"));
  for (const f of folders) {
    const short = f.path.split("/").slice(-2).join("/");
    const opt = el("option", { value: f.path, title: f.path }, `${short} (${f.count})`);
    if (f.path === state.folder) opt.selected = true;
    sel.append(opt);
  }
  $("tagList").replaceChildren(...tags.map((t) => el("option", { value: t.name })));
}

function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

function showTagMode() {
  $("tagModeAll").setAttribute("aria-pressed", String(state.tagMode === "all"));
  $("tagModeAny").setAttribute("aria-pressed", String(state.tagMode === "any"));
}

function bindFilters() {
  $("q").addEventListener("input", debounce((e) => { state.q = e.target.value.trim(); refresh(); }, 250));
  $("sort").addEventListener("change", (e) => { state.sort = e.target.value; refresh(); });
  $("order").addEventListener("click", () => {
    state.order = state.order === "desc" ? "asc" : "desc";
    $("order").textContent = state.order === "desc" ? "↓" : "↑";
    refresh();
  });
  $("bad").addEventListener("change", (e) => { state.bad = e.target.checked; refresh(); });
  $("dup").addEventListener("change", (e) => { state.dup = e.target.checked; refresh(); });
  $("hideCopies").addEventListener("change", (e) => { state.hideCopies = e.target.checked; refresh(); });
  for (const [id, key] of [["dateFrom", "dateFrom"], ["dateTo", "dateTo"], ["minDur", "minDur"], ["maxDur", "maxDur"]]) {
    $(id).addEventListener("change", (e) => { state[key] = e.target.value; refresh(); });
  }
  $("folder").addEventListener("change", (e) => { state.folder = e.target.value; refresh(); });
  for (const mode of ["all", "any"]) {
    $(mode === "all" ? "tagModeAll" : "tagModeAny").addEventListener("click", () => {
      if (state.tagMode === mode) return;
      state.tagMode = mode;
      showTagMode();
      if (state.tags.size > 1) refresh(); // with 0 or 1 tags selected, All and Any give the same results
    });
  }
  $("more").addEventListener("click", () => load(false));
  $("moreTags").addEventListener("click", () => { state.allTags = !state.allTags; loadFacets(); });
  $("clear").addEventListener("click", () => {
    Object.assign(state, { q: "", tags: new Set(), tagMode: "all", exts: new Set(), folder: "", dateFrom: "", dateTo: "", minDur: "", maxDur: "", bad: false, dup: false, hideCopies: true });
    showTagMode();
    $("q").value = ""; $("bad").checked = false; $("dup").checked = false; $("hideCopies").checked = true;
    for (const id of ["dateFrom", "dateTo", "minDur", "maxDur"]) $(id).value = "";
    loadFacets(); refresh();
  });
}

// ---------- detail modal
const modal = $("modal");

function setStatus(msg, isError = false) {
  const s = $("status");
  s.textContent = msg;
  s.classList.toggle("error", isError);
}

const current = () => state.modalList[state.current];

// Show video `index` of `list`. Map pins carry only what a pin needs, so their full details are fetched first.
async function openModal(index, list = state.items) {
  state.modalList = list;
  state.current = index;
  let v = list[index];
  if (!v.tags) {
    try {
      v = await api(`/api/videos/${v.id}`);
    } catch (e) {
      if (modal.open) setStatus(e.message, true); else $("summary").textContent = "Couldn't open the video: " + e.message;
      return;
    }
    if (current() !== list[index]) return; // moved on meanwhile
    list[index] = v;
    replaceItem(v);
  }
  setStatus("");
  const player = $("player");
  $("playerError").hidden = true;
  player.onerror = () => {
    // MediaError codes: 1 aborted, 2 network, 3 decode, 4 format/source not supported (the spec's names, not ours).
    const err = player.error;
    const label = { 1: "playback was aborted", 2: "a network error", 3: "a decoding error", 4: "an unsupported format" }[err && err.code]
      || "an unknown error";
    const detail = err && err.message ? ` — ${err.message}` : "";
    const cause = err && err.code === 4
      ? `Your browser can't play .${v.ext} files.`
      : `Playback failed: ${label}${detail}. Large files on a slow connection can do this intermittently — try again.`;
    $("playerError").textContent = `${cause} Use "Show in Finder" or Download to open it in another app.`;
    $("playerError").hidden = false;
  };
  // ?v= keeps the browser from playing a cached copy of another video that once had this id.
  // The fragment makes browsers show the first frame instead of black.
  player.src = `/media/${v.id}?v=${v.rev}#t=0.001`;
  applyPlayerRotation(v);
  $("nameInput").value = stem(v.name);
  $("extLabel").textContent = "." + v.ext;
  $("download").href = `/media/${v.id}?v=${v.rev}`;
  $("download").setAttribute("download", v.name);
  renderModalTags(v);
  const meta = $("meta");
  meta.replaceChildren();
  const captured = v.date_source === "filename" ? `${fmtDate(v.created_at)} (from file name)`
    : v.date_source === "mtime" ? `${fmtDateTime(v.created_at)} (file date — may just be when it was copied)`
    : fmtDateTime(v.created_at);
  const rows = [
    ["Captured", captured],
    ["Length", fmtDur(v.duration) || "unknown"],
    ["Size", fmtSize(v.size)],
    ["Resolution", v.width ? `${v.width}×${v.height}` : "unknown"],
    ["Codec", v.codec || "unknown"],
    ["Folder", v.dir],
  ];
  if (v.latitude != null) {
    const ll = `${v.latitude},${v.longitude}`;
    // Only a link: nothing is sent to a map service unless it's clicked.
    const place = el("span", { id: "place" });
    rows.push(["Filmed at", el("span", {}, place, el("br"),
      el("small", {}, `${fmtCoord(v.latitude, "N", "S")}, ${fmtCoord(v.longitude, "E", "W")} · `,
        el("a", { href: `https://maps.apple.com/?ll=${ll}&q=${ll}`, target: "_blank", rel: "noopener" }, "Show on map")))]);
    showPlace(v, place);
  }
  if (v.caption) rows.push(["Description", v.caption]);
  if (v.dup_count) rows.push(["Duplicates", `${v.dup_count} other file(s) with the same size — run \`vidcat dupes\` to review`]);
  for (const [k, val] of rows) meta.append(el("dt", {}, k), el("dd", {}, val));
  showCopies(v, meta);
  $("prev").disabled = index <= 0;
  $("next").disabled = index >= list.length - 1;
  if (!modal.open) modal.showModal();
}

// Place names already looked up come with the video (v.place: "" = nothing there). Otherwise the name is looked
// up online, once per spot, and the row fills in when the answer arrives. If that fails (offline, say) the
// coordinates are still shown.
async function showPlace(v, node) {
  const show = (place) => {
    node.textContent = place || "";
    node.classList.remove("muted");
    node.nextSibling.hidden = !place; // the line break
  };
  if (v.place != null) return show(v.place);
  node.textContent = "Looking up place…";
  node.classList.add("muted");
  let place = null;
  try {
    place = (await api(`/api/videos/${v.id}/place`)).place;
    v.place = place || "";
  } catch { /* keep just the coordinates; try again next time */ }
  if (node.isConnected) show(place); // unless the user moved on to another video meanwhile
}

// Other copies of this video (identical files, or the same clip as another file), e.g. in an archive folder.
async function showCopies(v, meta) {
  let copies = [];
  try { copies = await api(`/api/videos/${v.id}/copies`); } catch { return; }
  if (!copies.length || current() !== v || !meta.isConnected) return; // moved on meanwhile
  const list = el("span", {}, ...copies.flatMap((c, i) => [
    ...(i ? [el("br")] : []),
    c.path, el("small", {}, ` (${c.identical ? "identical" : "same clip, different file"}${c.archived ? ", archive" : ""})`),
  ]));
  meta.append(el("dt", {}, "Also in"), el("dd", {}, list));
}

function renderModalTags(v) {
  $("videoTags").replaceChildren(...v.tags.map((t) => {
    const c = el("span", { class: "chip" }, t);
    const x = el("button", { class: "x", type: "button", "aria-label": `Remove tag ${t}`, style: "background:none;border:0;color:inherit;padding:0 0 0 6px;cursor:pointer" }, "×");
    x.addEventListener("click", () => mutateTags("DELETE", `?tag=${encodeURIComponent(t)}`));
    c.append(x);
    return c;
  }));
}

// Replace a video everywhere it's shown. Looked up by id, not by "current", because the user may have
// moved to another video while the request was in flight. Returns whether it's the one in the detail view.
function replaceItem(updated) {
  for (const list of [state.items, state.modalList, mapState.items]) {
    const i = list.findIndex((x) => x.id === updated.id);
    if (i >= 0) list[i] = updated;
  }
  const index = state.items.findIndex((x) => x.id === updated.id);
  const card = document.querySelector(`.card[data-id="${updated.id}"]`);
  if (card && index >= 0) card.replaceWith(makeCard(updated, index));
  return current()?.id === updated.id;
}

async function mutateTags(method, suffix = "", body) {
  const v = current();
  try {
    const updated = await api(`/api/videos/${v.id}/tags${suffix}`, { method, body });
    if (replaceItem(updated)) renderModalTags(updated);
    loadFacets();
  } catch (e) { setStatus(e.message, true); }
}

// ---------- rotation (a viewing preference stored in the catalog; the file itself is never changed)
function applyPlayerRotation(v) {
  const player = $("player");
  const rot = v.rotation || 0;
  player.dataset.rot = String(rot);
  // Prefer the browser's own dimensions (they include any rotation flag inside the file) over the catalog's.
  const w = player.videoWidth || v.width || 16, h = player.videoHeight || v.height || 9;
  const turned = rot === 90 || rot === 270;
  $("stage").style.setProperty("--ar", String(turned ? h / w : w / h));
  player.controls = rot === 0;          // native controls would be rotated along with the picture
  $("customControls").hidden = rot === 0;
}

async function rotate(delta) {
  const v = current();
  if (!v) return;
  const previous = v.rotation || 0;
  v.rotation = (previous + delta + 360) % 360;
  applyPlayerRotation(v);
  replaceItem(v);
  try {
    await api(`/api/videos/${v.id}`, { method: "PATCH", body: { rotation: v.rotation } });
  } catch (e) {
    v.rotation = previous;
    if (replaceItem(v)) applyPlayerRotation(v);
    setStatus("Couldn't save rotation: " + e.message, true);
  }
}

function bindCustomControls() {
  const p = $("player");
  const clock = (s) => fmtDur(s) || "0:00";
  const sync = () => {
    $("cPlay").textContent = p.paused ? "▶" : "⏸";
    $("cMute").textContent = p.muted || p.volume === 0 ? "🔇" : "🔊";
    if (p.duration) $("cSeek").value = String((p.currentTime / p.duration) * 1000);
    $("cTime").textContent = `${clock(p.currentTime)} / ${clock(p.duration)}`;
  };
  ["play", "pause", "timeupdate", "loadedmetadata", "volumechange", "emptied"].forEach((ev) => p.addEventListener(ev, sync));
  $("cPlay").addEventListener("click", () => (p.paused ? p.play() : p.pause()));
  p.addEventListener("click", () => { if (!p.controls) $("cPlay").click(); });
  $("cSeek").addEventListener("input", () => { if (p.duration) p.currentTime = (p.duration * $("cSeek").value) / 1000; });
  $("cMute").addEventListener("click", () => { p.muted = !p.muted; });
  $("cFull").addEventListener("click", () => (document.fullscreenElement ? document.exitFullscreen() : $("playerBox").requestFullscreen()));
  p.addEventListener("loadedmetadata", () => { const v = current(); if (v) applyPlayerRotation(v); });
}

function bindModal() {
  $("close").addEventListener("click", () => modal.close());
  modal.addEventListener("close", () => { $("player").pause(); $("player").removeAttribute("src"); $("player").load(); });
  modal.addEventListener("click", (e) => { if (e.target === modal) modal.close(); });
  $("prev").addEventListener("click", () => state.current > 0 && openModal(state.current - 1, state.modalList));
  $("next").addEventListener("click", () => state.current < state.modalList.length - 1 && openModal(state.current + 1, state.modalList));
  modal.addEventListener("keydown", (e) => {
    if (e.target.tagName === "INPUT" || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "ArrowLeft") $("prev").click();
    if (e.key === "ArrowRight") $("next").click();
    if (e.key === "r") rotate(90);
    if (e.key === "R") rotate(-90);
  });
  $("rotL").addEventListener("click", () => rotate(-90));
  $("rotR").addEventListener("click", () => rotate(90));

  $("tagInput").addEventListener("keydown", async (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    const tags = e.target.value.split(",").map((t) => t.trim()).filter(Boolean);
    if (!tags.length) return;
    e.target.value = "";
    await mutateTags("POST", "", { tags });
  });

  const rename = async () => {
    const v = current();
    const name = $("nameInput").value.trim();
    if (!name || name === stem(v.name)) return;
    try {
      const updated = await api(`/api/videos/${v.id}`, { method: "PATCH", body: { name } });
      if (replaceItem(updated)) {
        $("nameInput").value = stem(updated.name);
        setStatus(`Renamed to ${updated.name}`);
      }
    } catch (e) { setStatus(e.message, true); }
  };
  $("saveName").addEventListener("click", rename);
  $("nameInput").addEventListener("keydown", (e) => { if (e.key === "Enter") rename(); });

  const suggest = (ai) => async () => {
    const v = current();
    const buttons = [$("suggest"), $("suggestAi")];
    buttons.forEach((b) => (b.disabled = true));
    setStatus(ai ? "Asking the vision model… (can take a few seconds)" : "");
    try {
      const r = await api(`/api/videos/${v.id}/suggest-name?ai=${ai}`, { method: "POST" });
      $("nameInput").value = r.suggestion;
      if (r.caption && ai) { v.caption = r.caption; }
      setStatus(r.warning || (ai ? "Suggestion ready — edit it, then Rename." : ""), Boolean(r.warning));
    } catch (e) { setStatus(e.message, true); }
    buttons.forEach((b) => (b.disabled = false));
  };
  $("suggest").addEventListener("click", suggest(false));
  $("suggestAi").addEventListener("click", suggest(true));

  $("reveal").addEventListener("click", () => api(`/api/videos/${current().id}/reveal`, { method: "POST" }).catch((e) => setStatus(e.message, true)));
}

// ---------- map view: a pin for every matching video that records where it was filmed
const mapState = { map: null, pins: null, items: [], requestId: 0 };

function initMap() {
  // Tiles come from OpenStreetMap, which sees the area being viewed; nothing is fetched before the map is shown.
  mapState.map = L.map("map", { worldCopyJump: true }).setView([20, 0], 2);
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }).addTo(mapState.map);
  // Nearby pins merge into a numbered cluster; videos filmed at the same spot fan out when it's clicked.
  mapState.pins = L.markerClusterGroup({ maxClusterRadius: 50 });
  mapState.map.addLayer(mapState.pins);
}

const PIN = () => L.divIcon({ className: "", html: '<div class="pin"></div>', iconSize: [14, 14] });

// Built when the popup opens, so it shows the video's latest name, rotation and place.
function mapPopup(id) {
  const v = mapState.items.find((x) => x.id === id);
  const pop = el("button", { class: "map-pop", type: "button", title: "Open video" }, makeThumb(v),
    el("span", { class: "name" }, v.name),
    el("span", { class: "sub" }, [fmtDate(v.created_at), v.place].filter(Boolean).join(" · ")));
  pop.addEventListener("click", () => {
    // Previous/Next step through the videos in view on the map, oldest first.
    const bounds = mapState.map.getBounds();
    const inView = mapState.items.filter((x) => x.id === id || bounds.contains([x.latitude, x.longitude]));
    openModal(inView.findIndex((x) => x.id === id), inView);
  });
  return pop;
}

async function loadMap() {
  const id = ++mapState.requestId;
  let data;
  try {
    data = await api("/api/locations?" + queryString(1));
  } catch (e) {
    $("summary").textContent = "Error: " + e.message;
    return;
  }
  if (id !== mapState.requestId || state.view !== "map") return;
  mapState.items = data.items;
  mapState.pins.clearLayers();
  mapState.pins.addLayers(data.items.map((v) =>
    L.marker([v.latitude, v.longitude], { icon: PIN(), title: v.name }).bindPopup(() => mapPopup(v.id), { minWidth: 220 })));
  const n = data.items.length;
  $("summary").textContent = n === data.total
    ? `${n.toLocaleString()} video${n === 1 ? "" : "s"}`
    : `${n.toLocaleString()} of ${data.total.toLocaleString()} video${data.total === 1 ? "" : "s"} recorded where ${data.total === 1 ? "it was" : "they were"} filmed`;
  if (n) mapState.map.fitBounds(data.items.map((v) => [v.latitude, v.longitude]), { padding: [30, 30], maxZoom: 15 });
}

function showView(view) {
  state.view = view;
  $("viewGrid").setAttribute("aria-pressed", String(view === "grid"));
  $("viewMap").setAttribute("aria-pressed", String(view === "map"));
  $("grid").hidden = view !== "grid";
  $("map").hidden = view !== "map";
  $("sort").disabled = $("order").disabled = view === "map";
  if (view === "map") {
    $("more").hidden = $("saveAll").hidden = true;
    if (mapState.map) mapState.map.invalidateSize(); // it was laid out while hidden
    else initMap();
  }
  history.replaceState(null, "", view === "map" ? "#map" : location.pathname + location.search);
  return refresh();
}

function bindViews() {
  $("viewGrid").addEventListener("click", () => state.view !== "grid" && showView("grid"));
  $("viewMap").addEventListener("click", () => state.view !== "map" && showView("map"));
}

// ---------- save all results to a folder (the server copies them; the page shows progress)
function exportMessage(text, isError = false) {
  $("exportBox").hidden = false;
  $("exportText").textContent = text;
  $("exportText").classList.toggle("error", isError);
  for (const id of ["exportCancel", "exportReveal", "exportProgress", "exportSkippedBox"]) $(id).hidden = true;
  $("exportDismiss").hidden = false;
}

function renderExport(job) {
  if (!job || job.state === "none" || job.state === "not started") { $("exportBox").hidden = true; return; }
  const running = job.state === "running";
  const n = (count) => `${count.toLocaleString()} video${count === 1 ? "" : "s"}`;
  const text = {
    running: `Saving ${n(job.total)} to ${job.dest}: ${job.copied.toLocaleString()} done, ` +
      `${fmtSize(job.done_bytes)} of ${fmtSize(job.total_bytes)}${job.current ? ` — ${job.current}` : ""}`,
    done: `Saved ${n(job.copied)} to ${job.dest}.`,
    cancelled: `Cancelled. ${n(job.copied)} saved to ${job.dest}; the one being copied was discarded.`,
    failed: `${job.error} ${n(job.copied)} saved to ${job.dest}.`,
  }[job.state];
  exportMessage(text, job.state === "failed");
  $("exportProgress").hidden = !running;
  $("exportProgress").value = job.total_bytes ? job.done_bytes / job.total_bytes : 0;
  $("exportCancel").hidden = !running;
  $("exportDismiss").hidden = running;
  $("exportReveal").hidden = running || job.copied === 0;
  $("saveAll").disabled = running;
  $("exportSkippedBox").hidden = job.skipped.length === 0;
  $("exportSkippedSummary").textContent = `${n(job.skipped.length)} skipped`;
  $("exportSkipped").replaceChildren(...job.skipped.map((s) => el("li", {}, `${s.name}: ${s.reason}`)));
}

async function pollExport() {
  try {
    const job = await api("/api/export");
    renderExport(job);
    if (job.state === "running") setTimeout(pollExport, 1000);
  } catch (e) { exportMessage("Lost track of the save: " + e.message, true); }
}

function bindExport() {
  $("saveAll").addEventListener("click", async () => {
    $("saveAll").disabled = true;
    exportMessage(`Choose where to save ${state.total.toLocaleString()} video${state.total === 1 ? "" : "s"} ` +
      "in the folder window that just opened (it may be behind this one)…");
    $("exportDismiss").hidden = true;
    try {
      const job = await api("/api/export?" + queryString(1), { method: "POST" });
      renderExport(job);
      if (job.state === "running") pollExport();
    } catch (e) { exportMessage(e.message, true); }
    if ($("exportCancel").hidden) $("saveAll").disabled = false;
  });
  $("exportCancel").addEventListener("click", () => api("/api/export/cancel", { method: "POST" }).then(renderExport)
    .catch((e) => exportMessage(e.message, true)));
  $("exportReveal").addEventListener("click", () => api("/api/export/reveal", { method: "POST" })
    .catch((e) => exportMessage(e.message, true)));
  $("exportDismiss").addEventListener("click", () => { $("exportBox").hidden = true; $("saveAll").disabled = false; });
  // A save keeps going if the page is reloaded; pick its progress back up.
  api("/api/export").then((job) => { if (job.state === "running") { renderExport(job); pollExport(); } }).catch(() => {});
}

bindModal();
bindCustomControls();
if (RANDOM_PAGE) {
  document.body.classList.add("random");
  document.title = "Random videos — Video Library";
  $("randomLink").textContent = "Shuffle";
  $("randomLink").title = "Pick another 20 videos";
  // Coming back with the browser's Back button can restore the old page as it was; pick again instead.
  window.addEventListener("pageshow", (e) => { if (e.persisted) loadRandom(); });
  loadRandom();
} else {
  bindFilters();
  bindExport();
  bindViews();
  loadFacets();
  if (location.hash === "#map") showView("map");
  else load(true).then(() => {
    // Deep link: /#v12 opens video 12 (if it's on the first page of results).
    const m = location.hash.match(/^#v(\d+)$/);
    const index = m ? state.items.findIndex((v) => v.id === Number(m[1])) : -1;
    if (index >= 0) openModal(index);
  });
}
