import { ArrowLeft, X } from 'lucide-react';

/**
 * 설정 팝업(모달) 공용 헤더.
 *
 * - 모든 설정 팝업이 같은 위치·같은 디자인을 쓰도록 버튼 크기/간격/색을 한 곳에서 고정한다.
 *   (좌측 '← 뒤로가기', 우측 'X(닫기)' · 44px · rounded-xl · card 배경)
 * - 화이트(daylight) 테마 토큰만 사용한다. 팝업별 하드코딩 색(#0A0C11 등)은 금지.
 */
export const MODAL_HEADER_BUTTON_CLASS =
  'flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-card-border bg-card text-foreground transition hover:border-amber-400/50 hover:text-foreground';

export type ModalHeaderProps = {
  eyebrow: string;
  title: string;
  subtitle?: string;
  onBack: () => void;
  backLabel: string;
  onConfirmBack?: () => void;
  onClose: () => void;
  closeLabel: string;
  backTestId?: string;
  closeTestId?: string;
};

export function ModalHeader({
  eyebrow, title, subtitle,
  onBack, backLabel, onClose, closeLabel,
  backTestId, closeTestId,
}: ModalHeaderProps) {
  return (
    <header className="flex shrink-0 items-center justify-between gap-2 border-b border-card-border bg-card px-3 py-2.5">
      <div className="flex min-w-0 items-center gap-2">
        <button
          type="button"
          onClick={onBack}
          aria-label={backLabel}
          data-testid={backTestId}
          className={MODAL_HEADER_BUTTON_CLASS}
        >
          <ArrowLeft className="h-5 w-5" aria-hidden />
        </button>
        <div className="min-w-0 text-center sm:text-left">
          <p className="text-[10px] font-extrabold tracking-[0.22em] text-muted-foreground">{eyebrow}</p>
          <h2 className="truncate text-lg font-black tracking-tight text-foreground">{title}</h2>
          {subtitle ? (
            <p className="mt-0.5 truncate text-[11px] font-semibold text-muted-foreground">{subtitle}</p>
          ) : null}
        </div>
      </div>
      <button
        type="button"
        onClick={onClose}
        aria-label={closeLabel}
        data-testid={closeTestId}
        className={MODAL_HEADER_BUTTON_CLASS}
      >
        <X className="h-5 w-5" aria-hidden />
      </button>
    </header>
  );
}
