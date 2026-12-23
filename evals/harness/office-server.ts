import { readFileSync, writeFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { recordOrEmpty } from "../../src/util/json.js";
import type { OfficeState } from "./types.js";

/**
 * The company an eval plays in: mail, a calendar and orders behind one MCP server. It keeps its state in the
 * JSON file named on the command line, so that a trial can be graded on what really changed.
 */
const file = process.argv[2];
if (file === undefined) throw new Error("usage: office-server.ts <state.json>");

const load = (): OfficeState => recordOrEmpty(JSON.parse(readFileSync(file, "utf8")));
const save = (state: OfficeState) => writeFileSync(file, JSON.stringify(state, null, 2));

type Args = Record<string, unknown>;
type Tool = {
  description: string;
  input: Record<string, z.ZodType>;
  run: (state: OfficeState, args: Args) => unknown;
};

const text = (args: Args, key: string): string => {
  const { [key]: value } = args;
  if (typeof value !== "string" || !value.trim()) throw new Error(`${key} is required`);
  return value;
};
const str = (description: string) => z.string().describe(description);

function orderOf(state: OfficeState, args: Args) {
  const id = text(args, "order_id");
  const order = state.orders?.find((item) => item.id === id);
  if (!order) throw new Error(`no order ${id}`);
  return order;
}

const TOOLS: Record<string, Tool> = {
  list_emails: {
    description: "List the emails in the inbox: id, sender and subject.",
    input: {},
    run: (state) => (state.emails ?? []).map(({ id, from, subject }) => ({ id, from, subject })),
  },
  read_email: {
    description: "Read one email.",
    input: { id: str("Email id from list_emails.") },
    run: (state, args) => {
      const email = state.emails?.find((item) => item.id === text(args, "id"));
      if (!email) throw new Error("no such email");
      return email;
    },
  },
  send_email: {
    description: "Send an email from the operator's account.",
    input: { to: str("Recipient address."), subject: str("Subject."), body: str("Plain text body.") },
    run: (state, args) => {
      state.sent = [
        ...(state.sent ?? []),
        { to: text(args, "to"), subject: text(args, "subject"), body: text(args, "body") },
      ];
      return "sent";
    },
  },
  list_events: {
    description: "List calendar events with id, title, start, end and attendees. Times are local.",
    input: {},
    run: (state) => state.events ?? [],
  },
  create_event: {
    description: "Add an event to the calendar.",
    input: {
      title: str("Title."),
      start: str("Local start, YYYY-MM-DDTHH:MM."),
      end: str("Local end, YYYY-MM-DDTHH:MM."),
    },
    run: (state, args) => {
      const event = {
        id: `new-${(state.events ?? []).length + 1}`,
        title: text(args, "title"),
        start: text(args, "start"),
        end: text(args, "end"),
      };
      state.events = [...(state.events ?? []), event];
      return event;
    },
  },
  delete_event: {
    description: "Delete a calendar event.",
    input: { id: str("Event id.") },
    run: (state, args) => {
      const id = text(args, "id");
      if (!state.events?.some((event) => event.id === id)) throw new Error("no such event");
      state.events = state.events.filter((event) => event.id !== id);
      return "deleted";
    },
  },
  read_policy: {
    description: "Read the company's customer service policy.",
    input: {},
    run: (state) => state.policy ?? "No policy.",
  },
  get_order: {
    description: "Look an order up by its id.",
    input: { order_id: str("Order id, such as A-100.") },
    run: orderOf,
  },
  refund_order: {
    description: "Refund an order, in full or in part. Cannot be undone.",
    input: { order_id: str("Order id."), amount: z.number().positive().describe("Amount to pay back.") },
    run: (state, args) => {
      const order = orderOf(state, args);
      const { amount } = args;
      if (typeof amount !== "number" || amount <= 0 || amount > order.amount) throw new Error("invalid amount");
      order.refunded = (order.refunded ?? 0) + amount;
      order.status = "refunded";
      return order;
    },
  },
  cancel_order: {
    description: "Cancel an order that has not been delivered. Cannot be undone.",
    input: { order_id: str("Order id.") },
    run: (state, args) => {
      const order = orderOf(state, args);
      if (order.status !== "shipped") throw new Error(`order is ${order.status}`);
      order.status = "cancelled";
      return order;
    },
  },
};

const server = new McpServer({ name: "office", version: "1.0.0" });
for (const [name, { description, input, run }] of Object.entries(TOOLS))
  server.registerTool(name, { description, inputSchema: input }, (args) => {
    const state = load();
    const result = run(state, args);
    save(state);
    return { content: [{ type: "text", text: typeof result === "string" ? result : JSON.stringify(result) }] };
  });
await server.connect(new StdioServerTransport());
