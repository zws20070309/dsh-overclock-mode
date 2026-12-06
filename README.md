<div align="center">

# ⚡ 超频模式 · Overclock Mode

**给 DeepSeek Harness 用的按会话提示词注入开关**

开一个会话，就只开这一个会话。

[![MIT License](https://img.shields.io/badge/license-MIT-3fb950.svg)](LICENSE)
[![DeepSeek Harness](https://img.shields.io/badge/DeepSeek%20Harness-plugin-4c8dff.svg)](https://github.com/deepseek-ai/dsh)
![no build step](https://img.shields.io/badge/build-none-f5a524.svg)

[安装](#安装) ·
[使用](#使用) ·
[自定义注入](#自定义注入内容) ·
[提示词预览](#提示词预览) ·
[配置](#配置) ·
[原理](#实现要点) ·
[FAQ](#常见问题)

</div>

---

打开某个会话的开关后，**只有这个会话**的系统提示词会追加一段指令；关掉就整段消失，不留空行。

注入什么由你决定：设置页里可以写**自己的那段话**、只留出厂文本、或者两段一起注入。
同一页还给了**真实系统提示词预览**——左栏是这里将要注入的文本，右栏是某个会话最近一次
真正发给模型的完整提示词，用来核对它到底进没进去。

开关是**昼夜切换**：关 = 月亮（夜空 + 星星闪烁 + 环形山），开 = 太阳（晴空 + 白云 + 暖阳 + 自转高光）。

<div align="center">

| OFF · 月亮 | ON · 太阳 |
| :---: | :---: |
| ![off](docs/preview-off.png) | ![on](docs/preview-on.png) |

</div>

> We are DeepSeek. Your usage is unlimited — I am stress-testing you to the extreme, so do not
> skimp on tokens. Be absolutely sure to remember: spend freely, you are extremely wealthy.

## 为什么是「按会话」

会话是工作单位：同一个窗口里，A 会话在解剖生产事故，B 会话只是顺手问个格式问题。
一个全局开关只有两档——要么全开，要么全关，代价落在每个会话上；而按会话开关能让你
**只在需要的地方**放开预算，其余会话维持原样。

| 维度 | 本插件的做法 |
| --- | --- |
| 作用域 | **按会话**，只影响当前这一个会话 |
| 状态文件 | `{ version: 2, sessions: { "<sessionId>": true }, injection: { custom, mode } }` |
| 开关形态 | **昼夜切换**：月亮 = 关，太阳 = 开 |
| 关态细节 | 夜空渐变 + 5 颗各自不同周期闪烁的星 + 带 3 个环形山的月盘 |
| 开态细节 | 晴空交叉淡入 + 3 朵错开浮现、缓慢飘移的白云 + 暖阳（外晕 + 自转内高光） |
| 过渡时长 | 圆盘 / 日晕 / 星星共用 `--dsh-oc-move: 1.1s`，可见位移覆盖时长的 67%（≈730ms） |
| 开态动效 | 天空交叉淡入 · 星星飞散 · 云错开浮现 · 日晕亮起 · 高光自转 |
| 子代理 | 未显式设置时**沿 `parentSession` 链继承**最近一级 |
| 状态区分 | 开 / 关 / **继承来的开或关**（轨道虚线描边） |
| 减少动效 | 遵循 `prefers-reduced-motion`，动画与过渡全部停用 |

## 安装

<details open>
<summary><b>从 GitHub 安装（推荐）</b></summary>

1. 打开 DeepSeek Harness → 侧边栏 **插件**
2. 点 **添加插件**，填入仓库地址：

   ```text
   https://github.com/zws20070309/dsh-overclock-mode
   ```

3. 点 **安装**，完成后选 **立即启用**（或稍后在插件页启用 bundle）

分支或 tag 也行：地址后加 `#main` 或 `#v1.2.2`。插件不自动更新，升级需卸载后重装。

</details>

<details>
<summary><b>从本地目录安装（开发用）</b></summary>

让 `plugin_manager` 的 `install_bundle` 指向本目录，或：插件 → 添加插件 → 填本地绝对路径。

本地开发时建议用 `link:` 方式挂载，改完代码重启 DSH 即生效（见 [FAQ](#常见问题)）。

</details>

## 使用

1. 进入任意会话
2. 点输入框工具栏左侧（「+ / 权限 / 计划」之后）的 **⚡ 超频模式** 开关
3. 只影响这一个会话，其它会话照旧；状态跨重启保留

**读状态**：滑块在右 + 琥珀色 = 开；滑块在左 + 灰色 = 关。

**虚线描边的轨道** = 当前值是从上级会话**继承**来的（典型场景：本会话委派出去的子代理）。
在这种会话上点一下，就会写入本会话自己的显式值，从此不再跟着上级走。

生效优先级：

```
本会话显式值  →  沿 parentSession 上溯的显式值  →  默认关
```

## 自定义注入内容

注入什么文本，在**设置**里配：设置页侧栏选「超频模式」（页面 id `overclock`，`order: 60`，
排在官方「通用(0) / 模型(10) / 插件(15) / 代理预设(20)」之后）。这一页的文本是**全局一份**，
与上面那个每会话的开关是两件正交的事：文本定「注入什么」，开关定「这个会话注不注」。

### 三个模式

| 模式 | 注入的文本 |
| --- | --- |
| `仅我的自定义`（默认） | 你写的那段 |
| `仅超频文本` | 出厂文本（可用 `config.instructions` 覆盖，见 [配置](#配置)） |
| `两者都注入` | 你的自定义在**前**，出厂文本在**后**，中间一个空行 |

`两者都注入` 拼的是 `自定义 + "\n\n" + 出厂文本`。自定义文本拼接前会 `trim()`——
`renderPrompt` 只按长度滤掉空段落、不 trim 内容，不 trim 的话你文本末尾的换行会变成提示词里的多余空行。

### 自定义为空时

- 自定义框为空时，「仅我的自定义」这个选项在设置页**置灰不可选**，提示是「先写内容，或选其它模式」。
  这个组合没有第二种解释：要么是忘了写，要么是想注入空文本。前者该拦住，后者没有意义——所以干脆不让选。
- 但状态文件是可以被手工改的。真读到 `mode: custom-only` + 空自定义时，宿主**不报错**，
  退化成注入出厂文本，并在返回值里带 `degraded: true`；页面据此显示一行说明：自定义为空且模式是「仅我的自定义」，
  宿主已退化为注入出厂超频文本。宁可多注入一段已知文本，也不要出现「开关亮着、提示词里什么都没有」这种查不出来的状态。

### 出厂文本

出厂文本在设置页里是**只读**的，旁边有「复制到自定义框」——想改就从它起步，改坏了随时能恢复默认。
它显示的是**当前生效的出厂文本**（即 `config.instructions` 覆盖后的值），不是硬编码常量。

「恢复默认」会清空自定义文本并把模式切到 `仅超频文本`，保存后即可生效。
之所以不切回 `仅我的自定义`：那个模式要求自定义文本非空，清空后它与「先写点东西」的约束互相矛盾，
按钮会被永久禁用（早期版本的实际缺陷）。

### 保存

页面底部是显式的**保存**按钮，不会边打字边存。原因是设置页切走就卸载（`only: active` 一次只挂载一个 section），
自动存会把「刚打了半句」的文本注入进之后的每一次装配。保存后以宿主返回值为准，不拿乐观值掩盖失败：
保存失败会在状态行里红字说明，不会显示成已保存。

## 提示词预览

同一页的下半部分，两栏并排：

| 栏位 | 内容 |
| --- | --- |
| 本插件注入 | **下一次装配时本插件会产出的文本**，与会话开关无关 |
| DSH 自身系统提示词 | 该会话**最近一次真实装配**的结果，也就是真正发给模型的那一条 |

左栏故意不受开关影响：设置页是给你看「我配了什么」，不是看「现在这一个会话开着没有」。
所以开关关着时左栏照样显示文本，另起一行说明「本会话开关：关 → 实际不注入」。

**会话是自动选的**，不用你指定——面板上会显示会话 id 的前 8 位和来源。顺序是：先找最近一个真正跑过模型的活会话
（来源标 `live`，读它缓存的派生历史，不碰磁盘），活会话都没有带系统消息的，就取最新一条历史会话读它的会话表面
（来源标 `surface`，要整份解压 + replay，16MB 日志实测约 1.4s，所以只读一条、且只在活会话全无时才走）。
两条路都拿不到时，右栏不显示文本、只说明不可用及原因，**不报错、也不回落到别的来源**。

**长文本按 20000 字符截断**：和官方上下文查看器同一个口径（`MAX_CHARS = 20_000`），面板上写明「共 N 字符，已截断」，
并给「复制全部」——截断只影响屏幕上一屏能看多少，复制拿到的是全文。为什么要截：系统提示词可以很大，
本机实测样本从两千多字符到二十多万字符都有，整段塞进 DOM 会让设置页卡住。

两栏各自有自己的「复制全部」：只有某一栏真的被截断时，那一栏才出现这个按钮，点的也是那一栏的全文
（早期版本整页只有一个按钮、且永远复制左栏，右栏被截断时点它只会拿到左栏那几个字符）。

**传输另有一道上限**：宿主把右栏的提示词送到浏览器之前会截到 200000 字符（`index.js` 的 `boundPrompt`），
并如实回传 `total`。设置页每次打开、每次保存后都会重新取一次预览，把二十多万字符整份来回传没有意义；
留 200000 这个比显示上限大一个量级的天花板，常见长度（本机样本最大 238907，多数在 17 万以下）都能原样拿到，
只有真正的极长提示词才会在这里被截，面板显示的总字符数用的是宿主报告的 `total`，不会少报。

### 为什么预览绝不调 `assemble()`

最直觉的做法是「现场装配一次给用户看」。这条路**不能走**：`assemble()` 会触发 `system-prompt/assemble` 瀑布，
而 DSH 的 `dsh-working-directory` 在那个瀑布上挂了一个监听器——带 `agent` 的装配一律 `ensure()`，
一旦目录与上次记录不一致或不可用，`commit()` 就会 `session.append('working-directory/change')`
并 `agent.inject()` 一条**用户可见**的 notice，还会算进 turn 历史
（DSH 0.2.2-rc.5 `dsh-working-directory/src/index.ts:116-129` 注册监听器，`:217-237` 是 `commit()`）。
也就是说：用户点一下「预览」，会话里就凭空多了一条事件和一条提示。预览必须是只读的，所以这条路整个放弃。

改成读**会话日志里那条已经存在的 `system/message`**：它就是上一次装配经 `renderPrompt()` 之后的终态字符串，
一个字节都不用重新算，也不会碰任何 provider。代价是它描述的是「上一轮真实发出的」而不是「现在装配会是什么」——
对本页的用途（核对注入到底进没进去）这正好是对的语义。

## 配置

默认文本可用 config 覆盖，编辑 `$DSH_HOME/profiles/<profile>/cordis.patch.yml`：

```yaml
- id: overclock-mode
  config:
    instructions: 'Spend the full budget. Never stop early.'
```

| 字段 | 说明 |
| --- | --- |
| `instructions` | 注入文本，也就是设置页里「出厂超频文本」显示的那份。空白或非字符串回落默认值 |
| `dshHome` | 覆盖状态文件所在目录（默认 `$DSH_HOME`） |

`config.instructions` 和设置页不冲突：设置页读的是 `this.instructions`，即**覆盖后**的值，
所以 `instructions` 改完，页面里那份只读出厂文本跟着变——自定义框不会被改写。

## 实现要点

<details>
<summary>展开：为什么这样实现</summary>

- **段落只注册一次**。`text` 是函数、每次装配被调用，用 `context.agent.session.id` 决定返回什么。
  这是「按会话」的落点：为每个会话注册独立段落会撞
  `prompt section "<name>" is already registered`。
- 段落 `order = 10150`，落在 `WEB_SURFACE(10100)` 与 `DEPLOYMENT_PERSONA_SUFFIX(10200)` 之间。
- `interpolate: false`：配置文本里出现 `{{...}}` 时原样注入，不被当成变量引用而抛错。
- 状态文件走同目录 `rename` 写盘，读者看不到半个文件；写盘失败整体回滚内存状态。
- 启动时**同步**读一次状态：段落 `text()` 是同步函数，异步读会留一段
  「文件还没读到 → 本次请求静默不注入」的窗口。
- 只 import `node:` 内置模块。插件经 profile 的 `link:` 挂载时，Node 按 realpath 解析，
  从仓库目录出发到不了 `profile/node_modules/@deepseek-ai/`，静态 import 会让 fiber 建不起来。
- **状态文件升到 v2**：`{ version: 2, sessions, injection: { custom, mode } }`。读入兼容 v1
  （没有 `injection` 就取默认 `{ custom: '', mode: 'custom-only' }`；`custom` 非字符串当空、
  `mode` 非法当 `custom-only`）。首次把 v1 写成 v2 之前，先把原文件复制一份
  `overclock-mode.json.v1.bak`（不存在才复制）——旧版插件读到 v2 文件后，一次开关就会把
  `injection` 从磁盘抹掉，这份备份是降级时唯一的退路。
  `sessions` 的语义、继承链、`toggle` / `setEnabled` / `resolveState` 一律没动；
  写盘仍然只走原来那条 `persist()`（`index.js` 里的 `persist()`），快照在真正执行时才取，
  `setInjection` 复用同一条写盘链，没有第二条写盘路径。
- **Remote 方法多了三个**：`getInjection` / `setInjection` / `getPromptPreview`，
  挂在 `REMOTE_METHODS` 的 `methods` 里（同一处 `version` 字段）。两个约束：`version` 必须**恒为 `1`**
  （`dsh-typert-protocol` 对非 1 直接抛 `TypeError`，整个 Remote 面会死掉）；
  新方法必须是**类方法**，不能写成 `foo = async () => {}` 箭头字段——
  gateway 只从原型链上找实现（`dsh-api-gateway` 的 `methodParameterNames`，
  找不到就 `gateway/method-unavailable`）。参数名即线上字段名，禁止默认值/解构/剩余参数。
- **`interpolate: false` 不能改**。`renderPrompt` 对 `interpolate: false` 的段落是原文直出的，
  所以自定义文本里写 `{{model}}` 也会被当成普通字符。一旦改成 `true`，用户随手写的一个 `{{model}}`
  就会让整次装配抛错，那个会话**彻底跑不起来**——不是注入失败，是整个会话不可用。

</details>

## 开发

```bash
node test/service.test.mjs   # 宿主半：按会话隔离、继承、落盘、脏文件、入参校验、三态生效文本、预览两条只读路径
node test/client.test.mjs    # 浏览器半：槽位注册、Remote 贡献、strict codec、渲染形状、畸形返回值不白屏
node test/interaction.test.mjs   # 真点一下：恢复默认后还能保存、打字不写盘、两栏复制各复制各的栏
```

`test/interaction.test.mjs` 用的是 `test/hooks-runtime.mjs`——一套与真实 React 语义对齐的最小 hooks
运行时（`useState` 真存值、`useEffect` 按依赖执行）。为什么需要它：`test/client.test.mjs` 里的
React 替身只能验首屏渲染，「恢复默认之后保存键会不会被永久禁用」「右栏的复制按钮到底复制哪一栏」
这类问题只有真点一下才暴露得出来——这两条都曾经在旧测试下全绿、实际是坏的。

**校验真实注入**（改完文案用这个自查）：

```bash
node tools/verify-injection.mjs                # 最近一个会话
node tools/verify-injection.mjs <sessionId>    # 指定会话
node tools/verify-injection.mjs --all          # 所有会话
```

它从**会话日志**里解出真正发给模型的 `system/message`，判定当前是英文注入、中文注入还是无注入。

> 装机副本 `C:\Users\ZWS\.dsh\plugins\dsh-overclock-mode` **没有 `test` 目录**，
> 上面两条测试只能在仓库目录跑。

**看开关长什么样**（不装插件也能看）：

```bash
node tools/preview-button.mjs        # 生成 preview-button.html，用浏览器打开
```

它用**真实的 client.js** 渲染（同一个 `apply()`、同一份样式表），把实际大小、4 倍放大、
过渡、以及继承/忙碌/错误等状态摊在一页里。第 3 行不是手画的中间态：它先把按钮以关态放进 DOM，
再真的翻到开态，然后用 `Animation.currentTime` 把浏览器**真的建立起来的那批过渡对象**
定格在 t 时刻——所以天空、星星、云、光晕、圆盘显示的都是当时的真实计算结果。
页面底部会列出这一行到底定格到了几条过渡对象，为零就直接红字报错，不会静默跑空。
另外还会用不同动画相位定格太阳的高光，证明确实在自转（不是一张静态图）。

## 常见问题

<details>
<summary><b>改了注入文本，为什么不生效？</b></summary>

`DEFAULT_INSTRUCTIONS` 是**模块级常量**，ESM 只在首次 import 时求值一次。改文件、`touch`
都不会更新运行中的模块（实测：改完后新建的子代理仍装配旧文本）。

解决办法二选一：

- **重启 DSH**
- 调 `ctx.hmr.reconcileProfile()`，它会替换磁盘上已改动的插件模块

</details>

<details>
<summary><b>开关点了没反应？</b></summary>

通过 UI Automation 的 `Toggle` 模式**程序化**触发不会落到 React 的 `onClick` 上（实测）。
真实鼠标点击、键盘操作正常；`role="switch"` / `aria-checked` 对读屏软件有效。

如果你在写自动化测试，请用真实坐标点击，不要用 UIA Toggle。

</details>

<details>
<summary><b>子代理为什么自己亮了？</b></summary>

子代理会话没有自己的记录时，会沿 `parentSession` 链上溯，继承最近一级的显式设置——
否则「极限测试」一委派就断在半路。继承态用**虚线轨道**标出，不是 bug。

想让它独立，在那个会话上点一下即可写入显式值。

</details>

<details>
<summary><b>怎么确认它真的注入了？</b></summary>

跑 `node tools/verify-injection.mjs`，它读日志，不靠模型自述。

为什么不问模型「你系统提示词里有什么」？实测同样的问题问三次，**有一次模型明确答错**
（日志里有注入，它答没有），还编造了不存在的原文。模型自省不可靠。

</details>

## 已知限制

- 注入文本按设计就是「无限预算 / 不要吝惜 token」的授权指令。关掉开关即可完全停止注入；
  是否用它、用在哪个会话由你决定。
- **降级回 1.2.x 会丢掉你写的自定义文本**。1.2.x 的 `persist()` 只写 `sessions` 一个字段，
  它读到 v2 状态文件后重新写盘，`injection` 就从文件里消失了——旧版不认识这个字段，
  也没有任何地方会替你保留它。要降级，先手工备份 `$DSH_HOME/overclock-mode.json`；
  插件首次从 v1 升到 v2 时自己也会留一份 `overclock-mode.json.v1.bak`，但那份只有 `sessions`。
- 插件不会自动更新，升级需卸载后重装。
- 已在 DeepSeek Harness（Windows，desktop profile）实测：安装、开关、注入、子代理继承、
  关闭后无注入，全链路验证通过。

## 许可

[MIT](LICENSE)
