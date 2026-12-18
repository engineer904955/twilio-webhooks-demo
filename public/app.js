// Dashboard + phone simulator. Vanilla JS, no build step.
const $ = (sel) => document.querySelector(sel);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const hex = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");
const time = (iso) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
const ACCOUNT_SID = "AC" + hex(16);

let tenantId = localStorage.getItem("tenant") || "";
let state = null;
let prevStats = {};
let awaitingSms = false;
const call = { sid: null, startedAt: 0, active: false, redirect: null };

async function api(path, body) {
  const res = await fetch(path, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {});
  if (res.status === 401) {
    location.replace("/setup.html"); // no workspace yet: the tester must connect their keys first
    return new Promise(() => {}); // page is navigating away; leave callers pending
  }
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return res.json();
}

/** Send a webhook through the server's signer, exactly as Twilio would deliver it. */
async function webhook(path, params) {
  const r = await api("/api/simulate", { path, params: { AccountSid: ACCOUNT_SID, ...params } });
  $("#lastTwiml").textContent = `POST ${path} → ${r.status}\n\n${prettyXml(r.body) || "(empty body)"}`;
  return r;
}

const prettyXml = (xml) => xml.replace(/></g, ">\n<").replace(/^<\?xml[^>]*>\n?/, "");

// ── loading & rendering ──────────────────────────────────────────────────────
// Polling (not a socket): on serverless hosting every request may hit a different instance,
// so the database is the source of truth. ?since= makes an unchanged poll nearly free.
let version = null;
let loading = null;
async function load(force = false) {
  if (loading) return loading;
  loading = (async () => {
    const q = new URLSearchParams({ tenant: tenantId });
    if (!force && version !== null) q.set("since", version);
    const next = await api(`/api/state?${q}`);
    if (next.unchanged) return;
    state = next;
    version = next.version;
    tenantId = state.tenant.id;
    localStorage.setItem("tenant", tenantId);
    renderHeader();
    renderKpis();
    renderSms();
    renderBusiness();
    renderFeed(state.events);
  })().finally(() => (loading = null));
  return loading;
}

function renderHeader() {
  const { system, tenants, tenant } = state;
  $("#pillTwilio").textContent = `Twilio ${system.twilioNumber}`;
  $("#pillTwilio").title = `Account ${system.twilioAccount}`;
  $("#pillTwilio").className = "pill " + (system.liveCalls ? "on" : "sim");
  $("#pillAi").textContent = "AI: Claude Opus 5.5";
  $("#pillAi").title = `Anthropic key ${system.anthropicKey}`;
  $("#pillAi").className = "pill on";
  $("#tenantSwitch").innerHTML = tenants
    .map((t) => `<button class="${t.id === tenantId ? "active" : ""}" data-id="${esc(t.id)}">${esc(t.name)}<span class="num">${t.is_live ? `${esc(t.phone_number)} · your number` : "simulator only"}</span></button>`)
    .join("");
  $("#banner").innerHTML = !system.liveCalls
    ? `<div class="banner bad"><b>Real calls and texts aren't connected.</b> This server isn't on a public https URL, so Twilio can't reach it and your number was left unchanged. The simulator below still works.</div>`
    : tenant.is_live
      ? `<div class="banner info"><b>Live:</b> call or text <b>${esc(tenant.phone_number)}</b> from your phone and watch it happen here, or use the simulator on the left.${tenant.mode === "forward" && system.ownerPhone ? ` “Ring owner first” rings ${esc(system.ownerPhone)}; let it ring out to test missed-call text-back.` : ""}</div>`
      : `<div class="banner info"><b>Simulator-only business.</b> Shows a second business on its own number (multi-tenant) with “Ring owner first” call handling. No real texts are sent.</div>`;
  $("#bizName").textContent = state.tenant.name;
  $("#dialed").textContent = `to ${state.tenant.phone_number}`;
  document.querySelectorAll("#modeToggle button").forEach((b) => b.classList.toggle("active", b.dataset.mode === state.tenant.mode));
}

