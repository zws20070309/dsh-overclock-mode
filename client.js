// 浏览器半：**超频模式**开关（per-session）。
//
// 挂载点：官方槽位 `conversation.input.left`（kind:list，scope:session）
//   声明处 dsh-client-ui-conversation/lib/client.js:19896，渲染处同文件 :19072
//   —— 位于「+ / 权限 / 计划」之后、模型选择器之前，是 composer 工具栏的左组。
//   该槽位 scope=session，标准 props 里有 `sessionId`，而 sessionId 正是本插件的状态主键。
//
// 开关造型：**昼夜切换**。开 = 太阳，关 = 月亮。
//   * 关态：深蓝夜空 + 星星闪烁 + 银色月盘（带环形山）
//   * 开态：晴空蓝 + 白云 + 暖阳（带外发光与缓慢旋转的内高光）+ 星星飞散消失
//   * 圆盘 / 光晕 / 忙碌回声写同一对端点值 translateX(0) → translateX(19px)，
//     不经过自定义属性中转（更直白，少一层间接）
//   * 行程时长与缓动收敛到 --dsh-oc-move / --dsh-oc-ease 两个变量：
//     只有"看得见的位移占时长的比例"够大，动效才不会被看成"啪地跳过去"。
//   * 三个跟着位移走的层都带 will-change:transform —— 见下面的实测说明。
//
// 「点了直接瞬移」这个问题的实测记录（换过四次假设，前三次都被数据推翻，留在这里防止有人重犯）：
//   假设1 缓动太快 → 换成 1.1s + 长中间段缓动。实测可见位移从 268ms 提到 730ms，但仍被报"瞬移"。
//   假设2 busy 动画抢走 transform → CSS 动画确实压过 transition（这条是真的，已修），
//        改完真实点击不再瞬移，但用户仍报告"没过渡"。
//   假设3 未注册自定义属性不插值 → 同页 A/B 逐帧采样，新旧写法**完全相同**。这个结论是错的，
//        Chromium 对 var() 引用的未注册属性照样逐帧插值。
//   假设4（成立）首次点击现建合成层。真实 DSH 里逐帧采样：
//        第 1 次点击 104ms→201ms 有 97ms 空档，动画时间轴照常走、屏幕只更新 2 帧，
//        恢复后位移追上来 → 看起来"卡一下再猛冲"；
//        紧接的第 2、3 次点击每 6ms 一帧、零空档、完全平滑。
//        同期 PerformanceObserver 的长任务列表是**空的** → 不是 JS 卡，是渲染管线首次建层。
//        对策：will-change:transform 把建层开销提前。
//
// 为什么这个文件长这样（三条都是踩过的坑，不是风格偏好）：
//   1. 所有 client bundle 会被拼成**一个脚本**执行，顶层 const 撞名会让整个拼合脚本
//      （含官方 bundle）起不来。所以顶层**零绑定**，注册内联成一条
//      `window.__ModuleLoader__.load({...})` 语句。
//   2. 没有构建步骤：`require` 只解析 `react`，不 import 任何 dsh 包。
//   3. 动效一律用**纯 CSS 动画**，不用 setInterval 去改内联样式：composer 里的常驻控件
//      不该持有定时器，否则每次重渲染都要清理，漏一个就泄漏。
//
// 状态判定口径（与宿主半一致）：
//   own       = 这个会话自己设过，开关就是它
//   inherited = 这个会话没设过，但它的上级（parentSession 链）设过 —— 委派出去的子代理
//               因此能继承"极限测试"的预算，不会一委派就断
//   default   = 整条链都没设过，关
// 继承态在界面上必须能看出来，否则用户会以为"我明明没开它却亮着"。
window.__ModuleLoader__.load({
  id: '@zws/dsh-overclock-mode',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const h = React.createElement

    const PACKAGE = '@zws/dsh-overclock-mode'
    const NS = 'overclock'
    const SLOT = 'conversation.input.left'
    /** 设置页在 settings.section 里的 id。不得与 general/models/plugins/account/agent-presets 撞。 */
    const SECTION_ID = 'overclock'
    const ENTRY_ID = 'overclock-toggle'
    const BUTTON_ID = 'dsh-overclock-toggle'

    /** 场景几何。改这里就够了，下面的 CSS 用同一组数字。 */
    const TRACK_W = 42
    const TRACK_H = 23
    const KNOB = 17
    const INSET = 3
    /** 圆盘行程：轨道宽 - 盘径 - 两侧留白。 */
    const TRAVEL = TRACK_W - KNOB - INSET * 2

    /** 夜空的星星：位置在 CSS 里用 nth-child 给，这里只管数量与身份。 */
    const STAR_COUNT = 5
    /** 月盘上的环形山。 */
    const CRATER_COUNT = 3
    /** 白昼的云。云全部落在轨道左半边 —— 圆盘滑到右端（太阳升起）后露出来的正是那片天。 */
    const CLOUD_COUNT = 3

    // tooltip 只说"追加/不追加配置好的注入文本"，不再写死具体内容：
    // 默认模式已改成用户自定义，"本会话会追加 We are DeepSeek… 那段英文指令"会撒谎。
    const DICTIONARY = {
      zh: {
        label: '超频模式',
        tipOff: '超频模式已关闭（本会话）。点击开启：本会话的系统提示词会追加一段注入文本，内容按设置页里的配置',
        tipOn: '超频模式已开启（本会话）。点击关闭',
        tipInheritedOn: '本会话继承上级会话的超频模式，当前开启。点击可在本会话单独关闭',
        tipInheritedOff: '本会话继承上级会话的超频模式，当前关闭。点击可在本会话单独开启，注入内容按设置页里的配置',
        tipNoSession: '请先进入一个会话',
        loading: '正在读取超频模式状态…',
        error: '读取超频模式状态失败，点击重试',

        'settings.nav': '超频模式',
        'settings.modeTitle': '注入模式',
        'settings.modeCustom': '仅我的自定义',
        'settings.modeOverclock': '仅超频文本',
        'settings.modeBoth': '两者都注入',
        'settings.customLabel': '我的自定义提示词',
        'settings.customHint': '全局一份，保存在本机；点「保存」后才会用于之后装配的系统提示词。',
        'settings.emptyCustomDisabled': '先写内容，或选其它模式',
        'settings.save': '保存',
        'settings.saving': '保存中…',
        'settings.saved': '已保存',
        'settings.saveFailed': '保存失败：{message}',
        'settings.loadFailed': '读取注入配置失败：{message}',
        'settings.reset': '恢复默认',
        'settings.copyToCustom': '复制到自定义框',
        'settings.copied': '已复制',
        'settings.factoryTitle': '出厂超频文本（只读）',
        'settings.previewTitle': '预览',
        'settings.previewSession': '会话 {id}（{source}）',
        'settings.previewNoSession': '还没有任何跑过模型的会话',
        'settings.previewPlugin': '本插件注入',
        'settings.previewDsh': 'DSH 自身系统提示词',
        'settings.previewRefresh': '刷新预览',
        'settings.previewLoading': '正在装配预览…',
        'settings.previewUnavailable': '预览不可用：{reason}',
        'settings.previewTruncated': '共 {total} 字符，已截断',
        'settings.previewChars': '{total} 字符',
        'settings.previewSections': '段落：{names}',
        'settings.presetLabel': 'Agent 预设',
        'settings.presetHint': '选哪个预设，就显示那个预设会注入的系统提示词。列表每次打开本页都重新读取。',
        'settings.presetBuiltin': '（内置）',
        'settings.presetBroken': '（不可用）',
        'settings.presetCurrent': '· 当前会话',
        'settings.presetLoading': '正在装配该预设的提示词…',
        'settings.presetUnavailable': '这个预设暂时看不了：{reason}',
        'settings.presetAssumedModel': '当前没有可用的会话模型，装配时用了一个占位模型，{{model}} 这类变量可能与你实际会话不同。',
        'settings.presetNone': '没有可选的预设',
        'settings.reason.no-preset-service': '本机没有 Agent 预设服务',
        'settings.reason.list-failed': '读取预设列表失败（有预设还在加载或已损坏）',
        'settings.reason.unknown-preset': '这个预设已经不存在（可能刚被删除）',
        'settings.reason.no-scope': '这个预设装不起来，拿不到它的作用域',
        'settings.reason.needs-model': '需要一个可用的会话模型才能装配',
        'settings.reason.assemble-failed': '装配失败',
        'settings.reason.no-session': '还没有任何跑过模型的会话',
        'settings.reason.other': '未知原因（{reason}）',
        'settings.copyAll': '复制全部',
        'settings.switchOffHint': '本会话开关：关 → 实际不注入',
        'settings.degradedHint': '自定义为空且模式是「仅我的自定义」，宿主已退化为注入出厂超频文本',
      },
      en: {
        label: 'Overclock',
        tipOff: 'Overclock is off for this session. Click to append the configured injection text to this session system prompt',
        tipOn: 'Overclock is on for this session. Click to turn it off',
        tipInheritedOn: 'Inherited from a parent session; currently on. Click to turn it off for this session only',
        tipInheritedOff: 'Inherited from a parent session; currently off. Click to turn it on for this session only, using the text configured in settings',
        tipNoSession: 'Open a session first',
        loading: 'Reading overclock state…',
        error: 'Could not read overclock state; click to retry',

        'settings.nav': 'Overclock',
        'settings.modeTitle': 'Injection mode',
        'settings.modeCustom': 'My custom text only',
        'settings.modeOverclock': 'Built-in overclock text only',
        'settings.modeBoth': 'Inject both',
        'settings.customLabel': 'My custom prompt text',
        'settings.customHint': 'One copy for all sessions, stored locally. It applies to later assemblies only after you click Save.',
        'settings.emptyCustomDisabled': 'Write something first, or pick another mode',
        'settings.save': 'Save',
        'settings.saving': 'Saving…',
        'settings.saved': 'Saved',
        'settings.saveFailed': 'Save failed: {message}',
        'settings.loadFailed': 'Could not read the injection config: {message}',
        'settings.reset': 'Reset to default',
        'settings.copyToCustom': 'Copy into custom box',
        'settings.copied': 'Copied',
        'settings.factoryTitle': 'Built-in overclock text (read only)',
        'settings.previewTitle': 'Preview',
        'settings.previewSession': 'Session {id} ({source})',
        'settings.previewNoSession': 'No session has run a model yet',
        'settings.previewPlugin': 'Injected by this plugin',
        'settings.previewDsh': 'DSH system prompt',
        'settings.previewRefresh': 'Refresh preview',
        'settings.previewLoading': 'Assembling preview…',
        'settings.previewUnavailable': 'Preview unavailable: {reason}',
        'settings.previewTruncated': '{total} characters total, truncated',
        'settings.previewChars': '{total} characters',
        'settings.previewSections': 'Sections: {names}',
        'settings.presetLabel': 'Agent preset',
        'settings.presetHint': 'Pick a preset to see the system prompt that preset injects. The list is re-read every time this page opens.',
        'settings.presetBuiltin': ' (built-in)',
        'settings.presetBroken': ' (unavailable)',
        'settings.presetCurrent': ' · current session',
        'settings.presetLoading': 'Assembling this preset\'s prompt…',
        'settings.presetUnavailable': 'This preset cannot be shown right now: {reason}',
        'settings.presetAssumedModel': 'No session model was available, so a placeholder model was used for assembly; variables such as {{model}} may differ from your real session.',
        'settings.presetNone': 'No preset available',
        'settings.reason.no-preset-service': 'this machine has no Agent preset service',
        'settings.reason.list-failed': 'could not read the preset list (some preset is still loading or is broken)',
        'settings.reason.unknown-preset': 'this preset no longer exists (it may have just been deleted)',
        'settings.reason.no-scope': 'this preset cannot be mounted, so its scope is unavailable',
        'settings.reason.needs-model': 'assembly needs a usable session model',
        'settings.reason.assemble-failed': 'assembly failed',
        'settings.reason.no-session': 'no session has run a model yet',
        'settings.reason.other': 'unknown reason ({reason})',
        'settings.copyAll': 'Copy all',
        'settings.switchOffHint': 'This session switch: off → nothing is actually injected',
        'settings.degradedHint': 'Custom text is empty while the mode is custom-only, so the host degraded to the built-in overclock text',
      },
    }

    /**
     * 严格 codec 占位。浏览器不执行参数 schema，宿主会逐字段校验；
     * 这个对象只用来通过 Client 侧的 strict-input 检查（非 strict 的 codec 会被拒绝挂载）。
     */
    const codec = (name, parse) => ({
      mode: 'strict',
      typeSymbol: PACKAGE + '#' + name,
      create: () => ({ parse: parse ?? ((value) => value) }),
    })

    const sessionIdCodec = codec('SessionId', (value) => {
      if (typeof value !== 'string' || value.length === 0) throw new Error('expected a non-empty session id')
      return value
    })
    const booleanCodec = codec('Enabled', (value) => {
      if (typeof value !== 'boolean') throw new Error('expected a boolean')
      return value
    })
    const resultCodec = codec('State')
    /** `setInjection` 的入参：宿主侧自己做形状校验，浏览器侧只透传对象。 */
    const injectionCodec = codec('Injection', (value) => {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('expected an injection object')
      return value
    })
    /** `getPresetPreview` 的入参：预设 id 必须是非空字符串。 */
    const presetIdCodec = codec('PresetId', (value) => {
      if (typeof value !== 'string' || value.length === 0) throw new Error('expected a non-empty preset id')
      return value
    })
    /** 注入配置与预览的返回形状（宿主逐字段定），浏览器只当不透明值。 */
    const injectionResultCodec = codec('InjectionState')
    const previewResultCodec = codec('PromptPreview')
    const catalogResultCodec = codec('PresetCatalog')
    const presetPreviewCodec = codec('PresetPreview')

    const CONTRIBUTION = {
      package: PACKAGE,
      descriptors: [
        {
          id: PACKAGE + '#overclock/getState',
          service: 'overclock',
          namespace: 'overclock',
          method: 'getState',
          invocation: { kind: 'direct' },
          parameters: [{ name: 'sessionId', wire: 'sessionId', source: 'json', codec: sessionIdCodec }],
          result: resultCodec,
        },
        {
          id: PACKAGE + '#overclock/setEnabled',
          service: 'overclock',
          namespace: 'overclock',
          method: 'setEnabled',
          invocation: { kind: 'direct' },
          parameters: [
            { name: 'sessionId', wire: 'sessionId', source: 'json', codec: sessionIdCodec },
            { name: 'enabled', wire: 'enabled', source: 'json', codec: booleanCodec },
          ],
          result: resultCodec,
        },
        {
          id: PACKAGE + '#overclock/toggle',
          service: 'overclock',
          namespace: 'overclock',
          method: 'toggle',
          invocation: { kind: 'direct' },
          parameters: [{ name: 'sessionId', wire: 'sessionId', source: 'json', codec: sessionIdCodec }],
          result: resultCodec,
        },
        // ── v1.3：注入配置（全局一份）与提示词预览 ───────────────────────
        // 这三条与上面三条同样必须逐条 strict 且 name===wire：任一条不对，
        // ctx.remote.$mount 会整体 reject，设置页与聊天页开关会一起消失。
        {
          id: PACKAGE + '#overclock/getInjection',
          service: 'overclock',
          namespace: 'overclock',
          method: 'getInjection',
          invocation: { kind: 'direct' },
          parameters: [],
          result: injectionResultCodec,
        },
        {
          id: PACKAGE + '#overclock/setInjection',
          service: 'overclock',
          namespace: 'overclock',
          method: 'setInjection',
          invocation: { kind: 'direct' },
          parameters: [{ name: 'injection', wire: 'injection', source: 'json', codec: injectionCodec }],
          result: injectionResultCodec,
        },
        {
          id: PACKAGE + '#overclock/getPromptPreview',
          service: 'overclock',
          namespace: 'overclock',
          method: 'getPromptPreview',
          invocation: { kind: 'direct' },
          parameters: [],
          result: previewResultCodec,
        },
        // ── v1.4：按 Agent 预设看系统提示词 ─────────────────────────────
        // 同样必须逐条 strict 且 name===wire：任一条不对，$mount 整体 reject。
        {
          id: PACKAGE + '#overclock/getPresetCatalog',
          service: 'overclock',
          namespace: 'overclock',
          method: 'getPresetCatalog',
          invocation: { kind: 'direct' },
          parameters: [],
          result: catalogResultCodec,
        },
        {
          id: PACKAGE + '#overclock/getPresetPreview',
          service: 'overclock',
          namespace: 'overclock',
          method: 'getPresetPreview',
          invocation: { kind: 'direct' },
          parameters: [{ name: 'presetId', wire: 'presetId', source: 'json', codec: presetIdCodec }],
          result: presetPreviewCodec,
        },
      ],
    }

    /**
     * 样式：昼夜切换开关。
     *
     * ⚠️ 状态类规则一律用 `#dsh-overclock-toggle[data-state=...]` 起头。
     * PRTS / dsh-claude-style 这类主题会把 composer 里的按钮用 !important 重刷背景与颜色，
     * 普通类选择器赢不了；id 作用域既够强，又只影响本按钮。
     * 场景元素（天空/星星/圆盘）都是内层 span，主题不会去点它们的名，所以不加 !important，
     * 免得把它们的 transition 一起打死。
     */
    const CSS = `
/* ── 按钮外壳 ───────────────────────────────────────────────────────── */
.dsh-oc{display:inline-flex;box-sizing:border-box;align-items:center;gap:6px;height:28px;
padding:0 8px;border:0;border-radius:var(--dsw-radius-sm,8px);flex:none;cursor:pointer;
background:transparent;color:var(--dsw-alias-label-secondary,#6b7280);font-family:inherit;
font-size:13px;font-weight:500;line-height:20px;white-space:nowrap;
transition:color .12s,background-color .12s,box-shadow .12s}
.dsh-oc:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));
color:var(--dsw-alias-label-primary,inherit)}
.dsh-oc:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-alias-brand-primary,#2563eb)}
.dsh-oc:disabled{cursor:default;opacity:.55}
.dsh-oc-text{pointer-events:none}

/* ── 轨道：一扇小小的天窗 ───────────────────────────────────────────── */
.dsh-oc-track{position:relative;display:inline-block;flex:none;box-sizing:border-box;
width:${TRACK_W}px;height:${TRACK_H}px;border-radius:999px;overflow:hidden;
/* 行程时长与缓动。
   实测背景（真实 DSH 里点击后的逐帧采样，不是无头浏览器）：
   · 动画时间轴与位移都正常：25 帧后每帧稳定 -0.20px
   · 但点击瞬间会掉两帧（97ms + 48ms 空档），那时动画时间轴已经跨过 100ms+，
     屏幕却只更新了 2 帧 —— 恢复后位移"追上来"，人眼读作"卡一下再猛冲"。
   · 掉帧成因不是 JS（PerformanceObserver 的长任务列表是空的），
     而是点击时页面正在流式输出 + 18 条过渡同时启动，合成器忙不过来。
   1.1s 是权衡后的值：再短就看不清楚，再长掉帧占的比例更大反而更明显。
   缓动取"长中间段"：可见位移覆盖时长 67%，匀速感强，少数几帧丢失也不易察觉。 */
--dsh-oc-move:1.1s;
--dsh-oc-ease:cubic-bezier(.4,.15,.35,1);
/* 位移走合成器：will-change:transform 提前把圆盘提升为独立合成层，
   掉帧时只是这一层晚一帧更新，不会把整条过渡的时间轴拖歪。 */
box-shadow:inset 0 1px 3px rgba(0,0,0,.5),inset 0 -1px 1px rgba(255,255,255,.07);
transition:box-shadow .5s ease}

/* 夜空底色 + 晴空覆盖层。两层叠着做透明度交叉淡入：
   浏览器无法在两个 linear-gradient 之间插值，单层 background 只会"啪"地跳。 */
.dsh-oc-sky{position:absolute;inset:0;border-radius:inherit;
background:linear-gradient(180deg,#0a0f1e 0%,#141d38 58%,#1e2a4c 100%)}
.dsh-oc-sky::after{content:'';position:absolute;inset:0;border-radius:inherit;
background:linear-gradient(180deg,#2f8fd8 0%,#63b8ee 55%,#a6dbf8 100%);
opacity:0;transition:opacity 1s ease}
#dsh-overclock-toggle[data-state="on"] .dsh-oc-sky::after{opacity:1}

/* 星星：只在夜里出现，开态时向上飞散并缩小 */
.dsh-oc-stars{position:absolute;inset:0;border-radius:inherit;opacity:1;
transition:opacity .8s ease,transform var(--dsh-oc-move) var(--dsh-oc-ease)}
.dsh-oc-star{position:absolute;width:2px;height:2px;border-radius:50%;background:#fff;
box-shadow:0 0 2.5px rgba(255,255,255,.9);
animation:dsh-oc-twinkle 2.6s ease-in-out infinite}
.dsh-oc-star:nth-child(1){left:20px;top:5px;animation-duration:2.2s}
.dsh-oc-star:nth-child(2){left:28px;top:12px;animation-duration:3.1s;animation-delay:.4s}
.dsh-oc-star:nth-child(3){left:33px;top:6px;animation-duration:2.6s;animation-delay:.9s}
.dsh-oc-star:nth-child(4){left:24px;top:16px;animation-duration:3.4s;animation-delay:.2s}
.dsh-oc-star:nth-child(5){left:36px;top:15px;animation-duration:2.9s;animation-delay:1.2s}
#dsh-overclock-toggle[data-state="on"] .dsh-oc-stars{opacity:0;
transform:translateY(-6px) scale(.4)}
@keyframes dsh-oc-twinkle{0%,100%{opacity:.28;transform:scale(.7)}50%{opacity:1;transform:scale(1.15)}}

/* ── 白云：只属于白昼 ───────────────────────────────────────────────────
   1. 位置全部落在轨道左半边。轨道只有 42px 宽，两个状态各占一半：
      月亮在左（x 3~20）时右半边才是天，太阳在右（x 22~39）时左半边才是天。
      所以"太阳左边的云"= 左半边的云，也只有这里放得下 —— 放到右半边会被太阳整块盖住。
   2. 云在夜里必须整体 opacity:0，不能指望月亮去挡：月亮只盖到 y 3~20，
      云的凸起会从月亮上边缘和右边冒出来，夜里飘着几朵白云就假了。
   3. 形状 = 一条扁圆底 + 两个圆凸起（::before/::after 用 background:inherit 继承底色）。
      百分比尺寸让三朵不同大小的云共用同一套比例。 */
.dsh-oc-clouds{position:absolute;inset:0;border-radius:inherit}
.dsh-oc-cloud{position:absolute;border-radius:3px;background:#fff;opacity:0;
transition:opacity .9s ease;
animation:dsh-oc-drift 14s ease-in-out infinite}
.dsh-oc-cloud::before,.dsh-oc-cloud::after{content:'';position:absolute;border-radius:50%;
background:inherit}
.dsh-oc-cloud::before{left:12%;bottom:48%;width:60%;height:145%}
.dsh-oc-cloud::after{left:52%;bottom:48%;width:38%;height:115%}
/* 三朵云各自错开，互不相邻：C1 左上、C2 右中、C3 左下。
   坐标不是拍脑袋定的：轨道是 42x23 的胶囊，左侧是个半径 11.5 的圆角，
   把云的整个剪影（圆角底座 ∪ 两个椭圆凸起）按 0.05px 网格扫一遍，
   离边界的最小余量是 1.75px（test/client.test.mjs 会重算这条）。
   最早那版 C1 放在 left:3,top:5，凸起顶端离边界只有 0.24px，
   渲染出来被 overflow:hidden 切掉一块，放大 16 倍才看得出来。 */
.dsh-oc-cloud:nth-child(1){left:4px;top:6.5px;width:9px;height:4px;animation-duration:14s}
.dsh-oc-cloud:nth-child(2){left:14px;top:9.5px;width:7px;height:3px;animation-duration:18s;animation-delay:-4s}
.dsh-oc-cloud:nth-child(3){left:4px;top:15px;width:9px;height:3px;animation-duration:11s;animation-delay:-7s}
#dsh-overclock-toggle[data-state="on"] .dsh-oc-cloud{opacity:.94}
/* 由远及近：三朵错开淡入，云是"飘进来"的，不是一起"啪"地出现。
   transition-delay 写在开态规则里 → 只在淡入方向错开，淡出时一起走。
   延后到 .2s 起：天空交叉淡入还没把底色提亮时，半透明的白云压在深蓝上会是一团灰，
   等天亮了再让云浮出来才干净。 */
#dsh-overclock-toggle[data-state="on"] .dsh-oc-cloud:nth-child(1){transition-delay:.2s}
#dsh-overclock-toggle[data-state="on"] .dsh-oc-cloud:nth-child(2){transition-delay:.32s}
#dsh-overclock-toggle[data-state="on"] .dsh-oc-cloud:nth-child(3){transition-delay:.44s}
/* 极小的横向飘移（3px）。不能再大：云再往右就滑到太阳底下去了。 */
@keyframes dsh-oc-drift{0%,100%{transform:translateX(0)}50%{transform:translateX(3px)}}

/* 阳光外晕：与圆盘写同一对端点值（0 / TRAVEL），二者不可能错位 */
.dsh-oc-glow{position:absolute;left:${INSET}px;top:50%;width:${KNOB}px;height:${KNOB}px;
margin-top:${-KNOB / 2}px;border-radius:50%;
background:radial-gradient(circle,rgba(255,228,145,.95) 0%,rgba(255,196,64,.5) 42%,rgba(255,180,40,0) 72%);
opacity:0;transform:translateX(0);will-change:transform,opacity;
transition:opacity .85s ease,transform var(--dsh-oc-move) var(--dsh-oc-ease)}
#dsh-overclock-toggle[data-state="on"] .dsh-oc-glow{opacity:1;transform:translateX(${TRAVEL}px)}

/* 圆盘：关态月盘（银灰），开态暖阳（琥珀）。3D 质感靠"外投影 + 内侧暗边 + 内侧亮边"三层叠出来。 */
.dsh-oc-knob{position:absolute;left:${INSET}px;top:${INSET}px;width:${KNOB}px;height:${KNOB}px;
border-radius:50%;overflow:hidden;z-index:2;
background:linear-gradient(150deg,#f4f7fb 0%,#ccd3e0 52%,#a2acbf 100%);
box-shadow:0 1px 3px rgba(0,0,0,.5),inset -2px -3px 5px rgba(60,70,95,.35),
inset 2px 2px 4px rgba(255,255,255,.75);
transform:translateX(0);will-change:transform;
transition:transform var(--dsh-oc-move) var(--dsh-oc-ease),background .9s ease,box-shadow .9s ease}
#dsh-overclock-toggle[data-state="on"] .dsh-oc-knob{
transform:translateX(${TRAVEL}px);
background:linear-gradient(150deg,#fff4c9 0%,#ffcc33 52%,#f29400 100%);
box-shadow:0 0 9px 1px rgba(255,190,60,.65),0 1px 3px rgba(0,0,0,.35),
inset -2px -3px 5px rgba(170,100,0,.35),inset 2px 2px 5px rgba(255,252,225,.9)}

/* 太阳内高光缓慢自转：让"开着"这件事有生命感，而不用定时器 */
.dsh-oc-knob::after{content:'';position:absolute;inset:-2px;border-radius:50%;
background:conic-gradient(from 0deg,rgba(255,255,255,0) 0deg,rgba(255,255,255,.75) 32deg,
rgba(255,255,255,0) 78deg,rgba(255,255,255,0) 360deg);
opacity:0;transition:opacity .6s ease}
#dsh-overclock-toggle[data-state="on"] .dsh-oc-knob::after{opacity:1;
animation:dsh-oc-sheen 3.4s linear infinite}
@keyframes dsh-oc-sheen{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}

/* 环形山：关态可见，开态淡出。用 .7s 让它们在前半程化掉，而不是"啪"地消失。 */
.dsh-oc-crater{position:absolute;border-radius:50%;background:rgba(118,130,152,.6);
box-shadow:inset 0 1px 1px rgba(40,50,70,.45);opacity:1;transition:opacity .7s ease}
.dsh-oc-crater:nth-child(1){width:5px;height:5px;left:3px;top:8px}
.dsh-oc-crater:nth-child(2){width:3px;height:3px;left:9.5px;top:3.5px}
.dsh-oc-crater:nth-child(3){width:2.5px;height:2.5px;left:10px;top:10px}
#dsh-overclock-toggle[data-state="on"] .dsh-oc-crater{opacity:0}

/* ── 状态 ──────────────────────────────────────────────────────────── */
/* 开态：整颗药丸也染上暖色，工具栏里一眼可辨；--dsh-oc-accent 允许主题覆盖 */
#dsh-overclock-toggle[data-state="on"]{color:var(--dsh-oc-accent,#f5a524) !important;
background:color-mix(in srgb,var(--dsh-oc-accent,#f5a524) 14%,transparent) !important;
box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsh-oc-accent,#f5a524) 45%,transparent) !important}
/* 开态让圆盘滑到右端。端点值写在 .dsh-oc-knob / .dsh-oc-glow / .dsh-oc-pulse
   各自的规则里（都是 translateX(0) → translateX(TRAVEL)），不再经由一个自定义属性中转：
   未注册的自定义属性浏览器不做逐帧插值，中转一次等于把位移变成"瞬移 + 补帧"。 */
/* 继承态：轨道描虚线，表明"这个值不是你亲自设的" */
.dsh-oc[data-inherited="1"] .dsh-oc-track{outline:1px dashed currentColor;outline-offset:1px}
/* 错误态：红色描边，点击即重试 */
#dsh-overclock-toggle[data-state="error"]{color:var(--dsw-alias-state-error-primary,#e5484d) !important}
#dsh-overclock-toggle[data-state="error"] .dsh-oc-track{
box-shadow:inset 0 0 0 1px currentColor !important}
/* 忙碌态：请求在飞时给圆盘套一圈向外扩散的"回声"。
   ⚠️ 这里**绝对不能**去动画圆盘本身的 transform —— 踩过，代价是"整个过渡消失"：
   真实点击时 React 会在同一次提交里同时置 data-busy 和 data-state，于是
   animation 和 transition 同时命中 .dsh-oc-knob 的 transform。
   CSS 级联里**动画压过过渡**（animation 属于 Cascade Origin 里更高的一档），
   动画的第一帧立刻把 translateX 写成终点值，过渡根本没有机会开始 ——
   表现就是"点一下太阳瞬移到右边，一点过渡都没有"。
   所以：会动的层单独一个元素（.dsh-oc-pulse 负责跟着圆盘走，它只做 transition），
   扩散动画放在它的 ::after 上（只做 transform/opacity，没人跟它抢）。
   （注意 CSS 模板字符串里不能出现反引号，注释也一样 —— 会提前把模板关掉。） */
.dsh-oc-pulse{position:absolute;left:${INSET}px;top:${INSET}px;width:${KNOB}px;height:${KNOB}px;
border-radius:50%;z-index:1;pointer-events:none;opacity:0;
transform:translateX(0);will-change:transform;
transition:transform var(--dsh-oc-move) var(--dsh-oc-ease),opacity .3s ease}
.dsh-oc-pulse::after{content:'';position:absolute;inset:0;border-radius:50%;
box-shadow:0 0 0 1.5px currentColor;opacity:0}
#dsh-overclock-toggle[data-state="on"] .dsh-oc-pulse{transform:translateX(${TRAVEL}px)}
#dsh-overclock-toggle[data-busy="1"] .dsh-oc-pulse{opacity:1}
#dsh-overclock-toggle[data-busy="1"] .dsh-oc-pulse::after{
animation:dsh-oc-pulse 1.1s ease-out infinite}
@keyframes dsh-oc-pulse{0%{transform:scale(1);opacity:.85}100%{transform:scale(2);opacity:0}}

/* 尊重"减少动态效果"：全部停掉，状态依然靠位置与配色可读 */
@media (prefers-reduced-motion:reduce){
.dsh-oc-track,.dsh-oc-sky::after,.dsh-oc-stars,.dsh-oc-star,.dsh-oc-clouds,.dsh-oc-cloud,
.dsh-oc-glow,.dsh-oc-pulse,.dsh-oc-pulse::after,.dsh-oc-knob,.dsh-oc-knob::after,.dsh-oc-crater{
transition:none !important;animation:none !important}}
`

    /** 只插一次样式表；class 名带插件前缀，不会碰官方样式。 */
    function installStyles() {
      if (typeof document === 'undefined') return
      const tagId = PACKAGE + '/overclock.css'
      if (document.querySelector('style[data-plugin-css=' + JSON.stringify(tagId) + ']') !== null) return
      const tag = document.createElement('style')
      tag.dataset.plugin = PACKAGE
      tag.dataset.pluginCss = tagId
      tag.textContent = CSS
      document.head.appendChild(tag)
    }

    /**
     * 设置页样式。与开关样式分两张表：
     *   · 开关在 composer 里，必须 id 作用域 + !important 才活得下来（见上面的说明）；
     *   · 设置页在 body 的模态层，是另一棵子树，生态（dsh-nature）纯类名未见过主题冲突。
     * 所以这里一律类名前缀 `.dsh-oc-set-*`，**不加 !important、不升 id 选择器**。
     *
     * 颜色只走真实存在的 token（官方 getComputedStyle 扫出来的 --dsw-alias-* 清单）。
     * 裸写 --border / --surface 这类本应用不存在的变量名会落到 fallback 字面色，
     * 暗色主题下依然是亮色 —— 这条是官方 ModelsSection.module.css:1-4 的原话。
     */
    const SET_CSS = `
.dsh-oc-set{box-sizing:border-box;max-width:760px;padding:20px 0 40px;
color:var(--dsw-alias-label-primary,inherit);font-family:var(--dsw-font-family,inherit);
font-size:13px;line-height:1.6}
.dsh-oc-set-title{margin:0 0 4px;font-size:15px;font-weight:600}
.dsh-oc-set-card{box-sizing:border-box;margin:0 0 16px;padding:14px 16px;
background:var(--dsw-alias-settings-card-fill,transparent);
border:.5px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l2,currentColor));
border-radius:var(--dsw-radius-xl,20px)}
.dsh-oc-set-h4{margin:0 0 10px;font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,inherit)}
.dsh-oc-set-modes{display:flex;flex-wrap:wrap;gap:14px;margin:0 0 12px}
.dsh-oc-set-mode{display:inline-flex;align-items:center;gap:6px;cursor:pointer;
color:var(--dsw-alias-label-primary,inherit)}
.dsh-oc-set-mode input{accent-color:var(--dsw-alias-brand-primary,#2563eb);cursor:inherit}
.dsh-oc-set-mode[data-disabled="1"]{cursor:default;
color:var(--dsw-alias-label-dimmed,var(--dsw-alias-label-tertiary,#8a8f98))}
.dsh-oc-set-mode[data-disabled="1"] input{cursor:default}
.dsh-oc-set-label{display:block;margin:0 0 6px;font-weight:500}
.dsh-oc-set-text{box-sizing:border-box;display:block;width:100%;min-height:160px;padding:10px 12px;
border-radius:var(--dsw-radius-sm,8px);
border:.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,.36));
background:var(--dsw-alias-bg-layer-1,transparent);
color:var(--dsw-alias-label-primary,inherit);font-family:var(--dsw-font-family,inherit);
font-size:13px;line-height:1.6;resize:vertical}
.dsh-oc-set-text:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2563eb);outline-offset:1px}
.dsh-oc-set-text:disabled{opacity:.6}
.dsh-oc-set-hint{margin:6px 0 0;font-size:12px;line-height:18px;
color:var(--dsw-alias-label-tertiary,#8a8f98)}
.dsh-oc-set-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:12px 0 0}
.dsh-oc-set-btn{box-sizing:border-box;height:28px;padding:0 12px;cursor:pointer;
border-radius:var(--dsw-radius-sm,8px);
border:.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.36));
background:transparent;color:var(--dsw-alias-label-primary,inherit);
font-family:var(--dsw-font-family,inherit);font-size:13px;line-height:1}
.dsh-oc-set-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12))}
.dsh-oc-set-btn:disabled{opacity:.5;cursor:default}
.dsh-oc-set-btn[data-primary="1"]{background:var(--dsw-alias-brand-primary,#2563eb);
border-color:transparent;color:var(--dsw-alias-label-primary-foreground,#fff)}
/* 栏内的小按钮：不要抢主按钮的视觉重量，靠上边距与两栏标题拉开层级。 */
.dsh-oc-set-btn-quiet{height:24px;margin:8px 0 0;padding:0 8px;font-size:12px;
border-color:transparent;color:var(--dsw-alias-label-secondary,#6b7280)}
.dsh-oc-set-btn-quiet:hover:not(:disabled){color:var(--dsw-alias-label-primary,inherit)}
.dsh-oc-set-status{margin:8px 0 0;font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280)}
.dsh-oc-set-status[data-tone="error"]{color:var(--dsw-alias-state-error-primary,#e5484d)}
.dsh-oc-set-pre{box-sizing:border-box;margin:0;padding:10px 12px;max-height:280px;overflow:auto;
border-radius:var(--dsw-radius-sm,8px);
border:.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.24));
background:var(--dsw-alias-bg-layer-1,transparent);
color:var(--dsw-alias-label-secondary,#6b7280);
font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;line-height:1.55;
white-space:pre-wrap;word-break:break-word}
/* 预览块：单列纵向堆叠，每块自己带标题与滚动区。
   为什么不是左右两栏：设置面板固定 800px 宽，扣掉 188px 导航与两侧内边距后，
   内容列只有约 540px；再对半分给两栏，每栏只剩约 265px，中文两三个词就断行、
   英文长句被切成一条条碎片，读起来比堆叠差很多。堆叠后每一块都是完整行宽。 */
.dsh-oc-set-block{margin:0 0 14px}
.dsh-oc-set-block:last-child{margin-bottom:0}
/* 会话标识行（「会话 xxxx（live）」+ 刷新按钮）与紧跟其后的预览块之间必须留出间距。
   实测过没有它会怎样：块的上边距是 0，行的下边距也是 0，于是「本插件注入」这个标题
   直接被压在会话行下面（量到的间距 = 0.0px）。只在"行后面紧跟一块"时生效，
   其它卡片里的行是最后一个子节点，不受影响。 */
.dsh-oc-set-row + .dsh-oc-set-block{margin-top:12px}
.dsh-oc-set-block-head{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 8px;margin:0 0 6px}
.dsh-oc-set-block-title{margin:0;font-size:12px;font-weight:600;
color:var(--dsw-alias-label-secondary,#6b7280)}
/* 字数元信息推到行尾：标题贴左、字数贴右，两块标题行因此左边缘对齐、右边缘也对齐。
   窄窗（<768px）会换行，此时 margin-left:auto 不再起作用，靠 gap 分隔，仍然可读。 */
.dsh-oc-set-block-meta{margin:0 0 0 auto;font-size:11px;color:var(--dsw-alias-label-tertiary,#8a8f98)}
/* 一块标题行里有两个元信息时（预设名 + 字数），只有第一个吃 auto，
   第二个紧贴它 8px —— 否则两个都 auto，预设名会被推到行中间，看起来像错位。 */
.dsh-oc-set-block-meta + .dsh-oc-set-block-meta{margin-left:8px}
/* Agent 预设选择器。
   用原生 <select>，不自造下拉：原生控件在各平台/各主题下由 UA 绘制，字号与配色跟着
   token 走，不会出现"自绘下拉的浮层和官方模态层不是一个视觉体系"那种脱节感。
   宽度占满一行（它决定下面显示什么，视觉权重高于两块只读预览），但与卡片内的
   其它控件共用左右边缘 —— 不加额外左右 margin，否则会比标题行和 <pre> 缩进一截。 */
.dsh-oc-set-preset{box-sizing:border-box;display:block;width:100%;height:30px;padding:0 8px;
 border-radius:var(--dsw-radius-sm,8px);
 border:.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.36));
 background:var(--dsw-alias-bg-layer-1,transparent);
 color:var(--dsw-alias-label-primary,inherit);
 font-family:var(--dsw-font-family,inherit);font-size:13px;line-height:1.4;cursor:pointer}
.dsh-oc-set-preset:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2563eb);outline-offset:1px}
.dsh-oc-set-preset:disabled{opacity:.6;cursor:default}
/* 选项列表由系统绘制，只能给颜色；暗色主题下靠 inherit 吃到模态层的当前色。 */
.dsh-oc-set-preset option{background:var(--dsw-alias-bg-layer-1,transparent);
 color:var(--dsw-alias-label-primary,inherit)}
.dsh-oc-set-note{margin:6px 0 0;font-size:12px;color:var(--dsw-alias-label-tertiary,#8a8f98)}
@media (max-width:767px){
.dsh-oc-set{max-width:none}
.dsh-oc-set-pre{max-height:220px;overflow:auto;white-space:pre-wrap}
/* 窄窗下原生 <select> 本来就吃满父宽，这里只是把最小高度抬高到可点按的 34px。 */
.dsh-oc-set-preset{width:100%;min-height:34px}
}
`

    /** 设置页样式表：独立 tagId，与开关样式各自幂等。 */
    function installSetStyles() {
      if (typeof document === 'undefined') return
      const tagId = PACKAGE + '/overclock-settings.css'
      if (document.querySelector('style[data-plugin-css=' + JSON.stringify(tagId) + ']') !== null) return
      const tag = document.createElement('style')
      tag.dataset.plugin = PACKAGE
      tag.dataset.pluginCss = tagId
      tag.textContent = SET_CSS
      document.head.appendChild(tag)
    }

    /** 夜里那几颗星。位置交给 CSS 的 nth-child，标记里不塞内联几何。 */
    function stars() {
      const out = []
      for (let i = 0; i < STAR_COUNT; i += 1) out.push(h('span', { key: 'star' + i, className: 'dsh-oc-star' }))
      return out
    }

    /** 月盘上的环形山。 */
    function craters() {
      const out = []
      for (let i = 0; i < CRATER_COUNT; i += 1) out.push(h('span', { key: 'crater' + i, className: 'dsh-oc-crater' }))
      return out
    }

    /** 白昼的云。位置交给 CSS 的 nth-child，标记里不塞内联几何。 */
    function clouds() {
      const out = []
      for (let i = 0; i < CLOUD_COUNT; i += 1) out.push(h('span', { key: 'cloud' + i, className: 'dsh-oc-cloud' }))
      return out
    }

    /** 昼夜场景：天空 / 星星 / 云 / 阳光 / 忙碌回声 / 日月。顺序即 z 序，圆盘最后画。 */
    function scene() {
      return h(
        'span',
        { className: 'dsh-oc-track', 'aria-hidden': 'true' },
        h('span', { className: 'dsh-oc-sky' }),
        h('span', { className: 'dsh-oc-stars' }, stars()),
        h('span', { className: 'dsh-oc-clouds' }, clouds()),
        h('span', { className: 'dsh-oc-glow' }),
        h('span', { className: 'dsh-oc-pulse' }),
        h('span', { className: 'dsh-oc-knob' }, craters()),
      )
    }

    /** 让 composer 的光标留在编辑器里：不抢焦点。 */
    function keepFocus(event) {
      event.preventDefault()
    }

    /** Remote 结果统一是 { ok, value } | { ok, error } 判别联合。 */
    function unwrap(result) {
      if (result !== null && typeof result === 'object') {
        if (result.ok === true) return result.value
        if (result.ok === false) throw new Error(result.error && result.error.message ? result.error.message : 'remote call failed')
      }
      throw new Error('remote returned a non-Result shape')
    }

    /**
     * 把 Remote 调用推迟到"过渡已经跑起来之后"。
     *
     * 为什么必须推迟（实测数据，不是猜测）：
     *   在真实 DSH 里点击开关，逐帧采样圆盘位置是
     *     10ms:19.00 24ms:18.96 74ms:18.50 102ms:18.43 —— 前 100ms 只走了 0.57px
     *     102ms→236ms 之间一帧都没有（主线程被占）
     *     236ms:17.91 266ms:15.23 —— 30ms 内跳了 2.68px
     *   也就是"卡住 → 猛冲"，人眼读作瞬移。同一份 CSS 在无头浏览器里逐帧是平滑的，
     *   差别只在于：真实环境里 api().toggle() 是一次跨进程 Remote 调用，
     *   它要写状态文件并触发 system-prompt/change，整个宿主在那一刻都在忙，
     *   浏览器拿不到渲染机会。等主线程回来，过渡已经过半。
     *
     * 做法：先用两帧把"关→开"的样式变更提交并让浏览器画出来，再发请求。
     *   第一帧 rAF：让 React 的这次状态更新完成、样式生效；
     *   第二帧 rAF：此时过渡已经在跑，再把请求排进任务队列。
     * 代价是状态落盘晚约 32ms —— 对"按会话开关"这种低频操作没有影响。
     */
    function afterTransitionStarted(fn) {
      if (typeof requestAnimationFrame !== 'function') {
        fn()
        return
      }
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          fn()
        })
      })
    }

    /**
     * 开关本体。
     * 乐观翻转 + 宿主答案为准：点下去立刻动，失败回滚到点之前的状态。
     */
    function OverclockToggle(props) {
      const { t, api, sessionId } = props
      const id = typeof sessionId === 'string' ? sessionId : ''
      /** 'loading' | 'on' | 'off' | 'error' */
      const [phase, setPhase] = React.useState('loading')
      /** 'own' | 'inherited' | 'default' */
      const [source, setSource] = React.useState('default')
      const [busy, setBusy] = React.useState(false)
      /** 每次点击递增，用来丢掉过期的响应（快速切会话/连点时）。 */
      const seq = React.useRef(0)

      const apply = React.useCallback((state) => {
        setPhase(state.enabled ? 'on' : 'off')
        setSource(state.source === 'inherited' ? 'inherited' : 'default')
      }, [])

      const read = React.useCallback(() => {
        if (id === '') {
          setPhase('off')
          setSource('default')
          return undefined
        }
        const ticket = ++seq.current
        setPhase('loading')
        let pending
        try {
          pending = Promise.resolve(api().getState(id))
        } catch (error) {
          pending = Promise.reject(error)
        }
        let alive = true
        pending
          .then((remote) => {
            if (!alive || ticket !== seq.current) return
            apply(unwrap(remote))
          })
          .catch(() => {
            if (alive && ticket === seq.current) setPhase('error')
          })
        return () => {
          alive = false
        }
      }, [api, id, apply])

      React.useEffect(() => read(), [read])

      const click = () => {
        if (busy || id === '') return
        if (phase === 'error') {
          read()
          return
        }
        if (phase === 'loading') return
        const before = { phase, source }
        const ticket = ++seq.current
        setBusy(true)
        // 乐观翻转：超频是"多花 token"，先亮起来比先等一次往返更符合直觉。
        setPhase(phase === 'on' ? 'off' : 'on')
        let pending
        try {
          pending = Promise.resolve(api().toggle(id))
        } catch (error) {
          pending = Promise.reject(error)
        }
        pending
          .then((remote) => {
            if (ticket !== seq.current) return
            apply(unwrap(remote))
          })
          .catch(() => {
            if (ticket !== seq.current) return
            setPhase(before.phase)
            setSource(before.source)
          })
          .then(() => {
            if (ticket === seq.current) setBusy(false)
          })
      }

      const on = phase === 'on'
      const inherited = source === 'inherited'
      const title =
        id === ''
          ? t('tipNoSession')
          : phase === 'loading'
            ? t('loading')
            : phase === 'error'
              ? t('error')
              : inherited
                ? on
                  ? t('tipInheritedOn')
                  : t('tipInheritedOff')
                : on
                  ? t('tipOn')
                  : t('tipOff')

      return h(
        'button',
        {
          type: 'button',
          id: BUTTON_ID,
          className: 'dsh-oc',
          'data-state': phase === 'loading' ? 'off' : phase,
          'data-inherited': inherited ? '1' : '0',
          'data-busy': busy ? '1' : '0',
          role: 'switch',
          'aria-checked': on,
          'aria-label': t('label'),
          title,
          disabled: busy || phase === 'loading' || id === '',
          onMouseDown: keepFocus,
          onClick: click,
        },
        h('span', { className: 'dsh-oc-text' }, t('label')),
        scene(),
      )
    }

    // ── 设置页（settings.section）────────────────────────────────────────
    // 官方 ContextBody.tsx:15 的口径：超过 20000 字符就不再整段塞进 DOM，
    // 只显示前 20000 字符 + 一行"共 N 字符，已截断" + 一个"复制全部"。
    // 不做分片 setState / 展开状态机 —— 一段系统提示词不值得那套机器。
    const MAX_CHARS = 20000

    const MODES = [
      { value: 'custom-only', label: 'settings.modeCustom' },
      { value: 'overclock-only', label: 'settings.modeOverclock' },
      { value: 'both', label: 'settings.modeBoth' },
    ]

    /** `{message}` 是最简单的插值：官方 t 也吃第二参数做同样的替换。 */
    function fmt(text, vars) {
      if (vars === undefined || vars === null) return text
      let out = text
      for (const key of Object.keys(vars)) out = out.replace('{' + key + '}', String(vars[key]))
      return out
    }

    /** 文本截断：只返回展示所需的两个值，纯函数，方便直接断言。 */
    function truncate(text) {
      const total = text.length
      if (total <= MAX_CHARS) return { text, total, truncated: false }
      return { text: text.slice(0, MAX_CHARS), total, truncated: true }
    }

    /** 自定义为空时 `custom-only` 不可选：宿主会对这种组合退化成注入出厂文本。 */
    function isModeDisabled(value, custom) {
      return value === 'custom-only' && custom.trim().length === 0
    }

    /**
     * 能不能保存。
     *
     * 为什么不用 `isModeDisabled` 直接判：那个函数管的是"这个单选项能不能点"，
     * 而保存管的是"当前草稿写进去会不会变成降级组合"。两者在「恢复默认」这个动作上分叉：
     * 恢复默认 = 清空自定义，若同时也把 mode 设成 `custom-only`，
     * 单选逻辑会认为该模式不可选、保存也跟着永久禁用 —— 用户点了「恢复默认」就再也存不下去。
     * （实测过的 bug：`_tmp/v13-probe-reset.mjs` → after reset: save disabled = true）
     *
     * 所以：恢复默认落到的模式是 `overclock-only`（明确表示"只注出厂文本"），
     * 那个组合本身合法，保存可用；而用户手动落到 `custom-only` + 空文本时仍然拦住。
     *
     * @param mode 当前草稿模式。
     * @param custom 当前草稿自定义文本。
     * @param dirty 草稿是否与已保存值不同。
     * @returns 是否可保存。
     */
    function canSave(mode, custom, dirty) {
      if (!dirty) return false
      return !isModeDisabled(mode, custom)
    }

    /**
     * 页面渲染的纯函数部分：只把 state 摊成 vnode，不碰 hooks、不碰 DOM。
     * 交互（保存、刷新预览）在组件里，测试里用极简 React 替身直接调这个函数断言形状。
     */
    /**
     * 把 Remote 返回值收敛成渲染需要的几个值。
     *
     * 为什么要做形状收敛：`preview` 是跨进程来的，形状畸形时（缺 `plugin`、缺 `dsh`、
     * 甚至是个字符串）直接 `preview.plugin.text` 会抛 TypeError，而设置页没有错误边界
     * —— 一抛就是整页白屏，连"刷新预览"都点不到。宿主正常路径不会给这种值，
     * 但白屏的代价太高，这里按"缺什么就当没有"处理。
     *
     * @param preview `getPromptPreview` 的 value，可能是任何形状。
     * @returns 渲染需要的派生值。
     */
    function previewView(preview) {
      const empty = {
        available: false,
        pluginText: '',
        pluginShown: { text: '', total: 0, truncated: false },
        dshAvailable: false,
        dshText: '',
        dshShown: { text: '', total: 0, truncated: false },
        dshTotal: 0,
        dshTruncated: false,
        dshReason: '',
        sessionId: null,
        source: 'n/a',
        enabled: false,
      }
      if (preview === null || typeof preview !== 'object' || Array.isArray(preview)) return empty

      const pluginRaw = preview.plugin
      const pluginText = pluginRaw !== null && typeof pluginRaw === 'object' ? String(pluginRaw.text ?? '') : ''
      const pluginShown = truncate(pluginText)
      const pluginTruncated = pluginShown.truncated
        || (pluginRaw !== null && typeof pluginRaw === 'object' && pluginRaw.truncated === true)
      const pluginTotal = pluginRaw !== null && typeof pluginRaw === 'object' && Number.isFinite(pluginRaw.total)
        ? pluginRaw.total
        : pluginShown.total

      const dshRaw = preview.dsh
      const hasDsh = dshRaw !== null && typeof dshRaw === 'object'
      const dshAvailable = hasDsh && dshRaw.available === true
      const dshText = dshAvailable ? String(dshRaw.text ?? '') : ''
      const dshShown = truncate(dshText)
      // 宿主会把超长提示词截到传输上限再送（index.js 的 boundPrompt），
      // 所以"共 N 字符"要用宿主报告的 total，不能只数收到的长度，否则会少报。
      const dshTotal = dshAvailable && Number.isFinite(dshRaw.total) ? dshRaw.total : dshShown.total
      const dshTruncated = dshShown.truncated || (dshAvailable && dshRaw.truncated === true)

      return {
        available: true,
        pluginText,
        pluginShown,
        pluginTruncated,
        pluginTotal,
        dshAvailable,
        dshText,
        dshShown,
        dshTotal,
        dshTruncated,
        dshReason: hasDsh && typeof dshRaw.reason === 'string' ? dshRaw.reason : '',
        sessionId: typeof preview.sessionId === 'string' && preview.sessionId.length > 0 ? preview.sessionId : null,
        source: dshAvailable && typeof dshRaw.source === 'string' ? dshRaw.source : 'n/a',
        enabled: preview.enabled === true,
      }
    }

    /**
     * 把 `getPresetCatalog()` 的返回值收敛成渲染需要的形状。
     *
     * 与 `previewView` 同样的理由：catalog 也是跨进程来的，宿主刚改过（另一个队员同时在写），
     * 畸形值（null / 数组 / 缺 presets / preset 缺 id / preset 是字符串）直接访问字段就抛
     * TypeError，而设置页没有错误边界 —— 一抛整页白屏。这里按"缺什么就当没有"处理，
     * 坏掉的预设项直接丢掉（不画一个点不动的空选项）。
     *
     * @param catalog `getPresetCatalog` 的 value，可能是任何形状。
     * @returns `{available, reason, presets, defaultId, sessionPresetId}`。
     */
    function catalogView(catalog) {
      const empty = { available: false, reason: '', presets: [], defaultId: null, sessionPresetId: null }
      if (catalog === null || typeof catalog !== 'object' || Array.isArray(catalog)) return empty

      const presets = []
      const rows = Array.isArray(catalog.presets) ? catalog.presets : []
      for (const row of rows) {
        if (row === null || typeof row !== 'object' || Array.isArray(row)) continue
        // 没有 id 的选项点了也发不出去请求 → 直接不给它上屏。
        if (typeof row.id !== 'string' || row.id.length === 0) continue
        presets.push({
          id: row.id,
          name: typeof row.name === 'string' && row.name.length > 0 ? row.name : null,
          broken: typeof row.broken === 'string' && row.broken.length > 0 ? row.broken : null,
          builtin: row.builtin === true,
        })
      }

      const str = (value) => (typeof value === 'string' && value.length > 0 ? value : null)
      return {
        available: catalog.available !== false,
        reason: str(catalog.reason) ?? '',
        presets,
        defaultId: str(catalog.defaultId),
        sessionPresetId: str(catalog.sessionPresetId),
      }
    }

    /**
     * 初始选中项：当前会话在用的 → 默认预设 → 第一个。三档都要跳过 `broken`（装不起来的装了也没意义）。
     *
     * @returns 选中的 preset id，或 `null`（一个可选预设都没有）。
     */
    function pickPresetId(view) {
      const usable = view.presets.filter((preset) => preset.broken === null)
      const ids = new Set(usable.map((preset) => preset.id))
      if (view.sessionPresetId !== null && ids.has(view.sessionPresetId)) return view.sessionPresetId
      if (view.defaultId !== null && ids.has(view.defaultId)) return view.defaultId
      return usable.length > 0 ? usable[0].id : null
    }

    /** 选项文本：`name ?? id`，内置加后缀，broken 标注不可用，当前会话再加一条。 */
    function presetOptionLabel(preset, t, catalog) {
      const base = preset.name === null ? preset.id : preset.name
      const parts = [base]
      if (preset.builtin) parts.push(t('settings.presetBuiltin'))
      if (preset.broken !== null) parts.push(t('settings.presetBroken'))
      if (preset.id === catalog.sessionPresetId) parts.push(t('settings.presetCurrent'))
      return parts.join('')
    }

    /**
     * 把 `getPresetPreview()` 的返回值收敛成渲染需要的形状。
     *
     * `dsh` 那块现在整块换成了预设预览的内容（`getPromptPreview` 的 `dsh` 不再渲染：
     * 它描述"最近一次真实装配"，与"这个预设会注入什么"是两个不同问题，
     * 后者才是用户在这里要看的）。这里同样守住畸形值。
     *
     * @param preview `getPresetPreview` 的 value，可能是任何形状。
     * @returns 渲染需要的派生值。
     */
    function presetView(preview) {
      const empty = {
        available: false,
        presetId: '',
        reason: '',
        text: '',
        shown: { text: '', total: 0, truncated: false },
        total: 0,
        truncated: false,
        sections: [],
        modelAssumed: false,
      }
      if (preview === null || typeof preview !== 'object' || Array.isArray(preview)) return empty

      const available = preview.available === true
      const dshRaw = preview.dsh
      const hasDsh = dshRaw !== null && typeof dshRaw === 'object' && !Array.isArray(dshRaw)
      const text = available && hasDsh ? String(dshRaw.text ?? '') : ''
      const shown = truncate(text)
      // 与 previewView 同口径：宿主把自己截到传输上限了，所以"共 N 字符"要读宿主报告的 total。
      const total = available && hasDsh && Number.isFinite(dshRaw.total) ? dshRaw.total : shown.total
      const truncated = shown.truncated || (available && hasDsh && dshRaw.truncated === true)

      const sections = []
      if (available && Array.isArray(preview.sections)) {
        for (const row of preview.sections) {
          const name = row !== null && typeof row === 'object' && typeof row.name === 'string' ? row.name : ''
          if (name.length > 0) sections.push(name)
        }
      }

      return {
        available,
        presetId: typeof preview.presetId === 'string' ? preview.presetId : '',
        reason: available ? '' : (typeof preview.reason === 'string' ? preview.reason : 'other'),
        text,
        shown,
        total,
        truncated,
        sections,
        modelAssumed: available && preview.modelAssumed === true,
      }
    }

    /**
     * reason → 人话。
     *
     * 宿主给的 reason 是稳定的机器码（`no-preset-service` / `unknown-preset` / `no-scope` /
     * `needs-model` / `assemble-failed`），直接摆给用户看没意义；但也不能把未知 code 吞掉
     * （不然以后宿主加了新 code，界面上只会显示"未知原因"什么线索都没有）。
     * 所以：认识的走文案，不认识的原文放进括号里。
     */
    function reasonText(t, reason) {
      const code = typeof reason === 'string' && reason.length > 0 ? reason : ''
      if (code === '') return fmt(t('settings.reason.other'), { reason: '—' })
      const key = 'settings.reason.' + code
      const text = t(key)
      // locale 缺键时会回退成 key 本身（或 undefined，看注入的 t 实现），两种都要认。
      if (typeof text === 'string' && text !== key) return text
      return fmt(t('settings.reason.other'), { reason: code })
    }

    function renderSettings(view) {
      const { t, state } = view
      const custom = state.custom
      const customEmpty = custom.trim().length === 0
      const preview = state.preview
      const pv = previewView(preview)
      const previewPluginShown = pv.pluginShown
      const catalog = catalogView(state.catalog)
      const pset = presetView(state.preset)
      const presetId = typeof state.presetId === 'string' ? state.presetId : ''
      const presetPhase = typeof state.presetPhase === 'string' ? state.presetPhase : 'loading'
      const busy = state.phase !== '' || !state.loaded
      // 头部那一行：预设显示名 + 字数。计划里的样子是「DSH 自身系统提示词 · ptc · N 字符」。
      const presetShownName = (() => {
        if (!pset.available) return ''
        const row = catalog.presets.find((item) => item.id === pset.presetId)
        return row === undefined || row.name === null ? pset.presetId : row.name
      })()

      return h(
        'div',
        { className: 'dsh-oc-set' },
        h('h3', { className: 'dsh-oc-set-title' }, t('settings.nav')),

        // ── 注入模式 + 自定义文本 ──
        h(
          'section',
          { className: 'dsh-oc-set-card' },
          h('h4', { className: 'dsh-oc-set-h4' }, t('settings.modeTitle')),
          h(
            'div',
            { className: 'dsh-oc-set-modes', role: 'radiogroup', 'aria-label': t('settings.modeTitle') },
            MODES.map((mode) => {
              const disabled = isModeDisabled(mode.value, custom)
              return h(
                'label',
                {
                  key: mode.value,
                  className: 'dsh-oc-set-mode',
                  'data-mode': mode.value,
                  'data-disabled': disabled ? '1' : '0',
                  title: disabled ? t('settings.emptyCustomDisabled') : undefined,
                },
                h('input', {
                  type: 'radio',
                  name: 'dsh-oc-set-mode',
                  value: mode.value,
                  checked: state.mode === mode.value,
                  disabled,
                  onChange: () => view.onMode(mode.value),
                }),
                h('span', null, t(mode.label)),
              )
            }),
          ),
          customEmpty ? h('p', { className: 'dsh-oc-set-hint' }, t('settings.emptyCustomDisabled')) : null,
          h('label', { className: 'dsh-oc-set-label', htmlFor: 'dsh-oc-set-custom' }, t('settings.customLabel')),
          h('textarea', {
            id: 'dsh-oc-set-custom',
            className: 'dsh-oc-set-text',
            value: custom,
            spellCheck: false,
            disabled: busy,
            placeholder: t('settings.customHint'),
            onChange: (event) => view.onCustom(event.target.value),
          }),
          h('p', { className: 'dsh-oc-set-hint' }, t('settings.customHint')),
          h(
            'div',
            { className: 'dsh-oc-set-row' },
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-oc-set-btn',
                'data-primary': '1',
                // 能不能存由 canSave 判：它有单独的注释说明为什么不复用 isModeDisabled。
                disabled: busy || !canSave(state.mode, custom, state.dirty),
                onClick: view.onSave,
              },
              state.phase === 'saving' ? t('settings.saving') : t('settings.save'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-oc-set-btn',
                disabled: busy,
                onClick: view.onReset,
              },
              t('settings.reset'),
            ),
          ),
          state.status === '' ? null : h('p', {
            className: 'dsh-oc-set-status',
            'data-tone': state.statusTone === '' ? 'info' : state.statusTone,
          }, state.status),
          state.degraded ? h('p', { className: 'dsh-oc-set-hint' }, t('settings.degradedHint')) : null,
        ),

        // ── 出厂文本：只读 + 一键复制到自定义框 ──
        h(
          'section',
          { className: 'dsh-oc-set-card' },
          h('h4', { className: 'dsh-oc-set-h4' }, t('settings.factoryTitle')),
          h('pre', { className: 'dsh-oc-set-pre' }, state.defaultText),
          h(
            'div',
            { className: 'dsh-oc-set-row' },
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-oc-set-btn',
                disabled: busy || !state.loaded,
                onClick: view.onCopyToCustom,
              },
              state.copied === 'factory' ? t('settings.copied') : t('settings.copyToCustom'),
            ),
          ),
        ),

        // ── 提示词预览：预设选择器在最上面（它决定下面显示什么）+ 单列堆叠 ──
        h(
          'section',
          { className: 'dsh-oc-set-card' },
          h('h4', { className: 'dsh-oc-set-h4' }, t('settings.previewTitle')),

          // ① 预设选择器。放在最上面是信息层次的要求：它决定下面那块显示哪个预设的提示词，
          // 摆到两栏下面会让人先读到内容、再发现有选择器。
          h(
            'div',
            { className: 'dsh-oc-set-block' },
            h('label', { className: 'dsh-oc-set-label', htmlFor: 'dsh-oc-set-preset' }, t('settings.presetLabel')),
            catalog.presets.length === 0
              // 没选项时不给一个空 select（点了什么都没有），直接说明情况。
              ? h('p', { className: 'dsh-oc-set-note' },
                  catalog.available === false && catalog.reason !== ''
                    ? reasonText(t, catalog.reason)
                    : t('settings.presetNone'))
              : h(
                  'select',
                  {
                    id: 'dsh-oc-set-preset',
                    className: 'dsh-oc-set-preset',
                    value: presetId,
                    disabled: presetPhase === 'loading',
                    onChange: (event) => view.onPreset(event.target.value),
                  },
                  catalog.presets.map((preset) => h(
                    'option',
                    {
                      key: preset.id,
                      value: preset.id,
                      // broken 的预设装不起来，装了也只会报错 → 置灰不可选。
                      disabled: preset.broken !== null,
                    },
                    presetOptionLabel(preset, t, catalog),
                  )),
                ),
            h('p', { className: 'dsh-oc-set-hint' }, t('settings.presetHint')),
          ),

          h(
            'div',
            { className: 'dsh-oc-set-row' },
            // 宿主找不到任何会话时 sessionId 是 null（index.js 的三号降级分支），
            // 不能 String(null) 显示成 "null"。
            h('span', { className: 'dsh-oc-set-status' }, pv.available === false
              ? ''
              : pv.sessionId === null
                ? t('settings.previewNoSession')
                : fmt(t('settings.previewSession'), {
                    id: String(pv.sessionId).slice(0, 8),
                    source: pv.source,
                  })),
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-oc-set-btn',
                disabled: state.previewPhase === 'loading' || presetPhase === 'loading',
                onClick: view.onRefresh,
              },
              state.previewPhase === 'loading' || presetPhase === 'loading'
                ? t('settings.previewLoading')
                : t('settings.previewRefresh'),
            ),
          ),
          state.previewPhase === 'error'
            ? h('p', { className: 'dsh-oc-set-status', 'data-tone': 'error' },
                fmt(t('settings.previewUnavailable'), { reason: state.previewError }))
            : null,
          // 冷会话要走磁盘 replay（实测最坏 730ms 解压 + 672ms），必须有明确的 loading 态。
          state.previewPhase === 'loading' && preview === null
            ? h('p', { className: 'dsh-oc-set-status' }, t('settings.previewLoading'))
            : null,
          // 开关关着也照样显示"将注入什么" —— 预览回答的是"配了什么"，
          // 实际是否进提示词是 enabled && text !== ''，另起一行说明。
          // ⚠️ 这块**不能**再套一层 wrapper div：`.dsh-oc-set-block:last-child{margin-bottom:0}`
          // 会把 wrapper 里的最后一块的 14px 下边距抹掉，实测两块预览之间的间距变成 0.0px，
          // "本插件注入"和"DSH 自身"贴在一起。直接作为卡片的子节点，间距规则才按预期生效。
          preview === null
            ? null
            : h(
                'div',
                { className: 'dsh-oc-set-block' },
                h(
                  'div',
                  { className: 'dsh-oc-set-block-head' },
                  h('p', { className: 'dsh-oc-set-block-title' }, t('settings.previewPlugin')),
                  h('p', { className: 'dsh-oc-set-block-meta' },
                    fmt(t('settings.previewChars'), { total: pv.pluginTotal })),
                ),
                h('pre', { className: 'dsh-oc-set-pre' }, previewPluginShown.text),
                pv.pluginTruncated
                  ? h('p', { className: 'dsh-oc-set-note' },
                      fmt(t('settings.previewTruncated'), { total: pv.pluginTotal }))
                  : null,
                pv.enabled ? null : h('p', { className: 'dsh-oc-set-note' }, t('settings.switchOffHint')),
                // 「复制全部」只在自己这块被截断时出现，点的也是自己这块的全文。
                pv.pluginTruncated
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'dsh-oc-set-btn dsh-oc-set-btn-quiet',
                        onClick: view.onCopyPlugin,
                      },
                      state.copied === 'plugin' ? t('settings.copied') : t('settings.copyAll'),
                    )
                  : null,
              ),

          // ② DSH 自身系统提示词：内容来自 getPresetPreview(presetId)。
          //    与「本插件注入」分开一个块，是因为本插件那块跟会话/预设都无关，
          //    而这块随上面选中的预设变化 —— 混在一块会让人以为选预设改的是本插件的注入。
          h(
            'div',
            { className: 'dsh-oc-set-block' },
            h(
              'div',
              { className: 'dsh-oc-set-block-head' },
              h('p', { className: 'dsh-oc-set-block-title' }, t('settings.previewDsh')),
              pset.available && presetShownName !== ''
                ? h('p', { className: 'dsh-oc-set-block-meta' }, presetShownName)
                : null,
              pset.available
                ? h('p', { className: 'dsh-oc-set-block-meta' },
                    fmt(t('settings.previewChars'), { total: pset.total }))
                : null,
            ),
            // 切预设可能要现场 assemble（预设段落多时要几十上百毫秒），必须有 loading 态，
            // 否则 select 已经跳了、下面还是上一个预设的文字，看起来像选错了。
            presetPhase === 'loading'
              ? h('p', { className: 'dsh-oc-set-status' }, t('settings.presetLoading'))
              : null,
            presetPhase === 'error'
              ? h('p', { className: 'dsh-oc-set-status', 'data-tone': 'error' },
                  fmt(t('settings.presetUnavailable'), {
                    reason: typeof state.presetError === 'string' && state.presetError !== ''
                      ? state.presetError
                      : reasonText(t, 'assemble-failed'),
                  }))
              : null,
            // loading 期间保留上一份内容（不闪白），所以只在 idle 且不可用时才说原因。
            presetPhase !== 'loading' && !pset.available
              ? h('p', { className: 'dsh-oc-set-note' },
                  fmt(t('settings.presetUnavailable'), { reason: reasonText(t, pset.reason) }))
              : null,
            pset.available ? h('pre', { className: 'dsh-oc-set-pre' }, pset.shown.text) : null,
            pset.truncated
              ? h('p', { className: 'dsh-oc-set-note' },
                  fmt(t('settings.previewTruncated'), { total: pset.total }))
              : null,
            pset.truncated
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-oc-set-btn dsh-oc-set-btn-quiet',
                    onClick: view.onCopyPreset,
                  },
                  state.copied === 'preset' ? t('settings.copied') : t('settings.copyAll'),
                )
              : null,
            // 段落结构：只列名字，不做折叠（这里不值得一套展开状态机）。
            pset.sections.length === 0
              ? null
              : h('p', { className: 'dsh-oc-set-note' },
                  fmt(t('settings.previewSections'), { names: pset.sections.join(' · ') })),
            // 装配时没拿到真实会话模型 → 明确说清楚，别让人以为变量值和实际会话一致。
            pset.modelAssumed
              ? h('p', { className: 'dsh-oc-set-note' }, t('settings.presetAssumedModel'))
              : null,
          ),
        ),
      )
    }

    /**
     * 设置页组件。props 只有三类：
     *   1) shell 给的 close —— 唯一 owner prop，且最后合并，自己不要再返回；
     *   2) locale 给的 t   —— 注册时写了 locale: NS 才有；
     *   3) inject 返回的 api。
     * 不拿 ctx（官方做法：组件只收数据与回调）。
     */
    function OverclockSettings(props) {
      const safe = props === undefined || props === null ? {} : props
      const t = typeof safe.t === 'function' ? safe.t : (key) => key
      const api = typeof safe.api === 'function' ? safe.api : null

      const [custom, setCustom] = React.useState('')
      const [mode, setMode] = React.useState('custom-only')
      const [defaultText, setDefaultText] = React.useState('')
      const [loaded, setLoaded] = React.useState(false)
      const [dirty, setDirty] = React.useState(false)
      /** '' | 'saving' */
      const [phase, setPhase] = React.useState('')
      const [status, setStatus] = React.useState('')
      const [statusTone, setStatusTone] = React.useState('')
      const [degraded, setDegraded] = React.useState(false)
      const [copied, setCopied] = React.useState('')
      const [preview, setPreview] = React.useState(null)
      /** 'loading' | 'idle' | 'error' —— 挂载即取预览，所以初值就是 loading。 */
      const [previewPhase, setPreviewPhase] = React.useState('loading')
      const [previewError, setPreviewError] = React.useState('')
      /** `getPresetCatalog()` 的原值；形状收敛交给 catalogView。只在挂载/刷新时写，不缓存到模块级。 */
      const [catalog, setCatalog] = React.useState(null)
      /** 当前选中的预设 id。空串 = 还没选出结果（catalog 未到或一个可用预设都没有）。 */
      const [presetId, setPresetId] = React.useState('')
      /** `getPresetPreview()` 的原值。 */
      const [preset, setPreset] = React.useState(null)
      /** 'loading' | 'idle' | 'error' */
      const [presetPhase, setPresetPhase] = React.useState('loading')
      const [presetError, setPresetError] = React.useState('')
      const seq = React.useRef(0)
      /** 预设预览的独立序号：切换预设与刷新预览会并发，各自丢过期响应。 */
      const presetSeq = React.useRef(0)

      const call = (name, args) => {
        if (api === null) return Promise.reject(new Error('the overclock Remote namespace is not mounted'))
        try {
          return Promise.resolve(api()[name].apply(null, args))
        } catch (error) {
          return Promise.reject(error)
        }
      }

      /**
       * 拉某个预设的提示词。
       *
       * 单独一个函数而不是内联在 onChange 里：catalog 到达后要自动拉初始预设，
       * 「刷新预览」也要重拉当前预设 —— 三处共用同一段（含丢过期响应与 loading 态）。
       */
      const loadPreset = React.useCallback((id) => {
        const ticket = ++presetSeq.current
        setPresetPhase('loading')
        setPresetError('')
        if (id === '') {
          setPreset(null)
          setPresetPhase('idle')
          return
        }
        call('getPresetPreview', [id])
          .then((remote) => {
            if (ticket !== presetSeq.current) return
            setPreset(unwrap(remote))
            setPresetPhase('idle')
          })
          .catch((error) => {
            if (ticket !== presetSeq.current) return
            // 保留上一份内容，只把错误摆出来 —— 一块空白比一份旧内容更让人迷惑。
            setPresetPhase('error')
            setPresetError(error && error.message ? error.message : String(error))
          })
      }, [api])

      /**
       * 拉预设目录，并决定选中项。
       *
       * 必须**每次挂载都拉**（不缓存到模块级）：设置页 `only: active`，切走即卸载，
       * 所以"每次打开都拉一次"天然满足"新建/删除预设后能立刻看到"。
       *
       * @param preferred 用户期望保留的选中项（刷新时传当前值）；拿不到就按 catalog 自己选。
       */
      const loadCatalog = React.useCallback((preferred) => {
        call('getPresetCatalog', [])
          .then((remote) => {
            const value = unwrap(remote)
            const view = catalogView(value)
            setCatalog(value)
            const ids = new Set(view.presets.filter((item) => item.broken === null).map((item) => item.id))
            // 刷新时保留用户的选择；那个预设刚被删掉（不在列表里）就重新挑一个。
            const next = typeof preferred === 'string' && ids.has(preferred)
              ? preferred
              : (pickPresetId(view) ?? '')
            setPresetId(next)
            return next
          })
          .then((next) => {
            // 只在这里触发一次拉取：catalog 到手之后才知道该选哪个。
            loadPreset(typeof next === 'string' ? next : '')
          })
          .catch((error) => {
            // catalog 拿不到也没关系：本插件注入那块与会话预览照常显示，只是没有选择器。
            setCatalog(null)
            setPresetId('')
            setPresetPhase('error')
            setPresetError(error && error.message ? error.message : String(error))
          })
      }, [api, loadPreset])

      const refreshPreview = React.useCallback(() => {
        const ticket = ++seq.current
        setPreviewPhase('loading')
        setPreviewError('')
        call('getPromptPreview', [])
          .then((remote) => {
            if (ticket !== seq.current) return
            setPreview(unwrap(remote))
            setPreviewPhase('idle')
          })
          .catch((error) => {
            if (ticket !== seq.current) return
            setPreviewPhase('error')
            setPreviewError(error && error.message ? error.message : String(error))
          })
      }, [api])

      React.useEffect(() => {
        call('getInjection', [])
          .then((remote) => {
            const value = unwrap(remote)
            setCustom(String(value.custom === undefined || value.custom === null ? '' : value.custom))
            setMode(value.mode)
            setDefaultText(String(value.defaultText === undefined || value.defaultText === null ? '' : value.defaultText))
            setDegraded(value.degraded === true)
            setLoaded(true)
            setDirty(false)
          })
          .catch((error) => {
            setStatusTone('error')
            setStatus(fmt(t('settings.loadFailed'), { message: error && error.message ? error.message : String(error) }))
          })
        refreshPreview()
        loadCatalog()
      }, [api, refreshPreview, loadCatalog])

      /** 切换预设：立刻为新的 id 发一次 getPresetPreview，带 loading 态。 */
      const onPreset = (next) => {
        if (typeof next !== 'string' || next === '' || next === presetId) return
        setPresetId(next)
        setCopied('')
        loadPreset(next)
      }

      /** 「刷新预览」= 目录 + 本插件注入 + 当前预设 三件一起重拉（预设可能刚被改过）。 */
      const onRefresh = () => {
        refreshPreview()
        loadCatalog(presetId)
      }

      const onCustom = (next) => {
        setCustom(next)
        setDirty(true)
        setStatus('')
      }

      const onMode = (next) => {
        if (isModeDisabled(next, custom)) return
        setMode(next)
        setDirty(true)
        setStatus('')
      }

      const onSave = () => {
        if (phase !== '' || !loaded) return
        setPhase('saving')
        setStatus('')
        call('setInjection', [{ custom, mode }])
          .then((remote) => {
            // 以宿主返回值为准，不用乐观值掩盖失败。
            const value = unwrap(remote)
            setCustom(String(value.custom === undefined || value.custom === null ? '' : value.custom))
            setMode(value.mode)
            setDefaultText(String(value.defaultText === undefined || value.defaultText === null ? '' : value.defaultText))
            setDegraded(value.degraded === true)
            setDirty(false)
            setStatusTone('')
            setStatus(t('settings.saved'))
            refreshPreview()
          })
          .catch((error) => {
            setStatusTone('error')
            setStatus(fmt(t('settings.saveFailed'), { message: error && error.message ? error.message : String(error) }))
          })
          .then(() => setPhase(''))
      }

      const onCopyToCustom = () => {
        setCustom(defaultText)
        setDirty(true)
        setStatus('')
        setCopied('factory')
      }

      /**
       * 恢复默认 = 清空自定义 + 回到「只注出厂文本」。
       *
       * 为什么不是回到 `custom-only`：那是"仅我的自定义"，自定义被清空后这个组合不合法
       * （见 canSave 的注释），会把保存键永久锁死。`overclock-only` 语义正确且可保存。
       */
      const onReset = () => {
        setCustom('')
        setMode('overclock-only')
        setDirty(true)
        setStatus('')
        setCopied('')
      }

      /** 统一往剪贴板写一次，并给出「已复制」反馈。剪贴板不可用时静默跳过（不该因此报错）。 */
      const copyText = (text, mark) => {
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          navigator.clipboard.writeText(text).catch(() => {})
        }
        setCopied(mark)
      }

      /** 复制左栏（本插件注入）的**全文**——不是截断后的显示值，也不信任 preview 的形状。 */
      const onCopyPlugin = () => {
        copyText(previewView(preview).pluginText, 'plugin')
      }

      /**
       * 复制「DSH 自身系统提示词」的全文。
       *
       * 这块的内容现在来自 `getPresetPreview`（跟着选中的预设走），
       * 所以复制的是 `presetView(preset).shown.text` 对应的原始全文，不是截断值。
       */
      const onCopyPreset = () => {
        copyText(presetView(preset).text, 'preset')
      }

      return renderSettings({
        t,
        state: {
          custom,
          mode,
          defaultText,
          loaded,
          dirty,
          phase,
          status,
          statusTone,
          degraded,
          copied,
          preview,
          previewPhase,
          previewError,
          catalog,
          preset,
          presetId,
          presetPhase,
          presetError,
        },
        onCustom,
        onMode,
        onSave,
        onReset,
        onCopyToCustom,
        onCopyPlugin,
        onCopyPreset,
        onPreset,
        onRefresh,
      })
    }

    async function apply(ctx) {
      installStyles()
      installSetStyles()
      ctx.effect(() => ctx.locale.register(NS, DICTIONARY), 'overclock:dictionary')
      await ctx.remote.$mount(CONTRIBUTION)
      const t = ctx.locale.bind(NS)
      const namespaceApi = () => {
        const namespace = ctx.get('remote.overclock')
        if (namespace === undefined || namespace === null) throw new Error('the overclock Remote namespace is not mounted')
        return namespace
      }
      ctx.effect(
        () =>
          ctx.slots.inject(SLOT, () =>
            ctx.slots.register(
              {
                name: SLOT,
                id: ENTRY_ID,
                // 40：与 skillhub 同档，排在「+ / 权限 / 计划」之后，靠左组内靠后。
                order: 40,
                locale: NS,
                registrant: PACKAGE,
                inject: () => ({ api: namespaceApi }),
              },
              OverclockToggle,
            ),
          ),
        'overclock.slot',
      )
      // 设置页：settings.section 不是常驻槽（声明挂在 sidebar.settings 的 children 里，
      // 且被 remoteAccess.whenAccess('settings/describe') 包着），所以必须 inject 等声明，
      // 并用 ctx.effect 管理注册，fiber 卸载后不留残影。
      ctx.effect(
        () =>
          ctx.slots.inject('settings.section', () =>
            ctx.slots.register(
              {
                name: 'settings.section',
                id: SECTION_ID,
                // 60：官方是 0/10/15/20，生态 dsh-nature 用 80，取中间留出插队空间。
                order: 60,
                // thunk：切语言时无需重新注册。
                label: () => t('settings.nav'),
                locale: NS,
                registrant: PACKAGE,
                // 只放数据与回调。t / close 由 shell 在 renderEntry 里最后 spread 覆盖，
                // 这里再返回一次只会被静默覆盖（settings 这条路没有 prop 重叠守卫）。
                inject: () => ({ api: namespaceApi }),
              },
              OverclockSettings,
            ),
          ),
        'overclock.settings',
      )
    }

    exports.inject = ['slots', 'locale', 'remote']
    // 页面里"纯函数"的一部分单独导出，只给测试用：
    // 极简 React 替身没有 re-render，交互式断言跑不起来，但截断与禁用判定都是纯逻辑，
    // 直接断言它们比造一套假渲染机制可靠。生产代码路径不读这个字段。
    // 定义成**不可枚举**：宿主的插件加载器只会看到 inject / apply 两个键，
    // 不会因为多出来的键做任何判断。
    Object.defineProperty(exports, '__internals', {
      value: {
        MAX_CHARS,
        truncate,
        isModeDisabled,
        renderSettings,
        MODES,
        SET_CSS,
        // v1.4：预览的形状收敛与预设选择逻辑是纯函数，直接给测试断言（含畸形输入）。
        previewView,
        catalogView,
        presetView,
        pickPresetId,
        reasonText,
      },
      enumerable: false,
    })
    exports.apply = apply
    return module.exports
  },
})
