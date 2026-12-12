import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'

async function checkDeadline(client) {
  const name = 'judicial_deadline'
  const input = { jurisdiction: 'AR-C', notification_date: '2026-07-17', days: 1 }
  const result = await client.callTool({ name, arguments: input })
  assert.equal(result.isError ?? false, false)
  const { data, sources } = result.structuredContent
  assert.equal(data.court_scope, 'national_federal_caba')
  assert.equal(data.deadline, '2026-08-03')
  assert.equal(data.grace.date, '2026-08-04')
  assert.equal(data.grace.hours, 2)
  assert.ok(sources.some(({ role, legal_reference }) => role === 'court_recess' && legal_reference === 'Acordada CSJN 11/2026'))
  assert.ok(sources.some(({ role, legal_reference }) => role === 'grace_rule' && legal_reference === 'CPCCN, art. 124'))
  console.log(JSON.stringify({
    tool: name, input,
    result: { court_scope: data.court_scope, deadline: data.deadline, grace: data.grace, sources },
  }))
}

async function checkIndexes(client) {
  const indexInput = { index: 'UVA', date: '2016-04-01' }
  const indexResult = await client.callTool({ name: 'get_index', arguments: indexInput })
  assert.equal(indexResult.isError ?? false, false)
  const uva = indexResult.structuredContent
  assert.equal(uva.data.index, 'UVA')
  assert.equal(uva.data.observations[0]?.value, '14.05')
  assert.match(uva.source_url, /^https:\/\/(?:www\.)?datos\.gob\.ar\//)
  console.log(JSON.stringify({
    tool: 'get_index',
    input: indexInput,
    result: { data: uva.data, source_url: uva.source_url, legal_reference: uva.legal_reference, sources: uva.sources },
  }))

  const adjustInput = { index: 'IPC', amount: '10000.00', from: '2016-12', to: '2017-01' }
  const adjustResult = await client.callTool({ name: 'adjust_amount_by_index', arguments: adjustInput })
  assert.equal(adjustResult.isError ?? false, false)
  const adjusted = adjustResult.structuredContent
  assert.equal(adjusted.data.index, 'IPC')
  assert.equal(adjusted.data.adjusted_amount, '10158.59')
  assert.match(adjusted.source_url, /^https:\/\/(?:www\.)?datos\.gob\.ar\//)
  console.log(JSON.stringify({
    tool: 'adjust_amount_by_index',
    input: adjustInput,
    result: {
      data: adjusted.data,
      source_url: adjusted.source_url,
      legal_reference: adjusted.legal_reference,
      sources: adjusted.sources,
    },
  }))
}

export async function checkLive(url, options) {
  const client = new Client({ name: 'argentina-mcp-smoke', version: '0.1.0' })
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(url), options))
    const { tools } = await client.listTools()
    for (const required of ['is_business_day', 'get_index', 'adjust_amount_by_index']) {
      assert.ok(tools.some(({ name }) => name === required), `Expected tool ${required} to be listed.`)
    }
    if (process.env.MCP_SMOKE_DEADLINE === '1') {
      await checkDeadline(client)
      return
    }
    for (const [calendar, expected] of [['banking', false], ['general', true]]) {
      const input = { jurisdiction: 'AR', date: '2026-03-23', calendar }
      const result = await client.callTool({ name: 'is_business_day', arguments: input })
      assert.equal(result.isError ?? false, false)
      assert.equal(result.structuredContent?.data.is_business_day, expected)
      const { data, source_url, legal_reference, sources } = result.structuredContent
      assert.match(source_url, calendar === 'banking' ? /^https:\/\/www\.bcra\.gob\.ar\// : /^https:\/\/www\.argentina\.gob\.ar\//)
      console.log(JSON.stringify({ tool: 'is_business_day', input, result: { data, source_url, legal_reference, sources } }))
    }
    await checkIndexes(client)
  } finally {
    await client.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const url = process.argv[2] ?? process.env.MCP_SMOKE_URL
  assert.ok(url, 'Pass the MCP endpoint URL as the first argument.')
  await checkLive(url)
}
