/* Luna Dynamics – Expense Claim Generator
 *
 * Two modes, same code:
 *  - LOCAL  (index.html opened from a folder): claims, receipts and signatures are stored in this
 *           browser (IndexedDB). Notification emails open as drafts in the mail app.
 *  - SERVER (served by the "Luna Expense Claims" WordPress plugin, which sets window.LUNA_EXP_CONFIG):
 *           claims live on the website, approvers / accounts get emailed links, and emails are sent
 *           automatically by the site.
 *
 * Workflow:  draft ──(claimant signs)──▶ pending ──(approver signs)──▶ approved ──(accounts signs)──▶ paid
 *                                          └──(approver rejects)──▶ rejected (editable, resubmit)
 */
(() => {
  "use strict";

  const CFG = window.LUNA_EXP_CONFIG || null;        // set by the WordPress plugin
  const SERVER = !!CFG;
  const REVIEW = CFG?.review || null;                // {token, claimId, role:"approver"|"accounts"} for emailed links
  document.body.classList.toggle("server", SERVER);
  document.body.classList.toggle("review", !!REVIEW);

  // ------------------------------------------------------------------ helpers
  const $ = (s, root = document) => root.querySelector(s);
  const $$ = (s, root = document) => [...root.querySelectorAll(s)];
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const num = (v) => { const n = parseFloat(String(v ?? "").replace(/,/g, "")); return Number.isFinite(n) ? n : 0; };
  const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
  const pad = (n, w) => String(n).padStart(w, "0");
  const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
  const todayISO = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1, 2)}-${pad(d.getDate(), 2)}`; };
  const parseISO = (iso) => { const [y, m, d] = String(iso).slice(0, 10).split("-").map(Number); return new Date(y, m - 1, d); };
  const fmtDate = (iso) => iso ? parseISO(iso).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" }) : "";
  const fmtShort = (iso) => iso ? parseISO(iso).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" }) : "";
  const fmtStamp = (iso) => iso ? new Date(iso).toLocaleString("en-GB", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
  const money = (n, cur = clm.currency) => `${cur} ${round2(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const amount = (n) => round2(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const isEmail = (s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(s || "").trim());
  const toast = (msg) => { const t = $("#toast"); t.textContent = msg; t.classList.add("show"); clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove("show"), 2600); };
  const busy = async (fn) => { $("#busy").classList.add("show"); try { return await fn(); } finally { $("#busy").classList.remove("show"); } };
  const fail = (err) => { console.error(err); alert(err?.message || String(err)); };

  const STATUS = {
    draft: "Draft", pending: "Awaiting approval", approved: "Approved – awaiting payment",
    paid: "Paid", rejected: "Returned for changes",
  };

  // ------------------------------------------------------------------ defaults
  const DEFAULT_SETTINGS = {
    name: "LUNA DYNAMICS LTD",
    line2: "Luna Dynamics ltd.",
    email: "info.lunadynamics@gmail.com",
    tel: "+254 712 457453  / +254797344147",
    city: "Nairobi, Kenya 00100.",
    banner: "WWW.LUNADYNAMIC.COM",
    prefix: "EXP",
    approver: "", approverEmail: "",
    accName: "Luna Dynamics Accounts", accEmail: "info.lunadynamics@gmail.com",
    notify: "info.lunadynamics@gmail.com",
    cats: ["Transport / Travel", "Fuel", "Accommodation", "Meals & Subsistence", "Materials & Components",
      "Equipment & Tools", "Printing & Stationery", "Airtime & Internet", "Shipping & Courier", "Fees & Licences", "Other"].join("\n"),
    declare: "I certify that the expenses listed above were incurred wholly and necessarily on company business, that the receipts attached are genuine, and that no part of this claim has been reimbursed before.",
  };

  // ------------------------------------------------------------------ storage: IndexedDB (local mode, and the draft in both modes)
  const idb = (() => {
    let dbp;
    const open = () => dbp ??= new Promise((res, rej) => {
      const r = indexedDB.open("luna-expense-claims", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("kv");
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    });
    const run = async (mode, fn) => {
      const db = await open();
      return new Promise((res, rej) => {
        const t = db.transaction("kv", mode); const req = fn(t.objectStore("kv"));
        t.oncomplete = () => res(req?.result); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error || new Error("Storage full?"));
      });
    };
    return {
      get: (k) => run("readonly", (s) => s.get(k)),
      set: (k, v) => run("readwrite", (s) => s.put(v, k)),
      del: (k) => run("readwrite", (s) => s.delete(k)),
    };
  })();

  const summary = (c) => ({ id: c.id, number: c.number, date: c.date, emp: { name: c.emp.name }, project: c.project,
    status: c.status, total: totals(c).total, currency: c.currency, updatedAt: new Date().toISOString() });

  // Local backend ---------------------------------------------------------------
  const localApi = {
    async boot() {
      return {
        settings: { ...DEFAULT_SETTINGS, ...((await idb.get("settings")) || {}) },
        people: (await idb.get("people")) || [], approvers: (await idb.get("approvers")) || [],
      };
    },
    async list() { return (await idb.get("index")) || []; },
    async get(id) { return idb.get("claim:" + id); },
    async save(c) {
      await idb.set("claim:" + c.id, c);
      const idx = (await idb.get("index")) || [];
      const i = idx.findIndex((x) => x.id === c.id); const s = summary(c);
      if (i >= 0) idx[i] = s; else idx.unshift(s);
      await idb.set("index", idx);
      return c;
    },
    async remove(id) { await idb.del("claim:" + id); await idb.set("index", ((await idb.get("index")) || []).filter((x) => x.id !== id)); },
    async act(c, action, p) {
      const next = transition(structuredClone(c), action, p);
      await this.save(next);
      localMail(next, action);
      return next;
    },
    saveSettings: (s) => idb.set("settings", s),
    saveLists: async (people, approvers) => { await idb.set("people", people); await idb.set("approvers", approvers); },
  };

  // Server backend (WordPress REST) ------------------------------------------
  const remoteApi = {
    async call(method, path, body) {
      const headers = { "Content-Type": "application/json", "X-WP-Nonce": CFG.nonce };
      if (REVIEW) headers["X-Luna-Token"] = REVIEW.token;
      // works with pretty permalinks (/wp-json/…/) and plain ones (?rest_route=/…/)
      const url = CFG.api + (CFG.api.includes("?") ? path.replace("?", "&") : path);
      const r = await fetch(url, { method, headers, credentials: "same-origin", body: body ? JSON.stringify(body) : undefined });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.message || `Server error ${r.status}`);
      return data;
    },
    boot() { return this.call("GET", "bootstrap" + (REVIEW ? "?claim=" + encodeURIComponent(REVIEW.claimId) : "")); },
    list() { return this.call("GET", "claims"); },
    get(id) { return this.call("GET", "claims/" + encodeURIComponent(id)); },
    save(c) { return this.call("POST", "claims", { claim: c }); },
    remove(id) { return this.call("DELETE", "claims/" + encodeURIComponent(id)); },
    act(c, action, p) { return this.call("POST", `claims/${encodeURIComponent(c.id)}/${action}`, p); },
    saveSettings(s) { return this.call("POST", "settings", { settings: s }); },
    saveLists(people, approvers) { return this.call("POST", "lists", { people, approvers }); },
  };

  const api = SERVER ? remoteApi : localApi;

  // ------------------------------------------------------------------ workflow (the server runs the same rules in PHP)
  function transition(c, action, p = {}) {
    const now = new Date().toISOString();
    c.log ||= []; c.sigs ||= {};
    const need = (...st) => { if (!st.includes(c.status)) throw new Error(`This claim is “${STATUS[c.status]}”, so it can't be ${action === "pay" ? "paid" : action + "ed"} now.`); };
    const sig = () => { if (!String(p.sig || "").startsWith("data:image/")) throw new Error("A signature is required."); return p.sig; };
    switch (action) {
      case "submit":
        need("draft", "rejected");
        c.sigs = { claimant: { img: sig(), name: c.emp.name, at: now } };
        c.status = "pending"; c.rejectNote = "";
        c.log.push({ at: now, who: c.emp.name, text: `Signed and submitted to ${c.approver.name || c.approver.email} for approval` });
        break;
      case "withdraw":
        need("pending");
        c.sigs = {}; c.status = "draft";
        c.log.push({ at: now, who: c.emp.name, text: "Withdrew the claim to edit it" });
        break;
      case "approve":
        need("pending");
        c.sigs.approver = { img: sig(), name: c.approver.name, at: now };
        c.status = "approved";
        c.log.push({ at: now, who: c.approver.name, text: "Approved and signed" + (p.note ? ` – “${p.note}”` : "") });
        break;
      case "reject":
        need("pending");
        if (!String(p.note || "").trim()) throw new Error("Please give a reason.");
        c.sigs = {}; c.status = "rejected"; c.rejectNote = p.note.trim();
        c.log.push({ at: now, who: c.approver.name, text: `Returned for changes – “${c.rejectNote}”` });
        break;
      case "pay":
        need("approved");
        c.sigs.accounts = { img: sig(), name: c.accounts.name, at: now };
        c.status = "paid"; c.payRef = String(p.payRef || "").trim();
        c.log.push({ at: now, who: c.accounts.name, text: "Signed and confirmed payment" + (c.payRef ? ` (ref ${c.payRef})` : "") });
        break;
      default: throw new Error("Unknown action " + action);
    }
    return c;
  }

  function summaryText(c) {
    const t = totals(c);
    const lines = c.items.filter((it) => it.desc || num(it.price)).map((it, i) =>
      `${i + 1}. ${fmtShort(it.date)} | ${it.cat} | ${it.desc.replace(/\n/g, " ")} | rcpt ${it.receipt || "-"} | ${money(lineTotal(it), c.currency)}`);
    return [
      `Claim: ${c.number}  (${fmtDate(c.date)})`,
      `Claimant: ${c.emp.name}${c.emp.id ? " – " + c.emp.id : ""}${c.emp.dept ? ", " + c.emp.dept : ""}`,
      c.project ? `Project: ${c.project}` : "", c.purpose ? `Purpose: ${c.purpose}` : "",
      "", ...lines, "",
      `Total expenses: ${money(t.sub, c.currency)}`,
      t.adv ? `Less advance: ${money(t.adv, c.currency)}` : "",
      `${t.total < 0 ? "Refund due to company" : "Amount due to claimant"}: ${money(Math.abs(t.total), c.currency)}`,
      `Pay to: ${c.emp.pay || "-"}`,
      "", "Signatures:",
      ...["claimant", "approver", "accounts"].filter((k) => c.sigs?.[k]).map((k) => `  ${k}: ${c.sigs[k].name} – ${fmtStamp(c.sigs[k].at)}`),
      c.payRef ? `Payment ref: ${c.payRef}` : "",
    ].filter((l, i, a) => l !== "" || a[i - 1] !== "").join("\n");
  }

  // Local mode cannot send mail itself, so it opens a ready-written draft in the mail app.
  function localMail(c, action) {
    const notify = settings.notify;
    const m = {
      submit: { to: [c.approver.email], cc: [c.emp.email], subj: `Expense claim ${c.number} from ${c.emp.name} needs your approval`,
        intro: `Hello ${c.approver.name || ""},\n\n${c.emp.name} has signed and submitted the expense claim below for your approval.` },
      approve: { to: [c.accounts.email], cc: [c.emp.email], subj: `Expense claim ${c.number} approved – ready for payment`,
        intro: `Hello ${c.accounts.name},\n\nExpense claim ${c.number} has been approved by ${c.approver.name} and is ready for payment.` },
      reject: { to: [c.emp.email], cc: [], subj: `Expense claim ${c.number} returned for changes`,
        intro: `Hello ${c.emp.name},\n\n${c.approver.name} returned your expense claim: “${c.rejectNote}”. Please update it and submit again.` },
      pay: { to: [c.emp.email, c.approver.email, notify], cc: [c.accounts.email], subj: `Expense claim ${c.number} – payment processing summary`,
        intro: `Expense claim ${c.number} has been approved and signed by accounts. Summary for payment processing:` },
    }[action];
    if (!m) return;
    const to = [...new Set(m.to.filter(isEmail))]; const cc = [...new Set(m.cc.filter(isEmail))].filter((e) => !to.includes(e));
    if (!to.length) return;
    const body = `${m.intro}\n\n${summaryText(c)}\n\n(Attach the PDF of the claim from “Download PDF”.)\n\nLuna Dynamics expense claims`;
    location.href = `mailto:${to.join(",")}?${cc.length ? "cc=" + encodeURIComponent(cc.join(",")) + "&" : ""}subject=${encodeURIComponent(m.subj)}&body=${encodeURIComponent(body)}`;
  }

  // ------------------------------------------------------------------ state
  let settings = { ...DEFAULT_SETTINGS };
  let index = [];          // claim summaries (history)
  let people = [];         // claimants  [{name,id,role,dept,contact,email,pay}]
  let approvers = [];      // [{name,email}]
  let clm;                 // the open claim
  const categories = () => settings.cats.split("\n").map((s) => s.trim()).filter(Boolean);
  const blankItem = () => ({ date: todayISO(), cat: categories()[0] || "", desc: "", receipt: "", qty: 1, price: "", receipts: [] });
  const editable = () => !REVIEW && ["draft", "rejected"].includes(clm.status);

  function nextNumber(dateISO = todayISO()) {
    const [y, m] = dateISO.split("-");
    const stem = `${settings.prefix}-${y}-${m}-`;
    let max = 0;
    for (const h of index) if (h.number?.startsWith(stem)) max = Math.max(max, parseInt(h.number.slice(stem.length), 10) || 0);
    return stem + pad(max + 1, 3);
  }

  function newClaim() {
    const date = todayISO();
    const me = SERVER && CFG.user ? people.find((p) => p.email && p.email.toLowerCase() === CFG.user.email.toLowerCase()) : null;
    return {
      id: uid(), number: nextNumber(date), date, from: "", to: "", project: "", currency: "KES", purpose: "",
      emp: me ? { ...me } : { name: SERVER ? CFG.user?.name || "" : "", id: "", role: "", dept: "", contact: "", email: SERVER ? CFG.user?.email || "" : "", pay: "" },
      items: [blankItem()], advance: "",
      approver: { name: settings.approver, email: settings.approverEmail },
      accounts: { name: settings.accName, email: settings.accEmail },
      status: "draft", sigs: {}, log: [], payRef: "", rejectNote: "",
    };
  }

  // older saved claims → current shape
  function normalize(c) {
    c.status ||= "draft"; c.log ||= [];
    if (!c.sigs || Array.isArray(c.sigs)) c.sigs = {};   // PHP sends an empty object as []
    c.approver ||= { name: c.approver || "", email: "" };
    if (typeof c.approver === "string") c.approver = { name: c.approver, email: "" };
    c.accounts ||= { name: settings.accName, email: settings.accEmail };
    c.emp.email ??= "";
    for (const it of c.items) it.receipts ||= [];
    return c;
  }

  const lineTotal = (it) => round2(num(it.qty === "" ? 1 : it.qty) * num(it.price));
  function totals(c = clm) {
    const sub = round2(c.items.reduce((s, it) => s + lineTotal(it), 0));
    const adv = round2(num(c.advance));
    return { sub, adv, total: round2(sub - adv) };
  }

  // ------------------------------------------------------------------ form <-> state
  const FIELDS = {
    "#f-number": ["number"], "#f-date": ["date"], "#f-from": ["from"], "#f-to": ["to"],
    "#f-project": ["project"], "#f-currency": ["currency"], "#f-purpose": ["purpose"],
    "#f-emp-name": ["emp", "name"], "#f-emp-id": ["emp", "id"], "#f-emp-role": ["emp", "role"],
    "#f-emp-dept": ["emp", "dept"], "#f-emp-contact": ["emp", "contact"], "#f-emp-email": ["emp", "email"], "#f-emp-pay": ["emp", "pay"],
    "#f-advance": ["advance"],
    "#f-appr-name": ["approver", "name"], "#f-appr-email": ["approver", "email"],
    "#f-acc-name": ["accounts", "name"], "#f-acc-email": ["accounts", "email"],
  };
  const getPath = (o, p) => p.reduce((a, k) => a?.[k], o);
  const setPath = (o, p, v) => { const last = p[p.length - 1]; p.slice(0, -1).reduce((a, k) => a[k], o)[last] = v; };

  function fillForm() {
    for (const [sel, path] of Object.entries(FIELDS)) $(sel).value = getPath(clm, path) ?? "";
    renderItemsForm();
    renderLock();
  }

  for (const [sel, path] of Object.entries(FIELDS)) {
    $(sel).addEventListener("input", (e) => {
      setPath(clm, path, e.target.value);
      if (sel === "#f-emp-name") maybeFillPerson(e.target.value);
      if (sel === "#f-appr-name") maybeFillApprover(e.target.value);
      update();
    });
  }

  function maybeFillPerson(name) {
    const p = people.find((p) => p.name.toLowerCase() === name.trim().toLowerCase());
    if (!p) return;
    clm.emp = { name: p.name, id: p.id || "", role: p.role || "", dept: p.dept || "", contact: p.contact || "", email: p.email || "", pay: p.pay || "" };
    fillForm();
  }
  function maybeFillApprover(name) {
    const a = approvers.find((a) => a.name.toLowerCase() === name.trim().toLowerCase());
    if (a) { clm.approver = { ...a }; $("#f-appr-email").value = a.email; }
  }

  function renderLists() {
    $("#emp-list").innerHTML = people.map((p) => `<option value="${esc(p.name)}">`).join("");
    $("#appr-list").innerHTML = approvers.map((a) => `<option value="${esc(a.name)}">${esc(a.email)}</option>`).join("");
  }

  function renderLock() {
    const ed = editable();
    $("#edit-area").disabled = !ed;
    const note = $("#lock-note");
    let html = "";
    if (REVIEW) html = REVIEW.role === "accounts"
      ? "<b>Payment step.</b> Check the claim and receipts, then sign below to confirm payment."
      : "<b>Approval requested.</b> Check the claim and receipts, then approve or return it below.";
    else if (clm.status === "rejected") html = `<b>Returned for changes:</b> “${esc(clm.rejectNote)}”<br>Edit the claim, then sign and submit it again.`;
    else if (!ed) html = `This claim is <b>${esc(STATUS[clm.status])}</b> and locked for editing.` +
      (clm.status === "pending" ? " To change it, use “Withdraw to edit” below." : "");
    note.innerHTML = html; note.classList.toggle("show", !!html);
    const chip = $("#status-chip"); chip.textContent = clm.status === "draft" ? "" : STATUS[clm.status];
    chip.className = "chip " + clm.status;
  }

  // ------------------------------------------------------------------ expense lines (form side)
  function renderItemsForm() {
    const cats = categories();
    $("#items").innerHTML = clm.items.map((it, i) => {
      const opts = (cats.includes(it.cat) || !it.cat ? cats : [it.cat, ...cats])
        .map((c) => `<option ${c === it.cat ? "selected" : ""}>${esc(c)}</option>`).join("");
      const chips = it.receipts.map((r, j) => `<span class="rcpt-chip" title="${esc(r.name)} – ${r.pages.length} page(s)"><span>📎 ${esc(r.name)}${r.pages.length > 1 ? ` (${r.pages.length} pp)` : ""}</span><button type="button" data-act="rdel" data-j="${j}" title="Remove receipt">×</button></span>`).join("");
      return `
      <div class="item" data-i="${i}">
        <div class="item-head"><b>Expense ${i + 1}</b>
          <span class="tools">
            <button type="button" data-act="up" title="Move up" ${i === 0 ? "disabled" : ""}>↑</button>
            <button type="button" data-act="down" title="Move down" ${i === clm.items.length - 1 ? "disabled" : ""}>↓</button>
            <button type="button" data-act="dup" title="Copy this line">Copy</button>
            <button type="button" data-act="del" class="danger" title="Remove">Remove</button>
          </span>
        </div>
        <div class="grid2b">
          <label>Category<select data-k="cat">${opts}</select></label>
          <label>Date<input data-k="date" type="date" value="${esc(it.date)}"></label>
        </div>
        <label>Description<textarea data-k="desc" rows="2" placeholder="e.g. Taxi Westlands → JKIA, client meeting">${esc(it.desc)}</textarea></label>
        <div class="grid4">
          <label>Qty<input data-k="qty" type="number" step="any" value="${esc(it.qty)}"></label>
          <label>Unit cost<input data-k="price" type="number" step="any" value="${esc(it.price)}"></label>
          <label>Receipt no.<input data-k="receipt" value="${esc(it.receipt)}" placeholder="—"></label>
          <label>&nbsp;<input disabled class="lt" value="${esc(money(lineTotal(it)))}"></label>
        </div>
        <div class="rcpts">${chips}
          <label class="filebtn">📎 Attach receipt<input type="file" data-act="rfile" accept="image/*,application/pdf,.pdf" multiple></label>
        </div>
      </div>`;
    }).join("");
  }

  $("#items").addEventListener("input", (e) => {
    const card = e.target.closest(".item"); const k = e.target.dataset.k;
    if (!card || !k) return;
    const it = clm.items[+card.dataset.i];
    it[k] = e.target.value;
    $(".lt", card).value = money(lineTotal(it));
    update();
  });
  $("#items").addEventListener("change", async (e) => {
    if (e.target.dataset.act !== "rfile") return;
    const i = +e.target.closest(".item").dataset.i; const files = [...e.target.files]; e.target.value = "";
    if (!files.length) return;
    try {
      await busy(async () => { for (const f of files) clm.items[i].receipts.push(await readReceipt(f)); });
      renderItemsForm(); update(true); toast(files.length > 1 ? `${files.length} receipts attached` : "Receipt attached");
    } catch (err) { renderItemsForm(); update(true); fail(err); }
  });
  $("#items").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-act]"); if (!btn) return;
    const i = +btn.closest(".item").dataset.i; const a = btn.dataset.act;
    if (a === "rdel") { const r = clm.items[i].receipts[+btn.dataset.j]; if (!confirm(`Remove receipt “${r.name}”?`)) return; clm.items[i].receipts.splice(+btn.dataset.j, 1); }
    if (a === "del") {
      if (clm.items[i].receipts.length && !confirm("Remove this expense and its attached receipts?")) return;
      clm.items.splice(i, 1); if (!clm.items.length) clm.items.push(blankItem());
    }
    if (a === "dup") clm.items.splice(i + 1, 0, { ...structuredClone(clm.items[i]), receipt: "", receipts: [] });
    if (a === "up" && i > 0) [clm.items[i - 1], clm.items[i]] = [clm.items[i], clm.items[i - 1]];
    if (a === "down" && i < clm.items.length - 1) [clm.items[i + 1], clm.items[i]] = [clm.items[i], clm.items[i + 1]];
    renderItemsForm(); update(true);
  });
  $("#btn-add-item").onclick = () => {
    const last = clm.items[clm.items.length - 1];
    clm.items.push({ ...blankItem(), date: last?.date || todayISO(), cat: last?.cat || categories()[0] || "" });
    renderItemsForm(); update(); $("#items .item:last-child textarea").focus();
  };

  // ------------------------------------------------------------------ receipts: images and PDFs → page images
  const loadImage = (src) => new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = () => rej(new Error("That image could not be read. Use JPG or PNG (iPhone HEIC photos: export as JPG first).")); im.src = src; });
  const fileToDataURL = (f) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(r.error); r.readAsDataURL(f); });

  // Downscale to a sensible print size and JPEG-compress, so claims stay small enough to store and email.
  function canvasToJpeg(src, w, h, maxSide = 1700, quality = 0.78) {
    const k = Math.min(1, maxSide / Math.max(w, h));
    const c = document.createElement("canvas"); c.width = Math.round(w * k); c.height = Math.round(h * k);
    const g = c.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height); g.drawImage(src, 0, 0, c.width, c.height);
    return c.toDataURL("image/jpeg", quality);
  }

  let pdfjsReady;
  function loadPdfJs() {
    const base = CFG?.vendor || "assets/vendor/";
    const add = (src) => new Promise((res, rej) => { const s = document.createElement("script"); s.src = src; s.onload = res; s.onerror = () => rej(new Error("Could not load the PDF reader (" + src + ").")); document.head.appendChild(s); });
    // Loading the worker as a plain script lets PDF.js run without a Web Worker, which also works from file://.
    return pdfjsReady ??= add(base + "pdf.min.js").then(() => add(base + "pdf.worker.min.js")).then(() => {
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = base + "pdf.worker.min.js";
      return window.pdfjsLib;
    }).catch((e) => { pdfjsReady = null; throw e; });
  }

  async function readReceipt(file) {
    const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name);
    const pages = [];
    if (isPdf) {
      const pdfjs = await loadPdfJs();
      const doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
      if (doc.numPages > 20) throw new Error(`${file.name} has ${doc.numPages} pages – attach only the receipt pages (max 20).`);
      for (let n = 1; n <= doc.numPages; n++) {
        const page = await doc.getPage(n);
        const base = page.getViewport({ scale: 1 });
        const vp = page.getViewport({ scale: Math.min(2.5, 1700 / Math.max(base.width, base.height)) });
        const c = document.createElement("canvas"); c.width = vp.width; c.height = vp.height;
        const g = c.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height);
        await page.render({ canvasContext: g, viewport: vp }).promise;
        pages.push(canvasToJpeg(c, c.width, c.height));
      }
    } else if (file.type.startsWith("image/") || /\.(jpe?g|png|webp|gif|bmp)$/i.test(file.name)) {
      const im = await loadImage(await fileToDataURL(file));
      pages.push(canvasToJpeg(im, im.naturalWidth, im.naturalHeight));
    } else {
      throw new Error(`${file.name}: only images (JPG, PNG…) and PDF files can be attached.`);
    }
    return { id: uid(), name: file.name, pages };
  }

  // ------------------------------------------------------------------ signatures: upload + automatic background removal
  /* Estimates the paper brightness around every pixel (a large box blur via an integral image), so shadows and
     uneven lighting from phone photos become transparent and only the ink is kept. Then crops to the ink. */
  function cleanSignature(img, strength = 50) {
    const k = Math.min(1, 1400 / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.max(1, Math.round(img.naturalWidth * k)), h = Math.max(1, Math.round(img.naturalHeight * k));
    const c = document.createElement("canvas"); c.width = w; c.height = h;
    const g = c.getContext("2d", { willReadFrequently: true });
    g.fillStyle = "#fff"; g.fillRect(0, 0, w, h); g.drawImage(img, 0, 0, w, h);
    const d = g.getImageData(0, 0, w, h); const px = d.data;
    const L = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) L[i] = 0.299 * px[i * 4] + 0.587 * px[i * 4 + 1] + 0.114 * px[i * 4 + 2];
    // integral image for fast local means
    const I = new Float64Array((w + 1) * (h + 1));
    for (let y = 0; y < h; y++) { let row = 0; for (let x = 0; x < w; x++) { row += L[y * w + x]; I[(y + 1) * (w + 1) + x + 1] = I[y * (w + 1) + x + 1] + row; } }
    const r = Math.max(12, Math.round(Math.max(w, h) / 25));
    const lo = 10 + (100 - strength) * 0.35, hi = lo + 45;   // higher strength → only darker strokes survive
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let y = 0; y < h; y++) {
      const ya = Math.max(0, y - r), yb = Math.min(h, y + r + 1);
      for (let x = 0; x < w; x++) {
        const xa = Math.max(0, x - r), xb = Math.min(w, x + r + 1);
        const sum = I[yb * (w + 1) + xb] - I[ya * (w + 1) + xb] - I[yb * (w + 1) + xa] + I[ya * (w + 1) + xa];
        const bg = Math.max(sum / ((xb - xa) * (yb - ya)), L[y * w + x]);
        const ink = bg - L[y * w + x];
        const a = Math.max(0, Math.min(1, (ink - lo) / (hi - lo)));
        const o = (y * w + x) * 4;
        // keep the pen's hue (blue / black) but deepen it so it prints crisply
        px[o] = px[o] * 0.55; px[o + 1] = px[o + 1] * 0.55; px[o + 2] = Math.min(255, px[o + 2] * 0.7);
        px[o + 3] = Math.round(a * 255);
        if (a > 0.35) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      }
    }
    if (x1 < 0) return null;
    g.putImageData(d, 0, 0);
    const padPx = 10; x0 = Math.max(0, x0 - padPx); y0 = Math.max(0, y0 - padPx); x1 = Math.min(w - 1, x1 + padPx); y1 = Math.min(h - 1, y1 + padPx);
    const cw = x1 - x0 + 1, ch = y1 - y0 + 1; const s = Math.min(1, 700 / cw, 260 / ch);
    const out = document.createElement("canvas"); out.width = Math.round(cw * s); out.height = Math.round(ch * s);
    out.getContext("2d").drawImage(c, x0, y0, cw, ch, 0, 0, out.width, out.height);
    return out.toDataURL("image/png");
  }

  /** Opens the sign dialog. Resolves {sig, ...extra field values} or null if cancelled. */
  function askSignature({ title, hint, extra = "", button = "Sign" }) {
    const dlg = $("#dlg-sign");
    $("#sign-title").textContent = title;
    $("#sign-hint").textContent = hint || "Choose a scan or photo of your signature on plain white paper. The background is removed automatically.";
    $("#sign-extra").innerHTML = extra;
    $("#sig-ok").textContent = button;
    let source = null, result = null;
    const prev = $("#sig-preview"), ok = $("#sig-ok"), empty = $("#sig-empty");
    prev.removeAttribute("src"); ok.disabled = true; empty.style.display = ""; $("#sig-strength").value = 50;
    const redo = () => {
      if (!source) return;
      result = cleanSignature(source, +$("#sig-strength").value);
      if (result) { prev.src = result; empty.style.display = "none"; ok.disabled = false; }
      else { prev.removeAttribute("src"); empty.textContent = "No ink found – try a lower clean-up strength or a clearer photo."; empty.style.display = ""; ok.disabled = true; }
    };
    $("#sig-strength").oninput = redo;
    $("#sig-file").onchange = async (e) => {
      const f = e.target.files[0]; e.target.value = ""; if (!f) return;
      try { source = await loadImage(await fileToDataURL(f)); redo(); } catch (err) { fail(err); }
    };
    return new Promise((resolve) => {
      ok.onclick = () => {
        const vals = Object.fromEntries($$("#sign-extra [name]").map((el) => [el.name, el.value]));
        for (const el of $$("#sign-extra [required]")) if (!el.value.trim()) { el.focus(); return alert("Please fill in: " + el.dataset.label); }
        dlg.close(); resolve({ sig: result, ...vals });
      };
      dlg.onclose = () => resolve(null);
      dlg.showModal();
      setTimeout(() => $("#sig-file").click(), 50);   // jump straight to the file picker
    });
  }

  // ------------------------------------------------------------------ workflow panel
  const lc = (s) => String(s || "").trim().toLowerCase();
  const canApprove = () => !SERVER || REVIEW?.role === "approver" || (CFG.user && lc(CFG.user.email) === lc(clm.approver.email));
  const canPay = () => !SERVER || REVIEW?.role === "accounts" || !!CFG.user?.canPay;

  function renderWorkflow() {
    const s = clm.status, sg = clm.sigs || {};
    const sigImg = (x) => x ? `<img class="sig" src="${x.img}" alt="signature"><p>${esc(x.name)} · ${esc(fmtStamp(x.at))}</p>` : "";
    const card = (title, who, done, active, body) =>
      `<div class="wf ${done ? "done" : ""} ${active ? "active" : ""}"><h3>${title}<small>${esc(who || "")}</small></h3>${body}</div>`;

    const c1 = card("1 · Claimant signs", clm.emp.name, !!sg.claimant, editable(),
      sg.claimant ? sigImg(sg.claimant) + (s === "pending" && !REVIEW ? `<div class="btns"><button data-wf="withdraw">Withdraw to edit</button></div>` : "")
        : editable() ? `<p>Upload your signature; the claim is saved and ${SERVER ? "emailed" : "an email draft is opened"} to the approver.</p><div class="btns"><button class="primary" data-wf="submit">✍ Sign &amp; submit for approval</button></div>`
        : `<p>Not signed yet.</p>`);

    const c2 = card("2 · Approver signs", clm.approver.name || clm.approver.email, !!sg.approver, s === "pending",
      sg.approver ? sigImg(sg.approver)
        : s === "pending" ? (canApprove() ? `<p>Review the claim and receipts on the right.</p><div class="btns"><button class="primary" data-wf="approve">✍ Approve &amp; sign</button><button class="danger" data-wf="reject">Return for changes</button></div>`
          : `<p>Waiting for ${esc(clm.approver.name || clm.approver.email)}. They were emailed a link to approve.</p>`)
        : `<p>${s === "rejected" ? "Returned for changes." : "After the claimant signs."}</p>`);

    const c3 = card("3 · Accounts signs &amp; pays", clm.accounts.name, !!sg.accounts, s === "approved",
      sg.accounts ? sigImg(sg.accounts) + (clm.payRef ? `<p>Payment ref: <b>${esc(clm.payRef)}</b></p>` : "")
        : s === "approved" ? (canPay() ? `<p>Pay the claimant, then sign. A payment summary is emailed to the claimant, the approver and ${esc(settings.notify)}.</p><div class="btns"><button class="primary" data-wf="pay">✍ Sign &amp; save payment</button></div>`
          : `<p>Waiting for ${esc(clm.accounts.name)}.</p>`)
        : `<p>After approval.</p>`);

    $("#workflow").innerHTML = c1 + c2 + c3;
    $("#audit").innerHTML = (clm.log || []).map((l) => `${esc(fmtStamp(l.at))} — ${esc(l.who)}: ${esc(l.text)}`).join("<br>");
  }

  $("#workflow").addEventListener("click", async (e) => {
    const b = e.target.closest("button[data-wf]"); if (!b) return;
    const action = b.dataset.wf;
    try {
      let payload = {};
      if (action === "submit") {
        if (!validate()) return;
        const miss = [];
        if (!clm.approver.name.trim()) miss.push("approver name");
        if (!isEmail(clm.approver.email)) miss.push("a valid approver email");
        if (!clm.accounts.name.trim() || !isEmail(clm.accounts.email)) miss.push("accounts name and email");
        if (miss.length) return alert("Before submitting, fill in: " + miss.join(", ") + " (Approval route section).");
        const noRcpt = clm.items.filter((it) => (it.desc || num(it.price)) && !it.receipts.length).length;
        if (noRcpt && !confirm(`${noRcpt} expense line(s) have no receipt attached. Submit anyway?`)) return;
        payload = await askSignature({ title: `Sign claim ${clm.number}`, button: "Sign & submit" });
        if (!payload) return;
        await persist(true);
      }
      if (action === "withdraw" && !confirm("Withdraw this claim? Your signature is removed so you can edit it, and the approver's link stops working.")) return;
      if (action === "approve") {
        payload = await askSignature({ title: `Approve claim ${clm.number}`, button: "Approve & sign",
          extra: `<label>Comment (optional)<input name="note"></label>` });
        if (!payload) return;
      }
      if (action === "reject") {
        const note = prompt("Why is this claim being returned? The claimant will see this.");
        if (!note || !note.trim()) return;
        payload = { note };
      }
      if (action === "pay") {
        payload = await askSignature({ title: `Confirm payment of ${clm.number}`, button: "Sign & save",
          hint: `Amount: ${money(Math.abs(totals().total))} to ${clm.emp.name} (${clm.emp.pay || "no payment details given"}). Upload the accounts signature.`,
          extra: `<label>Payment reference / M-Pesa code<input name="payRef" required data-label="payment reference"></label>` });
        if (!payload) return;
      }
      const res = await busy(() => api.act(clm, action, payload));
      clm = normalize(res.claim || res);
      if (!REVIEW) index = await api.list();
      fillForm(); update(true, true);
      toast({ submit: SERVER ? `Submitted – ${clm.approver.name} has been emailed` : "Submitted – send the email that opened",
        withdraw: "Withdrawn – you can edit the claim again", approve: SERVER ? "Approved – accounts has been emailed" : "Approved – send the email to accounts",
        reject: "Returned to the claimant", pay: SERVER ? "Payment saved – summary emailed to everyone" : "Payment saved – send the summary email" }[action]);
    } catch (err) { fail(err); }
  });

  // ------------------------------------------------------------------ preview (the printable pages)
  const logo = () => `<div class="logo-crop"><img src="assets/logo.png" alt="Luna Dynamics"></div>`;
  const shownItems = (c = clm) => c.items.filter((it) => it.desc || num(it.price) || it.receipts.length);

  function sigBox(title, name, s) {
    return `<div class="box"><h4>${title}</h4><div class="who">${esc(s?.name || name)}${s ? `<img src="${s.img}" alt="">` : ""}</div>
      <div class="line"><span>Signature</span><span>${s ? esc(fmtShort(s.at)) : "Date"}</span></div></div>`;
  }

  function renderPage1() {
    const t = totals();
    const e = clm.emp;
    const shown = shownItems();
    const rows = (shown.length ? shown : [blankItem()]).map((it, i) => `
      <tr>
        <td>${i + 1}</td>
        <td>${esc(fmtShort(it.date))}</td>
        <td>${esc(it.cat)}</td>
        <td class="desc">${esc(it.desc)}${it.receipts.length ? ` <i style="color:#666">(receipt p.${receiptPageOf(it)})</i>` : ""}</td>
        <td class="rno" title="${esc(it.receipt)}">${esc(it.receipt)}</td>
        <td class="money">${esc(num(it.qty === "" ? 1 : it.qty))}</td>
        <td class="money">${esc(amount(num(it.price)))}</td>
        <td class="money ltotal">${esc(amount(lineTotal(it)))}</td>
      </tr>`).join("");

    const byCat = {};
    for (const it of shown) byCat[it.cat || "Other"] = (byCat[it.cat || "Other"] || 0) + lineTotal(it);
    const catSummary = Object.entries(byCat).filter(([, v]) => v).map(([k, v]) => `<span>${esc(k)}: <b>${esc(money(v))}</b></span>`).join("");
    const period = clm.from || clm.to ? `${esc(fmtShort(clm.from))} – ${esc(fmtShort(clm.to))}` : "";
    const netLabel = t.total < 0 ? "Refund due to company" : "Amount due to claimant";
    const nRcpt = shown.filter((i) => i.receipts.length).length;
    

    return `
      <div class="page p1">
        <div class="top">${logo()}<div class="title">Expense Claim</div></div>
        <div class="company">
          <div>
            <div class="name">${esc(settings.name)}</div>
            <div class="muted">${esc(settings.line2)}<br>Email: ${esc(settings.email)}<br>Tel: ${esc(settings.tel)}</div>
          </div>
          <dl class="meta">
            <dt>Claim NO:</dt><dd>${esc(clm.number)}</dd>
            <dt>Date:</dt><dd>${esc(fmtDate(clm.date))}</dd>
            <dt>Period:</dt><dd>${period}</dd>
          </dl>
        </div>

        <div class="sec">CLAIMANT</div>
        <table class="kv">
          <tr><td class="k">Name</td><td>${esc(e.name)}</td><td class="k">Staff / ID no.</td><td>${esc(e.id)}</td></tr>
          <tr><td class="k">Position</td><td>${esc(e.role)}</td><td class="k">Department</td><td>${esc(e.dept)}</td></tr>
          <tr><td class="k">Contact</td><td>${esc([e.contact, e.email].filter(Boolean).join(" · "))}</td><td class="k">Project / job</td><td>${esc(clm.project)}</td></tr>
          <tr><td class="k">Purpose</td><td colspan="3" class="purpose">${esc(clm.purpose)}</td></tr>
          <tr><td class="k">Reimburse to</td><td colspan="3">${esc(e.pay)}</td></tr>
        </table>

        <div class="sec">EXPENSES</div>
        <table class="lines">
          <colgroup><col style="width:4%"><col style="width:11%"><col style="width:15%"><col style="width:30%"><col style="width:12%"><col style="width:5%"><col style="width:10%"><col style="width:13%"></colgroup>
          <thead><tr><th>#</th><th>Date</th><th>Category</th><th>Description</th><th>Receipt no.</th><th class="money">Qty</th><th class="money">Unit cost</th><th class="money">Amount(${esc(clm.currency.toLowerCase())})</th></tr></thead>
          <tbody>
            ${rows}
            <tr class="filler"><td></td><td></td><td></td><td></td><td></td><td></td><td></td><td class="ltotal"></td></tr>
            <tr class="sum"><td colspan="7">Total expenses</td><td class="money">${esc(money(t.sub))}</td></tr>
            ${t.adv ? `<tr class="sum"><td colspan="7">Less: advance received</td><td class="money">- ${esc(money(t.adv))}</td></tr>` : ""}
            <tr class="grand"><td colspan="7" class="label">${netLabel} (${esc(clm.currency)})</td><td class="money">${esc(money(Math.abs(t.total)))}</td></tr>
          </tbody>
        </table>
        ${catSummary ? `<div class="cats">${catSummary}</div>` : ""}

        <div class="declare">${esc(settings.declare)}</div>
        <div class="sign">
          ${sigBox("Claimed by", e.name, clm.sigs?.claimant)}
          ${sigBox("Approved by", clm.approver.name, clm.sigs?.approver)}
          ${sigBox("Paid by (Accounts)", clm.accounts.name, clm.sigs?.accounts)}
        </div>
        <div class="office"><div>Payment ref / M-Pesa code: <span>${esc(clm.payRef || "")}</span></div><div>Receipts attached: <b>${nRcpt}</b> of ${shown.length} lines (from page 2)</div></div>

        <div class="spacer"></div>
        <div class="foot"><b>${esc(settings.line2.replace(/\.$/, ""))}</b> · ${esc(settings.city)} · Email: ${esc(settings.email)} · Tel: ${esc(settings.tel)}</div>
        <div class="banner">${esc(settings.banner)}</div>
      </div>`;
  }

  // page number (2, 3, …) where each line's first receipt page prints
  function receiptPageOf(target) {
    let p = 2;
    for (const it of shownItems()) {
      if (it === target) return p;
      for (const r of it.receipts) p += r.pages.length;
    }
    return p;
  }

  function renderReceiptPages() {
    const shown = shownItems(); const out = [];
    shown.forEach((it, i) => it.receipts.forEach((r) => r.pages.forEach((src, pi) => out.push(`
      <div class="page rcpt">
        <div class="rcpt-head">${logo()}
          <div class="t"><b>Receipt – expense #${i + 1}</b><br>
            Claim ${esc(clm.number)} · ${esc(fmtShort(it.date))} · ${esc(it.cat)} · ${esc(money(lineTotal(it)))}<br>
            ${it.receipt ? `Receipt no. ${esc(it.receipt)} · ` : ""}${esc(r.name)}${r.pages.length > 1 ? ` (page ${pi + 1} of ${r.pages.length})` : ""}</div>
        </div>
        <div class="rcpt-body"><img src="${src}" alt="receipt"></div>
      </div>`))));
    return out.join("");
  }

  let rcptKey = "";
  function renderPreview(forceReceipts) {
    const prev = $("#preview");
    if (!$("#pv-p1", prev)) prev.innerHTML = `<div id="pv-p1"></div><div id="pv-rcpts"></div>`;
    $("#pv-p1").innerHTML = renderPage1();
    // receipt pages hold large images: only rebuild them when something they show has changed
    const key = JSON.stringify([clm.number, clm.currency, shownItems().map((it) => [it.date, it.cat, it.receipt, lineTotal(it), it.receipts.map((r) => r.id)])]);
    if (forceReceipts || key !== rcptKey) { $("#pv-rcpts").innerHTML = renderReceiptPages(); rcptKey = key; }
    layout();
  }

  // Shrink long receipt numbers until they fit their cell; stretch the blank row so page 1 fills one A4 sheet.
  function layout() {
    const prev = $("#preview"); const zoom = prev.style.zoom; prev.style.zoom = 1;
    for (const td of $$("#pv-p1 td.rno")) {
      td.classList.remove("wrap"); let fs = 7.6; td.style.fontSize = fs + "pt";
      while (td.scrollWidth > td.clientWidth + 0.5 && fs > 5.6) { fs -= 0.3; td.style.fontSize = fs + "pt"; }
      if (td.scrollWidth > td.clientWidth + 0.5) td.classList.add("wrap");
    }
    const page = $("#pv-p1 .p1"); const filler = $("#pv-p1 tr.filler td");
    if (page && filler) {
      filler.style.height = "0px";
      const a4 = page.offsetWidth * 297 / 210;
      filler.style.height = Math.max(0, Math.floor($(".spacer", page).offsetHeight - 4)) + "px";
      if (page.offsetHeight > a4 + 1) filler.style.height = "0px";
    }
    prev.style.zoom = zoom;
  }

  function fitZoom() {
    const pageW = 210 * 96 / 25.4;
    $("#preview").style.zoom = Math.min(1.25, ($("#preview-wrap").clientWidth - 48) / pageW).toFixed(3);
  }
  window.addEventListener("resize", fitZoom);

  function renderTotalsBox() {
    const t = totals();
    $("#t-sub").textContent = money(t.sub);
    $("#t-adv").textContent = "- " + money(t.adv);
    $("#t-adv-row").style.display = t.adv ? "" : "none";
    $("#t-net-label").textContent = t.total < 0 ? "Refund due to company" : "Amount due to claimant";
    $("#t-total").textContent = money(Math.abs(t.total));
  }

  let draftTimer;
  function update(forceReceipts) {
    renderPreview(forceReceipts);
    renderTotalsBox();
    renderWorkflow();
    if (REVIEW) return;
    clearTimeout(draftTimer);
    draftTimer = setTimeout(() => idb.set("draft", clm).catch(() => toast("Could not keep a draft copy – browser storage is full")), 400);
  }

  // ------------------------------------------------------------------ save / history
  function validate() {
    const problems = [];
    if (!clm.number.trim()) problems.push("claim number");
    if (!clm.emp.name.trim()) problems.push("claimant name");
    if (!clm.items.some((it) => it.desc || num(it.price))) problems.push("at least one expense");
    if (problems.length) { alert("Please fill in: " + problems.join(", ") + "."); return false; }
    const clash = index.find((h) => h.number === clm.number && h.id !== clm.id);
    if (clash) { alert(`Claim number ${clm.number} is already used (claimant: ${clash.emp.name}). Change the number or start a new claim.`); return false; }
    return true;
  }

  async function persist(quiet) {
    if (!validate()) return false;
    try {
      const res = await busy(() => api.save(clm));
      clm = normalize(res.claim || res);
      index = await api.list();
      await rememberPeople();
      if (!quiet) toast(`Saved ${clm.number}`);
      return true;
    } catch (err) { fail(err); return false; }
  }

  async function rememberPeople() {
    const e = clm.emp;
    if (e.name.trim()) {
      const rec = { name: e.name.trim(), id: e.id, role: e.role, dept: e.dept, contact: e.contact, email: e.email, pay: e.pay };
      const i = people.findIndex((x) => lc(x.name) === lc(rec.name));
      if (i >= 0) people[i] = rec; else people.push(rec);
      people.sort((a, b) => a.name.localeCompare(b.name));
    }
    const a = clm.approver;
    if (a.name.trim() && isEmail(a.email)) {
      const i = approvers.findIndex((x) => lc(x.name) === lc(a.name));
      if (i >= 0) approvers[i] = { ...a }; else approvers.push({ ...a });
      approvers.sort((x, y) => x.name.localeCompare(y.name));
    }
    await api.saveLists(people, approvers);
    renderLists();
  }

  async function openClaim(id) {
    const c = await busy(() => api.get(id));
    clm = normalize(c.claim || c); fillForm(); update(true);
  }

  function renderHistory() {
    const q = lc($("#history-search").value);
    const list = index.filter((h) => !q || [h.number, h.emp?.name, h.project, STATUS[h.status]].some((s) => lc(s).includes(q)));
    $("#history-body").innerHTML = list.length ? list.map((h) => `
      <tr data-id="${esc(h.id)}">
        <td>${esc(h.number)}</td><td>${esc(fmtShort(h.date))}</td><td>${esc(h.emp?.name)}</td>
        <td><span class="chip ${esc(h.status)}">${esc(STATUS[h.status] || "Draft")}</span></td>
        <td class="num">${esc(money(h.total, h.currency))}</td>
        <td><button data-h="open">Open</button> <button data-h="copy" title="New claim with the same claimant and expenses (without receipts)">Duplicate</button> <button data-h="del" class="danger">Delete</button></td>
      </tr>`).join("") : `<tr><td colspan="6" class="empty">No saved claims yet.</td></tr>`;
  }

  $("#history-search").addEventListener("input", renderHistory);
  $("#history-body").addEventListener("click", async (e) => {
    const b = e.target.closest("button[data-h]"); if (!b) return;
    const h = index.find((x) => x.id === b.closest("tr").dataset.id); if (!h) return;
    try {
      if (b.dataset.h === "open") { await openClaim(h.id); $("#dlg-history").close(); toast(`Opened ${clm.number}`); }
      if (b.dataset.h === "copy") {
        const src = normalize(await busy(() => api.get(h.id)).then((r) => r.claim || r));
        const fresh = newClaim();
        clm = { ...fresh, emp: src.emp, project: src.project, purpose: src.purpose, currency: src.currency, approver: src.approver, accounts: src.accounts,
          items: src.items.map((it) => ({ ...it, receipt: "", receipts: [] })) };
        fillForm(); update(true); $("#dlg-history").close(); toast(`Duplicated as ${clm.number}`);
      }
      if (b.dataset.h === "del" && confirm(`Delete claim ${h.number} (${h.emp?.name}) and its receipts? This cannot be undone.`)) {
        await busy(() => api.remove(h.id)); index = await api.list(); renderHistory();
        if (clm.id === h.id) { clm = newClaim(); fillForm(); update(true); }
      }
    } catch (err) { fail(err); }
  });

  const download = (name, text, type) => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  $("#btn-export-csv").onclick = async () => {
    try {
      const q = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
      const head = ["Claim No", "Claim Date", "Status", "Claimant", "Staff ID", "Department", "Project", "Approver", "Payment Ref",
        "Expense Date", "Category", "Description", "Receipt No", "Receipt attached", "Amount", "Currency"];
      const lines = [];
      const full = await busy(() => Promise.all(index.map((h) => api.get(h.id).then((r) => normalize(r.claim || r)))));
      for (const h of full) for (const it of h.items.filter((it) => it.desc || num(it.price))) {
        lines.push([h.number, h.date, STATUS[h.status], h.emp.name, h.emp.id, h.emp.dept, h.project, h.approver.name, h.payRef,
          it.date, it.cat, it.desc, it.receipt, it.receipts.length ? "yes" : "no", lineTotal(it), h.currency].map(q).join(","));
      }
      download(`luna-expense-claims-${todayISO()}.csv`, [head.map(q).join(","), ...lines].join("\r\n"), "text/csv");
    } catch (err) { fail(err); }
  };
  $("#btn-backup").onclick = async () => {
    const claims = await busy(() => Promise.all(index.map((h) => api.get(h.id))));
    download(`luna-expense-backup-${todayISO()}.json`, JSON.stringify({ kind: "luna-expense-claims", settings, people, approvers, claims }), "application/json");
  };
  $("#backup-file").onchange = async (e) => {
    const f = e.target.files[0]; e.target.value = ""; if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      if (data.kind !== "luna-expense-claims" || !Array.isArray(data.claims)) throw new Error("not an expense-claim backup file");
      if (!confirm(`Restore ${data.claims.length} claims and ${data.people?.length ?? 0} people from this backup?\nClaims with the same number here are replaced; settings are replaced.`)) return;
      await busy(async () => {
        settings = { ...DEFAULT_SETTINGS, ...(data.settings || {}) }; await api.saveSettings(settings);
        people = data.people || []; approvers = data.approvers || []; await api.saveLists(people, approvers);
        for (const c of data.claims) await api.save(normalize(c));
        index = await api.list();
      });
      renderLists(); renderHistory(); renderItemsForm(); update(true); toast("Backup restored");
    } catch (err) { alert("Could not read that file: " + err.message); }
  };

  // ------------------------------------------------------------------ settings dialog
  const SET = { "#s-name": "name", "#s-line2": "line2", "#s-email": "email", "#s-tel": "tel", "#s-city": "city",
    "#s-banner": "banner", "#s-prefix": "prefix", "#s-approver": "approver", "#s-approver-email": "approverEmail",
    "#s-acc-name": "accName", "#s-acc-email": "accEmail", "#s-notify": "notify", "#s-cats": "cats", "#s-declare": "declare" };
  const fillSettings = (s) => { for (const [sel, k] of Object.entries(SET)) $(sel).value = s[k] ?? ""; };
  $("#btn-settings").onclick = () => { fillSettings(settings); $("#dlg-settings").showModal(); };
  $("#btn-settings-reset").onclick = () => fillSettings(DEFAULT_SETTINGS);
  $("#btn-settings-save").onclick = async () => {
    const next = { ...settings }; for (const [sel, k] of Object.entries(SET)) next[k] = $(sel).value;
    try {
      await busy(() => api.saveSettings(next)); settings = next;
      if (editable() && !clm.sigs?.claimant) {   // fill blank route fields on the open claim from the new defaults
        if (!clm.accounts.name) clm.accounts.name = settings.accName;
        if (!clm.accounts.email) clm.accounts.email = settings.accEmail;
        fillForm();
      }
      $("#dlg-settings").close(); renderItemsForm(); update(); toast("Settings saved");
    } catch (err) { fail(err); }
  };

  // ------------------------------------------------------------------ toolbar
  $("#btn-new").onclick = () => {
    if (!confirm("Start a new blank claim? Unsaved changes to the current one will be lost.")) return;
    clm = newClaim(); fillForm(); update(true);
  };
  $("#btn-save").onclick = () => {
    if (!editable()) return toast("This claim is locked – nothing to save");
    persist(false);
  };
  $("#btn-history").onclick = async () => {
    try { index = await api.list(); } catch (err) { return fail(err); }
    $("#history-search").value = ""; renderHistory(); $("#dlg-history").showModal();
  };
  $$("[data-close]").forEach((b) => b.addEventListener("click", () => b.closest("dialog").close()));

  $("#btn-pdf").onclick = async () => {
    if (editable() && !REVIEW && !(await persist(true))) return;
    const prevTitle = document.title;
    document.title = `${clm.number} - ${clm.emp.name}`.replace(/[\\/:*?"<>|]+/g, " ").trim();   // becomes the PDF file name
    window.addEventListener("afterprint", () => { document.title = prevTitle; }, { once: true });
    window.print();
  };

  window.LunaExpense = { cleanSignature };   // exposed for testing / reuse

  // ------------------------------------------------------------------ start
  (async () => {
    try {
      const b = await api.boot();
      settings = { ...DEFAULT_SETTINGS, ...(b.settings || {}) };
      people = b.people || []; approvers = b.approvers || [];
      if (REVIEW) {
        clm = normalize((await api.get(REVIEW.claimId)).claim);
      } else {
        index = await api.list();
        const draft = await idb.get("draft").catch(() => null);
        clm = draft && draft.items && draft.emp ? normalize(draft) : newClaim();
        // the draft may be an old copy of a claim that has since moved on (e.g. approved elsewhere)
        if (SERVER && draft && index.some((h) => h.id === draft.id && h.status !== draft.status)) clm = normalize((await api.get(draft.id)).claim);
      }
      renderLists(); fillForm(); fitZoom(); update(true);
      window.addEventListener("load", layout);
    } catch (err) {
      document.body.innerHTML = `<p style="padding:30px;font:15px Segoe UI,sans-serif">Could not start the expense claim generator: ${esc(err.message)}</p>`;
    }
  })();
})();
