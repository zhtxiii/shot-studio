import { commit, openStore, readMedia, readProject } from "./store.js";

const $ = (id) => document.getElementById(id);
const editor = $("editorPane");
const statusText = {
  queued: "排队中", submitting: "正在提交", running: "生成中",
  ready: "已完成", failed: "失败", rendering: "合成中",
};
const activeStates = new Set(["submitting", "running"]);
const urls = new Map();
const polls = new Set();
const IMAGE_FORMATS = /^(image\/(jpeg|png|webp))$/;
const KEY_NAME = "shot-studio-minimax-key";
const MAX_POLL_AGE = 45 * 60;
const DEFAULT_SHOT = { name: "", mode: "text", prompt: "", duration: 5, first_image: null, last_image: null, references: [] };
let project;

let writes = Promise.resolve();
let exportProgress = "";
let picker;
let librarySelection = new Set();
const drafts = new Map();
const dirty = new Set();
let studio;
let currentId;
let busy = false;
let toastTimer;

function html(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c]);
}

function options(items, value) {
  return Object.entries(items).map(([key, title]) =>
    `<option value="${html(key)}"${key === value ? " selected" : ""}>${html(title)}</option>`
  ).join("");
}

function now(seconds) {
  return new Date(seconds * 1000).toLocaleString("zh-CN", {
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
  });
}

function newId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, "0")).join("");
}

function key() {
  return localStorage.getItem(KEY_NAME) || "";
}

async function api(path, { method = "GET", data, provider = false, headers = {}, raw = false } = {}) {
  const body = data === undefined ? undefined : JSON.stringify(data);
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (provider && key()) headers["X-MiniMax-Key"] = key();
  const response = await fetch(`/api${path}`, { method, headers, body, cache: "no-store" });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    const error = new Error(typeof payload.detail === "string" ? payload.detail : "请求失败，请稍后再试。");
    error.status = response.status;
    throw error;
  }
  return raw ? response : response.json();
}

function persist(change, files = [], removals = []) {
  const work = writes.then(async () => {
    const next = structuredClone(project);
    change(next);
    await commit(next, files, removals);
    project = { ...next, revision: (next.revision || 0) + 1 };
    Object.assign(studio, project);
  });
  writes = work.catch(() => {});
  return work;
}

async function urlFor(kind, id) {
  const address = `${kind}/${id}`;
  if (!urls.has(address)) {
    urls.set(address, readMedia(kind, id).then((blob) => {
      if (!blob) throw new Error("这个文件在此浏览器中已丢失。");
      return URL.createObjectURL(blob);
    }).catch((error) => {
      urls.delete(address);
      throw error;
    }));
  }
  return urls.get(address);
}

function release(kind, id) {
  const address = `${kind}/${id}`;
  urls.get(address)?.then(URL.revokeObjectURL).catch(() => {});
  urls.delete(address);
}

function hydrate(pane) {
  for (const node of pane.querySelectorAll("[data-blob]")) {
    const [kind, id] = node.dataset.blob.split("/");
    void urlFor(kind, id).then((url) => {
      if (node.isConnected) node.src = url;
    }).catch(() => {
      if (node.isConnected) node.title = "这个文件在此浏览器中已丢失。";
    });
  }
}

function say(text, bad = false) {
  clearTimeout(toastTimer);
  const toast = $("toast");
  toast.hidden = false;
  toast.classList.toggle("bad", bad);
  toast.textContent = text;
  toastTimer = setTimeout(() => { toast.hidden = true; }, 4700);
}

function current() {
  return studio?.shots.find((shot) => shot.id === currentId);
}

function draftFor(shot) {
  if (!drafts.has(shot.id)) {
    const { name, mode, prompt, duration, first_image, last_image, references } = shot;
    drafts.set(shot.id, { name, mode, prompt, duration, first_image, last_image, references: [...references] });
  }
  return drafts.get(shot.id);
}

function isGenerating(shot) {
  return shot.versions.some((version) => activeStates.has(version.state));
}

function shotLabel(shot, index) {
  return drafts.get(shot.id)?.name?.trim() || shot.name || `镜头 ${String(index + 1).padStart(2, "0")}`;
}

