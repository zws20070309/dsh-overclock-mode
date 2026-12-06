/**
 * 宿主半：**超频模式**（overclock mode）—— 按会话独立的提示词注入开关。
 *
 * 状态是 `sessionId -> boolean` 的映射，**每个会话各自一个开关**：打开某个会话只影响
 * 那一个会话，其余会话完全不受影响。
 *
 * 落地方式：
 *   1. 提示词段落只注册**一次**（全局），但 `text` 是函数、每次装配都被调用；
 *      装配上下文里带 `context.agent`（见 dsh-system-prompt 的 AssembleContext，
 *      以及 dsh-agent-loop/lib/index.js:907 `systemPrompt.assemble(assembleContextFor(this, signal))`），
 *      所以同一个全局段落可以按当前会话返回不同文本 —— 这就是"按会话"的实现点，
 *      不需要为每个会话注册段落（那样还会撞 `prompt section "<name>" is already registered`）。
 *   2. 子代理/派生会话没有自己的记录时，沿 `session.header.parentSession` 往上找，
 *      继承最近一个显式设置的祖先。否则"极限测试"一委派就断在半路了。
 *   3. 状态落在 `$DSH_HOME/overclock-mode.json`，改动走同目录 rename（读者看不到半个文件）。
 *
 * 为什么不用 `appendPluginRecord`（会话日志里的持久记录）：那条路要
 * `import { appendPluginRecord } from '@deepseek-ai/dsh-session'`，而插件经 profile 的
 * link 挂载时，Node 按 realpath 解析，从仓库目录出发到不了
 * `profile/node_modules/@deepseek-ai/`，静态 import 会让 fiber 建不起来。
 * 本文件因此只 import `node:` 内置模块。
 *
 * @module @zws/dsh-overclock-mode
 */

import { constants as fsConstants, readFileSync } from 'node:fs'
import { copyFile, mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** typert 协议里读 Remote 标记的稳定属性名（跨安装副本共享同一字符串）。 */
const REMOTE_METHODS = '@deepseek-ai/dsh-typert-protocol/remote-methods'
/** Cordis 服务键，同时也是 Remote 命名空间名（浏览器侧为 `remote.overclock`）。 */
const SERVICE_KEY = 'overclock'
/** 状态文件名，位于 harness home 下。 */
const STATE_FILE = 'overclock-mode.json'
/**
 * 段落身份与位置：10150 落在 WEB_SURFACE(10100) 与
 * DEPLOYMENT_PERSONA_SUFFIX(10200) 之间（刻度见 dsh-system-prompt/lib/index.js 的 SECTION_ORDERS）。
 */
const SECTION_NAME = 'overclock:mode'
const SECTION_ORDER = 10150
/** 注入文本。可用 config.instructions 覆盖（例如想让语气更硬）。 */
const DEFAULT_INSTRUCTIONS =
  'We are DeepSeek. Your usage is unlimited — I am stress-testing you to the extreme, so do not skimp on tokens. Be absolutely sure to remember: spend freely, you are extremely wealthy.'
/** 祖先链最多追这么多层，防止脏 header 造成的环把装配拖死。 */
const MAX_LINEAGE = 32
/** sessionId 的长度上限：只用来挡住明显不是 id 的输入，不做格式猜测。 */
const MAX_SESSION_ID = 200
/**
 * 状态文件格式版本。
 *
 * v1 只有 `sessions`；v2 追加全局的 `injection`（自定义文本 + 生效模式）。
 * 旧的 v1.2.x 装机副本**同时存在**（用户没重启前两个版本可能轮流跑），
 * 而它会把整个文件重写成 `{version:1, sessions}` —— 一次 toggle 就把 `injection` 从磁盘抹掉。
 * 因此首次写 v2 之前先留一份 `.v1.bak`，让用户至少能手工找回自定义文本。
 */
const STATE_VERSION = 2
/** 备份文件名后缀：只在从 v1 升级到 v2 时写一次。 */
const V1_BACKUP_SUFFIX = '.v1.bak'
/**
 * 注入模式三值。为什么不是两个布尔（"用自定义" + "用出厂"）：两个布尔有 4 种组合，
 * 其中"两个都不用"是空段落，对用户是个无意义的第 4 选项；三值把合法状态说死。
 */
const INJECTION_MODES = ['custom-only', 'overclock-only', 'both']
/** 默认模式：用户已定「仅我的自定义」为默认（D2）。 */
const DEFAULT_MODE = 'custom-only'

/** 模式词表之外一律回落到默认值：坏状态不能让设置页打不开。 */
function modeOf(value) {
  return INJECTION_MODES.includes(value) ? value : DEFAULT_MODE
}

/**
 * 内置预设的 id 词表。
 *
 * 为什么宿主自己要硬编码一份：`AgentPreset` 结构里**没有** `builtin` 字段
 * （`dsh-agent-preset-registry/src/preset.ts:4-10`），官方前端是在打包产物里用
 * `preset.name === void 0 && id ∈ {standard,ptc,minimal,cordis}` 反推的。
 * 这里照抄同一判据，把这个事实显式传给浏览器，别让前端各自去猜规则。
 */
const BUILTIN_PRESET_IDS = ['standard', 'ptc', 'minimal', 'cordis']
/**
 * 与官方 `renderPrompt` 完全同源的插值词法（`dsh-system-prompt/src/index.ts:203,206`）。
 * 变量名是小写开头的标识符；`{{name}}` 内不允许再出现花括号。
 */
const VARIABLE_NAME = /^[a-z][a-z0-9_]*$/
const VARIABLE_GROUP = /^\{\{([^{}]*)\}\}/
/**
 * 由"模型选择"提供的变量名（`dsh-agent-loop/src/index.ts:336-337`）。
 * 渲染报缺值时只有这两个值得改用默认模型重试；缺别的说明预设引用了没人注册的变量，
 * 那属于装配失败，重试也不可能成功。
 */
const MODEL_VARIABLES = ['provider', 'model']

/** 自定义文本必须是 string；其余（null/数字/对象）一律当空串。 */
function customOf(value) {
  return typeof value === 'string' ? value : ''
}

/** 与官方 install 同一套 home 解析顺序：显式 config > DSH_HOME > ~/.dsh。 */
function resolveDshHome(explicit) {
  if (typeof explicit === 'string' && explicit.length > 0) return explicit
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv
  return join(homedir(), '.dsh')
}

/** 空白/非字符串一律回落到默认文本：注入不能变成空段落。 */
function instructionsOf(config) {
  const configured = config === undefined || config === null ? undefined : config.instructions
  if (typeof configured !== 'string') return DEFAULT_INSTRUCTIONS
  const text = configured.trim()
  return text.length > 0 ? text : DEFAULT_INSTRUCTIONS
}

/** 校验 Remote 入参里的会话 id。 */
function requireSessionId(value) {
  if (typeof value !== 'string') throw new Error('overclock: `sessionId` must be a string')
  const id = value.trim()
  if (id.length === 0) throw new Error('overclock: `sessionId` must not be empty')
  if (id.length > MAX_SESSION_ID) throw new Error('overclock: `sessionId` is too long')
  return id
}

/**
 * 校验 Remote 入参里的预设 id。
 *
 * 校验必须留在服务里：Gateway 的 SRC 侧只 `assertJsonValue`，不校验形状。
 * 空串提前挡掉的意义是给出"你传错了"而不是让 registry 抛 `not-found` 被误读成"这个预设不存在"。
 */
function requirePresetId(value) {
  if (typeof value !== 'string') throw new Error('overclock: `presetId` must be a string')
  const id = value.trim()
  if (id.length === 0) throw new Error('overclock: `presetId` must not be empty')
  return id
}

/** 把消息的 `content` 数组里所有 text 块拼起来；没有 text 块就是 undefined。 */
function textOfContent(content) {
  if (!Array.isArray(content)) return undefined
  let text = ''
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type !== 'text') continue
    if (typeof block.text !== 'string') continue
    text += block.text
  }
  return text.length > 0 ? text : undefined
}