const KPIS = [
  ["contacts", "Contacts"],
  ["calls", "Calls"],
  ["aiHandled", "Calls handled by AI"],
  ["missedRecovered", "Missed calls texted back"],
  ["sms", "SMS messages"],
  ["appointments", "Appointments booked"],
];
function renderKpis() {
  $("#kpis").innerHTML = KPIS.map(
    ([k, label]) => `<div class="kpi ${prevStats[k] !== undefined && prevStats[k] !== state.stats[k] ? "flash" : ""}"><div class="label">${label}</div><div class="value">${state.stats[k]}</div></div>`,
  ).join("");
  prevStats = { ...state.stats };
}

const META_LABEL = {
  missed_call_textback: "Missed-call text-back",
  booking_confirmation: "Booking confirmation",
};
function bubbleMeta(m) {
  if (m.direction === "inbound") return time(m.created_at);
  const label = META_LABEL[m.meta.intent] || (m.meta.engine ? `AI (${m.meta.engine}) · ${m.meta.intent}` : "");
  const status = m.status === "simulated" ? "" : ` · ${m.status}`;
  return `${label}${status}`;
}

function renderSms() {
  const from = $("#fromNumber").value.trim();
  const convo = state.conversations.find((c) => c.contact.phone === from);
  const msgs = convo?.messages ?? [];
  if (awaitingSms && msgs.at(-1)?.direction === "outbound") awaitingSms = false;
  const optedOut = convo?.contact.opted_out;
  $("#smsThread").innerHTML =
    (msgs.length ? "" : `<div class="bubble system">Text ${esc(state.tenant.name)} to start a conversation</div>`) +
    msgs.map((m) => `<div class="bubble ${m.direction === "inbound" ? "me" : "them"}">${esc(m.body)}<span class="meta">${esc(bubbleMeta(m))}</span></div>`).join("") +
    (optedOut ? `<div class="bubble system">Opted out (STOP). Text START to resubscribe.</div>` : "") +
    (awaitingSms && !optedOut ? `<div class="typing">Assistant is typing…</div>` : "");
  $("#smsThread").scrollTop = 1e9;
}

