import { buildPrompt, promptTemplates } from "./prompt-templates.js?v=12";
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
const versionProgress = new Map();
const generationPhase = {
  preparing: "准备模型和素材", conditioning: "处理提示词和图片", sampling: "生成视频和音频",
  decoding: "解码视频和音频", encoding: "写入视频", finalizing: "整理生成结果",
};
const IMAGE_FORMATS = /^(image\/(jpeg|png|webp))$/;
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const TOTAL_IMAGE_BYTES = 27 * 1024 * 1024 - 64 * 1024;
const MAX_POLL_AGE = 45 * 60;
const DEFAULT_SHOT = { name: "", mode: "text", prompt: "", duration: 15, first_image: null, last_image: null, references: [] };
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

function providerFor(model) {
  return studio.providers[studio.models[model].provider];
}

function shotModel() {
  return studio.models[studio.settings.model];
}

function templateFor(mode) {
  const { modes, seedance } = shotModel();
  return modes.includes(mode) && (mode !== "text" || seedance) ? promptTemplates[mode] : null;
}

function showRatio(ratio) {
  return ratio === "adaptive" ? "自动适配" : ratio;
}

function showResolution(resolution) {
  return resolution === "4k" ? "4K" : resolution;
}

function keyStorage(provider, base) {
  return `${provider.storage}:${base || provider.base_url}`;
}

function key(provider, base) {
  return localStorage.getItem(keyStorage(provider, base)) || "";
}

function savedApiBase(model) {
  const providerId = studio.models[model].provider;
  const provider = studio.providers[providerId];
  const saved = studio.settings.api_bases?.[providerId];
  return provider.base_urls.includes(saved) ? saved : provider.base_url;
}

async function api(path, { method = "GET", data, provider, base, headers = {}, raw = false } = {}) {
  const body = data === undefined ? undefined : JSON.stringify(data);
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (base) headers["X-Video-API-Base"] = base;
  const savedKey = provider && key(provider, base);
  if (savedKey) headers[provider.header] = savedKey;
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
    const { name, mode, prompt, duration, first_image, last_image, references, ratio = "", generate_audio = true } = shot;
    drafts.set(shot.id, { name, mode, prompt, duration, ratio, generate_audio, first_image, last_image, references: [...references] });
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
    const text = shot.kind === "upload" ? "已上传" : isGenerating(shot) ? "生成中" : shot.selected ? "已选片" : "待选片";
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
  const model = shotModel();
  box.hidden = draft.mode === "text" || !model.modes.includes(draft.mode);
  if (box.hidden) {
    box.replaceChildren();
    return;
  }
  let items = "";
  let hint = model.adaptive_modes.includes(draft.mode) ? "支持 JPG、PNG、WebP。画面比例随关键帧自动适配。"
    : "支持 JPG、PNG、WebP。指定比例与图片比例不同时，方舟可能会裁剪画面。";
  if (draft.mode === "first" || draft.mode === "both") {
    items += draft.first_image ? thumbnail(draft.first_image, "first_image", "首帧") : uploadTile("first_image", "添加首帧");
  }
  if (draft.mode === "last" || draft.mode === "both") {
    items += draft.last_image ? thumbnail(draft.last_image, "last_image", "尾帧") : uploadTile("last_image", "添加尾帧");
  }
  if (draft.mode === "reference") {
    items = draft.references.map((id, index) => thumbnail(id, "references", `参考图 ${index + 1}`)).join("");
    if (draft.references.length < model.max_references) items += uploadTile("references", "添加参考图", true);
    hint = draft.references.length
      ? `提示词中的 ${model.seedance ? "图片1、图片2" : "<Picture 1>、<Picture 2>"} 按这里的顺序对应图片。移除图片后请核对编号。`
      : `可选择 1–${model.max_references} 张角色、场景或道具参考图。选好图片后可用模板标注用途。`;
    if (draft.references.length > model.max_references) hint += ` 当前模型最多使用 ${model.max_references} 张，请移除多余引用。`;
  }
  if (model.seedance) hint += " 方舟限制直接上传含真人脸的素材。";
  box.innerHTML = `<h3>${draft.mode === "reference" ? "参考素材" : "画面帧"}</h3>
    <p class="help">${html(hint)}</p><div class="image-group">${items}</div>`;
  hydrate(box);
}

