<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { fileName, isModelPath, loadModel, type Model } from "./viewer/model";
import { createViewport, type ViewMetrics } from "./viewer/viewport";
import { inspectScene, type DisplayMode, type SceneNode } from "./viewer/inspection";
import UVPreview from "./viewer/UVPreview.vue";
import DiagnosticsPanel from "./viewer/DiagnosticsPanel.vue";
import type { Texture } from "three";
import { createRenderEngine, type Backend, type BackendPreference, type RenderEngine } from "./viewer/renderer";

function savedPreferences() {
  try { return JSON.parse(localStorage.getItem("viewer-preferences") ?? "{}") ?? {}; }
  catch { return {}; }
}

const saved = savedPreferences();

const host = ref<HTMLElement>();
const ready = ref(false);
const backendPreference = ref<BackendPreference>(saved.backend === "webgpu" || saved.backend === "webgl" ? saved.backend : "auto");
const activeBackend = ref<Backend>();
const switchingBackend = ref(false);
const backendNotice = ref("");
const showSample = ref(true);
const showGrid = ref(saved.grid !== false);
const showAxes = ref(saved.axes === true);
const projection = ref<"perspective" | "orthographic">(saved.projection === "orthographic" ? "orthographic" : "perspective");
const studio = ref(saved.studio === true);
const exposure = ref(Number.isFinite(saved.exposure) ? Math.max(-3, Math.min(3, saved.exposure)) : 0);
const recent = ref<string[]>([]);
const full = ref(false);
const actionMessage = ref("");
const changeNotice = ref<"changed" | "unavailable">();
const measuring = ref(false);
const measureDistance = ref<number>();
const measureStarted = ref(false);
const uvOpen = ref(false);
const texturePreview = ref<{ url: string; name: string }>();
const loadTime = ref(0);
const modelBytes = ref(0);
const metrics = ref<ViewMetrics>();
const sampling = ref(false);
const dragging = ref(false);
const loading = ref(false);
const dialogOpen = ref(false);
const request = ref<{ path: string; folder?: string }>();
const displayedName = ref("");
const errorMessage = ref("");
const missingTextures = ref<string[]>([]);
const inspection = shallowRef<ReturnType<typeof inspectScene>>();
const selection = ref<string>();
const expanded = ref(new Set<string>());
const visibleNodes = shallowRef<Set<string>>();
const visibilityOverrides = new Map<string, boolean>();
const isolated = ref<string>();
const mode = ref<DisplayMode>("original");
const showBones = ref(false);
const materials = shallowRef<ReturnType<ReturnType<typeof createViewport>["materials"]>>([]);
const clips = shallowRef<{ name: string; duration: number }[]>([]);
const clipIndex = ref(0);
const playhead = ref(0);
const playing = ref(false);
const loop = ref(true);
const treePane = ref<HTMLElement>();
const propertyPane = ref<HTMLElement>();
const editor = ref<HTMLElement>();
type SidePanel = "scene" | "properties";
type InspectorPage = "node" | "model" | "diagnostics";
const narrowQuery = window.matchMedia("(max-width: 1000px)");
const narrow = ref(narrowQuery.matches);
const openPanels = ref({ scene: true, properties: true });
const overlayPanel = ref<SidePanel>();
const sceneVisible = computed(() => narrow.value ? overlayPanel.value === "scene" : openPanels.value.scene);
const propertiesVisible = computed(() => narrow.value ? overlayPanel.value === "properties" : openPanels.value.properties);
const panelWidths = ref({ scene: 224, properties: 264 });
const inspectorPage = ref<InspectorPage>("model");
const diagnosticCount = ref<number>();
const inspectorPages = [
  { id: "node", label: "节点" },
  { id: "model", label: "模型" },
  { id: "diagnostics", label: "诊断" },
] as const;
let panelDrag: { panel: SidePanel; start: number; width: number } | undefined;
watch([inspectorPage, selection], () => {
  if (propertyPane.value) propertyPane.value.scrollTop = 0;
}, { flush: "post" });
const chosenNode = computed(() => selection.value && inspection.value?.nodes.get(selection.value) || undefined);
const duration = computed(() => clips.value[clipIndex.value]?.duration ?? 0);
const numberFormat = new Intl.NumberFormat("zh-CN");
const dimensionFormat = new Intl.NumberFormat("zh-CN", { maximumSignificantDigits: 5 });
const slotLabels: Record<string, string> = {
  map: "颜色", normalMap: "法线", roughnessMap: "粗糙度", metalnessMap: "金属度",
  emissiveMap: "自发光", aoMap: "环境遮蔽", alphaMap: "透明度", bumpMap: "凹凸", specularMap: "高光",
};
const sceneRows = computed(() => {
  const rows: { node: SceneNode; depth: number }[] = [];
  function collect(node: SceneNode, depth: number) {
    rows.push({ node, depth });
    if (expanded.value.has(node.id)) node.children.forEach((child) => collect(child, depth + 1));
  }
  if (inspection.value) collect(inspection.value.tree, 0);
  return rows;
});
let viewport: ReturnType<typeof createViewport> | undefined;
let activeModel: Model | undefined;
let unlistenDrop: (() => void) | undefined;
let disposed = false;
let requestId = 0;
let watchTimer: ReturnType<typeof setInterval> | undefined;
let checkingFile = false;
let watchedModel: { path: string; folder?: string; stamp?: string } | undefined;
let textureRequestId = 0;

onMounted(() => {
  void switchBackend(backendPreference.value);
  try {
    if ("__TAURI_INTERNALS__" in window) {
      void invoke<string[]>("recent_models").then((paths) => { recent.value = paths; }).catch(console.error);
      watchTimer = setInterval(() => { void checkFile(); }, 900);
      const webview = getCurrentWebview();
      const listeners = [webview.onDragDropEvent(({ payload }) => {
        dragging.value = payload.type === "enter" || payload.type === "over";
      }), webview.listen<string[]>("model-files-dropped", ({ payload }) => {
        dragging.value = false;
        if (payload.length) void openPath(payload.find(isModelPath) ?? payload[0]);
      })];
      void Promise.allSettled(listeners).then((results) => {
        const stop = () => results.forEach((result) => {
          if (result.status === "fulfilled") result.value();
        });
        if (disposed) stop();
        else unlistenDrop = stop;
        for (const result of results) {
          if (result.status === "rejected") console.error("无法监听模型拖拽", result.reason);
        }
      });
    }
    window.addEventListener("keydown", onShortcut);
    window.addEventListener("click", dismissMenus);
    narrowQuery.addEventListener("change", updateNarrowLayout);
  } catch (error) {
    console.error("无法初始化桌面事件", error);
  }
});

