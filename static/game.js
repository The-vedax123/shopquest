const CATEGORY_ICONS = {
  "Barber & Salon": "💈",
  "Phone Repair": "📱",
  "Restaurant": "🍲",
  "Solar & Electrical": "☀️",
  "Pharmacy": "💊",
  "Hardware": "🔨",
  "Tailor": "🧵",
  "Auto Repair": "🔧",
  "Grocery": "🥬",
  "Printing": "🖨️",
};
const AVATARS = { walk: "🚶", car: "🚗", boda: "🏍️" };
// Travel speeds in metres per second, before the game speed multiplier.
const SPEEDS = { walk: 1.4, car: 9, boda: 10 };
const ARRIVAL_RADIUS_M = 40;
const DEFAULT_START = [-15.4167, 28.2833];
const CHAT_POLL_MS = 4000;

const state = {
  player: null,
  visitedIds: new Set(),
  start: DEFAULT_START.slice(),
  category: "",
  businesses: [],
  target: null,
  mode: "walk",
  play: "sim",
  route: null,
  routeRequestId: 0,
  trip: null,
  openShopId: null,
  chatTimer: null,
  chatCount: -1,
};

let map, startMarker, businessLayer, routeLine, traveledLine, avatarMarker;

// ---------- Helpers ----------

const $ = (id) => document.getElementById(id);

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function fmtDist(m) {
  if (m < 1000) return `${Math.max(0, Math.round(m / 10) * 10)} m`;
  return `${(m / 1000).toFixed(1)} km`;
}

function fmtDuration(seconds) {
  const minutes = Math.max(1, Math.round(seconds / 60));
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function fmtTime(iso) {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function haversine(a, b) {
  const r = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b[0] - a[0]);
  const dLng = toRad(b[1] - a[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLng / 2) ** 2;
  return 2 * r * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = Array.isArray(data.detail) ? data.detail[0]?.msg : data.detail;
    throw new Error(detail || "Something went wrong");
  }
  return data;
}

let toastTimer;
function toast(message) {
  const el = $("toast");
  el.textContent = message;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 3200);
}

function showView(name) {
  for (const view of ["Explore", "Trip", "Nav"]) {
    $(`view${view}`).classList.toggle("hidden", view.toLowerCase() !== name);
  }
}

function iconFor(category) {
  return CATEGORY_ICONS[category] || "🏪";
}

// ---------- Player ----------

async function loadPlayer() {
  const savedId = localStorage.getItem("sq_player_id");
  if (!savedId) {
    $("nameModal").classList.remove("hidden");
    return;
  }
  try {
    setPlayer(await api(`/api/players/${savedId}`));
  } catch {
    localStorage.removeItem("sq_player_id");
    $("nameModal").classList.remove("hidden");
  }
}

function setPlayer(player) {
  state.player = player;
  if (player.stamps) state.visitedIds = new Set(player.stamps.map((s) => s.business_id));
  $("coinsPill").textContent = `${player.coins} coins`;
  $("playerLabel").textContent = `Hi ${player.name} · ${state.visitedIds.size} passport stamps`;
}

async function refreshPlayer() {
  if (state.player) setPlayer(await api(`/api/players/${state.player.id}`));
}

async function createPlayer() {
  const name = $("nameInput").value.trim();
  if (!name) return toast("Enter a player name to start");
  try {
    const player = await api("/api/players", { method: "POST", body: JSON.stringify({ name }) });
    localStorage.setItem("sq_player_id", player.id);
    setPlayer({ ...player, stamps: [] });
    $("nameModal").classList.add("hidden");
    renderResults();
  } catch (err) {
    toast(err.message);
  }
}

// ---------- Map ----------

function initMap() {
  map = L.map("map").setView(DEFAULT_START, 13);
  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: "&copy; OpenStreetMap contributors",
  }).addTo(map);

  businessLayer = L.layerGroup().addTo(map);

  startMarker = L.marker(state.start, {
    draggable: true,
    icon: L.divIcon({ className: "", html: '<div class="start-marker">📍</div>', iconSize: [28, 28], iconAnchor: [14, 26] }),
  })
    .addTo(map)
    .bindTooltip("Your start point");

  startMarker.on("dragend", () => {
    const ll = startMarker.getLatLng();
    setStart([ll.lat, ll.lng]);
  });

  map.on("click", (e) => {
    if (state.trip) return;
    setStart([e.latlng.lat, e.latlng.lng]);
  });
}

