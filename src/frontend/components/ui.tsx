import React from 'react';

/** Componentes base del panel. Usan sólo los tokens de color de index.css. */

export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

export const Card: React.FC<{ className?: string; children: React.ReactNode }> = ({ className, children }) => (
  <section className={cx('rounded-lg border border-line bg-surface', className)}>{children}</section>
);

export const CardHeader: React.FC<{
  title: string;
  subtitle?: React.ReactNode;
  actions?: React.ReactNode;
}> = ({ title, subtitle, actions }) => (
  <header className="flex flex-wrap items-start justify-between gap-3 border-b border-line px-4 py-3">
    <div className="min-w-0">
      <h2 className="text-sm font-semibold text-fg">{title}</h2>
      {subtitle && <p className="mt-0.5 text-xs text-muted">{subtitle}</p>}
    </div>
    {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
  </header>
);

export const CardBody: React.FC<{ className?: string; children: React.ReactNode }> = ({ className, children }) => (
  <div className={cx('px-4 py-4', className)}>{children}</div>
);

type Tone = 'neutral' | 'positive' | 'negative' | 'warning' | 'info' | 'accent';

const toneText: Record<Tone, string> = {
  neutral: 'text-muted',
  positive: 'text-positive',
  negative: 'text-negative',
  warning: 'text-warning',
  info: 'text-info',
  accent: 'text-accent',
};

const toneBadge: Record<Tone, string> = {
  neutral: 'border-line bg-surface-2 text-muted',
  positive: 'border-positive/30 bg-positive/10 text-positive',
  negative: 'border-negative/30 bg-negative/10 text-negative',
  warning: 'border-warning/30 bg-warning/10 text-warning',
  info: 'border-info/30 bg-info/10 text-info',
  accent: 'border-accent/30 bg-accent/10 text-accent',
};

export const Badge: React.FC<{ tone?: Tone; className?: string; children: React.ReactNode; title?: string }> = ({
  tone = 'neutral',
  className,
  children,
  title,
}) => (
  <span
    title={title}
    className={cx(
      'inline-flex items-center gap-1 whitespace-nowrap rounded border px-1.5 py-0.5 text-[11px] font-medium',
      toneBadge[tone],
      className
    )}
  >
    {children}
  </span>
);

export const Dot: React.FC<{ tone?: Tone }> = ({ tone = 'neutral' }) => (
  <span
    className={cx(
      'inline-block h-2 w-2 shrink-0 rounded-full',
      tone === 'positive' && 'bg-positive',
      tone === 'negative' && 'bg-negative',
      tone === 'warning' && 'bg-warning',
      tone === 'info' && 'bg-info',
      tone === 'accent' && 'bg-accent',
      tone === 'neutral' && 'bg-subtle'
    )}
  />
);

export const Stat: React.FC<{
  label: string;
  value: React.ReactNode;
  hint?: React.ReactNode;
  tone?: Tone;
}> = ({ label, value, hint, tone }) => (
  <div className="min-w-0">
    <div className="text-xs text-muted">{label}</div>
    <div className={cx('tabular mt-1 truncate text-xl font-semibold', tone ? toneText[tone] : 'text-fg')}>{value}</div>
    {hint && <div className="mt-0.5 truncate text-xs text-subtle">{hint}</div>}
  </div>
);

export const KeyValue: React.FC<{ label: string; value: React.ReactNode; tone?: Tone }> = ({ label, value, tone }) => (
  <div className="flex items-baseline justify-between gap-4 py-1.5 text-sm">
    <span className="text-muted">{label}</span>
    <span className={cx('tabular text-right font-medium', tone ? toneText[tone] : 'text-fg')}>{value}</span>
  </div>
);

type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'ghost';

const buttonVariants: Record<ButtonVariant, string> = {
  primary: 'bg-accent text-accent-fg hover:opacity-90 border-transparent',
  secondary: 'bg-surface text-fg border-line hover:bg-surface-2',
  danger: 'bg-negative text-white hover:opacity-90 border-transparent',
  ghost: 'bg-transparent text-muted border-transparent hover:bg-surface-2 hover:text-fg',
};

export const Button: React.FC<
  React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant; size?: 'sm' | 'md' }
> = ({ variant = 'secondary', size = 'md', className, children, ...rest }) => (
  <button
    {...rest}
    className={cx(
      'inline-flex items-center justify-center gap-1.5 rounded-md border font-medium transition-colors',
      'disabled:cursor-not-allowed disabled:opacity-50',
      'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent',
      size === 'sm' ? 'h-7 px-2.5 text-xs' : 'h-9 px-3.5 text-sm',
      buttonVariants[variant],
      className
    )}
  >
    {children}
  </button>
);

export const Segmented = <T extends string>({
  value,
  options,
  onChange,
  disabled,
}: {
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (v: T) => void;
  disabled?: boolean;
}) => (
  <div className="inline-flex rounded-md border border-line bg-surface-2 p-0.5">
    {options.map((o) => (
      <button
        key={o.value}
        type="button"
        disabled={disabled}
        onClick={() => onChange(o.value)}
        className={cx(
          'rounded px-2.5 py-1 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50',
          value === o.value ? 'bg-surface text-fg shadow-sm' : 'text-muted hover:text-fg'
        )}
      >
        {o.label}
      </button>
    ))}
  </div>
);

export const EmptyState: React.FC<{ title: string; children?: React.ReactNode }> = ({ title, children }) => (
  <div className="px-4 py-10 text-center">
    <p className="text-sm font-medium text-fg">{title}</p>
    {children && <div className="mx-auto mt-1 max-w-md text-xs text-muted">{children}</div>}
  </div>
);

export const Notice: React.FC<{ tone: Tone; title: string; children?: React.ReactNode; action?: React.ReactNode }> = ({
  tone,
  title,
  children,
  action,
}) => (
  <div className={cx('flex items-start gap-3 rounded-md border px-3 py-2.5', toneBadge[tone])}>
    <div className="min-w-0 flex-1">
      <p className="text-sm font-medium">{title}</p>
      {children && <div className="mt-0.5 text-xs opacity-90">{children}</div>}
    </div>
    {action}
  </div>
);

/** Tabla con cabecera fija y cifras alineadas. */
export const Table: React.FC<{ head: React.ReactNode; children: React.ReactNode; maxHeight?: string }> = ({
  head,
  children,
  maxHeight = 'max-h-[420px]',
}) => (
  <div className={cx('overflow-auto', maxHeight)}>
    <table className="tabular w-full text-left text-sm">
      <thead className="sticky top-0 z-10 bg-surface text-xs text-muted">{head}</thead>
      <tbody className="divide-y divide-line">{children}</tbody>
    </table>
  </div>
);

export const Th: React.FC<{ children?: React.ReactNode; align?: 'left' | 'right' }> = ({ children, align = 'left' }) => (
  <th className={cx('whitespace-nowrap border-b border-line px-3 py-2 font-medium', align === 'right' && 'text-right')}>{children}</th>
);

/** Celda de tabla. Por defecto no parte el texto (la tabla se desplaza en horizontal en pantallas estrechas). */
export const Td: React.FC<{ children?: React.ReactNode; align?: 'left' | 'right'; className?: string; wrap?: boolean }> = ({
  children,
  align = 'left',
  className,
  wrap = false,
}) => (
  <td className={cx('px-3 py-2 align-top', !wrap && 'whitespace-nowrap', align === 'right' && 'text-right', className)}>
    {children}
  </td>
);