onBeforeUnmount(() => {
  disposed = true;
  requestId++;
  unlistenDrop?.();
  clearInterval(watchTimer);
  window.removeEventListener("keydown", onShortcut);
  window.removeEventListener("click", dismissMenus);
  narrowQuery.removeEventListener("change", updateNarrowLayout);
  viewport?.dispose();
  activeModel?.dispose();
});

function updateNarrowLayout(event: MediaQueryListEvent) {
  narrow.value = event.matches;
  overlayPanel.value = undefined;
}

function togglePanel(panel: SidePanel) {
  if (narrow.value) overlayPanel.value = overlayPanel.value === panel ? undefined : panel;
  else openPanels.value[panel] = !openPanels.value[panel];
  if (panel === "scene" && sceneVisible.value) revealSelectedRow();
}

// 拖动和方向键共用宽度限制，给视口留出操作空间
function resizePanel(panel: SidePanel, width: number) {
  const max = Math.min(400, Math.floor((editor.value?.clientWidth ?? 1000) * 0.27));
  panelWidths.value[panel] = Math.max(180, Math.min(max, width));
}

function startPanelDrag(panel: SidePanel, event: PointerEvent) {
  if (event.button !== 0) return;
  const divider = event.currentTarget as HTMLElement;
  const sibling = panel === "scene" ? divider.previousElementSibling : divider.nextElementSibling;
  if (!sibling) return;
  divider.setPointerCapture(event.pointerId);
  panelDrag = { panel, start: event.clientX, width: sibling.getBoundingClientRect().width };
}

function movePanelDrag(event: PointerEvent) {
  const divider = event.currentTarget as HTMLElement;
  if (!panelDrag || !divider.hasPointerCapture(event.pointerId)) return;
  const { panel, start, width } = panelDrag;
  resizePanel(panel, width + (event.clientX - start) * (panel === "scene" ? 1 : -1));
}

function resizePanelWithKey(panel: SidePanel, event: KeyboardEvent) {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  event.preventDefault();
  const divider = event.currentTarget as HTMLElement;
  const sibling = panel === "scene" ? divider.previousElementSibling : divider.nextElementSibling;
  if (!sibling) return;
  const direction = event.key === "ArrowRight" ? 1 : -1;
  resizePanel(panel, sibling.getBoundingClientRect().width + 16 * direction * (panel === "scene" ? 1 : -1));
}

function dismissMenus(event: MouseEvent) {
  if (!(event.target instanceof Element)) return;
  const current = event.target.closest("details.popup");
  document.querySelectorAll<HTMLDetailsElement>(".popup[open]").forEach(menu => {
    if (menu !== current) menu.open = false;
  });
}

function closeMenu(event: Event) {
  const menu = (event.currentTarget as HTMLElement).closest("details");
  if (!menu) return;
  menu.open = false;
  menu.querySelector("summary")?.focus();
}

function applyPreferences(target = viewport) {
  target?.setGridVisible(showGrid.value);
  target?.setAxesVisible(showAxes.value);
  target?.setProjection(projection.value);
  target?.setLighting(studio.value, exposure.value);
}

watch([showGrid, showAxes, projection, studio, exposure], () => {
  applyPreferences();
  savePreferences();
});

function savePreferences() {
  try {
    localStorage.setItem("viewer-preferences", JSON.stringify({
      grid: showGrid.value, axes: showAxes.value, projection: projection.value,
      studio: studio.value, exposure: exposure.value, backend: backendPreference.value,
    }));
  } catch (error) { console.error(error); }
}

