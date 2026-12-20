import { readFile } from 'node:fs/promises'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'

const html = await readFile(new URL('../plugins/next-prompt/card.html', import.meta.url), 'utf8')
const cases = ['double-click', 'copy-only', 'legacy', 'unknown', 'rpc-error', 'result-error',
    'compact', 'narrow', 'clipboard-limited', 'clipboard-denied', 'no-text', 'keyboard',
    'maximum', 'direct-copy', 'direct-insert','guard-current','guard-stale-insert','guard-stale-copy',
    'guard-stale-tab','guard-edit','guard-timeout','late-ack','expires']
let browser

before(async () => {
  browser = await chromium.launch({ channel: 'chrome', headless: true })
})
after(async () => { await browser?.close() })

for (const mode of cases) {
  test('card: ' + mode, { timeout: 15000 }, async t => {
    const page = await browser.newPage({ viewport: {width: 800, height: 480}, offline: true })
    t.after(() => page.close())
    const errors = []
    page.on('pageerror', error => errors.push(error))
    await page.route(/^https?:/, route => {
      errors.push(new Error('Unexpected network request'))
      return route.abort()
    })
    await page.setContent('<!doctype html><html lang="zh-CN"><body></body></html>')
    await page.evaluate(scenario, { html, mode })
    if (errors.length) throw errors[0]
  })
}

