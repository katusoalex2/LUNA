import { createModelViewer } from "./viewer.js";

const $ = (selector) => document.querySelector(selector);
const state = {
  token: localStorage.getItem("luna_token"),
  user: null,
  catalog: null,
  file: null,
  modelId: "",
  quote: null,
  selectedOrder: null,
  authMode: "login",
  revision: 0,
};
const viewer = createModelViewer($("#model-canvas"), $("#preview-status"));
let toastTimer;

function toast(message, error = false) {
  const element = $("#toast");
  element.textContent = message;
  element.classList.toggle("error", error);
  element.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { element.hidden = true; }, 6500);
}

async function api(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (state.token) headers.set("Authorization", `Bearer ${state.token}`);
  if (options.body && !(options.body instanceof FormData)) headers.set("Content-Type", "application/json");
  let response;
  try {
    response = await fetch(path, { ...options, headers });
  } catch {
    throw new Error("Cannot reach Luna. Please check your connection and try again.");
  }
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error("The server returned an unexpected response.");
  }
  if (!response.ok) {
    if (response.status === 401 && state.token && !path.startsWith("/auth/")) {
      clearSession();
      throw new Error("Your session has expired. Please sign in again.");
    }
    const detail = data.detail;
    throw new Error(typeof detail === "string" ? detail : "Please check your information and try again.");
  }
  return data;
}

function escapeText(value) {
  const element = document.createElement("span");
  element.textContent = String(value ?? "");
  return element.innerHTML.replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function money(value) {
  return `KES ${Number(value).toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function pretty(value) {
  return String(value || "").replaceAll("_", " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function date(value) {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString("en-KE", { dateStyle: "medium", timeStyle: "short" });
}

function setBusy(button, busy, text) {
  if (busy) {
    button.dataset.label = button.innerHTML;
    button.textContent = text;
  } else {
    button.innerHTML = button.dataset.label;
  }
  button.disabled = busy;
}

function invalidateQuote() {
  state.revision += 1;
  state.quote = null;
  $("#quote-result").hidden = true;
  $("#quote-empty").hidden = false;
  $("#checkout").hidden = true;
}

function clearSession() {
  state.token = null;
  state.user = null;
  state.modelId = "";
  state.selectedOrder = null;
  localStorage.removeItem("luna_token");
  $("#account-button").textContent = "Sign in";
  $("#saved-models").replaceChildren(new Option("Select a saved model", ""));
  $("#orders-list").innerHTML = '<div class="empty-state">Sign in or continue as a guest to see your orders.</div>';
  $("#order-detail").hidden = true;
  invalidateQuote();
}

function setAuthMode(mode) {
  state.authMode = mode;
  document.querySelectorAll("[data-auth]").forEach((tab) => tab.setAttribute("aria-selected", String(tab.dataset.auth === mode)));
  $("#auth-name-field").hidden = mode === "login";
  $("#auth-email-field").hidden = mode === "guest";
  $("#auth-password-field").hidden = mode === "guest";
  $("#auth-name").required = mode !== "login";
  $("#auth-email").required = mode !== "guest";
  $("#auth-password").required = mode !== "guest";
  $("#auth-password").minLength = mode === "register" ? 12 : 1;
  $("#auth-password").autocomplete = mode === "register" ? "new-password" : "current-password";
  $("#auth-submit").textContent = mode === "login" ? "Sign in ↗" : mode === "register" ? "Create account ↗" : "Continue as guest ↗";
  $("#auth-help").textContent = mode === "guest"
    ? "Guest access lasts up to seven days on this browser and cannot be recovered. Register for longer-term access."
    : mode === "register" ? "Your password must be at least 12 characters." : "";
  $("#auth-error").textContent = "";
}

function openAuth() {
  setAuthMode("login");
  if (!$("#auth-dialog").open) $("#auth-dialog").showModal();
}

async function updateSession() {
  state.user = await api("/me");
  $("#account-button").textContent = `Sign out (${state.user.name})`;
  await Promise.all([loadModels(), loadOrders()]);
}

$("#account-button").addEventListener("click", async () => {
  if (!state.user) {
    openAuth();
    return;
  }
  try {
    await api("/auth/logout", { method: "POST" });
    clearSession();
    toast("You've signed out.");
  } catch (error) {
    toast(error.message, true);
  }
});
$("#close-auth").addEventListener("click", () => $("#auth-dialog").close());
document.querySelectorAll("[data-auth]").forEach((tab) => tab.addEventListener("click", () => setAuthMode(tab.dataset.auth)));
$("#auth-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = $("#auth-submit");
  const mode = state.authMode;
  const body = mode === "guest" ? { name: $("#auth-name").value.trim() }
    : mode === "register" ? { name: $("#auth-name").value.trim(), email: $("#auth-email").value.trim(), password: $("#auth-password").value }
      : { email: $("#auth-email").value.trim(), password: $("#auth-password").value };
  $("#auth-error").textContent = "";
  setBusy(button, true, "Please wait…");
  try {
    const result = await api(`/auth/${mode}`, { method: "POST", body: JSON.stringify(body) });
    state.token = result.token;
    localStorage.setItem("luna_token", result.token);
    await updateSession();
    $("#auth-password").value = "";
    $("#auth-dialog").close();
    toast(mode === "guest" ? "Guest session started. Keep this browser to access your orders." : "Welcome to Luna.");
  } catch (error) {
    $("#auth-error").textContent = error.message;
  } finally {
    setBusy(button, false);
  }
});

async function loadCatalog() {
  const notice = $("#studio-notice");
  try {
    const catalog = await api("/catalog");
    state.catalog = catalog;
    const profiles = $("#profile");
    const delivery = $("#delivery");
    profiles.replaceChildren(new Option(catalog.profiles.length ? "Select a configuration" : "No configurations available", ""));
    catalog.profiles.forEach((item) => profiles.add(new Option(`${item.name} · ${item.material} · ${item.colour} · ${item.infill}%`, item.id)));
    delivery.replaceChildren(new Option(catalog.delivery_options.length ? "Select a delivery option" : "No delivery options available", ""));
    catalog.delivery_options.forEach((item) => delivery.add(new Option(`${item.name} · ${item.zone} · ${money(item.charge)}`, item.id)));
    if (!catalog.profiles.length || !catalog.delivery_options.length) {
      notice.textContent = "Print configurations or delivery options haven't been set up yet. Please contact Luna to discuss your project.";
      notice.hidden = false;
    } else {
      notice.hidden = true;
    }
  } catch (error) {
    notice.textContent = `We couldn't load available options: ${error.message}`;
    notice.hidden = false;
  }
}