function formatReason(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

async function switchBackend(preference: BackendPreference, recovery?: string) {
  if (!host.value || switchingBackend.value || disposed || (!recovery && loading.value)) return;
  const element = host.value;
  const previous = viewport;
  const source = watchedModel;
  if (!recovery) {
    backendPreference.value = preference;
    savePreferences();
  } else {
    // 设备掉线后废弃仍在等待旧后端的加载请求
    requestId++;
    loading.value = false;
  }
  switchingBackend.value = true;
  backendNotice.value = recovery ?? "";
  let fallback: string | undefined;
  let engine: RenderEngine | undefined;
  let candidate: ReturnType<typeof createViewport> | undefined;
  let next: Model | undefined;
  try {
    let wanted: Backend = recovery || preference === "webgl" ? "webgl" : "webgpu";
    if (!recovery && previous && wanted === activeBackend.value) return;
    if (wanted === "webgpu") {
      try {
        engine = await createRenderEngine("webgpu");
      } catch (error) {
        wanted = "webgl";
        backendNotice.value = `WebGPU 无法启用 · ${formatReason(error)}。已回退到 WebGL 2。`;
      }
    }
    if (!recovery && previous && wanted === activeBackend.value) return;
    engine ??= await createRenderEngine(wanted);

    let stamp: string | undefined;
    const started = performance.now();
    if (source) {
      try {
        stamp = await invoke<string>("model_stamp", { path: source.path }).catch(() => undefined);
        // 后端可能支持不同压缩纹理格式，用目标 GPU 的能力重新解码模型
        next = await loadModel(source.path, engine.renderer, source.folder);
      } catch (error) {
        if (!recovery) throw error;
        backendNotice.value += `。${formatReason(error)}，请重新打开模型。`;
      }
    }
    if (disposed) return;

    const summary = next ? inspectScene(next.root) : undefined;
    candidate = createViewport(element, engine, {
      select: (id) => selectNode(id, true),
      playback: (time, isPlaying) => {
        playhead.value = time;
        playing.value = isPlaying;
      },
      measure: (distance, started) => {
        measureDistance.value = distance;
        measureStarted.value = !!started;
      },
    });
    applyPreferences(candidate);
    candidate.setModel(next, summary?.box);
    candidate.setSampleVisible(showSample.value);
    const nextViewport = candidate;
    engine.onLost((reason) => {
      if (viewport === nextViewport) void switchBackend("webgl", `WebGPU 设备中断 · ${reason}`);
    });
    previous?.dispose();
    activeModel?.dispose();
    viewport = candidate;
    activeModel = next;
    activeBackend.value = engine.backend;
    ready.value = true;
    candidate = undefined;
    engine = undefined;
    next = undefined;
    resetInspection(activeModel, summary);
    if (activeModel && source) {
      watchedModel = { path: source.path, folder: source.folder, stamp };
      request.value = { path: source.path, folder: source.folder };
      missingTextures.value = activeModel.missingTextures;
      errorMessage.value = "";
      loadTime.value = performance.now() - started;
      modelBytes.value = activeModel.bytes;
      changeNotice.value = undefined;
    } else if (recovery) {
      watchedModel = undefined;
      displayedName.value = "";
      missingTextures.value = [];
      changeNotice.value = undefined;
    }
    if (recovery) backendNotice.value += "。已回退到 WebGL 2。";
  } catch (error) {
    backendNotice.value = `无法切换渲染后端 · ${formatReason(error)}`;
    if (!previous && engine?.backend === "webgpu") fallback = `WebGPU 无法启用 · ${formatReason(error)}`;
    console.error(error);
  } finally {
    if (candidate) candidate.dispose();
    else engine?.dispose();
    next?.dispose();
    switchingBackend.value = false;
  }
  if (fallback) await switchBackend("webgl", fallback);
}

async function checkFile() {
  const source = watchedModel;
  if (!source || disposed || checkingFile || loading.value) return;
  checkingFile = true;
  try {
    const stamp = await invoke<string>("model_stamp", { path: source.path });
    if (source !== watchedModel) return;
    if (source.stamp === undefined) source.stamp = stamp;
    changeNotice.value = source.stamp === stamp ? undefined : "changed";
  } catch {
    if (source === watchedModel) changeNotice.value = "unavailable";
  } finally { checkingFile = false; }
}

async function openRecent(path: string, event: MouseEvent) {
  closeMenu(event);
  const id = requestId;
  try {
    await invoke("authorize_recent", { path });
    if (id === requestId) void openPath(path);
  } catch (error) {
    if (id === requestId) errorMessage.value = `无法打开「${fileName(path)}」`;
    console.error(error);
  }
}

async function toggleFullscreen() {
  try {
    const native = getCurrentWindow();
    const next = !(await native.isFullscreen());
    await native.setFullscreen(next);
    full.value = next;
  } catch (error) { console.error(error); }
}

async function saveScreenshot() {
  if (dialogOpen.value || switchingBackend.value || !viewport) return;
  dialogOpen.value = true;
  actionMessage.value = "";
  try {
    const png = await viewport.capture();
    const name = `${displayedName.value.replace(/\.(glb|fbx)$/i, "") || "模型预览"}.png`;
    const path = await invoke<string | null>("save_screenshot", { name, png: Array.from(new Uint8Array(await png.arrayBuffer())) });
    if (path) actionMessage.value = `已保存 ${fileName(path)}`;
  } catch (error) {
    actionMessage.value = "无法保存 PNG 截图";
    console.error(error);
  } finally { dialogOpen.value = false; }
}

function onShortcut(event: KeyboardEvent) {
  if (event.repeat || event.altKey) return;
  if (event.key === "Escape") {
    const menu = document.querySelector<HTMLDetailsElement>(".popup[open]");
    if (menu) {
      menu.open = false;
      menu.querySelector("summary")?.focus();
      return;
    }
    if (overlayPanel.value) {
      const panel = overlayPanel.value;
      overlayPanel.value = undefined;
      document.getElementById(`${panel}-toggle`)?.focus();
      return;
    }
  }
  if (event.key === "F11" || (event.key === "Escape" && full.value)) {
    event.preventDefault();
    void toggleFullscreen();
  } else if (event.ctrlKey && event.key.toLowerCase() === "o") {
    event.preventDefault();
    void choosePath("model");
  } else if (event.ctrlKey && event.key.toLowerCase() === "s") {
    event.preventDefault();
    void saveScreenshot();
  } else if (event.ctrlKey && event.key.toLowerCase() === "r") {
    event.preventDefault();
    if (!loading.value && request.value) void openPath(request.value.path, request.value.folder);
  }
}

async function sampleFrames() {
  if (!viewport || sampling.value || switchingBackend.value) return;
  const model = activeModel;
  sampling.value = true;
  try {
    const result = await viewport.sampleFrames();
    if (activeModel === model) metrics.value = result;
  } finally { sampling.value = false; }
}

async function showTexture(texture: Texture, name: string) {
  if (switchingBackend.value) return;
  const id = ++textureRequestId;
  try {
    const url = await viewport?.previewTexture(texture);
    if (id === textureRequestId) texturePreview.value = url ? { url, name } : undefined;
  } catch (error) {
    if (id !== textureRequestId) return;
    texturePreview.value = undefined;
    actionMessage.value = "无法预览所选贴图";
    console.error(error);
  }
}

function selectNode(id?: string, reveal = false) {
  selection.value = id;
  const object = chosenNode.value;
  inspectorPage.value = object ? "node" : "model";
  viewport?.select(object);
  materials.value = viewport?.materials(object) ?? [];
  textureRequestId++;
  texturePreview.value = undefined;
  if (!reveal || !object || !inspection.value) return;
  for (let parent = object.parent; parent && inspection.value.nodes.has(parent.uuid); parent = parent.parent) {
    expanded.value.add(parent.uuid);
  }
  revealSelectedRow();
}

function revealSelectedRow() {
  void nextTick(() => treePane.value?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" }));
}

function toggleExpanded(id: string) {
  if (expanded.value.has(id)) expanded.value.delete(id);
  else expanded.value.add(id);
}

function updateVisibility() {
  const object = isolated.value ? inspection.value?.nodes.get(isolated.value) : undefined;
  visibleNodes.value = viewport?.setVisibility(visibilityOverrides, object);
}

function toggleNodeVisibility() {
  const id = selection.value;
  if (!id) return;
  const willShow = !visibleNodes.value?.has(id);
  if (willShow) {
    isolated.value = undefined;
    for (let node = chosenNode.value; node && inspection.value?.nodes.has(node.uuid); node = node.parent ?? undefined) {
      visibilityOverrides.set(node.uuid, true);
    }
  } else {
    if (isolated.value === id) isolated.value = undefined;
    visibilityOverrides.set(id, false);
  }
  updateVisibility();
}

function toggleIsolation() {
  isolated.value = isolated.value ? undefined : selection.value;
  updateVisibility();
}

function resetInspection(next?: Model, summary?: ReturnType<typeof inspectScene>) {
  inspection.value = summary;
  if (!summary) overlayPanel.value = undefined;
  diagnosticCount.value = undefined;
  expanded.value = new Set(inspection.value ? [inspection.value.tree.id] : []);
  isolated.value = undefined;
  visibilityOverrides.clear();
  updateVisibility();
  selectNode();
  mode.value = "original";
  showBones.value = false;
  measuring.value = false;
  metrics.value = undefined;
  clips.value = next?.animations.map((clip, index) => ({ name: clip.name || `片段 ${index + 1}`, duration: clip.duration })) ?? [];
  clipIndex.value = 0;
  playhead.value = 0;
  playing.value = false;
  loop.value = true;
  if (next?.animations.length) viewport?.selectClip(next.animations[0]);
}

function changeClip(index: number) {
  const clip = activeModel?.animations[index];
  if (!clip) return;
  clipIndex.value = index;
  viewport?.selectClip(clip);
}

const dimensions = computed(() => {
  const size = inspection.value?.size;
  if (!size) return "—";
  return `${size.map((value) => dimensionFormat.format(value)).join(" × ")} ${modelUnit.value}`;
});
const modelUnit = computed(() => /\.glb$/i.test(displayedName.value) ? "m" : "场景单位");

function locateDiagnostic(id: string) {
  selectNode(id, true);
  viewport?.focus();
}

async function openPath(path: string, folder?: string) {
  if (!viewport || switchingBackend.value) return;
  const id = ++requestId;
  errorMessage.value = "";
  if (!isModelPath(path)) {
    loading.value = false;
    errorMessage.value = `不支持「${fileName(path)}」。请选择 GLB 或 FBX 文件。`;
    return;
  }

  request.value = { path, folder };
  loading.value = true;
  const started = performance.now();
  try {
    const stamp = await invoke<string>("model_stamp", { path }).catch(() => undefined);
    if (id !== requestId) return;
    const next = await loadModel(path, viewport.renderer, folder);
    // 较早的加载即使最后才结束，也不会覆盖当前模型
    if (id !== requestId) {
      next.dispose();
      return;
    }
    const summary = inspectScene(next.root);
    viewport.setModel(next, summary.box);
    showSample.value = false;
    viewport?.setSampleVisible(false);
    activeModel?.dispose();
    activeModel = next;
    displayedName.value = fileName(path);
    missingTextures.value = next.missingTextures;
    resetInspection(next, summary);
    watchedModel = { path, folder, stamp };
    changeNotice.value = undefined;
    actionMessage.value = "";
    loadTime.value = performance.now() - started;
    modelBytes.value = next.bytes;
    void invoke<string[]>("remember_model", { path }).then((paths) => {
      if (id === requestId) recent.value = paths;
    }).catch(console.error);
  } catch (error) {
    if (id === requestId) {
      errorMessage.value = error instanceof Error ? error.message : "加载模型失败";
      console.error(error);
    }
  } finally {
    if (id === requestId) loading.value = false;
  }
}

async function choosePath(kind: "model" | "folder") {
  if (dialogOpen.value || switchingBackend.value || !ready.value) return;
  const id = requestId;
  const current = kind === "folder" ? (watchedModel ?? request.value) : request.value;
  dialogOpen.value = true;
  try {
    const path = await invoke<string | null>(kind === "model" ? "pick_model" : "pick_texture_folder");
    if (!path || id !== requestId) return;
    if (kind === "model") void openPath(path);
    else if (current) void openPath(current.path, path);
  } catch (error) {
    if (id === requestId) errorMessage.value = kind === "model" ? "无法打开文件选择器" : "无法打开目录选择器";
    console.error(error);
  } finally {
    dialogOpen.value = false;
  }
}

function closeModel() {
  if (switchingBackend.value) return;
  requestId++;
  viewport?.setModel();
  activeModel?.dispose();
  activeModel = undefined;
  request.value = undefined;
  displayedName.value = "";
  errorMessage.value = "";
  missingTextures.value = [];
  loading.value = false;
  watchedModel = undefined;
  changeNotice.value = undefined;
  resetInspection();
}

function toggleSample() {
  showSample.value = !showSample.value;
  viewport?.setSampleVisible(showSample.value);
}
</script>

<template>
  <main class="workspace">
    <header class="toolbar">
      <div class="actions toolbar-group" v-if="ready">
        <button class="primary" type="button" title="Ctrl+O" :disabled="dialogOpen || switchingBackend" @click="choosePath('model')">打开模型</button>
        <details class="popup file-menu">
          <summary>文件</summary>
          <div class="popup-content">
            <template v-if="request">
              <button type="button" title="Ctrl+R" :disabled="loading || switchingBackend" @click="closeMenu($event); openPath(request.path, request.folder)">重新加载</button>
              <button type="button" :disabled="switchingBackend" @click="closeMenu($event); closeModel()">关闭模型</button>
            </template>
            <button v-if="!displayedName" type="button" @click="closeMenu($event); toggleSample()">{{ showSample ? '关闭测试场景' : '打开测试场景' }}</button>
            <div v-if="recent.length" class="recent-files">
              <span class="muted">最近打开</span>
              <button v-for="path in recent" :key="path" :title="path" type="button" :disabled="switchingBackend" @click="openRecent(path, $event)">{{ fileName(path) }}</button>
            </div>
          </div>
        </details>
      </div>
      <div v-if="inspection" class="actions toolbar-group panel-toggles" aria-label="工作区面板">
        <button id="scene-toggle" type="button" :aria-expanded="sceneVisible" aria-controls="scene-panel" @click="togglePanel('scene')">场景树</button>
        <button id="properties-toggle" type="button" :aria-expanded="propertiesVisible" aria-controls="properties-panel" @click="togglePanel('properties')">检查器</button>
      </div>
      <div v-if="ready" class="actions toolbar-group toolbar-end">
        <button type="button" title="Ctrl+S" :disabled="dialogOpen || switchingBackend" @click="saveScreenshot">截图</button>
        <button type="button" title="F11" :aria-pressed="full" @click="toggleFullscreen">{{ full ? '退出全屏' : '全屏' }}</button>
      </div>
    </header>

    <div v-if="backendNotice" class="backend-notice" role="status">
      <span>{{ backendNotice }}</span>
      <button v-if="backendPreference !== 'webgl' && activeBackend !== 'webgpu'" type="button"
        :disabled="switchingBackend || loading || dialogOpen" @click="switchBackend(backendPreference)">
        重试 WebGPU
      </button>
      <button v-if="backendPreference !== 'webgl'" type="button" :disabled="switchingBackend || loading || dialogOpen"
        @click="switchBackend('webgl')">使用 WebGL 2</button>
    </div>

    <div ref="editor" class="editor" :class="{ narrow }"
      :style="{ '--scene-width': `${panelWidths.scene}px`, '--properties-width': `${panelWidths.properties}px` }">
      <aside v-if="inspection" v-show="sceneVisible" id="scene-panel" class="scene-panel panel" aria-labelledby="scene-title">
        <h2 id="scene-title">场景树</h2>
        <div ref="treePane" class="scene-rows" role="group" aria-label="场景节点">
          <div v-for="{ node, depth } in sceneRows" :key="node.id" class="scene-row"
            :class="{ hidden: !visibleNodes?.has(node.id), selected: selection === node.id }"
            :style="{ paddingInlineStart: `${6 + Math.min(depth, 10) * 10}px` }">
            <button v-if="node.children.length" class="expander" type="button" :aria-expanded="expanded.has(node.id)"
              :aria-label="`${expanded.has(node.id) ? '折叠' : '展开'} ${node.name}`" @click="toggleExpanded(node.id)">
              {{ expanded.has(node.id) ? '▾' : '▸' }}
            </button>
            <span v-else class="expander-spacer" aria-hidden="true"></span>
            <button type="button" class="node-name" :aria-current="selection === node.id ? 'true' : undefined"
              :title="`${node.name} · ${node.type}`" @click="selectNode(node.id)" @dblclick="viewport?.focus()">
              <span class="node-icon" :class="node.type.endsWith('Mesh') ? 'mesh' : node.type === 'Bone' ? 'bone' : 'group'" aria-hidden="true"></span>
              <span class="node-label">{{ node.name }}</span>
            </button>
          </div>
        </div>
        <div class="panel-actions actions">
          <button type="button" :disabled="!selection" @click="toggleNodeVisibility">
            {{ selection && !visibleNodes?.has(selection) ? '显示节点' : '隐藏节点' }}
          </button>
          <button type="button" :disabled="!selection && !isolated" @click="toggleIsolation">
            {{ isolated ? '退出独显' : '单独显示' }}
          </button>
        </div>
      </aside>
      <div v-if="inspection && sceneVisible && !narrow" class="panel-divider" role="separator" tabindex="0"
        aria-label="调整场景树宽度" aria-orientation="vertical" aria-controls="scene-panel"
        aria-valuemin="180" aria-valuemax="400" :aria-valuenow="panelWidths.scene"
        @pointerdown="startPanelDrag('scene', $event)" @pointermove="movePanelDrag" @lostpointercapture="panelDrag = undefined"
        @keydown="resizePanelWithKey('scene', $event)"></div>

      <section class="stage" :class="{ dragging }" aria-label="3D 视口">
        <div ref="host" class="canvas-host" :class="{ 'show-orientation': ready && (displayedName || showSample) }"></div>
        <div v-if="ready && (displayedName || showSample)" class="view-tools actions" role="group" aria-label="视口工具">
          <button type="button" :disabled="!displayedName && !showSample" @click="viewport?.focus()">聚焦</button>
          <button type="button" @click="viewport?.resetView()">重置</button>
          <details class="popup view-menu">
            <summary>视角</summary>
            <div class="popup-content view-settings">
              <button type="button" @click="viewport?.setView('front'); closeMenu($event)">前视</button>
              <button type="button" @click="viewport?.setView('side'); closeMenu($event)">侧视</button>
              <button type="button" @click="viewport?.setView('top'); closeMenu($event)">顶视</button>
              <label>投影 <select v-model="projection"><option value="perspective">透视</option><option value="orthographic">正交</option></select></label>
            </div>
          </details>
          <details class="popup view-menu">
            <summary>显示</summary>
            <div class="popup-content view-settings">
              <label v-if="inspection">显示模式
                <select v-model="mode" @change="viewport?.setDisplayMode(mode)">
                  <option value="original">默认材质</option>
                  <option value="solid">纯色</option>
                  <option value="wireframe">线框</option>
                </select>
              </label>
              <label><input v-model="showGrid" type="checkbox" />网格</label>
              <label><input v-model="showAxes" type="checkbox" />场景坐标轴</label>
              <label v-if="inspection?.bones"><input v-model="showBones" type="checkbox" @change="viewport?.setSkeletonVisible(showBones)" />骨骼</label>
              <label><input v-model="studio" type="checkbox" />HDR 影棚光</label>
              <label>曝光 {{ exposure.toFixed(1) }} EV <input v-model.number="exposure" type="range" min="-3" max="3" step="0.1" /></label>
            </div>
          </details>
          <button v-if="inspection" type="button" :aria-pressed="measuring" @click="measuring = !measuring; viewport?.setMeasuring(measuring)">测距</button>
        </div>
        <p v-if="switchingBackend" class="notice" role="status">正在切换渲染后端…</p>
        <p v-else-if="!ready" class="notice" role="status">3D 视口不可用，请检查显卡驱动和硬件加速设置。</p>
        <p v-else-if="dragging" class="notice" role="status">松开鼠标以打开模型</p>
        <p v-else-if="loading" class="notice" role="status">正在加载 {{ request && fileName(request.path) }}…</p>
        <div v-else-if="!displayedName && !showSample" class="notice empty-state">
          <button class="primary" type="button" :disabled="dialogOpen" @click="choosePath('model')">打开模型</button>
          <p>也可拖入 GLB 或 FBX 文件</p>
        </div>
          <aside v-if="errorMessage || changeNotice || measuring || actionMessage" class="messages" aria-live="polite">
          <p v-if="errorMessage" class="error">{{ errorMessage }}</p>
            <p v-if="actionMessage">{{ actionMessage }}</p>
            <p v-if="measuring">
              {{ measureDistance !== undefined ? `距离 ${dimensionFormat.format(measureDistance)} ${/\.glb$/i.test(displayedName) ? 'm' : '场景单位'}` : measureStarted ? '点击模型上的第二个点' : '点击模型上的第一个点' }}
            </p>
            <template v-if="changeNotice">
              <p>{{ changeNotice === 'unavailable' ? '当前模型文件暂时不可读，已保留预览。' : '当前模型文件已改变。' }}</p>
              <button type="button" :disabled="loading" @click="watchedModel && openPath(watchedModel.path, watchedModel.folder)">重载当前模型</button>
            </template>
        </aside>
      </section>

      <div v-if="inspection && propertiesVisible && !narrow" class="panel-divider" role="separator" tabindex="0"
        aria-label="调整检查器宽度" aria-orientation="vertical" aria-controls="properties-panel"
        aria-valuemin="180" aria-valuemax="400" :aria-valuenow="panelWidths.properties"
        @pointerdown="startPanelDrag('properties', $event)" @pointermove="movePanelDrag" @lostpointercapture="panelDrag = undefined"
        @keydown="resizePanelWithKey('properties', $event)"></div>
      <aside v-if="inspection" v-show="propertiesVisible" id="properties-panel" class="properties panel" aria-label="检查器">
        <div class="inspector-pages" role="group" aria-label="检查器内容">
          <button v-for="page in inspectorPages" :key="page.id" type="button" :aria-pressed="inspectorPage === page.id"
            @click="inspectorPage = page.id">
            {{ page.label }}<span v-if="page.id === 'diagnostics' && diagnosticCount" class="diagnostic-count">{{ diagnosticCount }}</span>
          </button>
        </div>
        <div ref="propertyPane" class="property-content">
          <section v-show="inspectorPage === 'model'" class="model-properties" aria-label="模型统计">
            <dl class="stats">
              <dt>网格</dt><dd>{{ numberFormat.format(inspection.meshes) }}</dd>
              <dt>顶点</dt><dd>{{ numberFormat.format(inspection.vertices) }}</dd>
              <dt>三角面</dt><dd>{{ numberFormat.format(inspection.triangles) }}</dd>
              <dt class="size-label">包围盒（X × Y × Z）</dt><dd class="size-value">{{ dimensions }}</dd>
            </dl>
            <details class="inspector-details">
              <summary>性能</summary>
              <p>{{ (modelBytes / 1048576).toFixed(2) }} MiB · 加载 {{ Math.round(loadTime) }} ms</p>
              <button type="button" :disabled="sampling" @click="sampleFrames">{{ sampling ? '采样中…' : '采样帧时间' }}</button>
              <p v-if="metrics">中位数 {{ metrics.median.toFixed(1) }} ms · P95 {{ metrics.p95.toFixed(1) }} ms<br />几何 {{ metrics.geometries }} · 纹理 {{ metrics.textures }}</p>
            </details>
          </section>
          <DiagnosticsPanel v-show="inspectorPage === 'diagnostics'" :summary="inspection" :missing-textures="missingTextures" :unit="modelUnit"
            :busy="dialogOpen || loading || switchingBackend" @count="diagnosticCount = $event"
            @locate="locateDiagnostic" @find-textures="choosePath('folder')" />
          <section v-show="inspectorPage === 'node'" class="node-properties" aria-label="所选节点属性">
            <h3>{{ chosenNode ? chosenNode.name || chosenNode.type : '所选节点' }}</h3>
            <p v-if="!chosenNode" class="muted">点击模型或场景树查看材质</p>
            <template v-else>
              <p class="muted">{{ chosenNode.type }} · {{ visibleNodes?.has(chosenNode.uuid) ? '可见' : '已隐藏' }}</p>
              <p v-if="!materials.length" class="muted">此节点及子节点没有材质</p>
              <div v-for="material in materials" :key="material.id" class="material">
                <strong>{{ material.name }}</strong>
                <span v-if="material.name !== material.type" class="muted">{{ material.type }}</span>
                <span v-if="!material.textures.length" class="muted">无贴图</span>
                <ul v-else>
                  <li v-for="texture in material.textures" :key="texture.slot">
                    <span class="muted">{{ slotLabels[texture.slot] || texture.slot }} · {{ texture.size }}</span>
                      <button type="button" class="texture-button" :disabled="texture.size === '未载入'" @click="showTexture(texture.texture, texture.name)">{{ texture.name }}</button>
                  </li>
                </ul>
              </div>
              <figure v-if="texturePreview" class="texture-preview">
                <img :src="texturePreview.url" :alt="texturePreview.name" />
                <figcaption>{{ texturePreview.name }}</figcaption>
              </figure>
              <details class="inspector-details" @toggle="uvOpen = ($event.currentTarget as HTMLDetailsElement).open">
                <summary>UV 检查</summary>
                <UVPreview v-if="uvOpen" :node="chosenNode" />
              </details>
            </template>
          </section>
        </div>
      </aside>
    </div>

    <section v-if="clips.length" class="animation-bar" aria-label="动画播放">
      <select :value="clipIndex" aria-label="动画片段" @change="changeClip(Number(($event.target as HTMLSelectElement).value))">
        <option v-for="(clip, index) in clips" :key="index" :value="index">{{ clip.name }}</option>
      </select>
      <button type="button" :disabled="!duration" @click="viewport?.setPlaying(!playing)">{{ playing ? '暂停' : '播放' }}</button>
      <label class="loop"><input v-model="loop" type="checkbox" @change="viewport?.setLoop(loop)" />循环</label>
      <input class="timeline" type="range" aria-label="动画进度" min="0" :max="duration" step="any" :value="playhead"
        :disabled="!duration" @input="viewport?.seek(Number(($event.target as HTMLInputElement).value))" />
      <span class="time">{{ playhead.toFixed(2) }} / {{ duration.toFixed(2) }} s</span>
    </section>

    <footer class="statusbar">
      <span class="model-name" :title="displayedName">{{ displayedName || (showSample ? "测试场景" : "暂无模型") }}</span>
      <span v-if="ready && !displayedName" class="gestures">左键旋转 · 右键平移 · 滚轮缩放</span>
      <details class="popup backend-menu">
        <summary class="active-backend" title="渲染后端">{{ activeBackend === 'webgpu' ? 'WebGPU' : activeBackend === 'webgl' ? 'WebGL 2' : '渲染不可用' }}</summary>
        <div class="popup-content">
          <span class="muted">渲染后端</span>
          <button v-for="option in [{ id: 'auto', label: '自动' }, { id: 'webgpu', label: 'WebGPU' }, { id: 'webgl', label: 'WebGL 2' }] as const"
            :key="option.id" type="button" :aria-pressed="backendPreference === option.id"
            :disabled="switchingBackend || loading || dialogOpen"
            @click="closeMenu($event); switchBackend(option.id)">{{ option.label }}</button>
        </div>
      </details>
    </footer>
  </main>
</template>

<style>
:root {
  font-family: "Segoe UI", "Microsoft YaHei UI", sans-serif;
  color-scheme: dark;
  --chrome: #11171f;
  --surface: #191f28;
  --surface-raised: #222b37;
  --edge: #303b49;
  --text-muted: #aebdcc;
  --accent: #aaf2e3;
  color: #e4edf4;
  background: var(--chrome);
}

* { box-sizing: border-box; }
body { margin: 0; }

.workspace {
  display: grid;
  grid-template: "toolbar" auto "notice" auto "editor" minmax(0, 1fr) "animation" auto "status" auto / minmax(0, 1fr);
  height: 100dvh;
}

.toolbar, .statusbar, .animation-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 12px;
  padding: 5px 12px;
  background: var(--chrome);
}

.toolbar { min-height: 46px; justify-content: flex-start; border-bottom: 1px solid var(--edge); }
.actions { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }
.toolbar-end { margin-inline-start: auto; }
.panel-toggles { padding-inline-start: 12px; border-inline-start: 1px solid var(--edge); }

button, select {
  padding: 5px 9px;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}

select { border-color: var(--edge); background: var(--surface); }
button[aria-pressed="true"], .panel-toggles button[aria-expanded="true"] { color: var(--accent); background: #203736; }
.primary { background: var(--accent); color: #132d2d; font-weight: 650; }
button:disabled { cursor: default; opacity: 0.5; }
button:hover:not(:disabled), .popup summary:hover { background: var(--surface-raised); }
.primary:hover:not(:disabled) { background: #c6faef; }
button:focus-visible, select:focus-visible, input:focus-visible, summary:focus-visible, .panel-divider:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}
.toolbar { position: relative; z-index: 3; }
.toolbar { grid-area: toolbar; }
.backend-notice { grid-area: notice; display: flex; align-items: center; flex-wrap: wrap; gap: 6px 10px; padding: 6px 16px; border-bottom: 1px solid #604d36; color: #ffe0b5; background: #221d19; font-size: 13px; overflow-wrap: anywhere; }
.editor { grid-area: editor; }
.animation-bar { grid-area: animation; }
.statusbar { grid-area: status; }
.popup { position: relative; pointer-events: auto; }
.popup > summary { padding: 5px 8px; border-radius: 6px; list-style: none; font-size: 13px; white-space: nowrap; cursor: pointer; }
.popup > summary::after { content: ""; display: inline-block; width: 5px; height: 5px; margin: 0 1px 3px 7px; border: solid currentColor; border-width: 0 1px 1px 0; transform: rotate(45deg); }
.popup[open] > summary { background: var(--surface-raised); }
.popup-content {
  position: absolute;
  z-index: 2;
  top: calc(100% + 5px);
  inset-inline-start: 0;
  width: max-content;
  min-width: 146px;
  max-width: min(260px, 75vw);
  max-height: min(55dvh, 360px);
  overflow: auto;
  padding: 6px;
  display: grid;
  gap: 4px;
  background: var(--surface);
  border: 1px solid var(--edge);
  border-radius: 8px;
  box-shadow: 0 8px 24px #080b10b0;
}
.popup-content button { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: start; }
.recent-files { display: grid; min-width: 0; gap: 3px; }
.recent-files .muted, .backend-menu .popup-content > span { padding: 4px 8px; font-size: 12px; }
.view-settings label { display: grid; padding: 4px 7px; gap: 4px; font-size: 13px; }
.view-settings label:has(input[type="checkbox"]) { display: flex; align-items: center; }
.view-settings input { accent-color: var(--accent); }

.editor { display: flex; position: relative; min-height: 0; }
.panel { flex: none; min-width: 0; min-height: 0; display: flex; flex-direction: column; background: var(--surface); }
.scene-panel { width: var(--scene-width); max-width: 27%; }
.properties { width: var(--properties-width); max-width: 27%; }
.panel-divider { position: relative; flex: 0 0 5px; background: var(--surface); cursor: col-resize; touch-action: none; }
.panel-divider::before { content: ""; position: absolute; inset-block: 0; inset-inline-start: 2px; width: 1px; background: var(--edge); }
.panel-divider:hover::before, .panel-divider:focus-visible::before { background: var(--accent); }
.panel h2 { margin: 0; padding: 10px 12px; border-bottom: 1px solid var(--edge); font-size: 13px; font-weight: 650; }
.scene-rows, .property-content { min-height: 0; overflow: auto; padding: 5px; scrollbar-width: thin; }
.scene-rows { flex: 1; }
.scene-row { display: flex; align-items: center; border-radius: 5px; padding-inline-end: 3px; }
.scene-row:hover { background: var(--surface-raised); }
.scene-row.selected { background: #24413f; color: var(--accent); }
.scene-row.hidden { color: var(--text-muted); }
.scene-row.hidden .node-name { text-decoration: line-through; }
.expander, .expander-spacer { flex: 0 0 16px; }
.expander { padding: 2px 0; }
.node-name { min-width: 0; flex: 1; display: flex; align-items: center; gap: 7px; padding: 4px 3px; text-align: start; }
.node-name:hover:not(:disabled), .expander:hover:not(:disabled) { background: transparent; }
.node-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.node-icon { width: 9px; height: 9px; flex: none; border: 1px solid currentColor; opacity: .72; }
.node-icon.group { border-radius: 2px; height: 7px; }
.node-icon.mesh { transform: rotate(45deg) scale(.8); }
.node-icon.bone { width: 4px; border-radius: 3px; transform: rotate(35deg); }
.panel-actions { border-top: 1px solid var(--edge); padding: 6px; }
.property-content { flex: 1; padding: 10px 12px; font-size: 13px; overflow-wrap: anywhere; }
.inspector-pages { display: flex; min-height: 37px; padding: 0 6px; border-bottom: 1px solid var(--edge); }
.inspector-pages button { flex: 1; padding: 5px 4px; border-radius: 0; white-space: nowrap; }
.inspector-pages button[aria-pressed="true"] { background: transparent; border-bottom-color: var(--accent); }
.diagnostic-count { margin-inline-start: 4px; color: var(--text-muted); font-variant-numeric: tabular-nums; }
.stats { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 6px; margin: 0; }
.stats dt, .muted { color: #aebdcc; }
.stats dd { margin: 0; text-align: end; font-variant-numeric: tabular-nums; }
.stats .size-label, .stats .size-value { grid-column: 1 / -1; text-align: start; }
.node-properties h3, .node-properties p { margin: 0 0 8px; font-size: 13px; }
.material { display: grid; gap: 4px; border: 1px solid #303d4d; border-radius: 5px; padding: 8px; margin-top: 8px; }
.material ul { margin: 0; padding: 0; list-style: none; }
.material li { display: grid; gap: 3px; border-top: 1px solid #303d4d; margin-top: 5px; padding-top: 5px; }
.inspector-details { border-top: 1px solid #303d4d; margin-top: 10px; padding-top: 8px; }
.inspector-details summary { cursor: pointer; }
.inspector-details p { margin: 6px 0; color: #aebdcc; }
.texture-button { text-align: start; overflow-wrap: anywhere; }
.texture-preview { margin: 8px 0; }
.texture-preview img { display: block; max-width: 100%; border: 1px solid #425365; }
.texture-preview figcaption { margin-top: 4px; color: #aebdcc; }
.animation-bar { justify-content: flex-start; flex-wrap: nowrap; border-top: 1px solid var(--edge); font-size: 13px; }
.animation-bar select { max-width: 36%; }
.timeline { flex: 1; min-width: 30px; accent-color: var(--accent); }
.loop { display: flex; align-items: center; gap: 4px; white-space: nowrap; }
.time { white-space: nowrap; font-variant-numeric: tabular-nums; }

.narrow .panel {
  position: absolute;
  z-index: 2;
  inset-block: 0;
  inset-inline-end: 0;
  max-width: min(85%, 400px);
  border-inline-start: 1px solid var(--edge);
  box-shadow: 0 0 24px #080b10b0;
}

.stage { position: relative; flex: 1; min-width: 0; overflow: hidden; background: #171d26; }
.canvas-host { position: absolute; inset: 0; }
.canvas-host > canvas:not(.orientation) { display: block; width: 100%; height: 100%; }
.orientation { position: absolute; right: 10px; bottom: 10px; width: 64px; height: 64px; pointer-events: none; }
.canvas-host:not(.show-orientation) .orientation { display: none; }
.view-tools {
  position: absolute;
  z-index: 1;
  top: 9px;
  left: 9px;
  flex-wrap: nowrap;
  gap: 2px;
  padding: 3px;
  border: 1px solid var(--edge);
  border-radius: 8px;
  background: var(--chrome);
  white-space: nowrap;
}
.dragging { outline: 2px solid #aaf2e3; outline-offset: -2px; }

.notice {
  position: absolute;
  inset: 0;
  width: fit-content;
  height: fit-content;
  max-width: calc(100% - 32px);
  margin: auto;
  padding: 10px 16px;
  border: 1px solid #425365;
  border-radius: 6px;
  background: #11171f;
  pointer-events: none;
}

.empty-state { text-align: center; pointer-events: auto; }
.empty-state p { margin: 8px 0 0; color: var(--text-muted); font-size: 13px; }
.statusbar { z-index: 2; flex-wrap: nowrap; border-top: 1px solid var(--edge); color: var(--text-muted); font-size: 12px; padding-block: 1px; }
.model-name { min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.gestures { flex: 1; white-space: nowrap; }
.backend-menu .active-backend { font-size: 12px; }
.backend-menu .popup-content { top: auto; bottom: calc(100% + 5px); inset-inline-start: auto; inset-inline-end: 0; }
@media (max-width: 460px) {
  .gestures { display: none; }
  .toolbar { gap: 4px; padding-inline: 6px; }
  .panel-toggles { padding-inline-start: 4px; }
}
.messages {
  position: absolute;
  bottom: 12px;
  left: 16px;
  max-width: calc(100% - 32px);
  max-height: 45%;
  overflow: auto;
  padding: 10px 14px;
  border: 1px solid #82603b;
  border-radius: 6px;
  background: #221d19;
  color: #ffe0b5;
  font-size: 13px;
  overflow-wrap: anywhere;
}
.messages p { margin: 0; }
.messages ul { margin: 6px 0 9px; padding-left: 22px; }
</style>
