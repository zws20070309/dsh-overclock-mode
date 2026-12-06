// 交互测试：走真实组件 + 真实 hooks 运行时，验证「点了之后会发生什么」。
//
// 为什么单独一个文件：test/client.test.mjs 里的 React 替身只能验首屏渲染。
// 复核实测（_tmp/oc-verify-round2.md）有两个 bug 在那种替身下**永远测不出来**：
//   · 「恢复默认」把 mode 设回 custom-only → 保存键永久禁用（P1）
//   · 右栏「复制全部」内部复制左栏（P2）
// 这两条都只有真点一下才知道，所以这里用 test/hooks-runtime.mjs 驱动真实组件。
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createHooksRuntime } from './hooks-runtime.mjs'

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')

const textOf = (node) => (node.children ?? []).flat(Infinity).filter((c) => typeof c === 'string').join('')

/**
 * 收集整棵树的可见文字。
 *
 * 注意 textarea / input 的内容在 props.value 上、不在 children 里 —— 只扫 children 会漏掉
 * 用户真正看到的那段文本（踩过：首屏断言"载入了已有自定义文本"因此假失败）。
 */
function allText(tree) {
  const out = []
  const walk = (item) => {
    if (item === null || item === undefined || item === false) return
    if (Array.isArray(item)) {
      for (const child of item) walk(child)
      return
    }
    if (typeof item === 'string' || typeof item === 'number') {
      out.push(String(item))
      return
    }
    if (typeof item !== 'object') return
    const value = item.props?.value
    if (typeof value === 'string' && value.length > 0) out.push(value)
    for (const child of item.children ?? []) walk(child)
  }
  walk(tree)
  return out.join('\n')
}

/**
 * 装一个可交互的设置页。
 *
 * @param remoteImpl `{getInjection, setInjection, getPromptPreview}` 的实现。
 */
async function boot(remoteImpl) {
  const runtime = createHooksRuntime(source)
  const dictionaries = new Map()
  const components = new Map()
  const calls = []
  let currentSlot = ''

  const api = {}
  for (const name of ['getInjection', 'setInjection', 'getPromptPreview', 'getPresetCatalog', 'getPresetPreview']) {
    api[name] = async (...args) => {
      calls.push([name, ...args])
      return remoteImpl[name](...args)
    }
  }

  const ctx = {
    effect: (fn) => fn(),
    get: () => undefined,
    locale: {
      register: (ns, dicts) => {
        dictionaries.set(ns, dicts)
        return () => {}
      },
      bind: (ns) => (key) => dictionaries.get(ns)?.zh?.[key] ?? key,
    },
    remote: { async $mount() {}, $on: () => () => {} },
    slots: {
      inject: (owner, cb) => {
        currentSlot = owner
        try {
          return cb()
        } finally {
          currentSlot = ''
        }
      },
      register: (options, component) => {
        components.set(options.name, component)
        return () => {}
      },
    },
  }

  // 剪贴板桩：组件通过 navigator.clipboard.writeText 写，记录每次写入的文本。
  const clipboardWrites = []
  const previousNavigator = globalThis.navigator
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { async writeText(text) { clipboardWrites.push(text) } } },
  })

  await runtime.moduleExports.apply(ctx)
  const t = ctx.locale.bind('overclock')
  const Settings = components.get('settings.section')
  assert.equal(typeof Settings, 'function', '设置页组件已注册')

  const props = { t, api: () => api, close() {} }

  /** 渲染直到所有挂起的 Promise 落地、状态稳定。 */
  const settle = async () => {
    let tree = runtime.mount(Settings, props)
    for (let round = 0; round < 6; round += 1) {
      await new Promise((resolve) => setImmediate(resolve))
      tree = runtime.mount(Settings, props)
    }
    return tree
  }

  const restore = () => {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: previousNavigator })
  }

  return { runtime, t, calls, clipboardWrites, settle, restore }
}

/** 按可见文字找按钮。 */
const buttonByText = (runtime, tree, text) => runtime.find(tree, (n) => n.type === 'button' && textOf(n) === text)

/** 收集所有「复制全部」按钮，按左栏、右栏的文档顺序。 */
function collectCopyButtons(tree, t) {
  const found = []
  const walk = (item) => {
    if (item === null || item === undefined) return
    if (Array.isArray(item)) {
      for (const child of item) walk(child)
      return
    }
    if (typeof item !== 'object') return
    if (item.type === 'button' && textOf(item) === t('settings.copyAll')) found.push(item)
    for (const child of item.children ?? []) walk(child)
  }
  walk(tree)
  return found
}