// Simulate the MCP host in an isolated page. The clipboard and message target are mocks.
async function scenario({ html, mode }) {
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
  const check = (ok, reason) => { if (!ok) throw new Error(reason) }
  const short = '请把第二项改为“下周一”，其他内容保持不变。'
  const long = '请把这次插件的实测结果写进更新日志，并列出发布到 GitHub 前还需要检查的事项。'
  const supportsDraft = !['copy-only', 'legacy', 'unknown', 'clipboard-limited', 'clipboard-denied', 'no-text'].includes(mode)
  const suggestion = mode === 'maximum' ? (long.repeat(12) + 'x'.repeat(500)).slice(0, 500) :
    mode === 'narrow' ? long : short
  const edited = suggestion.replace('下周一', '下周三')
  const iframe = document.createElement('iframe')
  iframe.width = ['narrow', 'maximum'].includes(mode) ? '320' : '720'
  iframe.height = '520'
  const sent = []
  const copies = []
  const sizes = []
  const guarded = mode.startsWith('guard-')
  const checks = []
  let clipboardCalls = 0
  let initialized = false
  let delivered = false
  let error
  const visible = el => el && el.getClientRects().length > 0 &&
    el.ownerDocument.defaultView.getComputedStyle(el).visibility === 'visible'
  const query = selector => iframe.contentDocument?.querySelector(selector)
  const send = data => iframe.contentWindow.postMessage({ jsonrpc: '2.0', ...data }, '*')
  async function until(test, reason) {
    for (let i = 0; i < 150; i++) {
      if (error) throw error
      if (test()) return
      await pause(20)
    }
    throw new Error(reason)
  }
  function onMessage(event) {
    if (event.source !== iframe.contentWindow) return
    try {
      const msg = event.data
      if (!msg?.method) return
      const { method, id } = msg
      if (method === 'ui/initialize') {
        check(!initialized && id != null, 'invalid or repeated ui/initialize')
        initialized = true
        const win = iframe.contentWindow
        Object.defineProperty(win.navigator, 'clipboard', {
          configurable: true,
          value: { async writeText(value) {
            clipboardCalls++
            if (mode === 'clipboard-denied') throw new DOMException('Mock denial', 'NotAllowedError')
            copies.push(value)
          } }
        })
        win.document.execCommand = command => {
          if (command !== 'copy') return false
          const field = win.document.activeElement
          copies.push(field?.value?.slice(field.selectionStart, field.selectionEnd) ?? String(win.getSelection()))
          return true
        }
        const hostCapabilities = { message: { text: {} }, sandbox: {permissions: {clipboardWrite: {}}} }
        if (guarded) hostCapabilities.serverTools = {}
        if (mode === 'clipboard-limited') delete hostCapabilities.sandbox
        if (mode === 'no-text') delete hostCapabilities.message
        if (!['copy-only', 'clipboard-limited', 'clipboard-denied'].includes(mode)) {
          hostCapabilities.experimental = { 'openai/message': {} }
        }
        send({ id, result: {
          protocolVersion: msg.params?.protocolVersion || '2026-01-26',
          hostInfo: { name: 'Codex', version: mode === 'legacy' ? '26.928.20710' : mode === 'unknown' ? 'unknown' : '26.1215.22330' },
          hostCapabilities,
          hostContext: { displayMode: 'inline', theme: 'light', platform: 'desktop', locale: 'zh-CN' }
        } })
      } else if (method === 'ui/notifications/initialized') {
        check(initialized && !delivered, 'unexpected ui/notifications/initialized')
        delivered = true
        send({ method: 'ui/notifications/tool-result', params: {
          content: [{ type: 'text', text: '预览已就绪' }],
          structuredContent: { suggestion, ...(guarded ? {ticket:'test-card'} : {}),
            ...(mode==='expires' ? {expiresAt:Date.now()+350} : {}) }
        } })
      } else if (method === 'ui/notifications/size-changed') {
        sizes.push(msg.params)
      } else if (method === 'tools/call') {
        checks.push(msg)
        check(guarded && msg.params.name === 'check_next_prompt' &&
          JSON.stringify(msg.params.arguments)===JSON.stringify({ticket:'test-card'}), 'unexpected validation')
        setTimeout(()=>send({id,result:{structuredContent:{
          status:mode.startsWith('guard-stale')?'stale':'current'
        }}}),mode==='guard-timeout'?1700:40)
      } else if (method === 'ui/message') {
        sent.push(msg)
        check(id != null, 'ui/message must be a request')
        if (sent.length > 1) throw new Error('duplicate ui/message')
        // Keep the first request pending while both clicks are processed.
        setTimeout(() => {
          if (!iframe.isConnected) return
          if (mode === 'rpc-error') send({ id, error: { code: -32000, message: 'Mock insertion denied' } })
          else send({ id, result: { isError: mode === 'result-error' } })
        }, mode==='late-ack'?3250:40)
      } else if (id != null) {
        send({ id, error: { code: -32601, message: 'Unsupported in this test' } })
      }
    } catch (e) { error = e }
  }
  window.addEventListener('message', onMessage)
  try {
    iframe.srcdoc = html
    document.body.append(iframe)
    await until(() => delivered, 'MCP handshake incomplete')
    await until(() => visible(query('#draft')) && !query('#draft').disabled, '#draft unavailable')
    await pause(60)
    const win = iframe.contentWindow
    const draft = query('#draft')
    const body = iframe.contentDocument.body
    const root = iframe.contentDocument.documentElement
    const copy = query('#copy')
    const button = query('#insert')
    function dimensions() {
      return 'body=' + body.offsetWidth + '×' + body.offsetHeight + 'px, text=' +
        draft.clientWidth + '×' + draft.clientHeight + 'px, scroll=' +
        draft.scrollWidth + '×' + draft.scrollHeight + 'px'
    }
    function assertLayout() {
      const detail = dimensions()
      check(root.scrollWidth <= root.clientWidth && draft.scrollWidth <= draft.clientWidth + 1,
        'horizontal overflow: ' + detail)
      for (const control of [draft, copy, button].filter(visible)) {
        const rect = control.getBoundingClientRect()
        check(rect.width > 0 && rect.height > 0 && rect.left >= 0 && rect.right <= root.clientWidth + 1,
          'control clipped: ' + detail)
      }
      if (draft.scrollHeight > draft.clientHeight + 1) {
        check(['auto', 'scroll'].includes(win.getComputedStyle(draft).overflowY),
          'long text cannot scroll: ' + detail)
        draft.scrollTop = draft.scrollHeight
        check(draft.scrollTop + draft.clientHeight >= draft.scrollHeight - 1, 'cannot reach final line: ' + detail)
        draft.scrollTop = 0
      }
    }
    function assertShort() {
      assertLayout()
      check(body.offsetHeight <= 56, 'card taller than 56px: ' + dimensions())
      check(draft.scrollHeight <= draft.clientHeight + 1, 'short text clipped: ' + dimensions())
      for (const el of [copy, button].filter(visible)) {
        const rect = el.getBoundingClientRect(), field = draft.getBoundingClientRect()
        check(rect.bottom > field.top && rect.top < field.bottom, 'button is not inline')
      }
    }
    function key(extra) {
      const event = new win.KeyboardEvent('keydown', {
        key: 'Tab', code: 'Tab', bubbles: true, cancelable: true, ...extra
      })
      draft.dispatchEvent(event)
      return event.defaultPrevented
    }
    check(draft instanceof win.HTMLTextAreaElement && !draft.disabled && !draft.readOnly, '#draft is not editable')
    check(draft.placeholder === suggestion && !draft.value, 'initial suggestion is not a placeholder')
    check(query('#status') && (query('#status').getAttribute('role') === 'status' || query('#status').hasAttribute('aria-live')),
      'missing live feedback')
    check(sent.length === 0, 'ui/message sent on initialization')
    if (mode==='expires') {
      draft.value=edited
      draft.dispatchEvent(new win.InputEvent('input',{bubbles:true}))
      await pause(400)
      check(!visible(button) && copy.disabled && draft.value===edited && draft.readOnly,'expired edit lost or active')
      check(!sent.length, 'expired request sent')
      return
    }
    if (mode==='late-ack') {
      button.click()
      await until(()=>sent.length, 'missing insert')
      await pause(3380)
      check(sent.length===1 && !visible(button) && !draft.readOnly &&
        query('#status').textContent.includes('检查输入框'), 'late ack reactivated insertion')
      return
    }
    if (guarded) {
      if (mode==='guard-stale-tab') { draft.focus(); key({}) }
      else if (mode==='guard-stale-copy') copy.click()
      else { button.click(); button.click() }
      if (mode==='guard-edit') {
        draft.value=edited
        draft.dispatchEvent(new win.InputEvent('input',{bubbles:true}))
      }
      await until(()=>checks.length>0, 'no status lookup')
      await pause(mode==='guard-timeout'?1850:180)
      check(checks.length===1 && !copies.length,'duplicate check or unintended copy')
      if (mode==='guard-current') {
        check(sent.length===1 && sent[0].params._meta['openai/message'].send===false &&
          button.textContent==='已追加','valid click not inserted exactly once')
      } else {
        check(!sent.length, 'unexpected message')
        if(mode==='guard-edit') check(draft.value===edited,'edit overwritten')
        else if(mode==='guard-timeout') check(query('#status').textContent.includes('无法核实'),'timeout was ignored')
        else check(!visible(button) && copy.disabled && !draft.value && draft.readOnly,'stale card active')
      }
      return
    }
    if (!supportsDraft) check(!visible(query('#insert')), '#insert visible without extension')
    if (mode === 'compact') {
      assertShort()
      await until(() => sizes.at(-1)?.height === body.offsetHeight, 'height not communicated to host')
    }
    if (mode === 'narrow') {
      assertLayout()
    }
    if (mode === 'maximum') {
      assertLayout()
      check(body.offsetHeight <= 190 && draft.scrollHeight > draft.clientHeight,
        'maximum suggestion must scroll inside a bounded field')
    }
    if (mode === 'direct-copy') {
      copy.click()
      await until(() => copies[0] === suggestion && copy.textContent === '已复制', 'direct copy failed')
      assertShort()
      check(!sent.length, 'direct copy sent a prompt')
      return
    }
    if (mode === 'direct-insert') {
      check(button.getAttribute('aria-label') === '追加到草稿', 'append button name missing')
      button.click()
      await until(() => sent.length && button.textContent === '已追加', 'direct insert not confirmed')
      const p = sent[0].params, meta = p?._meta?.['openai/message']
      check(sent.length === 1 && p.content[0]?.text === suggestion &&
        meta?.target === 'active' && meta.send === false, 'direct insert failed')
      assertShort()
      return
    }
    draft.focus()
    if (mode === 'keyboard') {
      for (const extra of [{shiftKey:true}, {isComposing:true}, {ctrlKey:true}]) {
        check(!key(extra) && !draft.value && draft.placeholder === suggestion,
          'modified Tab triggered completion: ' + JSON.stringify(extra))
      }
    }
    check(key({}), 'Tab was not handled')
    await pause(30)
    check(draft.value === suggestion, 'Tab did not accept the structured suggestion')
    check(sent.length === 0, 'Tab sent ui/message')
    check(!key({}), 'Tab trapped keyboard after acceptance')
    if (mode === 'compact') assertShort()
    if (mode === 'maximum') assertLayout()
    if (mode === 'narrow') {
      assertLayout()
      iframe.width = '720'
      await until(() => root.clientWidth === 720, 'iframe did not resize')
      await pause(80)
      assertLayout()
      check(body.offsetHeight <= 80, 'height did not shrink after resize: ' + dimensions())
      iframe.width = '320'
      await until(() => root.clientWidth === 320, 'iframe did not resize back')
      await pause(80)
      assertLayout()
      check(draft.value === suggestion, 'resize lost draft text')
    }
    if (mode === 'keyboard') {
      draft.value = '  '
      draft.dispatchEvent(new win.InputEvent('input', {bubbles:true}))
      check(copy.disabled && button.disabled, 'empty text can be copied or inserted')
    }
    draft.value = edited
    draft.dispatchEvent(new win.InputEvent('input', {
      data: edited, inputType: 'insertReplacementText', bubbles: true
    }))
    await pause(30)
    check(draft.value === edited, 'edited text was lost')
    check(sent.length === 0, 'editing sent ui/message')
    if (mode === 'narrow') {
      send({method:'ui/notifications/tool-result', params:{structuredContent:{suggestion:short}}})
      await pause(40)
      check(draft.value === edited && !draft.placeholder, 'replayed suggestion overwrote user text')
    }
    if (!supportsDraft) {
      check(!visible(query('#insert')), '#insert visible after editing without extension')
      check(visible(copy) && !copy.disabled, 'copy action unavailable')
      copy.click()
      if (mode.startsWith('clipboard-')) {
        await until(() => iframe.contentDocument.activeElement === draft &&
          draft.selectionStart === 0 && draft.selectionEnd === edited.length, 'manual copy fallback missing')
        check(!copies.length, 'unexpected clipboard write')
        check(clipboardCalls === Number(mode === 'clipboard-denied'), 'incorrect clipboard permission handling')
        check(visible(query('#status')) && query('#status').textContent.includes('手动复制'), 'missing manual copy notice')
      } else {
        await until(() => copies.length, 'copy did not reach the mock clipboard')
        check(copies.length === 1 && copies[0] === edited, 'copy did not use edited text')
        await until(() => copy.textContent === '已复制' && !visible(query('#status')), 'copy feedback not inline')
      }
      await pause(60)
      if (mode === 'copy-only') {
        assertShort()
      }
      check(!visible(query('#insert')) && sent.length === 0, 'copy revealed insert or sent ui/message')
    } else {
      check(visible(button) && !button.disabled, 'insert action unavailable')
      button.click()
      if (mode === 'double-click') {
        button.click()
        button.dispatchEvent(new win.MouseEvent('dblclick', { bubbles: true, detail: 2 }))
      }
      await until(() => sent.length, 'insert did not send ui/message')
      const p = sent[0].params
      const meta = p?._meta?.['openai/message']
      check(meta?.send === false && meta.target === 'active', 'unsafe send or target metadata')
      check(p.role === 'user' && p.content?.length === 1 && p.content[0].type === 'text' &&
        p.content[0].text === edited, 'ui/message must contain the edited user text only')
      await pause(mode === 'double-click' ? 250 : 150)
      check(sent.length === 1, 'insertion produced retries or automatic send')
      if (mode.endsWith('-error')) {
        check(!draft.readOnly && visible(copy) && !copy.disabled, 'RPC failure left text locked')
        check(!visible(button) && visible(query('#status')) && query('#status').textContent.includes('复制'), 'RPC error not reported')
        copy.click()
        await until(() => copies[0] === edited, 'RPC failure: cannot copy edited text')
        check(sent.length === 1, 'copy retried failed insert')
      } else {
        check(visible(button) && button.disabled && button.textContent === '已追加', 'insertion feedback missing')
      }
    }
  } finally {
    window.removeEventListener('message', onMessage)
    iframe.remove()
    if (error) throw error
  }
}
