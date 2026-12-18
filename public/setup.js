// Setup gate: collect the tester's keys, let the server verify them, then open the dashboard.
const $ = (sel) => document.querySelector(sel);
const form = $("#setupForm");

function showErrors(errors = {}) {
  document.querySelectorAll("[data-err]").forEach((el) => (el.textContent = errors[el.dataset.err] || ""));
  document.querySelectorAll(".field input").forEach((input) => input.classList.toggle("invalid", Boolean(errors[input.name])));
  $("#formError").textContent = errors.form || "";
  $("#formError").classList.toggle("hidden", !errors.form);
  const first = Object.keys(errors).find((k) => form.elements[k]);
  if (first) form.elements[first].focus();
}

async function init() {
  // Already connected? Go straight to the dashboard.
  if ((await fetch("/api/state?since=-1")).ok) return location.replace("/");
  const status = await fetch("/api/setup/status").then((r) => r.json());
  $("#accessCodeSet").classList.toggle("hidden", !status.accessCodeRequired);
  if (status.problems.length) {
    $("#serverProblems").innerHTML = `<b>This deployment isn't ready yet</b><ul>${status.problems.map((p) => `<li>${p.replace(/[<>&]/g, "")}</li>`).join("")}</ul>`;
    $("#serverProblems").classList.remove("hidden");
    $("#submit").disabled = true;
  }
}

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(form));
  data.consent = form.elements.consent.checked;
  const button = $("#submit");
  button.disabled = true;
  button.textContent = "Checking your keys with Twilio and Anthropic…";
  try {
    const res = await fetch("/api/setup", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
    const json = await res.json().catch(() => ({}));
    if (res.ok) return location.replace("/");
    if (json.problems) showErrors({ form: json.problems.join(" ") });
    else showErrors(json.errors || { form: `Unexpected error (${res.status}).` });
  } catch (err) {
    showErrors({ form: `Network error: ${err.message}` });
  }
  button.disabled = false;
  button.textContent = "Verify keys & start testing";
});

init();