async function loadModels() {
  const models = await api("/models");
  const select = $("#saved-models");
  select.replaceChildren(new Option("Select a saved model", ""));
  models.forEach((model) => select.add(new Option(model.filename, model.id)));
}

function chooseFile(file) {
  if (!file) return;
  if (!/\.(stl|obj|3mf)$/i.test(file.name)) {
    state.file = null;
    state.modelId = "";
    $("#model-file").value = "";
    $("#saved-models").value = "";
    $("#file-name").textContent = "No file selected";
    viewer.clear();
    $("#preview").hidden = true;
    invalidateQuote();
    toast("Please select an STL, OBJ or 3MF file.", true);
    return;
  }
  state.file = file;
  state.modelId = "";
  $("#saved-models").value = "";
  $("#file-name").textContent = `Selected: ${file.name}`;
  $("#preview").hidden = false;
  invalidateQuote();
  viewer.load(file).catch((error) => {
    $("#preview-status").textContent = `Preview unavailable: ${error.message}. You can still try uploading this file.`;
  });
}

$("#model-file").addEventListener("change", (event) => chooseFile(event.target.files[0]));
const dropZone = $(".upload-zone");
for (const name of ["dragenter", "dragover"]) dropZone.addEventListener(name, (event) => {
  event.preventDefault();
  dropZone.classList.add("dragging");
});
for (const name of ["dragleave", "drop"]) dropZone.addEventListener(name, (event) => {
  event.preventDefault();
  dropZone.classList.remove("dragging");
  if (name === "drop") chooseFile(event.dataTransfer.files[0]);
});
$("#saved-models").addEventListener("change", (event) => {
  state.modelId = event.target.value;
  state.file = null;
  $("#model-file").value = "";
  $("#file-name").textContent = state.modelId ? `Selected: ${event.target.selectedOptions[0].textContent}` : "No file selected";
  viewer.clear();
  $("#preview").hidden = true;
  invalidateQuote();
});
for (const selector of ["#profile", "#delivery"]) $(selector).addEventListener("change", () => {
  invalidateQuote();
  const profile = state.catalog?.profiles.find((item) => item.id === $("#profile").value);
  $("#profile-help").textContent = profile ? `${profile.material} · ${profile.colour} · ${profile.quality} · ${profile.infill}% infill` : "Each configuration includes its material, colour, quality and infill.";
  const delivery = state.catalog?.delivery_options.find((item) => item.id === $("#delivery").value);
  $("#delivery-help").textContent = delivery ? `Estimated timeframe: ${delivery.timeframe}. Please select the correct delivery zone.` : "";
});

