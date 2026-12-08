/* Luna Dynamics – Invoice Generator
   Everything is stored in this browser's localStorage on this computer.
   Use History → "Back up all data" to keep a copy. */
(() => {
  "use strict";

  // ------------------------------------------------------------------ storage
  const KEY = { settings: "luna.settings.v1", history: "luna.history.v1", clients: "luna.clients.v1", draft: "luna.draft.v1" };
  const load = (k, fallback) => { try { const v = JSON.parse(localStorage.getItem(k)); return v ?? fallback; } catch { return fallback; } };
  const store = (k, v) => localStorage.setItem(k, JSON.stringify(v));

  // ------------------------------------------------------------------ defaults (taken from the Excel template)
  const DEFAULT_SETTINGS = {
    name: "LUNA DYNAMICS LTD",
    line2: "Luna Dynamics ltd.",
    email: "info.lunadynamics@gmail.com",
    tel: "+254 712 457453  / +254797344147",
    city: "Nairobi, Kenya 00100.",
    site: "www.afriOrbit.space",
    banner: "WWW.LUNADYNAMIC.COM",
    adminLabel: "Administrative cost",
    rate: 15,
    terms: "Due upon receipt",
    prefix: "INV",
    thanks: "Thank you for your business!",
    bank: [
      "Account Name: | Luna Dynamics Ltd.",
      "Accountnumber (IBAN): | 1130287586652",
      "Currency: | KES / (Account Accepts All currencies)",
      "Swift code: | EQBLKENA (for local transfer use  Equity paybill 247247)",
      "Bank code: | 068",
      "Branch Code: | 113",
      "SORT code: | 68-113",
      "Address: | 9th Floor, Equity Centre, Hospital Road, Upper Hill, Nairobi, Kenya",
      "P.O. Box 75104 - 00200, Nairobi, Kenya",
    ].join("\n"),
    tc: [
      "# Rights and Obligations",
      "1. The Buyer agrees to adhere to all payment terms and conditions.",
      "2. The Seller guarantees the product / service meets the agreed specifications and quality standards.",
      "# Force Majeure",
      "1. Neither party shall be liable for delays or failures due to unforeseen circumstances beyond their control (e.g., natural disasters, government actions, or labor strikes)",
      "# Import and Export Control",
      "1. The Buyer is responsible for ensuring compliance with local regulations.",
      "2. The Seller will provide necessary documentation to facilitate import/export processes, where necessary.",
      "# Incoterms (CPT - Carriage Paid To)",
      "1. The buyer covers transportation costs up to the designated destination.",
      "2. The Buyer assumes risk upon delivery to the carrier.",
      "# Other Shipping Methods",
      "1. Alternative shipping methods can be arranged upon request at additional cost.",
      "2. Express shipping, air freight, and sea freight options are available.",
      "# Confidentiality",
      "1. Both parties agree to keep any business-sensitive information confidential and not disclose it to third parties without consent.",
      "# Arbitration",
      "1. Any disputes shall be resolved amicably; if not, arbitration shall be conducted in a mutually agreed jurisdiction.",
      "# Other Conditions",
      "1. Any modifications or additional agreements must be in writing and signed by both parties.",
    ].join("\n"),
  };

  let settings = { ...DEFAULT_SETTINGS, ...load(KEY.settings, {}) };
  let history = load(KEY.history, []);   // [{...invoice, savedAt}]
  let clients = load(KEY.clients, []);   // [{name,address,country,contact,taxId}]
  let inv;                               // current invoice

  // ------------------------------------------------------------------ helpers
  const $ = (s, root = document) => root.querySelector(s);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const num = (v) => { const n = parseFloat(String(v ?? "").replace(/,/g, "")); return Number.isFinite(n) ? n : 0; };
  const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
  const pad = (n, w) => String(n).padStart(w, "0");
  const todayISO = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1, 2)}-${pad(d.getDate(), 2)}`; };
  const fmtDate = (iso) => {
    if (!iso) return "";
    const [y, m, d] = iso.split("-").map(Number);
    return new Date(y, m - 1, d).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
  };
  const money = (n, cur = inv.currency) => `${cur} ${round2(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const amount = (n) => round2(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const toast = (msg) => { const t = $("#toast"); t.textContent = msg; t.classList.add("show"); clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove("show"), 2200); };

  const blankItem = (desc = "", specs = "") => ({ qty: 1, desc, specs, other: "", price: "" });

  function nextNumber(dateISO = todayISO()) {
    const [y, m] = dateISO.split("-");
    const stem = `${settings.prefix}-${y}-${m}-`;
    let max = 0;
    for (const h of history) {
      if (h.number?.startsWith(stem)) max = Math.max(max, parseInt(h.number.slice(stem.length), 10) || 0);
    }
    return stem + pad(max + 1, 3);
  }

  function newInvoice() {
    const date = todayISO();
    return {
      id: crypto.randomUUID ? crypto.randomUUID() : String(Date.now()),
      number: nextNumber(date), date, taxId: "", currency: "KES",
      customer: { name: "", address: "", country: "", contact: "" },
      salesperson: "", job: "", terms: settings.terms, due: "",
      items: [blankItem()],
      rate: settings.rate, discount: "",
    };
  }

  function lineTotal(it) {
    const other = String(it.other ?? "").trim();
    const mult = other === "" ? 1 : num(other);
    return round2(num(it.qty) * num(it.price) * mult);
  }

  function totals(i = inv) {
    const sub = round2(i.items.reduce((s, it) => s + lineTotal(it), 0));
    const admin = round2(sub * num(i.rate) / 100);
    const disc = round2(num(i.discount));
    return { sub, admin, disc, total: round2(sub + admin - disc) };
  }

  // ------------------------------------------------------------------ form <-> state
  const FIELDS = {
    "#f-number": ["number"], "#f-date": ["date"], "#f-taxid": ["taxId"], "#f-currency": ["currency"],
    "#f-cust-name": ["customer", "name"], "#f-cust-address": ["customer", "address"],
    "#f-cust-country": ["customer", "country"], "#f-cust-contact": ["customer", "contact"],
    "#f-salesperson": ["salesperson"], "#f-job": ["job"], "#f-terms": ["terms"], "#f-due": ["due"],
    "#f-rate": ["rate"], "#f-discount": ["discount"],
  };
  const getPath = (o, p) => p.reduce((a, k) => a?.[k], o);
  const setPath = (o, p, v) => { const last = p[p.length - 1]; p.slice(0, -1).reduce((a, k) => a[k], o)[last] = v; };

  function fillForm() {
    for (const [sel, path] of Object.entries(FIELDS)) $(sel).value = getPath(inv, path) ?? "";
    renderItemsForm();
  }

  for (const [sel, path] of Object.entries(FIELDS)) {
    $(sel).addEventListener("input", (e) => {
      setPath(inv, path, e.target.value);
      if (sel === "#f-cust-name") maybeFillClient(e.target.value);
      update();
    });
  }

  function maybeFillClient(name) {
    const c = clients.find((c) => c.name.toLowerCase() === name.trim().toLowerCase());
    if (!c) return;
    inv.customer = { name: c.name, address: c.address || "", country: c.country || "", contact: c.contact || "" };
    if (c.taxId && !inv.taxId) inv.taxId = c.taxId;
    fillForm();
  }

  function renderClientList() {
    $("#client-list").innerHTML = clients.map((c) => `<option value="${esc(c.name)}">`).join("");
  }

  // ------------------------------------------------------------------ line items (form side)
  function renderItemsForm() {
    const box = $("#items");
    box.innerHTML = inv.items.map((it, i) => `
      <div class="item" data-i="${i}">
        <div class="item-head"><b>Item ${i + 1}</b>
          <span class="tools">
            <button data-act="up" title="Move up" ${i === 0 ? "disabled" : ""}>↑</button>
            <button data-act="down" title="Move down" ${i === inv.items.length - 1 ? "disabled" : ""}>↓</button>
            <button data-act="del" class="danger" title="Remove">Remove</button>
          </span>
        </div>
        <label>Description<input data-k="desc" value="${esc(it.desc)}"></label>
        <label>Specifics<textarea data-k="specs" rows="3">${esc(it.specs)}</textarea></label>
        <div class="grid4">
          <label>Qty<input data-k="qty" type="number" step="any" value="${esc(it.qty)}"></label>
          <label>Unit price<input data-k="price" type="number" step="any" value="${esc(it.price)}"></label>
          <label>Other unit<input data-k="other" value="${esc(it.other)}" placeholder="—"></label>
          <label>&nbsp;<input disabled class="lt" value="${esc(money(lineTotal(it)))}"></label>
        </div>
      </div>`).join("");
  }

  $("#items").addEventListener("input", (e) => {
    const card = e.target.closest(".item"); const k = e.target.dataset.k;
    if (!card || !k) return;
    const it = inv.items[+card.dataset.i];
    it[k] = e.target.value;
    $(".lt", card).value = money(lineTotal(it));
    update();
  });
  $("#items").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-act]"); if (!btn) return;
    const i = +btn.closest(".item").dataset.i; const a = btn.dataset.act;
    if (a === "del") { inv.items.splice(i, 1); if (!inv.items.length) inv.items.push(blankItem()); }
    if (a === "up" && i > 0) [inv.items[i - 1], inv.items[i]] = [inv.items[i], inv.items[i - 1]];
    if (a === "down" && i < inv.items.length - 1) [inv.items[i + 1], inv.items[i]] = [inv.items[i], inv.items[i + 1]];
    renderItemsForm(); update();
  });
  $("#btn-add-item").onclick = () => { inv.items.push(blankItem()); renderItemsForm(); update(); $("#items .item:last-child input").focus(); };
  $("#btn-add-misc").onclick = () => { inv.items.push(blankItem("Miscellaneous", "Miscellaneous costs")); renderItemsForm(); update(); };

  // ------------------------------------------------------------------ preview (the printable pages)
  function parseBank(text) {
    const rows = [];
    for (const raw of text.split("\n")) {
      const line = raw.trim(); if (!line) continue;
      if (line.includes("|")) { const [l, ...v] = line.split("|"); rows.push([l.trim(), v.join("|").trim()]); }
      else rows.push(["", line]);
    }
    return rows;
  }

  function parseTerms(text) {
    return text.split("\n").map((l) => l.trim()).filter(Boolean)
      .map((l) => l.startsWith("#") ? `<h3>${esc(l.replace(/^#+\s*/, ""))}</h3>` : `<p>${esc(l)}</p>`).join("");
  }

  const logo = (cls = "") => `<div class="logo-crop ${cls}"><img src="assets/logo.png" alt="Luna Dynamics"></div>`;

  function renderPreview() {
    const t = totals();
    const c = inv.customer;
    const shown = inv.items.filter((it) => it.desc || it.specs || num(it.price));
    const rows = (shown.length ? shown : [blankItem()]).map((it) => `
      <tr>
        <td class="qty">${esc(num(it.qty).toFixed(2))}</td>
        <td class="desc">${esc(it.desc)}</td>
        <td class="spec">${esc(it.specs)}</td>
        <td>${esc(it.other)}</td>
        <td class="money">${esc(amount(num(it.price)))}</td>
        <td class="money ltotal">${esc(amount(lineTotal(it)))}</td>
      </tr>`).join("");
    const discountRow = t.disc ? `
      <tr class="discount"><td></td><td>Discount</td><td></td><td></td><td></td><td class="money">- ${esc(money(t.disc))}</td></tr>` : "";
    const bank = parseBank(settings.bank).map(([l, v]) => `<dt>${esc(l)}</dt><dd>${esc(v)}</dd>`).join("");
    const rateTxt = `${+num(inv.rate).toFixed(2)}%`;

    $("#preview").innerHTML = `
      <div class="page p1">
        <div class="inv-top">${logo()}<div class="inv-title">Invoice</div></div>
        <div class="inv-company">
          <div>
            <div class="name">${esc(settings.name)}</div>
            <div class="muted">${esc(settings.line2)}<br>Email: ${esc(settings.email)}<br><span class="tel">Tel: ${esc(settings.tel)}</span></div>
          </div>
          <dl class="inv-meta">
            <dt>Date:</dt><dd>${esc(fmtDate(inv.date))}</dd>
            <dt>Invoice NO:</dt><dd>${esc(inv.number)}</dd>
            <dt>Customer TAX ID:</dt><dd>${esc(inv.taxId)}</dd>
          </dl>
        </div>
        <div class="inv-to">
          <div class="to">To:</div>
          <div class="lines">
            Customer name :&nbsp; ${esc(c.name)}<br>
            Address:&nbsp; ${esc(c.address).replace(/\n/g, ", ")}<br>
            Country:&nbsp; ${esc(c.country)}
            ${c.contact ? `<br>Contact:&nbsp; ${esc(c.contact)}` : ""}
          </div>
        </div>
        <table class="sales">
          <colgroup><col style="width:7%"><col style="width:26%"><col style="width:32%"><col style="width:35%"></colgroup>
          <tr><th>Salesperson</th><th>Job</th><th>Payment Terms</th><th>Due Date</th></tr>
          <tr><td>${esc(inv.salesperson)}</td><td>${esc(inv.job)}</td><td>${esc(inv.terms)}</td><td>${esc(fmtDate(inv.due))}</td></tr>
        </table>
        <table class="items">
          <colgroup><col class="c-qty"><col class="c-desc"><col class="c-spec"><col class="c-other"><col class="c-price"><col class="c-total"></colgroup>
          <thead><tr><th>Qty</th><th>Description</th><th>Specifics</th><th>Other unit</th><th>Unit Price(${esc(inv.currency.toLowerCase())})</th><th>Line Total</th></tr></thead>
          <tbody>
            ${rows}
            <tr class="filler"><td></td><td></td><td></td><td></td><td></td><td class="ltotal"></td></tr>
            <tr class="subtotal"><td colspan="5">Subtotal</td><td class="money">${esc(money(t.sub))}</td></tr>
            <tr class="admin"><td></td><td>${esc(settings.adminLabel)}</td><td colspan="3">Overhead costs for facilitation + Taxes ${esc(rateTxt)}</td><td class="money">${esc(money(t.admin))}</td></tr>
            ${discountRow}
            <tr class="grand"><td colspan="5" class="label">Total(${esc(inv.currency)})</td><td class="money">${esc(money(t.total))}</td></tr>
          </tbody>
        </table>
        <div class="payable">Make all payable to : <span>${esc(settings.name)}</span></div>
        <dl class="bank">${bank}</dl>
        <div class="foot">
          <b>${esc(settings.line2.replace(/\.$/, ""))}</b>
          <b>${esc(settings.city)}</b>
          <b>Email: ${esc(settings.email)}</b>
          <b>Tel: ${esc(settings.tel)}</b>
          <div class="thanks">${esc(settings.thanks)}</div>
          ${logo()}
        </div>
        <div class="spacer"></div>
        <div class="banner">${esc(settings.banner)}</div>
      </div>
      <div class="page p2">
        <div class="bar">${esc(settings.line2.replace(/\.$/, ""))}</div>
        ${logo()}
        <div class="terms">${parseTerms(settings.tc)}</div>
      </div>`;
    fitFiller();
  }

  // Stretch the blank item row so page 1 fills exactly one A4 sheet (like the Excel template).
  function fitFiller() {
    const page = $("#preview .p1"); const filler = $("#preview tr.filler td");
    if (!page || !filler) return;
    const zoom = $("#preview").style.zoom; $("#preview").style.zoom = 1;
    filler.style.height = "0px";
    const a4 = page.offsetWidth * 297 / 210;
    const spacer = $(".spacer", page).offsetHeight;
    filler.style.height = Math.max(0, Math.floor(spacer - 4)) + "px";
    if (page.offsetHeight > a4 + 1) filler.style.height = "0px";
    $("#preview").style.zoom = zoom;
  }

  function fitZoom() {
    const wrap = $("#preview-wrap"); const prev = $("#preview");
    const pageW = 210 * 96 / 25.4; // A4 width in CSS px
    prev.style.zoom = Math.min(1.25, (wrap.clientWidth - 48) / pageW).toFixed(3);
  }
  window.addEventListener("resize", fitZoom);

  function renderTotalsBox() {
    const t = totals();
    $("#t-sub").textContent = money(t.sub);
    $("#t-rate-label").textContent = `${settings.adminLabel} (${+num(inv.rate).toFixed(2)}%)`;
    $("#t-admin").textContent = money(t.admin);
    $("#t-disc").textContent = "- " + money(t.disc);
    $("#t-disc-row").style.display = t.disc ? "" : "none";
    $("#t-total").textContent = money(t.total);
  }

  let draftTimer;
  function update() {
    renderPreview();
    renderTotalsBox();
    clearTimeout(draftTimer);
    draftTimer = setTimeout(() => store(KEY.draft, inv), 300);
  }

  // ------------------------------------------------------------------ save / history
  function validate() {
    const problems = [];
    if (!inv.number.trim()) problems.push("invoice number");
    if (!inv.customer.name.trim()) problems.push("customer name");
    if (!inv.items.some((it) => it.desc || num(it.price))) problems.push("at least one line item");
    if (problems.length) { alert("Please fill in: " + problems.join(", ") + "."); return false; }
    const clash = history.find((h) => h.number === inv.number && h.id !== inv.id);
    if (clash && !confirm(`Invoice ${inv.number} already exists in history (client: ${clash.customer.name}).\nOverwrite it?`)) return false;
    if (clash) history = history.filter((h) => h !== clash);
    return true;
  }

  function saveInvoice(quiet) {
    if (!validate()) return false;
    const rec = { ...structuredClone(inv), total: totals().total, savedAt: new Date().toISOString() };
    const idx = history.findIndex((h) => h.id === inv.id);
    if (idx >= 0) history[idx] = rec; else history.unshift(rec);
    store(KEY.history, history);
    rememberClient();
    if (!quiet) toast(`Saved ${inv.number}`);
    return true;
  }

  function rememberClient() {
    const c = inv.customer; if (!c.name.trim()) return;
    const rec = { name: c.name.trim(), address: c.address, country: c.country, contact: c.contact, taxId: inv.taxId };
    const i = clients.findIndex((x) => x.name.toLowerCase() === rec.name.toLowerCase());
    if (i >= 0) clients[i] = rec; else clients.push(rec);
    clients.sort((a, b) => a.name.localeCompare(b.name));
    store(KEY.clients, clients); renderClientList();
  }

  function renderHistory() {
    const q = $("#history-search").value.trim().toLowerCase();
    const list = history.filter((h) => !q || h.number.toLowerCase().includes(q) || h.customer.name.toLowerCase().includes(q));
    $("#history-body").innerHTML = list.length ? list.map((h) => `
      <tr data-id="${esc(h.id)}">
        <td>${esc(h.number)}</td><td>${esc(fmtDate(h.date))}</td><td>${esc(h.customer.name)}</td>
        <td class="num">${esc(money(h.total, h.currency))}</td>
        <td><button data-h="open">Open</button> <button data-h="copy" title="New invoice with the same client and items">Duplicate</button> <button data-h="del" class="danger">Delete</button></td>
      </tr>`).join("") : `<tr><td colspan="5" class="empty">No saved invoices yet.</td></tr>`;
  }

  $("#history-search").addEventListener("input", renderHistory);
  $("#history-body").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-h]"); if (!b) return;
    const h = history.find((x) => x.id === b.closest("tr").dataset.id); if (!h) return;
    if (b.dataset.h === "open") { inv = structuredClone(h); delete inv.total; delete inv.savedAt; fillForm(); update(); $("#dlg-history").close(); toast(`Opened ${inv.number}`); }
    if (b.dataset.h === "copy") {
      const fresh = newInvoice();
      inv = { ...structuredClone(h), id: fresh.id, number: fresh.number, date: fresh.date, due: "" };
      delete inv.total; delete inv.savedAt;
      fillForm(); update(); $("#dlg-history").close(); toast(`Duplicated as ${inv.number}`);
    }
    if (b.dataset.h === "del" && confirm(`Delete invoice ${h.number} (${h.customer.name}) from history? This cannot be undone.`)) {
      history = history.filter((x) => x !== h); store(KEY.history, history); renderHistory();
    }
  });

  const download = (name, text, type) => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  $("#btn-export-csv").onclick = () => {
    const q = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const head = ["Invoice No", "Date", "Customer", "Country", "Tax ID", "Job", "Currency", "Subtotal", "Admin+Tax", "Discount", "Total"];
    const lines = history.map((h) => { const t = totals(h); return [h.number, h.date, h.customer.name, h.customer.country, h.taxId, h.job, h.currency, t.sub, t.admin, t.disc, t.total].map(q).join(","); });
    download(`luna-invoices-${todayISO()}.csv`, [head.map(q).join(","), ...lines].join("\r\n"), "text/csv");
  };
  $("#btn-backup").onclick = () => download(`luna-invoice-backup-${todayISO()}.json`, JSON.stringify({ settings, history, clients }, null, 2), "application/json");
  $("#backup-file").onchange = async (e) => {
    const f = e.target.files[0]; if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      if (!Array.isArray(data.history)) throw new Error("not a backup file");
      if (!confirm(`Restore ${data.history.length} invoices and ${data.clients?.length ?? 0} clients from this backup?\nThis replaces the history, clients and settings currently saved here.`)) return;
      history = data.history; clients = data.clients || []; settings = { ...DEFAULT_SETTINGS, ...(data.settings || {}) };
      store(KEY.history, history); store(KEY.clients, clients); store(KEY.settings, settings);
      renderClientList(); renderHistory(); update(); toast("Backup restored");
    } catch (err) { alert("Could not read that file: " + err.message); }
    e.target.value = "";
  };

  // ------------------------------------------------------------------ settings dialog
  const SET = { "#s-name": "name", "#s-line2": "line2", "#s-email": "email", "#s-tel": "tel", "#s-city": "city",
    "#s-banner": "banner", "#s-admin-label": "adminLabel", "#s-rate": "rate", "#s-terms": "terms", "#s-prefix": "prefix",
    "#s-thanks": "thanks", "#s-bank": "bank", "#s-tc": "tc" };
  const fillSettings = (s) => { for (const [sel, k] of Object.entries(SET)) $(sel).value = s[k]; };
  $("#btn-settings").onclick = () => { fillSettings(settings); $("#dlg-settings").showModal(); };
  $("#btn-settings-reset").onclick = () => fillSettings(DEFAULT_SETTINGS);
  $("#btn-settings-save").onclick = () => {
    for (const [sel, k] of Object.entries(SET)) settings[k] = $(sel).value;
    settings.rate = num(settings.rate);
    store(KEY.settings, settings); $("#dlg-settings").close(); update(); toast("Settings saved");
  };

  // ------------------------------------------------------------------ toolbar
  $("#btn-new").onclick = () => {
    if (!confirm("Start a new blank invoice? Unsaved changes to the current one will be lost.")) return;
    inv = newInvoice(); fillForm(); update();
  };
  $("#btn-save").onclick = () => saveInvoice(false);
  $("#btn-history").onclick = () => { $("#history-search").value = ""; renderHistory(); $("#dlg-history").showModal(); };
  document.querySelectorAll("[data-close]").forEach((b) => b.onclick = () => b.closest("dialog").close());

  $("#btn-pdf").onclick = () => {
    if (!saveInvoice(true)) return;
    const prevTitle = document.title;
    // The browser uses the page title as the PDF file name.
    document.title = `${inv.number} - ${inv.customer.name}`.replace(/[\\/:*?"<>|]+/g, " ").trim();
    window.addEventListener("afterprint", () => { document.title = prevTitle; }, { once: true });
    window.print();
  };

  // ------------------------------------------------------------------ start
  const draft = load(KEY.draft, null);
  inv = draft && draft.items ? draft : newInvoice();
  renderClientList();
  fillForm();
  fitZoom();
  update();
  // Logo loads async; re-fit the filler once images are in.
  window.addEventListener("load", fitFiller);
})();
