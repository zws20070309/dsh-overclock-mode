import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const plugin = await import(new URL('../index.js', import.meta.url).href)

/**
 * 最小 Cordis 上下文：provide / effect / logger / systemPrompt.section / emit / get。
 * `sessions` 只实现本插件真正用到的 `get(id)`，返回带 header.parentSession 的会话壳。
 *
 * `options.sessions` / `options.sessionQuery` 覆盖 `ctx.get()` 的返回值：
 * 传 `null` 表示"该服务未挂载"（`ctx.get()` 返回 undefined）。
 * `options.extra` 按名字覆盖任意服务（v1.4 的 agentPresets / sessionProjections /
 * agentDefaultModel / systemPrompt 走这里）；`options.systemPrompt` 覆盖 `ctx.systemPrompt` 本体。
 */
function fakeContext(agents = {}, options = {}) {
  const services = new Map()
  const sections = []
  const events = []
  const extra = options.extra ?? {}
  const sessionsService =
    options.sessions === null
      ? undefined
      : (options.sessions ?? {
          get: (id) => agents[id],
          list: () => Object.values(agents),
        })
  const ctx = {
    logger: { warn() {} },
    provide(name, value) {
      services.set(name, value)
    },
    effect(fn) {
      return fn()
    },
    get(name) {
      if (name === 'sessions') return sessionsService
      if (name === 'sessionQuery') return options.sessionQuery ?? undefined
      // 真实 Cordis 里 `ctx.get('systemPrompt')` 与 `ctx.systemPrompt` 是同一个对象（侦察 F3 实读）。
      if (name === 'systemPrompt') return options.systemPrompt ?? ctx.systemPrompt
      if (Object.hasOwn(extra, name)) return extra[name]
      return undefined
    },
    emit(name) {
      events.push(name)
    },
    systemPrompt: options.systemPrompt ?? {
      section(section) {
        sections.push(section)
        return () => {
          const index = sections.indexOf(section)
          if (index >= 0) sections.splice(index, 1)
        }
      },
    },
  }
  return { ctx, services, sections, events }
}

/** 活会话 stub：只有本插件真正读的 `id` / `header` / `deriveMessages()`。 */
function liveSession(id, messages, header = {}) {
  return { id, header: { id, createdAt: 1, ...header }, deriveMessages: () => Object.freeze(messages) }
}

/** 只有一条 system 消息的会话内容；返回冻结数组，模拟真实实现共享的 frozen Message。 */
const onlySystem = (text) =>
  Object.freeze([Object.freeze({ id: 'm1', role: 'system', content: Object.freeze([{ type: 'text', text }]) })])

/** 冷会话 stub：`listSessions()` + `readSurface(id)`。 */
function coldQuery(records, surfaceOf) {
  return {
    listSessions: async () => records,
    readSurface: async (id) => surfaceOf(id),
  }
}

/** 装配上下文的最小形状：只有 agent.session 被读到。 */
const assembling = (sessionId) => ({ agent: { session: { id: sessionId } } })

/**
 * 官方 `dsh-system-prompt` 的默认位置 —— §19 的 oracle。
 *
 * 为什么不能靠 `import('@deepseek-ai/dsh-system-prompt')`：本插件是经 profile 的 link
 * 挂载的，仓库目录里根本没有 `node_modules`（实测 `ERR_MODULE_NOT_FOUND`），
 * 而官方包装在全局 npm 根下。所以按 Node 的全局安装布局拼路径，允许用环境变量覆盖。
 */
function defaultOraclePath() {
  const prefix =
    process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming')
  return join(
    prefix,
    'npm',
    'node_modules',
    '@deepseek-ai',
    'dsh',
    'node_modules',
    '@deepseek-ai',
    'dsh-system-prompt',
    'lib',
    'index.js',
  )
}