function renderBusiness() {
  const { appointments, calls, conversations, system, tenant } = state;

  $("#bAppointments").innerHTML = appointments.length
    ? `<table><thead><tr><th>When</th><th>Customer</th><th>Service</th><th>Booked via</th></tr></thead><tbody>${appointments
        .map(
          (a) => `<tr><td><b>${esc(slotLabel(a.slot))}</b></td><td>${esc(a.contact_name || "—")}<div class="muted small">${esc(a.contact_phone)}</div></td>
          <td>${esc(a.service || "—")}</td><td><span class="badge ${a.channel === "voice" ? "blue" : "green"}">${a.channel === "voice" ? "Phone (AI)" : "SMS (AI)"}</span></td></tr>`,
        )
        .join("")}</tbody></table>`
    : `<div class="empty">No appointments yet.<br/>Ask to book one by text or phone.</div>`;

  $("#bCalls").innerHTML = calls.length
    ? calls
        .map((c) => {
          const tone = c.textback_sent ? "green" : c.outcome.includes("missed") ? "amber" : c.ai_turns ? "blue" : "";
          const s = c.summary;
          return `<article class="call-item">
            <header><div><b>${esc(c.contact_name || c.from_number)}</b> <span class="muted small">${esc(c.contact_name ? c.from_number : "")} · ${time(c.started_at)}${c.duration != null ? ` · ${c.duration}s` : ""}</span></div>
            <span class="badge ${tone}">${esc(c.outcome)}</span></header>
            ${s ? `<p class="summary">${esc(s.summary)}</p><div class="row small"><span class="badge ${s.follow_up_needed ? "amber" : "green"}">${esc(s.outcome)}</span>${s.follow_up_needed ? '<span class="muted">Follow-up needed</span>' : ""}</div>` : c.status === "in-progress" ? `<p class="summary muted">Call in progress…</p>` : ""}
            ${c.transcript.length ? `<details><summary>Transcript (${c.transcript.length} lines)</summary><div class="transcript">${c.transcript.map((m) => `<div><b>${m.direction === "inbound" ? "Caller" : "AI"}:</b> ${esc(m.body)}</div>`).join("")}</div></details>` : ""}
          </article>`;
        })
        .join("")
    : `<div class="empty">No calls yet.<br/>Use “Phone call” in the simulator.</div>`;

  $("#bContacts").innerHTML = conversations.length
    ? `<table><thead><tr><th>Contact</th><th>Status</th><th>Msgs</th><th>Appts</th><th>Last seen</th></tr></thead><tbody>${conversations
        .map(({ contact: c }) => `<tr><td><b>${esc(c.name || "Unknown")}</b><div class="muted small">${esc(c.phone)}</div></td>
          <td>${c.opted_out ? '<span class="badge red">Opted out</span>' : c.appointments ? '<span class="badge green">Customer</span>' : '<span class="badge blue">Lead</span>'}</td>
          <td>${c.messages}</td><td>${c.appointments}</td><td class="muted small">${time(c.last_seen_at)}</td></tr>`)
        .join("")}</tbody></table>`
    : `<div class="empty">Contacts are created automatically from calls and texts.</div>`;

  $("#bSetup").innerHTML = `<dl class="setup">
    <dt>Business</dt><dd>${esc(tenant.name)} · ${esc(tenant.profile.industry)} · ${esc(tenant.timezone)}</dd>
    <dt>Answers</dt><dd>${tenant.is_live ? `Your Twilio number ${esc(tenant.phone_number)}` : `Simulator-only number ${esc(tenant.phone_number)}`}</dd>
    <dt>Open slots offered to customers</dt><dd>${state.slots.map((s) => esc(s.label)).join(" · ") || "—"}</dd>
    <dt>Connected accounts</dt><dd>Twilio ${esc(system.twilioAccount)} · Anthropic ${esc(system.anthropicKey)}${system.ownerPhone ? ` · owner phone ${esc(system.ownerPhone)}` : ""}</dd>
    <dt>Your number's webhooks (set automatically, POST)</dt><dd>
      <div class="muted small">A message comes in</div><code>${esc(system.webhooks.sms)}</code>
      <div class="muted small" style="margin-top:6px">A call comes in</div><code>${esc(system.webhooks.voice)}</code>
      <div class="muted small" style="margin-top:6px">Call status changes</div><code>${esc(system.webhooks.voiceStatus)}</code></dd>
    <dt>When you're done</dt><dd><b>Disconnect</b> (top right) restores your number's original webhooks and deletes all data stored for you.</dd>
  </dl>`;
}

function slotLabel(id) {
  const [d, t] = id.split("T");
  const [y, m, day] = d.split("-").map(Number);
  const h = Number(t.slice(0, 2));
  const date = new Date(Date.UTC(y, m - 1, day));
  return `${date.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" })}, ${((h + 11) % 12) + 1}:00 ${h < 12 ? "AM" : "PM"}`;
}