function renderSidebar() {
  $("shotList").innerHTML = studio.shots.map((shot, index) => {
    const text = isGenerating(shot) ? "生成中" : shot.selected ? "已选片" : "待选片";
    return `<button class="shot-link" data-shot="${shot.id}" aria-current="${shot.id === currentId}">
      <span class="shot-number">${String(index + 1).padStart(2, "0")}</span>
      <span class="shot-label">${html(shotLabel(shot, index))}</span>
      <span class="shot-status ${shot.selected && !isGenerating(shot) ? "ready" : ""}">${text}</span>
    </button>`;
  }).join("");
  const ready = studio.shots.filter((shot) => shot.selected).length;
  $("overview").textContent = `${studio.shots.length} 个镜头 · ${ready} 个已选视频`;
  const outputRunning = Boolean(exportProgress);
  $("exportButton").disabled = outputRunning || !studio.shots.length || studio.shots.length !== ready;
  $("exportButton").textContent = outputRunning ? "正在合成…" : "合成 MP4";
}

function uploadTile(field, label, multiple = false) {
  return `<div class="asset-slot">
    <label class="upload-tile">＋ ${html(label)}
      <input type="file" aria-label="${html(label)}" accept="image/jpeg,image/png,image/webp"
        data-upload="${field}" ${multiple ? "multiple" : ""}>
    </label>
    <button class="button secondary small" type="button" data-pick="${field}">从素材库选</button>
  </div>`;
}

function thumbnail(id, field, label) {
  const name = studio.assets.find((asset) => asset.id === id)?.name || label;
  return `<figure class="thumb"><img data-blob="images/${id}" alt="${html(name)}">
    <button type="button" data-remove-image="${field}" data-image="${id}" aria-label="移除${html(label)}">×</button>
    <figcaption title="${html(name)}">${html(label)} · ${html(name)}</figcaption></figure>`;
}

function renderImages(draft) {
  const box = $("imageBox");
  box.hidden = draft.mode === "text";
  if (box.hidden) {
    box.replaceChildren();
    return;
  }
  let items = "";
  let hint = "支持 JPG、PNG、WebP。首尾帧决定生成片段的画面比例。";
  if (draft.mode === "first" || draft.mode === "both") {
    items += draft.first_image ? thumbnail(draft.first_image, "first_image", "首帧") : uploadTile("first_image", "添加首帧");
  }
  if (draft.mode === "last" || draft.mode === "both") {
    items += draft.last_image ? thumbnail(draft.last_image, "last_image", "尾帧") : uploadTile("last_image", "添加尾帧");
  }
  if (draft.mode === "reference") {
    items = draft.references.map((id, index) => thumbnail(id, "references", `参考图 ${index + 1}`)).join("");
    if (draft.references.length < 9) items += uploadTile("references", "添加参考图", true);
    hint = "可选择 1–9 张角色、场景或道具参考图。";
  }
  box.innerHTML = `<h3>${draft.mode === "reference" ? "参考素材" : "画面帧"}</h3>
    <p class="help">${hint}</p><div class="image-group">${items}</div>`;
  hydrate(box);
}

function renderVersions(shot) {
  const pane = $("versions");
  if (!pane) return;
  const summary = JSON.stringify([shot.selected, shot.versions]);
  if (pane.dataset.summary !== summary) {
    pane.dataset.summary = summary;
    pane.innerHTML = shot.versions.length ? `<div class="version-grid">${shot.versions.map((version, index) => {
      const selected = shot.selected === version.id;
      const image = version.state === "ready"
        ? `<video data-blob="clips/${version.id}" controls preload="metadata" playsinline aria-label="版本 ${index + 1}"></video>`
        : `<div class="version-placeholder muted">${statusText[version.state] || "等待处理"}</div>`;
      return `<article class="version ${selected ? "selected" : ""}">
        ${image}<div class="version-info">
          <div class="version-meta"><strong>版本 ${index + 1}</strong>
          ${selected ? '<span class="chosen">已选用</span>' : `<span class="muted">${statusText[version.state]}</span>`}</div>
          <p class="help">${version.duration} 秒 · ${html(studio.modes[version.mode])} · ${now(version.created)}</p>
          ${version.error ? `<p class="error">${html(version.error)}</p>` : ""}
          ${version.state === "ready" && !selected ? `<button class="button secondary small" data-version="${version.id}">选用这个版本</button>` : ""}
          ${version.state === "failed" && version.task_id && version.canResume ? `<button class="button secondary small" data-resume="${version.id}">重新获取视频</button>` : ""}
        </div></article>`;
    }).reverse().join("")}</div>` : '<p class="empty">生成后，可预览并选用任意成功的版本。</p>';
    hydrate(pane);
  }
  editor.querySelector("[data-delete]").disabled = isGenerating(shot);
  $("generateButton").disabled = busy || isGenerating(shot);
  $("generateButton").textContent = isGenerating(shot) ? "正在生成…" : shot.versions.length ? "再生成一个版本" : "生成视频";
}

