import { Clock3 } from "lucide-react";
import { MotionConfig, motion } from "motion/react";
import { type ReactNode, useRef } from "react";
import { cn } from "@/lib/utils";
import { CommandBlock } from "@/components/command-block";
import { Logo } from "@/components/logo";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/motion/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/motion/tabs";
import { expiryLabel, type JoinData, longDate } from "@/data";
import { EASE_OUT } from "@/lib/ease";
import { useLiquidGlass } from "@/lib/use-liquid-glass";

const CLIENTS = ["claude-code", "claude-apps", "codex", "agent", "mcp-remote"] as const;
type Client = (typeof CLIENTS)[number];

const CLIENT_LABELS: Record<Client, string> = {
  "claude-code": "Claude Code",
  "claude-apps": "Claude app",
  codex: "Codex",
  agent: "Other agent",
  "mcp-remote": "mcp-remote",
};

const STEPS: { title: string; body: string }[] = [
  { title: "Add the server", body: "Copy the command for your client." },
  { title: "Sign in", body: "The page asks only for a name." },
  { title: "Connect your accounts", body: "Sign in to each site in a secure browser window, or skip. Search works without accounts." },
];

function Mono({ children }: { children: ReactNode }) {
  return <code className="rounded-[6px] border border-border bg-muted px-1.5 py-0.5 font-mono text-[13px] text-foreground">{children}</code>;
}

function Hint({ children }: { children: ReactNode }) {
  return <p className="m-0 text-sm leading-6 text-soft">{children}</p>;
}

function ClientPanel({ client, data }: { client: Client; data: JoinData }) {
  switch (client) {
    case "claude-code":
      return (
        <>
          <CommandBlock kind="shell" name="the Claude Code command" value={data.commands.claudeCode} />
          <Hint>
            Then type <Mono>/mcp</Mono> and choose flatsearch
          </Hint>
        </>
      );
    case "claude-apps":
      return (
        <>
          <Hint>In Claude Desktop or claude.ai, open Settings &gt; Connectors &gt; Add custom connector and paste this address</Hint>
          <CommandBlock name="the server address" value={data.server} />
        </>
      );
    case "codex":
      return (
        <>
          <CommandBlock kind="shell" name="the Codex command" value={data.commands.codex} />
          <Hint>No sign-in page? Run this too</Hint>
          <CommandBlock kind="shell" name="the Codex sign-in command" value={data.commands.codexLogin} />
        </>
      );
    case "agent":
      return (
        <>
          <Hint>Paste this into your agent</Hint>
          <CommandBlock name="the message for your agent" value={data.commands.agent} />
        </>
      );
    case "mcp-remote":
      return (
        <>
          <Hint>For clients that only start local servers</Hint>
          <CommandBlock kind="shell" name="the mcp-remote command" value={data.commands.mcpRemote} />
        </>
      );
    default: {
      const unknown: never = client;
      return unknown;
    }
  }
}

const SETTLE = { type: "spring", bounce: 0, duration: 0.5 } as const;
const CARD_GLASS = { scale: -90, chroma: 5, blur: 5, saturate: 1.8, fallbackBlur: 22 };
const CHIP_GLASS = { scale: -60, chroma: 4, border: 0.2, mapBlur: 6, blur: 4, saturate: 1.8, fallbackBlur: 22 };

function Rise({ order, solid = false, className, children }: { order: number; solid?: boolean; className?: string; children: ReactNode }) {
  return (
    <motion.div
      initial={solid ? { y: 14, scale: 0.985 } : { opacity: 0, y: 8 }}
      animate={solid ? { y: 0, scale: 1 } : { opacity: 1, y: 0 }}
      transition={solid ? { ...SETTLE, delay: order * 0.06 } : { duration: 0.4, ease: EASE_OUT, delay: order * 0.06 }}
      className={className}
    >
      {children}
    </motion.div>
  );
}

