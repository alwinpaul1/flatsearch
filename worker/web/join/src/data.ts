export interface JoinCommands {
  claudeCode: string;
  codex: string;
  codexLogin: string;
  mcpRemote: string;
  agent: string;
}

export interface JoinData {
  server: string;
  code: string;
  expires: string | null;
  commands: JoinCommands;
}

const COMMAND_KEYS = ["claudeCode", "codex", "codexLogin", "mcpRemote", "agent"] as const satisfies readonly (keyof JoinCommands)[];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

export function readJoinData(source: string | null | undefined): JoinData | null {
  if (!source) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed.server !== "string" || typeof parsed.code !== "string") return null;
  if (parsed.expires !== null && typeof parsed.expires !== "string") return null;
  const commands = parsed.commands;
  if (!isRecord(commands) || !COMMAND_KEYS.every((key) => typeof commands[key] === "string")) return null;
  return parsed as unknown as JoinData;
}

export function longDate(iso: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!match) return iso;
  const month = MONTHS[Number(match[2]) - 1];
  return month ? `${Number(match[3])} ${month} ${match[1]}` : iso;
}

export function expiryLabel(iso: string, now: Date = new Date()): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!match) return `Expires ${iso}`;
  const end = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const days = Math.round((end - today) / 86_400_000);
  if (days <= 0) return "Expires today";
  if (days === 1) return "Expires tomorrow";
  return `Expires in ${days} days`;
}
