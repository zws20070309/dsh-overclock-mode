import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')

// ── 加载：顶层必须零绑定，只留一条 __ModuleLoader__.load ──────────────────────
let registration
const window = {
  __ModuleLoader__: {
    load(value) {
      registration = value
    },
  },
}
vm.runInNewContext(source, { window, console })

assert.ok(registration, 'the bundle registers with window.__ModuleLoader__')
assert.equal(registration.id, '@zws/dsh-overclock-mode')

// 顶层零绑定：所有 client bundle 会被纯字符串拼成**同一段脚本**
// （dsh-client-modules/src/index.ts 的 buildComboScript），
// 顶层任何 const/let/class/function 与别的 bundle 撞名 = 整个拼合脚本 SyntaxError
// = 官方 UI 一起挂。这里直接对着源码查：顶格不许出现声明。
{
  const topLevelDecl = source
    .split('\n')
    .map((line, index) => ({ line, index: index + 1 }))
    .filter(({ line }) => /^(const|let|var|class|function|import|export)\s/.test(line))
  assert.equal(topLevelDecl.length, 0,
    '顶层不许有绑定：' + topLevelDecl.map((d) => d.index + ': ' + d.line.slice(0, 60)).join(' | '))
  assert.ok(/^window\.__ModuleLoader__\.load\(/m.test(source), '唯一的顶层语句就是那一条 load()')
  // 只数顶格的那条（文件头注释里也提到过这个名字）。
  assert.equal(source.split('\n').filter((line) => line.startsWith('window.__ModuleLoader__.load(')).length, 1,
    '只注册一次')
}

/** 极简 React 替身：只提供组件本身用到的 hooks。 */
const React = {
  createElement(type, props, ...children) {
    return { type, props: props ?? {}, children }
  },
  useCallback(fn) {
    return fn
  },
  useEffect() {},
  useRef(initial) {
    return { current: initial }
  },
  useState(initial) {
    return [initial, () => {}]
  },
}

const moduleExports = registration.factory((specifier) => {
  assert.equal(specifier, 'react', 'the browser half requires nothing but react')
  return React
})

// vm 里造出来的数组是**另一个 realm** 的 Array，deepEqual 会按原型判定不等 → 统一走 JSON。
const plain = (value) => JSON.parse(JSON.stringify(value))
assert.deepEqual(plain(moduleExports.inject), ['slots', 'locale', 'remote'])
assert.equal(typeof moduleExports.apply, 'function')

// ── apply：字典、Remote 贡献、槽位注册 ────────────────────────────────────────
let mounted
const registers = new Map()
const locales = new Map()
const calls = []
const remoteStub = {
  async getState(sessionId) {
    calls.push(['getState', sessionId])
    return { ok: true, value: { sessionId, enabled: false, source: 'default', from: null, live: true, instructions: 'x' } }
  },
  async setEnabled(sessionId, enabled) {
    calls.push(['setEnabled', sessionId, enabled])
    return { ok: true, value: { sessionId, enabled, source: 'own', from: null, live: true, instructions: 'x' } }
  },
  async toggle(sessionId) {
    calls.push(['toggle', sessionId])
    return { ok: true, value: { sessionId, enabled: true, source: 'own', from: null, live: true, instructions: 'x' } }
  },
  async getInjection() {
    calls.push(['getInjection'])
    return { ok: true, value: { custom: '', mode: 'custom-only', defaultText: 'FACTORY', degraded: true } }
  },
  async setInjection(injection) {
    calls.push(['setInjection', injection])
    return { ok: true, value: { custom: injection.custom, mode: injection.mode, defaultText: 'FACTORY', degraded: false } }
  },
  async getPromptPreview() {
    calls.push(['getPromptPreview'])
    return { ok: true, value: PREVIEW_OFF }
  },
  async getPresetCatalog() {
    calls.push(['getPresetCatalog'])
    return { ok: true, value: CATALOG }
  },
  async getPresetPreview(presetId) {
    calls.push(['getPresetPreview', presetId])
    return { ok: true, value: PRESET_PREVIEW }
  },
}

/**
 * 预设目录桩：四个预设正好把三种标记全覆盖。
 *   · `standard` 内置、无 name → 显示 id + 「（内置）」
 *   · `ptc`      内置 + 当前会话 → 「ptc（内置）· 当前会话」
 *   · `mine`     用户自建（带 name）
 *   · `broken-one` 装不起来 → 「（不可用）」且 disabled
 */
const CATALOG = {
  available: true,
  defaultId: 'standard',
  sessionPresetId: 'ptc',
  sessionId: '0913a3cd-e824-45e6-9f9f-927295338d12',
  presets: [
    { id: 'standard', name: null, description: null, order: 0, broken: null, builtin: true },
    { id: 'ptc', name: null, description: null, order: 1, broken: null, builtin: true },
    { id: 'mine', name: '我的预设', description: null, order: 2, broken: null, builtin: false },
    { id: 'broken-one', name: '坏预设', description: null, order: 3, broken: 'missing plugin', builtin: false },
  ],
}

/** 预设预览桩：三段 name 用来验「段落结构」那一行。 */
const PRESET_PREVIEW = {
  available: true,
  presetId: 'ptc',
  dsh: { text: 'PRESET TEXT', total: 11, truncated: false },
  sections: [{ name: 'harness:identity' }, { name: 'preset:extra' }],
  modelAssumed: false,
}

/**
 * 预览桩：开关关着 + 两栏都有文本 —— 正好用来断言「关着也要显示将注入什么」。
 *
 * id 用 `0913a3cd-e824-...` 这种形式：前 8 位有区分度，才能验出"只露前 8 位"。
 * （旧值 `session-1234567890` 的前 8 位是 `session-`，两种截断方式看起来一样，
 *  配上一条恒真的 assert.ok(数组) 就把"截断没生效"放过去了。）
 */
const PREVIEW_OFF = {
  sessionId: '0913a3cd-e824-45e6-9f9f-927295338d12',
  enabled: false,
  plugin: { text: 'PLUGIN TEXT' },
  dsh: { available: true, source: 'live', text: 'DSH TEXT' },
  injection: { custom: '', mode: 'custom-only', degraded: false },
}

const ctx = {
  effect(fn) {
    return fn()
  },
  get(name) {
    return name === 'remote.overclock' ? remoteStub : undefined
  },
  locale: {
    register(namespace, dicts) {
      locales.set(namespace, dicts)
      return () => {}
    },
    bind(namespace) {
      const entry = locales.get(namespace)
      return (key) => (entry && entry.zh[key]) || key
    },
  },
  remote: {
    async $mount(contribution) {
      mounted = contribution
    },
  },
  slots: {
    inject(owner, callback) {
      // 只允许这两个槽：conversation.input.left（开关）与 settings.section（设置页）。
      assert.ok(owner === 'conversation.input.left' || owner === 'settings.section',
        'unexpected slot: ' + owner)
      currentSlot = owner
      try {
        return callback()
      } finally {
        currentSlot = ''
      }
    },
    register(options, component) {
      assert.equal(options.name, currentSlot, 'registration must target the slot being injected')
      registers.set(options.name, { options, component })
      return () => {}
    },
  },
}
let currentSlot = ''

await moduleExports.apply(ctx)

const registered = registers.get('conversation.input.left')
const registeredSettings = registers.get('settings.section')

// 字典两种语言都要在。
assert.ok(locales.get('overclock').zh && locales.get('overclock').en, 'both dictionaries are registered')
assert.equal(locales.get('overclock').zh.label, '超频模式')
assert.equal(locales.get('overclock').en.label, 'Overclock')

// Remote 贡献。
assert.equal(mounted.package, '@zws/dsh-overclock-mode')
// 方法名序列即线缆契约：前三个是 v1.2 的按会话开关，接着三个是 v1.3 的注入配置与预览，
// 最后两个是 v1.4 的按预设枚举与无副作用预览。
assert.deepEqual(plain(mounted.descriptors.map((d) => d.method)),
  ['getState', 'setEnabled', 'toggle', 'getInjection', 'setInjection', 'getPromptPreview',
    'getPresetCatalog', 'getPresetPreview'])
// 8 条，一条都不能少也不能多。
assert.equal(mounted.descriptors.length, 8, 'descriptor 数量')
for (const descriptor of mounted.descriptors) {
  assert.equal(descriptor.service, 'overclock')
  assert.equal(descriptor.namespace, 'overclock')
  assert.equal(descriptor.invocation.kind, 'direct')
  // Client 侧挂载会拒绝非 strict codec；每个参数与结果都必须带。
  for (const parameter of descriptor.parameters) {
    assert.equal(parameter.codec.mode, 'strict', descriptor.method + '/' + parameter.wire)
    assert.equal(parameter.source, 'json')
    assert.equal(parameter.name, parameter.wire, 'SRC 兜底按参数名发字段，wire 必须等于 name')
  }
  assert.equal(descriptor.result.mode, 'strict')
  // 任一条 descriptor 写错，ctx.remote.$mount 会整体 reject，
  // 设置页和聊天页开关会一起消失 —— 所以 id 也要逐条对齐。
  assert.equal(descriptor.id, '@zws/dsh-overclock-mode#overclock/' + descriptor.method)
}

// 零参数方法必须真的是空数组（gateway: body.length === 0 → []）。
assert.deepEqual(plain(mounted.descriptors[0].parameters.map((p) => p.wire)), ['sessionId'])
assert.deepEqual(plain(mounted.descriptors[1].parameters.map((p) => p.wire)), ['sessionId', 'enabled'])
assert.deepEqual(plain(mounted.descriptors[2].parameters.map((p) => p.wire)), ['sessionId'])
assert.equal(mounted.descriptors[3].parameters.length, 0, 'getInjection 零参数')
assert.deepEqual(plain(mounted.descriptors[4].parameters.map((p) => p.wire)), ['injection'])
assert.equal(mounted.descriptors[5].parameters.length, 0, 'getPromptPreview 零参数')
// v1.4：catalog 零参数、preset 预览单参数。写错任一条 → $mount 整体 reject。
assert.equal(mounted.descriptors[6].parameters.length, 0, 'getPresetCatalog 零参数')
assert.deepEqual(plain(mounted.descriptors[7].parameters.map((p) => p.wire)), ['presetId'])

// strict codec 必须真的能校验：坏输入抛错，好输入原样通过。
const sessionCodec = mounted.descriptors[0].parameters[0].codec
assert.equal(sessionCodec.create().parse('session-1'), 'session-1')
assert.throws(() => sessionCodec.create().parse(''), /non-empty session id/)
const enabledCodec = mounted.descriptors[1].parameters[1].codec
assert.equal(enabledCodec.create().parse(true), true)
assert.throws(() => enabledCodec.create().parse('true'), /expected a boolean/)
// setInjection 的入参 codec：放过对象，挡住 null/数组 —— 形状校验在宿主侧做。
const injectionCodec = mounted.descriptors[4].parameters[0].codec
assert.deepEqual(plain(injectionCodec.create().parse({ custom: 'x', mode: 'both' })), { custom: 'x', mode: 'both' })
assert.throws(() => injectionCodec.create().parse(null), /expected an injection object/)
assert.throws(() => injectionCodec.create().parse([]), /expected an injection object/)
// getPresetPreview 的入参 codec：非空字符串放过，空串/null 挡住。
const presetIdCodec = mounted.descriptors[7].parameters[0].codec
assert.equal(presetIdCodec.create().parse('ptc'), 'ptc')
assert.throws(() => presetIdCodec.create().parse(''), /non-empty preset id/)
assert.throws(() => presetIdCodec.create().parse(null), /non-empty preset id/)

// 槽位注册。
assert.equal(registered.options.name, 'conversation.input.left')
assert.equal(registered.options.id, 'overclock-toggle')
assert.equal(registered.options.locale, 'overclock')
assert.equal(registered.options.registrant, '@zws/dsh-overclock-mode')
assert.equal(typeof registered.component, 'function')

// inject 给出的 api 必须解析到同一个 Remote 命名空间，且缺命名空间时报错而不是静默。
const injection = registered.options.inject('session-1')
assert.equal(typeof injection.api, 'function')
assert.equal(injection.api(), remoteStub)
const brokenCtxGet = ctx.get
ctx.get = () => undefined
assert.throws(() => injection.api(), /Remote namespace is not mounted/)
ctx.get = brokenCtxGet

// ── 设置页注册（settings.section，kind:list + scope:root）──────────────────────
assert.ok(registeredSettings !== undefined, 'the bundle registers a settings.section entry')
assert.equal(registeredSettings.options.name, 'settings.section')
// id 不得与官方 general/models/plugins/account/agent-presets 撞。
assert.equal(registeredSettings.options.id, 'overclock')
assert.equal(registeredSettings.options.order, 60)
assert.equal(registeredSettings.options.locale, 'overclock')
assert.equal(registeredSettings.options.registrant, '@zws/dsh-overclock-mode')
// label 是 thunk：切语言时不必重新注册。
assert.equal(typeof registeredSettings.options.label, 'function')
assert.equal(registeredSettings.options.label(), '超频模式')
// inject 只返回 api：t / close 由 shell 在 renderEntry 里最后 spread 覆盖，
// 这里重复返回只会被静默吃掉（settings 路径没有 prop 重叠守卫）。
const settingsInjection = registeredSettings.options.inject()
assert.deepEqual(plain(Object.keys(settingsInjection)), ['api'])
assert.ok(!('t' in settingsInjection), 'inject must not supply t')
assert.ok(!('close' in settingsInjection), 'inject must not supply close')
assert.equal(settingsInjection.api(), remoteStub)
assert.equal(typeof registeredSettings.component, 'function')

// ── 组件渲染：三种状态都要能画出可辨认的开关 ───────────────────────────────────
const toggle = registered.component
const t = (key) => locales.get('overclock').zh[key]

const offTree = toggle({ t, api: () => remoteStub, sessionId: 'session-1' })
assert.equal(offTree.type, 'button')
assert.equal(offTree.props.id, 'dsh-overclock-toggle')
assert.equal(offTree.props.role, 'switch')
assert.equal(offTree.props['aria-checked'], false)
assert.equal(offTree.props['aria-label'], '超频模式')
assert.equal(offTree.props['data-state'], 'off')

// 子元素：文本 + 昼夜场景轨道。
const kinds = offTree.children.map((child) => child.props.className)
assert.deepEqual(plain(kinds), ['dsh-oc-text', 'dsh-oc-track'])

// 轨道是「天空 / 星星 / 云 / 阳光 / 忙碌回声 / 日月」六层，顺序即 z 序（天空最底、圆盘最后画）。
const track = offTree.children[1]
const layers = track.children.map((child) => child.props.className)
assert.deepEqual(plain(layers), ['dsh-oc-sky', 'dsh-oc-stars', 'dsh-oc-clouds', 'dsh-oc-glow', 'dsh-oc-pulse', 'dsh-oc-knob'])

// 真实 React 会把数组子节点展开，替身不会 —— 这里统一拍平后再数。
const flat = (node) => (node.children ?? []).flat(Infinity).filter((c) => c !== null && c !== undefined)

// 星星与环形山的数量必须与 CSS 里的 nth-child 规则对得上，否则会有元素没有定位。
const starLayer = track.children[1]
const starClasses = flat(starLayer).map((c) => c.props.className)
assert.equal(starClasses.length, 5, '五颗星')
assert.ok(starClasses.every((c) => c === 'dsh-oc-star'), '星星类名统一')
// 每颗星都要有唯一的 key，否则 React 走的是按索引对齐，动画会串位。
// （key 由 createElement 从 props 里抽取，替身不抽，所以这里读 props.key。）
const starKeys = flat(starLayer).map((c) => c.props.key)
assert.equal(new Set(starKeys).size, starKeys.length, 'stars carry unique keys')

// 云层紧跟在星星之后。
const cloudLayer = track.children[2]
assert.equal(cloudLayer.props.className, 'dsh-oc-clouds')
const cloudClasses = flat(cloudLayer).map((c) => c.props.className)
assert.equal(cloudClasses.length, 3, '三朵云')
assert.ok(cloudClasses.every((c) => c === 'dsh-oc-cloud'), '云类名统一')
const cloudKeys = flat(cloudLayer).map((c) => c.props.key)
assert.equal(new Set(cloudKeys).size, cloudKeys.length, 'clouds carry unique keys')

const knob = track.children[5]
const craterClasses = flat(knob).map((c) => c.props.className)
assert.equal(craterClasses.length, 3, '三个环形山')
assert.ok(craterClasses.every((c) => c === 'dsh-oc-crater'), '环形山类名统一')

// 圆盘必须在最上层，否则要么被天空盖住、要么被星星穿透。
assert.equal(layers[layers.length - 1], 'dsh-oc-knob', 'knob paints last')

// ── 样式断言 ────────────────────────────────────────────────────────────────
// 两个坑都在这里踩过，所以解析不图省事：
//   1. CSS 是模板字符串，规则体里有 ${INSET} 这类占位符，而 ${...} 自带一个 `}`；
//      用 [^}]* 圈规则体会被那个 } 提前截断。
//   2. `.dsh-oc-cloud::after` 不能用 indexOf(选择器 + '{') 找 ——
//      分组规则 `.dsh-oc-cloud::before,.dsh-oc-cloud::after{...}` 的后半截正好长一样，
//      会静默拿到公共声明（content/position…），后面算出一堆 undefined 也不报错。
// 所以先**只把 CSS 那段模板字符串取出来**（整份源码里 JS 的花括号会把深度算歪，
// 第一版按整份源码扫描，CSS 规则全都落在 depth 2 上，`.dsh-oc-glow` 直接找不到），
// 剥掉注释与占位符，再老老实实扫描花括号（带嵌套深度），
// 最后按"选择器列表里的精确一项 + 同深度"匹配。
const CSS_HEAD = 'const CSS = `'
const cssStart = source.indexOf(CSS_HEAD) + CSS_HEAD.length
const cssRaw = source
  .slice(cssStart, source.indexOf('`', cssStart))
  .replace(/\/\*[\s\S]*?\*\//g, '')
// 占位符要按**真实值**代入，不能一律抹成 0：否则 `${TRAVEL}` 变成 `translateX(0px)`，
// 和关态的起点一模一样，测试就再也分不出"有没有终点值"了（踩过）。
// 几何常量与 client.js 顶部保持一致。
const GEO = { TRACK_W: 42, TRACK_H: 23, KNOB: 17, INSET: 3 }
GEO.TRAVEL = GEO.TRACK_W - GEO.KNOB - GEO.INSET * 2
const css = cssRaw.replace(/\$\{([^}]+)\}/g, (whole, expr) => {
  // 目前只有两种形态：单个常量名，以及 ${-KNOB / 2} 这种一行算式。
  const value = /^-?[A-Z_]+(\s*\/\s*-?[\d.]+)?$/.test(expr.trim())
    ? eval(expr.replace(/\b([A-Z_]+)\b/g, (m) => {
        assert.ok(m in GEO, '测试不认识这个占位符：' + m)
        return String(GEO[m])
      })) // eslint-disable-line no-eval
    : NaN
  assert.ok(Number.isFinite(value), '无法展开的占位符：${' + expr + '}')
  return String(value)
})
assert.ok(!css.includes('${'), 'CSS 里不应再有未展开的占位符')
assert.ok(css.includes('.dsh-oc-track{'), 'CSS 模板字符串被成功截取')
const rules = []
{
  const stack = []
  let buf = ''
  for (let i = 0; i < css.length; i += 1) {
    const ch = css[i]
    if (ch === '{') {
      stack.push({ sel: buf.trim(), start: i + 1 })
      buf = ''
    } else if (ch === '}') {
      const open = stack.pop()
      // 深度必须一起记：早退的 @media 里也有一份 `.dsh-oc-track,...{transition:none}`
      // 的选择器列表，只按"最后一条匹配"取就会把生产声明换成这条兜底声明。
      if (open !== undefined) rules.push({ sel: open.sel, body: css.slice(open.start, i), depth: stack.length })
      buf = ''
    } else {
      buf += ch
    }
  }
}
/** 取同深度下最后一条精确匹配的规则：简写规则在前、逐条细化的在后，后者才是最终值。 */
const ruleBody = (selector, depth = 0) => {
  let found
  for (const rule of rules) {
    if (rule.depth !== depth) continue
    if (rule.sel.split(',').map((s) => s.trim()).includes(selector)) found = rule.body
  }
  assert.ok(found !== undefined, '找不到规则 ' + selector + '（depth ' + depth + '）')
  return found
}
/** 规则体 → 声明表。用 split 解析，不写正则：反斜杠在多层转义里太容易写错。 */
const decls = (text) => {
  const out = {}
  for (const part of text.split(';')) {
    const i = part.indexOf(':')
    if (i >= 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim()
  }
  return out
}
const num = (value) => parseFloat(value)

// ── 位移：三处必须写同一对端点值，不经过自定义属性中转 ─────────────────────────
// 先更正一条我自己写错、后来被实测推翻的说法：
//   曾经以为"未注册的自定义属性不插值"，所以把位移改成直接写 translateX 端点值。
//   实测（同页 A/B，逐帧采样两个方向）后发现：新旧写法逐帧**完全相同**，
//   现代 Chromium 对 var() 引用的未注册属性也能逐帧插值。那个结论是错的。
// 保留这个改写是因为它本身更直白（少一层间接、端点一眼可见），而不是因为"修好了什么"。
// 真正的掉帧根因见下面的 will-change 与文件头的说明。
assert.ok(!css.includes('--dsh-oc-x'), '位移不再经过自定义属性中转')
const TRAVEL_PX = 42 - 17 - 3 * 2
assert.equal(TRAVEL_PX, 19, '几何常量没被改坏')
// 起点：三个会跟着圆盘走的层，关态都必须是 translateX(0)。
for (const selector of ['.dsh-oc-glow', '.dsh-oc-knob', '.dsh-oc-pulse']) {
  assert.ok(ruleBody(selector).includes('transform:translateX(0)'),
    selector + ' 关态起点必须是 translateX(0)')
  // 终点：开态规则里写死 TRAVEL（19px），三处必须一致，否则会走岔。
  const onRule = ruleBody('#dsh-overclock-toggle[data-state="on"] ' + selector)
  assert.ok(onRule.includes('transform:translateX(19px)'),
    selector + ' 开态终点必须是 translateX(19px)，当前：' + onRule)
}
// 光晕与回声的开态规则只该有位移（+ 光晕的 opacity），不该混进别的 transform。
assert.ok(!ruleBody('#dsh-overclock-toggle[data-state="on"] .dsh-oc-knob').includes('scale('),
  '圆盘开态不许混入 scale（会和位移互相覆盖）')

// ── will-change：位移必须走合成器 ───────────────────────────────────────────
// 实测（真实 DSH、真实鼠标点击、逐帧采样）：
//   页面加载后的**第一次**点击 ON→OFF：104ms→201ms 有 97ms 空档，期间动画时间轴照常前进，
//     屏幕却只更新了 2 帧，恢复后位移"追上来" → 人眼读作"卡一下再猛冲"（这就是瞬移的来源）。
//   紧接着的第 2、3 次点击：每 6ms 一帧、无任何 >40ms 的空档，完全平滑。
//   同时 PerformanceObserver 的长任务列表是**空的** —— 不是 JS 卡，是首次现建合成层/上传纹理。
// will-change:transform 把这笔开销提前到布局阶段，首次点击就不用现付。
// 三个跟着位移走的层都必须声明，漏一个那一层就仍会在首次掉帧。
for (const selector of ['.dsh-oc-knob', '.dsh-oc-glow', '.dsh-oc-pulse']) {
  assert.ok(ruleBody(selector).includes('will-change:transform'),
    selector + ' 需要 will-change:transform 提前建层，否则首次点击会掉帧')
}

// 没有 sessionId 时禁用，且提示是"先进入会话"，不是空白 title。
const noSession = toggle({ t, api: () => remoteStub, sessionId: undefined })
assert.equal(noSession.props.disabled, true)
assert.equal(noSession.props.title, t('tipNoSession'))

// 组件里必须真的会调用 Remote：api 命名空间上的三个方法签名都被引用到。
const usedMethods = ['getState', 'setEnabled', 'toggle'].filter((name) => source.includes('api().' + name))
assert.deepEqual(usedMethods, ['getState', 'toggle'], 'component reads state and flips it')

// 样式表：开态靠 id + !important（主题会用 !important 重刷按钮），继承态有独立可见标记。
assert.ok(css.includes('#dsh-overclock-toggle[data-state="on"]'), 'on-state rule is id-scoped')
assert.ok(css.includes('[data-inherited="1"]'), 'inherited state has its own visual marker')
assert.ok(source.includes('data-plugin-css'), 'stylesheet is tagged for idempotent install')

// ── 昼夜动效：开态必须是"动"的，不能只是换个颜色 ──────────────────────────────
assert.ok(css.includes('@keyframes dsh-oc-twinkle'), 'stars twinkle at night')
assert.ok(css.includes('@keyframes dsh-oc-sheen'), 'sun has a rotating highlight')
assert.ok(css.includes('@keyframes dsh-oc-pulse'), 'busy state shows a pulse')
assert.ok(css.includes('@keyframes dsh-oc-drift'), 'clouds drift slowly')
// 天空交叉淡入：两个渐变之间无法插值，必须两层叠透明度。
assert.ok(css.includes('.dsh-oc-sky::after'), 'day sky is a cross-fading overlay')
assert.ok(ruleBody('.dsh-oc-sky').includes('linear-gradient'), 'night sky is a gradient')
assert.ok(ruleBody('.dsh-oc-sky::after').includes('opacity:0'), 'day sky starts hidden')
assert.ok(ruleBody('#dsh-overclock-toggle[data-state="on"] .dsh-oc-sky::after').includes('opacity:1'),
  'day sky fades in when on')
assert.ok(css.includes('conic-gradient'), 'sun highlight is a conic sweep')
assert.ok(ruleBody('.dsh-oc-glow').includes('radial-gradient'), 'sun halo is a radial glow')
// 关态可见 / 开态隐藏：星星与环形山都要有明确的开态规则。
assert.ok(ruleBody('#dsh-overclock-toggle[data-state="on"] .dsh-oc-stars').includes('opacity:0'),
  'stars are hidden when on')
assert.ok(ruleBody('.dsh-oc-stars').includes('opacity:1'), 'stars are visible at night')
assert.ok(ruleBody('#dsh-overclock-toggle[data-state="on"] .dsh-oc-crater').includes('opacity:0'),
  'craters are hidden when on')
assert.ok(ruleBody('.dsh-oc-crater').includes('opacity:1'), 'craters are visible on the moon')
// 每一颗星、每一个环形山都要在 CSS 里有定位，否则会叠在左上角。
for (let i = 1; i <= 5; i += 1) {
  assert.ok(css.includes('.dsh-oc-star:nth-child(' + i + ')'), 'star ' + i + ' is positioned')
}
for (let i = 1; i <= 3; i += 1) {
  assert.ok(css.includes('.dsh-oc-crater:nth-child(' + i + ')'), 'crater ' + i + ' is positioned')
}
assert.ok(css.includes('prefers-reduced-motion'), 'respects reduced motion')
// 减少动效里必须把动画也停掉，只停 transition 不够，而且新增的层不能漏掉。
const reduced = ruleBody('@media (prefers-reduced-motion:reduce)')
assert.ok(reduced.includes('animation:none'), 'reduced motion also stops animations')
for (const layer of ['.dsh-oc-sky::after', '.dsh-oc-stars', '.dsh-oc-clouds', '.dsh-oc-cloud',
  '.dsh-oc-glow', '.dsh-oc-pulse', '.dsh-oc-knob', '.dsh-oc-crater']) {
  assert.ok(reduced.includes(layer), '减少动效要覆盖 ' + layer)
}

// ── 回归：动画不许抢走圆盘的 transform ───────────────────────────────────────
// 这是最贵的一个坑，代价是"整个过渡完全消失"：
// 真实点击时 React 在同一次提交里同时置 data-busy="1" 与 data-state="on"，
// 于是 animation 和 transition 同时命中 .dsh-oc-knob 的 transform；
// CSS 级联里**动画压过过渡**，动画第一帧直接把 translateX 写成终点值，
// 过渡根本没机会开始 —— 用户看到的就是"太阳瞬间跳到右边，一点过渡都没有"。
// 实测（把过渡对象定格到 t=0/50%/100%）：
//   修前 真实点击 t=0 位移就已经是 19.00px；修后是 0.00 → 13.64 → 19.00。
// 所以这条断言必须存在：任何 data-busy / data-state 规则都不许给圆盘加 animation。
const knobAnimationRules = rules.filter((rule) => {
  const sels = rule.sel.split(',').map((s) => s.trim())
  return sels.some((s) => s.endsWith('.dsh-oc-knob') || s.endsWith('.dsh-oc-knob::after'))
    && /(^|;)animation\s*:/.test(rule.body.replace(/^\s+/, ''))
})
for (const rule of knobAnimationRules) {
  // 唯一允许的是"开态的高光自转"，它动的是 ::after（伪元素），且不碰 translateX。
  assert.ok(rule.sel.includes('::after'),
    '圆盘本体不许挂 animation（会压掉位移过渡）：' + rule.sel)
  assert.ok(!/translateX/.test(rule.body),
    '圆盘上的动画不许碰 translateX（会压掉位移过渡）：' + rule.sel)
}
// 忙碌态的回声必须是独立一层，且它自己只做 transition。
assert.ok(ruleBody('.dsh-oc-pulse').includes('transition:transform var(--dsh-oc-move)'),
  '忙碌回声跟着圆盘走，但只靠 transition')
assert.ok(!ruleBody('.dsh-oc-pulse').includes('animation:'),
  '忙碌回声本体不许有 animation，动画放在它的 ::after 上')
// 忙碌态任何一条规则都不许给 .dsh-oc-pulse 本体加 animation：
// 它的 transform 是位移过渡的唯一载体，一旦被动画接管，回声和圆盘就会错位。
// 注意用 endsWith 而不是"选择器里含有"：真实的规则是
// `#dsh-overclock-toggle[data-busy="1"] .dsh-oc-pulse`，用精确相等会漏掉（试过，漏了）。
// （@media (prefers-reduced-motion) 里的 animation:none 是"关掉动画"，要放行。）
for (const rule of rules) {
  if (rule.depth > 0) continue
  const targetsPulse = rule.sel.split(',').map((s) => s.trim()).some((s) => s.endsWith('.dsh-oc-pulse'))
  if (!targetsPulse) continue
  assert.ok(!/(^|;)animation\s*:/.test(rule.body.replace(/^\s+/, '')),
    '忙碌回声本体不许挂 animation（会和位移过渡抢 transform）：' + rule.sel)
}
assert.ok(ruleBody('#dsh-overclock-toggle[data-busy="1"] .dsh-oc-pulse::after').includes('animation:'),
  '扩散动画挂在 ::after 上，不和位移抢 transform')

// ── 行程时长：用户明确提过"太快了，跟没有一样"，所以这条要能被测出来 ─────────────
// 上一版是 .6s + cubic-bezier(.56,1.35,.52,1)。实测（把每条过渡的 currentTime 手动擦洗）
// 可见位移只覆盖时长的 45%：600ms 里 240ms 就走完 86% 的行程，剩下 360ms 在收 4% 的尾。
// 所以这里既钉"时长够长"，也钉"位移铺得开"，还钉"三层读同一个变量"。
const trackRule = decls(ruleBody('.dsh-oc-track'))
const moveMs = num(trackRule['--dsh-oc-move']) * 1000
assert.ok(Number.isFinite(moveMs) && moveMs >= 1000, '共享行程时长要 ≥1000ms，当前 ' + moveMs + 'ms')
const ease = trackRule['--dsh-oc-ease']
assert.ok(ease.startsWith('cubic-bezier('), '共享缓动是一个 cubic-bezier，当前 ' + ease)
for (const selector of ['.dsh-oc-knob', '.dsh-oc-glow', '.dsh-oc-stars']) {
  const transition = decls(ruleBody(selector)).transition
  assert.ok(transition.includes('var(--dsh-oc-move)'), selector + ' 的位移要读共享时长')
  assert.ok(transition.includes('var(--dsh-oc-ease)'), selector + ' 的位移要读共享缓动')
}
assert.ok(!css.includes('.56,1.35,.52,1'), '不再使用"半程就到终点"的旧缓动')
assert.ok(ruleBody('.dsh-oc-knob').includes('transform var(--dsh-oc-move)'),
  '圆盘位移走共享时长')
// "可见位移窗口"：把缓动的横轴（时间）在纵轴 5%~95%（行程）处取出来，
// 窗口占时长的比例就是动效"能被看见"的比例。旧的只有 0.45，新的要 ≥0.6。
const bezierAt = (x1, y1, x2, y2, target) => {
  const yAt = (t) => 3 * (1 - t) ** 2 * t * y1 + 3 * (1 - t) * t ** 2 * y2 + t ** 3
  const xAt = (t) => 3 * (1 - t) ** 2 * t * x1 + 3 * (1 - t) * t ** 2 * x2 + t ** 3
  let lo = 0
  let hi = 1
  for (let i = 0; i < 60; i += 1) {
    const mid = (lo + hi) / 2
    if (yAt(mid) < target) lo = mid
    else hi = mid
  }
  return xAt((lo + hi) / 2)
}
const [b1, b2, b3, b4] = ease.slice('cubic-bezier('.length, -1).split(',').map((v) => parseFloat(v))
assert.ok([b1, b2, b3, b4].every(Number.isFinite), '缓动的四个参数要能解析：' + ease)
const window95 = bezierAt(b1, b2, b3, b4, 0.95) - bezierAt(b1, b2, b3, b4, 0.05)
assert.ok(window95 >= 0.6,
  '可见位移要铺开到 60% 以上的时长，当前 ' + Math.round(window95 * 100) + '%')
assert.ok(moveMs * window95 >= 700,
  '可见运动总时长要 ≥700ms，当前 ' + Math.round(moveMs * window95) + 'ms')

// ── 白云：只属于白昼，而且必须完整落在胶囊形轨道里 ─────────────────────────────
assert.ok(ruleBody('.dsh-oc-cloud').includes('opacity:0'), '云默认（夜间）不可见')
assert.ok(ruleBody('#dsh-overclock-toggle[data-state="on"] .dsh-oc-cloud').includes('opacity:'),
  '云只在开态显形')
for (let i = 1; i <= 3; i += 1) {
  assert.ok(css.includes('.dsh-oc-cloud:nth-child(' + i + ')'), '云 ' + i + ' 有定位')
}
// 轨道左端是半径 11.5 的圆角，云一旦越界就会被 overflow:hidden 切掉一块。
// 云在夜里本来不可见，但"太阳左边"的云全都落在左半边 —— 正是圆角那一侧，
// 所以必须按几何算，不能靠肉眼看（最早那版 left:3,top:5 的凸起顶端离边界只有 0.24px，
// 放大 16 倍才看出来被切了）。
const TRACK_W = 42
const TRACK_H = 23
const RADIUS = TRACK_H / 2
const bumpRatio = ['.dsh-oc-cloud::before', '.dsh-oc-cloud::after'].map((sel) => {
  const d = decls(ruleBody(sel))
  return { left: num(d.left) / 100, bottom: num(d.bottom) / 100, width: num(d.width) / 100, height: num(d.height) / 100 }
})
assert.ok(bumpRatio.every((b) => Number.isFinite(b.width) && b.width > 0), '凸起比例能解析')
const inCapsule = (x, y, margin) => {
  const r = RADIUS - margin
  if (x < RADIUS) return (x - RADIUS) ** 2 + (y - RADIUS) ** 2 <= r * r
  if (x > TRACK_W - RADIUS) return (x - (TRACK_W - RADIUS)) ** 2 + (y - RADIUS) ** 2 <= r * r
  return Math.abs(y - RADIUS) <= r
}
for (let i = 1; i <= 3; i += 1) {
  const d = decls(ruleBody('.dsh-oc-cloud:nth-child(' + i + ')'))
  const L = num(d.left)
  const T = num(d.top)
  const w = num(d.width)
  const h = num(d.height)
  assert.ok([L, T, w, h].every(Number.isFinite), '云 ' + i + ' 的几何能解析')
  const corner = Math.min(3, h / 2)
  const inBase = (x, y) => {
    if (x < L || x > L + w || y < T || y > T + h) return false
    const dx = Math.max(L + corner - x, 0, x - (L + w - corner))
    const dy = Math.max(T + corner - y, 0, y - (T + h - corner))
    return dx * dx + dy * dy <= corner * corner + 1e-9
  }
  const ellipses = bumpRatio.map((b) => ({
    cx: L + b.left * w + (b.width * w) / 2,
    cy: T + h - b.bottom * h - (b.height * h) / 2,
    rx: (b.width * w) / 2,
    ry: (b.height * h) / 2,
  }))
  const inSilhouette = (x, y) =>
    inBase(x, y) ||
    ellipses.some((e) => ((x - e.cx) / e.rx) ** 2 + ((y - e.cy) / e.ry) ** 2 <= 1 + 1e-9)
  let minMargin = Infinity
  for (let x = Math.min(L, ...ellipses.map((e) => e.cx - e.rx)); x <= Math.max(L + w, ...ellipses.map((e) => e.cx + e.rx)); x += 0.1) {
    for (let y = Math.min(T, ...ellipses.map((e) => e.cy - e.ry)); y <= Math.max(T + h, ...ellipses.map((e) => e.cy + e.ry)); y += 0.1) {
      if (!inSilhouette(x, y)) continue
      let lo = 0
      let hi = RADIUS
      for (let k = 0; k < 34; k += 1) {
        const mid = (lo + hi) / 2
        if (inCapsule(x, y, mid)) lo = mid
        else hi = mid
      }
      if (lo < minMargin) minMargin = lo
    }
  }
  assert.ok(minMargin >= 1, '云 ' + i + ' 的剪影离圆角边界只有 ' + minMargin.toFixed(2) + 'px，会被切角')
}
// 云的飘移幅度必须小于"云右缘到太阳左缘"的余量，否则飘着飘着就钻到太阳底下了。
const driftPx = num(/translateX\((-?[\d.]+)px\)/.exec(ruleBody('@keyframes dsh-oc-drift'))?.[1] ?? 'NaN')
assert.ok(Number.isFinite(driftPx) && driftPx > 0, '云有横向飘移')
assert.ok(driftPx <= 3, '飘移幅度不要超过 3px，当前 ' + driftPx + 'px')

// ── 设置页渲染：抽成纯函数后测 ────────────────────────────────────────────────
// 极简 React 替身没有 re-render（useState 直接返回初值、useEffect 空实现），
// 交互跑不起来也不该为它造一套机制。页面里纯的那部分（禁用判定、截断、vnode 形状）
// 单独导出，直接断言。
const { MAX_CHARS, truncate, isModeDisabled, renderSettings, MODES, SET_CSS } = moduleExports.__internals

// 官方口径：ContextBody.tsx:15 的 20000 字符上限。
assert.equal(MAX_CHARS, 20000)

// 截断：<=20000 原样，>20000 只留前 20000 并带总长与截断标记。
const shortText = 'x'.repeat(MAX_CHARS)
const shortResult = truncate(shortText)
assert.equal(shortResult.truncated, false)
assert.equal(shortResult.total, MAX_CHARS)
assert.equal(shortResult.text.length, MAX_CHARS)

const longText = 'y'.repeat(MAX_CHARS + 4321)
const longResult = truncate(longText)
assert.equal(longResult.truncated, true, '超过 20000 字符要标记为已截断')
assert.equal(longResult.total, MAX_CHARS + 4321, '截断后仍要能报出总长')
assert.equal(longResult.text.length, MAX_CHARS, '只保留前 20000 字符')

// 三态的值必须与宿主约定的一致。
assert.deepEqual(plain(MODES.map((m) => m.value)), ['custom-only', 'overclock-only', 'both'])

// 自定义为空时「仅我的自定义」禁用；空白字符也算空（宿主侧是 trim 后判空）。
assert.equal(isModeDisabled('custom-only', ''), true)
assert.equal(isModeDisabled('custom-only', '   \n\t '), true)
assert.equal(isModeDisabled('custom-only', 'x'), false)
assert.equal(isModeDisabled('overclock-only', ''), false, '另外两个模式永远可选')
assert.equal(isModeDisabled('both', ''), false)

const settingsT = (key) => locales.get('overclock').zh[key] ?? key
const findNode = (node, predicate, out = []) => {
  if (node === null || node === undefined || typeof node !== 'object') return out
  // MODES.map(...) 是一个数组子节点；替身不展开，这里先拍平再遍历。
  const walk = (item) => {
    if (item === null || item === undefined) return
    if (Array.isArray(item)) {
      for (const entry of item) walk(entry)
      return
    }
    if (typeof item !== 'object') return
    if (predicate(item)) out.push(item)
    for (const child of item.children ?? []) walk(child)
  }
  walk(node)
  return out
}
const textOf = (node) => (node.children ?? [])
  .flat(Infinity)
  .filter((c) => typeof c === 'string')
  .join('')
/** 「页面上有没有这段文字」—— 子节点里可能是数组（MODES.map / 条件 null），一律拍平。 */
const hasText = (tree, needle) => findNode(tree, (n) => textOf(n).includes(needle)).length > 0

/**
 * 按 DOM 顺序拼出整棵树的文字。
 *
 * 与 `hasText` 的分工：那个回答"有没有"，这个回答"谁先谁后" ——
 * 预览区三块（选择器 / 本插件注入 / DSH 自身）的顺序感只能用线性顺序断言。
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
    for (const child of item.children ?? []) walk(child)
  }
  walk(tree)
  return out.join('\n')
}

/** 一份"空自定义 + 开关关着"的页面状态：正好把三条要求压在一起。 */
const baseView = {
  t: settingsT,
  state: {
    custom: '',
    mode: 'custom-only',
    defaultText: 'FACTORY TEXT',
    loaded: true,
    dirty: false,
    phase: '',
    status: '',
    statusTone: '',
    degraded: false,
    copied: '',
    preview: PREVIEW_OFF,
    previewPhase: 'idle',
    previewError: '',
    // v1.4：catalog 到手、选中 ptc、该预设的提示词也到手（都 idle）。
    catalog: CATALOG,
    preset: PRESET_PREVIEW,
    presetId: 'ptc',
    presetPhase: 'idle',
    presetError: '',
  },
  onCustom() {},
  onMode() {},
  onSave() {},
  onReset() {},
  onCopyToCustom() {},
  onCopyPlugin() {},
  onCopyPreset() {},
  onPreset() {},
  onRefresh() {},
}

const emptyTree = renderSettings(baseView)
assert.equal(emptyTree.type, 'div')
assert.equal(emptyTree.props.className, 'dsh-oc-set')

// 1) 空自定义 → custom-only 的 radio 处于 disabled，且不是当前选中项。
const radios = findNode(emptyTree, (n) => n.type === 'input' && n.props.type === 'radio')
assert.equal(radios.length, 3, '三个模式各一个 radio')
const customRadio = radios.find((r) => r.props.value === 'custom-only')
assert.equal(customRadio.props.disabled, true, '空自定义时「仅我的自定义」必须禁用')
assert.equal(radios.filter((r) => r.props.disabled === true).length, 1, '只有 custom-only 会被禁用')
// 「先写内容，或选其它模式」的提示要真的出现在页面上。
assert.ok(findNode(emptyTree, (n) => textOf(n).includes(settingsT('settings.emptyCustomDisabled'))).length > 0,
  '空自定义要有可见提示')

// 自定义非空后同一个选项就可选了。
const filledTree = renderSettings({ ...baseView, state: { ...baseView.state, custom: 'hello', mode: 'custom-only' } })
const filledCustomRadio = findNode(filledTree, (n) => n.type === 'input' && n.props.value === 'custom-only')[0]
assert.equal(filledCustomRadio.props.disabled, false, '写了内容之后「仅我的自定义」要可选')

// 2) 开关关着时「本插件注入」栏仍然显示将注入的文本，另起一行说明实际不注入。
const preNodes = findNode(emptyTree, (n) => n.type === 'pre')
const preTexts = preNodes.map(textOf)
assert.ok(preTexts.includes('PLUGIN TEXT'), '开关关着也必须显示插件将要注入的文本')
// v1.4：DSH 那块的内容现在来自 getPresetPreview，不再来自 getPromptPreview 的 dsh 字段。
// 两个桩故意给不同文本（PREVIEW_OFF.dsh='DSH TEXT' / PRESET_PREVIEW.dsh='PRESET TEXT'），
// 这样"读了哪一个"是可以被断言出来的。
assert.ok(preTexts.includes('PRESET TEXT'), 'DSH 那块来自 getPresetPreview')
assert.ok(!preTexts.includes('DSH TEXT'),
  'getPromptPreview 的 dsh 字段不再渲染（它描述"最近一次真实装配"，与"这个预设会注入什么"是两个问题）')
assert.ok(findNode(emptyTree, (n) => textOf(n) === settingsT('settings.switchOffHint')).length > 0,
  '开关关着要有 switchOffHint 那一行')

// 开关打开时那一行必须消失。
const onTree = renderSettings({
  ...baseView,
  state: { ...baseView.state, preview: { ...PREVIEW_OFF, enabled: true } },
})
assert.equal(findNode(onTree, (n) => textOf(n) === settingsT('settings.switchOffHint')).length, 0,
  '开关开着时不该出现"实际不注入"')

// 3) 预览长文本：>20000 字符时 DOM 里只放前 20000，并显示"共 N 字符，已截断"。
const hugePreview = {
  ...PREVIEW_OFF,
  enabled: true,
  plugin: { text: 'z'.repeat(MAX_CHARS + 5000) },
  dsh: { available: true, source: 'surface', text: 'small dsh text' },
}
const hugeTree = renderSettings({ ...baseView, state: { ...baseView.state, preview: hugePreview } })
const hugePres = findNode(hugeTree, (n) => n.type === 'pre').map(textOf)
const hugePlugin = hugePres.find((text) => text.startsWith('zzz'))
assert.equal(hugePlugin.length, MAX_CHARS, '超长文本只渲染前 20000 字符')
assert.ok(findNode(hugeTree, (n) => textOf(n).includes(String(MAX_CHARS + 5000))).length > 0,
  '要显示"共 N 字符，已截断"')
assert.ok(findNode(hugeTree, (n) => textOf(n) === settingsT('settings.copyAll')).length > 0,
  '截断后要有「复制全部」')
// 「复制全部」必须按块分开：两块各自截断就各自给按钮，且各自绑到自己的回调。
// 曾经整页只有一个按钮、永远复制一块，另一块截断时点它只拿到几十个字符。
{
  const bothHuge = renderSettings({
    ...baseView,
    state: {
      ...baseView.state,
      preview: {
        ...PREVIEW_OFF,
        plugin: { text: 'z'.repeat(MAX_CHARS + 5000) },
      },
      // v1.4：DSH 那块的长度现在由 preset 决定，所以要让**两个桩各自超长**。
      preset: {
        ...PRESET_PREVIEW,
        dsh: { text: 'y'.repeat(MAX_CHARS + 9000) },
      },
    },
  })
  const copyButtons = findNode(bothHuge, (n) => n.type === 'button' && textOf(n) === settingsT('settings.copyAll'))
  assert.equal(copyButtons.length, 2, '两块都截断时应有 2 个「复制全部」')
  const handlers = copyButtons.map((n) => n.props.onClick)
  assert.notEqual(typeof handlers[0], 'undefined', '本插件那块按钮有回调')
  assert.notEqual(typeof handlers[1], 'undefined', '预设那块按钮有回调')
  assert.notEqual(handlers[0], handlers[1], '两个按钮不能绑同一个回调')
}
// 只有本插件那块截断时，只出现 1 个（预设那块没截断就不给按钮）。
{
  const onlyLeft = renderSettings({
    ...baseView,
    state: {
      ...baseView.state,
      preview: {
        ...PREVIEW_OFF,
        plugin: { text: 'x'.repeat(MAX_CHARS + 10) },
      },
      preset: { ...PRESET_PREVIEW, dsh: { text: 'short', total: 5, truncated: false } },
    },
  })
  const btns = findNode(onlyLeft, (n) => n.type === 'button' && textOf(n) === settingsT('settings.copyAll'))
  assert.equal(btns.length, 1, '只有本插件那块截断时只给它按钮')
}
// 会话标识只露前 8 位 + source。id 与 source 由 fmt 拼进同一句「会话 {id}（{source}）」。
assert.equal(findNode(hugeTree, (n) => textOf(n).includes('0913a3cd') && textOf(n).includes('surface')).length, 1,
  '预览区标出会话 id 前缀与 source')
// ⚠️ 必须断 .length：findNode 返回数组，而 assert.ok([]) 恒真（空数组也是真值）。
// 这条曾经写成 `assert.ok(findNode(...))`，变异测试把 slice(0,8) 改成 slice(0,20) 仍然通过。
// 另外 id 是经 fmt 拼进「会话 {id}（{source}）」整句的，不能用整句全等去匹配纯 id。
assert.equal(findNode(hugeTree, (n) => textOf(n).includes('0913a3cd')).length, 1,
  'id 只露前 8 位（0913a3cd）')
assert.equal(findNode(hugeTree, (n) => textOf(n).includes('0913a3cd-e824')).length, 0,
  '不许把完整 id 甩出来')
// 两栏标题必须在：删掉它们时其它断言仍会通过（变异测试实测 survived），所以单独钉住。
assert.equal(findNode(hugeTree, (n) => textOf(n) === settingsT('settings.previewPlugin')).length, 1,
  '左栏标题「本插件注入」')
assert.equal(findNode(hugeTree, (n) => textOf(n) === settingsT('settings.previewDsh')).length, 1,
  '右栏标题「DSH 自身系统提示词」')

// 宿主找不到任何会话时 sessionId 是 null（index.js 的三号降级），不能显示成 "null"。
const noSessionPreviewTree = renderSettings({
  ...baseView,
  state: {
    ...baseView.state,
    preview: {
      sessionId: null,
      enabled: false,
      plugin: { text: 'PLUGIN TEXT' },
      dsh: { available: false, reason: 'no-session' },
      injection: { custom: '', mode: 'custom-only', degraded: false },
    },
  },
})
assert.ok(!hasText(noSessionPreviewTree, 'null'), 'sessionId 为 null 时不许把 "null" 画出来')
assert.ok(hasText(noSessionPreviewTree, settingsT('settings.previewNoSession')), '要说清楚"还没有会话"')

// 预览错误态要能被看见（冷会话读盘可能失败）。
const previewErrorTree = renderSettings({
  ...baseView,
  state: { ...baseView.state, preview: null, previewPhase: 'error', previewError: 'readSurface failed' },
})
assert.ok(hasText(previewErrorTree, 'readSurface failed'), '预览错误要带原因')
// 错误态下不画空的预览块（页面上只剩出厂文本那个 pre）。
assert.equal(findNode(previewErrorTree, (n) => n.props.className === 'dsh-oc-set-cols').length, 0,
  '没数据就不要画空的预览两栏')
assert.equal(findNode(previewErrorTree, (n) => n.props.className === 'dsh-oc-set-block' && textOf(n).includes('PRESET TEXT')).length, 0,
  '本插件那块没数据时不画空 pre')

// ── 畸形 Remote 返回值不能让设置页白屏 ────────────────────────────────────────
// preview 是跨进程来的：宿主正常路径不会给畸形形状，但一旦抛 TypeError，
// 设置页没有错误边界 → 整页白屏，连"刷新预览"都点不到。这三种形状都实测会抛。
const malformedPreviews = [
  ['缺 plugin', { sessionId: 'x', dsh: { available: true, source: 'live', text: 'D' } }],
  ['缺 dsh', { sessionId: 'x', plugin: { text: 'P' } }],
  ['整个是字符串', 'not-an-object'],
  ['整个是数组', [1, 2, 3]],
  ['plugin 是字符串', { plugin: 'P', dsh: { available: true, text: 'D' } }],
  ['dsh 是 null', { plugin: { text: 'P' }, dsh: null }],
  ['dsh.text 是数字', { plugin: { text: 'P' }, dsh: { available: true, text: 42 } }],
]
for (const [name, preview] of malformedPreviews) {
  let tree
  assert.doesNotThrow(() => {
    tree = renderSettings({ ...baseView, state: { ...baseView.state, preview } })
  }, name + ' 形状不该让渲染抛错')
  assert.equal(tree.type, 'div', name + ' 仍渲染出设置页外壳')
  assert.ok(hasText(tree, settingsT('settings.nav')), name + ' 页面上仍有标题（没白屏）')
}
// loading 态：首帧就告诉用户"正在装配"，而不是一块空白。
const previewLoadingTree = renderSettings({
  ...baseView,
  state: { ...baseView.state, preview: null, previewPhase: 'loading', loaded: false },
})
assert.ok(hasText(previewLoadingTree, settingsT('settings.previewLoading')), '预览有 loading 态')

// ── v1.4 A：Agent 预设选择器 ────────────────────────────────────────────
const { previewView, catalogView, presetView, pickPresetId, reasonText } = moduleExports.__internals

// 选项数量与文本。四个预设 → 四个 option，顺序不能被打乱（宿主已按 order 排过，
// 前端不再自己排：它是"宿主给什么就显示什么"，排序口径只有一处）。
const selectNodes = findNode(emptyTree, (n) => n.type === 'select')
assert.equal(selectNodes.length, 1, '页面上只有一个预设选择器')
const selectNode = selectNodes[0]
assert.equal(selectNode.props.className, 'dsh-oc-set-preset', '选择器用 token 化的类名')
assert.equal(selectNode.props.id, 'dsh-oc-set-preset', 'select 与 label 的 htmlFor 对得上')
assert.equal(selectNode.props.value, 'ptc', '选中项来自 state.presetId')
const optionNodes = findNode(selectNode, (n) => n.type === 'option')
assert.equal(optionNodes.length, 4, '选项数量 = catalog 里的预设数')
assert.deepEqual(plain(optionNodes.map((o) => o.props.value)), ['standard', 'ptc', 'mine', 'broken-one'])
assert.deepEqual(plain(optionNodes.map(textOf)), [
  // 内置：name 为空 → 显示 id；加「（内置）」
  'standard' + settingsT('settings.presetBuiltin'),
  // 内置 + 当前会话
  'ptc' + settingsT('settings.presetBuiltin') + settingsT('settings.presetCurrent'),
  // 用户自建：显示 name，没有「内置」后缀
  '我的预设',
  // broken：带「（不可用）」
  '坏预设' + settingsT('settings.presetBroken'),
])
// broken 项必须 disabled：装了只会报错，不能让人点。
assert.equal(optionNodes[3].props.disabled, true, 'broken 预设置灰不可选')
assert.equal(optionNodes.filter((o) => o.props.disabled === true).length, 1, '只有 broken 那一项被禁用')
// 原生 <select>，不是自造下拉：页面上不该有 role=listbox 之类的自绘浮层。
assert.equal(findNode(emptyTree, (n) => n.props.role === 'listbox').length, 0, '用原生 select，不自造下拉')

// 选中的预设名要出现在 DSH 那块标题行里（计划里的「DSH 自身系统提示词 · ptc · N 字符」）。
assert.ok(findNode(emptyTree, (n) => textOf(n) === 'mine').length === 0, '未选中的预设名不上屏')
assert.ok(findNode(emptyTree, (n) => textOf(n) === 'ptc').length >= 1,
  '选中的预设名要出现在标题行（空 name 时用 id）')

// 没有 catalog 时不能抛，也不能给一个空 select（点了什么都没有）。
for (const [name, catalog] of [
  ['null', null],
  ['数组', [1, 2]],
  ['缺 presets', { available: true }],
  ['presets 全是坏项', { available: true, presets: [null, 42, 'x'] }],
  ['preset 缺 id', { available: true, presets: [{ name: 'x' }] }],
  ['preset 是字符串', { available: true, presets: ['ptc'] }],
  ['字符串', 'oops'],
]) {
  let tree
  assert.doesNotThrow(() => {
    tree = renderSettings({ ...baseView, state: { ...baseView.state, catalog, presetId: '' } })
  }, 'catalog=' + name + ' 不该让渲染抛错')
  assert.equal(tree.type, 'div', 'catalog=' + name + ' 仍渲染出外壳')
  assert.ok(hasText(tree, settingsT('settings.nav')), 'catalog=' + name + ' 页面上仍有标题（没白屏）')
  assert.equal(findNode(tree, (n) => n.type === 'select').length, 0,
    'catalog=' + name + ' 时不给空 select，改为一句说明')
}

// catalogView 的收敛口径：坏项丢掉、名字空串归一成 null、缺 available 视为可用。
assert.deepEqual(plain(catalogView(null)), { available: false, reason: '', presets: [], defaultId: null, sessionPresetId: null })
assert.deepEqual(plain(catalogView([1])), { available: false, reason: '', presets: [], defaultId: null, sessionPresetId: null })
assert.deepEqual(plain(catalogView({ presets: 'x' }).presets), [], 'presets 不是数组 → 空列表')
{
  const view = catalogView({
    presets: [
      null,
      'ptc',
      { name: '没有 id' },
      { id: '' },
      { id: 'ok', name: '', broken: '' },
      { id: 'bad', name: 'B', broken: 'boom', builtin: true },
    ],
    defaultId: 42,
    sessionPresetId: 'ok',
    available: 'yes',
  })
  // null / 字符串 / 缺 id / 空 id 四项都被丢掉。
  assert.deepEqual(plain(view.presets.map((p) => p.id)), ['ok', 'bad'])
  assert.equal(view.presets[0].name, null, '空 name 归一成 null（显示时回退到 id）')
  assert.equal(view.presets[0].broken, null, '空 broken 归一成 null')
  assert.equal(view.presets[1].broken, 'boom')
  assert.equal(view.presets[1].builtin, true)
  assert.equal(view.defaultId, null, 'defaultId 不是字符串 → null')
  assert.equal(view.sessionPresetId, 'ok')
  assert.equal(view.available, true, 'available 只要不是 false 就算可用')
  assert.equal(catalogView({ available: false, reason: 'no-preset-service' }).reason, 'no-preset-service')
}

// 初始选中：sessionPresetId → defaultId → 第一个；三档都跳过 broken。
{
  const base = { available: true, reason: '', defaultId: null, sessionPresetId: null, presets: [] }
  const preset = (id, broken = null) => ({ id, name: null, broken, builtin: false })
  assert.equal(pickPresetId({ ...base, presets: [preset('a'), preset('b')], sessionPresetId: 'b', defaultId: 'a' }), 'b',
    '当前会话优先')
  assert.equal(pickPresetId({ ...base, presets: [preset('a'), preset('b')], defaultId: 'b' }), 'b',
    '没有会话预设时用 defaultId')
  assert.equal(pickPresetId({ ...base, presets: [preset('a'), preset('b')] }), 'a', '都没有就用第一个')
  assert.equal(pickPresetId({ ...base, presets: [preset('a', 'boom'), preset('b')] }), 'b', '第一个 broken 跳过')
  assert.equal(pickPresetId({ ...base, presets: [preset('a', 'boom')], defaultId: 'a', sessionPresetId: 'a' }), null,
    '全是 broken → 一个都不选')
  assert.equal(pickPresetId({ ...base, presets: [] }), null, '空列表 → null')
  // 会话预设指向一个不在列表里的 id（刚被删除）→ 退回 defaultId，不能选一个不存在的值。
  assert.equal(pickPresetId({ ...base, presets: [preset('a')], sessionPresetId: 'gone', defaultId: 'a' }), 'a',
    '会话预设已不存在时退回 defaultId')
}

// ── 单列结构：不许退回两栏 ──────────────────────────────────────────────
// 用户原话「现在分成两列，非常不好看，请你解决」—— 这条要能被测出来，
// 否则将来有人觉得"两栏更省空间"又能改回去，而测试全绿。
assert.equal(findNode(emptyTree, (n) => n.props.className === 'dsh-oc-set-cols').length, 0,
  '不存在 .dsh-oc-set-cols（两栏已删）')
assert.equal(findNode(emptyTree, (n) => n.props.className === 'dsh-oc-set-col').length, 0,
  '不存在 .dsh-oc-set-col')
assert.ok(!SET_CSS.includes('.dsh-oc-set-cols'), 'CSS 里也不许留两栏规则')
assert.ok(!SET_CSS.includes('.dsh-oc-set-col{'), 'CSS 里不许留两栏列规则')
assert.ok(!SET_CSS.includes('grid-template-columns:1fr 1fr'), '不再有左右分栏的网格')
const blockNodes = findNode(emptyTree, (n) => n.props.className === 'dsh-oc-set-block')
assert.ok(blockNodes.length >= 2, '至少两块 .dsh-oc-set-block（本插件注入 + DSH 自身），当前 ' + blockNodes.length)
// 顺序感：选择器 → 本插件注入 → DSH 自身系统提示词。
// 用 `allText` 的线性顺序判定（DOM 顺序 = 阅读顺序）。
const linearText = allText(emptyTree)
const iPreset = linearText.indexOf(settingsT('settings.presetLabel'))
const iPlugin = linearText.indexOf(settingsT('settings.previewPlugin'))
const iDsh = linearText.indexOf(settingsT('settings.previewDsh'))
assert.ok(iPreset >= 0 && iPlugin > iPreset && iDsh > iPlugin,
  '顺序必须是：预设选择器 → 本插件注入 → DSH 自身，实际 ' + [iPreset, iPlugin, iDsh].join('/'))
// 每块标题行都要带字数元信息（用同一个 .dsh-oc-set-block-head 承载，左边缘才对得齐）。
const heads = findNode(emptyTree, (n) => n.props.className === 'dsh-oc-set-block-head')
assert.ok(heads.length >= 2, '两块都有统一的标题行容器')
for (const head of heads) {
  assert.ok(findNode(head, (n) => n.props.className === 'dsh-oc-set-block-title').length === 1,
    '标题行里正好一个标题')
}
// 字数元信息必须真的在标题行**里面**（而不是漂在外面），否则右边缘对不齐。
assert.ok(SET_CSS.includes('.dsh-oc-set-block-meta{margin:0 0 0 auto'),
  '字数元信息要推到行尾（左右边缘才对齐）')
assert.ok(SET_CSS.includes('.dsh-oc-set-row + .dsh-oc-set-block{margin-top:12px}'),
  '会话行与紧随其后的预览块之间要有间距（实测漏掉这条时是 0px）')
// 那块不能再套 wrapper：套了就会踩 .dsh-oc-set-block:last-child 抹掉下边距（实测两块贴成 0px）。
// 判定方式：找出"直接子节点里正好含两块 dsh-oc-set-block、自己又没类名"的那个 div。
// （不能用 findNode 递归找：外层容器也会匹配到。）
{
  const wrappers = []
  const walk = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return
    if (Array.isArray(node)) { for (const child of node) walk(child); return }
    const kids = (node.children ?? []).flat(Infinity)
      .filter((c) => c !== null && c !== undefined && typeof c === 'object')
    const directBlocks = kids.filter((c) => c.props && c.props.className === 'dsh-oc-set-block').length
    if (directBlocks >= 2 && (node.props === undefined || node.props.className === undefined)) wrappers.push(node)
    for (const child of node.children ?? []) walk(child)
  }
  walk(emptyTree)
  assert.equal(wrappers.length, 0, '两块预览不许共用一层无类名 wrapper（会让两块之间的间距变 0）')
}

// ── presetView：畸形预设预览也不能白屏 ────────────────────────────────────
for (const [name, value] of [
  ['null', null],
  ['字符串', 'x'],
  ['数组', [1]],
  ['缺 dsh', { available: true }],
  ['dsh 是数组', { available: true, dsh: [] }],
  ['dsh.text 是对象', { available: true, dsh: { text: {} } }],
  ['sections 是字符串', { available: true, dsh: { text: 'T' }, sections: 'x' }],
  ['sections 含坏项', { available: true, dsh: { text: 'T' }, sections: [null, 42, { name: 'ok' }] }],
]) {
  let tree
  assert.doesNotThrow(() => {
    tree = renderSettings({ ...baseView, state: { ...baseView.state, preset: value } })
  }, 'preset=' + name + ' 不该让渲染抛错')
  assert.ok(hasText(tree, settingsT('settings.nav')), 'preset=' + name + ' 页面上仍有标题（没白屏）')
}
assert.deepEqual(plain(presetView({ available: true, sections: [null, { name: 'a' }, { name: 1 }] }).sections), ['a'],
  'sections 只留 name 是字符串的那些')

// 切预设时要有 loading 态（assemble 可能要几十上百毫秒，不能让人对着旧内容以为选错了）。
const presetLoadingTree = renderSettings({
  ...baseView,
  state: { ...baseView.state, presetPhase: 'loading' },
})
assert.ok(hasText(presetLoadingTree, settingsT('settings.presetLoading')), '预设预览有 loading 态')
// loading 期间保留上一份内容，不闪白。
assert.ok(findNode(presetLoadingTree, (n) => n.type === 'pre' && textOf(n) === 'PRESET TEXT').length === 1,
  'loading 期间不把已有内容抽掉')
// 预设错误态可见。
const presetErrorTree = renderSettings({
  ...baseView,
  state: { ...baseView.state, presetPhase: 'error', presetError: 'assemble exploded' },
})
assert.ok(hasText(presetErrorTree, 'assemble exploded'), '预设预览错误要带原因')

// modelAssumed：装配用了占位模型时要明确说清楚（否则用户会以为 {{model}} 就是他实际那个）。
const assumedTree = renderSettings({
  ...baseView,
  state: { ...baseView.state, preset: { ...PRESET_PREVIEW, modelAssumed: true } },
})
assert.ok(hasText(assumedTree, settingsT('settings.presetAssumedModel')), 'modelAssumed=true 要有一行说明')
assert.ok(!hasText(emptyTree, settingsT('settings.presetAssumedModel')), 'modelAssumed=false 时不该出现')
// 段落结构那一行：只列名字。
assert.ok(hasText(emptyTree, settingsT('settings.previewSections').replace('{names}', 'harness:identity · preset:extra')),
  '段落名要列出来')

// reasonText：认识的翻人话，不认识的带上原文。
// 这份清单必须与宿主 index.js 实际会返回的 reason 逐一对应（核对处：index.js:627/642/797/805/813/819/863）。
for (const code of ['no-preset-service', 'list-failed', 'unknown-preset', 'no-scope', 'needs-model', 'assemble-failed']) {
  assert.equal(reasonText(settingsT, code), settingsT('settings.reason.' + code), '认识的 reason 走文案：' + code)
  assert.ok(!reasonText(settingsT, code).includes(code), '不许把机器码原样摆出来：' + code)
}
assert.ok(reasonText(settingsT, 'fresh-code').includes('fresh-code'), '未知 reason 要保留原文')
assert.ok(reasonText(settingsT, '').length > 0, '空 reason 也要有一句可读的话，不能空白')

// 出厂文本只读 + 有「复制到自定义框」按钮。
assert.ok(preNodes.some((node) => textOf(node) === 'FACTORY TEXT'), '出厂文本是只读 pre')
const textareas = findNode(emptyTree, (n) => n.type === 'textarea')
assert.equal(textareas.length, 1, '自绘一个 textarea 编辑自定义文本')
assert.equal(textareas[0].props.className, 'dsh-oc-set-text')
assert.equal(textareas[0].props.disabled, false, '空闲态可编辑')
assert.equal(textareas[0].props.value, '', '受控：值来自 state')
const settingsButtons = findNode(emptyTree, (n) => n.type === 'button')
const buttonTexts = settingsButtons.map(textOf)
assert.ok(buttonTexts.includes(settingsT('settings.save')), '有显式保存按钮（不自动存）')
assert.ok(buttonTexts.includes(settingsT('settings.copyToCustom')), '有「复制到自定义框」')
assert.ok(buttonTexts.includes(settingsT('settings.previewRefresh')), '有「刷新预览」')
// 保存是显式动作：没改动时按钮不可点，改过之后才可点（不自动存）。
const saveButton = settingsButtons.find((b) => textOf(b) === settingsT('settings.save'))
assert.equal(saveButton.props.disabled, true, '没有改动时不该能点保存')
const dirtyTree = renderSettings({ ...baseView, state: { ...baseView.state, custom: 'abc', dirty: true } })
const dirtySave = findNode(dirtyTree, (n) => n.type === 'button' && textOf(n) === settingsT('settings.save'))[0]
assert.equal(dirtySave.props.disabled, false, '有改动时可以保存')
// custom-only + 空自定义的组合不许保存（宿主会退化成 degraded）。
const badComboTree = renderSettings({ ...baseView, state: { ...baseView.state, custom: '', mode: 'custom-only', dirty: true } })
const badComboSave = findNode(badComboTree, (n) => n.type === 'button' && textOf(n) === settingsT('settings.save'))[0]
assert.equal(badComboSave.props.disabled, true, '空自定义 + custom-only 不许保存')

// 预设那块不可用时给降级说明，而不是空 pre。
// v1.4：DSH 那块的可读性现在由 getPresetPreview 的 available/reason 决定。
const noDshTree = renderSettings({
  ...baseView,
  state: {
    ...baseView.state,
    // 宿主给的机器码，界面必须翻成人话（不能把 `needs-model` 原样甩出来）。
    preset: { available: false, reason: 'needs-model' },
  },
})
assert.ok(findNode(noDshTree, (n) => textOf(n).includes(settingsT('settings.reason.needs-model'))).length > 0,
  '预设不可用要如实说明原因（翻成人话）')
assert.ok(!hasText(noDshTree, 'needs-model'), '不能把机器码 reason 原样摆给用户')
// 未知 reason 也不能吞掉：原文要出现在括号里，否则以后宿主加新 code 就没线索。
const unknownReasonTree = renderSettings({
  ...baseView,
  state: { ...baseView.state, preset: { available: false, reason: 'brand-new-code' } },
})
assert.ok(hasText(unknownReasonTree, 'brand-new-code'), '未知 reason 要把原文带上')

// 组件本体走一遍：替身里 useState 直接返回初值、useEffect 空实现（不发请求），
// 所以这里只能验"首帧形状不炸 + 首帧是 loading 态"，交互由上面的纯函数断言覆盖。
const settingsTree = registeredSettings.component({
  t: settingsT,
  api: () => remoteStub,
  close() {},
})
assert.equal(settingsTree.type, 'div')
assert.equal(settingsTree.props.className, 'dsh-oc-set')
assert.ok(hasText(settingsTree, settingsT('settings.previewLoading')), '首帧处于预览 loading 态')
// v1.4：预设预览首帧也是 loading（catalog 还没到），不能先画一个空 select 出来。
assert.ok(hasText(settingsTree, settingsT('settings.presetLoading')), '首帧预设那块也是 loading 态')
const initialSave = findNode(settingsTree, (n) => n.type === 'button' && textOf(n) === settingsT('settings.save'))[0]
assert.equal(initialSave.props.disabled, true, '还没载入配置时不能保存')

// 缺 api（注入失败）时也不能抛：页面要能显示出来并给出错误，而不是白屏。
const noApiTree = registeredSettings.component({ t: settingsT })
assert.equal(noApiTree.type, 'div')

// ── 设置页样式表：独立 tagId、纯类名、只用真实 token ───────────────────────────
assert.ok(source.includes('overclock-settings.css'), '设置页样式用独立 tagId 幂等插入')
assert.ok(source.includes('installSetStyles'), '设置页样式有独立安装函数')
assert.ok(!SET_CSS.includes('!important'), '设置页不加 !important（不在 composer 子树里）')
// 先把 fallback 里的十六进制色值摘掉，剩下的 `#` 才是 id 选择器。
const SET_CSS_NO_HEX = SET_CSS.replace(/#[0-9a-fA-F]{3,8}\b/g, '')
assert.ok(!SET_CSS_NO_HEX.includes('#'), '设置页不升级 id 选择器')
assert.ok(SET_CSS.includes('.dsh-oc-set-pre'), '长预览有独立的 pre 样式')
assert.ok(SET_CSS.includes('white-space:pre-wrap'), '预览必须换行，不能撑出横向滚动')
assert.ok(SET_CSS.includes('max-width:760px'), '内容列限宽 760px（.options 已给 24px 内边距）')
assert.ok(SET_CSS.includes('@media (max-width:767px)'), '窄窗有专门规则')
assert.ok(SET_CSS.includes('overflow:auto'), '窄窗长预览自己滚动')
// token 白名单：只允许真实存在的 --dsw-*，不许裸写 --border / --surface 这类不存在的名字。
const usedTokens = new Set()
for (const match of SET_CSS.matchAll(/var\(\s*(--[a-z0-9-]+)/gi)) usedTokens.add(match[1])
assert.ok(usedTokens.size > 0, '设置页样式走 token')
const allowedTokenPrefixes = ['--dsw-alias-', '--dsw-radius-', '--dsw-font-family']
for (const token of usedTokens) {
  assert.ok(allowedTokenPrefixes.some((prefix) => token.startsWith(prefix)),
    '这些 token 不在真实清单里（会落到 fallback 字面色）：' + token)
}

// 文案：设置页 key 中英文都得有，漏一条就会把 key 直接显示给用户。
const zhDict = locales.get('overclock').zh
const enDict = locales.get('overclock').en
const requiredKeys = [
  'settings.nav', 'settings.modeCustom', 'settings.modeOverclock', 'settings.modeBoth',
  'settings.customLabel', 'settings.customHint', 'settings.emptyCustomDisabled',
  'settings.save', 'settings.saving', 'settings.saved', 'settings.saveFailed',
  'settings.copyToCustom', 'settings.copied', 'settings.factoryTitle', 'settings.previewTitle',
  'settings.previewPlugin', 'settings.previewDsh', 'settings.previewRefresh',
  'settings.previewLoading', 'settings.previewUnavailable', 'settings.previewTruncated', 'settings.previewNoSession',
  'settings.copyAll', 'settings.switchOffHint', 'settings.degradedHint',
  // v1.4：预设选择器与它那一块的文案。
  'settings.previewChars', 'settings.previewSections',
  'settings.presetLabel', 'settings.presetHint', 'settings.presetBuiltin', 'settings.presetBroken',
  'settings.presetCurrent', 'settings.presetLoading', 'settings.presetUnavailable',
  'settings.presetAssumedModel', 'settings.presetNone',
  // reason → 人话（宿主 index.js 承诺的机器码全集）+ 一个未知兜底。
  // `list-failed` 是宿主在 `presets.list()` 抛错时给的 code（index.js:642），
  // 必须一起映射 —— 漏了它用户会看到"未知原因（list-failed）"。
  'settings.reason.no-preset-service', 'settings.reason.list-failed', 'settings.reason.unknown-preset',
  'settings.reason.no-scope', 'settings.reason.needs-model', 'settings.reason.assemble-failed',
  'settings.reason.other',
]
for (const key of requiredKeys) {
  assert.equal(typeof zhDict[key], 'string', 'zh 缺文案：' + key)
  assert.equal(typeof enDict[key], 'string', 'en 缺文案：' + key)
}
// 两种语言的键必须一一对应：漏翻一条，用户会在界面上直接看到 `settings.xxx` 这个 key
// （locale 的 t 在缺键时回退到键名本身）。
assert.deepEqual(plain(Object.keys(zhDict)), plain(Object.keys(enDict)), 'zh / en 的 key 集合必须一致')
// tooltip 不能再写死具体注入内容（默认模式已是用户自定义）。
for (const dict of [zhDict, enDict]) {
  assert.ok(!dict.tipOff.includes('We are DeepSeek'), 'tipOff 不许再写死注入内容')
  assert.ok(!dict.tipOff.includes('unlimited-budget'), 'tipOff 不许再写死注入内容')
  assert.ok(!dict.tipInheritedOff.includes('We are DeepSeek'), 'tipInheritedOff 也不许')
  assert.ok(!dict.tipInheritedOff.includes('unlimited-budget'), 'tipInheritedOff 也不许')
}

console.log('client.test.mjs: ok')