function setStart(latlng) {
  state.start = latlng;
  startMarker.setLatLng(latlng);
  if (state.target && !state.trip) fetchRoute();
  else loadBusinesses();
}

function useGpsForStart(event) {
  event.preventDefault();
  if (!navigator.geolocation) return toast("GPS isn't available in this browser");
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      setStart([pos.coords.latitude, pos.coords.longitude]);
      map.setView(state.start, 15);
      toast("Start point set to your location");
    },
    () => toast("Couldn't get your location. Tap the map instead."),
    { enableHighAccuracy: true, timeout: 10000 },
  );
}

function renderMarkers() {
  businessLayer.clearLayers();
  for (const b of state.businesses) {
    const isTarget = state.target && state.target.id === b.id;
    L.marker([b.lat, b.lng], {
      icon: L.divIcon({
        className: "",
        html: `<div class="shop-marker${isTarget ? " target" : ""}">${iconFor(b.category)}</div>`,
        iconSize: [34, 34],
        iconAnchor: [17, 17],
      }),
    })
      .bindTooltip(esc(b.name))
      .on("click", () => { if (!state.trip) selectTarget(b); })
      .addTo(businessLayer);
  }
}

// ---------- Search ----------

async function loadCategories() {
  const categories = await api("/api/categories");
  const chips = $("categoryChips");
  chips.innerHTML = "";
  for (const category of ["", ...categories]) {
    const chip = document.createElement("button");
    chip.className = `chip${category === state.category ? " active" : ""}`;
    chip.textContent = category ? `${iconFor(category)} ${category}` : "All";
    chip.addEventListener("click", () => {
      state.category = category;
      chips.querySelectorAll(".chip").forEach((c) => c.classList.remove("active"));
      chip.classList.add("active");
      loadBusinesses();
    });
    chips.appendChild(chip);
  }
}

async function loadBusinesses() {
  const params = new URLSearchParams({
    q: $("searchInput").value.trim(),
    category: state.category,
    lat: state.start[0],
    lng: state.start[1],
  });
  try {
    state.businesses = await api(`/api/businesses?${params}`);
  } catch (err) {
    return toast(err.message);
  }
  renderResults();
  renderMarkers();
}

function renderResults() {
  const container = $("results");
  if (!state.businesses.length) {
    container.innerHTML = '<p class="muted">No businesses match that search yet.</p>';
    return;
  }
  container.innerHTML = "";
  for (const b of state.businesses) {
    const row = document.createElement("div");
    row.className = "result";
    row.innerHTML = `
      <div class="icon">${iconFor(b.category)}</div>
      <div>
        <div class="name">${esc(b.name)}</div>
        <div class="muted">${esc(b.category)} · ${esc(b.landmark)}</div>
        ${state.visitedIds.has(b.id) ? '<div class="stamp">✔ Stamped in your passport</div>' : ""}
      </div>
      <div class="dist">${fmtDist(b.distance_m)}</div>
    `;
    row.addEventListener("click", () => selectTarget(b));
    container.appendChild(row);
  }
}

// ---------- Trip setup ----------

function selectTarget(business) {
  state.target = business;
  $("tripName").textContent = `${iconFor(business.category)} ${business.name}`;
  $("tripLandmark").textContent = business.landmark;
  showView("trip");
  renderMarkers();
  fetchRoute();
}

function clearRouteLines() {
  if (routeLine) { map.removeLayer(routeLine); routeLine = null; }
  if (traveledLine) { map.removeLayer(traveledLine); traveledLine = null; }
}