/** 三个 Remote 的正常实现；可覆盖任意一项。 */
function healthyRemote(overrides = {}) {
  const base = {
    getInjection: async () => ({
      ok: true,
      value: { custom: 'EXISTING CUSTOM', mode: 'both', defaultText: 'FACTORY TEXT', degraded: false },
    }),
    setInjection: async (injection) => ({
      ok: true,
      value: { ...injection, defaultText: 'FACTORY TEXT', degraded: false },
    }),
    getPromptPreview: async () => ({
      ok: true,
      value: {
        sessionId: '0913a3cd-e824-45e6-9f9f-927295338d12',
        enabled: true,
        plugin: { text: 'PLUGIN TEXT', truncated: false, total: 11 },
        dsh: { available: true, source: 'live', text: 'DSH TEXT', truncated: false, total: 8 },
        injection: { custom: 'EXISTING CUSTOM', mode: 'both', degraded: false },
      },
    }),
    // v1.4：默认 catalog 是"standard + ptc + mine"三个，当前会话用 ptc，默认 standard。
    getPresetCatalog: async () => ({
      ok: true,
      value: {
        available: true,
        defaultId: 'standard',
        sessionPresetId: 'ptc',
        presets: [
          { id: 'standard', name: null, broken: null, builtin: true },
          { id: 'ptc', name: null, broken: null, builtin: true },
          { id: 'mine', name: '我的预设', broken: null, builtin: false },
        ],
      },
    }),
    // 文本里带上 presetId，才能验出"DSH 那块显示的是**这个**预设的内容"。
    getPresetPreview: async (presetId) => ({
      ok: true,
      value: {
        available: true,
        presetId,
        dsh: { text: 'PRESET(' + presetId + ')', truncated: false, total: 8 + presetId.length },
        sections: [{ name: 'harness:identity' }],
        modelAssumed: false,
      },
    }),
  }
  return { ...base, ...overrides }
}

// ── 1. P1 回归：恢复默认之后必须还能保存，且提交的是 overclock-only ─────────────
{
  const { runtime, t, calls, settle, restore } = await boot(healthyRemote())
  try {
    let tree = await settle()
    assert.ok(allText(tree).includes('EXISTING CUSTOM'), '首屏载入了已有自定义文本')

    const resetBtn = buttonByText(runtime, tree, t('settings.reset'))
    assert.ok(resetBtn, '页面上有「恢复默认」按钮')
    resetBtn.props.onClick()
    tree = await settle()

    const saveBtn = buttonByText(runtime, tree, t('settings.save'))
    assert.ok(saveBtn, '页面上有「保存」按钮')
    // P1 的核心：旧实现把 mode 设回 custom-only，会让这个按钮永久禁用。
    assert.equal(saveBtn.props.disabled, false, '点了「恢复默认」之后保存必须可用')

    saveBtn.props.onClick()
    tree = await settle()

    const writes = calls.filter((c) => c[0] === 'setInjection')
    assert.equal(writes.length, 1, '点保存必须真的发出一次 setInjection')
    assert.deepEqual(writes[0][1], { custom: '', mode: 'overclock-only' },
      '恢复默认提交空自定义 + overclock-only，而不是 custom-only')
    assert.ok(allText(tree).includes(t('settings.saved')), '保存成功后状态行显示「已保存」')
  } finally {
    restore()
  }
}

// ── 2. 不点保存绝不写盘：打字只是草稿 ─────────────────────────────────────────
{
  const { runtime, t, calls, settle, restore } = await boot(healthyRemote())
  try {
    let tree = await settle()
    const textarea = runtime.find(tree, (n) => n.type === 'textarea')
    assert.ok(textarea, '页面上有 textarea')
    textarea.props.onChange({ target: { value: 'HALF TYPED' } })
    tree = await settle()
    assert.equal(calls.filter((c) => c[0] === 'setInjection').length, 0, '打字阶段一次写盘都没有')
    assert.equal(buttonByText(runtime, tree, t('settings.save')).props.disabled, false, '有改动后保存可用')
  } finally {
    restore()
  }
}

// ── 3. 「仅我的自定义」+ 空自定义：保存必须禁用（不然写进去就是降级组合） ─────────
{
  const { runtime, t, settle, restore } = await boot(healthyRemote())
  try {
    let tree = await settle()
    const textarea = runtime.find(tree, (n) => n.type === 'textarea')
    textarea.props.onChange({ target: { value: '   ' } }) // 纯空白
    tree = await settle()
    const customRadio = runtime.find(tree, (n) => n.type === 'input' && n.props.value === 'custom-only')
    assert.equal(customRadio.props.disabled, true, '纯空白也算空 → 「仅我的自定义」禁用')
  } finally {
    restore()
  }
}

