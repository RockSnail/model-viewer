import { InstancedMesh, Mesh, Texture, Vector3, type BufferGeometry } from "three";
import type { inspectScene } from "./inspection";

export type Diagnostic = { id: string; nodeId: string; title: string; detail: string };
export type Limits = { triangles: number; texture: number; bounds: number };
export const defaultLimits: Limits = { triangles: 500_000, texture: 4096, bounds: 1000 };
type Summary = ReturnType<typeof inspectScene>;
type Budget = { id: string; nodeId: string; kind: keyof Limits; value: number; detail: string };

function* scan(summary: Summary, missingTextures: string[], unit: string, issues: Diagnostic[], budgets: Budget[]) {
  const root = summary.tree.id;
  for (const [index, name] of missingTextures.entries()) {
    issues.push({ id: `missing-${index}`, nodeId: root, title: "缺失或无法读取的贴图", detail: name });
  }

  const size = summary.size;
  if (!size || !size.every(Number.isFinite) || Math.max(...size) === 0) {
    issues.push({ id: "bounds", nodeId: root, title: "异常包围盒", detail: "模型没有可用范围，或范围的数值无效。" });
  } else {
    budgets.push({ id: "bounds", nodeId: root, kind: "bounds", value: Math.max(...size), detail: `${size.map(value => Number(value.toPrecision(5))).join(" × ")} ${unit}` });
  }

  const scanned = new Map<BufferGeometry, { degenerate: number; invalid: number }>();
  const a = new Vector3(), b = new Vector3(), c = new Vector3();
  const firstEdge = new Vector3(), secondEdge = new Vector3();
  for (const [nodeId, node] of summary.nodes) {
    const name = node.name || node.type;
    if (node instanceof Mesh) {
      const geometry = node.geometry;
      const position = geometry.getAttribute("position");
      const index = geometry.index;
      const faces = Math.floor((index?.count ?? position?.count ?? 0) / 3);
      const add = (code: string, title: string, message: string) => {
        issues.push({ id: `${nodeId}-${code}`, nodeId, title, detail: `${name} · ${message}` });
      };
      const instances = node instanceof InstancedMesh ? node.count : 1;
      if (!position?.count || !faces || !instances) {
        add("empty", "空网格", "没有可绘制的三角面或实例");
      } else {
        let result = scanned.get(geometry);
        if (!result) {
          result = { degenerate: 0, invalid: 0 };
          for (let i = 0; i < faces; i++) {
            if (i % 2048 === 0) yield;
            const x = index ? index.getX(i * 3) : i * 3;
            const y = index ? index.getX(i * 3 + 1) : i * 3 + 1;
            const z = index ? index.getX(i * 3 + 2) : i * 3 + 2;
            a.fromBufferAttribute(position, x);
            b.fromBufferAttribute(position, y);
            c.fromBufferAttribute(position, z);
            const area = firstEdge.subVectors(b, a).cross(secondEdge.subVectors(c, a)).lengthSq();
            if (!Number.isFinite(area)) result.invalid++;
            else if (area === 0) result.degenerate++;
          }
          scanned.set(geometry, result);
        }
        if (result.degenerate) add("degenerate", "退化三角面", `${result.degenerate.toLocaleString()} 个零面积三角面`);
        if (result.invalid) add("invalid", "无效顶点或索引", `${result.invalid.toLocaleString()} 个三角面引用了无效数据`);
        const value = faces * instances;
        budgets.push({ id: `${nodeId}-triangles`, nodeId, kind: "triangles", value, detail: `${name} · ${value.toLocaleString()} 个三角面` });
      }
    }

    const materials = summary.sourceMaterials.get(nodeId);
    if (materials) {
      const textures = new Set<Texture>();
      for (const material of materials) {
        for (const value of Object.values(material)) if (value instanceof Texture) textures.add(value);
      }
      for (const texture of textures) {
        const image = texture.image as { width?: number; height?: number } | undefined;
        const width = image?.width ?? 0;
        const height = image?.height ?? 0;
        const id = `${nodeId}-${texture.uuid}`;
        if (width > 0 && height > 0) {
          budgets.push({ id, nodeId, kind: "texture", value: Math.max(width, height), detail: `${name} · ${texture.name || "贴图"} · ${width} × ${height} px` });
        } else if (!texture.source.data) {
          issues.push({ id, nodeId, title: "贴图未载入", detail: `${name} · ${texture.name || "材质贴图"}` });
        }
      }
    }
    yield;
  }
}

export async function analyzeModel(summary: Summary, missingTextures: string[], unit: string, signal: AbortSignal) {
  const issues: Diagnostic[] = [];
  const budgets: Budget[] = [];
  const iterator = scan(summary, missingTextures, unit, issues, budgets);
  // 大模型分批检查，共用几何只计算一次，关闭或重载时取消旧扫描
  let end = performance.now() + 8;
  for (const _ of iterator) {
    if (signal.aborted) return undefined;
    if (performance.now() < end) continue;
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    end = performance.now() + 8;
  }
  return signal.aborted ? undefined : { issues, budgets };
}

export function applyDiagnosticLimits(report: NonNullable<Awaited<ReturnType<typeof analyzeModel>>>, limits: Limits) {
  const titles = { triangles: "网格三角面超阈值", texture: "贴图尺寸超阈值", bounds: "包围盒尺寸超阈值" };
  return [...report.issues, ...report.budgets.filter(entry => entry.value > limits[entry.kind]).map(entry => ({
    id: entry.id, nodeId: entry.nodeId, title: titles[entry.kind], detail: `${entry.detail} · 阈值 ${limits[entry.kind].toLocaleString()}`,
  }))];
}