export function App({ data }: { data: JoinData }) {
  const card = useRef<HTMLDivElement>(null);
  const chip = useRef<HTMLParagraphElement>(null);
  useLiquidGlass(card, CARD_GLASS);
  useLiquidGlass(chip, CHIP_GLASS);
  return (
    <MotionConfig reducedMotion="user">
      <div className="mx-auto w-full max-w-[1200px] px-page pt-[clamp(1.5rem,1rem+2vw,2.5rem)] pb-section">
        <header className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
          <div className="flex items-center gap-3">
            <Logo className="size-[30px] flex-none" />
            <span className="text-2xl leading-none font-semibold tracking-[-0.02em]">flatsearch</span>
          </div>
          {data.expires && (
            <p ref={chip} className="glass m-0 inline-flex items-center gap-2 rounded-full border border-glass-edge bg-chip px-3.5 py-1.5 text-[13px] text-soft shadow-chip">
              <Clock3 aria-hidden="true" size={14} strokeWidth={1.5} className="flex-none text-muted-foreground" />
              <span>{expiryLabel(data.expires)}</span>
              <span aria-hidden="true" className="text-muted-foreground">·</span>
              <time dateTime={data.expires} className="tabular-nums text-muted-foreground">{longDate(data.expires)}</time>
            </p>
          )}
        </header>

        <main className="mt-section grid grid-cols-1 gap-x-gutter gap-y-8 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:grid-rows-[auto_1fr] lg:gap-y-12">
          <Rise order={0}>
            <h1 className="m-0 text-display font-semibold tracking-[-0.02em] text-balance">Add flatsearch to your AI agent</h1>
            <p className="mt-4 mb-0 max-w-[30rem] text-lead text-pretty text-soft">
              Your agent searches rental flats on Kleinanzeigen, WG-Gesucht and ImmoScout24 and handles your messages there.
            </p>
          </Rise>

          <Rise order={1} solid className="@container lg:col-start-2 lg:row-span-2 lg:row-start-1">
            <Card ref={card} className="glass gap-5 rounded-[28px] border-glass-edge bg-card shadow-card">
              <CardHeader className="px-4 @md:px-6">
                <CardTitle as="h2" className="text-lg font-semibold">
                  Choose your client
                </CardTitle>
              </CardHeader>
              <CardContent className="px-4 @md:px-6">
                <Tabs<Client> defaultValue="claude-code">
                  <TabsList aria-label="MCP client" className="bg-muted" wrapperClassName="w-fit rounded-full border border-border bg-muted">
                    {CLIENTS.map((client) => (
                      <TabsTrigger key={client} value={client} className="press min-h-9 pointer-coarse:min-h-11">
                        {CLIENT_LABELS[client]}
                      </TabsTrigger>
                    ))}
                  </TabsList>
                  {CLIENTS.map((client) => (
                    <TabsContent key={client} value={client} className="mt-5 flex flex-col gap-3">
                      <ClientPanel client={client} data={data} />
                    </TabsContent>
                  ))}
                </Tabs>
              </CardContent>
              <CardContent className="border-t border-border px-4 pt-5 @md:px-6">
                <h2 className="m-0 text-sm font-medium text-foreground">Invite code</h2>
                <p className="mt-1 mb-3 text-[13px] leading-5 text-soft">Only if the sign-in page asks for one</p>
                <CommandBlock name="the invite code" value={data.code} />
              </CardContent>
            </Card>
            <p className="mt-3 mb-0 px-4 text-[13px] text-muted-foreground @md:px-6">These commands carry your invite. Keep them private.</p>
          </Rise>

          <Rise order={2}>
            <ol aria-label="Steps" className="m-0 flex list-none flex-col p-0">
              {STEPS.map((step, index) => {
                const last = index === STEPS.length - 1;
                return (
                  <li key={step.title} className="grid grid-cols-[28px_minmax(0,1fr)] gap-x-4">
                    <span aria-hidden="true" className="flex flex-col items-center">
                      <span className="flex size-7 flex-none items-center justify-center rounded-full border border-glass-edge bg-chip font-mono shadow-chip text-[13px] text-foreground tabular-nums">
                        {index + 1}
                      </span>
                      {last ? null : <span className="w-px flex-1 bg-border-strong" />}
                    </span>
                    <div className={cn(!last && "pb-6")}>
                      <h2 className="m-0 text-[15px] leading-7 font-medium text-foreground">{step.title}</h2>
                      <p className="m-0 max-w-[26rem] text-sm leading-6 text-soft">{step.body}</p>
                    </div>
                  </li>
                );
              })}
            </ol>
          </Rise>
        </main>
      </div>
    </MotionConfig>
  );
}
