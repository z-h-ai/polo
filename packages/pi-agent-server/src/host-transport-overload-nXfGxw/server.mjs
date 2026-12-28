
import http2 from 'node:http2'
import { readFileSync } from 'node:fs'
const [key, cert] = [process.argv[2], process.argv[3]].map((p) => readFileSync(p))
const server = http2.createSecureServer({ key, cert, allowHTTP1: true })
// The compat 'request' handler serves BOTH h2 streams and allowHTTP1 h1
// requests; mixing it with a raw 'stream' handler double-dispatches h2.
server.on('request', (req, res) => {
  console.log('REQUEST:' + String(req.url ?? ''))
  res.writeHead(503, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ __type: 'ServiceUnavailableException' }))
})
server.listen(0, '127.0.0.1', () => {
  console.log('READY:' + server.address().port)
})
setInterval(() => {}, 1000)
process.on('SIGTERM', () => process.exit(0))
