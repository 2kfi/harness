import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { MCPServerConfig } from "../config.js";
import type { RuntimeTool, ToolDefinition } from "../types.js";

interface ConnectedServer { client: Client; close: () => Promise<void> }

export interface MCPServerStatus {
  name: string;
  transport: "stdio" | "http";
  state: "disabled" | "connecting" | "connected" | "failed";
  tool_count: number;
  diagnostic?: string;
}

export class MCPClientHub {
  private readonly servers = new Map<string, ConnectedServer>();
  private readonly tools = new Map<string, RuntimeTool>();
  private readonly status = new Map<string, MCPServerStatus>();

  async connectConfigured(configs: Record<string, MCPServerConfig>): Promise<string[]> {
    const connected: string[] = [];
    for (const [name, config] of Object.entries(configs)) {
      if (config.enabled === false) {
        this.status.set(name, { name, transport: config.transport, state: "disabled", tool_count: 0 });
        continue;
      }
      try {
        await this.connect(name, config);
        connected.push(name);
      } catch {
        // Transport diagnostics can embed endpoints or credentials; keep them out of logs.
        process.stderr.write("[mcp] Could not connect '" + name + "' (endpoint and credentials redacted).\n");
      }
    }
    return connected;
  }

  listServerStatus(): MCPServerStatus[] {
    return [...this.status.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  async connect(name: string, config: MCPServerConfig): Promise<void> {
    this.status.set(name, { name, transport: config.transport, state: "connecting", tool_count: 0 });
    const client = new Client({ name: "2kfi-harness", version: "0.1.0" });
    let transport: StdioClientTransport | StreamableHTTPClientTransport;
    try {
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
        const functionName = "mcp__" + normalize(name).slice(0, 15) + "__" + normalize(tool.name).slice(0, 40);
        const definition: ToolDefinition = {
          type: "function",
          function: {
            name: functionName,
            description: "[MCP:" + name + "] " + (tool.description ?? tool.name),
            parameters: (tool.inputSchema ?? { type: "object", properties: {} }) as Record<string, unknown>,
          },
        };
        this.tools.set(functionName, {
          definition,
          execute: async args => {
            const result = await client.callTool({ name: tool.name, arguments: args });
            const textContent = (result.content ?? []).map(item => {
              if (item.type === "text") return item.text;
              return JSON.stringify(item);
            }).join("\n");
            return result.isError ? "MCP tool error: " + textContent : textContent || JSON.stringify(result.structuredContent ?? result);
          },
        });
      }
      this.status.set(name, { name, transport: config.transport, state: "connected", tool_count: response.tools.length });
    } catch (error) {
      this.status.set(name, {
        name, transport: config.transport, state: "failed", tool_count: 0,
        diagnostic: "Connection failed. Endpoint and credentials are intentionally redacted.",
      });
      await client.close().catch(() => undefined);
      throw error;
    }
  }

  listTools(): RuntimeTool[] { return [...this.tools.values()]; }

  async close(): Promise<void> {
    await Promise.all([...this.servers.values()].map(server => server.close().catch(() => undefined)));
    this.servers.clear();
    this.tools.clear();
    this.status.clear();
  }
}

function normalize(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32);
}