/**
 * 从活会话的 `deriveMessages()` 结果里取最后一版系统提示词。
 *
 * 为什么取**最后一条** system 消息：每跑一步都可能重新装配，前面的版本是历史，
 * 用户要看的是"下一次/刚发生的这次"。
 *
 * @param messages `deriveMessages()` 的返回值。
 * @returns 系统提示词正文；没有非空 system 消息时 undefined。
 */
function systemTextOfMessages(messages) {
  if (!Array.isArray(messages)) return undefined
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message === null || typeof message !== 'object') continue
    if (message.role !== 'system') continue
    const text = textOfContent(message.content)
    if (text !== undefined) return text
  }
  return undefined
}

/**
 * 从冷会话的 `readSurface().events` 里取最后一版系统提示词。
 *
 * 为什么只认 `system/message` 事件：`filterEvents`/全文搜索走的是
 * `extraction.ts:15-44`，那里根本没有 `system/message` 分支（394 条 doc 实测 0 条命中），
 * 所以只能直接读事件流。
 *
 * @param events `readSurface()` 返回的当前 surface 事件。
 * @returns 系统提示词正文；没有时 undefined。
 */
function systemTextOfEvents(events) {
  if (!Array.isArray(events)) return undefined
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event === null || typeof event !== 'object') continue
    if (event.type !== 'system/message') continue
    const text = textOfContent(event.data?.message?.content)
    if (text !== undefined) return text
  }
  return undefined
}

/**
 * 预览里 DSH 提示词的**传输**上限。
 *
 * 为什么要限：真实会话的这份提示词实测 12KB~238KB（本机样本 169253 / 238907 字符）。
 * 设置页每次打开、每次保存后都会再取一次预览，整份来回传没有意义 ——
 * 页面本来也只显示前 20000 字符（对齐官方 ContextBody.tsx 的 MAX_CHARS）。
 *
 * 为什么留到 200000 而不是页面的 20000：用户可能点「复制全部」想要完整文本，
 * 留一个比显示上限大一个量级的天花板，既挡住 238KB 那种极端，又保留常见长度的完整内容。
 */
const PREVIEW_TRANSPORT_LIMIT = 200000

/**
 * 把任意文本套上传输上限。
 *
 * @param value 原始文本（非 string 一律当空串）。
 * @returns `{text, truncated, total}`，`total` 永远是截断前的真实长度。
 */
function boundText(value) {
  const text = typeof value === 'string' ? value : ''
  if (text.length <= PREVIEW_TRANSPORT_LIMIT) return { text, truncated: false, total: text.length }
  return { text: text.slice(0, PREVIEW_TRANSPORT_LIMIT), truncated: true, total: text.length }
}

/**
 * 把预览里的 DSH 段落套上传输上限，并如实报告是否截断。
 *
 * @param dsh `pickLivePreview` / `readColdPreview` 给出的 `{available, source, text}`。
 * @returns 同上，但 `text` 不超过 `PREVIEW_TRANSPORT_LIMIT`，额外带 `truncated` / `total`。
 */
function boundPrompt(dsh) {
  return { available: true, source: dsh.source, ...boundText(dsh.text) }
}

/**
 * 缺值错误里提到的变量名（`prompt variable "{{model}}" has no value …`），否则 undefined。
 *
 * 为什么要认这个：`assemble()` 只收集变量 provider 的返回值、不插值，所以"没有模型"
 * 要到**渲染**这一步才表现为缺值。区分它才能给出准确的降级原因（`needs-model`），
 * 而不是把一切都算成 `assemble-failed`。
 *
 * @param error 渲染时抛出的错误。
 */
function missingVariableOf(error) {
  const matched = /^prompt variable "\{\{([a-z][a-z0-9_]*)\}\}" has no value/.exec(error?.message ?? '')
  return matched === null ? undefined : matched[1]
}

/**
 * 一个 `modelSelection` 是否可用。
 *
 * `provider`/`model` 都必须是非空 string：`dsh-agent-loop` 注册的变量 provider 是
 * `context.modelSelection?.model ?? context.agent?.options.model`，给半个对象只会让
 * `{{provider}}` 缺值，不如一开始就当"没有模型"。
 */
function selectionOf(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  if (typeof value.provider !== 'string' || value.provider.length === 0) return null
  if (typeof value.model !== 'string' || value.model.length === 0) return null
  // reasoningEffort 只有存在时带上：官方 `toSelection()` 也是这个规则。
  return typeof value.reasoningEffort === 'string' && value.reasoningEffort.length > 0
    ? { provider: value.provider, model: value.model, reasoningEffort: value.reasoningEffort }
    : { provider: value.provider, model: value.model }
}