function updateSaveLabel() {
  const status = $("saveState");
  if (status) status.textContent = dirty.has(currentId) ? "有未保存的修改" : "";
}

function renderEditor() {
  const shot = current();
  if (!shot) {
    editor.innerHTML = '<div class="blank"><div><span class="blank-icon" aria-hidden="true">▸</span><h2>添加第一个镜头</h2><button data-add class="button primary" type="button">＋ 添加镜头</button></div></div>';
    return;
  }
  const draft = draftFor(shot);
  const index = studio.shots.indexOf(shot);
  const durationMin = studio.models[studio.settings.model].min_duration;
  editor.innerHTML = `<div class="editor-top">
      <h2>镜头 ${String(index + 1).padStart(2, "0")}</h2>
      <div class="tools">
        <button type="button" class="button icon" data-move="up" ${index === 0 ? "disabled" : ""} aria-label="上移镜头" title="上移镜头">↑</button>
        <button type="button" class="button icon" data-move="down" ${index === studio.shots.length - 1 ? "disabled" : ""} aria-label="下移镜头" title="下移镜头">↓</button>
        <button type="button" class="button icon remove" data-delete ${isGenerating(shot) ? "disabled" : ""}>移除镜头</button>
      </div>
    </div>
    <form class="panel" id="shotForm">
      <div class="form-grid">
        <label class="field name-field">镜头名称<input name="name" maxlength="120" placeholder="可选" value="${html(draft.name)}"></label>
        <label class="field">生成方式<select name="mode">${options(studio.modes, draft.mode)}</select></label>
        <label class="field">时长（秒）<input name="duration" type="number" min="${durationMin}" max="15" step="1" required value="${draft.duration}"></label>
      </div>
      <label class="field prompt">提示词<textarea name="prompt" maxlength="7000" rows="4" placeholder="填写画面、人物动作、运镜或对白">${html(draft.prompt)}</textarea></label>
      <div class="images" id="imageBox"></div>
      <div class="form-actions">
        <span class="help save-status" id="saveState" aria-live="polite"></span>
        <button type="button" class="button secondary" data-save>保存镜头</button>
        <button type="submit" id="generateButton" class="button primary">生成视频</button>
      </div>
    </form>
    <section class="versions"><h3>视频版本</h3><div id="versions"></div></section>`;
  renderImages(draft);
  renderVersions(shot);
  updateSaveLabel();
}


function renderExports() {
  const pane = $("exportPane");
  pane.hidden = !studio.exports.length && !exportProgress;
  pane.innerHTML = `<h2>合成记录</h2>
    ${exportProgress ? `<p class="export-progress help" role="status">${html(exportProgress)}</p>` : ""}
    <div class="export-list">${studio.exports.map((entry) =>
      `<div class="export-row"><span>${now(entry.created)} · ${html(statusText[entry.state])}</span>
        ${entry.error ? `<span class="error">${html(entry.error)}</span>` : ""}
        ${entry.state === "ready" ? `<div class="export-actions"><button type="button" class="button secondary small" data-preview="${entry.id}">预览</button>
          <button type="button" class="button secondary small" data-download="${entry.id}">下载 MP4</button></div>` : ""}
      </div>`).join("")}</div>`;
}