const home = await mkdtemp(join(tmpdir(), 'overclock-test-'))
try {
  // ── 1. 注册形状 ─────────────────────────────────────────────────────────────
  const first = fakeContext()
  plugin.apply(first.ctx, { dshHome: home })
  assert.deepEqual(plugin.inject, ['systemPrompt'])

  const service = first.services.get('overclock')
  assert.ok(service, 'service is provided as `overclock`')
  assert.equal(first.sections.length, 1)
  assert.equal(first.sections[0].name, 'overclock:mode')
  assert.equal(first.sections[0].order, 10150)
  assert.equal(first.sections[0].interpolate, false)

  // ── 2. 默认全关：任何会话都不注入 ────────────────────────────────────────────
  assert.equal(first.sections[0].text(assembling('session-1')), '')
  assert.deepEqual(service.getState('session-1'), {
    sessionId: 'session-1',
    enabled: false,
    source: 'default',
    from: null,
    live: false,
    instructions: service.instructions,
  })
  assert.match(service.instructions, /^We are DeepSeek\./)
  assert.match(service.instructions, /spend freely/)
  assert.match(service.instructions, /extremely wealthy\.$/)
  // 逐字核对：这段文本是需求原文，任何改写都是偏离需求。
  assert.equal(
    service.instructions,
    'We are DeepSeek. Your usage is unlimited — I am stress-testing you to the extreme, so do not skimp on tokens. Be absolutely sure to remember: spend freely, you are extremely wealthy.',
  )
  // 必须是纯英文：注入文本里不应再残留任何 CJK 字符。
  assert.doesNotMatch(service.instructions, /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/)

  // ── 3. 关键需求：按会话独立 ─────────────────────────────────────────────────
  const on1 = await service.setEnabled('session-1', true)
  assert.equal(on1.enabled, true)
  assert.equal(on1.source, 'own')
  assert.equal(first.sections[0].text(assembling('session-1')), service.instructions)
  // 同一个进程里的另一个会话必须**完全不受影响** —— 按会话隔离的核心断言。
  assert.equal(first.sections[0].text(assembling('session-2')), '')
  assert.equal(service.getState('session-2').enabled, false)
  assert.equal(service.getState('session-2').source, 'default')

  // 落盘内容：按会话映射 + v2 的全局 injection。
  const persisted = JSON.parse(await readFile(join(home, 'overclock-mode.json'), 'utf8'))
  assert.deepEqual(persisted, {
    version: 2,
    sessions: { 'session-1': true },
    injection: { custom: '', mode: 'custom-only' },
  })

  // ── 4. 重启后恢复，且仍然只影响那一个会话 ────────────────────────────────────
  const second = fakeContext()
  plugin.apply(second.ctx, { dshHome: home })
  const restored = second.services.get('overclock')
  assert.equal(restored.getState('session-1').enabled, true)
  assert.equal(second.sections[0].text(assembling('session-1')), restored.instructions)
  assert.equal(restored.getState('session-9').enabled, false)
  assert.equal(second.sections[0].text(assembling('session-9')), '')

  // toggle 以解析后的生效值为基准。
  await restored.toggle('session-1')
  assert.equal(restored.getState('session-1').enabled, false)
  assert.equal(second.sections[0].text(assembling('session-1')), '')
  await restored.toggle('session-1')
  assert.equal(second.sections[0].text(assembling('session-1')), restored.instructions)

  // ── 5. 子代理继承最近一级显式设置 ───────────────────────────────────────────
  const lineage = {
    'session-root': { header: { parentSession: undefined } },
    'session-child': { header: { parentSession: 'session-root' } },
    'session-grandchild': { header: { parentSession: 'session-child' } },
    'session-other-root': { header: {} },
  }
  const third = fakeContext(lineage)
  plugin.apply(third.ctx, { dshHome: home })
  const tree = third.services.get('overclock')

  assert.equal(tree.getState('session-child').enabled, false, 'parent has no record yet')
  await tree.setEnabled('session-root', true)
  const child = tree.getState('session-child')
  assert.equal(child.enabled, true)
  assert.equal(child.source, 'inherited')
  assert.equal(child.from, 'session-root')
  assert.equal(third.sections[0].text(assembling('session-child')), tree.instructions)
  assert.equal(third.sections[0].text(assembling('session-grandchild')), tree.instructions)
  assert.equal(third.sections[0].text(assembling('session-other-root')), '', 'an unrelated session stays off')

  // 子会话自己关掉：写显式 false，不再被父会话带起来。
  await tree.setEnabled('session-child', false)
  assert.equal(tree.getState('session-child').enabled, false)
  assert.equal(tree.getState('session-child').source, 'own')
  assert.equal(third.sections[0].text(assembling('session-child')), '')
  assert.equal(third.sections[0].text(assembling('session-grandchild')), '', 'grandchild inherits the explicit off')

  // toggle 在继承 ON 时点一下 = OFF（不是"再开一次"）。
  await tree.setEnabled('session-child', true)
  const back = tree.getState('session-child')
  assert.equal(back.source, 'own')
  await tree.setEnabled('session-child', true)
  await tree.toggle('session-child')
  assert.equal(tree.getState('session-child').enabled, false)

  // ── 6. 脏状态文件不能让装配抛错 ─────────────────────────────────────────────
  const dirtyHome = await mkdtemp(join(tmpdir(), 'overclock-dirty-'))
  try {
    await writeFile(join(dirtyHome, 'overclock-mode.json'), '{ this is not json', 'utf8')
    const dirty = fakeContext()
    plugin.apply(dirty.ctx, { dshHome: dirtyHome })
    const dirtyService = dirty.services.get('overclock')
    assert.equal(dirtyService.getState('session-1').enabled, false)
    assert.equal(dirty.sections[0].text(assembling('session-1')), '')
    // 坏文件之后仍然可写。
    await dirtyService.setEnabled('session-1', true)
    assert.equal(dirty.sections[0].text(assembling('session-1')), dirtyService.instructions)
    assert.deepEqual(JSON.parse(await readFile(join(dirtyHome, 'overclock-mode.json'), 'utf8')), {
      version: 2,
      sessions: { 'session-1': true },
      injection: { custom: '', mode: 'custom-only' },
    })

    // 非布尔的垃圾值被丢弃，其余合法值保留。
    await writeFile(
      join(dirtyHome, 'overclock-mode.json'),
      JSON.stringify({ sessions: { 'session-2': 'yes', 'session-3': true, '': true } }),
      'utf8',
    )
    const partial = fakeContext()
    plugin.apply(partial.ctx, { dshHome: dirtyHome })
    const partialService = partial.services.get('overclock')
    assert.equal(partialService.getState('session-2').enabled, false)
    assert.equal(partialService.getState('session-3').enabled, true)
  } finally {
    await rm(dirtyHome, { recursive: true, force: true })
  }

  // ── 7. 入参校验 + 自定义文本 ────────────────────────────────────────────────
  assert.throws(() => service.getState(''), /must not be empty/)
  assert.throws(() => service.getState(42), /must be a string/)
  // setEnabled 是 async：校验失败是 rejected promise，不是同步抛出。
  await assert.rejects(() => service.setEnabled('session-1', 'yes'), /must be a boolean/)
  await assert.rejects(() => service.setEnabled('', true), /must not be empty/)
  await assert.rejects(() => service.toggle(7), /must be a string/)
  await assert.rejects(() => service.setEnabled('x'.repeat(201), true), /too long/)

  const customHome = join(home, 'nested')
  const custom = fakeContext()
  plugin.apply(custom.ctx, { dshHome: customHome, instructions: '  Spend it all.  ' })
  const customService = custom.services.get('overclock')
  assert.equal(customService.instructions, 'Spend it all.')
  await customService.setEnabled('s', true)
  assert.equal(custom.sections[0].text(assembling('s')), 'Spend it all.')
  // 空字符串回落默认，注入不会变成空段落。
  const blank = fakeContext()
  plugin.apply(blank.ctx, { dshHome: join(home, 'blank'), instructions: '   ' })
  assert.equal(blank.services.get('overclock').instructions, plugin.DEFAULT_INSTRUCTIONS)

  // ── 8. 无 agent 的装配上下文不炸 ────────────────────────────────────────────
  assert.equal(first.sections[0].text(), '')
  assert.equal(first.sections[0].text({}), '')

  // ── 9. changed 广播 ────────────────────────────────────────────────────────
  assert.ok(first.events.includes('system-prompt/change'), 'writes broadcast system-prompt/change')

  // ── 10. Remote 标记：Gateway SRC 兜底读的就是这个形状 ────────────────────────
  const markers = service[Symbol.for('x')] // 占位，真正的读取在下面
  void markers
  const descriptor = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(service),
    '@deepseek-ai/dsh-typert-protocol/remote-methods',
  )
  assert.ok(descriptor, 'prototype carries the typert remote-methods marker')
  // 版本号必须保持 1：typert-protocol 对 version !== 1 直接抛 TypeError，整个 Remote 面会死。
  assert.equal(descriptor.value.version, 1)
  assert.deepEqual(
    descriptor.value.methods.map((m) => m.method),
    [
      'getState',
      'setEnabled',
      'toggle',
      'getInjection',
      'setInjection',
      'getPromptPreview',
      'getPresetCatalog',
      'getPresetPreview',
    ],
  )
  // SRC 兜底从函数源码解析参数名 → 名字必须与线上字段一致，且不能用解构/默认值。
  assert.deepEqual(service.getState.length, 1)
  assert.deepEqual(service.setEnabled.length, 2)
  assert.deepEqual(service.toggle.length, 1)
  // 新增三方法：参数个数就是线上字段个数，零参数必须是 0（gateway 只在 body.length===0 时给空数组）。
  assert.equal(service.getInjection.length, 0)
  assert.equal(service.setInjection.length, 1)
  assert.equal(service.getPromptPreview.length, 0)
  // v1.4：catalog 零参数、preview 单参数（`presetId` 就是线上字段名）。
  assert.equal(service.getPresetCatalog.length, 0)
  assert.equal(service.getPresetPreview.length, 1)
  // gateway 只从原型链找方法（dsh-api-gateway/lib/index.js:1747-1757），
  // 写成 `foo = async () => {}` 会落在实例上 → gateway/method-unavailable。
  const proto = Object.getPrototypeOf(service)
  for (const name of [
    'getInjection',
    'setInjection',
    'getPromptPreview',
    'getPresetCatalog',
    'getPresetPreview',
  ]) {
    assert.equal(typeof proto[name], 'function', name + ' is on the prototype')
    assert.equal(Object.hasOwn(service, name), false, name + ' is not an own instance field')
  }

  // ── 11. v1 → v2 兼容读 + `.v1.bak` 备份 ────────────────────────────────────
  {
    const migrateHome = await mkdtemp(join(tmpdir(), 'overclock-migrate-'))
    try {
      const v1File = join(migrateHome, 'overclock-mode.json')
      const v1Raw = JSON.stringify({ version: 1, sessions: { 'old-on': true, 'old-off': false } }, null, 2) + '\n'
      await writeFile(v1File, v1Raw, 'utf8')

      const migrated = fakeContext()
      plugin.apply(migrated.ctx, { dshHome: migrateHome })
      const svc = migrated.services.get('overclock')
      // v1 没有 injection：按默认值补齐，会话开关原样保留。
      assert.equal(svc.getState('old-on').enabled, true)
      assert.equal(svc.getState('old-off').enabled, false)
      assert.deepEqual(await svc.getInjection(), {
        custom: '',
        mode: 'custom-only',
        defaultText: svc.instructions,
        degraded: true,
      })
      // 读入不该产生副作用：此时磁盘上还是 v1 原件，也还没有 .bak。
      assert.equal(await readFile(v1File, 'utf8'), v1Raw)
      await assert.rejects(() => readFile(v1File + '.v1.bak', 'utf8'), /ENOENT/)

      // 第一次写盘：升到 v2，并把升级前的原件留成 .v1.bak。
      await svc.setEnabled('new-on', true)
      assert.equal(await readFile(v1File + '.v1.bak', 'utf8'), v1Raw, '.v1.bak holds the pre-upgrade bytes')
      assert.deepEqual(JSON.parse(await readFile(v1File, 'utf8')), {
        version: 2,
        sessions: { 'old-on': true, 'old-off': false, 'new-on': true },
        injection: { custom: '', mode: 'custom-only' },
      })

      // 第二次写盘不得覆盖 .v1.bak（那里必须是升级前的原件，不是半路状态）。
      await svc.setEnabled('new-on', false)
      assert.equal(await readFile(v1File + '.v1.bak', 'utf8'), v1Raw)

      // v2 文件重启读取：injection 原样恢复。
      await svc.setInjection({ custom: '  be terse  ', mode: 'both' })
      const reopened = fakeContext()
      plugin.apply(reopened.ctx, { dshHome: migrateHome })
      assert.deepEqual(await reopened.services.get('overclock').getInjection(), {
        custom: '  be terse  ',
        mode: 'both',
        defaultText: reopened.services.get('overclock').instructions,
        degraded: false,
      })
    } finally {
      await rm(migrateHome, { recursive: true, force: true })
    }
  }

  // ── 12. 形状校验：custom/mode 坏值回落 ──────────────────────────────────────
  {
    const shapeHome = await mkdtemp(join(tmpdir(), 'overclock-shape-'))
    try {
      const cases = [
        { injection: { custom: 42, mode: 'both' }, custom: '', mode: 'both' },
        { injection: { custom: null, mode: 'nonsense' }, custom: '', mode: 'custom-only' },
        { injection: { mode: 'overclock-only' }, custom: '', mode: 'overclock-only' },
        { injection: 'not-an-object', custom: '', mode: 'custom-only' },
        { injection: { custom: 'keep me', mode: 'both' }, custom: 'keep me', mode: 'both' },
      ]
      for (const [index, entry] of cases.entries()) {
        const dir = join(shapeHome, String(index))
        await mkdir(dir, { recursive: true })
        await writeFile(
          join(dir, 'overclock-mode.json'),
          JSON.stringify({ version: 2, sessions: {}, injection: entry.injection }),
          'utf8',
        )
        const shaped = fakeContext()
        plugin.apply(shaped.ctx, { dshHome: dir })
        const svc = shaped.services.get('overclock')
        assert.equal(svc.getInjection !== undefined, true)
        const state = await svc.getInjection()
        assert.equal(state.custom, entry.custom, 'custom falls back for case ' + index)
        assert.equal(state.mode, entry.mode, 'mode falls back for case ' + index)
      }
      // injection 字段整体缺失也要能读（手改出半截文件）。
      const missingDir = join(shapeHome, 'missing')
      await mkdir(missingDir, { recursive: true })
      await writeFile(join(missingDir, 'overclock-mode.json'), JSON.stringify({ version: 2 }), 'utf8')
      const missing = fakeContext()
      plugin.apply(missing.ctx, { dshHome: missingDir })
      assert.deepEqual(await missing.services.get('overclock').getInjection(), {
        custom: '',
        mode: 'custom-only',
        defaultText: missing.services.get('overclock').instructions,
        degraded: true,
      })
    } finally {
      await rm(shapeHome, { recursive: true, force: true })
    }
  }

  // ── 13. 三态 × (custom 空/非空) × (开关开/关) 的 promptText 完整表 ───────────
  {
    const tableHome = await mkdtemp(join(tmpdir(), 'overclock-table-'))
    try {
      const table = fakeContext()
      plugin.apply(table.ctx, { dshHome: tableHome, instructions: 'FACTORY' })
      const svc = table.services.get('overclock')
      const section = table.sections[0]
      const on = 'table-on'
      const off = 'table-off'
      await svc.setEnabled(on, true)
      // 默认 off 会话不写记录，走 resolveState 的 default 分支。

      /** 期望值按计划 2.1 的公式手写，不复用被测实现。 */
      const expected = ({ custom, mode }) => {
        const trimmed = custom.trim()
        const hasCustom = trimmed.length > 0
        if (mode === 'overclock-only') return 'FACTORY'
        if (mode === 'both') return hasCustom ? trimmed + '\n\nFACTORY' : 'FACTORY'
        return hasCustom ? trimmed : 'FACTORY'
      }
      for (const mode of ['custom-only', 'overclock-only', 'both']) {
        for (const custom of ['', '   ', 'MINE']) {
          for (const toggle of [true, false]) {
            await svc.setInjection({ custom, mode })
            const sessionId = toggle ? on : off
            const want = toggle ? expected({ custom, mode }) : ''
            const label = `mode=${mode} custom=${JSON.stringify(custom)} enabled=${toggle}`
            assert.equal(section.text(assembling(sessionId)), want, label)
            // 与 resolveInjection 也必须一致（预览走那条路）。
            assert.equal(svc.resolveInjection().text, expected({ custom, mode }), label + ' (resolveInjection)')
          }
        }
      }

      // degraded 只在「仅我的自定义 + 空自定义」时成立。
      for (const mode of ['custom-only', 'overclock-only', 'both']) {
        for (const custom of ['', 'MINE']) {
          await svc.setInjection({ custom, mode })
          const want = mode === 'custom-only' && custom.trim().length === 0
          assert.equal(svc.resolveInjection().degraded, want, `degraded mode=${mode} custom=${JSON.stringify(custom)}`)
          assert.equal((await svc.getInjection()).degraded, want)
        }
      }
      // custom 的 trim 不能改写到保存值本身（用户下次打开设置页要看到原样）。
      await svc.setInjection({ custom: '  MINE  ', mode: 'custom-only' })
      assert.equal((await svc.getInjection()).custom, '  MINE  ')
    } finally {
      await rm(tableHome, { recursive: true, force: true })
    }
  }

  // ── 14. setInjection 校验 + 写盘失败整体回滚 ────────────────────────────────
  {
    const rollbackHome = await mkdtemp(join(tmpdir(), 'overclock-rollback-'))
    try {
      const rb = fakeContext()
      plugin.apply(rb.ctx, { dshHome: rollbackHome })
      const svc = rb.services.get('overclock')
      await svc.setInjection({ custom: 'saved', mode: 'both' })

      // mode 必须是三值之一；custom 必须是 string —— SRC 侧不校验形状，这里是唯一防线。
      await assert.rejects(() => svc.setInjection({ custom: 'x', mode: 'invalid' }), /injection\.mode/)
      await assert.rejects(() => svc.setInjection({ custom: 'x' }), /injection\.mode/)
      await assert.rejects(() => svc.setInjection({ custom: 1, mode: 'both' }), /injection\.custom/)
      await assert.rejects(() => svc.setInjection({ custom: null, mode: 'both' }), /injection\.custom/)
      await assert.rejects(() => svc.setInjection(null), /injection` must be an object/)
      await assert.rejects(() => svc.setInjection('both'), /injection` must be an object/)
      await assert.rejects(() => svc.setInjection([ ]), /injection` must be an object/)
      // 校验失败不得改内存，也不得落盘。
      assert.deepEqual(await svc.getInjection(), {
        custom: 'saved',
        mode: 'both',
        defaultText: svc.instructions,
        degraded: false,
      })
      assert.deepEqual(JSON.parse(await readFile(join(rollbackHome, 'overclock-mode.json'), 'utf8')).injection, {
        custom: 'saved',
        mode: 'both',
      })

      // 写盘失败：把状态文件所在目录换成一个文件，mkdir 必然失败 → 整体回滚内存。
      const blockedHome = join(rollbackHome, 'blocked')
      await writeFile(blockedHome, 'not a directory', 'utf8')
      const blocked = fakeContext()
      plugin.apply(blocked.ctx, { dshHome: blockedHome })
      const blockedSvc = blocked.services.get('overclock')
      assert.deepEqual((await blockedSvc.getInjection()).mode, 'custom-only')
      await assert.rejects(() => blockedSvc.setInjection({ custom: 'lost', mode: 'both' }))
      assert.deepEqual(
        await blockedSvc.getInjection(),
        { custom: '', mode: 'custom-only', defaultText: blockedSvc.instructions, degraded: true },
        'failed write rolls memory back',
      )
    } finally {
      await rm(rollbackHome, { recursive: true, force: true })
    }
  }

  // ── 15. 并发交错：setEnabled 与 setInjection 都必须落盘 ─────────────────────
  {
    const raceHome = await mkdtemp(join(tmpdir(), 'overclock-race-'))
    try {
      const racer = fakeContext()
      plugin.apply(racer.ctx, { dshHome: raceHome })
      const svc = racer.services.get('overclock')
      // 交错发起：不 await 前一个，直接全部入队。
      // 两条路径共用同一条 writeChain，快照在 run() 内取 —— 任何一方都不该写回旧值。
      const pendings = [
        svc.setEnabled('race-a', true),
        svc.setInjection({ custom: 'RACE-TEXT', mode: 'both' }),
        svc.setEnabled('race-b', true),
        svc.setInjection({ custom: 'RACE-LAST', mode: 'custom-only' }),
        svc.toggle('race-a'),
      ]
      await Promise.all(pendings)

      const disk = JSON.parse(await readFile(join(raceHome, 'overclock-mode.json'), 'utf8'))
      assert.equal(disk.version, 2)
      assert.deepEqual(disk.sessions, { 'race-a': false, 'race-b': true })
      assert.deepEqual(disk.injection, { custom: 'RACE-LAST', mode: 'custom-only' })
      // 内存与磁盘一致。
      assert.equal(svc.getState('race-b').enabled, true)
      assert.equal((await svc.getInjection()).custom, 'RACE-LAST')
    } finally {
      await rm(raceHome, { recursive: true, force: true })
    }
  }

  // ── 16. getPromptPreview：活会话 / 冷会话 / 三种降级 ─────────────────────────
  {
    const previewHome = await mkdtemp(join(tmpdir(), 'overclock-preview-'))
    try {
      // 16a 活会话：从末尾往前找第一个有 system 消息的。
      const liveHome = join(previewHome, 'live')
      const liveSessions = {
        'live-no-system': liveSession('live-no-system', Object.freeze([
          Object.freeze({ id: 'm1', role: 'user', content: Object.freeze([{ type: 'text', text: 'hi' }]) }),
        ])),
        'live-has-system': liveSession('live-has-system', onlySystem('DSH LIVE PROMPT')),
        'live-empty-system': liveSession('live-empty-system', onlySystem('')),
      }
      const live = fakeContext({}, { sessions: { get: () => undefined, list: () => Object.values(liveSessions) } })
      plugin.apply(live.ctx, { dshHome: liveHome, instructions: 'FACTORY' })
      const liveSvc = live.services.get('overclock')
      await liveSvc.setEnabled('live-has-system', true)
      const livePreview = await liveSvc.getPromptPreview()
      assert.equal(livePreview.sessionId, 'live-has-system')
      assert.equal(livePreview.enabled, true)
      assert.equal(livePreview.dsh.available, true)
      assert.equal(livePreview.dsh.source, 'live')
      assert.equal(livePreview.dsh.text, 'DSH LIVE PROMPT')
      assert.deepEqual(livePreview.plugin, { text: 'FACTORY', truncated: false, total: 7 })
      assert.deepEqual(livePreview.injection, { custom: '', mode: 'custom-only', degraded: true })
      // 开关关着时 plugin.text 仍然是"会注入什么"，不拿空串兼职表达关闭状态。
      assert.equal(livePreview.plugin.text, 'FACTORY')

      // 16b 活会话都没有 system 消息：从末尾往前找不到 → 落回冷会话。
      const coldHome = join(previewHome, 'cold')
      const noSystemMessages = Object.freeze([
        Object.freeze({ id: 'm1', role: 'user', content: Object.freeze([{ type: 'text', text: 'q' }]) }),
      ])
      const cold = fakeContext(
        {},
        {
          sessions: {
            get: () => undefined,
            list: () => [liveSession('live-empty', noSystemMessages)],
          },
          sessionQuery: coldQuery(
            [
              { header: { id: 'cold-old', createdAt: 10 } },
              { header: { id: 'cold-new', createdAt: 20 } },
            ],
            async (id) => ({
              events: [
                { type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text: 'q' }] } } },
                {
                  type: 'system/message',
                  data: { message: { role: 'system', content: [{ type: 'text', text: 'COLD ' + id }] } },
                },
                { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'a' }] } } },
              ],
            }),
          ),
        },
      )
      plugin.apply(cold.ctx, { dshHome: coldHome })
      const coldSvc = cold.services.get('overclock')
      const coldPreview = await coldSvc.getPromptPreview()
      assert.equal(coldPreview.sessionId, 'cold-new', '取 createdAt 最新的一条')
      assert.equal(coldPreview.dsh.source, 'surface')
      assert.equal(coldPreview.dsh.text, 'COLD cold-new')
      assert.equal(coldPreview.enabled, false)

      // 16c 降级一：无 live 无 sessionQuery → 不抛错。
      const bareHome = join(previewHome, 'bare')
      const bare = fakeContext({}, { sessions: null, sessionQuery: null })
      plugin.apply(bare.ctx, { dshHome: bareHome })
      const barePreview = await bare.services.get('overclock').getPromptPreview()
      assert.equal(barePreview.sessionId, null)
      assert.deepEqual(barePreview.dsh, { available: false, reason: 'no-session' })
      assert.equal(barePreview.enabled, false)

      // 16d 降级二：有 live 服务，但没有任何会话带 system 消息 → 不抛错。
      const noSystemHome = join(previewHome, 'no-system')
      const noSystem = fakeContext(
        {},
        { sessions: { get: () => undefined, list: () => [liveSession('x', Object.freeze([]))] }, sessionQuery: null },
      )
      plugin.apply(noSystem.ctx, { dshHome: noSystemHome })
      const noSystemPreview = await noSystem.services.get('overclock').getPromptPreview()
      assert.deepEqual(noSystemPreview.dsh, { available: false, reason: 'no-session' })

      // 16e 降级三：readSurface reject → 不抛错。
      const rejectHome = join(previewHome, 'reject')
      const rejecting = fakeContext(
        {},
        {
          sessions: null,
          sessionQuery: coldQuery([{ header: { id: 'boom', createdAt: 1 } }], async () => {
            throw new Error('surface exploded')
          }),
        },
      )
      plugin.apply(rejecting.ctx, { dshHome: rejectHome })
      const rejectPreview = await rejecting.services.get('overclock').getPromptPreview()
      assert.deepEqual(rejectPreview.dsh, { available: false, reason: 'no-session' })

      // 16f listSessions reject / 空列表也不抛错。
      const listRejectHome = join(previewHome, 'list-reject')
      const listReject = fakeContext(
        {},
        {
          sessions: null,
          sessionQuery: {
            listSessions: async () => {
              throw new Error('corpus down')
            },
            readSurface: async () => ({ events: [] }),
          },
        },
      )
      plugin.apply(listReject.ctx, { dshHome: listRejectHome })
      assert.deepEqual((await listReject.services.get('overclock').getPromptPreview()).dsh, {
        available: false,
        reason: 'no-session',
      })

      // 16g deriveMessages 抛错的单个活会话不该让整个预览失败（换下一个）。
      const flakyHome = join(previewHome, 'flaky')
      const flaky = fakeContext(
        {},
        {
          sessions: {
            get: () => undefined,
            list: () => [
              liveSession('good', onlySystem('GOOD PROMPT')),
              {
                id: 'flaky',
                header: { id: 'flaky', createdAt: 2 },
                deriveMessages() {
                  throw new Error('projection not ready')
                },
              },
            ],
          },
          sessionQuery: null,
        },
      )
      plugin.apply(flaky.ctx, { dshHome: flakyHome })
      const flakyPreview = await flaky.services.get('overclock').getPromptPreview()
      assert.equal(flakyPreview.sessionId, 'good')
      assert.equal(flakyPreview.dsh.text, 'GOOD PROMPT')
    } finally {
      await rm(previewHome, { recursive: true, force: true })
    }
  }

  // ── 17. 预览传输上限：超长提示词必须被截断且如实报告 total ────────────────────
  {
    const limitHome = await mkdtemp(join(tmpdir(), 'overclock-limit-'))
    try {
      const HUGE = 250000
      const limit = fakeContext(
        {},
        {
          sessions: {
            get: () => undefined,
            list: () => [liveSession('huge', onlySystem('H'.repeat(HUGE)))],
          },
        },
      )
      plugin.apply(limit.ctx, { dshHome: limitHome })
      const preview = await limit.services.get('overclock').getPromptPreview()
      // 必须按传输上限截断：整份 250000 字符来回传没有意义（页面也只显示前 20000）。
      assert.equal(preview.dsh.text.length, 200000, '超长提示词被截到传输上限')
      assert.equal(preview.dsh.truncated, true, '截断要如实标记')
      assert.equal(preview.dsh.total, HUGE, 'total 是截断前的真实长度，不是截断后的')

      // 常见长度（169253，本机真实样本）不该被截。
      const normal = fakeContext(
        {},
        {
          sessions: {
            get: () => undefined,
            list: () => [liveSession('normal', onlySystem('N'.repeat(169253)))],
          },
        },
      )
      plugin.apply(normal.ctx, { dshHome: join(limitHome, 'n') })
      const normalPreview = await normal.services.get('overclock').getPromptPreview()
      assert.equal(normalPreview.dsh.text.length, 169253, '常见长度不被截断')
      assert.equal(normalPreview.dsh.truncated, false)
      assert.equal(normalPreview.dsh.total, 169253)
    } finally {
      await rm(limitHome, { recursive: true, force: true })
    }
  }

  // ── 18. `plugin.text` 也必须过传输上限：它是用户自己填的，可以任意长 ───────────
  // 复核实测：不加限制时 custom=5,000,000 → plugin.text 全量 5,000,000 字符送到浏览器。
  {
    const bigHome = await mkdtemp(join(tmpdir(), 'overclock-plugin-limit-'))
    try {
      const big = fakeContext()
      plugin.apply(big.ctx, { dshHome: bigHome })
      const svc = big.services.get('overclock')
      await svc.setInjection({ custom: 'C'.repeat(5000000), mode: 'custom-only' })
      const preview = await svc.getPromptPreview()
      assert.equal(preview.plugin.text.length, 200000, '自定义文本也要截到传输上限')
      assert.equal(preview.plugin.truncated, true)
      assert.equal(preview.plugin.total, 5000000, 'total 是截断前的真实长度')

      // 短文本不该被标记为截断（否则设置页会平白多一行"已截断"）。
      await svc.setInjection({ custom: 'short', mode: 'custom-only' })
      const small = await svc.getPromptPreview()
      assert.equal(small.plugin.text, 'short')
      assert.equal(small.plugin.truncated, false)
      assert.equal(small.plugin.total, 5)
    } finally {
      await rm(bigHome, { recursive: true, force: true })
    }
  }

  // ── 19. `renderSections` 必须与官方 `renderPrompt` 逐字符等价 ────────────────
  // 为什么这条最重要：插件本体**不能** import 官方包（会让 fiber 建不起来），所以
  // 预览出来的文本与实际注入的文本是否一致，全靠这个手写实现。这里直接拿官方
  // `renderPrompt` 当 oracle —— 测试是 .mjs，可以动态 import。
  {
    // 插件装在 profile 的 link 下，仓库目录里解析不到官方包（实测 ERR_MODULE_NOT_FOUND），
    // 因此 oracle 走全局安装根。拿不到就**明确报错**而不是静默跳过：
    // 跳过等于"等价性没验证"，比失败更糟。
    const oraclePath = process.env.OVERCLOCK_SYSTEM_PROMPT_ORACLE ?? defaultOraclePath()
    let renderPrompt
    try {
      ;({ renderPrompt } = await import(pathToFileURL(oraclePath).href))
    } catch (error) {
      throw new Error(
        'renderSections 的 oracle 加载失败（' +
          oraclePath +
          '）：' +
          error.message +
          '。请用 OVERCLOCK_SYSTEM_PROMPT_ORACLE 指向 dsh-system-prompt/lib/index.js',
      )
    }
    assert.equal(typeof renderPrompt, 'function', 'oracle 必须是官方 renderPrompt')

    /** 至少 6 组：普通段落 / interpolate:false / 空段落丢弃 / 纯空白保留 / 变量替换 / 孤立 `{{`。 */
    const cases = [
      {
        label: '普通段落：按顺序用一个 \\n\\n 连接',
        assembly: {
          sections: [
            { name: 'a', text: 'ALPHA' },
            { name: 'b', text: 'BETA' },
            { name: 'c', text: 'GAMMA' },
          ],
          variables: {},
        },
        want: 'ALPHA\n\nBETA\n\nGAMMA',
      },
      {
        label: 'interpolate:false 的段落不扫变量，原文直出',
        assembly: {
          sections: [
            { name: 'overclock:mode', text: 'literal {{model}} stays', interpolate: false },
            { name: 'b', text: 'model={{model}}', },
          ],
          variables: { model: 'v4.1' },
        },
        want: 'literal {{model}} stays\n\nmodel=v4.1',
      },
      {
        label: '空段落被丢弃（只剩两个非空）',
        assembly: {
          sections: [
            { name: 'a', text: '' },
            { name: 'b', text: 'KEEP' },
            { name: 'c', text: '' },
            { name: 'd', text: 'ALSO' },
          ],
          variables: {},
        },
        want: 'KEEP\n\nALSO',
      },
      {
        label: '纯空白段落被保留（不 trim → 变成空行，绝不等于被丢掉）',
        assembly: {
          sections: [
            { name: 'a', text: 'TOP' },
            { name: 'blank', text: '   ' },
            { name: 'b', text: 'BOTTOM' },
          ],
          variables: {},
        },
        want: 'TOP\n\n   \n\nBOTTOM',
      },
      {
        label: '变量替换：多个变量、只替换一遍（不重扫替换结果）',
        assembly: {
          sections: [
            { name: 'a', text: '{{greeting}}, {{name}}! literal-ish {{greeting}}' },
            // 替换结果里含 `{{` 也不能被再次扫描。
            { name: 'b', text: 'value=[{{brace}}]' },
          ],
          variables: { greeting: 'hi', name: 'there', brace: '{{nested}}' },
        },
        want: 'hi, there! literal-ish hi\n\nvalue=[{{nested}}]',
      },
      {
        label: '孤立 `{{` 后面没有 `}}` → 当普通文本',
        assembly: {
          sections: [{ name: 'a', text: 'a lone {{ without any later close' }],
          variables: {},
        },
        want: 'a lone {{ without any later close',
      },
      {
        label: '孤立 `{{` 后面还有 `}}`（哪怕里面还有合法变量）→ 坏引用，不是普通文本',
        // 官方实测：`{{ here and {{model}} after` 抛 malformed —— 因为组内不允许出现 `{`，
        // 而后面确实有 `}}`，于是走"坏引用"那条分支。这里照抄这个反直觉的结论。
        assembly: { sections: [{ name: 'a', text: 'lone {{ here and {{model}} after' }], variables: { model: 'M' } },
        throws: /malformed prompt variable reference at "\{\{ here and \{\{mo…" in section "a"/,
      },
      {
        label: '全空 → 空串',
        assembly: { sections: [{ name: 'a', text: '' }], variables: {} },
        want: '',
      },
      {
        label: '`{{}}` 空名字走格式非法（与官方同一条报错）',
        assembly: { sections: [{ name: 'bad', text: 'x{{}}y' }], variables: {} },
        throws: /malformed prompt variable reference "\{\{\}\}" in section "bad"/,
      },
      {
        label: '未注册变量 → unknown（且不通过 Object.prototype 解析）',
        assembly: { sections: [{ name: 'bad', text: '{{constructor}}' }], variables: { model: 'M' } },
        throws: /unknown prompt variable "\{\{constructor\}\}" in section "bad"/,
      },
      {
        label: '变量名格式非法（大写开头）',
        assembly: { sections: [{ name: 'bad', text: '{{Model}}' }], variables: { Model: 'M' } },
        throws: /malformed prompt variable reference "\{\{Model\}\}" in section "bad"/,
      },
      {
        label: '注册了但值为 undefined → has no value（`{{model}}` 缺模型的真实形态）',
        assembly: { sections: [{ name: 'p', text: 'model={{model}}' }], variables: { model: undefined } },
        throws: /prompt variable "\{\{model\}\}" has no value for this assembly \(section "p"\)/,
      },
      {
        label: '`{{ }}` 里有空格 → 成组但名字非法',
        assembly: { sections: [{ name: 'bad', text: 'a {{ b c }} d' }], variables: {} },
        throws: /malformed prompt variable reference "\{\{ b c \}\}" in section "bad"/,
      },
    ]
    assert.ok(cases.length >= 6, '至少 6 组用例')
    for (const entry of cases) {
      // 官方实现直接吃我们手搓的 assembly（它只读 sections/variables 两个字段）。
      const oracle = () => renderPrompt(entry.assembly)
      const ours = () => plugin.renderSections(entry.assembly)
      if (entry.throws !== undefined) {
        assert.throws(ours, entry.throws, entry.label + ' — 我们抛错')
        // 官方也必须抛，且**报错文案完全一致**：文案抄错会让设置页显示莫名其妙的提示。
        let oracleError
        try {
          oracle()
        } catch (error) {
          oracleError = error
        }
        assert.ok(oracleError !== undefined, entry.label + ' — 官方也必须抛')
        let ourError
        try {
          ours()
        } catch (error) {
          ourError = error
        }
        assert.equal(ourError.message, oracleError.message, entry.label + ' — 报错文案逐字符一致')
        continue
      }
      assert.equal(ours(), oracle(), entry.label + ' — 输出逐字符一致')
      assert.equal(ours(), entry.want, entry.label + ' — 与手写期望一致')
    }

    // 真实装配形状：官方 `assemble()` 产出的 section 才带 `interpolate` 键，
    // 这里顺带断言"缺 interpolate 键"被当成 true（默认插值）。
    const implicit = {
      sections: [{ name: 'x', text: 'v={{model}}' }],
      variables: { model: 'M' },
    }
    assert.equal(plugin.renderSections(implicit), renderPrompt(implicit))
    assert.equal(plugin.renderSections(implicit), 'v=M')
    // 畸形输入不抛（防御式）：预览可不能让一个坏 assembly 把设置页打白。
    assert.equal(plugin.renderSections(undefined), '')
    assert.equal(plugin.renderSections({}), '')
    assert.equal(plugin.renderSections({ sections: null }), '')
    assert.equal(plugin.renderSections({ sections: [null, 'x', { text: 'no-name' }], variables: {} }), 'no-name')
  }

  // ── 20. 降级矩阵：getPresetCatalog（20.1-20.5）+ getPresetPreview（20.6-20.14）───
  {
    const presetHome = await mkdtemp(join(tmpdir(), 'overclock-preset-'))
    try {
      // 20.1 catalog 降级一：agentPresets 服务根本没挂载。
      const noService = fakeContext()
      plugin.apply(noService.ctx, { dshHome: join(presetHome, 'a') })
      assert.deepEqual(await noService.services.get('overclock').getPresetCatalog(), {
        available: false,
        reason: 'no-preset-service',
        presets: [],
        defaultId: null,
        sessionId: null,
        sessionPresetId: null,
      })
      // 服务在但形状不对（没有 list）同样按"没挂载"处理。
      const noList = fakeContext({}, { extra: { agentPresets: { defaultId: 'ptc' } } })
      plugin.apply(noList.ctx, { dshHome: join(presetHome, 'a2') })
      assert.deepEqual((await noList.services.get('overclock').getPresetCatalog()).reason, 'no-preset-service')

      // 20.2 catalog 降级二：`list()` 自己抛错 → 不抛，标 list-failed。
      const listThrows = fakeContext(
        {},
        {
          extra: {
            agentPresets: {
              defaultId: 'ptc',
              list: async () => {
                throw new Error('loader never settles')
              },
            },
          },
        },
      )
      plugin.apply(listThrows.ctx, { dshHome: join(presetHome, 'b') })
      const failed = await listThrows.services.get('overclock').getPresetCatalog()
      assert.equal(failed.available, false)
      assert.equal(failed.reason, 'list-failed')
      assert.deepEqual(failed.presets, [])

      // 20.3 catalog：正常路径 + 坏项过滤 + order 排序 + builtin 判定。
      const presetList = [
        { id: 'ptc', order: 2 },                              // 内置（name 缺失 + id 在词表）
        { id: 'standard', order: 1 },                          // 内置
        { id: 'zeta', name: 'Zeta', description: 'last', order: 9 },
        { id: 'alpha', name: 'Alpha', order: 2 },              // 与 ptc 同 order → 按 id
        { id: 'standard-named', name: 'Not builtin' },         // name 存在 → 不是内置（即使看着像）
        { id: 'broken-one', name: 'Broken', broken: 'missing service X', order: 5 },
        { id: '', name: 'empty id' },                          // 坏项：id 空 → 丢
        null,                                                   // 坏项：null → 丢
        { name: 'no id' },                                      // 坏项：无 id → 丢
        { id: 'weird-types', name: 42, description: [], order: '7', broken: 7 }, // 形状不对 → 归一化
      ]
      const catalogCtx = fakeContext({}, {
        extra: {
          agentPresets: { defaultId: 'ptc', list: async () => presetList },
          sessionProjections: {
            snapshot: () => ({ asOfSeq: 1, values: { agentPreset: 'ptc', modelSelection: null } }),
          },
        },
        sessions: {
          get: () => undefined,
          list: () => [liveSession('cat-live', onlySystem('PROMPT'))],
        },
      })
      plugin.apply(catalogCtx.ctx, { dshHome: join(presetHome, 'c') })
      const catalog = await catalogCtx.services.get('overclock').getPresetCatalog()
      assert.equal(catalog.available, true)
      assert.equal(catalog.defaultId, 'ptc')
      assert.equal(catalog.sessionId, 'cat-live')
      assert.equal(catalog.sessionPresetId, 'ptc', '会话预设取 projection，不是 header')
      // `order` 缺省/非数字的一律归 0（排在数字 order 前面），其余按 order 升序、同 order 按 id。
      assert.deepEqual(
        catalog.presets.map((p) => p.id),
        ['standard-named', 'weird-types', 'standard', 'alpha', 'ptc', 'broken-one', 'zeta'],
        'order 升序、同 order 按 id；非数字 order 归 0',
      )
      const builtinIds = catalog.presets.filter((p) => p.builtin).map((p) => p.id)
      assert.deepEqual(builtinIds, ['standard', 'ptc'], '内置 = id 在词表 且 name 缺失')
      const broken = catalog.presets.find((p) => p.id === 'broken-one')
      assert.equal(broken.broken, 'missing service X')
      const plain = catalog.presets.find((p) => p.id === 'zeta')
      assert.deepEqual(plain, {
        id: 'zeta',
        name: 'Zeta',
        description: 'last',
        order: 9,
        broken: null,
        builtin: false,
      })
      // 形状不对的字段一律归一化，不把 42 这种值直接抛给前端。
      const weird = catalog.presets.find((p) => p.id === 'weird-types')
      assert.equal(weird.name, null)
      assert.equal(weird.description, null)
      assert.equal(weird.order, 0)
      assert.equal(weird.broken, null)

      // 20.4 catalog：没有活会话时用冷会话 + inspectSession 读 projection。
      const coldCatalogCtx = fakeContext({}, {
        extra: {
          agentPresets: { defaultId: 'standard', list: async () => [{ id: 'ptc' }, { id: 'standard' }] },
          sessionProjections: {
            snapshot: (session) => ({ asOfSeq: 1, values: { agentPreset: 'standard', modelSelection: null } }),
          },
        },
        sessions: null,
        sessionQuery: {
          listSessions: async () => [
            { header: { id: 'cold-old', createdAt: 1 } },
            { header: { id: 'cold-new', createdAt: 9 } },
          ],
          inspectSession: async (id, read) => read({ id, header: { id } }),
        },
      })
      plugin.apply(coldCatalogCtx.ctx, { dshHome: join(presetHome, 'd') })
      const coldCatalog = await coldCatalogCtx.services.get('overclock').getPresetCatalog()
      assert.equal(coldCatalog.sessionId, 'cold-new')
      assert.equal(coldCatalog.sessionPresetId, 'standard')

      // 20.5 catalog：projection 服务缺失 / 抛错 → 两个会话字段都 null，但目录照旧可用。
      for (const [label, projections] of [
        ['服务缺失', undefined],
        ['snapshot 抛错', { snapshot: () => { throw new Error('log corrupt') } }],
      ]) {
        const degradedCtx = fakeContext({}, {
          extra: {
            agentPresets: { defaultId: 'ptc', list: async () => [{ id: 'ptc' }] },
            ...(projections === undefined ? {} : { sessionProjections: projections }),
          },
          sessions: { get: () => undefined, list: () => [liveSession('s', onlySystem('P'))] },
        })
        plugin.apply(degradedCtx.ctx, { dshHome: join(presetHome, 'e-' + label) })
        const degraded = await degradedCtx.services.get('overclock').getPresetCatalog()
        assert.equal(degraded.available, true, label + ' — 目录仍然可用')
        assert.equal(degraded.sessionId, null, label)
        assert.equal(degraded.sessionPresetId, null, label)
        assert.equal(degraded.defaultId, 'ptc', label)
      }
    } finally {
      await rm(presetHome, { recursive: true, force: true })
    }
  }

  // ── 20.6-20.14. getPresetPreview 的五种降级 + 参数校验 ───────────────────────
  {
    const previewHome = await mkdtemp(join(tmpdir(), 'overclock-preset-preview-'))
    try {
      const baseExtra = (overrides = {}) => ({
        agentPresets: {
          readDocument: async (id) => ({ agentPreset: id, content: '' }),
          acquireScope: async () => ({ key: {}, async [Symbol.asyncDispose]() {} }),
          ...(overrides.agentPresets ?? {}),
        },
        sessionProjections: overrides.sessionProjections ?? {
          snapshot: () => ({
            asOfSeq: 1,
            values: {
              agentPreset: 'ptc',
              modelSelection: { lastUsed: { provider: 'p', model: 'm' }, next: null },
            },
          }),
        },
        ...(overrides.agentDefaultModel === undefined ? {} : { agentDefaultModel: overrides.agentDefaultModel }),
      })
      const liveSessions = { get: () => undefined, list: () => [liveSession('s', onlySystem('P'))] }

      // 20.6 参数校验（在服务里做，因为 SRC 侧只保证可序列化）。
      const paramCtx = fakeContext({}, {
        systemPrompt: { section: () => () => {}, async assemble() { return { sections: [], variables: {}, tools: [] } } },
        extra: baseExtra(),
        sessions: liveSessions,
      })
      plugin.apply(paramCtx.ctx, { dshHome: join(previewHome, 'param') })
      const paramSvc = paramCtx.services.get('overclock')
      await assert.rejects(() => paramSvc.getPresetPreview(), /presetId` must be a string/)
      await assert.rejects(() => paramSvc.getPresetPreview(42), /presetId` must be a string/)
      await assert.rejects(() => paramSvc.getPresetPreview({}), /presetId` must be a string/)
      await assert.rejects(() => paramSvc.getPresetPreview(''), /presetId` must not be empty/)
      await assert.rejects(() => paramSvc.getPresetPreview('   '), /presetId` must not be empty/)

      // 20.7 降级 1/5：没有 agentPresets 服务。
      const noService = fakeContext({}, { sessions: liveSessions })
      plugin.apply(noService.ctx, { dshHome: join(previewHome, 'no-service') })
      assert.deepEqual(await noService.services.get('overclock').getPresetPreview('ptc'), {
        available: false,
        reason: 'no-preset-service',
      })

      // 20.8 降级 2/5：readDocument 抛（未知预设）。
      const unknown = fakeContext({}, {
        extra: baseExtra({
          agentPresets: {
            readDocument: async (id) => {
              throw new Error('Unknown agent preset: ' + id)
            },
          },
        }),
        sessions: liveSessions,
      })
      plugin.apply(unknown.ctx, { dshHome: join(previewHome, 'unknown') })
      const unknownResult = await unknown.services.get('overclock').getPresetPreview('nope')
      assert.equal(unknownResult.available, false)
      assert.equal(unknownResult.reason, 'unknown-preset')
      assert.equal(unknownResult.presetId, 'nope')

      // 20.9 降级 3/5：acquireScope 抛（broken 预设）。
      const noScope = fakeContext({}, {
        extra: baseExtra({
          agentPresets: {
            acquireScope: async () => {
              throw new Error('agent-preset/invalid: row failed')
            },
          },
        }),
        sessions: liveSessions,
      })
      plugin.apply(noScope.ctx, { dshHome: join(previewHome, 'no-scope') })
      const noScopeResult = await noScope.services.get('overclock').getPresetPreview('ptc')
      assert.equal(noScopeResult.available, false)
      assert.equal(noScopeResult.reason, 'no-scope')

      // 20.10 降级 4/5：没有 systemPrompt 服务 / 没有 assemble。
      for (const [label, systemPrompt] of [
        ['服务缺失', { section: () => () => {} }],
        ['assemble 不是函数', { section: () => () => {}, assemble: 7 }],
      ]) {
        const noAssemble = fakeContext({}, { systemPrompt, extra: baseExtra(), sessions: liveSessions })
        plugin.apply(noAssemble.ctx, { dshHome: join(previewHome, 'no-assemble-' + label) })
        const result = await noAssemble.services.get('overclock').getPresetPreview('ptc')
        assert.equal(result.available, false, label)
        assert.equal(result.reason, 'assemble-failed', label)
      }

      // 20.11 降级 5/5：`{{model}}` 缺值且没有任何兜底模型 → needs-model。
      const needsModel = fakeContext({}, {
        systemPrompt: {
          section: () => () => {},
          async assemble() {
            return { sections: [{ name: 'p', text: 'model={{model}}' }], variables: { model: undefined }, tools: [] }
          },
        },
        extra: baseExtra({
          sessionProjections: { snapshot: () => ({ asOfSeq: 1, values: { agentPreset: 'ptc', modelSelection: null } }) },
        }),
        sessions: { get: () => undefined, list: () => [] },
        sessionQuery: null,
      })
      plugin.apply(needsModel.ctx, { dshHome: join(previewHome, 'needs-model') })
      const needsModelResult = await needsModel.services.get('overclock').getPresetPreview('ptc')
      assert.equal(needsModelResult.available, false)
      assert.equal(needsModelResult.reason, 'needs-model')

      // 20.12 缺 model 但有默认模型：用默认值渲染成功，并如实标 modelAssumed: true。
      const assumed = fakeContext({}, {
        systemPrompt: {
          section: () => () => {},
          async assemble(context) {
            const model = context.modelSelection?.model
            return { sections: [{ name: 'p', text: 'model=' + model }], variables: { model }, tools: [] }
          },
        },
        extra: baseExtra({
          sessionProjections: { snapshot: () => ({ asOfSeq: 1, values: { agentPreset: null, modelSelection: null } }) },
          agentDefaultModel: { currentSelection: () => ({ provider: 'default-provider', model: 'default-model' }) },
        }),
        sessions: { get: () => undefined, list: () => [] },
        sessionQuery: null,
      })
      plugin.apply(assumed.ctx, { dshHome: join(previewHome, 'assumed') })
      const assumedResult = await assumed.services.get('overclock').getPresetPreview('ptc')
      assert.equal(assumedResult.available, true)
      assert.equal(assumedResult.dsh.text, 'model=default-model')
      assert.equal(assumedResult.modelAssumed, true, '用默认模型渲染时必须如实标记')

      // 20.13 缺的不是模型变量（例如预设引用了没人注册的变量）→ assemble-failed，不是 needs-model。
      const otherVariable = fakeContext({}, {
        systemPrompt: {
          section: () => () => {},
          async assemble() {
            return { sections: [{ name: 'p', text: 'x={{nobody}}' }], variables: { nobody: undefined }, tools: [] }
          },
        },
        extra: baseExtra(),
        sessions: liveSessions,
      })
      plugin.apply(otherVariable.ctx, { dshHome: join(previewHome, 'other-var') })
      const otherResult = await otherVariable.services.get('overclock').getPresetPreview('ptc')
      assert.equal(otherResult.available, false)
      assert.equal(otherResult.reason, 'assemble-failed')

      // 20.14 预览也过传输上限（预设段落可以非常长，本机样本 169253 / 238907 字符）。
      const huge = fakeContext({}, {
        systemPrompt: {
          section: () => () => {},
          async assemble() {
            return { sections: [{ name: 'big', text: 'H'.repeat(250000) }], variables: {}, tools: [] }
          },
        },
        extra: baseExtra(),
        sessions: liveSessions,
      })
      plugin.apply(huge.ctx, { dshHome: join(previewHome, 'huge') })
      const hugeResult = await huge.services.get('overclock').getPresetPreview('ptc')
      assert.equal(hugeResult.available, true)
      assert.equal(hugeResult.dsh.text.length, 200000)
      assert.equal(hugeResult.dsh.truncated, true)
      assert.equal(hugeResult.dsh.total, 250000)
    } finally {
      await rm(previewHome, { recursive: true, force: true })
    }
  }

  // ── 21. 安全底线：`getPresetPreview` 绝不把 agent 传给 assemble ───────────────
  // `dsh-working-directory/src/index.ts:116-117` 的监听器首行是
  // `if (context.agent === undefined) return next()`；传了 agent 就会 ensure(agent)
  // → session.append('working-directory/change') 写进真实会话日志（Lead 实测复现过）。
  {
    const safetyHome = await mkdtemp(join(tmpdir(), 'overclock-safety-'))
    try {
      const assemblies = []
      const leaks = []
      /** 记录每次 assemble 的 context；`makeAssembly` 决定返回什么。 */
      const spStub = (makeAssembly) => ({
        section() {
          return () => {}
        },
        async assemble(context) {
          assemblies.push(context)
          // 断言必须在这里做一次——真实现里监听器也是这个时机看到的。
          if (context.agent !== undefined) leaks.push(context.agent)
          return makeAssembly(context)
        },
      })
      const presetsStub = (scopeKey) => {
        const released = []
        return {
          released,
          readDocument: async (id) => ({ agentPreset: id, content: 'plugins: []\n' }),
          acquireScope: async (id) => ({
            key: scopeKey,
            async [Symbol.asyncDispose]() {
              released.push(id)
            },
          }),
        }
      }
      const projectionsStub = (values) => ({ snapshot: () => ({ asOfSeq: 1, values }) })

      // 21a 正常路径：context 里只有 scope + modelSelection，agent 必须是 undefined。
      {
        const scopeKey = {}
        const presets = presetsStub(scopeKey)
        const ctxBag = fakeContext({}, {
          systemPrompt: spStub(() => ({
            sections: [
              { name: 'harness:identity', text: 'You are an AI agent.' },
              { name: 'overclock:mode', text: 'literal {{model}}', interpolate: false },
              { name: 'deployment:persona-prefix', text: 'model={{model}}' },
            ],
            variables: { provider: 'buddy', model: 'deepseek-v4.1-flash' },
            tools: [],
          })),
          extra: {
            agentPresets: presets,
            sessionProjections: projectionsStub({
              agentPreset: 'ptc',
              modelSelection: { lastUsed: { provider: 'buddy', model: 'deepseek-v4.1-flash' }, next: null },
            }),
          },
          sessions: { get: () => undefined, list: () => [liveSession('safety', onlySystem('P'))] },
        })
        plugin.apply(ctxBag.ctx, { dshHome: join(safetyHome, 'a') })
        const result = await ctxBag.services.get('overclock').getPresetPreview('ptc')
        assert.equal(result.available, true)
        assert.equal(result.presetId, 'ptc')
        assert.equal(result.dsh.text, 'You are an AI agent.\n\nliteral {{model}}\n\nmodel=deepseek-v4.1-flash')
        assert.equal(result.dsh.truncated, false)
        assert.equal(result.dsh.total, result.dsh.text.length)
        assert.deepEqual(result.sections, [
          { name: 'harness:identity' },
          { name: 'overclock:mode' },
          { name: 'deployment:persona-prefix' },
        ])
        assert.equal(result.modelAssumed, false)

        assert.equal(assemblies.length, 1, '只装配一次')
        const context = assemblies[0]
        assert.deepEqual(leaks, [], 'assemble 收到的 context 里绝不能有 agent')
        assert.equal(context.agent, undefined, 'agent 必须是 undefined（安全底线）')
        assert.equal(Object.hasOwn(context, 'agent'), false, '不是"值为 undefined 的键"，是根本没有这个键')
        assert.equal(context.scope, scopeKey, 'scope 必须在（否则预设段落全丢）')
        assert.deepEqual(
          context.modelSelection,
          { provider: 'buddy', model: 'deepseek-v4.1-flash' },
          'modelSelection 必须在（否则 {{model}} 抛错）',
        )
        assert.deepEqual(
          Object.keys(context).sort(),
          ['modelSelection', 'scope'],
          'context 的键集合必须**恰好**是这两个 —— 多一个都是新的副作用面',
        )
        // scope 必须被释放（引用计数不掉会让 registry 永远回收不了）。
        assert.deepEqual(presets.released, ['ptc'])
      }

      // 21b 装配抛错也要释放 scope（finally 覆盖到异常路径）。
      {
        const presets = presetsStub({})
        const ctxBag = fakeContext({}, {
          systemPrompt: spStub(() => {
            throw new Error('waterfall exploded')
          }),
          extra: {
            agentPresets: presets,
            sessionProjections: projectionsStub({
              agentPreset: 'ptc',
              modelSelection: { lastUsed: { provider: 'p', model: 'm' }, next: null },
            }),
          },
          sessions: { get: () => undefined, list: () => [liveSession('s', onlySystem('P'))] },
        })
        plugin.apply(ctxBag.ctx, { dshHome: join(safetyHome, 'b') })
        const result = await ctxBag.services.get('overclock').getPresetPreview('ptc')
        assert.equal(result.available, false)
        assert.equal(result.reason, 'assemble-failed')
        assert.deepEqual(presets.released, ['ptc'], '抛错路径也释放了 scope')
        assert.deepEqual(leaks, [], '仍然没有 agent')
      }

      // 21c 释放失败只告警，不影响已经成功的预览。
      {
        const ctxBag = fakeContext({}, {
          systemPrompt: spStub(() => ({ sections: [{ name: 'x', text: 'OK' }], variables: {}, tools: [] })),
          extra: {
            agentPresets: {
              readDocument: async () => ({ content: '' }),
              acquireScope: async () => ({
                key: {},
                async [Symbol.asyncDispose]() {
                  throw new Error('dispose failed')
                },
              }),
            },
            sessionProjections: projectionsStub({
              agentPreset: 'ptc',
              modelSelection: { lastUsed: { provider: 'p', model: 'm' }, next: null },
            }),
          },
          sessions: { get: () => undefined, list: () => [liveSession('s', onlySystem('P'))] },
        })
        plugin.apply(ctxBag.ctx, { dshHome: join(safetyHome, 'c') })
        const result = await ctxBag.services.get('overclock').getPresetPreview('ptc')
        assert.equal(result.available, true, '释放失败不能让预览失败')
        assert.equal(result.dsh.text, 'OK')
      }
    } finally {
      await rm(safetyHome, { recursive: true, force: true })
    }
  }

  console.log('service.test.mjs: ok')
} finally {
  await rm(home, { recursive: true, force: true })
}