// ── 4. P2 回归：两块「复制全部」必须各复制各的块，且复制全文而不是显示值 ──────────
// v1.4 起"DSH 自身系统提示词"那块的内容来自 getPresetPreview，所以超长文本要由
// getPresetPreview 的桩给，不能再塞给 getPromptPreview.dsh（那个字段已经不渲染了）。
{
  const BIG = 'P'.repeat(25000)
  const BIG_DSH = 'D'.repeat(30000)
  const { runtime, t, clipboardWrites, settle, restore } = await boot(
    healthyRemote({
      getPromptPreview: async () => ({
        ok: true,
        value: {
          sessionId: '0913a3cd-e824-45e6-9f9f-927295338d12',
          enabled: true,
          plugin: { text: BIG, truncated: false, total: BIG.length },
          dsh: { available: true, source: 'live', text: BIG_DSH, truncated: false, total: BIG_DSH.length },
          injection: { custom: '', mode: 'custom-only', degraded: false },
        },
      }),
      getPresetPreview: async (presetId) => ({
        ok: true,
        value: {
          available: true,
          presetId,
          dsh: { text: BIG_DSH, truncated: false, total: BIG_DSH.length },
          sections: [],
          modelAssumed: false,
        },
      }),
    }),
  )
  try {
    const tree = await settle()
    const buttons = collectCopyButtons(tree, t)
    assert.equal(buttons.length, 2, '两块都截断 → 两个「复制全部」')

    buttons[0].props.onClick()
    buttons[1].props.onClick()
    await new Promise((resolve) => setImmediate(resolve))

    assert.equal(clipboardWrites.length, 2, '两次点击各写一次剪贴板')
    // 顺序即本插件注入、DSH 自身；内容必须整份，而不是 20000 字符的显示值。
    assert.equal(clipboardWrites[0], BIG, '本插件那块复制的是全文')
    assert.equal(clipboardWrites[1], BIG_DSH, 'DSH 那块复制的是全文（不是另一块，也不是截断值）')
    assert.notEqual(clipboardWrites[0], clipboardWrites[1], '两块内容不同')
  } finally {
    restore()
  }
}

// ── 5. P2 回归：显示的总长用宿主报告的 total，不是收到的长度 ────────────────────
// v1.4：这条现在落在 presetView 上（DSH 那块的内容来自 getPresetPreview）。
{
  const { runtime, t, settle, restore } = await boot(
    healthyRemote({
      getPromptPreview: async () => ({
        ok: true,
        value: {
          sessionId: '0913a3cd-e824-45e6-9f9f-927295338d12',
          enabled: true,
          plugin: { text: 'P', truncated: false, total: 1 },
          dsh: { available: true, source: 'live', text: 'D', truncated: false, total: 1 },
          injection: { custom: '', mode: 'custom-only', degraded: false },
        },
      }),
      getPresetPreview: async (presetId) => ({
        ok: true,
        value: {
          available: true,
          presetId,
          // 宿主已把它截到 200000，但真实长度是 250000 —— 页面必须显示 250000。
          dsh: { text: 'D'.repeat(200000), truncated: true, total: 250000 },
          sections: [],
          modelAssumed: false,
        },
      }),
    }),
  )
  try {
    const tree = await settle()
    const text = allText(tree)
    assert.ok(text.includes('250000'), '显示宿主报告的真实总长 250000')
    assert.ok(!text.includes('200000'), '不能把传输后收到的 200000 当成总长')
    // 只有 DSH 那块被截断 → 只有一个「复制全部」。
    const buttons = collectCopyButtons(tree, t).length

    assert.equal(buttons, 1, '只有 DSH 那块被截断时只给它按钮')
  } finally {
    restore()
  }
}

