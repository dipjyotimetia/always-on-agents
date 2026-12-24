import type {
  ApprovalMode,
  AuthType,
  ElicitationField,
  ElicitationRequestView,
  JwtAlg,
  LogLevel,
  McpCapabilityConfig,
  McpFeatures,
  McpRoot,
  PublicMcpServer,
} from "../../../src/http/ui/types.js";
import { plural } from "./format.js";

/** The MCP server form as plain data: what to show, and the body to save. Pure. */

export type McpDraft = {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  authType: AuthType;
  headerName: string;
  clientId: string;
  scopes: string;
  issuer: string;
  idpIssuer: string;
  idpClientId: string;
  algorithm: JwtAlg;
  approval: ApprovalMode;
  logLevel: LogLevel | "";
  features: McpFeatures;
  capabilities: McpCapabilityConfig;
  /** One per line: a URI, then an optional name. */
  roots: string;
  /** Always empty on load: the server never sends stored secrets back, and an empty one keeps what is stored. */
  token: string;
  clientSecret: string;
  privateKeyPem: string;
  idpClientSecret: string;
};

export const AUTH_LABELS: Record<AuthType, string> = {
  none: "No sign-in",
  bearer: "Bearer token",
  header: "Key in a header",
  oauth: "OAuth sign-in (you approve in the browser)",
  client_credentials: "OAuth client credentials",
  private_key_jwt: "OAuth with a private key",
  enterprise: "Company sign-in (enterprise-managed)",
};

export const APPROVAL_LABELS: Record<ApprovalMode, string> = {
  always: "Ask me before every call",
  writes: "Ask me before calls that change something",
  never: "Never ask",
};

/** Which sign-in fields each type uses. */
export const usesClient = (type: AuthType) =>
  type === "oauth" || type === "client_credentials" || type === "private_key_jwt" || type === "enterprise";
export const usesClientSecret = (type: AuthType) =>
  type === "oauth" || type === "client_credentials" || type === "enterprise";
export const needsIssuer = (type: AuthType) => usesClient(type) && type !== "oauth";
/** The person signs in to these in the browser. */
export const signsIn = (type: AuthType) => type === "oauth" || type === "enterprise";
const usesToken = (type: AuthType) => type === "bearer" || type === "header";

const BLANK: McpDraft = {
  id: "",
  name: "",
  url: "",
  enabled: true,
  authType: "none",
  headerName: "",
  clientId: "",
  scopes: "",
  issuer: "",
  idpIssuer: "",
  idpClientId: "",
  algorithm: "RS256",
  approval: "writes",
  logLevel: "",
  features: { tools: true, resources: false, prompts: false, skills: false },
  capabilities: { elicitationForm: true, elicitationUrl: false, roots: false, sampling: false, samplingTools: false },
  roots: "",
  token: "",
  clientSecret: "",
  privateKeyPem: "",
  idpClientSecret: "",
};

export function draftFrom(server: PublicMcpServer | null): McpDraft {
  if (!server) return BLANK;
  const { id, name, url, enabled, authType, headerName, clientId, scopes, issuer, idpIssuer, idpClientId } = server;
  const { algorithm, approval, logLevel, features, capabilities, roots } = server;
  return {
    ...BLANK,
    id,
    name,
    url,
    enabled,
    authType,
    headerName,
    clientId,
    scopes,
    issuer,
    idpIssuer,
    idpClientId,
    algorithm,
    approval,
    logLevel,
    features,
    capabilities,
    roots: roots.map((root) => (root.name ? `${root.uri} ${root.name}` : root.uri)).join("\n"),
  };
}

function parseRootLines(text: string): McpRoot[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [uri = "", ...rest] = line.split(/\s+/);
      const name = rest.join(" ");
      return name ? { uri, name } : { uri };
    });
}

/** The request body: ids and secrets only when set, so an untouched secret keeps its stored value. */
export function saveBody(draft: McpDraft): Record<string, unknown> {
  const { id, token, clientSecret, privateKeyPem, idpClientSecret, roots, ...settings } = draft;
  return {
    ...settings,
    roots: parseRootLines(roots),
    ...(id ? { id } : {}),
    ...(usesToken(draft.authType) && token ? { token: token.trim() } : {}),
    ...(usesClientSecret(draft.authType) && clientSecret ? { clientSecret } : {}),
    ...(draft.authType === "private_key_jwt" && privateKeyPem ? { privateKeyPem } : {}),
    ...(draft.authType === "enterprise" && idpClientSecret ? { idpClientSecret } : {}),
  };
}

