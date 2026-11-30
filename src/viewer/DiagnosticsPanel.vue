<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import { analyzeModel, applyDiagnosticLimits, defaultLimits, type Limits } from "./diagnostics";
import type { inspectScene } from "./inspection";

const props = defineProps<{ summary: ReturnType<typeof inspectScene>; missingTextures: string[]; unit: string; busy: boolean }>();
const emit = defineEmits<{ locate: [id: string]; findTextures: []; count: [count?: number] }>();
const report = shallowRef<Awaited<ReturnType<typeof analyzeModel>>>();
const failed = ref(false);
const storageKey = "viewer-diagnostic-limits";
const limits = ref({ ...defaultLimits });

try {
  const saved = JSON.parse(localStorage.getItem(storageKey) ?? "{}");
  for (const key of Object.keys(defaultLimits) as (keyof Limits)[]) {
    if (typeof saved?.[key] === "number" && Number.isFinite(saved[key]) && saved[key] > 0) limits.value[key] = saved[key];
  }
} catch { /* 偏好不可用时仍可使用诊断 */ }

watch(() => props.summary, (summary, _, onCleanup) => {
  const controller = new AbortController();
  onCleanup(() => controller.abort());
  report.value = undefined;
  failed.value = false;
  void analyzeModel(summary, props.missingTextures, props.unit, controller.signal).then(result => {
    if (!controller.signal.aborted) report.value = result;
  }).catch(error => {
    if (!controller.signal.aborted) failed.value = true;
    console.error("模型诊断失败", error);
  });
}, { immediate: true, flush: "post" });

const issues = computed(() => report.value ? applyDiagnosticLimits(report.value, limits.value) : []);
const groups = computed(() => {
  const byTitle = new Map<string, typeof issues.value>();
  for (const issue of issues.value) {
    const group = byTitle.get(issue.title);
    if (group) group.push(issue);
    else byTitle.set(issue.title, [issue]);
  }
  return byTitle;
});
const pageSize = 30;
const groupLimits = ref<Record<string, number>>({});
watch(report, () => { groupLimits.value = {}; });
watch(() => report.value ? issues.value.length : undefined, count => emit("count", count), { immediate: true });

function changeLimit(key: keyof Limits, event: Event) {
  const input = event.target as HTMLInputElement;
  const value = input.valueAsNumber;
  if (!Number.isFinite(value) || value <= 0 || (key !== "bounds" && !Number.isSafeInteger(value))) {
    input.value = String(limits.value[key]);
    return;
  }
  limits.value[key] = value;
  try { localStorage.setItem(storageKey, JSON.stringify(limits.value)); } catch { /* 保留本次会话的阈值 */ }
}
</script>

<template>
  <section class="diagnostics" aria-label="模型诊断">
    <p v-if="failed" role="status">诊断未完成，请重新加载模型。</p>
    <p v-else-if="!report" role="status">正在检查模型…</p>
    <p v-else-if="!issues.length" role="status">未发现当前检查项中的问题。</p>
    <template v-else>
      <details v-for="[title, group] in groups" :key="title" class="diagnostic-group">
        <summary><strong>{{ title }}</strong><span>{{ group.length }} 项</span></summary>
        <ul>
          <li v-for="issue in group.slice(0, groupLimits[title] ?? pageSize)" :key="issue.id">
            <button type="button" :disabled="busy" @click="emit('locate', issue.nodeId)">{{ issue.detail }}</button>
          </li>
        </ul>
        <button v-if="group.length > (groupLimits[title] ?? pageSize)" type="button"
          @click="groupLimits[title] = (groupLimits[title] ?? pageSize) + pageSize">显示更多</button>
      </details>
    </template>
    <button v-if="missingTextures.length" type="button" :disabled="busy" @click="emit('findTextures')">选择贴图目录并重试</button>
    <details class="limits">
      <summary>检查阈值</summary>
      <label>单网格三角面 <input type="number" min="1" step="1" :value="limits.triangles" @change="changeLimit('triangles', $event)" /></label>
      <label>贴图最长边（px） <input type="number" min="1" step="1" :value="limits.texture" @change="changeLimit('texture', $event)" /></label>
      <label>包围盒最长边（{{ unit }}） <input type="number" min="0" step="any" :value="limits.bounds" @change="changeLimit('bounds', $event)" /></label>
    </details>
  </section>
</template>

<style scoped>
.diagnostics { display: grid; gap: 6px; }
summary { cursor: pointer; }
.diagnostic-group { padding: 8px; border-radius: 6px; background: var(--surface-raised); }
.diagnostic-group summary span { margin-left: 8px; color: var(--text-muted); font-variant-numeric: tabular-nums; }
p { margin: 7px 0; color: #aebdcc; }
ul { margin: 6px 0 0; padding: 0; list-style: none; }
li button { width: 100%; text-align: start; color: var(--text-muted); overflow-wrap: anywhere; }
.limits { margin-top: 8px; }
.limits label { margin-top: 6px; display: grid; gap: 3px; color: #b7c5d1; }
.limits input { width: 100%; min-width: 0; padding: 4px; border: 1px solid #425365; border-radius: 4px; background: #171e27; color: inherit; font: inherit; }
</style>
