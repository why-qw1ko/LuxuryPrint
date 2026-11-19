import { bitmapPayload, renderReceipt } from "/bitmap.js";

const byId = (id) => document.getElementById(id);
const nav = [...document.querySelectorAll("[data-view]")];
const systemTheme = matchMedia("(prefers-color-scheme: dark)");
const defaultAccent = "#165dff";
const appearanceKey = "print-agent-appearance";
const maxImageBytes = 10 * 1024 * 1024;
const imageTypes = new Set(["image/png", "image/jpeg", "image/webp"]);
const dateFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" });
const deviceLabels = { online: "在线", offline: "离线", unpaired: "待配对" };
const jobLabels = { queued: "排队中", sent: "已派发", acked: "已交给打印队列", error: "提交失败", uncertain: "投递结果未知", cancelled: "已取消" };
const jobKinds = { text: "文案", bitmap: "黑白位图", raw: "原始指令" };

let principal = null;
let devices = [];
let jobs = [];
let preview = null;
let image = null;
let imageRevision = 0;
let imageLoading = false;
let printBusy = false;
let deviceBusy = false;
let confirmation = null;
let refreshId = 0;
let refreshPending = 0;
let previewFrame = 0;
let appearance = readAppearance();

function readAppearance() {
  try {
    const saved = JSON.parse(localStorage.getItem(appearanceKey));
    return {
      theme: ["system", "light", "dark"].includes(saved?.theme) ? saved.theme : "system",
      accent: /^#[\da-f]{6}$/i.test(saved?.accent ?? "") ? saved.accent : defaultAccent,
    };
  } catch {
    return { theme: "system", accent: defaultAccent };
  }
}

