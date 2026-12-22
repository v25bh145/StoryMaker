import http from 'node:http'

export async function fakeModel(reply: (system: string, input: string) => unknown | Promise<unknown>) {
  const server = http.createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const input = JSON.parse(Buffer.concat(chunks).toString())
      const result = await reply(input.messages[0].content, input.messages[1].content)
      const content = typeof result === 'string' ? result : JSON.stringify(result)
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] }))
    } catch {
      response.writeHead(400).end()
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const endpoint = server.address() as { port: number }
  return { baseUrl: `http://127.0.0.1:${endpoint.port}/v1`, close: () => server.close() }
}
