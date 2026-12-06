import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const plugin = await import(new URL('../index.js', import.meta.url).href)

/**
 * 最小 Cordis 上下文：provide / effect / logger / systemPrompt.section / emit / get。
 * `sessions` 只实现本插件真正用到的 `get(id)`，返回带 header.parentSession 的会话壳。
 *
 * `options.sessions` / `options.sessionQuery` 覆盖 `ctx.get()` 的返回值：
 * 传 `null` 表示"该服务未挂载"（`ctx.get()` 返回 undefined）。
 */
function fakeContext(agents = {}, options = {}) {
  const services = new Map()
  const sections = []
  const events = []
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
      return undefined
    },
    emit(name) {
      events.push(name)
    },
    systemPrompt: {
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
    ['getState', 'setEnabled', 'toggle', 'getInjection', 'setInjection', 'getPromptPreview'],
  )
  // SRC 兜底从函数源码解析参数名 → 名字必须与线上字段一致，且不能用解构/默认值。
  assert.deepEqual(service.getState.length, 1)
  assert.deepEqual(service.setEnabled.length, 2)
  assert.deepEqual(service.toggle.length, 1)
  // 新增三方法：参数个数就是线上字段个数，零参数必须是 0（gateway 只在 body.length===0 时给空数组）。
  assert.equal(service.getInjection.length, 0)
  assert.equal(service.setInjection.length, 1)
  assert.equal(service.getPromptPreview.length, 0)
  // gateway 只从原型链找方法（dsh-api-gateway/lib/index.js:1747-1757），
  // 写成 `foo = async () => {}` 会落在实例上 → gateway/method-unavailable。
  const proto = Object.getPrototypeOf(service)
  for (const name of ['getInjection', 'setInjection', 'getPromptPreview']) {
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

  console.log('service.test.mjs: ok')
} finally {
  await rm(home, { recursive: true, force: true })
}
