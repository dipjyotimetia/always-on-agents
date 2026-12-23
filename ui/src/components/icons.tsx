import type { ReactNode } from "react";
import type { ViewId } from "../lib/route.js";

/** Inline SVG icons (24px grid, 1.5 stroke, currentColor). Decorative: hidden from screen readers. */

function Icon({ children, size = 18 }: { children: ReactNode; size?: number }) {
  return (
    <svg
      className="icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

export const IconOverview = () => (
  <Icon>
    <rect x="3.5" y="3.5" width="7" height="7" rx="1.5" />
    <rect x="13.5" y="3.5" width="7" height="7" rx="1.5" />
    <rect x="3.5" y="13.5" width="7" height="7" rx="1.5" />
    <rect x="13.5" y="13.5" width="7" height="7" rx="1.5" />
  </Icon>
);
export const IconLive = () => (
  <Icon>
    <path d="M3 12h4l2.5-6 5 12 2.5-6H21" />
  </Icon>
);
export const IconChat = () => (
  <Icon>
    <path d="M20 15a2 2 0 0 1-2 2H8l-4 3.5V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2z" />
  </Icon>
);
export const IconApprovals = () => (
  <Icon>
    <path d="M12 3 4.5 6v5.5c0 4.5 3.2 8 7.5 9.5 4.3-1.5 7.5-5 7.5-9.5V6z" />
    <path d="m8.8 12 2.2 2.2 4.2-4.4" />
  </Icon>
);
export const IconBrowser = () => (
  <Icon>
    <rect x="3" y="4.5" width="18" height="15" rx="2" />
    <path d="M3 9h18M6.5 6.8h.01M9.5 6.8h.01" />
  </Icon>
);
export const IconPlugins = () => (
  <Icon>
    <path d="M9.5 5.5a2 2 0 1 1 4 0V7H17a1.5 1.5 0 0 1 1.5 1.5V11h-1a2 2 0 1 0 0 4h1v3A1.5 1.5 0 0 1 17 19.5H6A1.5 1.5 0 0 1 4.5 18V8.5A1.5 1.5 0 0 1 6 7h3.5z" />
  </Icon>
);
export const IconGoals = () => (
  <Icon>
    <circle cx="12" cy="12" r="8.5" />
    <circle cx="12" cy="12" r="4.5" />
    <circle cx="12" cy="12" r="0.8" fill="currentColor" />
  </Icon>
);
export const IconSchedules = () => (
  <Icon>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 7.5V12l3 2" />
  </Icon>
);
export const IconAgents = () => (
  <Icon>
    <rect x="5" y="7" width="14" height="12" rx="3" />
    <path d="M12 7V4M9 12.5h.01M15 12.5h.01M9.5 16h5" />
  </Icon>
);
export const IconMemory = () => (
  <Icon>
    <path d="M5 4.5h10a3 3 0 0 1 3 3v12H8a3 3 0 0 1-3-3z" />
    <path d="M5 16.5a3 3 0 0 1 3-3h10M9 8h5" />
  </Icon>
);
export const IconMcp = () => (
  <Icon>
    <path d="M9 7V3.5M15 7V3.5M6.5 7h11v4a5.5 5.5 0 0 1-11 0zM12 16.5v4" />
  </Icon>
);
export const IconUsage = () => (
  <Icon>
    <path d="M4 20h16M7 16.5V11M12 16.5V6.5M17 16.5v-4" />
  </Icon>
);
export const IconPolicy = () => (
  <Icon>
    <path d="M12 3 4.5 6v5.5c0 4.5 3.2 8 7.5 9.5 4.3-1.5 7.5-5 7.5-9.5V6z" />
    <path d="M12 8v5M12 16h.01" />
  </Icon>
);
export const IconSecrets = () => (
  <Icon>
    <circle cx="8" cy="15" r="4" />
    <path d="m11 12 8.5-8.5M16 7l2.5 2.5M14 9l2 2" />
  </Icon>
);
export const IconAudit = () => (
  <Icon>
    <path d="M6 3.5h9l3.5 3.5v13.5h-12.5z" />
    <path d="m9 13.5 2.2 2.2 4.3-4.7" />
  </Icon>
);
export const IconLogs = () => (
  <Icon>
    <path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01" />
  </Icon>
);
export const IconMore = () => (
  <Icon>
    <circle cx="5.5" cy="12" r="1.2" fill="currentColor" />
    <circle cx="12" cy="12" r="1.2" fill="currentColor" />
    <circle cx="18.5" cy="12" r="1.2" fill="currentColor" />
  </Icon>
);
export const IconSun = () => (
  <Icon>
    <circle cx="12" cy="12" r="4" />
    <path d="M12 2.5v2M12 19.5v2M4.6 4.6 6 6M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4 6 18M18 6l1.4-1.4" />
  </Icon>
);
export const IconMoon = () => (
  <Icon>
    <path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z" />
  </Icon>
);
export const IconSystem = () => (
  <Icon>
    <rect x="3" y="4.5" width="18" height="12" rx="2" />
    <path d="M8.5 20h7M12 16.5V20" />
  </Icon>
);
export const IconPause = () => (
  <Icon>
    <path d="M9 5.5v13M15 5.5v13" />
  </Icon>
);
export const IconPlay = () => (
  <Icon>
    <path d="M7.5 5v14l11-7z" />
  </Icon>
);
export const IconClose = () => (
  <Icon size={16}>
    <path d="M6 6l12 12M18 6 6 18" />
  </Icon>
);
export const IconCheck = () => (
  <Icon>
    <path d="m5 12.5 4.5 4.5L19 7.5" />
  </Icon>
);
export const IconAlert = () => (
  <Icon>
    <path d="M12 3.5 2.5 20h19z" />
    <path d="M12 10v4.5M12 17.5h.01" />
  </Icon>
);
export const IconBack = () => (
  <Icon>
    <path d="m14.5 5.5-6.5 6.5 6.5 6.5" />
  </Icon>
);
export const IconSend = () => (
  <Icon>
    <path d="M4 12 20 4l-6.5 16-2.5-6.5z" />
    <path d="m11 13.5 9-9.5" />
  </Icon>
);
export const IconPlus = () => (
  <Icon>
    <path d="M12 5v14M5 12h14" />
  </Icon>
);
export const IconSearch = () => (
  <Icon size={16}>
    <circle cx="11" cy="11" r="6.5" />
    <path d="m16 16 4 4" />
  </Icon>
);
export const IconHelp = () => (
  <Icon>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M9.6 9.5a2.5 2.5 0 1 1 3.4 2.3c-.6.3-1 .8-1 1.5v.4M12 16.8h.01" />
  </Icon>
);
export const IconSignOut = () => (
  <Icon>
    <path d="M14 4.5h4a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2h-4M10 16l-4-4 4-4M6 12h10" />
  </Icon>
);
export const IconHeart = () => (
  <Icon>
    <path d="M3 12h3.5l2-4 3 8 2-4H21" />
  </Icon>
);
export const IconMegaphone = () => (
  <Icon>
    <path d="M4 10v4h3l7 4V6L7 10z" />
    <path d="M17.5 9a4 4 0 0 1 0 6" />
  </Icon>
);
export const IconTool = () => (
  <Icon size={15}>
    <path d="M14.5 6.5a4 4 0 0 0-5.3 5.2L4 17l3 3 5.3-5.2a4 4 0 0 0 5.2-5.3l-2.5 2.5-2.5-.5-.5-2.5z" />
  </Icon>
);
export const IconHost = () => (
  <Icon>
    <rect x="4" y="4" width="16" height="7" rx="1.5" />
    <rect x="4" y="13" width="16" height="7" rx="1.5" />
    <path d="M8 7.5h.01M8 16.5h.01M12 7.5h4M12 16.5h4" />
  </Icon>
);
export const IconUser = () => (
  <Icon>
    <circle cx="12" cy="8.5" r="3.5" />
    <path d="M5 20a7 7 0 0 1 14 0" />
  </Icon>
);

export const IconWebhooks = () => (
  <Icon>
    <circle cx="6" cy="17" r="2.5" />
    <circle cx="18" cy="17" r="2.5" />
    <circle cx="12" cy="6.5" r="2.5" />
    <path d="M10.8 8.8 7.3 14.8M13.2 8.8l3.5 6M8.5 17h7" />
  </Icon>
);
export const IconCheckpoints = () => (
  <Icon>
    <path d="M4.5 12a7.5 7.5 0 1 0 2.4-5.5L4.5 8.7" />
    <path d="M4.5 4.5v4.2h4.2M12 8v4.2l2.8 1.8" />
  </Icon>
);

export const IconModels = () => (
  <Icon>
    <rect x="7" y="7" width="10" height="10" rx="2" />
    <path d="M10 3.5V7M14 3.5V7M10 17v3.5M14 17v3.5M3.5 10H7M3.5 14H7M17 10h3.5M17 14h3.5" />
  </Icon>
);

export const VIEW_ICONS: Record<ViewId, () => ReactNode> = {
  overview: IconOverview,
  live: IconLive,
  sessions: IconChat,
  approvals: IconApprovals,
  browser: IconBrowser,
  goals: IconGoals,
  schedules: IconSchedules,
  agents: IconAgents,
  memory: IconMemory,
  mcp: IconMcp,
  models: IconModels,
  plugins: IconPlugins,
  webhooks: IconWebhooks,
  usage: IconUsage,
  policy: IconPolicy,
  secrets: IconSecrets,
  audit: IconAudit,
  logs: IconLogs,
  checkpoints: IconCheckpoints,
  system: IconHost,
};