$("#quote-button").addEventListener("click", async () => {
  if (!state.user) {
    openAuth();
    toast("Sign in or continue as a guest to request your quote.");
    return;
  }
  if ((!state.file && !state.modelId) || !$("#profile").value || !$("#delivery").value) {
    toast("Select a model, print configuration and delivery option first.", true);
    return;
  }
  const button = $("#quote-button");
  const revision = state.revision;
  const selectedFile = state.file;
  const profileId = $("#profile").value;
  const deliveryId = $("#delivery").value;
  setBusy(button, true, "Calculating your quote…");
  try {
    let modelId = state.modelId;
    if (!modelId) {
      const form = new FormData();
      form.append("file", selectedFile);
      const uploaded = await api("/models", { method: "POST", body: form });
      if (revision !== state.revision) return;
      modelId = uploaded.id;
      state.modelId = modelId;
      await loadModels();
      $("#saved-models").value = modelId;
    }
    const result = await api("/quotes", { method: "POST", body: JSON.stringify({ model_id: modelId, profile_id: profileId, delivery_id: deliveryId }) });
    if (revision !== state.revision) return;
    state.quote = result;
    renderQuote(result);
    toast("Your quote is ready.");
  } catch (error) {
    toast(error.message, true);
  } finally {
    setBusy(button, false);
  }
});

function renderQuote(quote) {
  const details = quote.details;
  const lines = [
    ["Material", details.material], ["Machine", details.machine], ["Electricity", details.electricity],
    ["Labour", details.labour], ["Quality", details.quality_charge], ["Finishing", details.finishing_charge],
    ["Delivery", details.delivery], ["Tax", details.tax], ["Rounding adjustment", details.rounding_adjustment],
  ];
  $("#quote-lines").innerHTML = lines.map(([label, amount]) => `<div class="quote-line"><span>${escapeText(label)}</span><span>${escapeText(money(amount))}</span></div>`).join("");
  $("#quote-total").textContent = money(details.total);
  $("#quote-deposit").textContent = money(details.deposit);
  $("#quote-remainder").textContent = `${money(details.remaining)} remaining before dispatch or collection.`;
  $("#quote-expiry").textContent = `Valid until ${date(quote.expires_at)}. Estimated ${details.estimates.grams} g of material and ${Math.ceil(details.estimates.seconds / 60)} minutes of print time.`;
  $("#quote-empty").hidden = true;
  $("#quote-result").hidden = false;
  $("#checkout").hidden = false;
}

$("#order-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!state.quote) return;
  const button = event.submitter;
  setBusy(button, true, "Placing your order…");
  try {
    const order = await api("/orders", { method: "POST", body: JSON.stringify({
      quote_id: state.quote.id, contact_phone: $("#order-phone").value.trim(),
      delivery_address: $("#order-address").value.trim(), notes: $("#order-notes").value.trim(),
    }) });
    invalidateQuote();
    $("#order-form").reset();
    await loadOrders();
    await showOrder(order.id);
    location.hash = "orders";
    toast(`Order ${order.tracking_number} placed. Request your deposit below.`);
  } catch (error) {
    toast(error.message, true);
  } finally {
    setBusy(button, false);
  }
});

async function loadOrders() {
  if (!state.user) return;
  const orders = await api("/orders");
  const list = $("#orders-list");
  if (!orders.length) {
    list.innerHTML = '<div class="empty-state">No projects yet. Your next great idea is just an upload away.</div>';
    return;
  }
  list.replaceChildren();
  orders.forEach((order) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "order-item";
    button.innerHTML = `<span><strong>${escapeText(order.tracking_number)}</strong><small>Placed ${escapeText(date(order.created_at))} · ${escapeText(money(order.total))}</small></span><span class="status-pill">${escapeText(pretty(order.status))} ↗</span>`;
    button.addEventListener("click", () => showOrder(order.id).catch((error) => toast(error.message, true)));
    list.append(button);
  });
}

