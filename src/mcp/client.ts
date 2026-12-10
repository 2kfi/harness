import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { MCPServerConfig } from "../config.js";
import type { RuntimeTool, ToolDefinition } from "../types.js";

interface ConnectedServer { client: Client; close: () => Promise<void> }

export class MCPClientHub {
  private readonly servers = new Map<string, ConnectedServer>();
  private readonly tools = new Map<string, RuntimeTool>();

  async connectConfigured(configs: Record<string, MCPServerConfig>): Promise<string[]> {
    const connected: string[] = [];
    for (const [name, config] of Object.entries(configs)) {
      if (config.enabled === false) continue;
      try {
        await this.connect(name, config);
        connected.push(name);
      } catch (error) {
        process.stderr.write(`[mcp] Could not connect '${name}': ${error instanceof Error ? error.message : String(error)}\n`);
      }
    }
    return connected;
  }

  async connect(name: string, config: MCPServerConfig): Promise<void> {
    const client = new Client({ name: "2kfi-harness", version: "0.1.0" });
    let transport: StdioClientTransport | StreamableHTTPClientTransport;
    if (config.transport === "stdio") {
      if (!config.command) throw new Error("stdio MCP server requires a command");
      transport = new StdioClientTransport({
        command: config.command,
        args: config.args ?? [],
        env: { ...process.env, ...(config.env ?? {}) } as Record<string, string>,
      });
    } else {
      if (!config.url) throw new Error("http MCP server requires a URL");
      transport = new StreamableHTTPClientTransport(new URL(config.url), {
        ...(config.headers ? { requestInit: { headers: config.headers } } : {}),
      });
    }
    await client.connect(transport);
    this.servers.set(name, { client, close: () => client.close() });
    const response = await client.listTools();
    for (const tool of response.tools) {
      const functionName = `mcp__${normalize(name).slice(0, 15)}__${normalize(tool.name).slice(0, 40)}`;
      const definition: ToolDefinition = {
        type: "function",
        function: {
          name: functionName,
          description: `[MCP:${name}] ${tool.description ?? tool.name}`.slice(0, 900),
          parameters: (tool.inputSchema ?? { type: "object", properties: {} }) as Record<string, unknown>,
        },
      };
      this.tools.set(functionName, {
        definition,
        execute: async args => {
          const result = await client.callTool({ name: tool.name, arguments: args });
          const content = (result.content ?? []).map(item => {
            if (item.type === "text") return item.text;
            return JSON.stringify(item);
          }).join("\n");
          return result.isError ? `MCP tool error: ${content}` : content || JSON.stringify(result.structuredContent ?? result);
        },
      });
    }
  }

  listTools(): RuntimeTool[] { return [...this.tools.values()]; }

  async close(): Promise<void> {
    await Promise.all([...this.servers.values()].map(server => server.close().catch(() => undefined)));
    this.servers.clear();
    this.tools.clear();
  }
}

function normalize(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32);
}
