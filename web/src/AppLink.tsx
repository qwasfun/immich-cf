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
