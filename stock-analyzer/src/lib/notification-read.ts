/**
 * 알림 읽음 처리 로직.
 *
 * 배경(실제 결함): `authorizedFetch` 는 HTTP 오류(401/403/500)에서 throw 하지 않고 응답을 그대로 돌려준다.
 * 기존 알림 화면은 반환값을 확인하지 않아 **읽음 처리 실패를 사용자에게 알리지 않고 조용히 삼켰다.**
 * 이 모듈은 실패를 값으로 돌려주고, 화면이 오류를 표시할 수 있게 한다.
 */
import { describeErrorForDisplay } from './error-reason.ts';

export type NotificationReadRow = {
  id: string;
  read_at?: string | null;
};

export type NotificationReadResult =
  | { status: 'already-read' }
  | { status: 'marked' }
  | { status: 'failed'; message: string; httpStatus: number | null };

type FetchLike = (input: string, init: { method: string }) => Promise<{ ok?: boolean; status?: number } | null | undefined>;

/** 읽음 처리 API 경로. id 는 반드시 인코딩한다. */
export function notificationReadPath(id: string): string {
  return `/api/notifications/history/${encodeURIComponent(id)}/read`;
}

export async function markNotificationRead(row: NotificationReadRow, fetchImpl: FetchLike): Promise<NotificationReadResult> {
  if (row.read_at) return { status: 'already-read' };
  try {
    const response = await fetchImpl(notificationReadPath(row.id), { method: 'PATCH' });
    if (!response || response.ok !== true) {
      const httpStatus = typeof response?.status === 'number' ? response.status : null;
      const message = httpStatus === null
        ? '알림 읽음 처리에 실패했습니다.'
        : httpStatus === 401 || httpStatus === 403
          ? `로그인 상태를 확인해 주세요. 알림 읽음 처리 권한이 없습니다. (HTTP ${httpStatus})`
          : `알림 읽음 처리에 실패했습니다. (HTTP ${httpStatus})`;
      return { status: 'failed', message, httpStatus };
    }
    return { status: 'marked' };
  } catch (cause) {
    return {
      status: 'failed',
      message: describeErrorForDisplay(cause, { fallbackTitle: '알림 처리 실패' }),
      httpStatus: null,
    };
  }
}
