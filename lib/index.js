/**
 * deepseek-harness-batch-executor — DeepSeek Harness Cordis plugin.
 *
 * Registers the bundled SKILL.md with the DSH skill registry through the
 * `ctx.skills` provider seam (`@deepseek-ai/dsh-skill` ^0.2.0-rc.2), the same
 * seam other skill-pack plugins in the ecosystem target. The provider:
 *
 *   - discovers SKILL.md files under the package root (skipping node_modules
 *     and VCS directories so a dev checkout and an installed package behave
 *     the same),
 *   - parses their YAML frontmatter (quoted scalars and block scalars
 *     `|` / `>`), defusing registry-unsafe names instead of aborting the
 *     whole registration,
 *   - exposes candidates to the registry and serves full skill bodies on
 *     demand.
 *
 * The skill stays a plain directory skill too: cloning this repository into
 * ~/.dsh/skills/ (or <project>/.dsh/skills/) keeps working without the
 * plugin, because SKILL.md sits at the repository root.
 *
 * Pattern reference: @dhicoc/dsh-wuyun-liuqi (skill pack shipped as a Cordis
 * plugin) — this is an independent implementation of the documented seam.
 *
 * @module deepseek-harness-batch-executor
 *
 * 中文说明：
 * 这是 DeepSeek Harness 的 Cordis 插件入口。它通过 `ctx.skills` 注册器
 * 发现包根目录下的 SKILL.md，解析 YAML frontmatter，并把「候选清单」和
 * 「按需读取的完整正文」交给 DSH。SKILL.md 同时保留在仓库根目录，
 * 因此即使不用插件、直接克隆到 ~/.dsh/skills/ 也仍然可用。
 */

import { readFile, readdir } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { basename, dirname, join } from 'node:path'

/** Cordis 插件 id，必须与 cordis.patch.yml 里的 `id` 一致。 */
export const name = 'deepseek-harness-batch-executor'
/** 本插件要注入的服务名。 */
export const inject = ['skills']

/** DSH 核心对所有候选名称的硬校验：小写字母/数字，单词间用短横线。 */
const REGISTRY_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** 发现 SKILL.md 时永远跳过的目录，避免扫进依赖和 VCS 元数据。 */
const SKIP_DIRS = new Set(['node_modules', '.git', '.github'])

/**
 * 防御式解析包根目录。部分宿主通过内部模块加载器加载插件，
 * `import.meta.url` 不是 `file:` URL；解析失败时返回 undefined，
 * 让发现流程退化为「不完整目录」，而不是在模块加载阶段直接抛异常。
 */
function bundledRoot() {
  try {
    // lib/ sits one level below the package root, where SKILL.md lives.
    return fileURLToPath(new URL('../', import.meta.url))
  } catch {
    return undefined
  }
}
const ROOT = bundledRoot()

/** YAML block scalar indicator: `|` or `>`, with optional chomping/indent. */
const BLOCK_SCALAR_RE = /^([|>])[+-]?\d*$/

/**
 * 任一取消信号触发就立刻停止遍历：插件被 dispose 后，
 * 不允许它继续扫描目录树。
 */
function throwIfAborted(registration, options) {
  if (registration.aborted) throw registration.reason
  if (options.signal?.aborted) throw options.signal.reason
}

/**
 * 读取 `key: |` 或 `key: >` 开始的 YAML 块标量，返回文本和块后第一行的下标。
 *
 * `|` 保留换行；`>` 把单个换行折叠成空格，空行保留为段落分隔。
 * 顶格的下一行（包括 frontmatter 的结束标记 `---`）表示块结束。
 */
function readBlockScalar(lines, start, style) {
  const raw = []
  let i = start
  for (; i < lines.length; i += 1) {
    const line = lines[i]
    if (line.trim() === '') {
      raw.push('')
      continue
    }
    // An unindented line ends the block; this includes the closing `---`.
    if (!/^[ \t]/.test(line)) break
    raw.push(line)
  }
  while (raw.length > 0 && raw[raw.length - 1] === '') raw.pop()

  const indents = raw
    .filter((l) => l !== '')
    .map((l) => (l.match(/^[ \t]*/)[0] ?? '').length)
  const indent = indents.length > 0 ? Math.min(...indents) : 0
  const text = raw.map((l) => (l === '' ? '' : l.slice(indent)))

  if (style === '|') {
    return { value: text.join('\n').trim(), next: i }
  }
  // Folded: single newlines become spaces, blank lines stay paragraph breaks.
  const folded = text.map((l, idx) => (l === '' ? '\n' : idx === 0 ? l : ` ${l}`)).join('')
  return { value: folded.replace(/\n{3,}/g, '\n\n').trim(), next: i }
}

