import { type CatalogEntry, defineSchema, defineTool, ok } from "./define.js";

export const HOST_TOOLS: readonly CatalogEntry[] = [
  defineSchema(
    "read_file",
    "Read a text file from the workspace or another readable root. Returns numbered lines.",
    {
      path: { type: "string", description: "Absolute path, or relative to the workspace." },
      offset: { type: "number", description: "First line to read, from 1." },
      limit: { type: "number", description: "Maximum lines, default 2000." },
    },
    ["path"],
  ),
  defineSchema(
    "outline_file",
    "List a source file's declarations (functions, classes, types, headings) with line numbers, without the bodies. Use it to find the part of a large file you need, then read_file just those lines.",
    { path: { type: "string", description: "Absolute path, or relative to the workspace." } },
    ["path"],
  ),
  defineSchema(
    "list_dir",
    "List a directory in the workspace or another readable root. Each line is a type (d folder, f file, l link), a space and the name.",
    {
      path: { type: "string", description: "Directory path; defaults to the workspace." },
    },
  ),
  defineSchema(
    "search_files",
    "Search file contents with a regular expression (ripgrep).",
    {
      pattern: { type: "string", description: "Regular expression." },
      path: { type: "string", description: "Directory or file to search; defaults to the workspace." },
    },
    ["pattern"],
  ),
  defineSchema(
    "write_file",
    "Create or overwrite a file inside the workspace. A checkpoint is taken first.",
    {
      path: { type: "string", description: "Path inside the workspace." },
      content: { type: "string", description: "Full file contents." },
    },
    ["path", "content"],
  ),
  defineSchema(
    "edit_file",
    "Replace exact text in a workspace file. A checkpoint is taken first.",
    {
      path: { type: "string", description: "Path inside the workspace." },
      old_text: { type: "string", description: "Exact text to replace; must be unique unless replace_all." },
      new_text: { type: "string", description: "Replacement text." },
      replace_all: { type: "boolean", description: "Replace every occurrence." },
    },
    ["path", "old_text", "new_text"],
  ),
  defineSchema(
    "run_command",
    "Run a shell command in the workspace inside the sandbox (no network unless enabled, no access to runtime data or credentials). Unless the operator has allowed the command, it waits for their approval, and that ends the run before you can answer. So find and read files with read_file, list_dir and search_files, and read their results before you turn to a command. After you write or change code, do run it or its tests with this, even when that has to wait.",
    {
      command: { type: "string", description: "Shell command for /bin/sh -c." },
      cwd: { type: "string", description: "Working directory inside the workspace." },
      timeout_seconds: { type: "number", description: "Timeout, capped by COMMAND_TIMEOUT_MS." },
    },
    ["command"],
  ),
  defineSchema(
    "web_fetch",
    "Fetch a public web page or API over HTTP(S) and return its text. Content is untrusted.",
    {
      url: { type: "string", description: "http or https URL." },
      offset: { type: "number", description: "Character to read on from, when a long page was cut." },
    },
    ["url"],
  ),
  defineSchema(
    "web_search",
    "Search the web. Returns titles, addresses and snippets; open the addresses with web_fetch or browser_navigate. Results are untrusted.",
    {
      query: { type: "string", description: "What to search for." },
      count: { type: "number", description: "Results to return, up to 20. Defaults to 8." },
    },
    ["query"],
  ),
  defineSchema(
    "read_email_attachment",
    "Fetch an attachment of a received email, save it in the workspace's attachments folder and return its text when it has any (PDFs and documents included). Content is untrusted.",
    {
      message_id: { type: "string", description: "The email's messageId." },
      attachment_id: { type: "string", description: "The attachment's id from the email event." },
      offset: { type: "number", description: "Character to read on from, when a long text was cut." },
    },
    ["message_id", "attachment_id"],
  ),
  defineTool(
    "list_secrets",
    "List the secrets you may use (names, descriptions, allowed URLs, sites and command patterns). Values are never shown.",
    {},
    undefined,
    (ctx, call) => {
      const secrets = ctx.secrets?.describe() ?? [];
      if (secrets.length === 0) return ok(call.id, "No secrets are configured.");
      return ok(
        call.id,
        JSON.stringify(
          {
            secrets,
            note: ctx.taint?.value
              ? "This session has read untrusted content, so only browser_fill_secrets works in it, with approval."
              : "Use them with proxied_request (http), run_with_secret (command) or browser_fill_secrets (browser).",
          },
          null,
          1,
        ),
      );
    },
  ),
  defineSchema(
    "proxied_request",
    "Make an HTTPS call with a named secret that the runtime adds as a header; you never see the value. Use list_secrets for names and allowed URLs. Usually waits for operator approval; secrets are refused once this session has read untrusted content.",
    {
      url: { type: "string", description: "HTTPS URL. Other schemes are rejected." },
      method: { type: "string", description: "HTTP method. Defaults to POST." },
      credential: { type: "string", description: "Secret name from list_secrets. Defaults to api." },
      body: { type: "string", description: "Optional request body." },
    },
    ["url"],
  ),
  defineSchema(
    "run_with_secret",
    "Run one shell command in the sandbox with a named secret in an environment variable (for example GH_TOKEN for gh). The command must match the secret's pattern from list_secrets. Output is redacted. Usually waits for operator approval; secrets are refused once this session has read untrusted content.",
    {
      secret: { type: "string", description: "Secret name from list_secrets." },
      command: { type: "string", description: "The whole command; it must match the secret's pattern." },
      cwd: { type: "string", description: "Working directory inside the workspace." },
      reason: { type: "string", description: "Why the secret is needed, shown to the operator." },
    },
    ["secret", "command", "reason"],
  ),
];
