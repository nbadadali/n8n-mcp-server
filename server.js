import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { z } from "zod";

const N8N_BASE_URL = process.env.N8N_BASE_URL; // e.g. https://your-n8n.railway.app
const N8N_API_KEY = process.env.N8N_API_KEY;   // n8n Settings → API Keys
const AUTH_TOKEN  = process.env.MCP_AUTH_TOKEN; // secret you pick for Claude Desktop
const PORT = process.env.PORT || 3000;

// ── n8n REST helper ──────────────────────────────────────────────────────────
async function n8n(method, path, body) {
  const res = await fetch(`${N8N_BASE_URL}/api/v1${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-N8N-API-KEY": N8N_API_KEY,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`n8n ${method} ${path} → ${res.status}: ${text}`);
  return text ? JSON.parse(text) : {};
}

// ── MCP Server ───────────────────────────────────────────────────────────────
function buildMcpServer() {
  const server = new McpServer({ name: "n8n-mcp", version: "1.0.0" });

  // LIST WORKFLOWS
  server.tool("list_workflows", "List all workflows in n8n", {}, async () => {
    const data = await n8n("GET", "/workflows?limit=100");
    return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
  });

  // GET WORKFLOW
  server.tool("get_workflow", "Get a workflow by ID", {
    id: z.string().describe("Workflow ID"),
  }, async ({ id }) => {
    const data = await n8n("GET", `/workflows/${id}`);
    return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
  });

  // CREATE WORKFLOW
  server.tool("create_workflow", "Create a new workflow", {
    name: z.string().describe("Workflow name"),
    nodes: z.array(z.any()).describe("Array of n8n node objects"),
    connections: z.record(z.any()).describe("Node connections map"),
    settings: z.record(z.any()).optional().describe("Workflow settings"),
  }, async ({ name, nodes, connections, settings }) => {
    const data = await n8n("POST", "/workflows", {
      name,
      nodes,
      connections,
      settings: settings ?? {},
      staticData: null,
    });
    return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
  });

  // UPDATE WORKFLOW
  server.tool("update_workflow", "Update an existing workflow", {
    id: z.string().describe("Workflow ID"),
    name: z.string().optional(),
    nodes: z.array(z.any()).optional(),
    connections: z.record(z.any()).optional(),
    settings: z.record(z.any()).optional(),
  }, async ({ id, ...updates }) => {
    // Fetch current first so we don't wipe fields
    const current = await n8n("GET", `/workflows/${id}`);
    const merged = { ...current, ...updates };
    const data = await n8n("PUT", `/workflows/${id}`, merged);
    return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
  });

  // ACTIVATE / DEACTIVATE
  server.tool("activate_workflow", "Activate a workflow", {
    id: z.string(),
  }, async ({ id }) => {
    const data = await n8n("POST", `/workflows/${id}/activate`);
    return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
  });

  server.tool("deactivate_workflow", "Deactivate a workflow", {
    id: z.string(),
  }, async ({ id }) => {
    const data = await n8n("POST", `/workflows/${id}/deactivate`);
    return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
  });

  // DELETE WORKFLOW
  server.tool("delete_workflow", "Delete a workflow", {
    id: z.string(),
  }, async ({ id }) => {
    await n8n("DELETE", `/workflows/${id}`);
    return { content: [{ type: "text", text: `Workflow ${id} deleted.` }] };
  });

  // LIST EXECUTIONS
  server.tool("list_executions", "List recent executions", {
    workflowId: z.string().optional().describe("Filter by workflow ID"),
    limit: z.number().optional().default(20),
  }, async ({ workflowId, limit }) => {
    const qs = new URLSearchParams({ limit: String(limit) });
    if (workflowId) qs.set("workflowId", workflowId);
    const data = await n8n("GET", `/executions?${qs}`);
    return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
  });

  // GET EXECUTION
  server.tool("get_execution", "Get details of a specific execution", {
    id: z.string(),
  }, async ({ id }) => {
    const data = await n8n("GET", `/executions/${id}`);
    return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
  });

  return server;
}

// ── Express + SSE transport ──────────────────────────────────────────────────
const app = express();
const transports = {};

// Health check — PUBLIC (before auth)
app.get("/health", (_, res) => res.json({ ok: true }));

// Simple Bearer auth middleware
app.use((req, res, next) => {
  if (!AUTH_TOKEN) return next(); // skip if not set
  const header = req.headers["authorization"] ?? "";
  if (header !== `Bearer ${AUTH_TOKEN}`) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
});

app.get("/sse", async (req, res) => {
  const transport = new SSEServerTransport("/messages", res);
  transports[transport.sessionId] = transport;
  res.on("close", () => delete transports[transport.sessionId]);

  const mcpServer = buildMcpServer();
  await mcpServer.connect(transport);
});

app.post("/messages", express.json(), async (req, res) => {
  const sessionId = req.query.sessionId;
  const transport = transports[sessionId];
  if (!transport) return res.status(404).send("Session not found");
  await transport.handlePostMessage(req, res, req.body);
});

app.listen(PORT, () => console.log(`n8n MCP server running on port ${PORT}`));