function renderShotFields(draft) {
  const model = shotModel();
  const supported = model.modes.includes(draft.mode);
  const auto = model.adaptive_modes.includes(draft.mode);
  const promptOptional = model.seedance && supported && draft.mode !== "text";
  $("shotPrompt").placeholder = promptOptional ? "可选。可描述动作、运镜或带引号的对白。" : "填写画面、人物动作、运镜或对白";
  $("shotPromptLabel").textContent = promptOptional ? "提示词（可选）" : "提示词";
  $("promptTemplateButton").hidden = !templateFor(draft.mode);
  const ratio = $("shotRatio");
  if (ratio) {
    ratio.disabled = auto;
    ratio.innerHTML = auto ? options({ adaptive: "根据首帧自动适配" }, "adaptive") : options({
      "": `跟随视频模型设置（${studio.settings.ratio}）`,
      ...Object.fromEntries([...model.ratios, "adaptive"].map((value) => [value, showRatio(value)])),
    }, [...model.ratios, "adaptive"].includes(draft.ratio) ? draft.ratio : "");
  }
  const message = $("modeHint");
  message.textContent = supported ? "" : `当前模型不支持「${studio.modes[draft.mode]}」，请选择新的生成方式。原图仍在素材库。`;
  message.hidden = supported;
  renderImages(draft);
}