async function fetchRoute() {
  if (!state.target) return;
  const requestId = ++state.routeRequestId;
  state.route = null;
  $("startTripBtn").disabled = true;
  $("routeDistance").textContent = "…";
  $("routeTime").textContent = "…";
  $("routeSource").textContent = "Finding the best route…";

  const params = new URLSearchParams({
    from_lat: state.start[0],
    from_lng: state.start[1],
    to_lat: state.target.lat,
    to_lng: state.target.lng,
    mode: state.mode,
  });

  let route;
  try {
    route = await api(`/api/route?${params}`);
  } catch (err) {
    if (requestId === state.routeRequestId) $("routeSource").textContent = err.message;
    return;
  }
  if (requestId !== state.routeRequestId) return;

  state.route = route;
  clearRouteLines();
  routeLine = L.polyline(route.coordinates, { color: "#38bdf8", weight: 6, opacity: 0.85, dashArray: "8 8" }).addTo(map);
  map.fitBounds(routeLine.getBounds(), { padding: [40, 40] });

  $("routeDistance").textContent = fmtDist(route.distance_m);
  $("routeTime").textContent = fmtDuration(route.duration_s);
  $("routeSource").textContent = route.source === "osrm"
    ? "Route follows real roads from OpenStreetMap."
    : "Couldn't reach the routing service, so this is a straight line.";
  $("startTripBtn").disabled = false;
}

function setMode(mode) {
  state.mode = mode;
  document.querySelectorAll(".avatar-choice").forEach((btn) => btn.classList.toggle("active", btn.dataset.mode === mode));
  fetchRoute();
}

function setPlay(play) {
  state.play = play;
  document.querySelectorAll("[data-play]").forEach((btn) => btn.classList.toggle("active", btn.dataset.play === play));
  $("playHint").textContent = play === "sim"
    ? "Your avatar travels the real route on the map, sped up like a game."
    : `Travel for real. Your avatar follows your phone's GPS, and the shop unlocks when you're within ${ARRIVAL_RADIUS_M} m.`;
}

// ---------- Journey ----------

function startTrip() {
  const route = state.route;
  if (!route || !state.target) return;

  const coords = route.coordinates;
  const cum = [0];
  for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + haversine(coords[i - 1], coords[i]));
  const total = cum[cum.length - 1];

  // Step distances come from OSRM; rescale them so they line up with the drawn geometry.
  const stepTotal = route.steps.reduce((sum, s) => sum + s.distance_m, 0) || 1;
  const scale = total / stepTotal;
  const stepStarts = [];
  let acc = 0;
  for (const step of route.steps) {
    stepStarts.push(acc);
    acc += step.distance_m * scale;
  }

  state.trip = {
    coords, cum, total, stepStarts,
    traveled: 0, seg: 0, stepIdx: -1,
    lastTs: null, lastPan: 0, rafId: null, watchId: null, arrived: false,
  };

  avatarMarker = L.marker(coords[0], {
    icon: L.divIcon({ className: "", html: `<div class="avatar-marker">${AVATARS[state.mode]}</div>`, iconSize: [36, 36], iconAnchor: [18, 30] }),
    zIndexOffset: 1000,
  }).addTo(map);
  traveledLine = L.polyline([coords[0]], { color: "#fbbf24", weight: 6 }).addTo(map);

  $("stepsList").innerHTML = route.steps
    .map((s, i) => `<li data-step="${i}">${esc(s.instruction)}${s.distance_m ? ` <span>· ${fmtDist(s.distance_m)}</span>` : ""}</li>`)
    .join("");
  $("speedRow").classList.toggle("hidden", state.play !== "sim");
  showView("nav");
  map.setView(coords[0], 16);

  if (total < ARRIVAL_RADIUS_M) {
    arrive();
    return;
  }

  if (state.play === "sim") {
    state.trip.rafId = requestAnimationFrame(simulateTick);
  } else {
    startLiveTracking();
  }
}

function positionAt(distance) {
  const trip = state.trip;
  const { coords, cum } = trip;
  while (trip.seg < cum.length - 2 && cum[trip.seg + 1] < distance) trip.seg++;
  const i = trip.seg;
  const segLen = cum[i + 1] - cum[i];
  const t = segLen > 0 ? Math.min(1, (distance - cum[i]) / segLen) : 0;
  return [
    coords[i][0] + (coords[i + 1][0] - coords[i][0]) * t,
    coords[i][1] + (coords[i + 1][1] - coords[i][1]) * t,
  ];
}