// ── live feed ────────────────────────────────────────────────────────────────
const q = (s) => `<q>${esc(s)}</q>`;
const FEED = {
  "sms.received": ["SMS in", "in", (d) => `${esc(d.from)}: ${q(d.body)}`],
  "sms.sent": ["SMS out", "out", (d) => `→ ${esc(d.to)}${d.simulated ? " (simulated send)" : ""}: ${q(d.body)}`],
  "sms.status": ["Delivery", "", (d) => `${esc(d.sid).slice(0, 12)}… ${esc(d.status)}${d.error ? ` (error ${esc(d.error)})` : ""}`],
  "sms.failed": ["SMS failed", "bad", (d) => `${esc(d.to)}: ${esc(d.error)}`],
  "call.incoming": ["Incoming call", "in", (d) => `${esc(d.from)} · ${d.mode === "forward" ? "ringing the owner first" : "AI receptionist answers"}`],
  "call.missed": ["Missed", "warn", (d) => `Owner didn't answer (${esc(d.dialStatus)}) → AI receptionist takes over`],
  "call.speech": ["Caller said", "in", (d) => `${q(d.text)} <span class="muted small">speech-to-text ${Math.round((d.confidence || 0) * 100)}%</span>`],
  "call.ended": ["Call ended", "", (d) => `${esc(d.from)} · ${esc(d.status)} · ${esc(d.duration)}s`],
  "call.textback_sent": ["Text-back", "win", (d) => `Missed call recovered: text sent to ${esc(d.to)}`],
  "call.summarized": ["Call summary", "ai", (d) => `${esc(d.summary)} <b>${esc(d.outcome)}</b>`],
  "ai.decision": ["AI", "ai", (d) => `${d.engine === "claude" ? "Claude" : "Rules"} · intent <b>${esc(d.intent)}</b> · ${esc(d.latency_ms)} ms`],
  "ai.fallback": ["AI fallback", "warn", (d) => `Rules engine answered instead (${esc(d.reason)})`],
  "appointment.booked": ["Booked", "win", (d) => `${esc(d.name || d.phone)} · <b>${esc(d.slot)}</b> · via ${d.channel === "voice" ? "phone" : "SMS"}`],
  "appointment.rejected": ["Slot taken", "warn", (d) => `${esc(d.slot)} no longer open, offered alternatives`],
  "crm.contact_updated": ["CRM", "", (d) => `${esc(d.phone)} → name “${esc(d.name)}”`],
  "compliance.opt_out": ["Opt-out", "bad", (d) => `${esc(d.phone)} replied STOP. All texts to this number are suppressed`],
  "compliance.opt_in": ["Opt-in", "out", (d) => `${esc(d.phone)} resubscribed`],
  "compliance.suppressed": ["Suppressed", "warn", (d) => `Did not text ${esc(d.to)} (${esc(d.reason)})`],
  "owner.notified": ["Owner alert", "out", (d) => `→ ${esc(d.to)}${d.simulated ? " (simulated send)" : ""}: ${q(d.body)}`],
  "security.rejected": ["Blocked", "bad", (d) => `${esc(d.path)}: ${esc(d.reason)} (not from Twilio)`],
  "webhook.duplicate": ["Retry ignored", "warn", (d) => `Duplicate delivery ${esc(d.MessageSid)}, already processed`],
  "webhook.unknown_number": ["Unknown number", "warn", (d) => `${esc(d.To)} is not assigned to any business`],
  "tenant.mode_changed": ["Settings", "", (d) => `Call handling → ${d.mode === "ai" ? "AI answers every call" : "ring owner first, AI if missed"}`],
  "job.error": ["Error", "bad", (d) => esc(String(d.error).slice(0, 240))],
  "workspace.created": ["Connected", "win", (d) => `Your number ${esc(d.number)} ${d.liveCalls ? "now points at this demo" : "was left unchanged (no public https URL)"}`],
};
let seenEventId = Infinity; // events newer than this animate in
const feedItem = (e) => {
  const [label, tone, fmt] = FEED[e.type] || [e.type, "", (d) => esc(JSON.stringify(d))];
  return `<li class="${e.id > seenEventId ? "new" : ""}"><time>${time(e.created_at)}</time><div><span class="tag ${tone}">${label}</span><div class="text">${fmt(e.data || {})}</div></div></li>`;
};
function renderFeed(events) {
  $("#feed").innerHTML = events.length ? events.map(feedItem).join("") : `<li class="empty" style="display:block">Waiting for webhooks… call or text your number, or use the simulator.</li>`;
  seenEventId = events[0]?.id ?? 0;
}
async function poll() {
  try {
    if (!document.hidden) await load();
    $("#pillStream").classList.add("connected");
  } catch {
    $("#pillStream").classList.remove("connected");
  }
  setTimeout(poll, awaitingSms || call.active ? 700 : 2000);
}

