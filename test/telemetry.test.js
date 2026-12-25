const assert = require('node:assert/strict')
const http = require('node:http')
const { beforeEach, afterEach, test } = require('node:test')

const originalToken = process.env.EUREKA_AGENT_TOKEN
let server
let telemetry
let requests
let tokenResponses
let uploadResponses

const jwt = (claims) => ['{}', JSON.stringify(claims), ''].map((part) => Buffer.from(part).toString('base64url')).join('.')
const upload = () => telemetry.sendSensitive('scans/:scanID/results', { scanID: 'scan-1' }, { findings: { runs: [] }, log: 'log', isLatestCommit: true })
const uploads = () => requests.filter(({ url }) => url.endsWith('/results'))
const failures = () => requests.filter(({ url }) => url.endsWith('/failed'))

beforeEach(async () => {
  requests = []
  tokenResponses = []
  uploadResponses = []
  server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    requests.push({ url: req.url, authorization: req.headers.authorization, body: Buffer.concat(chunks).toString() })
    if (req.url === '/vdbe/token') {
      res.statusCode = tokenResponses.shift() ?? 200
      const aud = `http://127.0.0.1:${server.address().port}`
      return res.end(JSON.stringify({ token: jwt({ aud, jti: String(requests.length) }) }))
    }
    const status = req.url.endsWith('/results') ? uploadResponses.shift() ?? 200 : 200
    if (status === 'disconnect') return req.socket.destroy()
    res.statusCode = status
    res.end('{}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  process.env.EUREKA_AGENT_TOKEN = jwt({ aud: `http://127.0.0.1:${server.address().port}` })
  // The token is read when the class is created.
  const { Telemetry } = require('../src/telemetry')
  telemetry = new Telemetry({ retryDelays: [1, 1, 1] })
})

afterEach(async () => {
  if (originalToken === undefined) delete process.env.EUREKA_AGENT_TOKEN
  else process.env.EUREKA_AGENT_TOKEN = originalToken
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
})

test('results are uploaded once if that works', async () => {
  const res = await upload()
  assert.equal(res.status, 200)
  assert.equal(uploads().length, 1)
  assert.equal(JSON.parse(uploads()[0].body).isLatestCommit, true)
})

test('results are uploaded again after temporary problems, each time with a new token', async () => {
  uploadResponses = ['disconnect', 503, 429]
  const res = await upload()

  assert.equal(res.status, 200)
  assert.equal(uploads().length, 4)
  assert.equal(new Set(uploads().map(({ authorization }) => authorization)).size, 4)
  assert.equal(new Set(uploads().map(({ body }) => body)).size, 1)
  assert.equal(failures().length, 0)
})

test('results are uploaded again if the token was temporarily not available', async () => {
  tokenResponses = [502]
  const res = await upload()

  assert.equal(res.status, 200)
  assert.equal(uploads().length, 1)
  assert.equal(failures().length, 0)
})

test('the scan fails once after the last attempt', async () => {
  uploadResponses = [500, 500, 500, 500, 500]
  const res = await upload()

  assert.equal(res.status, 500)
  assert.equal(uploads().length, 4)
  assert.equal(failures().length, 1)
})

test('the scan fails if the server can not be reached', async () => {
  uploadResponses = Array(4).fill('disconnect')

  await assert.rejects(upload(), { message: 'fetch failed' })
  assert.equal(uploads().length, 4)
  assert.equal(failures().length, 1)
})

for (const status of [400, 401, 409, 413]) {
  test(`results are not uploaded again after ${status}`, async () => {
    uploadResponses = [status]
    const res = await upload()

    assert.equal(res.status, status)
    assert.equal(uploads().length, 1)
    assert.equal(failures().length, 1)
  })
}

test('results are not uploaded if the token is refused', async () => {
  tokenResponses = [403]

  await assert.rejects(upload(), /could not be authorized/)
  assert.equal(uploads().length, 0)
  assert.equal(failures().length, 1)
})