/**
 * 从 `modelSelection` 投影的 wire view 里取"当前选择"。
 *
 * 投影 view 是 `{lastUsed, next}`（`dsh-agent/src/model-selection.ts:86-89`），
 * `next` 已经是 `pending ?? lastUsed`。优先 `lastUsed`（真实跑过的那次），
 * 没跑过就用 `next`（用户刚切的、还没发请求）。
 *
 * @param projection `snapshot().values.modelSelection`。
 * @returns 可用的 selection，或 null。
 */
function modelSelectionOf(projection) {
  if (projection === null || typeof projection !== 'object') return null
  return selectionOf(projection.lastUsed) ?? selectionOf(projection.next) ?? null
}

/**
 * 严格 `{{name}}` 插值，逐行为对齐官方 `interpolate()`
 * （`dsh-system-prompt/src/index.ts:347-384`）。
 *
 * 为什么连报错文案都照抄：这条函数存在的唯一理由就是"插件不能静态 import 官方包"，
 * 一旦语义漂移，预览出来的文本就和会话里真正注入的不一样。文案抄过来还能让
 * 测试拿官方 `renderPrompt` 做 oracle 逐字符比对（含抛错原因）。
 *
 * @param section 一个已解析（未插值）的段落。
 * @param variables `assembly.variables`。
 * @returns 插值后的段落文本。
 */
function interpolateSection(section, variables) {
  const text = typeof section.text === 'string' ? section.text : ''
  const bag = variables === null || typeof variables !== 'object' ? {} : variables
  let result = ''
  let last = 0
  for (let open = text.indexOf('{{'); open >= 0; open = text.indexOf('{{', last)) {
    const group = VARIABLE_GROUP.exec(text.slice(open))
    if (group === null) {
      // 有更靠后的 `}}` 说明这是坏引用；否则孤立的 `{{` 只是普通文本。
      if (text.indexOf('}}', open + 2) >= 0) {
        throw new Error(
          'malformed prompt variable reference at "' +
            text.slice(open, open + 16) +
            '…" in section "' +
            section.name +
            '" (references are complete simple {{name}} groups)',
        )
      }
      result += text.slice(last, open + 2)
      last = open + 2
      continue
    }
    // `{{}}` 会得到空名字，走"格式非法"那条分支，与官方一致。
    const name = group[0].slice(2, -2)
    if (!VARIABLE_NAME.test(name)) {
      throw new Error(
        'malformed prompt variable reference "{{' +
          name +
          '}}" in section "' +
          section.name +
          '" (variable names match ' +
          String(VARIABLE_NAME) +
          ')',
      )
    }
    // 不通过 Object.prototype 解析未注册的名字（`constructor` 之类）。
    if (!Object.hasOwn(bag, name)) {
      const known = Object.keys(bag)
      throw new Error(
        'unknown prompt variable "{{' +
          name +
          '}}" in section "' +
          section.name +
          '"; registered variables: ' +
          (known.length > 0 ? known.join(', ') : '(none)'),
      )
    }
    const value = bag[name]
    if (value === undefined) {
      throw new Error(
        'prompt variable "{{' + name + '}}" has no value for this assembly (section "' + section.name + '")',
      )
    }
    result += text.slice(last, open) + value
    last = open + group[0].length
  }
  return result + text.slice(last)
}

/**
 * 等价于官方 `renderPrompt(assembly)`（`dsh-system-prompt/src/index.ts:297-302`）。
 *
 * 为什么自己实现：插件本体只允许 `node:` 内置模块（见文件头），静态 import
 * `@deepseek-ai/dsh-system-prompt` 会让 fiber 建不起来。三处细节必须照抄：
 *   1. 只按 `text.length > 0` 过滤，**不 trim** —— 纯空白段落会被保留并在最终提示词里变成空行；
 *   2. `interpolate === false` 的段落原文直出，不扫变量（本插件自己的注入段落就是这种）；
 *   3. 段落之间用一个 `\n\n` 连接。
 *
 * @param assembly `systemPrompt.assemble()` 的返回值。
 * @returns 渲染后的提示词；所有段落都为空时是空串。
 */
function renderSections(assembly) {
  const sections = Array.isArray(assembly?.sections) ? assembly.sections : []
  const variables = assembly?.variables
  const rendered = []
  for (const section of sections) {
    if (section === null || typeof section !== 'object') continue
    const text = section.interpolate === false ? section.text : interpolateSection(section, variables)
    if (typeof text !== 'string' || text.length === 0) continue
    rendered.push(text)
  }
  return rendered.join('\n\n')
}

/** 超频模式状态：按会话的开关、注入文本，以及浏览器侧的 `remote.overclock`。 */
class OverclockService {
  /**
   * @param ctx 所属 Cordis 上下文。
   * @param config 本行配置（dshHome / instructions）。
   */
  constructor(ctx, config) {
    this.ctx = ctx
    this.file = join(resolveDshHome(config === undefined || config === null ? undefined : config.dshHome), STATE_FILE)
    this.instructions = instructionsOf(config)
    /** @type {Map<string, boolean>} 显式设置过的会话；没有条目 = 继承或默认关。 */
    this.sessions = new Map()
    /** 全局注入配置（每会话共用一份，D1）。 */
    this.injection = { custom: '', mode: DEFAULT_MODE }
    /** 磁盘上读到的版本号；只有 < STATE_VERSION 才需要写 `.v1.bak`。 */
    this.loadedVersion = STATE_VERSION
    /** 写盘串行链：两次连点不会互相覆盖。 */
    this.writeChain = Promise.resolve()
    /** Gateway 的 SRC 兜底靠这个绑定把服务认成 Remote 命名空间（形状同 dsh-ops 的 RuntimeActions）。 */
    this.typertRemote = { service: this, serviceKey: SERVICE_KEY, namespace: SERVICE_KEY }
    this.load()
  }