// ── 6. 宿主截断、但收到的内容未达前端显示上限：仍要按"已截断"呈现 ──────────────
// 这是 M8 变异（忽略 dsh.truncated）唯一能暴露的场景：
// 传输上限 200000 > 显示上限 20000，所以存在"宿主截了、前端没截"的区间。
// 只靠 dshShown.truncated 判断的实现，在文本短于 20000 时会把已截断的内容当成完整内容。
{
  const { runtime, t, settle, restore } = await boot(
    healthyRemote({
      getPromptPreview: async () => ({
        ok: true,
        value: {
          sessionId: '0913a3cd-e824-45e6-9f9f-927295338d12',
          enabled: true,
          plugin: { text: 'P', truncated: false, total: 1 },
          dsh: { available: true, source: 'live', text: 'D', truncated: false, total: 1 },
          injection: { custom: '', mode: 'custom-only', degraded: false },
        },
      }),
      getPresetPreview: async (presetId) => ({
        ok: true,
        value: {
          available: true,
          presetId,
          // 收到的只有 500 字符（远小于 20000），但宿主说"我截了，真实长度 5000000"。
          dsh: { text: 'D'.repeat(500), truncated: true, total: 5000000 },
          sections: [],
          modelAssumed: false,
        },
      }),
    }),
  )
  try {
    const tree = await settle()
    const text = allText(tree)
    assert.ok(text.includes('5000000'), '短内容但宿主标了截断 → 必须显示真实总长')
    assert.ok(text.includes(t('settings.previewTruncated').replace('{total}', '5000000')),
      '必须出现"已截断"那一行，不能把截断过的内容当成完整内容')
    // 有截断就必须给「复制全部」。
    const buttons = collectCopyButtons(tree, t).length

    assert.equal(buttons, 1, '宿主截断也要给 DSH 那块「复制全部」')
  } finally {
    restore()
  }
}

// ── 7. 本插件那块显示的总长也要用宿主报告的 total ──────────────────────────────
// 复核实测（第三轮 M5）：把 `pv.pluginTotal` 换成 `pv.pluginShown.total` 时三套测试全绿
// —— 说明本插件这条路径原本没有任何护栏。用户把自定义文本填成几十万字符时，
// 显示的总长会少报成 200000（传输上限）而不是真实长度。
{
  const { runtime, t, settle, restore } = await boot(
    healthyRemote({
      getPromptPreview: async () => ({
        ok: true,
        value: {
          sessionId: '0913a3cd-e824-45e6-9f9f-927295338d12',
          enabled: true,
          // 宿主把它截到 200000，但真实长度是 5000000。
          plugin: { text: 'P'.repeat(200000), truncated: true, total: 5000000 },
          dsh: { available: true, source: 'live', text: 'D', truncated: false, total: 1 },
          injection: { custom: 'P'.repeat(200000), mode: 'custom-only', degraded: false },
        },
      }),
    }),
  )
  try {
    const tree = await settle()
    const text = allText(tree)
    assert.ok(text.includes('5000000'), '本插件那块显示宿主报告的真实总长 5000000')
    assert.ok(text.includes(t('settings.previewTruncated').replace('{total}', '5000000')),
      '本插件那块也必须出现"共 5000000 字符，已截断"')
    // DSH 那块没截断（默认桩的 PRESET(ptc) 只有十几个字符）→ 只该有本插件那一个「复制全部」。
    assert.equal(collectCopyButtons(tree, t).length, 1, '只有本插件那块截断时只给它按钮')
  } finally {
    restore()
  }
}

// ── 8. v1.4：挂载就拉 catalog，初始选中"当前会话那个预设" ──────────────────────
{
  const { runtime, t, calls, settle, restore } = await boot(healthyRemote())
  try {
    const tree = await settle()

    // (a) 挂载时必须调 getPresetCatalog（零参数）。
    const catalogCalls = calls.filter((c) => c[0] === 'getPresetCatalog')
    assert.equal(catalogCalls.length, 1, '挂载时调一次 getPresetCatalog')
    assert.equal(catalogCalls[0].length, 1, 'getPresetCatalog 零参数（数组里只有方法名）')

    // (b) 初始选中 = sessionPresetId（ptc），不是 defaultId（standard）。
    const select = runtime.find(tree, (n) => n.type === 'select')
    assert.ok(select, '页面上有原生 select')
    assert.equal(select.props.value, 'ptc', '初始停在"当前会话"用的那个预设上')

    // (c) catalog 到手之后，必须为这个预设真的发一次 getPresetPreview。
    const previewCalls = calls.filter((c) => c[0] === 'getPresetPreview')
    assert.equal(previewCalls.length, 1, 'catalog 到手后自动拉一次预设预览')
    assert.deepEqual(previewCalls[0].slice(1), ['ptc'], '拉的是 sessionPresetId=ptc')

    // (d) DSH 那块显示的是 getPresetPreview 的内容，且**不是** getPromptPreview 的 dsh。
    const text = allText(tree)
    assert.ok(text.includes('PRESET(ptc)'), 'DSH 那块的内容来自 getPresetPreview')
    assert.ok(!text.includes('DSH TEXT'),
      'getPromptPreview 的 dsh 字段不渲染（那是"最近一次真实装配"，不是"这个预设会注入什么"）')
  } finally {
    restore()
  }
}