export type ElicitationAnswer = Record<string, string | boolean | string[]>;

/** Every request answered the same way for a decline; otherwise the typed values, plus the action a link needs. */
export function elicitationAnswers(
  requests: readonly ElicitationRequestView[],
  values: Readonly<Record<string, ElicitationAnswer>>,
  action: "accept" | "decline",
): Record<string, ElicitationAnswer> {
  return Object.fromEntries(
    requests.map((request) => [
      request.key,
      action === "decline" ? { action } : { ...values[request.key], ...(request.mode === "url" ? { action } : {}) },
    ]),
  );
}

/** The server's defaults, for the operator to keep or change. They are what the form shows, so they are what it sends. */
export function startingAnswers(requests: readonly ElicitationRequestView[]): Record<string, ElicitationAnswer> {
  return Object.fromEntries(
    requests.map((request) => [
      request.key,
      Object.fromEntries(
        (request.fields ?? []).flatMap((field) =>
          field.default === undefined
            ? []
            : [[field.name, typeof field.default === "number" ? String(field.default) : field.default]],
        ),
      ),
    ]),
  );
}

/** "at least 1 choice", "2 to 20 characters", or only the numbers without a noun. */
function range(least: number | undefined, most: number | undefined, noun?: string): string | undefined {
  const count = (n: number) => (noun ? plural(n, noun) : String(n));
  if (least !== undefined && most !== undefined)
    return least === most ? `exactly ${count(least)}` : `${least} to ${count(most)}`;
  if (least !== undefined) return `at least ${count(least)}`;
  return most === undefined ? undefined : `at most ${count(most)}`;
}

const KINDS = {
  email: "an email address",
  uri: "a full address such as https://example.com",
  date: "a date",
  "date-time": "a date and time, in this device's time zone",
} as const;

/** What a server allows, in words. Empty when it says nothing. */
export function limitsText(field: ElicitationField): string {
  const { type, format, minimum, maximum, minLength, maxLength, minItems, maxItems } = field;
  const parts = field.multiple
    ? [range(minItems || undefined, maxItems, "choice")]
    : type === "number" || type === "integer"
      ? [type === "integer" ? "a whole number" : undefined, range(minimum, maximum)]
      : field.enumValues
        ? []
        : [format && KINDS[format], range(minLength || undefined, maxLength, "character")];
  const text = parts.filter(Boolean).join(", ");
  return text ? `${text.charAt(0).toUpperCase()}${text.slice(1)}.` : "";
}

/** The same limits as attributes of the input, so that the browser says at once what is wrong. */
export function inputLimits(field: ElicitationField) {
  const { type, minimum, maximum, minLength, maxLength } = field;
  if (type === "integer")
    return {
      step: 1,
      // Steps count from the lowest value, so it has to be a whole number too.
      ...(minimum === undefined ? {} : { min: Math.ceil(minimum) }),
      ...(maximum === undefined ? {} : { max: maximum }),
    };
  if (type === "number")
    return {
      step: "any",
      ...(minimum === undefined ? {} : { min: minimum }),
      ...(maximum === undefined ? {} : { max: maximum }),
    };
  if (field.format === "date" || field.format === "date-time") return {};
  return {
    ...(minLength === undefined ? {} : { minLength }),
    ...(maxLength === undefined ? {} : { maxLength }),
  };
}

const two = (n: number) => String(n).padStart(2, "0");

/** A date and time as its input wants it: on this device's clock and without a zone. */
export function toLocalTime(value: string): string {
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return "";
  const day = `${String(at.getFullYear()).padStart(4, "0")}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
  return `${day}T${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`;
}

/** What was picked there as the server wants it, which is with a zone. Empty while it is not complete. */
export function fromLocalTime(value: string): string {
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? "" : at.toISOString();
}

/** A link from a server is shown only when it is a web address. */
export function webUrl(value: string | undefined): string | undefined {
  return value && /^https?:\/\//i.test(value) ? value : undefined;
}

/** The servers with one that was just saved, so its page can open before the list is read again. */
export function withServer<T extends Pick<PublicMcpServer, "id">>(servers: readonly T[], saved: T): T[] {
  return servers.some((server) => server.id === saved.id)
    ? servers.map((server) => (server.id === saved.id ? saved : server))
    : [...servers, saved];
}