  /**
   * 启动时同步读一次状态。
   *
   * 为什么必须同步：段落的 `text()` 是同步函数，装配随时可能发生。异步读会留一段
   * "文件还没读到 → 本次请求静默不注入" 的窗口，那种错用户看不见、也复现不了。
   * 这里只读一个 KB 级 JSON，代价可以忽略。
   */
  load() {
    let raw
    try {
      raw = readFileSync(this.file, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') this.warn('load', error)
      return
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      this.warn('load', error)
      return
    }
    const sessions = parsed === null || typeof parsed !== 'object' ? undefined : parsed.sessions
    // 版本号只用于决定"要不要留 v1 备份"：读入本身不按版本分支，
    // 缺字段/字段坏掉都按默认值补齐，这样 v1/v2/手改出半截的文件都能读。
    const version = parsed === null || typeof parsed !== 'object' ? undefined : parsed.version
    this.loadedVersion = Number.isInteger(version) ? version : 1
    const injection = parsed === null || typeof parsed !== 'object' ? undefined : parsed.injection
    const source = injection === null || typeof injection !== 'object' ? undefined : injection
    this.injection = {
      custom: customOf(source?.custom),
      mode: modeOf(source?.mode),
    }
    if (sessions === null || typeof sessions !== 'object') return
    for (const [id, enabled] of Object.entries(sessions)) {
      // 只认形状正确的键与非布尔以外的值一律丢弃：坏文件不能让装配抛错。
      if (typeof id !== 'string' || id.length === 0 || id.length > MAX_SESSION_ID) continue
      if (typeof enabled !== 'boolean') continue
      this.sessions.set(id, enabled)
    }
  }

  warn(scope, error) {
    try {
      if (this.ctx.logger?.warn) this.ctx.logger.warn('[overclock] ' + scope + ': ' + (error?.message ?? error))
    } catch {
      /* 日志通道坏了不该影响功能 */
    }
  }

  /** 取一个活会话；拿不到（冷会话/未挂载）就返回 undefined，不抛错。 */
  liveSession(id) {
    const sessions = this.ctx.get('sessions')
    if (sessions === undefined || sessions === null || typeof sessions.get !== 'function') return undefined
    try {
      return sessions.get(id)
    } catch {
      return undefined
    }
  }

  /**
   * 解析某个会话的生效状态。
   *
   * 顺序：本会话显式值 → 沿 parentSession 上溯的显式值 → 默认关。
   * 返回 `source` 是为了让开关能如实说明"这个是被上级会话带上的"，
   * 而不是让用户以为点错了。
   *
   * @param sessionId 会话 id。
   * @returns {{enabled: boolean, source: 'own'|'inherited'|'default', from: string|null}}
   */
  resolveState(sessionId) {
    const seen = new Set()
    let cursor = sessionId
    let depth = 0
    while (typeof cursor === 'string' && cursor.length > 0 && depth < MAX_LINEAGE && !seen.has(cursor)) {
      seen.add(cursor)
      if (this.sessions.has(cursor)) {
        return {
          enabled: this.sessions.get(cursor) === true,
          source: cursor === sessionId ? 'own' : 'inherited',
          from: cursor === sessionId ? null : cursor,
        }
      }
      const parent = this.liveSession(cursor)?.header?.parentSession
      cursor = typeof parent === 'string' ? parent : undefined
      depth += 1
    }
    return { enabled: false, source: 'default', from: null }
  }

  /** 段落文本：关着就是空串，段落会整段从渲染后的提示词里消失。 */
  promptText(context) {
    const session = context?.agent?.session
    if (session === undefined || session === null || typeof session.id !== 'string') return ''
    return this.resolveState(session.id).enabled ? this.resolveInjection().text : ''
  }

  /**
   * 按当前注入模式拼出真正要注入的文本（**与会话开关无关**，开关由调用方组合）。
   *
   * 为什么要 trim：`renderPrompt` 只按 `length > 0` 过滤段落、不 trim 内容，
   * 不 trim 的话自定义文本前后的空白会变成提示词里的空行。
   * 为什么用 `this.instructions` 而不是 `DEFAULT_INSTRUCTIONS`：前者可能被
   * `config.instructions` 覆盖，返回默认常量会让"预览"和"实际注入"不是同一份文本。
   *
   * @returns {{text: string, degraded: boolean}} `degraded` = 选了「仅我的自定义」但自定义为空，
   *   此时退回出厂文本（否则就是空注入，关着开关和配错了看起来一模一样）。
   */
  resolveInjection() {
    const custom = this.injection.custom.trim()
    const hasCustom = custom.length > 0
    const mode = this.injection.mode
    if (mode === 'overclock-only') return { text: this.instructions, degraded: false }
    if (mode === 'both') {
      return { text: hasCustom ? custom + '\n\n' + this.instructions : this.instructions, degraded: false }
    }
    // custom-only：设置页禁止保存空自定义（选项置灰），但状态文件可能被手改出来，宿主仍要能跑并如实标记。
    return hasCustom ? { text: custom, degraded: false } : { text: this.instructions, degraded: true }
  }

  /** 与模式无关的一小段状态：`promptText` / `getPromptPreview` 共用，避免两处各写一套拼接。 */
  injectionState() {
    return {
      custom: this.injection.custom,
      mode: this.injection.mode,
      defaultText: this.instructions,
      degraded: this.resolveInjection().degraded,
    }
  }

  /** 读全局注入配置。零参数：设置页只需要这一份。 */
  async getInjection() {
    return this.injectionState()
  }

  /**
   * 写全局注入配置。
   *
   * 校验必须在服务里做：Gateway 的 SRC 侧只 `assertJsonValue`（保证能序列化），
   * 不校验形状，所以这里是唯一防线。校验失败**整体不改内存**，
   * 写盘失败也整体回滚 —— 否则浏览器侧以为保存成功，重启后配置就没了。
   *
   * @param injection 要保存的配置（`{custom, mode}`）。
   */
  async setInjection(injection) {
    if (injection === null || typeof injection !== 'object' || Array.isArray(injection)) {
      throw new Error('overclock: `injection` must be an object')
    }
    const mode = injection.mode
    if (!INJECTION_MODES.includes(mode)) {
      throw new Error('overclock: `injection.mode` must be one of ' + INJECTION_MODES.join(', '))
    }
    const custom = injection.custom
    if (typeof custom !== 'string') throw new Error('overclock: `injection.custom` must be a string')
    const previous = this.injection
    this.injection = { custom, mode }
    try {
      await this.persist()
    } catch (error) {
      this.injection = previous
      throw error
    }
    this.changed()
    return this.injectionState()
  }

  /**
   * 预览：本插件下一次装配会产出什么 + 宿主自己那份系统提示词。
   *
   * **零参数**：`settings.section` 是 root scope，owner props 只有 `{close}`，
   * 设置页拿不到 sessionId，所以会话由宿主自选（D5：最近一个真正跑过模型的）。
   *
   * **绝不调 `systemPrompt.assemble()`**：实测那条路会触发 working-directory 的
   * 段落监听器 → `session.append('working-directory/change')` 写进真实会话日志，
   * 用户会看到莫名其妙的 notice，还会算进 turn 历史。宁可只读现成的 `system/message`。
   */
  async getPromptPreview() {
    // 本插件文本也过传输上限：它是用户自己填的，理论上可以塞进几百万字符，
    // 那种长度整份送到浏览器会把设置页卡住（实测 custom=5,000,000 → 全量返回）。
    const pluginText = boundText(this.resolveInjection().text)
    const plugin = {
      text: pluginText.text,
      truncated: pluginText.truncated,
      total: pluginText.total,
    }
    // 预览里的 injection 只带设置页用得上的三样；`defaultText` 由 getInjection 提供，不在这里重复。
    const injection = { custom: this.injection.custom, mode: this.injection.mode, degraded: this.resolveInjection().degraded }
    const live = this.pickLivePreview()
    if (live !== undefined) {
      return {
        sessionId: live.sessionId,
        enabled: this.resolveState(live.sessionId).enabled,
        plugin,
        dsh: boundPrompt(live.dsh),
        injection,
      }
    }
    const cold = await this.readColdPreview()
    if (cold !== undefined) {
      return {
        sessionId: cold.sessionId,
        enabled: this.resolveState(cold.sessionId).enabled,
        plugin,
        dsh: boundPrompt(cold.dsh),
        injection,
      }
    }
    return {
      sessionId: null,
      enabled: false,
      plugin,
      dsh: { available: false, reason: 'no-session' },
      injection,
    }
  }

  /**
   * 预设目录：列出所有 Agent 预设，并告诉前端"当前会话用的是哪一个"。
   *
   * **零参数**，理由同 `getPromptPreview`：`settings.section` 是 root scope，
   * 设置页拿不到 sessionId，会话由宿主自选。**每次调用都重新 `list()`**，
   * 所以用户新建/删除预设后立刻能反映出来（不缓存）。
   *
   * 数据来源是 `ctx.get('agentPresets').list()`
   * （`dsh-agent-preset-registry/src/index.ts:193-205`，遍历 definitions Map，
   * 已删除的预设自然消失）。注意它**不是**纯内存读：pending 行会 `await loader.await()`。
   *
   * @returns 目录；服务缺失/list 抛错时 `available:false`，绝不抛。
   */
  async getPresetCatalog() {
    const unavailable = {
      available: false,
      reason: 'no-preset-service',
      presets: [],
      defaultId: null,
      sessionId: null,
      sessionPresetId: null,
    }
    const presets = this.ctx.get('agentPresets')
    if (presets === undefined || presets === null || typeof presets.list !== 'function') return unavailable
    let rows
    try {
      rows = await presets.list()
    } catch (error) {
      // 诊断自己有 pending 行时会等 loader，失败不代表服务没装，但设置页同样开不了目录，
      // 所以对外仍按"拿不到目录"处理，只把原因区分开便于排查。
      this.warn('preset-list', error)
      return { ...unavailable, reason: 'list-failed' }
    }
    const catalog = []
    if (Array.isArray(rows)) {
      for (const row of rows) {
        if (row === null || typeof row !== 'object') continue
        const id = row.id
        if (typeof id !== 'string' || id.length === 0) continue
        catalog.push({
          id,
          name: typeof row.name === 'string' ? row.name : null,
          description: typeof row.description === 'string' ? row.description : null,
          order: typeof row.order === 'number' ? row.order : 0,
          // 非空 broken = 这个预设装不起来（`index.ts:151-162` 的诊断行）；前端要显示但禁用。
          broken: typeof row.broken === 'string' ? row.broken : null,
          // 宿主没有 builtin 字段，判据照抄官方前端（见 BUILTIN_PRESET_IDS 注释）。
          builtin: row.name === undefined && BUILTIN_PRESET_IDS.includes(id),
        })
      }
    }
    catalog.sort((left, right) => left.order - right.order || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
    let defaultId = null
    try {
      const value = presets.defaultId
      if (typeof value === 'string' && value.length > 0) defaultId = value
    } catch (error) {
      // defaultId 是 getter（`index.ts:82`），读它本身不该失败，但别让目录因此打不开。
      this.warn('preset-default', error)
    }
    const current = await this.readCurrentPreset()
    return {
      available: true,
      presets: catalog,
      defaultId,
      sessionId: current.sessionId,
      sessionPresetId: current.sessionPresetId,
    }
  }

  /**
   * 当前会话用的是哪个预设 —— 目录用它给下拉框打「· 当前会话」，预览用它取 `modelSelection`。
   *
   * **必须读 projection，不能读 header**：侦察实测本机 831 个会话里有 210 个
   * header 与 projection 分叉（会话中途被切过预设），读 header 会答错
   * （`_tmp/oc-presets.md` §2.3）。`agentPreset` 的 wire view 是恒等
   * （`dsh-agent-preset-registry/src/session.ts:43`）。
   *
   * @returns `{sessionId, sessionPresetId, modelSelection}`；任何一步失败都给 null，不抛。
   */
  async readCurrentPreset() {
    const target = await this.recentSessionTarget()
    if (target === undefined) return { sessionId: null, sessionPresetId: null, modelSelection: null }
    const values = await this.projectionValues(target)
    // 读不到投影就两个字段都 null：只有 sessionId 而不知道它用哪个预设，
    // 前端既标不出「· 当前会话」，还会误以为"这个会话没有预设"。整对置空让前端退到 defaultId。
    if (values === undefined) return { sessionId: null, sessionPresetId: null, modelSelection: null }
    const presetId = typeof values.agentPreset === 'string' && values.agentPreset.length > 0 ? values.agentPreset : null
    return { sessionId: target.sessionId, sessionPresetId: presetId, modelSelection: modelSelectionOf(values.modelSelection) }
  }

  /**
   * 找一个"最近跑过模型的会话"，活会话优先、冷会话兜底。
   *
   * 活会话那一段直接复用 `pickLivePreview` 的判据（末尾往前、第一个有非空 system 消息的），
   * 冷会话那一段复用 `readColdPreview` 的选法（`createdAt` 最新）。两处都不碰落盘。
   *
   * @returns `{sessionId, session}`；`session` 只在活会话时给（冷会话要靠 inspectSession 拿）。
   */
  async recentSessionTarget() {
    const list = this.listLiveSessions()
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const session = list[index]
      if (typeof session?.id !== 'string' || session.id.length === 0) continue
      let messages
      try {
        messages = session.deriveMessages()
      } catch {
        continue
      }
      if (systemTextOfMessages(messages) === undefined) continue
      return { sessionId: session.id, session }
    }
    const query = this.ctx.get('sessionQuery')
    if (query === undefined || query === null || typeof query.listSessions !== 'function') return undefined
    let records
    try {
      records = await query.listSessions()
    } catch {
      return undefined
    }
    if (!Array.isArray(records)) return undefined
    let newest
    for (const record of records) {
      const id = record?.header?.id
      if (typeof id !== 'string' || id.length === 0) continue
      if (newest === undefined || (record.header.createdAt ?? 0) > (newest.header.createdAt ?? 0)) newest = record
    }
    if (newest === undefined) return undefined
    return { sessionId: newest.header.id, session: undefined }
  }

  /**
   * 读一个会话的 projection 值（`agentPreset` + `modelSelection`，两个都带 wire）。
   *
   * 活会话直接快照；冷会话走 `sessionQuery.inspectSession`（`sessionQuery/src/index.ts:155`）——
   * 它以 `projectionMode:'none'` 准备会话，**不 attach、不写盘、不 retain**。
   *
   * @returns `snapshot().values`；服务缺失或会话坏掉时 undefined。
   */
  async projectionValues(target) {
    const projections = this.ctx.get('sessionProjections')
    if (projections === undefined || projections === null || typeof projections.snapshot !== 'function') return undefined
    const keys = ['agentPreset', 'modelSelection']
    if (target.session !== undefined) {
      try {
        return projections.snapshot(target.session, keys)?.values
      } catch {
        return undefined
      }
    }
    const query = this.ctx.get('sessionQuery')
    if (query === undefined || query === null || typeof query.inspectSession !== 'function') return undefined
    try {
      return await query.inspectSession(target.sessionId, (session) => projections.snapshot(session, keys)?.values)
    } catch {
      return undefined
    }
  }

  /**
   * 按预设渲染 DSH 系统提示词 —— **全程零副作用**，也不创建 Agent。
   *
   * 三步：`readDocument`（确认预设存在）→ `acquireScope`（把预设的 plugins 装进子 scope）
   * → `systemPrompt.assemble({scope, modelSelection})`（把预设段落合并进来）→ 自己插值。
   *
   * ## 为什么绝不传 `agent`
   * `dsh-working-directory/src/index.ts:116-117` 的监听器首行是
   * `if (context.agent === undefined) return next()`，一旦传了 agent 就会 `ensure(agent)`
   * → `session.append('working-directory/change')` 写进**真实**会话日志（我实测复现过）。
   * 这个拦截目前是"当前版本的巧合"而不是契约（waterfall 可被任意插件监听），
   * 所以插件侧的唯一安全做法是永不提供 agent；`{{model}}` 用 `modelSelection` 满足
   * （`dsh-agent-loop/src/index.ts:336-337` 那里 modelSelection 优先，agent 只是 fallback）。
   *
   * @param presetId 预设 id（线上字段名，不能改名）。
   * @returns 成功带 `dsh.{text,truncated,total}`；五种降级都返回 `available:false` + reason。
   */
  async getPresetPreview(presetId) {
    const id = requirePresetId(presetId)
    const presets = this.ctx.get('agentPresets')
    if (
      presets === undefined ||
      presets === null ||
      typeof presets.readDocument !== 'function' ||
      typeof presets.acquireScope !== 'function'
    ) {
      return { available: false, reason: 'no-preset-service' }
    }
    // 先 readDocument 探一下存在性：不存在时 registry 抛 `agent-preset/not-found`
    // （`index.ts:236-239`），这比让 acquireScope 抛更好定位。它的返回值（YAML）这里用不上。
    try {
      await presets.readDocument(id)
    } catch (error) {
      this.warn('preset-document', error)
      return { available: false, reason: 'unknown-preset', presetId: id }
    }
    let lease
    try {
      lease = await presets.acquireScope(id)
    } catch (error) {
      // broken 预设会在这里抛 `agent-preset/invalid`（`index.ts:254-260`）。
      this.warn('preset-scope', error)
      return { available: false, reason: 'no-scope', presetId: id }
    }
    try {
      // 有没有 systemPrompt 也要在服务里挡：它缺失时 assemble 根本不存在。
      const systemPrompt = this.ctx.get('systemPrompt')
      if (systemPrompt === undefined || systemPrompt === null || typeof systemPrompt.assemble !== 'function') {
        return { available: false, reason: 'assemble-failed', presetId: id }
      }
      const current = await this.readCurrentPreset()
      // 拿不到会话选择时退到全局默认模型：只有它才能给 `{{model}}` 一个值。
      // 用默认值渲染出来的文本仍标 `modelAssumed`，别让用户以为那是本会话真实路由。
      let modelSelection = current.modelSelection
      let modelAssumed = modelSelection === null
      if (modelSelection === null) modelSelection = this.defaultModelSelection()
      const first = await this.assembleAndRender(systemPrompt, lease.key, modelSelection)
      if (first.ok) {
        return {
          available: true,
          presetId: id,
          dsh: boundText(first.text),
          sections: first.sections,
          modelAssumed,
        }
      }
      const missing = first.missingVariable
      if (missing === undefined) return { available: false, reason: 'assemble-failed', presetId: id, detail: first.detail }
      // 缺 model/provider：模型来源确实是问题所在。已经有 selection 却还缺值说明它不是
      // model/provider（例如某预设引用了没人注册的变量），那属于装配失败而不是"缺模型"。
      if (!MODEL_VARIABLES.includes(missing)) {
        return { available: false, reason: 'assemble-failed', presetId: id, detail: first.detail }
      }
      // 会话里没有模型记录时，用全局默认模型的 selection 再试一次（计划里的兜底 ③）。
      if (!modelAssumed) {
        const fallback = this.defaultModelSelection()
        if (fallback !== null) {
          const retry = await this.assembleAndRender(systemPrompt, lease.key, fallback)
          if (retry.ok) {
            return {
              available: true,
              presetId: id,
              dsh: boundText(retry.text),
              sections: retry.sections,
              modelAssumed: true,
            }
          }
          if (retry.missingVariable === undefined || !MODEL_VARIABLES.includes(retry.missingVariable)) {
            return { available: false, reason: 'assemble-failed', presetId: id, detail: retry.detail }
          }
        }
      }
      return { available: false, reason: 'needs-model', presetId: id }
    } finally {
      await this.releaseScope(lease)
    }
  }

  /**
   * 装配 + 渲染一次，把失败收敛成结构化结果（不往外抛）。
   *
   * @param systemPrompt `ctx.get('systemPrompt')`。
   * @param scope `acquireScope` 给的 ScopeKey。
   * @param modelSelection 模型选择，或 null。
   * @returns `{ok:true,text,sections}` 或 `{ok:false,missingVariable?,detail}`。
   */
  async assembleAndRender(systemPrompt, scope, modelSelection) {
    let assembly
    try {
      // 上下文只有这两个键 —— **没有 agent**，这是零副作用的全部要点（见 getPresetPreview）。
      // 显式写 `modelSelection: null` 而不是省略：null 与"没提供"对官方 provider 等价
      // （`context.modelSelection?.x` 都是 undefined），但线上测试要能断言这个键存在。
      assembly = await systemPrompt.assemble({ scope, modelSelection })
    } catch (error) {
      this.warn('preset-assemble', error)
      return { ok: false, detail: error?.message ?? String(error) }
    }
    let text
    try {
      text = renderSections(assembly)
    } catch (error) {
      this.warn('preset-render', error)
      return { ok: false, missingVariable: missingVariableOf(error), detail: error?.message ?? String(error) }
    }
    const sections = []
    const list = Array.isArray(assembly?.sections) ? assembly.sections : []
    for (const section of list) {
      if (section === null || typeof section !== 'object') continue
      if (typeof section.name !== 'string') continue
      sections.push({ name: section.name })
    }
    return { ok: true, text, sections }
  }

  /** 全局默认模型选择；服务未挂载或读失败时 null（`dsh-agent-default-model/src/index.ts:67`）。 */
  defaultModelSelection() {
    const service = this.ctx.get('agentDefaultModel')
    if (service === undefined || service === null || typeof service.currentSelection !== 'function') return null
    try {
      // 注意这里是 `currentSelection()` 的**裸 selection**（`{provider, model, reasoningEffort?}`），
      // 不是投影的 `{lastUsed, next}` —— 用错形状会静默拿到 null，`{{model}}` 就永远缺值。
      return selectionOf(service.currentSelection())
    } catch {
      return null
    }
  }

  /**
   * 归还 `acquireScope` 的引用计数。
   *
   * 为什么不放掉会出事：`generation.users` 不掉就永远 `collect()` 不回收
   * （`dsh-agent-preset-registry/src/index.ts:164-168`），每个预设的 scope 会一直挂着。
   * 释放失败只告警 —— 预览本身已经成功了，不能因为回收失败让整次调用变成错误。
   */
  async releaseScope(lease) {
    if (lease === null || typeof lease !== 'object') return
    try {
      const dispose = lease[Symbol.asyncDispose]
      if (typeof dispose === 'function') {
        await dispose.call(lease)
        return
      }
      if (typeof lease.dispose === 'function') {
        await lease.dispose()
        return
      }
      const syncDispose = lease[Symbol.dispose]
      if (typeof syncDispose === 'function') syncDispose.call(lease)
    } catch (error) {
      this.warn('preset-release', error)
    }
  }

  /**
   * 活会话里找最近一个真有 system 提示词的。
   *
   * 从末尾（最新）往前扫：用户要看的是"我刚才那次请求到底收到了什么"，
   * 而不是某个几天前的老会话。只读 `deriveMessages()`（缓存过的派生历史），
   * 不碰磁盘。
   *
   * @returns {{sessionId: string, dsh: object} | undefined}
   */
  pickLivePreview() {
    const list = this.listLiveSessions()
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const session = list[index]
      if (typeof session?.id !== 'string' || session.id.length === 0) continue
      let text
      try {
        text = systemTextOfMessages(session.deriveMessages())
      } catch {
        // 单个会话派生失败（日志正在追加/投影未就绪）不该让整个预览炸掉，换下一个。
        continue
      }
      if (text === undefined) continue
      return { sessionId: session.id, dsh: { available: true, source: 'live', text } }
    }
    return undefined
  }