// ── SMS simulator ────────────────────────────────────────────────────────────
async function sendSms(text) {
  if (!text.trim()) return;
  awaitingSms = !/^\s*(stop|start|unstop|help)\s*$/i.test(text);
  await webhook("/webhooks/sms", { MessageSid: "SM" + hex(16), From: $("#fromNumber").value.trim(), To: state.tenant.phone_number, Body: text, NumMedia: "0" });
  await load(true);
}

// ── Call simulator ───────────────────────────────────────────────────────────
function callLine(text, who) {
  $("#callThread").insertAdjacentHTML("beforeend", `<div class="bubble ${who}">${esc(text)}</div>`);
  $("#callThread").scrollTop = 1e9;
}
function setCallUi(mode) {
  $("#callIdle").classList.toggle("hidden", mode !== "idle");
  $("#callDialing").classList.toggle("hidden", mode !== "dialing");
  $("#callLive").classList.toggle("hidden", mode !== "live");
  $("#callStatus").classList.toggle("active", mode !== "idle");
}
function speak(text) {
  if (!$("#readAloud").checked || !("speechSynthesis" in window)) return;
  const u = new SpeechSynthesisUtterance(text);
  u.rate = 1.05;
  speechSynthesis.speak(u);
}

/** Interpret the TwiML the server returned, the way Twilio's voice engine would. */
async function runTwiml(xml) {
  const doc = new DOMParser().parseFromString(xml, "text/xml");
  call.redirect = null;
  let listening = false;
  for (const node of doc.documentElement.children) {
    if (node.nodeName === "Say") {
      callLine(node.textContent, "them");
      speak(node.textContent);
    } else if (node.nodeName === "Gather") {
      for (const say of node.querySelectorAll("Say")) {
        callLine(say.textContent, "them");
        speak(say.textContent);
      }
      listening = true;
    } else if (node.nodeName === "Dial") {
      $("#callStatus").textContent = `Forwarding to owner ${node.textContent}…`;
      callLine(`<Dial> ringing ${node.textContent} for ${node.getAttribute("timeout")}s`, "system");
      setCallUi("dialing");
      return;
    } else if (node.nodeName === "Redirect") {
      call.redirect = node.textContent;
    } else if (node.nodeName === "Hangup") {
      return endCall("Business hung up");
    }
  }
  if (listening) {
    $("#callStatus").textContent = "Connected · listening…";
    setCallUi("live");
    $("#speakInput").focus();
  }
}

async function startCall() {
  if (call.active) return;
  Object.assign(call, { sid: "CA" + hex(16), startedAt: Date.now(), active: true });
  $("#callThread").innerHTML = "";
  callLine(`Calling ${state.tenant.name} (${state.tenant.phone_number})…`, "system");
  $("#callStatus").textContent = "Ringing…";
  setCallUi("live");
  const r = await webhook("/webhooks/voice", { CallSid: call.sid, From: $("#fromNumber").value.trim(), To: state.tenant.phone_number, CallStatus: "ringing", Direction: "inbound" });
  await runTwiml(r.body);
}

async function sayToCall(text) {
  if (!call.active || !text.trim()) return;
  callLine(text, "me");
  $("#callStatus").textContent = "AI is thinking…";
  const r = await webhook("/webhooks/voice/gather", { CallSid: call.sid, SpeechResult: text, Confidence: "0.94" });
  await runTwiml(r.body);
}

