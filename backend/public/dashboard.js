const loginView = document.querySelector("#loginView");
const dashboardView = document.querySelector("#dashboardView");
const accountBar = document.querySelector("#accountBar");
const loginForm = document.querySelector("#loginForm");
const loginMessage = document.querySelector("#loginMessage");
const dashboardMessage = document.querySelector("#dashboardMessage");
const rosterList = document.querySelector("#rosterList");
const detail = document.querySelector("#subscriberDetail");
const emptyDetail = document.querySelector("#emptyDetail");

let selectedId = null;
let subscribers = [];

async function request(path, options = {}) {
  const response = await fetch(path, {
    credentials: "same-origin",
    ...options,
    headers: { ...(options.body ? { "content-type": "application/json" } : {}), ...options.headers },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
  return data;
}

function showMessage(target, text, isError = false) {
  target.textContent = text;
  target.classList.toggle("message-error", isError);
  target.classList.toggle("message-success", Boolean(text) && !isError);
}

function formatDay(value) {
  return new Intl.DateTimeFormat("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${value}T00:00:00Z`));
}

function formatInstant(value) {
  return new Intl.DateTimeFormat("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "Asia/Kolkata",
  }).format(new Date(value));
}

function formatMoney(value) {
  return new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 }).format(value);
}

function makeElement(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function setSignedIn(operator) {
  loginView.classList.add("hidden");
  dashboardView.classList.remove("hidden");
  accountBar.classList.remove("hidden");
  document.querySelector("#operatorName").textContent = operator.name;
}

function setSignedOut() {
  loginView.classList.remove("hidden");
  dashboardView.classList.add("hidden");
  accountBar.classList.add("hidden");
  showMessage(loginMessage, "");
}

async function signIn(path, body) {
  showMessage(loginMessage, "Signing in…");
  try {
    const operator = await request(path, body ? { method: "POST", body: JSON.stringify(body) } : { method: "POST" });
    setSignedIn(operator);
    await loadSubscribers();
  } catch (error) {
    showMessage(loginMessage, error.message, true);
  }
}

function renderRoster() {
  rosterList.replaceChildren();
  document.querySelector("#rosterCount").textContent = String(subscribers.length);
  document.querySelector("#subscriberCount").textContent = String(subscribers.length);
  document.querySelector("#creditCount").textContent = String(subscribers.reduce((sum, item) => sum + item.balance_credits, 0));
  document.querySelector("#lowCount").textContent = String(subscribers.filter((item) => item.low_balance).length);

  if (!subscribers.length) {
    rosterList.append(makeElement("p", "empty-roster", "No subscribers match that search."));
    return;
  }

  for (const subscriber of subscribers) {
    const button = makeElement("button", `roster-item${subscriber.id === selectedId ? " is-selected" : ""}`);
    button.type = "button";
    button.setAttribute("aria-pressed", String(subscriber.id === selectedId));
    button.addEventListener("click", () => selectSubscriber(subscriber.id));

    const identity = makeElement("span", "roster-identity");
    identity.append(makeElement("strong", "roster-name", subscriber.name));
    identity.append(makeElement("span", "roster-plan", subscriber.plan_name));

    const balance = makeElement("span", "roster-balance");
    balance.append(makeElement("strong", subscriber.low_balance ? "low-balance" : "", String(subscriber.balance_credits)));
    balance.append(makeElement("span", "roster-plan", "credits"));
    button.append(identity, balance);
    rosterList.append(button);
  }
}

function renderDetail(data) {
  const subscriber = data.subscriber;
  emptyDetail.classList.add("hidden");
  detail.classList.remove("hidden");
  detail.replaceChildren();

  const titleRow = makeElement("div", "detail-title-row");
  const title = makeElement("div");
  title.append(makeElement("p", "eyebrow", subscriber.status === "ACTIVE" ? "ACTIVE SUBSCRIBER" : subscriber.status));
  title.append(makeElement("h2", "detail-name", subscriber.name));
  title.append(makeElement("p", "muted", `${subscriber.handle} · ${subscriber.plan_name}`));
  titleRow.append(title);
  const balance = makeElement("div", "detail-balance");
  balance.append(makeElement("strong", subscriber.low_balance ? "low-balance" : "", String(subscriber.balance_credits)));
  balance.append(makeElement("span", "muted", "credits left"));
  titleRow.append(balance);
  detail.append(titleRow);

  const cycle = subscriber.cycle;
  const cycleCard = makeElement("div", "cycle-card");
  const cycleDates = makeElement("div");
  cycleDates.append(makeElement("span", "metric-label", "BILLING CYCLE"));
  cycleDates.append(makeElement("strong", "cycle-dates", `${formatDay(cycle.start_date)} – ${formatDay(cycle.end_date)}`));
  cycleDates.append(makeElement("span", "muted", `${cycle.days_left} days left · ${cycle.status.toLowerCase()}`));
  const due = makeElement("div", "cycle-due");
  due.append(makeElement("span", "metric-label", "PAID"));
  due.append(makeElement("strong", "", `${formatMoney(cycle.amount_paid_inr)} / ${formatMoney(cycle.amount_due_inr)}`));
  cycleCard.append(cycleDates, due);
  detail.append(cycleCard);

  const actions = makeElement("div", "detail-actions");
  const mealType = document.createElement("select");
  mealType.id = "mealType";
  mealType.setAttribute("aria-label", "Meal to record");
  for (const value of ["BREAKFAST", "LUNCH", "DINNER"]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = value[0] + value.slice(1).toLowerCase();
    mealType.append(option);
  }
  mealType.value = "LUNCH";
  const logButton = makeElement("button", "button button-primary", "Log 1 meal");
  logButton.type = "button";
  logButton.disabled = subscriber.status !== "ACTIVE";
  logButton.addEventListener("click", () => logMeal(subscriber.id, mealType.value, logButton));
  actions.append(mealType, logButton);
  detail.append(actions);
  detail.append(makeElement("p", "fine-print", "Logging a meal deducts one credit. If your assistant logs a meal, press Refresh to see the new balance."));

  const passCard = makeElement("div", "pass-card");
  const passInfo = makeElement("div");
  passInfo.append(makeElement("strong", "", "Subscriber pass"));
  passInfo.append(makeElement("span", "muted", "A read-only link for this subscriber."));
  const passActions = makeElement("div", "pass-actions");
  const passLink = document.createElement("a");
  passLink.className = "button button-secondary button-small";
  passLink.href = subscriber.pass_url;
  passLink.target = "_blank";
  passLink.rel = "noreferrer";
  passLink.textContent = "Open pass";
  const copyButton = makeElement("button", "button button-quiet button-small", "Copy link");
  copyButton.type = "button";
  copyButton.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(new URL(subscriber.pass_url, location.origin).href);
      showMessage(dashboardMessage, "Pass link copied.");
    } catch {
      showMessage(dashboardMessage, "Could not copy the link. Use Open pass instead.", true);
    }
  });
  passActions.append(passLink, copyButton);
  passCard.append(passInfo, passActions);
  detail.append(passCard);

  const activityHeader = makeElement("div", "activity-heading");
  activityHeader.append(makeElement("h3", "", "Recent activity"));
  activityHeader.append(makeElement("span", "muted", `${data.total_entries} total`));
  detail.append(activityHeader);
  const activity = makeElement("div", "activity-list");
  if (!data.entries.length) activity.append(makeElement("p", "empty-roster", "No ledger entries yet."));
  for (const entry of data.entries.slice(0, 8)) {
    const row = makeElement("div", "activity-row");
    const info = makeElement("div");
    info.append(makeElement("strong", "", entry.meal_type ? `${entry.meal_type[0]}${entry.meal_type.slice(1).toLowerCase()}` : entry.type));
    info.append(makeElement("span", "muted", `${formatInstant(entry.occurred_at)}${entry.voided ? " · reversed" : ""}`));
    row.append(info, makeElement("strong", entry.delta_credits < 0 ? "debit" : "credit", `${entry.delta_credits > 0 ? "+" : ""}${entry.delta_credits}`));
    activity.append(row);
  }
  detail.append(activity);
}