async function showOrder(id) {
  const order = await api(`/orders/${encodeURIComponent(id)}`);
  state.selectedOrder = id;
  const detail = $("#order-detail");
  const paymentAllowed = order.balance > 0 && !["delivered", "rejected"].includes(order.status);
  const pending = order.payments.some((payment) => ["pending", "initiating", "unknown"].includes(payment.state));
  detail.innerHTML = `<div class="card-heading"><div><span class="card-index">YOUR PROJECT</span><h3>${escapeText(order.tracking_number)}</h3><p>${escapeText(pretty(order.status))}</p></div><span class="mini-tag">ORDER DETAILS</span></div>
    <div class="detail-grid"><div class="detail-stat">Total<strong>${escapeText(money(order.total))}</strong></div><div class="detail-stat">Paid<strong>${escapeText(money(order.paid))}</strong></div><div class="detail-stat">Remaining<strong>${escapeText(money(order.balance))}</strong></div></div>
    <ul class="timeline">${order.events.map((event) => `<li><strong>${escapeText(pretty(event.status))}</strong>${escapeText(event.message)}<br><small>${escapeText(date(event.created_at))}</small></li>`).join("")}</ul>
    ${order.payments.length ? `<h3>Payments</h3><div class="quote-lines">${order.payments.map((payment) => `<div class="quote-line"><span>${escapeText(pretty(payment.state))}${payment.receipt ? ` · ${escapeText(payment.receipt)}` : ""}</span><strong>${escapeText(money(payment.amount))}</strong></div>`).join("")}</div>` : ""}
    ${pending ? '<p class="notice">A payment is pending or requires reconciliation. Please refresh later or contact Luna before trying again.</p>' : ""}
    ${paymentAllowed && !pending ? `<form id="payment-form" class="payment-form"><div class="field"><label for="payment-phone">M-Pesa phone number</label><input id="payment-phone" type="tel" maxlength="20" required value="${escapeText(order.contact_phone)}"></div><button class="button button-dark" type="submit">Request M-Pesa payment ↗</button></form><p class="help-text">You'll receive an M-Pesa prompt. Payment is only confirmed after processing; refreshing this page will show updates.</p>` : ""}`;
  detail.hidden = false;
  const form = $("#payment-form");
  if (form) form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = event.submitter;
    setBusy(button, true, "Sending request…");
    try {
      const result = await api(`/orders/${encodeURIComponent(id)}/payments/mpesa`, { method: "POST", body: JSON.stringify({ phone: $("#payment-phone").value.trim() }) });
      toast(`M-Pesa request sent for ${money(result.amount)}. Check your phone.`);
      await showOrder(id);
    } catch (error) {
      toast(error.message, true);
      await showOrder(id).catch((refreshError) => toast(refreshError.message, true));
    } finally {
      setBusy(button, false);
    }
  });
}

$("#refresh-orders").addEventListener("click", async (event) => {
  if (!state.user) { openAuth(); return; }
  const button = event.currentTarget;
  setBusy(button, true, "Refreshing…");
  try {
    await loadOrders();
    if (state.selectedOrder) await showOrder(state.selectedOrder);
    toast("Orders refreshed.");
  } catch (error) {
    toast(error.message, true);
  } finally {
    setBusy(button, false);
  }
});

$("#contact-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = event.submitter;
  const status = $("#contact-status");
  status.textContent = "";
  setBusy(button, true, "Sending…");
  try {
    await api("/inquiries", { method: "POST", body: JSON.stringify({
      name: $("#contact-name").value.trim(), email: $("#contact-email").value.trim(),
      kind: $("#contact-kind").value, message: $("#contact-message").value.trim(),
    }) });
    event.target.reset();
    status.textContent = "Thanks for getting in touch. Your message has been received.";
  } catch (error) {
    status.textContent = error.message;
  } finally {
    setBusy(button, false);
  }
});

loadCatalog();
if (state.token) updateSession().catch((error) => toast(error.message, true));
