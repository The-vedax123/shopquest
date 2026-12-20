const DEFAULT_PIN = [-15.4167, 28.2833];
const INBOX_POLL_MS = 5000;
const DEFAULT_CATEGORIES = [
  "Barber & Salon", "Phone Repair", "Restaurant", "Solar & Electrical", "Pharmacy",
  "Hardware", "Tailor", "Auto Repair", "Grocery", "Printing",
];

const state = {
  token: localStorage.getItem("sq_owner_token"),
  pin: DEFAULT_PIN.slice(),
  activePlayerId: null,
  threadCount: -1,
  pollTimer: null,
};

let pinMap, pinMarker;

const $ = (id) => document.getElementById(id);

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function fmtTime(iso) {
  return new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

let toastTimer;
function toast(message) {
  const el = $("toast");
  el.textContent = message;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 3200);
}

async function api(path, options = {}) {
  const headers = { "Content-Type": "application/json", ...(options.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const response = await fetch(path, { ...options, headers });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && state.token) {
    logout(false);
  }
  if (!response.ok) {
    const detail = Array.isArray(data.detail) ? data.detail[0]?.msg : data.detail;
    throw new Error(detail || "Something went wrong");
  }
  return data;
}

// ---------- Auth ----------

function switchTab(tab) {
  document.querySelectorAll("[data-tab]").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  $("loginForm").classList.toggle("hidden", tab !== "login");
  $("registerForm").classList.toggle("hidden", tab !== "register");
}

async function handleAuth(path, payload) {
  try {
    const { token } = await api(path, { method: "POST", body: JSON.stringify(payload) });
    state.token = token;
    localStorage.setItem("sq_owner_token", token);
    await showDashboard();
  } catch (err) {
    toast(err.message);
  }
}

async function logout(callServer = true) {
  if (callServer && state.token) {
    await fetch("/api/owner/logout", { method: "POST", headers: { Authorization: `Bearer ${state.token}` } }).catch(() => {});
  }
  state.token = null;
  localStorage.removeItem("sq_owner_token");
  clearInterval(state.pollTimer);
  state.pollTimer = null;
  $("dashView").classList.add("hidden");
  $("logoutBtn").classList.add("hidden");
  $("ownerName").textContent = "";
  $("authView").classList.remove("hidden");
}

// ---------- Dashboard ----------

async function showDashboard() {
  let me;
  try {
    me = await api("/api/owner/me");
  } catch {
    return logout(false);
  }
  $("authView").classList.add("hidden");
  $("dashView").classList.remove("hidden");
  $("logoutBtn").classList.remove("hidden");
  $("ownerName").textContent = me.owner.name;

  if (!pinMap) initPinMap();
  setTimeout(() => pinMap.invalidateSize(), 100);

  renderStats(me.stats);
  fillBusinessForm(me.business);
  await loadCategories();

  clearInterval(state.pollTimer);
  if (me.business) {
    await loadConversations();
    state.pollTimer = setInterval(pollInbox, INBOX_POLL_MS);
  } else {
    $("convoList").innerHTML = '<p class="muted">Save your listing first, then customer messages will show up here.</p>';
  }
}

function renderStats(stats) {
  $("statVisits").textContent = stats.total_visits;
  $("statUnique").textContent = stats.unique_visitors;
  $("statUnread").textContent = stats.unread_messages;
}

async function loadCategories() {
  let categories = [];
  try {
    categories = await api("/api/categories");
  } catch {
    // Fall back to the defaults below.
  }
  const all = [...new Set([...DEFAULT_CATEGORIES, ...categories])].sort();
  $("categoryList").innerHTML = all.map((c) => `<option value="${esc(c)}"></option>`).join("");
}

function initPinMap() {
  pinMap = L.map("pinMap").setView(state.pin, 14);
  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: "&copy; OpenStreetMap contributors",
  }).addTo(pinMap);
  pinMarker = L.marker(state.pin, { draggable: true }).addTo(pinMap);
  pinMarker.on("dragend", () => {
    const ll = pinMarker.getLatLng();
    setPin([ll.lat, ll.lng]);
  });
  pinMap.on("click", (e) => setPin([e.latlng.lat, e.latlng.lng]));
}

function setPin(latlng, recenter = false) {
  state.pin = latlng;
  pinMarker.setLatLng(latlng);
  if (recenter) pinMap.setView(latlng, 15);
  $("pinLabel").textContent = `Pinned at ${latlng[0].toFixed(5)}, ${latlng[1].toFixed(5)}`;
}

function fillBusinessForm(business) {
  $("businessFormTitle").textContent = business ? "Your business listing" : "Create your business listing";
  $("bName").value = business?.name ?? "";
  $("bCategory").value = business?.category ?? "";
  $("bDescription").value = business?.description ?? "";
  $("bLandmark").value = business?.landmark ?? "";
  $("bPhone").value = business?.phone ?? "";
  $("bHours").value = business?.hours ?? "";
  $("bPromoText").value = business?.promo_text ?? "";
  $("bPromoCode").value = business?.promo_code ?? "";
  setPin(business ? [business.lat, business.lng] : DEFAULT_PIN.slice(), true);

  $("servicesEditor").innerHTML = "";
  const services = business?.services?.length ? business.services : [{ name: "", price: null }];
  services.forEach((s) => addServiceRow(s));
}

