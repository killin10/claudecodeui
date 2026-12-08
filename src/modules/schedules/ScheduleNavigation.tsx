import type { ReactNode } from 'react';
import { NavLink, useInRouterContext } from 'react-router-dom';

/** Used by sidebar (SidebarCollapsed, SidebarFooter, SidebarSessionItem) to navigate to schedules while preserving the host router basename. */
export function ScheduleLink({
  sessionId,
  children,
  className,
  title,
  'aria-label': ariaLabel,
  onClick,
}: {
  sessionId?: string;
  children: ReactNode;
  className?: string;
  title?: string;
  'aria-label'?: string;
  onClick?: () => void;
}) {
  const inRouter = useInRouterContext();
  const to = '/schedules' + (sessionId ? '?sessionId=' + encodeURIComponent(sessionId) : '');
  const resolvedAriaLabel = ariaLabel ?? title;
  return inRouter ? (
    <NavLink
      to={to}
      className={({ isActive }) =>
        [className, isActive ? 'bg-accent text-foreground' : ''].filter(Boolean).join(' ')
      }
      title={title}
      aria-label={resolvedAriaLabel}
      onClick={onClick}
    >
      {children}
    </NavLink>
  ) : (
    <a href={to} className={className} title={title} aria-label={resolvedAriaLabel} onClick={onClick}>
      {children}
    </a>
  );
}