// ── 9. v1.4：切换 select 真的发出 getPresetPreview('ptc')，且过程有 loading 态 ───
// 为什么这条必须走真交互：切预设是"用户动一下"才发生的事，
// 首屏渲染测试永远看不到 onChange 里到底发了什么、loading 会不会闪。
{
  /** 让 getPresetPreview 挂住，方便在中途观察 loading 态。 */
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const { runtime, t, calls, settle, restore } = await boot(
    healthyRemote({
      getPresetPreview: async (presetId) => {
        await gate
        return {
          ok: true,
          value: {
            available: true,
            presetId,
            dsh: { text: 'PRESET(' + presetId + ')', truncated: false, total: 20 },
            sections: [{ name: 'harness:identity' }],
            modelAssumed: false,
          },
        }
      },
    }),
  )
  try {
    // 首屏：catalog 到手，但预设预览挂在那里 → 必须是 loading 态，不能一块空白。
    let tree = await settle()
    assert.ok(allText(tree).includes(t('settings.presetLoading')), '预设预览进行中要显示 loading')
    // 选中的值已经是 ptc（乐观），但内容还没到。
    const select = runtime.find(tree, (n) => n.type === 'select')
    assert.equal(select.props.value, 'ptc')
    assert.equal(select.props.disabled, true, 'loading 期间锁住选择器，避免连点堆请求')

    release()
    tree = await settle()
    assert.ok(allText(tree).includes('PRESET(ptc)'), 'loading 结束后显示出内容')
    assert.ok(!allText(tree).includes(t('settings.presetLoading')), 'loading 结束后要撤掉提示')

    // 切到另一个预设：必须真的发出 getPresetPreview('mine')。
    const before = calls.filter((c) => c[0] === 'getPresetPreview').length
    const nextSelect = runtime.find(tree, (n) => n.type === 'select')
    assert.equal(nextSelect.props.disabled, false, '空闲时选择器可用')
    nextSelect.props.onChange({ target: { value: 'mine' } })
    tree = await settle()

    const previewCalls = calls.filter((c) => c[0] === 'getPresetPreview')
    assert.ok(previewCalls.length > before, '切换必须再发一次 getPresetPreview')
    assert.deepEqual(previewCalls[previewCalls.length - 1].slice(1), ['mine'], '发的是新选中的预设 id')
    assert.ok(allText(tree).includes('PRESET(mine)'), '切完显示新预设的内容')
    assert.ok(!allText(tree).includes('PRESET(ptc)'), '旧内容必须被换掉，不能两块并存')

    // 切成同一个值不该重复发请求（避免无意义往返）。
    const stable = calls.filter((c) => c[0] === 'getPresetPreview').length
    runtime.find(tree, (n) => n.type === 'select').props.onChange({ target: { value: 'mine' } })
    await settle()
    assert.equal(calls.filter((c) => c[0] === 'getPresetPreview').length, stable,
      '选同一个预设不重复发请求')
  } finally {
    restore()
  }
}

// ── 10. v1.4：「刷新预览」同时重拉 catalog 与当前预设 ────────────────────────────
{
  const { runtime, t, calls, settle, restore } = await boot(healthyRemote())
  try {
    let tree = await settle()
    const before = {
      catalog: calls.filter((c) => c[0] === 'getPresetCatalog').length,
      preset: calls.filter((c) => c[0] === 'getPresetPreview').length,
      preview: calls.filter((c) => c[0] === 'getPromptPreview').length,
    }
    const refresh = runtime.find(tree, (n) => n.type === 'button' && textOf(n) === t('settings.previewRefresh'))
    assert.ok(refresh, '有「刷新预览」按钮')
    refresh.props.onClick()
    tree = await settle()

    assert.ok(calls.filter((c) => c[0] === 'getPresetCatalog').length > before.catalog,
      '刷新要重拉 catalog（新建/删除的预设才会出现）')
    assert.ok(calls.filter((c) => c[0] === 'getPresetPreview').length > before.preset,
      '刷新要重拉当前预设的提示词')
    assert.ok(calls.filter((c) => c[0] === 'getPromptPreview').length > before.preview,
      '刷新也要重拉本插件注入那块')
    // 刷新后仍然停在原来那个预设上，不能跳回 defaultId。
    assert.equal(runtime.find(tree, (n) => n.type === 'select').props.value, 'ptc',
      '刷新保留当前选中的预设')
  } finally {
    restore()
  }
}