function renderVersions(shot) {
  const pane = $("versions");
  if (!pane) return;
  const summary = JSON.stringify([shot.selected, shot.versions]);
  if (pane.dataset.summary !== summary) {
    pane.dataset.summary = summary;
    const uploaded = shot.kind === "upload";
    pane.innerHTML = shot.versions.length ? `<div class="version-grid">${shot.versions.map((version, index) => {
      const selected = shot.selected === version.id;
      const modelLabel = studio.models[version.model]?.label || version.model;
      const ready = version.state === "ready";
      const image = ready
        ? `<video data-blob="clips/${version.id}" controls preload="metadata" playsinline aria-label="${uploaded ? "上传视频预览" : `版本 ${index + 1}`}"></video>`
        : `<div class="version-placeholder muted" data-progress-version="${version.id}">${html(versionProgress.get(version.id) || statusText[version.state] || "等待处理")}</div>`;
      return `<article class="version ${selected ? "selected" : ""}">
        ${image}<div class="version-info">
          <div class="version-meta"><strong>${uploaded ? "上传视频" : `版本 ${index + 1}`}</strong>
          ${selected ? '<span class="chosen">已选用</span>' : `<span class="muted">${statusText[version.state]}</span>`}</div>
          <p class="help">${Math.round(version.duration * 100) / 100} 秒 · ${uploaded ? "原视频" : html(studio.modes[version.mode])} · ${now(version.created)}</p>
          ${modelLabel ? `<p class="help">${html(modelLabel)}${version.steps ? ` · ${version.steps} 步` : ""}</p>` : ""}
          ${version.error ? `<p class="error">${html(version.error)}</p>` : ""}
          <div class="version-actions">
            ${ready && !selected ? `<button class="button secondary small" data-version="${version.id}">选用这个版本</button>` : ""}
            ${ready ? `<button class="button secondary small" data-clip-download="${version.id}">下载视频</button>` : ""}
            ${version.state === "failed" && version.task_id && version.canResume ? `<button class="button secondary small" data-resume="${version.id}">重新获取视频</button>` : ""}
            ${!uploaded && !activeStates.has(version.state) ? `<button class="button secondary small remove" data-delete-version="${version.id}">删除版本</button>` : ""}
          </div>
        </div></article>`;
    }).reverse().join("")}</div>` : '<p class="empty">生成后，可预览并选用任意成功的版本。</p>';
    hydrate(pane);
  }
  editor.querySelector("[data-delete]").disabled = isGenerating(shot);
  if (shot.kind === "upload") return;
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
  const index = studio.shots.indexOf(shot);
  const uploaded = shot.kind === "upload";
  const heading = `<div class="editor-top">
      <h2>镜头 ${String(index + 1).padStart(2, "0")}</h2>
      <div class="tools">
        <button type="button" class="button icon" data-move="up" ${index === 0 ? "disabled" : ""} aria-label="上移镜头" title="上移镜头">↑</button>
        <button type="button" class="button icon" data-move="down" ${index === studio.shots.length - 1 ? "disabled" : ""} aria-label="下移镜头" title="下移镜头">↓</button>
        <button type="button" class="button icon remove" data-delete ${isGenerating(shot) ? "disabled" : ""}>${uploaded ? "删除上传视频" : "移除镜头"}</button>
      </div>
    </div>`;
  if (uploaded) {
    editor.innerHTML = `${heading}<section class="versions"><h3 class="upload-name">${html(shot.name)}</h3><div id="versions"></div></section>`;
    renderVersions(shot);
    return;
  }
  const draft = draftFor(shot);
  const model = shotModel();
  const modes = Object.fromEntries(model.modes.map((mode) => [mode, studio.modes[mode]]));
  const supported = model.modes.includes(draft.mode);
  editor.innerHTML = `${heading}
    <form class="panel" id="shotForm">
      <p class="help shot-model">${html(model.label || studio.settings.model)} · ${html(showResolution(studio.settings.resolution))} · 单镜 ${model.min_duration}–${model.max_duration} 秒</p>
      <div class="form-grid">
        <label class="field name-field">镜头名称<input name="name" maxlength="120" placeholder="可选" value="${html(draft.name)}"></label>
        <label class="field">生成方式<select name="mode" required>${supported ? "" : '<option value="" selected disabled>请选择</option>'}${options(modes, draft.mode)}</select></label>
        <label class="field">时长（秒）<input name="duration" type="number" min="${model.min_duration}" max="${model.max_duration}" step="1" required value="${Number.isFinite(draft.duration) ? draft.duration : ""}"></label>
      </div>
      <p class="help" id="modeHint" hidden></p>
      ${model.seedance ? `<div class="shot-options">
        <label class="field">镜头画面比例<select name="ratio" id="shotRatio"></select></label>
        <label class="check-field"><input name="generate_audio" type="checkbox" ${draft.generate_audio ? "checked" : ""}>生成同步声音</label>
      </div>` : ""}
      <div class="field prompt">
        <div class="prompt-top"><label id="shotPromptLabel" for="shotPrompt">提示词</label>
          <button type="button" class="button secondary small" id="promptTemplateButton" data-prompt-template
            aria-haspopup="dialog">提示词模板</button>
        </div>
        <textarea id="shotPrompt" name="prompt" maxlength="7000" rows="4" placeholder="填写画面、人物动作、运镜或对白">${html(draft.prompt)}</textarea>
      </div>
      <div class="images" id="imageBox"></div>
      <div class="form-actions">
        <span class="help save-status" id="saveState" aria-live="polite"></span>
        <button type="button" class="button secondary" data-save>保存镜头</button>
        <button type="submit" id="generateButton" class="button primary">生成视频</button>
      </div>
    </form>
    <section class="versions"><h3>视频版本</h3><div id="versions"></div></section>`;
  renderShotFields(draft);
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

async function getVideoDuration(file) {
  const url = URL.createObjectURL(file);
  const video = document.createElement("video");
  let timeout;
  try {
    await new Promise((resolve, reject) => {
      video.onloadedmetadata = resolve;
      video.onerror = () => reject(new Error("无法读取这个视频。请尝试浏览器支持的 MP4、MOV 或 WebM。"));
      timeout = setTimeout(() => reject(new Error("读取视频超时。")), 15000);
      video.preload = "metadata";
      video.src = url;
    });
    if (!video.videoWidth || !Number.isFinite(video.duration) || video.duration <= 0) {
      throw new Error("请选择有画面且时长有效的视频。");
    }
    return video.duration;
  } finally {
    clearTimeout(timeout);
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(url);
  }
}

$("insertVideo").addEventListener("change", (event) => {
  const [file] = event.target.files;
  event.target.value = "";
  if (!file) return;
  const after = currentId;
  void action(async () => {
    const duration = await getVideoDuration(file);
    const id = newId();
    const clip = { id: newId(), created: Date.now() / 1000, state: "ready", duration, filename: file.name };
    const shot = { ...DEFAULT_SHOT, id, kind: "upload", name: file.name, duration, selected: clip.id, versions: [clip] };
    await persist((state) => {
      const index = state.shots.findIndex((item) => item.id === after);
      state.shots.splice(index + 1, 0, shot);
    }, [["clips", clip.id, file]]);
    currentId = id;
    render(true);
  });
});

function changed(shot, draft, name, value) {
  draft[name] = value;
  dirty.add(shot.id);
  if (currentId === shot.id) updateSaveLabel();
}

function applyFormInput(event) {
  const input = event.target;
  const shot = current();
  if (!shot || shot.kind === "upload" || !["prompt", "name", "mode", "duration", "ratio", "generate_audio"].includes(input.name)) return;
  const draft = draftFor(shot);
  const value = input.name === "duration" ? input.valueAsNumber : input.type === "checkbox" ? input.checked : input.value;
  changed(shot, draft, input.name, value);
  if (input.name === "name") renderSidebar();
}

function openPromptTemplate(draft) {
  const template = templateFor(draft.mode);
  if (!template) return;
  const { seedance } = shotModel();
  let references = "";
  if (draft.mode === "reference") {
    if (!draft.references.length) {
      say("请先为这个镜头选择参考图。", true);
      return;
    }
    const examples = ["主角的脸型、发型和服装", "咖啡馆的布局和窗边光线", "杯子的造型和颜色"];
    references = draft.references.map((id, index) => {
      const asset = studio.assets.find((asset) => asset.id === id);
      const label = `参考图 ${index + 1}${asset ? ` · ${asset.name}` : ""}`;
      return `<label class="field">${html(label)}
        <input name="reference" maxlength="250" required placeholder="如${examples[index] || "同一人物的侧脸或服装细节"}">
      </label>`;
    }).join("");
  }
  $("promptTemplateTitle").textContent = template.title;
  $("promptTemplateFields").innerHTML = references + template.fields
    .filter(({ name }) => name !== "sound" || !seedance || draft.generate_audio)
    .map(({ name, label, example, required }) =>
      `<label class="field">${label}<textarea name="${name}" rows="2" maxlength="600" ${required ? "required" : ""}
        placeholder="${html(example)}"></textarea></label>`).join("");
  $("promptTemplateApply").textContent = draft.prompt.trim() ? "追加到提示词" : "填入提示词";
  $("promptTemplateError").hidden = true;
  $("promptTemplateDialog").showModal();
  $("promptTemplateFields").querySelector("input, textarea").focus();
}

$("promptTemplateForm").addEventListener("submit", (event) => {
  event.preventDefault();
  const shot = current();
  const draft = draftFor(shot);
  const form = event.currentTarget;
  const error = $("promptTemplateError");
  const missing = Array.from(form.querySelectorAll("[required]")).find((field) => !field.value.trim());
  if (missing) {
    error.textContent = "请补全必填项。";
    error.hidden = false;
    missing.focus();
    return;
  }
  const entered = new FormData(form);
  const references = entered.getAll("reference").map((purpose) => purpose.trim());
  const values = Object.fromEntries(Array.from(entered, ([name, value]) => [name, value.trim()]));
  const prompt = buildPrompt(templateFor(draft.mode), values, references, shotModel().seedance);
  const textarea = $("shotPrompt");
  const prefix = draft.prompt.trim() ? `${draft.prompt}\n\n` : "";
  if (prefix.length + prompt.length > textarea.maxLength) {
    error.textContent = "填入后会超过 7000 字，先缩短原有提示词或本次填写的内容。";
    error.hidden = false;
    return;
  }
  textarea.value = prefix + prompt;
  changed(shot, draft, "prompt", textarea.value);
  $("promptTemplateDialog").close();
  textarea.focus();
  textarea.setSelectionRange(prefix.length, prefix.length);
});

function assignImages(shot, field, ids) {
  const draft = draftFor(shot);
  const selection = field === "references" ? [...new Set([...draft.references, ...ids])] : ids[0];
  const limit = shotModel().max_references;
  if (field === "references" && selection.length > limit) throw new Error(`当前模型最多使用 ${limit} 张参考图。`);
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
    ? (field === "references" ? `还可选择 ${Math.max(0, shotModel().max_references - references.length)} 张参考图。` : "选择一张 JPG、PNG 或 WebP 图片。")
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
    else if (librarySelection.size + draftFor(shot).references.length < shotModel().max_references) librarySelection.add(asset);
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

async function imageData(id, seedance, budget) {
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
  let oversized = false;
  try {
    const { width, height } = bitmap;
    if (width / height < 0.4 || width / height > 2.5) {
      throw new Error(`图片「${item.name}」的宽高比需在 0.4 至 2.5 之间。`);
    }
    const minEdge = seedance ? 300 : 256;
    const maxEdge = budget < MAX_IMAGE_BYTES ? 1600 : 2048;
    const factor = Math.min(maxEdge / Math.max(width, height), Math.max(1, minEdge / Math.min(width, height)));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(width * factor);
    canvas.height = Math.round(height * factor);
    canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    for (const [format, quality] of [["image/webp", 0.88], ["image/jpeg", 0.85], ["image/jpeg", 0.70], ["image/png"]]) {
      const candidate = await new Promise((resolve) => canvas.toBlob(resolve, format, quality)).catch(() => null);
      // Browsers can return PNG when the requested encoder is unavailable.
      if (!candidate?.size || !IMAGE_FORMATS.test(candidate.type)) continue;
      if (candidate.size <= budget) {
        encoded = candidate;
        break;
      }
      oversized = true;
    }
  } finally {
    bitmap.close();
  }
  if (!encoded) {
    throw new Error(oversized ? `图片「${item.name}」压缩后仍超过本次上传的大小限制，请缩小图片后重试。`
      : `浏览器无法处理图片「${item.name}」，请用 JPG 或 PNG 图片重试。`);
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error(`无法读取图片「${item.name}」。`));
    reader.readAsDataURL(encoded);
  });
}

