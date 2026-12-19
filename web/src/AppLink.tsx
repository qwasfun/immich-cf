import type { ReactNode } from 'react';

export function AppLink({
  navigate,
  href,
  ...props
}: {
  navigate: (path: string) => void;
  href: string | null;
  children: ReactNode;
  className?: string;
  'aria-label'?: string;
}) {
  if (href === null) return <button type="button" disabled {...props} />;
  return (
    <a
      {...props}
      href={href}
      onClick={(event) => {
        if (
          event.defaultPrevented ||
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        )
          return;
        event.preventDefault();
        navigate(href);
      }}
    />
  );
}

// A failed preview contains its own retry button, which must stay outside the link.
export function CoverLink({
  className,
  children,
  label,
  href,
  navigate,
}: {
  className: string;
  children: ReactNode;
  label: string;
  href: string;
  navigate: (path: string) => void;
}) {
  return (
    <div className={className}>
      {children}
      <AppLink className="cover-link" navigate={navigate} href={href}>
        <span className="sr-only">{label}</span>
      </AppLink>
    </div>
  );
}