function faceDirection(from, to) {
  const el = avatarMarker?.getElement()?.querySelector(".avatar-marker");
  if (!el || !from || !to) return;
  // Emoji avatars face left by default; mirror them when heading east.
  el.style.transform = to[1] > from[1] ? "scaleX(-1)" : "";
}

function simulateTick(timestamp) {
  const trip = state.trip;
  if (!trip || trip.arrived) return;
  if (trip.lastTs === null) trip.lastTs = timestamp;
  const dt = Math.min(0.1, (timestamp - trip.lastTs) / 1000);
  trip.lastTs = timestamp;

  const multiplier = Number($("speedSelect").value);
  trip.traveled = Math.min(trip.total, trip.traveled + SPEEDS[state.mode] * multiplier * dt);
  const pos = positionAt(trip.traveled);
  const seg = trip.seg;
  faceDirection(trip.coords[seg], trip.coords[seg + 1]);
  moveAvatar(pos, trip.coords.slice(0, seg + 1).concat([pos]));
  updateNav();

  if (trip.traveled >= trip.total) {
    arrive();
    return;
  }
  trip.rafId = requestAnimationFrame(simulateTick);
}

function startLiveTracking() {
  if (!navigator.geolocation) {
    toast("GPS isn't available here, switching to simulated play");
    state.play = "sim";
    $("speedRow").classList.remove("hidden");
    state.trip.rafId = requestAnimationFrame(simulateTick);
    return;
  }
  const destination = [state.target.lat, state.target.lng];
  state.trip.watchId = navigator.geolocation.watchPosition(
    (pos) => {
      const trip = state.trip;
      if (!trip || trip.arrived) return;
      const here = [pos.coords.latitude, pos.coords.longitude];

      let nearest = 0;
      let best = Infinity;
      trip.coords.forEach((c, i) => {
        const d = haversine(here, c);
        if (d < best) { best = d; nearest = i; }
      });
      const previous = avatarMarker.getLatLng();
      faceDirection([previous.lat, previous.lng], here);
      trip.traveled = Math.max(trip.traveled, trip.cum[nearest]);
      moveAvatar(here, trip.coords.slice(0, nearest + 1).concat([here]));
      updateNav();

      if (haversine(here, destination) <= ARRIVAL_RADIUS_M) arrive();
    },
    () => toast("Lost GPS signal. Make sure location is turned on."),
    { enableHighAccuracy: true, maximumAge: 2000 },
  );
}

function moveAvatar(pos, traveledPath) {
  avatarMarker.setLatLng(pos);
  traveledLine.setLatLngs(traveledPath);
  const now = performance.now();
  if (now - state.trip.lastPan > 400) {
    map.panTo(pos, { animate: false });
    state.trip.lastPan = now;
  }
}

function updateNav() {
  const trip = state.trip;
  const route = state.route;
  const remaining = Math.max(0, trip.total - trip.traveled);

  let stepIdx = 0;
  for (let i = 0; i < trip.stepStarts.length; i++) {
    if (trip.stepStarts[i] <= trip.traveled) stepIdx = i;
  }
  const next = route.steps[stepIdx + 1];
  if (next) {
    $("navNextDist").textContent = fmtDist(trip.stepStarts[stepIdx + 1] - trip.traveled);
    $("navNextText").textContent = next.instruction;
  } else {
    $("navNextDist").textContent = fmtDist(remaining);
    $("navNextText").textContent = `Arrive at ${state.target.name}`;
  }

  const realSecondsLeft = trip.total > 0 ? route.duration_s * (remaining / trip.total) : 0;
  $("navRemaining").textContent = `${fmtDist(remaining)} to go · about ${fmtDuration(realSecondsLeft)} in real life`;
  $("navProgress").style.width = `${trip.total > 0 ? (trip.traveled / trip.total) * 100 : 100}%`;

  if (stepIdx !== trip.stepIdx) {
    trip.stepIdx = stepIdx;
    document.querySelectorAll("#stepsList li").forEach((li) => {
      const i = Number(li.dataset.step);
      li.classList.toggle("done", i <= stepIdx);
      li.classList.toggle("current", i === stepIdx + 1);
    });
  }
}