async function selectSubscriber(id) {
  selectedId = id;
  renderRoster();
  try {
    const data = await request(`/api/subscribers/${encodeURIComponent(id)}`);
    renderDetail(data);
  } catch (error) {
    showMessage(dashboardMessage, error.message, true);
  }
}

async function loadSubscribers() {
  showMessage(dashboardMessage, "");
  const query = document.querySelector("#searchInput").value.trim();
  const data = await request(`/api/subscribers${query ? `?search=${encodeURIComponent(query)}` : ""}`);
  subscribers = data.subscribers;
  if (!subscribers.some((item) => item.id === selectedId)) selectedId = subscribers[0]?.id ?? null;
  renderRoster();
  if (selectedId) await selectSubscriber(selectedId);
  else {
    detail.classList.add("hidden");
    emptyDetail.classList.remove("hidden");
  }
}

async function logMeal(id, mealType, button) {
  button.disabled = true;
  button.textContent = "Saving…";
  try {
    const result = await request(`/api/subscribers/${encodeURIComponent(id)}/meals`, {
      method: "POST",
      body: JSON.stringify({
        meal_type: mealType,
        occurred_at: new Date().toISOString(),
        source_note: "Logged from the operator dashboard",
        idempotency_key: crypto.randomUUID(),
      }),
    });
    showMessage(dashboardMessage, result.warnings?.length ? result.warnings.join(" ") : `${mealType.toLowerCase()} recorded for ${result.subscriber.name}.`);
    await loadSubscribers();
  } catch (error) {
    showMessage(dashboardMessage, error.message, true);
    button.disabled = false;
    button.textContent = "Log 1 meal";
  }
}

loginForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const form = new FormData(loginForm);
  void signIn("/api/auth/login", { email: form.get("email"), password: form.get("password") });
});

document.querySelector("#demoLoginButton").addEventListener("click", () => void signIn("/api/auth/demo"));
document.querySelector("#searchForm").addEventListener("submit", (event) => {
  event.preventDefault();
  void loadSubscribers().catch((error) => showMessage(dashboardMessage, error.message, true));
});
document.querySelector("#refreshButton").addEventListener("click", () =>
  void loadSubscribers().catch((error) => showMessage(dashboardMessage, error.message, true)));
document.querySelector("#logoutButton").addEventListener("click", async () => {
  try {
    await request("/api/auth/logout", { method: "POST" });
    setSignedOut();
  } catch (error) {
    showMessage(dashboardMessage, error.message, true);
  }
});

request("/api/me")
  .then((operator) => {
    setSignedIn(operator);
    return loadSubscribers();
  })
  .catch(() => setSignedOut());
