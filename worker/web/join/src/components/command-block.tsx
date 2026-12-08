import { CopyButton } from "@/components/motion/copy-button";
import { cn } from "@/lib/utils";

export type CommandKind = "shell" | "text";

export function CommandBlock({ value, name, kind = "text", className }: { value: string; name: string; kind?: CommandKind; className?: string }) {
  return (
    <div className="@container">
      <div className={cn("flex flex-col items-end gap-2 rounded-2xl border border-border bg-muted py-2 ps-4 pe-2 @sm:flex-row @sm:items-start @sm:gap-3", className)}>
        <pre className="m-0 w-full min-w-0 py-1 @sm:w-auto @sm:flex-1 font-mono text-[13px] leading-6 whitespace-pre-wrap text-foreground select-all [overflow-wrap:anywhere]">
        {kind === "shell" ? (
          <span aria-hidden="true" className="text-muted-foreground select-none">
            {"$ "}
          </span>
        ) : null}
        {value}
      </pre>
      <CopyButton value={value} showLabel aria-label={`Copy ${name}`} className="press shrink-0 border-glass-edge bg-chip shadow-chip pointer-coarse:h-11 pointer-coarse:px-3" />
      </div>
    </div>
  );
}