function stopTrip() {
  const trip = state.trip;
  if (!trip) return;
  if (trip.rafId) cancelAnimationFrame(trip.rafId);
  if (trip.watchId !== null) navigator.geolocation.clearWatch(trip.watchId);
  if (avatarMarker) { map.removeLayer(avatarMarker); avatarMarker = null; }
  state.trip = null;
}

function cancelTrip() {
  stopTrip();
  if (traveledLine) { map.removeLayer(traveledLine); traveledLine = null; }
  showView("trip");
}

async function arrive() {
  const trip = state.trip;
  if (!trip || trip.arrived) return;
  trip.arrived = true;
  const business = state.target;
  const distance = state.route.distance_m;

  stopTrip();
  clearRouteLines();
  // The player is now at the shop, so the next journey starts from here.
  state.start = [business.lat, business.lng];
  startMarker.setLatLng(state.start);

  let result = null;
  try {
    result = await api("/api/visits", {
      method: "POST",
      body: JSON.stringify({ player_id: state.player.id, business_id: business.id, mode: state.mode, distance_m: distance }),
    });
    await refreshPlayer();
  } catch (err) {
    toast(err.message);
  }

  state.target = null;
  showView("explore");
  loadBusinesses();
  openShop(business.id, result);
}

// ---------- Shop card and chat ----------

async function openShop(businessId, arrival = null) {
  let shop;
  try {
    shop = await api(`/api/businesses/${businessId}?player_id=${state.player?.id ?? ""}`);
  } catch (err) {
    return toast(err.message);
  }
  state.openShopId = businessId;
  state.chatCount = -1;

  $("shopArrivedBanner").classList.toggle("hidden", !arrival);
  if (arrival) {
    $("shopCoins").textContent = arrival.first_visit
      ? `You made it! +${arrival.coins_earned} coins and a new passport stamp`
      : `Welcome back! +${arrival.coins_earned} coins`;
  }

  $("shopName").textContent = `${iconFor(shop.category)} ${shop.name}`;
  $("shopMeta").textContent = `${shop.category} · ${shop.landmark}`;
  $("shopDescription").textContent = shop.description;
  $("shopContact").textContent = [shop.hours, shop.phone].filter(Boolean).join(" · ");

  $("shopServices").innerHTML = shop.services.length
    ? shop.services.map((s) => `<li><span>${esc(s.name)}</span><b>${s.price == null ? "Ask" : `K${Number(s.price).toLocaleString()}`}</b></li>`).join("")
    : '<li class="muted">No services listed yet.</li>';

  const promo = $("shopPromo");
  if (!shop.promo_text) {
    promo.classList.add("hidden");
  } else if (shop.visited && shop.promo_code) {
    promo.classList.remove("hidden");
    promo.innerHTML = `
      <div style="font-weight:700;">🔓 Deal unlocked</div>
      <div style="margin:4px 0;">${esc(shop.promo_text)}</div>
      <div class="muted">Show this code at the counter:</div>
      <div class="promo-code">${esc(shop.promo_code)}</div>`;
  } else {
    promo.classList.remove("hidden");
    promo.innerHTML = `
      <div style="font-weight:700;">🔒 Locked deal</div>
      <div style="margin-top:4px;">${esc(shop.promo_text)}</div>
      <div class="muted" style="margin-top:4px;">Travel here in ShopQuest to unlock the code.</div>`;
  }

  $("chatSection").classList.toggle("hidden", !shop.has_owner);
  $("chatUnavailable").classList.toggle("hidden", shop.has_owner);
  $("chatBox").innerHTML = "";
  $("shopModal").classList.remove("hidden");

  clearInterval(state.chatTimer);
  if (shop.has_owner && state.player) {
    await loadChat();
    state.chatTimer = setInterval(loadChat, CHAT_POLL_MS);
  }
}