function render(rebuild = false) {
  if (!current()) {
    currentId = studio.shots[0]?.id;
    rebuild = true;
  }
  renderSidebar();
  if (rebuild) renderEditor();
  else if (current()) renderVersions(current());
  renderExports();
  $("libraryButton").disabled = false;
  $("libraryCount").textContent = `${studio.assets.length} 个文件 · 保存在此浏览器，可在当前项目中复用。`;
}

async function action(work) {
  if (!studio) return;
  if (busy) {
    say("请等当前操作完成。");
    return;
  }
  busy = true;
  try {
    await work();
  } catch (error) {
    say(error.message || String(error), true);
  } finally {
    busy = false;
    if (current()) renderVersions(current());
  }
}

function findShot(state, id) {
  return state.shots.find((shot) => shot.id === id);
}

async function add() {
  await action(async () => {
    const id = newId();
    await persist((state) => state.shots.push({ ...DEFAULT_SHOT, id, selected: null, versions: [] }));
    currentId = id;
    render(true);
    editor.querySelector('textarea[name="prompt"]')?.focus();
  });
}

function changed(shot, draft, name, value) {
  draft[name] = value;
  dirty.add(shot.id);
  if (currentId === shot.id) updateSaveLabel();
}

function applyFormInput(event) {
  const input = event.target;
  const shot = current();
  if (!shot || !["prompt", "name", "mode", "duration"].includes(input.name)) return;
  const draft = draftFor(shot);
  changed(shot, draft, input.name, input.name === "duration" ? input.valueAsNumber : input.value);
  if (input.name === "name") renderSidebar();
}

function assignImages(shot, field, ids) {
  const draft = draftFor(shot);
  const selection = field === "references" ? [...new Set([...draft.references, ...ids])] : ids[0];
  if (field === "references" && selection.length > 9) throw new Error("一个镜头最多使用 9 张参考图。");
  changed(shot, draft, field, selection);
  if (currentId === shot.id) renderImages(draft);
}

async function addAssets(files) {
  const items = files.map((file) => ({
    id: newId(), name: file.name, type: file.type, size: file.size,
  }));
  await persist((state) => state.assets.push(...items), files.map((file, index) => ["images", items[index].id, file]));
  render();
  return items.map((item) => item.id);
}

function renderLibrary() {
  const shot = picker && findShot(studio, picker.shotId);
  const field = picker?.field;
  const references = field === "references" && shot ? draftFor(shot).references : [];
  const imagesOnly = Boolean(picker);
  const target = { first_image: "首帧", last_image: "尾帧", references: "参考图" }[field];
  $("libraryTitle").textContent = imagesOnly ? `从素材库选${target}` : "项目素材库";
  $("libraryHint").textContent = imagesOnly
    ? (field === "references" ? `还可选择 ${9 - references.length} 张参考图。` : "选择一张 JPG、PNG 或 WebP 图片。")
    : "文件保存在当前浏览器。JPG、PNG 和 WebP 可用作镜头素材。";
  $("libraryUpload").hidden = imagesOnly;
  $("libraryActions").hidden = !imagesOnly;
  $("libraryApply").disabled = librarySelection.size === 0;
  const items = imagesOnly
    ? studio.assets.filter((item) => IMAGE_FORMATS.test(item.type) && !references.includes(item.id))
    : studio.assets;
  $("libraryItems").innerHTML = items.length ? items.map((item) => {
    const art = IMAGE_FORMATS.test(item.type)
      ? `<img class="asset-art" data-blob="images/${item.id}" alt="">`
      : '<div class="asset-art file-art" aria-hidden="true">文件</div>';
    const name = `<span class="asset-name" title="${html(item.name)}">${html(item.name)}</span>`;
    if (imagesOnly) {
      return `<button type="button" class="asset-card asset-choice" data-asset="${item.id}"
        aria-pressed="${librarySelection.has(item.id)}">${art}${name}</button>`;
    }
    return `<article class="asset-card">${art}${name}<div class="asset-actions">
      <button type="button" class="button secondary small" data-asset-download="${item.id}">保存</button>
      <button type="button" class="button icon small" data-asset-delete="${item.id}" aria-label="移除 ${html(item.name)}">×</button>
    </div></article>`;
  }).join("") : `<p class="empty">${imagesOnly ? "暂无可选图片，可在镜头中添加图片。" : "添加本项目共用的图片或文件。"}</p>`;
  hydrate($("libraryItems"));
}

