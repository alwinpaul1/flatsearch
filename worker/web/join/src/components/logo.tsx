export function Logo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" fill="none" stroke="currentColor" strokeWidth={2.25} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      <path d="M4 15 16 5l12 10" />
      <path d="M7.5 13v13h17V13" />
      <circle cx="15.25" cy="18.75" r="3.25" />
      <path d="m17.75 21.25 2.75 2.75" />
    </svg>
  );
}