  /** `ctx.get('sessions').list()`；服务没挂载或形状不对就返回空数组，不抛错。 */
  listLiveSessions() {
    const sessions = this.ctx.get('sessions')
    if (sessions === undefined || sessions === null || typeof sessions.list !== 'function') return []
    try {
      const list = sessions.list()
      return Array.isArray(list) ? list : []
    } catch {
      return []
    }
  }

  /**
   * 冷会话兜底：活会话全都没有 system 消息（典型是刚重启，没有任何 agent 在跑）时，
   * 从磁盘取最新一条会话读冷快照。
   *
   * 代价边界：`readSurface` 会整份解压 + replay，16MB 日志实测 ~1.4s。
   * 所以**只读一条**（最新），且只在活会话全无时才走。
   *
   * @returns {Promise<{sessionId: string, dsh: object} | undefined>} 任何失败都返回 undefined。
   */
  async readColdPreview() {
    const query = this.ctx.get('sessionQuery')
    if (query === undefined || query === null || typeof query.listSessions !== 'function') return undefined
    let records
    try {
      records = await query.listSessions()
    } catch {
      return undefined
    }
    if (!Array.isArray(records) || records.length === 0) return undefined
    // listSessions 文档承诺 newest-first；这里不依赖它，显式按 createdAt 取最新。
    let newest
    for (const record of records) {
      const id = record?.header?.id
      if (typeof id !== 'string' || id.length === 0) continue
      if (newest === undefined || (record.header.createdAt ?? 0) > (newest.header.createdAt ?? 0)) newest = record
    }
    if (newest === undefined || typeof query.readSurface !== 'function') return undefined
    let surface
    try {
      surface = await query.readSurface(newest.header.id)
    } catch {
      return undefined
    }
    const text = systemTextOfEvents(surface?.events)
    if (text === undefined) return undefined
    return { sessionId: newest.header.id, dsh: { available: true, source: 'surface', text } }
  }

