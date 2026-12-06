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
