const loading = document.querySelector("#passLoading");
const errorPanel = document.querySelector("#passError");
const passCard = document.querySelector("#passCard");

function makeElement(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatDay(value) {
  return new Intl.DateTimeFormat("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${value}T00:00:00Z`));
}

function formatMoney(value) {
  return new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 }).format(value);
}

function showError(message) {
  loading.classList.add("hidden");
  passCard.classList.add("hidden");
  errorPanel.classList.remove("hidden");
  document.querySelector("#passErrorMessage").textContent = message;
}

async function loadPass() {
  const token = location.pathname.split("/")[2] || "";
  if (!token) {
    showError("Ask your mess operator for a new pass link.");
    return;
  }
  try {
    const response = await fetch(`/api/pass/${encodeURIComponent(token)}`, { cache: "no-store", credentials: "omit" });
    const pass = await response.json();
    if (!response.ok) throw new Error(pass.error || "Ask your mess operator for a new pass link.");
    document.querySelector("#subscriberName").textContent = pass.name;
    document.querySelector("#operatorName").textContent = pass.operator_name;
    document.querySelector("#statusBadge").textContent = pass.status;
    document.querySelector("#statusBadge").classList.toggle("status-inactive", pass.status !== "ACTIVE");
    document.querySelector("#balanceValue").textContent = String(pass.balance_credits);
    document.querySelector("#lowBalanceMessage").classList.toggle("hidden", !pass.low_balance);
    document.querySelector("#planName").textContent = pass.plan_name;
    document.querySelector("#cycleDates").textContent = `${formatDay(pass.cycle.start_date)} – ${formatDay(pass.cycle.end_date)}`;
    document.querySelector("#amountPending").textContent = formatMoney(pass.amount_pending_inr);
    document.querySelector("#downloadActivity").href = `/api/pass/${encodeURIComponent(token)}/export.csv`;

    const activity = document.querySelector("#passActivity");
    activity.replaceChildren();
    if (!pass.activity.length) activity.append(makeElement("p", "muted", "No activity recorded yet."));
    for (const entry of pass.activity.slice(0, 12)) {
      const row = makeElement("div", "activity-row");
      const info = makeElement("div");
      const label = entry.meal_type
        ? `${entry.meal_type[0]}${entry.meal_type.slice(1).toLowerCase()}`
        : entry.type[0] + entry.type.slice(1).toLowerCase();
      info.append(makeElement("strong", "", label));
      info.append(makeElement("span", "muted", formatDay(entry.date)));
      row.append(info, makeElement("strong", entry.delta_credits < 0 ? "debit" : "credit", `${entry.delta_credits > 0 ? "+" : ""}${entry.delta_credits}`));
      activity.append(row);
    }
    document.querySelector("#passUpdated").textContent = `Updated ${new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeStyle: "short" }).format(new Date(pass.updated_at))}`;
    document.title = `${pass.name} — Meal pass`;
    loading.classList.add("hidden");
    passCard.classList.remove("hidden");
  } catch (error) {
    showError(error.message);
  }
}

void loadPass();