function openLibrary(target) {
  picker = target;
  librarySelection = new Set();
  renderLibrary();
  $("libraryDialog").showModal();
}

function detachImage(shot, id) {
  if (shot.first_image === id) shot.first_image = null;
  if (shot.last_image === id) shot.last_image = null;
  shot.references = shot.references.filter((item) => item !== id);
}

async function deleteAsset(id) {
  const used = [...studio.shots, ...drafts.values()].some((shot) =>
    shot.first_image === id || shot.last_image === id || shot.references.includes(id));
  if (!window.confirm(used ? "从素材库移除此文件，并从使用它的镜头解除引用？" : "从此浏览器移除此素材？")) return;
  await persist((state) => {
    state.assets = state.assets.filter((asset) => asset.id !== id);
    state.shots.forEach((shot) => detachImage(shot, id));
  }, [], [["images", id]]);
  for (const draft of drafts.values()) detachImage(draft, id);
  release("images", id);
  if (current()) renderImages(draftFor(current()));
  render();
  renderLibrary();
}

function downloadUrl(url, name) {
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
}

$("libraryButton").addEventListener("click", () => openLibrary(null));
$("libraryInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files);
  event.target.value = "";
  if (!files.length) return;
  void action(async () => {
    await addAssets(files);
    renderLibrary();
  });
});
$("libraryItems").addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button) return;
  const { asset, assetDownload, assetDelete } = button.dataset;
  if (asset && picker) {
    const shot = findShot(studio, picker.shotId);
    if (!shot) return;
    if (librarySelection.has(asset)) librarySelection.delete(asset);
    else if (picker.field !== "references") librarySelection = new Set([asset]);
    else if (librarySelection.size + draftFor(shot).references.length < 9) librarySelection.add(asset);
    for (const option of $("libraryItems").querySelectorAll("[data-asset]")) {
      option.setAttribute("aria-pressed", String(librarySelection.has(option.dataset.asset)));
    }
    $("libraryApply").disabled = librarySelection.size === 0;
  } else if (assetDownload) {
    void action(async () => {
      const item = studio.assets.find((entry) => entry.id === assetDownload);
      if (item) downloadUrl(await urlFor("images", item.id), item.name);
    });
  } else if (assetDelete) {
    void action(() => deleteAsset(assetDelete));
  }
});
$("libraryApply").addEventListener("click", () => {
  const shot = picker && findShot(studio, picker.shotId);
  if (shot && librarySelection.size) {
    assignImages(shot, picker.field, [...librarySelection]);
    $("libraryDialog").close();
  }
});

async function imageData(id) {
  const item = studio.assets.find((asset) => asset.id === id);
  const blob = item && await readMedia("images", id);
  if (!blob || !IMAGE_FORMATS.test(item.type)) throw new Error("请从素材库选择有效的 JPG、PNG 或 WebP 图片。");
  let bitmap;
  try {
    bitmap = await createImageBitmap(blob);
  } catch {
    throw new Error(`无法读取图片「${item.name}」。`);
  }
  let encoded;
  try {
    const { width, height } = bitmap;
    if (width / height < 0.4 || width / height > 2.5) {
      throw new Error(`图片「${item.name}」的宽高比需在 0.4 至 2.5 之间。`);
    }
    const factor = Math.min(2048 / Math.max(width, height), Math.max(1, 256 / Math.min(width, height)));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(width * factor);
    canvas.height = Math.round(height * factor);
    canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    encoded = await new Promise((resolve) => canvas.toBlob(resolve, "image/webp", 0.88));
  } finally {
    bitmap.close();
  }
  if (!encoded || encoded.type !== "image/webp") throw new Error("浏览器无法转换 WebP 图片。");
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error(`无法读取图片「${item.name}」。`));
    reader.readAsDataURL(encoded);
  });
}

