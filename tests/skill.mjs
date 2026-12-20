import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { test } from 'node:test'
import { parse } from 'yaml'

const root = new URL('../', import.meta.url)
const read = file => readFileSync(new URL(file, root), 'utf8').replace(/\r\n/g, '\n')
const json = file => JSON.parse(read(file))
const trigger = '使用需求校准skill校准需求'

test('Skill metadata and calibration entry points agree', () => {
  const source = read('SKILL.md')
  const block = /^---\n([\s\S]*?)\n---\n/.exec(source)
  assert.ok(block, 'Missing SKILL.md front matter')
  const meta = parse(block[1])
  assert.equal(meta.name, 'requirements-alignment')
  assert.equal(typeof meta.description, 'string')
  assert.ok(meta.description.trim() && meta.description.length <= 1024)
  assert.doesNotMatch(meta.description, /[<>]/)
  assert.match(source.slice(block[0].length), /^## 校准需求$/m)
  for (const file of ['ENTRY.md', 'SKILL.md', 'README.md']) {
    assert.ok(read(file).includes(trigger), 'Missing invocation in ' + file)
  }
  const agent = parse(read('agents/openai.yaml'))
  assert.ok(agent.interface.display_name.trim())
  assert.ok(agent.interface.short_description.trim())
  assert.ok(agent.interface.default_prompt.includes('$' + meta.name))
  assert.equal(typeof agent.policy.allow_implicit_invocation, 'boolean')
})

test('Local Markdown paths, heading links and fenced examples', () => {
  const files = ['README.md', 'CHANGELOG.md', 'ENTRY.md', 'SKILL.md',
    'references/adaptation.md', 'references/handoff.md']
  for (const file of files) {
    const source = read(file)
    assert.equal((source.match(/^ *~~~|^ *\x60{3}/gm) ?? []).length % 2, 0, 'Unclosed fence in ' + file)
    for (const [, href] of source.matchAll(/\]\(([^)\n]+)\)/g)) {
      if (/^(https?:|mailto:)/i.test(href)) continue
      const target = new URL(href, new URL(file, root))
      const anchor = decodeURIComponent(target.hash.slice(1))
      target.hash = ''
      const label = file + ' -> ' + href
      assert.ok(target.href.startsWith(root.href), 'Path outside repository: ' + label)
      const info = statSync(target)
      if (anchor) {
        assert.ok(info.isFile(), label)
        const headings = [...read(target).matchAll(/^#{1,6} (.+)$/gm)].map(([, heading]) =>
          heading.trim().toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, '').replaceAll(' ', '-'))
        assert.ok(headings.includes(anchor), 'Missing heading: ' + label)
      }
    }
  }
})

test('Marketplace, plugin manifest and MCP server resolve from this checkout', () => {
  const market = json('.agents/plugins/marketplace.json')
  const entry = market.plugins.find(p => p.name === 'next-prompt')
  assert.equal(market.name, 'requirements-alignment-local')
  assert.equal(entry.source.source, 'local')
  assert.equal(entry.source.path, './plugins/next-prompt')
  const dir = new URL(entry.source.path + '/', root)
  const manifest = json(new URL('.codex-plugin/plugin.json', dir))
  assert.equal(manifest.name, entry.name)
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/)
  assert.ok(read('README.md').includes(entry.name + '@' + market.name))
  const mcp = json(new URL(manifest.mcpServers, dir)).mcpServers.next_prompt
  assert.equal(mcp.command, 'node')
  assert.ok(mcp.tool_timeout_sec > 0)
  assert.equal(new URL(mcp.args[0], new URL(mcp.cwd + '/', dir)).href, new URL('server.mjs', dir).href)
  assert.ok(statSync(new URL('server.mjs', dir)).isFile())
})
