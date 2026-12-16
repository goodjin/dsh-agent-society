import { defineConfig } from 'tsdown'

/**
 * 宿主侧三个入口各打一份自包含产物（devDependencies 全部内联，运行时不依赖任何包）。
 * 浏览器半边不在 M1 范围，没有 client 入口。
 */
const shared = {
  outDir: 'dist',
  format: 'esm' as const,
  platform: 'node' as const,
  target: 'node20',
  sourcemap: true,
  dts: false,
  minify: false,
  clean: false,
  // 只把 node: 内置当外部依赖；@deepseek-ai/* 是类型来源（devDependency），必须内联。
  external: [/^node:/],
}

export default defineConfig([
  { ...shared, entry: { entry: 'src/entry.ts' } },
  { ...shared, entry: { tools: 'src/tools.ts' } },
  { ...shared, entry: { ui: 'src/ui.ts' } },
])