function addServiceRow(service = { name: "", price: null }) {
  const row = document.createElement("div");
  row.className = "service-row";
  row.innerHTML = `
    <input class="svc-name" maxlength="80" placeholder="Service name" value="${esc(service.name)}" />
    <input class="svc-price" type="number" min="0" step="any" placeholder="Price (K)" value="${service.price ?? ""}" />
    <button type="button" class="ghost small">✕</button>`;
  row.querySelector("button").addEventListener("click", () => row.remove());
  $("servicesEditor").appendChild(row);
}

async function saveBusiness(event) {
  event.preventDefault();
  const services = [...document.querySelectorAll(".service-row")]
    .map((row) => {
      const name = row.querySelector(".svc-name").value.trim();
      const priceRaw = row.querySelector(".svc-price").value.trim();
      return { name, price: priceRaw === "" ? null : Number(priceRaw) };
    })
    .filter((s) => s.name);

  const payload = {
    name: $("bName").value.trim(),
    category: $("bCategory").value.trim(),
    description: $("bDescription").value.trim(),
    landmark: $("bLandmark").value.trim(),
    phone: $("bPhone").value.trim(),
    hours: $("bHours").value.trim(),
    lat: state.pin[0],
    lng: state.pin[1],
    services,
    promo_text: $("bPromoText").value.trim(),
    promo_code: $("bPromoCode").value.trim(),
  };

  try {
    const me = await api("/api/owner/business", { method: "PUT", body: JSON.stringify(payload) });
    renderStats(me.stats);
    fillBusinessForm(me.business);
    toast("Listing saved. Players can now find you in ShopQuest.");
    if (!state.pollTimer) {
      await loadConversations();
      state.pollTimer = setInterval(pollInbox, INBOX_POLL_MS);
    }
  } catch (err) {
    toast(err.message);
  }
}

// ---------- Inbox ----------

async function loadConversations() {
  let conversations;
  try {
    conversations = await api("/api/owner/conversations");
  } catch {
    return;
  }
  const list = $("convoList");
  if (!conversations.length) {
    list.innerHTML = '<p class="muted">No messages yet. They\'ll appear here when players reach out.</p>';
    return;
  }
  list.innerHTML = "";
  for (const c of conversations) {
    const item = document.createElement("div");
    item.className = `convo${c.player_id === state.activePlayerId ? " active" : ""}`;
    item.innerHTML = `
      <div class="top">
        <span>${esc(c.player_name)}</span>
        ${c.unread ? `<span class="unread">${c.unread}</span>` : `<span class="muted">${fmtTime(c.last_at)}</span>`}
      </div>
      <div class="muted">${c.last_sender === "owner" ? "You: " : ""}${esc(c.last_body)}</div>`;
    item.addEventListener("click", () => openThread(c.player_id, c.player_name));
    list.appendChild(item);
  }
}

async function openThread(playerId, playerName) {
  state.activePlayerId = playerId;
  state.threadCount = -1;
  $("threadTitle").textContent = `Conversation with ${playerName}`;
  $("threadSection").classList.remove("hidden");
  await loadThread();
  await loadConversations();
  refreshStats();
}

async function loadThread() {
  if (!state.activePlayerId) return;
  let messages;
  try {
    messages = await api(`/api/owner/conversations/${state.activePlayerId}`);
  } catch {
    return;
  }
  if (messages.length === state.threadCount) return;
  state.threadCount = messages.length;
  const box = $("threadBox");
  box.innerHTML = messages.map((m) => `
    <div class="bubble ${m.sender === "owner" ? "mine" : "theirs"}">
      ${esc(m.body)}<span class="time">${fmtTime(m.created_at)}</span>
    </div>`).join("");
  box.scrollTop = box.scrollHeight;
}

async function sendReply(event) {
  event.preventDefault();
  const input = $("replyInput");
  const body = input.value.trim();
  if (!body || !state.activePlayerId) return;
  try {
    await api(`/api/owner/conversations/${state.activePlayerId}`, { method: "POST", body: JSON.stringify({ body }) });
    input.value = "";
    await loadThread();
    await loadConversations();
  } catch (err) {
    toast(err.message);
  }
}

async function refreshStats() {
  try {
    const me = await api("/api/owner/me");
    renderStats(me.stats);
  } catch {
    // Ignore; the next poll will retry.
  }
}

async function pollInbox() {
  if (!state.token) return;
  await loadConversations();
  await loadThread();
  await refreshStats();
}

// ---------- Wiring ----------

window.addEventListener("DOMContentLoaded", async () => {
  document.querySelectorAll("[data-tab]").forEach((b) => b.addEventListener("click", () => switchTab(b.dataset.tab)));
  $("loginForm").addEventListener("submit", (e) => {
    e.preventDefault();
    handleAuth("/api/owner/login", { email: $("loginEmail").value, password: $("loginPassword").value });
  });
  $("registerForm").addEventListener("submit", (e) => {
    e.preventDefault();
    handleAuth("/api/owner/register", {
      name: $("regName").value,
      email: $("regEmail").value,
      password: $("regPassword").value,
    });
  });
  $("logoutBtn").addEventListener("click", () => logout(true));
  $("addServiceBtn").addEventListener("click", () => addServiceRow());
  $("businessForm").addEventListener("submit", saveBusiness);
  $("replyForm").addEventListener("submit", sendReply);

  if (state.token) {
    await showDashboard();
  } else {
    $("authView").classList.remove("hidden");
  }
});