function luminance(red, green, blue) {
  const channels = [red, green, blue].map((value) => {
    const channel = value / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastColor(channels, dark) {
  const background = dark ? luminance(39, 39, 39) : luminance(230, 235, 243);
  const endpoint = dark ? 255 : 0;
  for (let step = 0; step <= 20; step += 1) {
    const adjusted = channels.map((value) => Math.round(value + (endpoint - value) * step / 20));
    const foreground = luminance(...adjusted);
    const contrast = (Math.max(background, foreground) + 0.05) / (Math.min(background, foreground) + 0.05);
    if (contrast >= 4.5) return `rgb(${adjusted.join(", ")})`;
  }
  return dark ? "#fff" : "#000";
}

function applyAppearance() {
  const dark = appearance.theme === "dark" || (appearance.theme === "system" && systemTheme.matches);
  const channels = [1, 3, 5].map((offset) => Number.parseInt(appearance.accent.slice(offset, offset + 2), 16));
  const root = document.documentElement;
  root.dataset.theme = dark ? "dark" : "light";
  root.style.setProperty("--accent", appearance.accent);
  root.style.setProperty("--accent-ink", luminance(...channels) <= 0.179 ? "#fff" : "#000");
  root.style.setProperty("--accent-text", contrastColor(channels, dark));
  byId("theme").value = appearance.theme;
  byId("accent").value = appearance.accent;
  byId("accent-value").textContent = appearance.accent.toUpperCase();
}

function saveAppearance() {
  applyAppearance();
  try {
    localStorage.setItem(appearanceKey, JSON.stringify(appearance));
  } catch {
    // The current theme still works when browser storage is disabled.
  }
}

function feedback(id, message = "", level = "error") {
  const element = byId(id);
  element.textContent = message;
  element.dataset.level = level;
  element.hidden = !message;
}

async function request(path, method = "GET", body) {
  const options = { method, cache: "no-store", credentials: "same-origin" };
  if (body !== undefined) {
    options.headers = { "Content-Type": "application/json" };
    options.body = JSON.stringify(body);
  }
  let response;
  try {
    response = await fetch(path, options);
  } catch {
    throw new Error("无法连接服务器，请稍后重试。");
  }
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(result?.error || "请求失败，请重试。");
    error.status = response.status;
    throw error;
  }
  return result;
}

function setSession(session, reason = "") {
  const previous = principal;
  principal = session;
  refreshId += 1;
  byId("startup").hidden = true;
  byId("workspace").hidden = !session;
  byId("login").hidden = Boolean(session);
  byId("sign-out").hidden = !session;
  if (session) {
    const isAdmin = session.role === "admin";
    byId("role-label").textContent = isAdmin ? "管理员" : "打印用户";
    byId("role-detail").textContent = isAdmin ? "可管理所有设备" : "仅访问已授权设备";
    byId("new-device").hidden = !isAdmin;
    switchView("compose");
    return;
  }

  if (previous) {
    byId("print-form").reset();
    byId("job-filter").value = "";
    devices = [];
    jobs = [];
    for (const id of ["device-dialog", "confirm-dialog"]) {
      if (byId(id).open) byId(id).close();
    }
    resetImage();
    renderDevices();
    renderJobs();
    feedback("print-feedback");
    byId("login-secret").focus();
  }
  feedback("login-feedback", reason);
}

function requestFailed(id, error) {
  if (error.status === 401 && principal) {
    setSession(null, "登录已失效，请重新登录。");
    return;
  }
  feedback(id, error.message);
}

function switchView(viewId, moveFocus = false) {
  for (const button of nav) {
    const active = button.dataset.view === viewId;
    byId(button.dataset.view).hidden = !active;
    if (active) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
  if (moveFocus) {
    const heading = byId(`${viewId}-title`);
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
  }
}

function statusChip(status, labels) {
  const chip = document.createElement("span");
  chip.className = "status-chip";
  chip.dataset.status = status;
  chip.textContent = labels[status] ?? "未知";
  return chip;
}

function tableCell(row, value) {
  const cell = row.insertCell();
  if (value instanceof Node) cell.append(value);
  else cell.textContent = value;
  return cell;
}

function actionButton(label, action, danger = false) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `button quiet small${danger ? " danger" : ""}`;
  button.textContent = label;
  button.addEventListener("click", action);
  return button;
}

function deviceStatus(device) {
  if (!device.paired) return "unpaired";
  return device.online ? "online" : "offline";
}

function updateDeviceSelection() {
  const select = byId("device-select");
  const previous = select.value;
  const paired = devices.filter((device) => device.paired);
  const choices = paired.map((device) => new Option(`${device.name} · ${deviceLabels[deviceStatus(device)]}`, device.id));
  select.replaceChildren(new Option(paired.length ? "请选择设备" : "暂无已配对设备", ""), ...choices);
  if (paired.some((device) => device.id === previous)) select.value = previous;
  else if (paired.length === 1) select.value = paired[0].id;
  select.disabled = !paired.length;
  updateDeviceHint();
}

function updateDeviceHint() {
  const device = devices.find((item) => item.id === byId("device-select").value);
  let hint = "";
  if (device?.online) hint = device.printer ? `Windows 打印机：${device.printer}` : "客户端在线，可接收任务。";
  else if (device) hint = "设备当前离线，任务会排队等待上线。";
  else if (!devices.some((item) => item.paired)) hint = "设备配对后即可提交任务。";
  byId("device-hint").textContent = hint;
  updateSubmitButton();
}

function renderDevices() {
  updateDeviceSelection();
  const rows = byId("device-rows");
  rows.replaceChildren();
  byId("device-empty").hidden = devices.length > 0;
  byId("device-empty-hint").textContent = principal?.role === "admin" ? "添加设备并取得配对码后，在 Windows 客户端完成连接。" : "请联系管理员确认设备授权。";
  byId("device-summary").textContent = `${devices.length} 台设备 · ${devices.filter((device) => device.online).length} 台在线`;

  for (const device of devices) {
    const row = rows.insertRow();
    tableCell(row, device.name).className = "title-4";
    tableCell(row, device.printer || "—");
    tableCell(row, statusChip(deviceStatus(device), deviceLabels));
    if (principal?.role === "admin") {
      const actions = document.createElement("div");
      actions.className = "table-actions";
      actions.append(
        actionButton(device.paired ? "重新配对" : "生成配对码", () => askPairing(device)),
        actionButton("撤销", () => askRevoke(device), true),
      );
      tableCell(row, actions);
    } else {
      tableCell(row, "—");
    }
  }
}

function renderJobs() {
  const filter = byId("job-filter").value;
  const visible = jobs.filter((job) => !filter || job.status === filter);
  const rows = byId("job-rows");
  rows.replaceChildren();
  byId("job-empty").hidden = visible.length > 0;
  for (const job of visible) {
    const row = rows.insertRow();
    const description = tableCell(row, jobKinds[job.kind] ?? "打印任务");
    const identifier = document.createElement("small");
    identifier.className = "caption-5 muted";
    identifier.textContent = job.id.slice(0, 8);
    identifier.title = job.id;
    description.append(identifier);
    tableCell(row, job.device_name);
    const time = document.createElement("time");
    const created = new Date(job.created_at);
    time.dateTime = created.toISOString();
    time.textContent = dateFormat.format(created);
    tableCell(row, time);
    const statusCell = tableCell(row, statusChip(job.status, jobLabels));
    if (job.error) {
      const detail = document.createElement("small");
      detail.className = "caption-5 muted";
      detail.textContent = job.error;
      statusCell.append(detail);
    }
    tableCell(row, job.status === "queued" ? actionButton("取消任务", () => askCancelJob(job), true) : "—");
  }
}

async function refresh() {
  if (!principal) return;
  const id = ++refreshId;
  refreshPending += 1;
  try {
    const [deviceResult, jobResult] = await Promise.all([request("/api/devices"), request("/api/jobs")]);
    if (id !== refreshId) return;
    const updatedDevices = deviceResult.devices;
    const deviceListChanged = JSON.stringify(devices.map(deviceDisplay)) !== JSON.stringify(updatedDevices.map(deviceDisplay));
    const jobsChanged = JSON.stringify(jobs) !== JSON.stringify(jobResult);
    devices = updatedDevices;
    jobs = jobResult;
    if (deviceListChanged || !byId("device-summary").textContent) renderDevices();
    if (jobsChanged || !byId("job-rows").childElementCount) renderJobs();
    feedback("workspace-feedback");
  } catch (error) {
    if (id === refreshId) requestFailed("workspace-feedback", error);
  } finally {
    refreshPending -= 1;
  }
}

function deviceDisplay({ id, name, printer, online, paired }) {
  return [id, name, printer, online, paired];
}

function updateSubmitButton() {
  byId("print-submit").disabled = printBusy || imageLoading || !preview || !byId("device-select").value;
}

function updatePreview() {
  const text = byId("print-text").value;
  const width = Number(byId("paper-width").value);
  const threshold = Number(byId("threshold").value);
  const canvas = byId("preview-canvas");
  byId("text-count").textContent = `${text.length} / 1500`;
  byId("threshold-value").value = threshold;
  byId("preview-paper").classList.toggle("is-wide", width === 576);
  const placeholder = byId("preview-placeholder");
  preview = null;
  let emptyLabel = "暂无打印内容";
  try {
    preview = renderReceipt(canvas, { text, image, width, threshold });
    if (byId("print-feedback").dataset.level === "preview") feedback("print-feedback");
  } catch (error) {
    emptyLabel = "暂无法生成预览";
    feedback("print-feedback", error.message, "preview");
  }
  byId("preview-size").textContent = preview ? `${preview.width} × ${preview.height} 点` : `宽度 ${width} 点`;
  placeholder.querySelector("p").textContent = emptyLabel;
  placeholder.hidden = Boolean(preview);
  canvas.hidden = !preview;
  updateSubmitButton();
}

function schedulePreview() {
  if (previewFrame) return;
  previewFrame = requestAnimationFrame(() => {
    previewFrame = 0;
    updatePreview();
  });
}

function resetImage() {
  imageRevision += 1;
  imageLoading = false;
  image?.close();
  image = null;
  byId("print-image").value = "";
  byId("image-file-name").textContent = "选择或拖入图片";
  byId("image-options").hidden = true;
  feedback("image-feedback");
  schedulePreview();
}

async function readImage(file) {
  if (!file) return;
  resetImage();
  if (!imageTypes.has(file.type) || file.size > maxImageBytes || file.size === 0) {
    feedback("image-feedback", "请选择不超过 10 MB 的 PNG、JPEG 或 WebP 图片。");
    return;
  }
  const revision = imageRevision;
  imageLoading = true;
  byId("image-file-name").textContent = "正在读取图片…";
  updateSubmitButton();
  try {
    const decoded = await createImageBitmap(file);
    if (revision !== imageRevision) {
      decoded.close();
      return;
    }
    if (decoded.width * decoded.height > 32_000_000) {
      decoded.close();
      throw new Error("图片尺寸过大，请缩小后重新选择。");
    }
    image = decoded;
    byId("image-file-name").textContent = file.name;
    byId("image-options").hidden = false;
  } catch (error) {
    if (revision !== imageRevision) return;
    byId("image-file-name").textContent = "选择或拖入图片";
    feedback("image-feedback", error instanceof DOMException ? "图片无法解码，请选择有效的图片文件。" : error.message);
  } finally {
    if (revision === imageRevision) {
      imageLoading = false;
      schedulePreview();
    }
  }
}

async function submitPrint(event) {
  event.preventDefault();
  if (printBusy || imageLoading) return;
  updatePreview();
  const deviceId = byId("device-select").value;
  if (!preview || !deviceId) return;
  const activeSession = principal;
  printBusy = true;
  updateSubmitButton();
  feedback("print-feedback", "正在提交任务…", "info");
  try {
    const job = await request("/api/print", "POST", { device_id: deviceId, bitmap: bitmapPayload(preview) });
    if (activeSession !== principal) return;
    feedback("print-feedback", job.agent_connected ? "任务已提交。可在打印记录中查看进度。" : "设备离线，任务已加入队列。", "success");
    await refresh();
  } catch (error) {
    if (activeSession === principal) requestFailed("print-feedback", error);
  } finally {
    printBusy = false;
    updateSubmitButton();
  }
}

function showCredentials(data, deviceName) {
  byId("device-form").hidden = true;
  byId("credential-view").hidden = false;
  byId("device-dialog-title").textContent = "设备配对信息";
  byId("credential-hint").textContent = `在「${deviceName}」的 Windows 客户端中输入服务器地址和配对码。`;
  byId("pairing-url").value = location.origin;
  byId("pairing-code").value = data.pairing_code;
  byId("pairing-expiry").textContent = `有效期至 ${dateFormat.format(data.expires_at)}，使用后失效。`;
  byId("operator-credential").hidden = !data.operator_key;
  byId("operator-key").value = data.operator_key ?? "";
  const dialog = byId("device-dialog");
  if (!dialog.open) dialog.showModal();
  byId("pairing-code").focus();
}

function askConfirm(title, details, label, action) {
  byId("confirm-title").textContent = title;
  byId("confirm-detail").textContent = details;
  const button = byId("confirm-action");
  button.textContent = label;
  button.disabled = false;
  feedback("confirm-feedback");
  confirmation = action;
  byId("confirm-dialog").showModal();
  byId("confirm-dismiss").focus();
}

function askPairing(device) {
  const renew = async () => {
    const data = await request(`/api/devices/${device.id}/pairing`, "POST");
    if (byId("confirm-dialog").open) byId("confirm-dialog").close();
    showCredentials(data, device.name);
    await refresh();
  };
  if (device.paired) {
    askConfirm("重新配对设备", `继续后「${device.name}」的旧客户端连接和凭证会失效，排队中的任务会保留。`, "重新配对", renew);
  } else {
    askConfirm("生成配对码", `为「${device.name}」生成一次性配对码，之前生成的配对码会失效。`, "生成配对码", renew);
  }
}

function askRevoke(device) {
  askConfirm("撤销设备", `撤销后「${device.name}」的客户端凭证和网页访问密钥会失效，排队任务会取消。`, "撤销设备", async () => {
    await request(`/api/devices/${device.id}`, "DELETE");
    await refresh();
  });
}

function askCancelJob(job) {
  askConfirm("取消打印任务", `取消发送给「${job.device_name}」的排队任务 ${job.id.slice(0, 8)}。`, "取消任务", async () => {
    await request(`/api/jobs/${job.id}`, "DELETE");
    await refresh();
  });
}

byId("theme").addEventListener("change", (event) => { appearance.theme = event.target.value; saveAppearance(); });
byId("accent").addEventListener("input", (event) => { appearance.accent = event.target.value; saveAppearance(); });
byId("reset-accent").addEventListener("click", () => { appearance.accent = defaultAccent; saveAppearance(); });
systemTheme.addEventListener("change", applyAppearance);
document.addEventListener("click", (event) => {
  const settings = byId("appearance");
  if (settings.open && !settings.contains(event.target)) settings.open = false;
});
byId("appearance").addEventListener("keydown", (event) => {
  if (event.key === "Escape" && byId("appearance").open) {
    byId("appearance").open = false;
    byId("appearance").querySelector("summary").focus();
  }
});

byId("login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector("button[type=submit]");
  const secret = byId("login-secret");
  button.disabled = true;
  feedback("login-feedback");
  try {
    const session = await request("/api/session", "POST", { secret: secret.value });
    secret.value = "";
    setSession(session);
    byId("main").focus();
    await refresh();
  } catch (error) {
    feedback("login-feedback", error.message);
    secret.select();
  } finally {
    button.disabled = false;
  }
});

byId("sign-out").addEventListener("click", async () => {
  const button = byId("sign-out");
  button.disabled = true;
  try {
    await request("/api/session", "DELETE");
    setSession(null);
  } catch (error) {
    requestFailed("workspace-feedback", error);
  } finally {
    button.disabled = false;
  }
});

for (const button of nav) button.addEventListener("click", () => switchView(button.dataset.view, true));
byId("job-filter").addEventListener("change", renderJobs);
byId("device-select").addEventListener("change", updateDeviceHint);
for (const [id, event] of [["print-text", "input"], ["paper-width", "change"], ["threshold", "input"]]) {
  byId(id).addEventListener(event, () => {
    feedback("print-feedback");
    schedulePreview();
  });
}
byId("print-image").addEventListener("change", (event) => readImage(event.target.files[0]));
byId("remove-image").addEventListener("click", resetImage);
const uploadZone = byId("upload-zone");
uploadZone.addEventListener("dragover", (event) => {
  event.preventDefault();
  uploadZone.classList.add("is-dragging");
});
uploadZone.addEventListener("dragleave", () => uploadZone.classList.remove("is-dragging"));
uploadZone.addEventListener("drop", (event) => {
  event.preventDefault();
  uploadZone.classList.remove("is-dragging");
  readImage(event.dataTransfer.files[0]);
});
byId("print-form").addEventListener("submit", submitPrint);

const deviceDialog = byId("device-dialog");
const closeDeviceDialog = deviceDialog.querySelector(".dialog-close button");
byId("new-device").addEventListener("click", () => {
  byId("device-form").reset();
  byId("device-dialog-title").textContent = "添加设备";
  byId("device-form").hidden = false;
  byId("credential-view").hidden = true;
  feedback("device-form-feedback");
  deviceDialog.showModal();
  byId("device-name").focus();
});
deviceDialog.addEventListener("cancel", (event) => { if (deviceBusy) event.preventDefault(); });
deviceDialog.addEventListener("close", () => {
  byId("pairing-code").value = "";
  byId("operator-key").value = "";
  feedback("credential-feedback");
});
byId("device-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector("button[type=submit]");
  const activeSession = principal;
  const name = byId("device-name").value.trim();
  if (!name) {
    feedback("device-form-feedback", "请输入设备名称。");
    return;
  }
  deviceBusy = true;
  closeDeviceDialog.disabled = true;
  button.disabled = true;
  feedback("device-form-feedback");
  try {
    const data = await request("/api/devices", "POST", { name });
    if (activeSession !== principal) return;
    showCredentials(data, data.device.name);
    await refresh();
  } catch (error) {
    if (activeSession === principal) requestFailed("device-form-feedback", error);
  } finally {
    deviceBusy = false;
    closeDeviceDialog.disabled = false;
    button.disabled = false;
  }
});