async function updateVersion(shotId, id, values, blob) {
  await persist((state) => {
    const shot = findShot(state, shotId);
    const version = shot?.versions.find((entry) => entry.id === id);
    if (!version) throw new Error("镜头已经移除。");
    Object.assign(version, values);
    if (values.state === "ready" && !shot.selected) shot.selected = id;
  }, blob ? [["clips", id, blob]] : []);
  render();
}

async function generate(shot) {
  const draft = structuredClone(draftFor(shot));
  if (!draft.prompt.trim()) throw new Error("请填写镜头提示词。");
  const ids = {
    text: [], first: [draft.first_image], last: [draft.last_image],
    both: [draft.first_image, draft.last_image], reference: draft.references,
  }[draft.mode];
  if (ids.some((id) => !id) || (draft.mode === "reference" && !ids.length)) {
    throw new Error("请选齐该生成方式所需的图片。");
  }
  if (!key() && !studio.has_key) throw new Error("请先设置 MiniMax API Key。");
  const images = [];
  for (const id of ids) images.push(await imageData(id));
  const config = { ...studio.settings };
  const version = {
    id: newId(), created: Date.now() / 1000, state: "submitting",
    mode: draft.mode, duration: draft.duration, model: config.model,
  };
  await persist((state) => {
    const saved = findShot(state, shot.id);
    Object.assign(saved, draft);
    saved.versions.push(version);
  });
  if (JSON.stringify(draft) === JSON.stringify(draftFor(shot))) dirty.delete(shot.id);
  updateSaveLabel();
  render();
  let submission;
  try {
    submission = await api("/generate", {
      method: "POST", provider: true,
      data: { ...config, mode: draft.mode, prompt: draft.prompt.trim(), duration: draft.duration, images },
    });
  } catch (error) {
    await updateVersion(shot.id, version.id, {
      state: "failed",
      error: error.status ? error.message : "连接中断，任务可能已到达 MiniMax。请先在服务商后台核实，再重试。",
    });
    return;
  }
  await updateVersion(shot.id, version.id, {
    state: "running", task_id: submission.task_id, started: Date.now() / 1000,
  });
  say("已提交到 MiniMax。");
  void pollVersions();
}

async function pollVersion(shotId, version) {
  if (polls.has(version.id)) return;
  polls.add(version.id);
  let retrieving = false;
  try {
    if (Date.now() / 1000 - (version.started || version.created) > MAX_POLL_AGE) {
      await updateVersion(shotId, version.id, {
        state: "failed", canResume: true, error: "等待超时。可以重新查询同一个任务。",
      });
      return;
    }
    const path = `/tasks/${encodeURIComponent(version.task_id)}`;
    const { state } = await api(path, { provider: true });
    if (state === "failed") {
      await updateVersion(shotId, version.id, { state, error: "MiniMax 未能生成该镜头，请调整后重新生成。" });
    } else if (state === "ready") {
      retrieving = true;
      const response = await api(`${path}/video`, { provider: true, raw: true });
      const blob = await response.blob();
      const expected = Number(response.headers.get("Content-Length"));
      const header = new Uint8Array(await blob.slice(4, 8).arrayBuffer());
      if (new TextDecoder().decode(header) !== "ftyp" || (expected && expected !== blob.size)) {
        throw new Error("收到的视频文件不完整。");
      }
      await updateVersion(shotId, version.id, { state, error: null, canResume: false }, blob);
    }
  } catch (error) {
    if (retrieving || (error.status && error.status < 500)) {
      try {
        await updateVersion(shotId, version.id, {
          state: "failed", canResume: true, error: error.message || "视频回传失败。",
        });
      } catch (storageError) {
        say(storageError.message, true);
      }
    }
  } finally {
    polls.delete(version.id);
  }
}

async function pollVersions() {
  if (!studio) return;
  await Promise.all(studio.shots.flatMap((shot) => shot.versions.filter(
    (version) => version.state === "running" && version.task_id,
  ).map((version) => pollVersion(shot.id, version))));
}