async function loadChat() {
  if (!state.openShopId || !state.player) return;
  let messages;
  try {
    messages = await api(`/api/businesses/${state.openShopId}/messages?player_id=${state.player.id}`);
  } catch {
    return;
  }
  if (messages.length === state.chatCount) return;
  state.chatCount = messages.length;

  const box = $("chatBox");
  box.innerHTML = messages.length
    ? messages.map((m) => `
        <div class="bubble ${m.sender === "customer" ? "mine" : "theirs"}">
          ${esc(m.body)}<span class="time">${m.sender === "owner" ? "Owner · " : ""}${fmtTime(m.created_at)}</span>
        </div>`).join("")
    : '<p class="muted">No messages yet. Say hello to the owner!</p>';
  box.scrollTop = box.scrollHeight;
}

async function sendChat(event) {
  event.preventDefault();
  const input = $("chatInput");
  const body = input.value.trim();
  if (!body || !state.openShopId) return;
  try {
    await api(`/api/businesses/${state.openShopId}/messages`, {
      method: "POST",
      body: JSON.stringify({ player_id: state.player.id, body }),
    });
    input.value = "";
    await loadChat();
  } catch (err) {
    toast(err.message);
  }
}

function closeShop() {
  clearInterval(state.chatTimer);
  state.chatTimer = null;
  state.openShopId = null;
  $("shopModal").classList.add("hidden");
}

// ---------- Passport ----------

async function openPassport() {
  if (!state.player) return;
  await refreshPlayer();
  const stamps = state.player.stamps || [];
  $("passportSummary").textContent = `${stamps.length} businesses visited · ${state.player.coins} coins`;
  const list = $("passportList");
  if (!stamps.length) {
    list.innerHTML = '<p class="muted">No stamps yet. Pick a business and travel there to earn your first one.</p>';
  } else {
    list.innerHTML = "";
    for (const s of stamps) {
      const row = document.createElement("div");
      row.className = "result";
      row.innerHTML = `
        <div class="icon">${iconFor(s.category)}</div>
        <div>
          <div class="name">${esc(s.name)}</div>
          <div class="muted">${esc(s.landmark)}</div>
          <div class="stamp">Visited ${s.visits}×</div>
        </div>`;
      row.addEventListener("click", () => {
        $("passportModal").classList.add("hidden");
        openShop(s.business_id);
      });
      list.appendChild(row);
    }
  }
  $("passportModal").classList.remove("hidden");
}

// ---------- Wiring ----------

function bindEvents() {
  $("nameSaveBtn").addEventListener("click", createPlayer);
  $("nameInput").addEventListener("keydown", (e) => { if (e.key === "Enter") createPlayer(); });
  $("searchBtn").addEventListener("click", loadBusinesses);
  $("searchInput").addEventListener("keydown", (e) => { if (e.key === "Enter") loadBusinesses(); });
  $("gpsStartLink").addEventListener("click", useGpsForStart);
  $("backToSearch").addEventListener("click", () => {
    state.target = null;
    state.routeRequestId++;
    clearRouteLines();
    showView("explore");
    renderMarkers();
  });
  document.querySelectorAll(".avatar-choice").forEach((btn) => btn.addEventListener("click", () => setMode(btn.dataset.mode)));
  document.querySelectorAll("[data-play]").forEach((btn) => btn.addEventListener("click", () => setPlay(btn.dataset.play)));
  $("startTripBtn").addEventListener("click", startTrip);
  $("cancelTripBtn").addEventListener("click", cancelTrip);
  $("shopCloseBtn").addEventListener("click", closeShop);
  $("chatForm").addEventListener("submit", sendChat);
  $("passportBtn").addEventListener("click", openPassport);
  $("passportCloseBtn").addEventListener("click", () => $("passportModal").classList.add("hidden"));
}

window.addEventListener("DOMContentLoaded", async () => {
  initMap();
  bindEvents();
  await loadPlayer();
  await loadCategories();
  await loadBusinesses();
});