/** 最小 YAML frontmatter 读取器：只解析 name / description / metadata 等顶层标量。 */
function parseFrontmatter(text) {
  // Strip an optional UTF-8 BOM and normalize CRLF -> LF so the delimiter
  // search and line regexes are consistent across editor encodings.
  const src = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  if (!src.startsWith('---')) return { fm: {}, body: text }
  const end = src.indexOf('\n---', 3)
  if (end === -1) return { fm: {}, body: text }
  const fmText = src.slice(3, end)
  const body = src.slice(end + 4).replace(/^\n/, '')
  const lines = fmText.split('\n')
  const fm = {}
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(/^([A-Za-z0-9_-]+):[ \t]*(.*)$/)
    if (!m) continue
    const key = m[1]
    const value = m[2].trim()
    if (BLOCK_SCALAR_RE.test(value)) {
      const block = readBlockScalar(lines, i + 1, value[0])
      fm[key] = block.value
      i = block.next - 1
      continue
    }
    fm[key] = value.replace(/^(['"])([\s\S]*)\1$/, '$2')
  }
  return { fm, body }
}

/**
 * 递归收集所有可解析的 SKILL.md，并报告遍历是否完整。
 * 目录读不了时标记 `complete=false`，而不是悄悄缩小目录范围——
 * 调用方需要知道「这次目录是不可信的」。
 */
async function collect(root, registration, options) {
  const items = []
  let complete = true

  async function walk(dir) {
    throwIfAborted(registration, options)
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      complete = false
      return
    }
    for (const e of entries) {
      throwIfAborted(registration, options)
      const p = join(dir, e.name)
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue
        await walk(p)
      } else if (e.name === 'SKILL.md') {
        const text = await readFile(p, 'utf8')
        const { fm, body } = parseFrontmatter(text)
        if (fm.name) items.push({ path: p, fm, body })
      }
    }
  }

  await walk(root)
  return { items, complete }
}

/**
 * 解析注册器安全的名称：优先 frontmatter 的 `name:`；
 * 不符合核心正则时退回 SKILL.md 所在目录名并告警；
 * 两者都不可用则返回 undefined，让调用方跳过这一个候选，
 * 而不是让一个坏名字搞挂整次注册。
 */
function resolveName(path, declared) {
  if (REGISTRY_NAME_RE.test(declared)) return declared
  const base = basename(dirname(path))
  // A SKILL.md at the package root has no meaningful directory fallback.
  if (base !== basename(ROOT) && REGISTRY_NAME_RE.test(base)) {
    console.warn(
      `[${name}] SKILL.md frontmatter name "${declared}" is not registry-safe; ` +
        `using directory name "${base}" (${path})`)
    return base
  }
  console.warn(
    `[${name}] skipping SKILL.md with registry-unsafe name "${declared}" ` +
      `and no usable directory fallback (${path})`)
  return undefined
}

/**
 * 每次注册创建一个 provider 实例。目录缓存放在这个闭包里，
 * 而不是模块作用域：HMR 重挂载或第二次注册都不会复用已被
 * dispose 的 provider 构建出来的候选。
 */
function createProvider(control) {
  let cache = null

  async function build(options) {
    if (cache !== null) return cache
    const walk = ROOT === undefined
      ? { items: [], complete: false }
      : await collect(ROOT, control.signal, options)

    // 按注册名去重，保留第一次出现的候选
    const byName = new Map()
    for (const item of walk.items) {
      const safe = resolveName(item.path, item.fm.name)
      if (safe === undefined) continue
      if (!byName.has(safe)) byName.set(safe, { ...item, fm: { ...item.fm, name: safe } })
    }

    const candidates = [...byName.values()].map(({ path, fm }) => ({
      name: fm.name,
      description: fm.description ?? '',
      invocation: { modelInvocable: true, userInvocable: true },
      provider: name,
      source: 'bundled',
      resourceBase: { kind: 'directory', path: dirname(path) },
      path,
      rank: 0,
      locator: pathToFileURL(path),
      metadata: fm,
    }))

    const catalog = { candidates, complete: walk.complete }
    // 只缓存「完整遍历」的目录；部分遍历下次重试，避免把残缺目录固化
    if (catalog.complete) cache = catalog
    return catalog
  }

  return {
    name,
    async list(options = {}) {
      throwIfAborted(control.signal, options)
      const catalog = await build(options)
      return { candidates: catalog.candidates, complete: catalog.complete }
    },
    async get(candidate, options = {}) {
      throwIfAborted(control.signal, options)
      const text = await readFile(candidate.path, 'utf8')
      const { body } = parseFrontmatter(text)
      return {
        name: candidate.name,
        description: candidate.description,
        invocation: candidate.invocation,
        provider: candidate.provider,
        source: candidate.source,
        resourceBase: candidate.resourceBase,
        path: candidate.path,
        content: body,
        metadata: candidate.metadata,
      }
    },
  }
}

/** 把内置的 skill provider 注册到 `ctx.skills`。 */
export function apply(ctx) {
  ctx.skills.registerProvider((control) => createProvider(control))
}