async function updateVersion(shotId, id, values, blob) {
  if (values.state && values.state !== "running") versionProgress.delete(id);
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
  const capabilities = shotModel();
  const { seedance, max_references: maxReferences } = capabilities;
  if (!capabilities.modes.includes(draft.mode)) throw new Error("请选择当前模型支持的生成方式。");
  if (!draft.prompt.trim() && (draft.mode === "text" || !seedance)) throw new Error("请填写镜头提示词。");
  const ids = {
    text: [], first: [draft.first_image], last: [draft.last_image],
    both: [draft.first_image, draft.last_image], reference: draft.references,
  }[draft.mode];
  if (ids.some((id) => !id) || (draft.mode === "reference" && !ids.length)) {
    throw new Error("请选齐该生成方式所需的图片。");
  }
  if (draft.mode === "reference" && ids.length > maxReferences) {
    throw new Error(`当前模型最多使用 ${maxReferences} 张参考图。`);
  }
  const { model, resolution, ratio } = studio.settings;
  const provider = providerFor(model);
  const base = savedApiBase(model);
  if (!key(provider, base) && !(base === provider.base_url && provider.has_key)) {
    throw new Error(`请先在「视频模型设置」填写 ${provider.name} 的 API Key。`);
  }
  const images = [];
  const budget = Math.min(MAX_IMAGE_BYTES, Math.floor(TOTAL_IMAGE_BYTES / Math.max(1, ids.length)));
  for (const id of ids) images.push(await imageData(id, seedance, budget));
  const shotRatio = (capabilities.adaptive_modes.includes(draft.mode) && seedance) ? "adaptive"
    : seedance && [...capabilities.ratios, "adaptive"].includes(draft.ratio) ? draft.ratio : ratio;
  const version = {
    id: newId(), created: Date.now() / 1000, state: "submitting",
    mode: draft.mode, duration: draft.duration, model, api_base: base,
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
      method: "POST", provider, base,
      data: { model, resolution, ratio: shotRatio, mode: draft.mode, prompt: draft.prompt.trim(), duration: draft.duration, images,
        ...(seedance ? { generate_audio: draft.generate_audio } : {}) },
    });
  } catch (error) {
    await updateVersion(shot.id, version.id, {
      state: "failed",
      error: error.status ? error.message : "连接中断，任务可能已到达生成服务。请先核实，再重试。",
    });
    return;
  }
  await updateVersion(shot.id, version.id, {
    state: "running", task_id: submission.task_id, started: Date.now() / 1000,
  });
  say(`已提交到 ${provider.name}。`);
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
    const parts = version.task_id.split(".");
    const prefix = parts.length === 3 ? parts[0] : "";
    const provider = Object.values(studio.providers).find((provider) => provider.task_prefix === prefix);
    const base = version.api_base;
    const { state, steps, phase, progress, queued, duration } = await api(path, { provider, base });
    if (state === "failed") {
      await updateVersion(shotId, version.id, {
        state, error: `${provider?.name || "视频生成服务"} 未能生成该镜头，请调整后重新生成。`,
      });
    } else if (state === "ready") {
      retrieving = true;
      const response = await api(`${path}/video`, { provider, base, raw: true });
      const blob = await response.blob();
      const expected = Number(response.headers.get("Content-Length"));
      const header = new Uint8Array(await blob.slice(4, 8).arrayBuffer());
      if (new TextDecoder().decode(header) !== "ftyp" || (expected && expected !== blob.size)) {
        throw new Error("收到的视频文件不完整。");
      }
      await updateVersion(shotId, version.id, { state, steps, error: null, canResume: false,
        ...(duration ? { duration } : {}) }, blob);
    } else {
      const elapsed = Math.max(0, Math.floor(Date.now() / 1000 - (version.started || version.created)));
      const details = [queued ? "排队中" : generationPhase[phase] || "生成中"];
      if (Number.isInteger(progress)) details.push(`${phase === "sampling" ? "采样 " : ""}${progress}%`);
      details.push(`已用时 ${Math.floor(elapsed / 60)} 分 ${elapsed % 60} 秒`);
      const text = details.join(" · ");
      versionProgress.set(version.id, text);
      const placeholder = editor.querySelector(`[data-progress-version="${CSS.escape(version.id)}"]`);
      if (placeholder) placeholder.textContent = text;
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
    renderShotFields(draft);
  }
  const field = input.dataset.upload;
  if (!field || !input.files?.length) return;
  const files = Array.from(input.files);
  input.value = "";
  if (files.some((file) => !IMAGE_FORMATS.test(file.type))) {
    say("请选择 JPG、PNG 或 WebP 图片。", true);
    return;
  }
  const limit = shotModel().max_references;
  if (field === "references" && draft.references.length + files.length > limit) {
    say(`当前模型最多使用 ${limit} 张参考图。`, true);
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
  const draft = shot.kind === "upload" ? null : draftFor(shot);
  if ("promptTemplate" in data) {
    openPromptTemplate(draft);
  } else if (data.pick) {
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
  } else if (data.clipDownload) {
    void action(async () => {
      const index = shot.versions.findIndex((version) => version.id === data.clipDownload && version.state === "ready");
      if (index < 0) return;
      const version = shot.versions[index];
      const name = version.filename || `镜头-${studio.shots.indexOf(shot) + 1}-版本-${index + 1}.mp4`;
      downloadUrl(await urlFor("clips", version.id), name);
    });
  } else if (data.deleteVersion) {
    const version = shot.versions.find((item) => item.id === data.deleteVersion);
    if (!version || activeStates.has(version.state) || !window.confirm("删除这个视频版本？")) return;
    void action(async () => {
      await persist((state) => {
        const saved = findShot(state, shot.id);
        saved.versions = saved.versions.filter((item) => item.id !== version.id);
        if (saved.selected === version.id) saved.selected = null;
      }, [], [["clips", version.id]]);
      release("clips", version.id);
      versionProgress.delete(version.id);
      render();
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
  } else if ("delete" in data && !isGenerating(shot)
      && window.confirm(shot.kind === "upload" ? "从项目中删除这段上传视频？" : "移除这个镜头和它的视频版本？")) {
    void action(async () => {
      await persist((state) => { state.shots = state.shots.filter((entry) => entry.id !== shot.id); },
        [], shot.versions.map((version) => ["clips", version.id]));
      for (const version of shot.versions) {
        release("clips", version.id);
        versionProgress.delete(version.id);
      }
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
    const { assemble } = await import("./assemble.js?v=12");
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

function fillModelDefaults(selected) {
  const id = $("modelField").value;
  const model = studio.models[id];
  const resolution = model.resolutions.includes(selected.resolution) ? selected.resolution : model.default_resolution;
  const ratio = model.ratios.includes(selected.ratio) ? selected.ratio : model.ratios[0];
  $("resolutionField").innerHTML = options(Object.fromEntries(model.resolutions.map((name) => [name, showResolution(name)])), resolution);
  $("ratioField").innerHTML = options(Object.fromEntries(model.ratios.map((value) => [value, showRatio(value)])), ratio);
}

function updateModelHint() {
  const model = studio.models[$("modelField").value];
  const resolution = $("resolutionField").value;
  const hints = [model.hint];
  if (model.seedance) hints.push("请先在火山方舟开通所选模型，再填写方舟 API Key。保存设置不会提交任务。");
  if (model.hevc_resolutions?.includes(resolution)) {
    hints.push("此档使用 HEVC，部分浏览器无法预览。首次试用建议选 720p。");
  }
  if (resolution === "4k") hints.push("4K 镜头可下载原片，浏览器合成按短边 1080 像素输出。");
  const hint = hints.filter(Boolean).join(" ");
  $("modelHint").textContent = hint;
  $("modelHint").hidden = !hint;
}

function setKeyVisible(visible) {
  $("keyField").type = visible ? "text" : "password";
  $("toggleKey").textContent = visible ? "隐藏密钥" : "显示密钥";
}

function apiBaseEntry() {
  return $("apiBaseField").value.trim().replace(/\/+$/, "");
}

function updateKeyField(reload = false) {
  const provider = providerFor($("modelField").value);
  const base = apiBaseEntry();
  const allowed = provider.base_urls.includes(base);
  const storage = allowed ? keyStorage(provider, base) : "";
  const savedKey = allowed ? key(provider, base) : "";
  const field = $("keyField");
  if (reload || field.dataset.storage !== storage) {
    field.value = savedKey;
    setKeyVisible(false);
  }
  field.dataset.storage = storage;
  field.disabled = !allowed || studio.shots.some(isGenerating);
  $("toggleKey").disabled = !allowed;
  $("apiEndpoint").textContent = allowed ? `提交接口 ${base}${provider.submit_path}`
    : "填写此模型已配置的服务地址。";
  $("keyHint").textContent = !allowed ? "确认服务地址后可填写密钥。"
    : field.disabled ? "视频任务正在进行，完成后可以修改密钥。"
    : savedKey ? "已填入这个地址在浏览器中保存的密钥。清空并保存可移除。"
    : base === provider.base_url && provider.has_key ? "已配置服务端密钥，留空即可使用。"
    : "填写这个 API 地址使用的密钥。";
}

function updateSettingsFields(reload = false) {
  const model = $("modelField").value;
  const provider = providerFor(model);
  const field = $("apiBaseField");
  if (reload || field.dataset.provider !== provider.storage) {
    field.value = savedApiBase(model);
    $("apiBaseOptions").replaceChildren(...provider.base_urls.map((url) => new Option(url, url)));
  }
  field.dataset.provider = provider.storage;
  $("modelId").textContent = `模型 ID ${studio.models[model].request_model || model}`;
  updateModelHint();
  updateKeyField(reload);
}

$("settingsButton").addEventListener("click", () => {
  if (!studio || busy) return;
  const models = Object.fromEntries(Object.entries(studio.models).map(([id, model]) => [id, model.label || id]));
  $("modelField").innerHTML = options(models, studio.settings.model);
  fillModelDefaults(studio.settings);
  updateSettingsFields(true);
  $("settingsError").hidden = true;
  $("settingsDialog").showModal();
});
$("modelField").addEventListener("change", () => {
  const model = $("modelField").value;
  fillModelDefaults(model === studio.settings.model ? studio.settings
    : studio.settings.model_defaults?.[model] || { ratio: studio.settings.ratio });
  updateSettingsFields();
});
$("resolutionField").addEventListener("change", updateModelHint);
$("apiBaseField").addEventListener("input", () => updateKeyField());
$("toggleKey").addEventListener("click", () => setKeyVisible($("keyField").type === "password"));
$("settingsDialog").addEventListener("close", () => {
  if ($("settingsDialog").open) return;
  $("keyField").value = "";
  setKeyVisible(false);
});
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
    const { key: entered, api_base, model, resolution, ratio } = Object.fromEntries(new FormData(event.target));
    const base = api_base.trim().replace(/\/+$/, "");
    const provider = providerFor(model);
    if (!provider.base_urls.includes(base)) throw new Error("此地址尚未配置，请选择列表中的地址。");
    const newKey = entered?.trim();
    if (newKey && !/^[!-~]{12,2048}$/.test(newKey)) throw new Error("API Key 格式无效。");
    await persist((state) => {
      const previous = state.settings;
      state.settings = {
        ...previous, model, resolution, ratio,
        api_bases: { ...previous.api_bases, [studio.models[model].provider]: base },
        model_defaults: {
          ...previous.model_defaults,
          [previous.model]: { resolution: previous.resolution, ratio: previous.ratio },
          [model]: { resolution, ratio },
        },
      };
    });
    if (newKey !== undefined && newKey !== key(provider, base)) {
      if (newKey) localStorage.setItem(keyStorage(provider, base), newKey);
      else localStorage.removeItem(keyStorage(provider, base));
    }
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
  for (const provider of Object.values(settings.providers)) {
    const legacyKey = localStorage.getItem(provider.storage);
    if (legacyKey) {
      if (!key(provider)) localStorage.setItem(keyStorage(provider), legacyKey);
      localStorage.removeItem(provider.storage);
    }
  }
  project = await readProject() || { settings: settings.defaults, shots: [], assets: [], exports: [] };
  if (!settings.models[project.settings.model]) {
    project = { ...project, settings: { ...project.settings, ...settings.defaults } };
  } else {
    const model = settings.models[project.settings.model];
    const { resolution, ratio } = project.settings;
    project = { ...project, settings: { ...project.settings,
      resolution: model.resolutions.includes(resolution) ? resolution : model.default_resolution,
      ratio: model.ratios.includes(ratio) ? ratio : model.ratios[0],
    } };
  }
  studio = { ...settings, ...project };
  if (studio.shots.some((shot) => shot.versions.some((version) => version.state === "submitting"))) {
    await persist((state) => {
      for (const shot of state.shots) {
        for (const version of shot.versions.filter((item) => item.state === "submitting")) {
          version.state = "failed";
          version.error = "浏览器在提交期间关闭，任务可能已到达生成服务。请先核实再重试。";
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
