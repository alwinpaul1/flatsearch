import type { SiteName } from "../src/sites";

export type SetupView =
  | { kind: "is24"; way: "password" | "cookies"; browser: boolean; maxEmail: number; maxPassword: number }
  | { kind: "is24Code"; channel: "sms" | "email" }
  | { kind: "browserFirst"; opened: boolean; chained: boolean }
  | { kind: "upload" };

export interface SetupPageProps {
  title: string;
  site: SiteName;
  error: string;
  optional: boolean;
  step: string;
  view: SetupView;
}

export interface OutcomePageProps {
  title: string;
  good: boolean;
  heading: string;
  text: string;
  onward?: string;
}

export interface SignInPageProps {
  title: string;
  clientName: string;
  error: string;
  name: string;
  invited: boolean;
  action: string;
  hidden: [name: string, value: string][];
  maxName: number;
}

export interface SignedInPageProps {
  title: string;
  label: string;
  clientName: string;
  connect: string;
  finish: string;
  seconds: number;
}

export interface JoinPageProps {
  server: string;
  code: string;
  expiry: { iso: string; label: string; date: string } | null;
  commands: { claudeCode: string; codex: string; codexLogin: string; mcpRemote: string; agent: string };
  assets: string;
}