// ── 11. v1.4：broken 预设置灰不可选；「不可用」标记要上屏 ────────────────────────
{
  const { runtime, t, settle, restore } = await boot(
    healthyRemote({
      getPresetCatalog: async () => ({
        ok: true,
        value: {
          available: true,
          defaultId: 'standard',
          sessionPresetId: null,
          presets: [
            { id: 'standard', name: null, broken: null, builtin: true },
            { id: 'busted', name: '坏预设', broken: 'missing plugin', builtin: false },
          ],
        },
      }),
    }),
  )
  try {
    const tree = await settle()
    const options = []
    const walk = (item) => {
      if (item === null || item === undefined) return
      if (Array.isArray(item)) {
        for (const child of item) walk(child)
        return
      }
      if (typeof item !== 'object') return
      if (item.type === 'option') options.push(item)
      for (const child of item.children ?? []) walk(child)
    }
    walk(tree)
    assert.equal(options.length, 2, '两个预设两个选项')
    assert.equal(options[1].props.disabled, true, 'broken 项 disabled')
    assert.equal(options[0].props.disabled, false, '正常项可选')
    assert.ok(textOf(options[1]).includes(t('settings.presetBroken')), 'broken 项带「不可用」标记')
    // 没有 sessionPresetId 时退回 defaultId。
    assert.equal(runtime.find(tree, (n) => n.type === 'select').props.value, 'standard',
      '没有当前会话预设时用 defaultId')
  } finally {
    restore()
  }
}

// ── 12. v1.4：catalog 拉不到时不能让设置页白屏，其它功能照常 ──────────────────────
{
  const { runtime, t, settle, restore } = await boot(
    healthyRemote({
      getPresetCatalog: async () => { throw new Error('agentPresets is not available') },
    }),
  )
  try {
    const tree = await settle()
    // 页面仍然画出来了，本插件注入那块照常显示。
    assert.ok(allText(tree).includes('PLUGIN TEXT'), 'catalog 挂了，本插件注入那块照常显示')
    // 没有选项时不给空 select，改给一句说明。
    assert.equal(runtime.find(tree, (n) => n.type === 'select'), undefined, '没有 catalog 就不画空 select')
    assert.ok(allText(tree).includes(t('settings.presetLabel')) || allText(tree).includes(t('settings.presetNone')),
      '要有一句说明，不能留一块空白')
  } finally {
    restore()
  }
}

// ── 13. hooks 运行时自身的回归：不同组件之间不能串状态 ─────────────────────────
// 这里踩过一次真 bug：旧实现把 hooks/deps 放在一张全局表里，于是同一个文件里
// 先跑过的组件会让后跑的组件读到它的状态（实测：一个跑到 51 的组件让另一个本该是 3 的也读到 51）。
// 那种错误会让交互测试给出**看似正常但完全错位**的结论，所以单独钉住。
{
  const runtime = createHooksRuntime(source)
  const React = runtime.React

  /** 造一个独立的组件类型（不能复用同一个函数引用 —— 那样是"同一个组件两次渲染"）。 */
  const makeCounter = (target) => {
    const Component = () => {
      const [n, setN] = React.useState(0)
      React.useEffect(() => {
        if (n < target) setN(n + 1)
      }, [n])
      return React.createElement('span', null, String(n))
    }
    return Component
  }

  const First = makeCounter(51)
  const Second = makeCounter(3)
  const first = runtime.mount(First, {}, { settle: 100 })
  assert.equal(first.children[0], '51', '第一个组件跑到 51')
  const second = runtime.mount(Second, {})
  assert.equal(second.children[0], '3', '第二个组件从 0 开始，不能串到 51')

  // 同一个组件重复挂载时，按真实 React 的语义共用槽位（相当于同一 fiber 再渲染一次）。
  const again = runtime.mount(First, {}, { settle: 100 })
  assert.equal(again.children[0], '51', '同一组件再渲染一次仍是它自己的状态')

  // 达到 settle 上限必须抛错，不能静默停在半路。
  const Slow = makeCounter(80)
  assert.throws(() => runtime.mount(Slow, {}, { settle: 10 }),
    /没有稳定下来/, 'settle 上限触发时报错而不是静默截断')
}

console.log('interaction.test.mjs: ok')