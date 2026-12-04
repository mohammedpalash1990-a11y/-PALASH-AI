export function BrandMark({ className = 'h-10 w-10' }: { className?: string }) {
  return (
    <svg viewBox="0 0 48 48" className={className} role="img" aria-label="PALASH AI" fill="none">
      <rect width="48" height="48" rx="13" fill="#1b5738" />
      <rect x="2.5" y="2.5" width="43" height="43" rx="11" stroke="#d9ac2b" strokeOpacity="0.55" />
      <path
        d="M15 35V13h10.5c5.2 0 8.5 3.1 8.5 7.5S30.7 28 25.5 28H20v7h-5Zm5-11.5h5.2c2.4 0 3.800-1.2 3.800-3s-1.400-3-3.800-3H20v6Z"
        fill="#faf6ec"
      />
      <circle cx="34" cy="34" r="4" fill="#d9ac2b" />
    </svg>
  );
}