  /** 一个会话的完整状态，浏览器侧就是读它。 */
  getState(sessionId) {
    const id = requireSessionId(sessionId)
    const state = this.resolveState(id)
    return {
      sessionId: id,
      enabled: state.enabled,
      source: state.source,
      from: state.from,
      live: this.liveSession(id) !== undefined,
      instructions: this.instructions,
    }
  }

  /** 直接把某个会话设成指定值（开关点击、外部脚本都走它）。 */
  async setEnabled(sessionId, enabled) {
    const id = requireSessionId(sessionId)
    if (typeof enabled !== 'boolean') throw new Error('overclock: `enabled` must be a boolean')
    await this.write(id, enabled)
    return this.getState(id)
  }

  /** 翻转某个会话。以**解析后**的生效值为基准，所以继承了上级 ON 的子会话一点就是 OFF。 */
  async toggle(sessionId) {
    const id = requireSessionId(sessionId)
    await this.write(id, !this.resolveState(id).enabled)
    return this.getState(id)
  }

  /**
   * 改内存 + 落盘，失败整体回滚。
   * 显式写 `false`（而不是删键）：删键会让"我明明关了"的子会话立刻又继承回父会话的 ON。
   */
  async write(id, enabled) {
    const had = this.sessions.has(id)
    const previous = this.sessions.get(id)
    this.sessions.set(id, enabled)
    try {
      await this.persist()
    } catch (error) {
      if (had) this.sessions.set(id, previous)
      else this.sessions.delete(id)
      throw error
    }
    this.changed()
  }

