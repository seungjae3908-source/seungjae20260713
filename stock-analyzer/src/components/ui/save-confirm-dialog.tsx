import { Check } from 'lucide-react';

/**
 * 저장 완료 알림 팝업 — 모든 설정 팝업에서 동일하게 "저장되었습니다." + [확인] 만 노출한다.
 * 확인을 눌러야 닫히고, ESC·바깥클릭으로도 닫힌다(닫히면 onConfirm 만 호출, 추가 저장 없음).
 */
export const SAVE_CONFIRM_TITLE = '저장되었습니다.';

export type SaveConfirmDialogProps = {
  open: boolean;
  onConfirm: () => void;
  detail?: string | null;
  /** 기본 문구는 "저장되었습니다." — 화면마다 다른 제목이 필요하면 넘긴다. */
  title?: string;
};

export function SaveConfirmDialog({ open, onConfirm, detail, title }: SaveConfirmDialogProps) {
  if (!open) return null;
  return (
    <div
      className="fixed inset-0 z-[95] flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
      role="presentation"
      onMouseDown={(event) => { if (event.target === event.currentTarget) onConfirm(); }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label={title ?? SAVE_CONFIRM_TITLE}
        data-testid="save-confirm-dialog"
        className="w-full max-w-[300px] overflow-hidden rounded-[22px] border border-card-border bg-card p-5 text-center shadow-[0_28px_80px_-18px_rgba(15,23,42,0.35)]"
      >
        <span className="mx-auto flex h-11 w-11 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-600">
          <Check className="h-6 w-6" aria-hidden />
        </span>
        <p className="mt-3 text-base font-black text-foreground">{title ?? SAVE_CONFIRM_TITLE}</p>
        {detail ? <p className="mt-1 text-[11px] font-semibold text-muted-foreground">{detail}</p> : null}
        <button
          type="button"
          onClick={onConfirm}
          data-testid="save-confirm-ok"
          className="mt-4 flex min-h-11 w-full items-center justify-center rounded-xl bg-primary text-sm font-extrabold text-primary-foreground"
        >
          확인
        </button>
      </div>
    </div>
  );
}
