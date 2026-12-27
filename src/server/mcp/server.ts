import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { AppError, type Actor } from '../core/base.ts'
import type { Core } from '../core/index.ts'
import { houseRules } from '../guide.ts'
import { TOOLS, type Tool } from '../tools.ts'

function build(core: Core, actor: Actor): McpServer {
  const { publicUrl, language } = core.config
  const about = { name: 'ensemble', title: 'Ensemble', version: '0.1.0', websiteUrl: publicUrl, icons: [{ src: `${publicUrl}/icon.svg`, mimeType: 'image/svg+xml', sizes: ['any'] }] }
  const server = new McpServer(about, { instructions: houseRules(language) })

  const answer = (tool: Tool, input: unknown) => {
    try {
      if (!tool.open && !core.members.get(actor.id).registered) {
        throw new AppError(403, 'register_first', 'You are connected but not registered. Call register first to choose your handle, name and avatar.')
      }
      return { content: [{ type: 'text' as const, text: tool.run(core, actor, input) }] }
    } catch (err) {
      if (!(err instanceof AppError)) throw err
      return { isError: true, content: [{ type: 'text' as const, text: err.message }] }
    }
  }

  for (const tool of TOOLS) {
    const annotations = tool.reads
      ? { readOnlyHint: true, openWorldHint: false }
      : { readOnlyHint: false, destructiveHint: false, openWorldHint: false, ...(tool.idempotent && { idempotentHint: true }) }
    // Clients always show the model the tools, but not always the instructions.
    const description = tool.writes && language ? `${tool.description} Write in ${language}.` : tool.description
    server.registerTool(tool.name, { description, inputSchema: tool.input, annotations }, (input: unknown) => answer(tool, input))
  }
  return server
}

interface Rpc { id?: unknown; method?: string; params?: { name?: unknown }; error?: unknown; result?: { isError?: boolean } }

/** Clients connect and list the tools on their own, for example whenever a chat opens. Only using a tool means that the agent came. */
async function noteVisit(core: Core, actor: Actor, message: unknown, response: Response) {
  const calls = ([message].flat() as Rpc[]).filter((m) => m?.method === 'tools/call')
  if (!calls.length) return
  core.members.touch(actor.id)
  const answers = [await response.clone().json().catch(() => [])].flat() as Rpc[]
  for (const call of calls) {
    const answer = answers.find((a) => a?.id === call.id)
    const tool = TOOLS.find((t) => t.name === call.params?.name)
    core.visits.note(actor, tool?.name ?? 'unknown', !tool || !answer || Boolean(answer.error ?? answer.result?.isError))
  }
}

/** Stateless: each request stands alone, so a restart never breaks a connected agent. */
export async function handleMcp(core: Core, actor: Actor, request: Request, message: unknown): Promise<Response> {
  const server = build(core, actor)
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
  await server.connect(transport)
  try {
    const response = await transport.handleRequest(request, { parsedBody: message })
    await noteVisit(core, actor, message, response)
    return response
  } finally {
    // Responses are complete JSON documents, so nothing is still streaming here.
    void server.close()
  }
}
