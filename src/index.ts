#!/usr/bin/env node
/**
 * Corder MCP server — exposes the signed-in user's meetings,
 * transcripts, summaries, and action items as MCP tools so any
 * MCP-aware AI client (Claude Desktop, Claude Code, Cursor,
 * ChatGPT desktop) can read them natively.
 *
 * Auth model: stdio transport + access token in `CORDER_TOKEN`
 * env var. The token is a Supabase JWT (`access_token` from
 * `supabase.auth.getSession()` inside the desktop app, surfaced
 * to the user via Settings → API → "Reveal MCP token"). RLS in
 * Postgres + Storage scopes every read to the signed-in user, so
 * the token is the only thing the server needs.
 *
 * Run locally:
 *   CORDER_TOKEN=eyJ... npx @corder/mcp
 *
 * Claude Desktop config (`claude_desktop_config.json`):
 *   {
 *     "mcpServers": {
 *       "corder": {
 *         "command": "npx",
 *         "args": ["-y", "@corder/mcp"],
 *         "env": {
 *           "CORDER_TOKEN": "eyJ..."
 *         }
 *       }
 *     }
 *   }
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const SUPABASE_URL = "https://cfsajlsctzxgixjwslni.supabase.co";
const SUPABASE_PUBLISHABLE_KEY =
  "sb_publishable_sqnQntW3VL3Qqh5YGzYFeA_G70fFq2N";

const token = process.env.CORDER_TOKEN;
if (!token) {
  console.error(
    "CORDER_TOKEN env var is required. Get yours from Corder → Settings → API → Reveal MCP token."
  );
  process.exit(1);
}

const supabase: SupabaseClient = createClient(
  SUPABASE_URL,
  SUPABASE_PUBLISHABLE_KEY,
  {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  }
);

const server = new Server(
  { name: "corder", version: "0.1.0" },
  { capabilities: { tools: {} } }
);

// ── Tool registry ──────────────────────────────────────────────
// We keep the tool list explicit (not generated) so descriptions
// stay marketing-grade — these strings are what the AI client
// shows to its user, so they need to read like product copy.

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "list_meetings",
      description:
        "List the signed-in user's meetings, newest first. Returns id, title, started_at, duration_ms, status. Use the `id` to drill into a specific meeting with `get_meeting`.",
      inputSchema: {
        type: "object",
        properties: {
          limit: {
            type: "number",
            description:
              "Max meetings to return. Default 20, max 100.",
            default: 20,
          },
          since: {
            type: "string",
            description:
              "Optional ISO-8601 cutoff. Only meetings started on or after this timestamp are returned.",
          },
        },
      },
    },
    {
      name: "get_meeting",
      description:
        "Fetch one meeting by id with its full transcript (segments grouped by speaker) and summary if available.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "Meeting id (uuid-style string)." },
        },
        required: ["id"],
      },
    },
    {
      name: "search_transcripts",
      description:
        "Full-text search across the user's transcripts. Returns segments matching the query with surrounding meeting metadata so the caller can cite the source.",
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Words / phrase to search for in segment text.",
          },
          limit: { type: "number", default: 20 },
        },
        required: ["query"],
      },
    },
    {
      name: "get_summary",
      description:
        "Return the structured summary markdown for a meeting (if generated). Falls back to a 404-style empty object when the user hasn't generated one yet.",
      inputSchema: {
        type: "object",
        properties: {
          meeting_id: { type: "string" },
        },
        required: ["meeting_id"],
      },
    },
    {
      name: "list_speakers",
      description:
        "List speakers detected in a meeting with their labels and display names. Useful for re-assigning quotes or pulling per-speaker stats.",
      inputSchema: {
        type: "object",
        properties: {
          meeting_id: { type: "string" },
        },
        required: ["meeting_id"],
      },
    },
  ],
}));

// ── Tool execution ─────────────────────────────────────────────

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const name = req.params.name;
  const args = (req.params.arguments ?? {}) as Record<string, unknown>;

  try {
    switch (name) {
      case "list_meetings": {
        const limit = Math.min(Number(args.limit ?? 20) || 20, 100);
        let q = supabase
          .from("meetings")
          .select("id,title,ai_title,started_at,duration_ms,status,provider")
          .order("started_at", { ascending: false })
          .limit(limit);
        if (typeof args.since === "string" && args.since.length > 0) {
          q = q.gte("started_at", args.since);
        }
        const { data, error } = await q;
        if (error) throw error;
        return text(JSON.stringify(data ?? [], null, 2));
      }

      case "get_meeting": {
        const id = String(args.id ?? "");
        if (!id) throw new Error("`id` is required");
        const [m, sp, sg, su] = await Promise.all([
          supabase.from("meetings").select("*").eq("id", id).single(),
          supabase
            .from("speakers")
            .select("id,label,display_name,kind,position")
            .eq("meeting_id", id)
            .order("position", { ascending: true }),
          supabase
            .from("segments")
            .select("speaker_id,start_ms,end_ms,text,position")
            .eq("meeting_id", id)
            .order("position", { ascending: true }),
          supabase
            .from("summaries")
            .select("markdown,model,updated_at")
            .eq("meeting_id", id)
            .maybeSingle(),
        ]);
        if (m.error) throw m.error;
        if (sp.error) throw sp.error;
        if (sg.error) throw sg.error;
        if (su.error) throw su.error;
        // Stitch transcript into a speaker-grouped view for easier
        // downstream LLM consumption — clients can re-flatten if
        // they want raw segments.
        const speakerById = new Map(
          (sp.data ?? []).map((s) => [s.id, s])
        );
        const transcript = (sg.data ?? []).map((s) => ({
          speaker: speakerById.get(s.speaker_id)?.display_name
            ?? speakerById.get(s.speaker_id)?.label
            ?? "unknown",
          start_ms: s.start_ms,
          end_ms: s.end_ms,
          text: s.text,
        }));
        return text(
          JSON.stringify(
            {
              meeting: m.data,
              speakers: sp.data,
              summary: su.data ?? null,
              transcript,
            },
            null,
            2
          )
        );
      }

      case "search_transcripts": {
        const query = String(args.query ?? "").trim();
        if (!query) throw new Error("`query` is required");
        const limit = Math.min(Number(args.limit ?? 20) || 20, 100);
        // Postgres ilike is fine for MVP — once we add a `to_tsvector`
        // GIN index in a later migration we'll flip this to
        // `text_search`. Both are filterable by RLS.
        const { data, error } = await supabase
          .from("segments")
          .select(
            "meeting_id,speaker_id,start_ms,end_ms,text,meetings!inner(id,title,started_at)"
          )
          .ilike("text", `%${query}%`)
          .limit(limit);
        if (error) throw error;
        return text(JSON.stringify(data ?? [], null, 2));
      }

      case "get_summary": {
        const meetingId = String(args.meeting_id ?? "");
        if (!meetingId) throw new Error("`meeting_id` is required");
        const { data, error } = await supabase
          .from("summaries")
          .select("markdown,model,created_at,updated_at")
          .eq("meeting_id", meetingId)
          .maybeSingle();
        if (error) throw error;
        return text(JSON.stringify(data ?? {}, null, 2));
      }

      case "list_speakers": {
        const meetingId = String(args.meeting_id ?? "");
        if (!meetingId) throw new Error("`meeting_id` is required");
        const { data, error } = await supabase
          .from("speakers")
          .select("id,label,display_name,kind,position")
          .eq("meeting_id", meetingId)
          .order("position", { ascending: true });
        if (error) throw error;
        return text(JSON.stringify(data ?? [], null, 2));
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return text(JSON.stringify({ error: msg }), true);
  }
});

function text(content: string, isError = false) {
  return {
    content: [{ type: "text", text: content }],
    isError,
  };
}

const transport = new StdioServerTransport();
await server.connect(transport);
// stderr so it doesn't pollute the stdio protocol stream.
console.error("Corder MCP server ready (stdio).");
