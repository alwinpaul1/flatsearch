import { MotionConfig, motion } from "motion/react";
import type { ReactNode } from "react";
import { CommandBlock } from "@/components/command-block";
import { Logo } from "@/components/logo";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/motion/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/motion/tabs";
import { type JoinData, longDate } from "@/data";
import { EASE_OUT } from "@/lib/ease";

const CLIENTS = ["claude-code", "claude-apps", "codex", "agent", "mcp-remote"] as const;
type Client = (typeof CLIENTS)[number];

const CLIENT_LABELS: Record<Client, string> = {
  "claude-code": "Claude Code",
  "claude-apps": "Claude app",
  codex: "Codex",
  agent: "Other agent",
  "mcp-remote": "mcp-remote",
};

const STEPS: { title: string; body: ReactNode }[] = [
  {
    title: "Add the server to your client",
    body: "Pick your client and copy its command or the address. Both already carry your invite.",
  },
  {
    title: "Sign in with a name",
    body: "Your client opens a sign-in page in your browser. The address carries your invite, so the page asks only for a name.",
  },
  {
    title: "Connect your accounts",
    body: (
      <>
        Press Sign in in a secure browser window. Kleinanzeigen, WG-Gesucht and ImmoScout24 open as tabs in one browser that runs on the flatsearch server, and you sign in on each
        site's own login page. You do this once, and flatsearch keeps only the resulting session. If the window does not work for you, upload a cookie file instead. You can also skip
        a site and connect it later by asking your agent for <Mono>account_login</Mono>. Searching works without an account.
      </>
    ),
  },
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
          <Hint>Run this in a terminal.</Hint>
          <CommandBlock kind="shell" name="the Claude Code command" value={data.commands.claudeCode} />
          <Hint>
            Then type <Mono>/mcp</Mono> in Claude Code and choose flatsearch to sign in.
          </Hint>
        </>
      );
    case "claude-apps":
      return (
        <>
          <Hint>In Claude Desktop or on claude.ai, open Settings, then Connectors. Choose Add custom connector and paste this address.</Hint>
          <CommandBlock name="the server address" value={data.server} />
        </>
      );
    case "codex":
      return (
        <>
          <Hint>Run this in a terminal.</Hint>
          <CommandBlock kind="shell" name="the Codex command" value={data.commands.codex} />
          <Hint>If no sign-in page opens, run this too.</Hint>
          <CommandBlock kind="shell" name="the Codex sign-in command" value={data.commands.codexLogin} />
        </>
      );
    case "agent":
      return (
        <>
          <Hint>Paste this message into your agent and it adds the server for you.</Hint>
          <CommandBlock name="the message for your agent" value={data.commands.agent} />
        </>
      );
    case "mcp-remote":
      return (
        <>
          <Hint>A client that only starts local servers can use mcp-remote as its command.</Hint>
          <CommandBlock kind="shell" name="the mcp-remote command" value={data.commands.mcpRemote} />
        </>
      );
    default: {
      const unknown: never = client;
      return unknown;
    }
  }
}

function Rise({ order, className, children }: { order: number; className?: string; children: ReactNode }) {
  return (
    <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.4, ease: EASE_OUT, delay: order * 0.06 }} className={className}>
      {children}
    </motion.div>
  );
}

export function App({ data }: { data: JoinData }) {
  return (
    <MotionConfig reducedMotion="user">
      <div className="mx-auto w-full max-w-[1200px] px-page pt-[clamp(1.5rem,1rem+2vw,2.5rem)] pb-section">
        <header className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
          <div className="flex items-center gap-3">
            <Logo className="size-[30px] flex-none" />
            <span className="text-2xl leading-none font-semibold tracking-[-0.02em]">flatsearch</span>
          </div>
          <p className="m-0 flex items-center gap-2 text-[13px] text-soft">
            <span aria-hidden="true" className="size-2 flex-none rounded-full bg-success" />
            {data.expires ? `Invite valid until ${longDate(data.expires)}` : "Invite valid"}
          </p>
        </header>

        <main className="mt-section grid grid-cols-1 gap-x-gutter gap-y-10 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:grid-rows-[auto_1fr]">
          <Rise order={0}>
            <p className="m-0 text-sm font-medium text-muted-foreground">You are invited</p>
            <h1 className="mt-3 mb-0 text-display font-semibold tracking-[-0.02em] text-balance">Add flatsearch to your AI agent</h1>
            <p className="mt-5 mb-0 max-w-[36rem] text-lead text-soft">
              Your agent can then search rental flats in Germany on Kleinanzeigen, WG-Gesucht and ImmoScout24, read full ads and work out real door-to-door commutes. Once you connect
              your own accounts, it also reads and sends your messages.
            </p>
            <div className="mt-8">
              <h2 className="m-0 text-sm font-medium text-foreground">Your server address</h2>
              <div className="relative mt-2">
                <span aria-hidden="true" className="absolute start-4 top-1/2 size-2.5 -translate-y-1/2 rounded-full border border-border-strong bg-background" />
                <CommandBlock name="your server address" value={data.server} className="bg-card ps-10 shadow-card" />
              </div>
              <p className="mt-2 mb-0 text-[13px] text-muted-foreground">It carries your invite. Keep it to yourself.</p>
            </div>
          </Rise>

          <Rise order={1} className="@container lg:col-start-2 lg:row-span-2 lg:row-start-1">
            <Card className="bg-card shadow-card">
              <CardHeader className="px-4 @md:px-6">
                <CardTitle as="h2" className="text-lg font-semibold">
                  Choose your client
                </CardTitle>
                <CardDescription className="text-soft">Each client adds the server in its own way. The sign-in page opens after that.</CardDescription>
              </CardHeader>
              <CardContent className="px-4 @md:px-6">
                <Tabs<Client> defaultValue="claude-code">
                  <TabsList aria-label="MCP client" wrapperClassName="rounded-full border border-border bg-muted p-1">
                    {CLIENTS.map((client) => (
                      <TabsTrigger key={client} value={client} className="min-h-9 pointer-coarse:min-h-11">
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
            </Card>

            <Card size="compact" className="mt-4 border-border bg-transparent">
              <CardHeader>
                <CardTitle as="h2" className="text-sm font-medium">
                  Invite code
                </CardTitle>
                <CardDescription className="text-[13px] text-soft">If the sign-in page still asks for a code, enter this one.</CardDescription>
              </CardHeader>
              <CardContent>
                <CommandBlock name="the invite code" value={data.code} className="bg-card" />
              </CardContent>
            </Card>
          </Rise>

          <Rise order={2}>
            <h2 className="m-0 text-sm font-medium text-foreground">What happens next</h2>
            <ol className="m-0 mt-4 flex list-none flex-col gap-6 p-0">
              {STEPS.map((step, index) => (
                <li key={step.title} className="grid grid-cols-[28px_minmax(0,1fr)] gap-x-4">
                  <span aria-hidden="true" className="flex size-7 items-center justify-center rounded-full border border-border-strong font-mono text-[13px] text-soft tabular-nums">
                    {index + 1}
                  </span>
                  <div>
                    <h3 className="m-0 text-[15px] leading-7 font-medium text-foreground">{step.title}</h3>
                    <p className="mt-1 mb-0 max-w-[36rem] text-sm leading-6 text-soft">{step.body}</p>
                  </div>
                </li>
              ))}
            </ol>
          </Rise>
        </main>
      </div>
    </MotionConfig>
  );
}