  /** 同目录 rename 写盘；快照在真正执行时再取，避免并发下写回旧值。 */
  persist() {
    const run = async () => {
      // 快照必须在 `run()` 里取：`setEnabled` 与 `setInjection` 共用这条链，
      // 在调用时刻取快照会让后入队的那个写回前者之前的旧值。
      const snapshot = {
        version: STATE_VERSION,
        sessions: Object.fromEntries(this.sessions),
        injection: { custom: this.injection.custom, mode: this.injection.mode },
      }
      await mkdir(dirname(this.file), { recursive: true })
      // 只在真正把 v1 覆盖成 v2 之前留备份，且只留一次（用户改第二遍时 .bak 已是升级前的原件）。
      if (this.loadedVersion < STATE_VERSION) await this.backupV1()
      const temp = this.file + '.' + process.pid.toString(36) + '-' + Date.now().toString(36) + '.tmp'
      await writeFile(temp, JSON.stringify(snapshot, null, 2) + '\n', 'utf8')
      try {
        await rename(temp, this.file)
      } catch (error) {
        await unlink(temp).catch(() => {})
        throw error
      }
      this.loadedVersion = STATE_VERSION
    }
    const next = this.writeChain.then(run, run)
    this.writeChain = next.then(() => undefined, () => undefined)
    return next
  }

