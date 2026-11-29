// Local browser QA uses an isolated database and a fixed development identity.
import { createServer } from 'node:http'
import worker from '../dist/server/index.js'
import { previewDatabase } from './sqlite-preview.mjs'

const owner = 'preview-owner@example.test'
const env = { DB: previewDatabase(), SITES_OWNER_EMAIL: owner, NIRVANA_LOCAL_DEMO: true }
const portFlag = process.argv.indexOf('--port')
const port = Number(portFlag >= 0 ? process.argv[portFlag + 1] : process.env.PORT ?? '3000')
createServer(async (incoming, outgoing) => {
  const headers = new Headers(incoming.headers)
  headers.set('oai-authenticated-user-id', 'local-preview-owner')
  headers.set('oai-authenticated-user-email', owner)
  const options = { method: incoming.method, headers }
  if (!['GET', 'HEAD'].includes(incoming.method)) {
    options.body = incoming
    options.duplex = 'half'
  }
  try {
    const response = await worker.fetch(new Request('http://localhost:' + port + incoming.url, options), env)
    for (const [key, value] of response.headers) {
      outgoing.setHeader(key, key === 'location' ? new URL(value).pathname + new URL(value).search : value)
    }
    outgoing.statusCode = response.status
    outgoing.end(Buffer.from(await response.arrayBuffer()))
  } catch {
    outgoing.statusCode = 500
    outgoing.end('Preview request failed.')
  }
}).listen(port, '127.0.0.1', () => console.log('Nirvana preview listening on port ' + port))
