// 极简 hooks 运行时：让 client bundle 里的设置页组件**真的能跑交互**。
//
// 为什么需要它：test/client.test.mjs 现有的 React 替身（useState 只返回初值、useEffect 空实现）
// 只能验首屏渲染，验不了"点一下按钮会发生什么"。而「恢复默认之后还能不能保存」「复制按钮
// 到底复制哪一栏」这两件事恰恰只有点了才知道 —— 复核实测这两种 bug 在旧测试下都是绿的。
//
// 语义与真实 React 对齐的最小集：
//   · useState：真存值，setter 支持函数式更新，触发一次重渲染；
//   · useEffect：在每次提交后按依赖数组比对执行，并收集清理函数；
//   · useCallback / useMemo / useRef：按真实语义缓存。
// 这不是 React 的完整实现，只覆盖本插件用到的面。任何不在这份清单里的 API 一律抛错，
// 免得将来组件用了新 hook 时这个替身静默给出错误行为。
export function createHooksRuntime(source) {
  // ⚠️ 槽位必须**按组件隔离**：这份运行时同时挂多个组件（测试里一个文件会装好几个
  // 场景），如果 hooks/deps/cleanups 共用一张表，第二个组件会读到第一个组件的状态
  // （实测：一个 Spinner 跑到 51 之后，另一个本该是 3 的组件读到了 51）。
  // 真实 React 把 hook 状态挂在 fiber 上，这里用「组件函数 → 槽位表」近似。
  const perComponent = new WeakMap()
  const slotsFor = (Component) => {
    let slots = perComponent.get(Component)
    if (slots === undefined) {
      slots = { hooks: [], deps: [], cleanups: new Map() }
      perComponent.set(Component, slots)
    }
    return slots
  }
  let current = { hooks: [], deps: [], cleanups: new Map() }
  let hookIndex = 0
  let pendingRender = false

  const sameDeps = (a, b) => {
    if (a === undefined || b === undefined) return false
    if (a.length !== b.length) return false
    return a.every((value, index) => Object.is(value, b[index]))
  }

  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState(initial) {
      const index = hookIndex++
      const { hooks } = current
      if (!(index in hooks)) hooks[index] = typeof initial === 'function' ? initial() : initial
      const set = (next) => {
        const value = typeof next === 'function' ? next(hooks[index]) : next
        if (Object.is(value, hooks[index])) return
        hooks[index] = value
        pendingRender = true
      }
      return [hooks[index], set]
    },
    useEffect(fn, nextDeps) {
      const index = hookIndex++
      const { deps, cleanups } = current
      if (deps[index] !== undefined && sameDeps(nextDeps, deps[index])) return
      deps[index] = nextDeps
      // 清掉上一轮的清理函数，再登记本轮要执行的副作用（提交后统一跑）。
      const previous = cleanups.get(index)
      if (typeof previous === 'function') previous()
      cleanups.delete(index)
      pendingEffects.push({ index, fn, cleanups })
    },
    useCallback(fn, nextDeps) {
      const index = hookIndex++
      const { hooks, deps } = current
      if (deps[index] === undefined || !sameDeps(nextDeps, deps[index])) {
        deps[index] = nextDeps
        hooks[index] = fn
      }
      return hooks[index]
    },
    useMemo(fn, nextDeps) {
      const index = hookIndex++
      const { hooks, deps } = current
      if (deps[index] === undefined || !sameDeps(nextDeps, deps[index])) {
        deps[index] = nextDeps
        hooks[index] = fn()
      }
      return hooks[index]
    },
    useRef(initial) {
      const index = hookIndex++
      const { hooks } = current
      if (!(index in hooks)) hooks[index] = { current: initial }
      return hooks[index]
    },
  }

  let pendingEffects = []

  /** 渲染一帧：跑组件函数，然后执行本次登记、且依赖变化过的副作用。 */
  const render = (Component, props) => {
    current = slotsFor(Component)
    hookIndex = 0
    pendingRender = false
    pendingEffects = []
    const tree = Component(props)
    const effects = pendingEffects
    pendingEffects = []
    for (const { index, fn, cleanups } of effects) {
      const result = fn()
      if (typeof result === 'function') cleanups.set(index, result)
    }
    return tree
  }

  /**
   * 反复渲染直到没有新的状态更新（模拟 React 的重渲染提交）。
   *
   * ⚠️ 达到迭代上限时**抛错**，不静默停下。
   * 复核实测过：旧版在连环 setState 超过 20 步时会静默停在中间状态，
   * 测试于是对着一个"还没稳定下来"的树做断言——那种假绿比报错更糟。
   *
   * @param Component 组件。
   * @param props 组件 props。
   * @param options.settle 最多迭代次数，默认 50（真实链路的 setState 链最长 4 层）。
   * @returns 最终渲染树。
   */
  const mount = (Component, props, options = {}) => {
    const limit = options.settle ?? 50
    let tree = render(Component, props)
    for (let round = 0; round < limit && pendingRender; round += 1) tree = render(Component, props)
    if (pendingRender) {
      throw new Error(
        'hooks-runtime: 重渲染在 ' + limit + ' 轮内没有稳定下来 —— '
        + '要么组件在 effect 里写了无限 setState 循环，要么把 settle 调大',
      )
    }
    return tree
  }

  /** 从渲染树里翻出一个带 className 的节点（用来点按钮）。 */
  const find = (node, predicate) => {
    let found
    const walk = (item) => {
      if (found !== undefined || item === null || item === undefined) return
      if (Array.isArray(item)) {
        for (const child of item) walk(child)
        return
      }
      if (typeof item !== 'object') return
      if (predicate(item)) {
        found = item
        return
      }
      for (const child of item.children ?? []) walk(child)
    }
    walk(node)
    return found
  }

  /** 组件注册器：把 bundle 工厂收到的 React 换成这套运行时。 */
  const loader = {
    load(registration) {
      this.registration = registration
    },
  }

  const window = { __ModuleLoader__: loader }
  new Function('window', source)(window)
  const moduleExports = loader.registration.factory(() => React)

  return { React, mount, find, moduleExports }
}