async function endCall(reason) {
  if (!call.active) return;
  call.active = false;
  speechSynthesis?.cancel?.();
  callLine(`${reason} · ${Math.round((Date.now() - call.startedAt) / 1000)}s`, "system");
  $("#callStatus").textContent = "Call ended";
  setCallUi("idle");
  await webhook("/webhooks/voice/status", { CallSid: call.sid, CallStatus: "completed", CallDuration: String(Math.max(1, Math.round((Date.now() - call.startedAt) / 1000))) });
}

// ── wiring ───────────────────────────────────────────────────────────────────
$("#tenantSwitch").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b || b.dataset.id === tenantId) return;
  tenantId = b.dataset.id;
  prevStats = {};
  seenEventId = Infinity;
  load(true);
});
$("#modeToggle").addEventListener("click", async (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  await api(`/api/tenants/${encodeURIComponent(tenantId)}/mode`, { mode: b.dataset.mode });
  load(true);
});
document.querySelectorAll(".tab").forEach((t) =>
  t.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((x) => x.classList.toggle("active", x === t));
    $("#paneSms").classList.toggle("hidden", t.dataset.tab !== "sms");
    $("#paneCall").classList.toggle("hidden", t.dataset.tab !== "call");
    $("#phoneTitle").textContent = t.dataset.tab === "sms" ? "Messages" : "Phone";
  }),
);
document.querySelectorAll(".btab").forEach((t) =>
  t.addEventListener("click", () => {
    document.querySelectorAll(".btab").forEach((x) => x.classList.toggle("active", x === t));
    for (const id of ["appointments", "calls", "contacts", "setup"]) $(`#b${id[0].toUpperCase()}${id.slice(1)}`).classList.toggle("hidden", t.dataset.btab !== id);
  }),
);
$("#smsForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const text = $("#smsInput").value;
  $("#smsInput").value = "";
  sendSms(text);
});
$("#smsQuick").addEventListener("click", (e) => e.target.matches("button") && sendSms(e.target.textContent));
$("#speakForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const text = $("#speakInput").value;
  $("#speakInput").value = "";
  sayToCall(text);
});
$("#callQuick").addEventListener("click", (e) => e.target.matches("button") && sayToCall(e.target.textContent));
$("#startCall").addEventListener("click", startCall);
$("#hangUp").addEventListener("click", () => endCall("You hung up"));
$("#staySilent").addEventListener("click", async () => {
  if (!call.active || !call.redirect) return;
  callLine("(silence)", "system");
  const r = await webhook(call.redirect, { CallSid: call.sid });
  await runTwiml(r.body);
});
$("#ownerAnswers").addEventListener("click", async () => {
  callLine("Owner picked up", "system");
  setCallUi("live");
  const r = await webhook("/webhooks/voice/dial-result", { CallSid: call.sid, DialCallStatus: "completed", DialCallDuration: "35" });
  await runTwiml(r.body);
});
$("#ownerMissed").addEventListener("click", async () => {
  callLine("Owner didn't answer (no-answer)", "system");
  const r = await webhook("/webhooks/voice/dial-result", { CallSid: call.sid, DialCallStatus: "no-answer" });
  await runTwiml(r.body);
});
$("#newNumber").addEventListener("click", () => {
  $("#fromNumber").value = "+1555777" + String(Math.floor(Math.random() * 10000)).padStart(4, "0");
  renderSms();
});
$("#fromNumber").addEventListener("input", () => state && renderSms());
document.addEventListener("click", (e) => {
  const code = e.target.closest(".setup code");
  if (code) navigator.clipboard?.writeText(code.textContent);
});

$("#disconnect").addEventListener("click", async () => {
  if (!confirm("Disconnect? Your number's original webhooks will be restored and all demo data stored for you will be deleted.")) return;
  const r = await api("/api/disconnect", {});
  alert(r.restored ? `Done. ${r.number} is back to its original settings.` : `Your data was deleted, but restoring ${r.number}'s webhooks failed. Please reset them in the Twilio Console.`);
  location.replace("/setup.html");
});

load(true).then(poll);
