'use strict'
;(() => {
  const byId = (id) => document.getElementById(id)
  const viewNames = {
    overview: '概览',
    publishing: '发布设置',
    rules: '规则管理',
    clients: '客户端导入',
  }
  const linkNames = {
    direct: '直连规则',
    proxy: '代理规则',
    shadow: 'Shadowrocket 规则配置',
    sync: 'Mihomo 同步状态',
    syncShadow: 'Shadowrocket 同步状态',
    example: 'Mihomo 接入示例',
  }
  const fileNames = {
    direct: 'adaptive-direct.yaml',
    proxy: 'adaptive-proxy.yaml',
    shadow: 'adaptive-shadowrocket.conf',
    sync: 'sync.yaml',
    syncShadow: 'sync.txt',
    example: 'adaptive-mihomo-example.yaml',
  }
  const pages = { manual: 0, learned: 0, withdrawn: 0 }
  const pageSize = 30
  let state = null
  let online = false
  let busy = false
  let refreshing = false
  let settingsDirty = false
  let confirmScope = ''
  let generation = 0
  let linkTask = false
  let linksGeneration = 0

  class APIError extends Error {
    constructor(message, status = 0) {
      super(message)
      this.status = status
    }
  }

  const text = (id, value) => {
    byId(id).textContent = String(value)
  }
  const shortScope = (scope) =>
    scope ? `${scope.slice(0, 12)}…${scope.slice(-6)}` : '尚未识别'
  const scoped = () => Boolean(state?.scope && state.scope === state.bound)
  const unavailable = () => !state || !online || busy
  const integer = (value, min, max) =>
    Number.isInteger(value) && value >= min && value <= max
  const timestamp = ({ syncedAt, version }) => {
    if (!version) return '待首次同步'
    const ms = Date.parse(syncedAt)
    if (!Number.isFinite(ms)) return '同步时间未知'
    const date = new Date(ms + 8 * 3600 * 1000)
    return date.toISOString().slice(0, 19).replace('T', ' ') + ' UTC+8'
  }

  function notify(message, error = false) {
    const notice = byId('notice')
    notice.textContent = message
    notice.className = error ? 'notice error' : 'notice'
    notice.hidden = false
  }

  function hideLinks() {
    linksGeneration += 1
    byId('sensitive-links').hidden = true
    text('show-links', '显示敏感规则链接')
    for (const key of Object.keys(linkNames)) byId(`link-${key}`).value = ''
  }

  function switchView(name) {
    const view = Object.hasOwn(viewNames, name) ? name : 'overview'
    for (const [key] of Object.entries(viewNames))
      byId(`view-${key}`).hidden = key !== view
    document.querySelectorAll('nav [data-view]').forEach((link) => {
      if (link.dataset.view === view) link.setAttribute('aria-current', 'page')
      else link.removeAttribute('aria-current')
    })
    text('view-label', viewNames[view])
    if (view !== 'clients') hideLinks()
  }

  async function request(path, payload) {
    let response
    try {
      response = await fetch(path, {
        method: payload === undefined ? 'GET' : 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers:
          payload === undefined
            ? { 'X-Bridge': '1' }
            : { 'X-Bridge': '1', 'Content-Type': 'application/json' },
        body: payload === undefined ? undefined : JSON.stringify(payload),
        signal: AbortSignal.timeout(45000),
      })
    } catch {
      throw new APIError(
        '无法连接本地发布服务。请确认服务仍在运行，再刷新状态。',
      )
    }
    if (response.status === 401 || response.status === 403)
      throw new APIError(
        '管理会话已失效，请在 Clash 自适应面板中重新打开管理页。',
        response.status,
      )
    let result
    try {
      result = await response.json()
    } catch {
      throw new APIError(
        '服务返回了无法读取的响应，请刷新状态后重试。',
        response.status,
      )
    }
    if (!response.ok)
      throw new APIError(
        typeof result?.error === 'string'
          ? result.error
          : `操作未完成（HTTP ${response.status}）。`,
        response.status,
      )
    return result
  }

  function controls() {
    const locked = unavailable()
    document.body.classList.toggle('busy', busy)
    byId('settings-fields').disabled = locked
    byId('rule-fields').disabled = locked || !scoped()
    byId('refresh-state').disabled = busy || refreshing
    byId('bind-confirm').disabled = locked || !state?.scope
    byId('bind-scope').disabled =
      locked ||
      !state?.scope ||
      confirmScope !== state.scope ||
      !byId('bind-confirm').checked
    byId('publish-now').disabled = locked || !scoped()
    byId('publish-overview').disabled = locked || !scoped()
    byId('revoke-rules').disabled = locked || !state?.bound
    byId('show-links').disabled = locked || linkTask
    document
      .querySelectorAll('[data-copy], [data-download]')
      .forEach((button) => {
        button.disabled = locked || linkTask
      })
    document.querySelectorAll('[data-rule-action]').forEach((button) => {
      button.disabled = locked || !scoped()
    })
  }

  function ruleTable(kind, rules) {
    const container = byId(`${kind}-rules`)
    container.replaceChildren()
    if (!rules.length) {
      const empty = document.createElement('p')
      empty.className = 'empty'
      empty.textContent = {
        manual: '暂无手动规则。',
        learned:
          '已授权环境没有可显示的已学结果。授权后，请在改版 Clash 自适应模式中产生新连接。',
        withdrawn: '暂无撤回记录。',
      }[kind]
      container.append(empty)
      return
    }
    const pageCount = Math.ceil(rules.length / pageSize)
    pages[kind] = Math.min(pages[kind], pageCount - 1)
    const table = document.createElement('table')
    const caption = document.createElement('caption')
    caption.className = 'sr-only'
    caption.textContent = {
      manual: '精确手动规则',
      learned: '电脑已学结果',
      withdrawn: '已撤回的自动结果',
    }[kind]
    table.append(caption)
    const header = document.createElement('thead')
    const headerRow = document.createElement('tr')
    for (const value of ['完整域名', 'TCP 端口', '路径', '操作']) {
      const cell = document.createElement('th')
      cell.scope = 'col'
      cell.textContent = value
      headerRow.append(cell)
    }
    header.append(headerRow)
    table.append(header)
    const body = document.createElement('tbody')
    for (const rule of rules.slice(
      pages[kind] * pageSize,
      (pages[kind] + 1) * pageSize,
    )) {
      const row = document.createElement('tr')
      for (const value of [rule.host, rule.port]) {
        const cell = document.createElement('td')
        cell.textContent = String(value)
        row.append(cell)
      }
      const routeCell = document.createElement('td')
      const route = document.createElement('span')
      route.className =
        rule.path === 'DIRECT' ? 'route-pill' : 'route-pill proxy'
      route.textContent = rule.path === 'DIRECT' ? 'DIRECT' : '手选代理'
      routeCell.append(route)
      row.append(routeCell)
      const actionCell = document.createElement('td')
      if (kind !== 'learned' || rule.path === 'DIRECT') {
        const button = document.createElement('button')
        button.type = 'button'
        button.className = 'button secondary small'
        button.dataset.ruleAction = kind
        button.textContent = {
          manual: '撤销手动规则',
          learned: '撤回直连',
          withdrawn: '恢复自动结果',
        }[kind]
        button.setAttribute(
          'aria-label',
          `${button.textContent}：${rule.host}:${rule.port}`,
        )
        button.addEventListener('click', () => {
          const payload =
            kind === 'manual'
              ? { action: 'rule', path: 'REMOVE' }
              : { action: kind === 'learned' ? 'withdraw' : 'restore' }
          void act(
            {
              ...payload,
              host: rule.host,
              port: rule.port,
              scope: state?.scope ?? '',
            },
            '规则已修改。可等待定时上传或点「立即上传规则」，接收端刷新后再验证。',
          )
        })
        actionCell.append(button)
      } else {
        actionCell.textContent = '保留代理路径'
        actionCell.className = 'help'
      }
      row.append(actionCell)
      body.append(row)
    }
    table.append(body)
    container.append(table)
    if (pageCount > 1) {
      const pager = document.createElement('div')
      pager.className = 'pager'
      const label = document.createElement('span')
      label.textContent = `共 ${rules.length} 条 · 第 ${pages[kind] + 1} / ${pageCount} 页`
      pager.append(label)
      for (const [title, delta] of [
        ['上一页', -1],
        ['下一页', 1],
      ]) {
        const button = document.createElement('button')
        button.type = 'button'
        button.className = 'button secondary small'
        button.textContent = title
        button.disabled =
          pages[kind] + delta < 0 || pages[kind] + delta >= pageCount
        button.addEventListener('click', () => {
          pages[kind] += delta
          ruleTable(kind, rules)
          controls()
        })
        pager.append(button)
      }
      container.append(pager)
    }
  }

  function render(next) {
    if (!next || typeof next.status !== 'string' || !Array.isArray(next.rules))
      throw new APIError('服务状态格式不完整，尚未应用任何默认设置。')
    const scopeChanged = state?.scope !== next.scope
    const siteChanged =
      state?.site !== next.site ||
      state?.linkRevision !== next.linkRevision ||
      state?.syncUserId !== next.syncUserId
    state = next
    online = true
    if (scopeChanged) {
      byId('bind-confirm').checked = false
      confirmScope = ''
    }
    if (siteChanged) hideLinks()
    const matched = scoped()
    text('metric-status', next.error && next.enabled && matched ? '上次同步未成功' : next.status || '暂无状态')
    text(
      'metric-enabled',
      next.enabled
        ? `已开启定时上传 · ${next.uploadMinutes} 分钟`
        : '定时上传已关闭',
    )
    text(
      'metric-bound',
      matched
        ? '当前环境已授权'
        : next.bound
          ? '环境变化，待重新授权'
          : '尚未授权',
    )
    text('metric-scope', shortScope(next.scope))
    const rules = Object.fromEntries(
      ['manual', 'learned', 'withdrawn'].map((kind) => [
        kind,
        next.rules.filter((rule) => rule.kind === kind),
      ]),
    )
    text(
      'metric-rules',
      `${rules.manual.length} / ${rules.learned.length} / ${rules.withdrawn.length}`,
    )
    text('access-badge', next.local ? '本机回环验收' : '远程规则网站')
    text('site-kind', next.local ? '本机网站' : '远程 HTTPS')
    text('sync-user', next.syncUserId || (next.version ? '网站未提供' : '待网站确认'))
    text('last-published', timestamp(next))
    const supportsStatus = Boolean(next.syncUserId)
    for (const el of document.querySelectorAll('[data-sync-only]'))
      el.hidden = !supportsStatus
    byId('no-sync-info').hidden = supportsStatus
    text(
      'no-sync-info',
      next.version
        ? '当前网站未提供同步状态。原有规则链接仍可使用。'
        : '请先同步一次，确认网站支持后即可复制状态订阅链接。',
    )
    text(
      'upload-interval',
      `${next.uploadMinutes} 分钟${next.enabled ? '' : '（未开启）'}`,
    )
    text('pull-interval', `${next.pullMinutes} 分钟（示例设置）`)
    text(
      'rule-version',
      next.version
        ? 'v' + (next.versionText || next.version) + (next.onlyProtected ? ' · 仅保护规则' : '')
        : '—',
    )
    text('current-scope', shortScope(next.scope))
    text('bound-scope', next.bound ? shortScope(next.bound) : '尚未授权')
    text('bound-badge', matched ? '已授权当前环境' : '待核对授权')
    byId('bound-badge').className = matched ? 'badge good' : 'badge warning'
    byId('rules-scope-notice').hidden = matched
    text(
      'site-help',
      next.local
        ? '当前使用内置本机网站，仅供本机验收，手机不能通过自己的 127.0.0.1 访问这台电脑。'
        : next.workerFallback
          ? '先直连站点。若 HTTPS 连接无法建立，会尝试当前已授权的手选节点。节点可以看到站点域名，密钥与规则使用 HTTPS 加密。'
          : '当前使用你配置的远程网站。发布内容包含域名；读写密钥和访问链接需要保密。',
    )
    text(
      'access-details',
      next.local
        ? '当前链接指向本机回环网站，仅供这台电脑验收。跨设备使用前，请在发布设置中配置你部署的 HTTPS 网站与独立读写密钥。'
        : '当前链接指向你配置的远程网站。请在自己的设备上导入，确认更新成功后再验证分流。',
    )
    if (!settingsDirty) {
      byId('site-url').value = next.local ? '' : next.site
      byId('upload-minutes').value = next.uploadMinutes
      byId('pull-minutes').value = next.pullMinutes
      byId('upload-enabled').checked = next.enabled
    }
    for (const kind of Object.keys(rules)) ruleTable(kind, rules[kind])
    byId('service-error').hidden = !next.error
    text('service-error', next.error || '')
    text(
      'last-sync',
      `状态读取于 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`,
    )
    controls()
  }

  async function refresh(manual = false) {
    if (busy || refreshing) return
    refreshing = true
    const started = generation
    controls()
    try {
      const result = await request('/api/state')
      if (started === generation && !busy) {
        render(result)
        if (manual) notify('状态已刷新。未保存的设置保持不变。')
      }
    } catch (error) {
      if (started === generation && !busy) {
        online = false
        text('service-error', error.message)
        byId('service-error').hidden = false
      }
    } finally {
      refreshing = false
      controls()
    }
  }

  async function act(payload, message, onSuccess) {
    if (unavailable()) return
    busy = true
    generation += 1
    hideLinks()
    controls()
    let failed = false
    try {
      const next = await request('/api/action', payload)
      if (
        !next ||
        typeof next.status !== 'string' ||
        !Array.isArray(next.rules)
      )
        throw new APIError('服务没有返回完整状态，请刷新后确认操作结果。')
      if (onSuccess) onSuccess()
      render(next)
      notify(message)
    } catch (error) {
      failed = true
      if (!error.status) online = false
      notify(error.message, true)
    } finally {
      busy = false
      controls()
      if (failed) void refresh()
    }
  }

  function safeLink(value) {
    if (typeof value !== 'string' || !value)
      throw new APIError('服务尚未提供这个规则链接。')
    const url = new URL(value, location.origin)
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    if (
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
      url.username ||
      url.password
    )
      throw new APIError('规则链接必须使用 HTTPS，或本机回环 HTTP。')
    return url.href
  }

  async function getLinks() {
    const result = await request('/api/links')
    return Object.fromEntries(
      Object.keys(linkNames)
        .filter((key) => state.syncUserId || !['sync', 'syncShadow'].includes(key))
        .map((key) => [key, safeLink(result?.[key])]),
    )
  }

  async function copy(value) {
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(value)
        return
      } catch {
        /* A browser may deny clipboard permission. */
      }
    }
    throw new APIError('浏览器未允许复制。请点击“显示敏感规则链接”后手动复制。')
  }

  async function linkAction(action, key) {
    if (unavailable() || linkTask) return
    linkTask = true
    const started = generation
    const startedLinks = linksGeneration
    controls()
    try {
      const links = await getLinks()
      if (
        started !== generation ||
        startedLinks !== linksGeneration ||
        unavailable()
      )
        return
      if (action === 'show') {
        for (const [name, value] of Object.entries(links))
          byId(`link-${name}`).value = value
        byId('sensitive-links').hidden = false
        text('show-links', '隐藏敏感规则链接')
      } else if (action === 'copy') {
        await copy(safeLink(links[key]))
        notify(
          `${linkNames[key]}链接已复制。链接含读取令牌，请只用于你自己的设备。`,
        )
      } else {
        const link = document.createElement('a')
        link.href = safeLink(links[key])
        link.download = fileNames[key]
        link.target = '_blank'
        link.rel = 'noopener noreferrer'
        document.body.append(link)
        link.click()
        link.remove()
        notify(
          `已请求${linkNames[key]}文件。若浏览器打开文本页面，可另存为文件；请确认文件已成功取得。`,
        )
      }
    } catch (error) {
      notify(error.message, true)
    } finally {
      linkTask = false
      controls()
    }
  }

  byId('refresh-state').addEventListener('click', () => {
    void refresh(true)
  })
  byId('settings-form').addEventListener('input', () => {
    settingsDirty = true
    text('settings-draft', '有尚未保存的修改；后台刷新不会覆盖这些输入。')
  })
  byId('settings-form').addEventListener('submit', (event) => {
    event.preventDefault()
    if (unavailable() || !event.currentTarget.reportValidity()) return
    const site = byId('site-url').value.trim().replace(/\/+$/, '')
    const writeToken = byId('write-token').value
    const readToken = byId('read-token').value
    const uploadMinutes = Number(byId('upload-minutes').value)
    const pullMinutes = Number(byId('pull-minutes').value)
    if (!integer(uploadMinutes, 1, 10080) || !integer(pullMinutes, 1, 43200)) {
      notify(
        '请填写有效周期：上传 1–10080 分钟，客户端拉取 1–43200 分钟。',
        true,
      )
      return
    }
    if (site) {
      let url
      try {
        url = new URL(site)
      } catch {
        notify('请填写有效的 HTTPS 网站地址，或留空使用本机网站。', true)
        return
      }
      if (
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      ) {
        notify(
          '远程网站需使用 HTTPS，不要在基址中包含账号、密钥、查询参数或片段。',
          true,
        )
        return
      }
      const changedSite =
        state.local || site !== String(state.site).replace(/\/+$/, '')
      if (
        (changedSite && (!writeToken || !readToken)) ||
        (writeToken && writeToken.length < 32) ||
        (readToken && readToken.length < 32) ||
        (writeToken && writeToken === readToken)
      ) {
        notify(
          '新网站需要两个不同、均不少于 32 字符的读写密钥。同一网站才可留空保留已有密钥。',
          true,
        )
        return
      }
    }
    void act(
      {
        action: 'settings',
        site,
        writeToken,
        readToken,
        uploadMinutes,
        pullMinutes,
        enabled: byId('upload-enabled').checked,
      },
      byId('upload-enabled').checked
        ? '已开启定时上传。授权当前环境并产生可分享的规则后，首次同步也会自动完成。'
        : '已保存，定时上传已关闭。若要手动同步，请先授权当前环境，再点「立即上传规则」。',
      () => {
        settingsDirty = false
        byId('write-token').value = ''
        byId('read-token').value = ''
        text('settings-draft', '修改后点击保存才会生效。')
      },
    )
  })
  byId('bind-confirm').addEventListener('change', () => {
    confirmScope = byId('bind-confirm').checked ? (state?.scope ?? '') : ''
    controls()
  })
  byId('bind-scope').addEventListener('click', () => {
    if (
      !byId('bind-confirm').checked ||
      !confirmScope ||
      confirmScope !== state?.scope
    )
      return
    void act(
      { action: 'bind', scope: confirmScope },
      '已授权当前环境。可立即上传，或按保存的周期发布。',
      () => {
        byId('bind-confirm').checked = false
        confirmScope = ''
      },
    )
  })
  for (const id of ['publish-now', 'publish-overview'])
    byId(id).addEventListener('click', () => {
      if (!scoped()) return
      void act(
        { action: 'publish', scope: state.scope },
        '同步完成。请让客户端更新规则，再验证直连与手选代理。',
      )
    })
  byId('rule-form').addEventListener('submit', (event) => {
    event.preventDefault()
    if (unavailable() || !event.currentTarget.reportValidity()) return
    const host = byId('rule-host').value.trim()
    const port = Number(byId('rule-port').value)
    if (!host || /[\s:/\\?#*@,\[\]]/.test(host) || !integer(port, 1, 65535)) {
      notify(
        '请输入完整域名（不含协议、路径或通配符）和 1–65535 的 TCP 端口。',
        true,
      )
      return
    }
    void act(
      {
        action: 'rule',
        scope: state.scope,
        host,
        port,
        path: byId('rule-path').value,
      },
      '手动规则已保存。可等待定时上传或点「立即上传规则」，接收端刷新后再验证。',
      () => {
        byId('rule-host').value = ''
      },
    )
  })
  byId('revoke-rules').addEventListener('click', () => {
    void act(
      { action: 'revoke', scope: state?.scope ?? '' },
      '已停止定时发布，并撤回网站上的全部直连。请立即在客户端更新规则；旧的本地规则不会自动消失。',
    )
  })
  byId('show-links').addEventListener('click', () => {
    if (!byId('sensitive-links').hidden) hideLinks()
    else void linkAction('show')
  })
  document.querySelectorAll('[data-copy]').forEach((button) =>
    button.addEventListener('click', () => {
      void linkAction('copy', button.dataset.copy)
    }),
  )
  document.querySelectorAll('[data-download]').forEach((button) =>
    button.addEventListener('click', () => {
      void linkAction('download', button.dataset.download)
    }),
  )
  window.addEventListener('hashchange', () =>
    switchView(location.hash.slice(1)),
  )
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) hideLinks()
    else void refresh()
  })
  switchView(location.hash.slice(1))
  controls()
  void refresh()
  window.setInterval(() => {
    if (!document.hidden) void refresh()
  }, 15000)
})()