editor.addEventListener("input", applyFormInput);
editor.addEventListener("change", (event) => {
  const input = event.target;
  const shot = current();
  if (!shot) return;
  const draft = draftFor(shot);
  if (input.name === "mode") {
    applyFormInput(event);
    renderImages(draft);
  }
  const field = input.dataset.upload;
  if (!field || !input.files?.length) return;
  const files = Array.from(input.files);
  input.value = "";
  if (files.some((file) => !IMAGE_FORMATS.test(file.type))) {
    say("请选择 JPG、PNG 或 WebP 图片。", true);
    return;
  }
  if (field === "references" && draft.references.length + files.length > 9) {
    say("一个镜头最多使用 9 张参考图。", true);
    return;
  }
  void action(async () => {
    assignImages(shot, field, await addAssets(files));
    say("已保存到项目素材库。");
  });
});

editor.addEventListener("submit", (event) => {
  if (event.target.id !== "shotForm") return;
  event.preventDefault();
  const shot = current();
  if (shot && !isGenerating(shot)) void action(() => generate(shot));
});

editor.addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button || busy) return;
  const data = button.dataset;
  if ("add" in data) {
    void add();
    return;
  }
  const shot = current();
  if (!shot) return;
  const draft = draftFor(shot);
  if (data.pick) {
    openLibrary({ shotId: shot.id, field: data.pick });
  } else if (data.removeImage) {
    changed(shot, draft, data.removeImage, data.removeImage === "references"
      ? draft.references.filter((id) => id !== data.image) : null);
    renderImages(draft);
  } else if ("save" in data) {
    if (!$("shotForm").reportValidity()) return;
    void action(async () => {
      const saved = structuredClone(draft);
      await persist((state) => Object.assign(findShot(state, shot.id), saved));
      if (JSON.stringify(saved) === JSON.stringify(draft)) dirty.delete(shot.id);
      updateSaveLabel();
      say("镜头已保存在此浏览器。");
    });
  } else if (data.version) {
    void action(async () => {
      await persist((state) => { findShot(state, shot.id).selected = data.version; });
      render();
    });
  } else if (data.resume) {
    void action(async () => {
      await updateVersion(shot.id, data.resume, {
        state: "running", started: Date.now() / 1000, error: null,
      });
      void pollVersions();
    });
  } else if (data.move) {
    void action(async () => {
      await persist((state) => {
        const index = state.shots.findIndex((item) => item.id === shot.id);
        const next = index + (data.move === "up" ? -1 : 1);
        if (next >= 0 && next < state.shots.length) {
          [state.shots[index], state.shots[next]] = [state.shots[next], state.shots[index]];
        }
      });
      render(true);
    });
  } else if ("delete" in data && !isGenerating(shot) && window.confirm("移除这个镜头和它的视频版本？")) {
    void action(async () => {
      await persist((state) => { state.shots = state.shots.filter((entry) => entry.id !== shot.id); },
        [], shot.versions.map((version) => ["clips", version.id]));
      for (const version of shot.versions) release("clips", version.id);
      dirty.delete(shot.id);
      drafts.delete(shot.id);
      render(true);
    });
  }
});

$("addButton").addEventListener("click", add);
$("shotList").addEventListener("click", (event) => {
  const shotId = event.target.closest("[data-shot]")?.dataset.shot;
  if (shotId && shotId !== currentId && !busy) {
    currentId = shotId;
    renderSidebar();
    renderEditor();
  }
});

$("exportButton").addEventListener("click", async () => {
  if (exportProgress || !studio?.shots.length || studio.shots.some((shot) => !shot.selected)) return;
  const chosen = studio.shots.map((shot) => shot.selected);
  const config = { ...studio.settings };
  exportProgress = "正在读取已选镜头…";
  render();
  try {
    const clips = await Promise.all(chosen.map((id) => readMedia("clips", id)));
    if (clips.some((blob) => !blob)) throw new Error("缺少已选镜头的视频，请重新选片。");
    const { assemble } = await import("./assemble.js");
    const result = await assemble(clips, config, (message) => {
      exportProgress = message;
      renderExports();
    });
    const entry = { id: newId(), state: "ready", created: Date.now() / 1000 };
    await persist((state) => state.exports.unshift(entry), [["exports", entry.id, result]]);
    say("成片已保存，可以预览和下载。");
  } catch (error) {
    say(error.message || "浏览器合成失败。", true);
  } finally {
    exportProgress = "";
    render();
  }
});