for (const button of document.querySelectorAll("[data-copy]")) {
  button.addEventListener("click", async () => {
    const input = byId(button.dataset.copy);
    try {
      await navigator.clipboard.writeText(input.value);
      feedback("credential-feedback", "已复制到剪贴板。", "success");
    } catch {
      input.focus();
      input.select();
      feedback("credential-feedback", "已选中文本，可手动复制。", "info");
    }
  });
}

byId("confirm-dialog").addEventListener("cancel", (event) => {
  if (byId("confirm-action").disabled) event.preventDefault();
});
byId("confirm-dialog").addEventListener("close", () => { confirmation = null; });
byId("confirm-action").addEventListener("click", async () => {
  const button = byId("confirm-action");
  const dismiss = byId("confirm-dismiss");
  button.disabled = true;
  dismiss.disabled = true;
  feedback("confirm-feedback");
  try {
    await confirmation?.();
    if (byId("confirm-dialog").open) byId("confirm-dialog").close();
  } catch (error) {
    requestFailed("confirm-feedback", error);
  } finally {
    button.disabled = false;
    dismiss.disabled = false;
  }
});

applyAppearance();
schedulePreview();
fetch(byId("agent-download").href, { method: "HEAD", cache: "no-store" })
  .then((response) => { byId("agent-download").hidden = !response.ok; })
  .catch(() => { byId("agent-download").hidden = true; });
try {
  setSession(await request("/api/session"));
  await refresh();
} catch (error) {
  setSession(null, error.status === 401 ? "" : error.message);
}
function refreshVisibleWorkspace() {
  if (!document.hidden && !refreshPending) void refresh();
}

setInterval(refreshVisibleWorkspace, 5000);
document.addEventListener("visibilitychange", refreshVisibleWorkspace);
