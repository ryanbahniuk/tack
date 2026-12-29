export const VIEWS = ["sessions", "prs", "hold", "inbox", "insights", "tickets", "todos"] as const;
export type ViewName = (typeof VIEWS)[number];
export type WindowView = "tickets" | "todos";

export const VIEW_TITLES: Record<ViewName, string> = {
  sessions: "Sessions", prs: "Open PRs", hold: "On hold", inbox: "Inbox", insights: "Insights", tickets: "Tickets", todos: "To-dos",
};

export const DASHBOARD_SESSION = "tack-dashboard";
export const DASHBOARD_WINDOW = "main";

export function viewSessionName(view: ViewName): string {
  return `tack-view-${view}`;
}

export function isViewName(value: string): value is ViewName {
  return (VIEWS as readonly string[]).includes(value);
}
