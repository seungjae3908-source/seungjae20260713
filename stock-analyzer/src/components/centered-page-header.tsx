import type { ReactNode } from 'react';
import { Info, Settings } from 'lucide-react';
import { cn } from '@/lib/utils';
import { openSettingsModal } from '@/lib/settings-modal';

type CenteredPageHeaderProps = {
  title: string;
  eyebrow?: string;
  leading?: ReactNode;
  action?: ReactNode;
  infoTitle?: string;
  infoItems?: string[];
  className?: string;
  testId?: string;
};

export function CenteredPageHeader({
  title,
  eyebrow,
  leading,
  action,
  infoTitle = '안내',
  infoItems = [],
  className,
  testId,
}: CenteredPageHeaderProps) {
  const infoAction = infoItems.length ? (
    <details className="group relative">
      <summary
        aria-label={`${title} 안내 보기`}
        className="flex h-11 w-11 cursor-pointer list-none items-center justify-center rounded-xl border border-card-border bg-card text-muted-foreground transition hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden"
      >
        <Info className="h-5 w-5" />
      </summary>
      <div className="absolute right-0 z-40 mt-2 w-[min(82vw,320px)] rounded-2xl border border-card-border bg-card p-4 text-left shadow-xl">
        <p className="text-sm font-semibold text-foreground">{infoTitle}</p>
        <ul className="mt-2 space-y-1.5 text-xs font-medium leading-5 text-muted-foreground">
          {infoItems.map((item) => <li key={item}>• {item}</li>)}
        </ul>
      </div>
    </details>
  ) : null;

  // 설정 진입점: 페이지 이동(navigate) 대신 팝업을 연다. 로그인 전에도 보인다.
  const settingsAction = (
    <button
      type="button"
      aria-label="환경설정 열기"
      data-testid="header-settings-link"
      onPointerEnter={() => { void import('@/components/settings-modal'); }}
      onFocus={() => { void import('@/components/settings-modal'); }}
      onClick={() => openSettingsModal('menu')}
      className="flex h-11 w-11 items-center justify-center rounded-lg text-muted-foreground transition hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <Settings className="h-5 w-5" aria-hidden="true" />
    </button>
  );

  return (
    <header
      data-testid={testId}
      data-ui-role="page-header"
      className={cn('shrink-0 border-b border-border bg-background px-3 py-2.5 sm:px-4', className)}
    >
      <div className="grid grid-cols-[44px_minmax(0,1fr)_auto] items-center gap-2">
        <div className="flex min-w-0 justify-start">{leading ?? <span aria-hidden className="h-11 w-11" />}</div>
        <div className="min-w-0 text-center">
          {eyebrow ? <p data-ui-role="eyebrow" className="truncate text-xs font-semibold text-primary">{eyebrow}</p> : null}
          <h1 data-ui-role="page-title" className="truncate text-xl font-bold sm:text-2xl">{title}</h1>
        </div>
        <div className="flex min-w-0 items-center justify-end gap-1">{action}{infoAction}{settingsAction}</div>
      </div>
    </header>
  );
}