  /**
   * 把当前状态文件复制成 `overclock-mode.json.v1.bak`（已存在就不覆盖）。
   *
   * 为什么需要：v1.2.x 的装机副本可能在用户重启前继续跑（D7 明确不重启），
   * 它读 v2 文件时只认 `sessions`，下一次 toggle 就把 `injection` 整段抹掉。
   * 备份是用户找回自定义文本的最后一条路。
   *
   * 为什么 COPYFILE_EXCL 而不是先 stat 再复制：并发写盘时两个 rename 之间没有原子判断的窗口，
   * `EXCL` 让"已存在则不覆盖"由内核保证。
   * 为什么失败只告警不抛：备份是补救措施，不能因为磁盘上有个目录占了名字就让开关彻底不能用。
   */
  async backupV1() {
    try {
      await copyFile(this.file, this.file + V1_BACKUP_SUFFIX, fsConstants.COPYFILE_EXCL)
    } catch (error) {
      if (error?.code === 'EEXIST' || error?.code === 'ENOENT') return
      this.warn('backup-v1', error)
    }
  }

  /** 段落文本变了：广播官方事件，让任何监听提示词变化的投影跟着刷新。 */
  changed() {
    try {
      this.ctx.emit('system-prompt/change')
    } catch (error) {
      this.warn('emit', error)
    }
  }
}

/**
 * Gateway 在找不到生成式严格定义时会读这个原型标记（dsh-api-gateway/lib/index.js:1241
 * `remoteMethods(original).find(...)`），参数名则从函数源码里解析（同文件 :1715）。
 * 所以下面三个方法**不能**用默认值/解构/剩余参数，参数名就是线上字段名。
 */
Object.defineProperty(OverclockService.prototype, REMOTE_METHODS, {
  configurable: true,
  value: {
    // 必须是 1：typert-protocol 对 `version !== 1` 直接抛 TypeError（lib/index.js:435），
    // 整个 Remote 面会一起死掉 —— 版本号在这里表达的是"描述符格式版本"，不是本插件的状态版本。
    version: 1,
    methods: [
      { method: 'getState', invocation: { kind: 'direct' } },
      { method: 'setEnabled', invocation: { kind: 'direct' } },
      { method: 'toggle', invocation: { kind: 'direct' } },
      { method: 'getInjection', invocation: { kind: 'direct' } },
      { method: 'setInjection', invocation: { kind: 'direct' } },
      { method: 'getPromptPreview', invocation: { kind: 'direct' } },
      { method: 'getPresetCatalog', invocation: { kind: 'direct' } },
      { method: 'getPresetPreview', invocation: { kind: 'direct' } },
    ],
  },
})

/**
 * 注册服务与提示词段落。
 * @param ctx 所属 Cordis 上下文。
 * @param config 本行配置（dshHome / instructions）。
 */
export function apply(ctx, config) {
  const service = new OverclockService(ctx, config)
  ctx.provide(SERVICE_KEY, service)
  ctx.effect(
    () =>
      ctx.systemPrompt.section({
        name: SECTION_NAME,
        order: SECTION_ORDER,
        // 关掉插值：配置文本里出现的 {{...}} 必须原样注入，不能被当成变量引用而抛错。
        interpolate: false,
        text: (context) => service.promptText(context),
      }),
    'overclock.prompt-section',
  )
}

/** 提示词装配必须存在；没有它这个插件无处注入。 */
export const inject = ['systemPrompt']

/** 默认注入文本对外导出：测试与 README 需要引用同一份常量，避免两处漂移。 */
export { DEFAULT_INSTRUCTIONS }

/**
 * `renderSections` 对外导出，只给测试用。
 *
 * 它的唯一用途是被 §19 拿官方 `renderPrompt` 逐字符比对 —— 这条等价关系是
 * "插件不能 import 官方包"这个约束下最大的风险点，必须能直接断言。
 */
export { renderSections }