function exportName(id) {
  return `成片-${id.slice(0, 8)}.mp4`;
}

$("exportPane").addEventListener("click", (event) => {
  const data = event.target.closest("button")?.dataset;
  const id = data?.preview || data?.download;
  if (!id) return;
  void action(async () => {
    const url = await urlFor("exports", id);
    if (data.preview) {
      $("finalVideo").src = url;
      $("previewDownload").href = url;
      $("previewDownload").download = exportName(id);
      $("previewDialog").showModal();
    } else {
      downloadUrl(url, exportName(id));
    }
  });
});
$("previewDialog").addEventListener("close", () => {
  $("finalVideo").removeAttribute("src");
  $("finalVideo").load();
  $("previewDownload").removeAttribute("href");
});

function fillResolution(selected) {
  const model = studio.models[$("modelField").value];
  const resolution = model.resolutions.includes(selected) ? selected : model.resolutions.at(-1);
  $("resolutionField").innerHTML = options(Object.fromEntries(model.resolutions.map((name) => [name, name])), resolution);
}

$("settingsButton").addEventListener("click", () => {
  if (!studio || busy) return;
  $("modelField").innerHTML = options(Object.fromEntries(Object.keys(studio.models).map((name) => [name, name])), studio.settings.model);
  fillResolution(studio.settings.resolution);
  $("ratioField").innerHTML = options(Object.fromEntries(studio.ratios.map((ratio) => [ratio, ratio])), studio.settings.ratio);
  $("keyField").value = "";
  $("keyHint").textContent = key()
    ? "留空继续使用此浏览器已保存的密钥。"
    : studio.has_key ? "留空使用已有的服务密钥。自行填写的密钥保存在此浏览器。" : "填入 MiniMax 视频 API Key 后即可生成。";
  $("keyField").disabled = studio.shots.some(isGenerating);
  if ($("keyField").disabled) $("keyHint").textContent = "视频任务正在进行，完成后可以修改密钥。";
  $("settingsError").hidden = true;
  $("settingsDialog").showModal();
});
$("modelField").addEventListener("change", () => fillResolution($("resolutionField").value));
for (const dialog of document.querySelectorAll("dialog")) {
  dialog.addEventListener("click", (event) => {
    if (event.target.closest("[data-close]")) dialog.close();
  });
}
$("settingsForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const submit = event.submitter;
  if (submit) submit.disabled = true;
  try {
    const { key: entered = "", ...config } = Object.fromEntries(new FormData(event.target));
    const newKey = entered.trim();
    if (newKey && !/^[!-~]{12,2048}$/.test(newKey)) throw new Error("API Key 格式无效。");
    await persist((state) => { state.settings = config; });
    if (newKey) localStorage.setItem(KEY_NAME, newKey);
    $("settingsDialog").close();
    render(true);
    say("视频设置已保存在此浏览器。");
  } catch (error) {
    $("settingsError").textContent = error.message;
    $("settingsError").hidden = false;
  } finally {
    if (submit) submit.disabled = false;
  }
});

window.addEventListener("beforeunload", (event) => {
  if (dirty.size || exportProgress || studio?.shots.some(
    (shot) => shot.versions.some((version) => version.state === "submitting"),
  )) event.preventDefault();
});
window.addEventListener("focus", () => void pollVersions());
setInterval(() => void pollVersions(), 4000);

async function init() {
  const [settings] = await Promise.all([api("/config"), openStore()]);
  project = await readProject() || { settings: settings.defaults, shots: [], assets: [], exports: [] };
  studio = { ...settings, ...project };
  if (studio.shots.some((shot) => shot.versions.some((version) => version.state === "submitting"))) {
    await persist((state) => {
      for (const shot of state.shots) {
        for (const version of shot.versions.filter((item) => item.state === "submitting")) {
          version.state = "failed";
          version.error = "浏览器在提交期间关闭，任务可能已到达 MiniMax。请先核实再重试。";
        }
      }
    });
  }
  render(true);
  void pollVersions();
}

void init().catch((error) => {
  $("overview").textContent = "工作台加载失败";
  say(error.message, true);
});
