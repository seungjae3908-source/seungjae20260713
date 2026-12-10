import { Router, type IRouter } from 'express';
import { type AuthenticatedRequest } from '../middleware/auth';
import { getSupabase, getUserSupabase, hasSupabaseServerKey } from '../lib/supabase';
import {
  DEFAULT_NOTIFICATION_TYPES,
  deliverMemberNotification,
  ensureNotificationPreferences,
  isVapidReady,
  runPriceAlertMonitorOnce,
} from '../services/notification.service';
import { mergePushEnabledTypes } from '../services/notification-types-merge';

const router: IRouter = Router();

// 서비스 역할 키가 없으면 로그인한 회원 본인 토큰으로 DB에 접근한다 (RLS 준수).
function db(req: AuthenticatedRequest) {
  return hasSupabaseServerKey() ? getSupabase() : getUserSupabase(req.accessToken!);
}

function getEndpoint(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const endpoint = (body as { endpoint?: unknown }).endpoint;
  return typeof endpoint === 'string' && endpoint.length > 0 ? endpoint : null;
}

router.get('/notifications/preferences', async (req: AuthenticatedRequest, res) => {
  try {
    return res.json({
      preferences: await ensureNotificationPreferences(req.member!.id, db(req)),
      vapidReady: isVapidReady(),
    });
  } catch (error) {
    console.error('notification preferences read error:', error);
    return res.status(500).json({ error: 'NOTIFICATION_PREFERENCES_READ_FAILED' });
  }
});

router.put('/notifications/preferences', async (req: AuthenticatedRequest, res) => {
  const requestedTypes = Array.isArray(req.body?.enabledTypes)
    ? [...new Set<string>((req.body.enabledTypes as unknown[]).map(String))].filter(
        (item: string) => DEFAULT_NOTIFICATION_TYPES.includes(item as any),
      )
    : [...DEFAULT_NOTIFICATION_TYPES];

  // V(D6): enabled_types 배열에는 푸시 타입 외에 텔레그램 설정(마커+이벤트 키)이 함께 저장된다.
  // 기존 행을 먼저 읽어 푸시 UI 가 관리하지 않는 항목을 승계하지 않으면 사용자가 끈 알림이 되살아난다.
  const existing = await db(req)
    .from('notification_preferences')
    .select('enabled_types')
    .eq('member_id', req.member!.id)
    .maybeSingle();

  if (existing.error) {
    console.error('notification preferences read-before-write error:', existing.error);
    return res.status(500).json({ error: 'NOTIFICATION_PREFERENCES_READ_FAILED' });
  }

  const enabledTypes = mergePushEnabledTypes({
    incoming: requestedTypes,
    existing: (existing.data as { enabled_types?: unknown } | null)?.enabled_types,
    defaultTypes: DEFAULT_NOTIFICATION_TYPES,
  });

  const changes = {
    member_id: req.member!.id,
    enabled_types: enabledTypes,
    app_enabled: req.body?.appEnabled !== false,
    push_enabled: req.body?.pushEnabled === true,
    updated_at: new Date().toISOString(),
  };

  const { data, error } = await db(req)
    .from('notification_preferences')
    .upsert(changes, { onConflict: 'member_id' })
    .select('*')
    .single();

  if (error) {
    return res.status(500).json({ error: 'NOTIFICATION_PREFERENCES_SAVE_FAILED' });
  }

  return res.json({ preferences: data });
});

router.post('/push/subscribe', async (req: AuthenticatedRequest, res) => {
  const endpoint = getEndpoint(req.body);
  if (!endpoint) return res.status(400).json({ error: 'INVALID_SUBSCRIPTION' });

  const { error } = await db(req)
    .from('push_subscriptions')
    .upsert(
      {
        member_id: req.member!.id,
        endpoint,
        subscription: req.body,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'endpoint' },
    );

  if (error) return res.status(500).json({ error: 'PUSH_SUBSCRIPTION_SAVE_FAILED' });

  await db(req)
    .from('notification_preferences')
    .upsert(
      {
        member_id: req.member!.id,
        push_enabled: true,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'member_id' },
    );

  const { count } = await db(req)
    .from('push_subscriptions')
    .select('*', { count: 'exact', head: true })
    .eq('member_id', req.member!.id);

  return res.json({ ok: true, count: count ?? 0, vapidReady: isVapidReady() });
});

router.post('/push/unsubscribe', async (req: AuthenticatedRequest, res) => {
  const endpoint = getEndpoint(req.body);
  if (!endpoint) return res.status(400).json({ error: 'INVALID_ENDPOINT' });

  const { error } = await db(req)
    .from('push_subscriptions')
    .delete()
    .eq('member_id', req.member!.id)
    .eq('endpoint', endpoint);

  if (error) return res.status(500).json({ error: 'PUSH_UNSUBSCRIBE_FAILED' });

  return res.json({ ok: true });
});

router.post('/push/test', async (req: AuthenticatedRequest, res) => {
  // 발송 파이프라인은 서버(서비스 역할) 키가 필요하다. 없으면 조용히 실패하는 대신 명시적으로 알린다.
  if (!hasSupabaseServerKey()) {
    return res.status(503).json({
      error: 'SERVICE_KEY_REQUIRED',
      message: 'SUPABASE_SERVICE_ROLE_KEY가 등록되어야 알림 발송을 사용할 수 있습니다.',
    });
  }

  const body =
    typeof req.body === 'object' && req.body
      ? (req.body as Record<string, unknown>)
      : {};

  const result = await deliverMemberNotification({
    memberId: req.member!.id,
    type: 'system',
    title: String(body.title ?? '지식정보 테스트 알림'),
    body: String(body.body ?? '회원별 통합 알림 연결 테스트입니다.'),
    url: String(body.url ?? '/alerts'),
    app: true,
    push: true,
  });

  return res.json({ ok: true, ...result, vapidReady: isVapidReady() });
});

router.post(
  '/notifications/price-alerts/check-now',
  async (_req: AuthenticatedRequest, res) => {
    if (!hasSupabaseServerKey()) {
      return res.status(503).json({
        error: 'SERVICE_KEY_REQUIRED',
        message:
          'SUPABASE_SERVICE_ROLE_KEY가 등록되어야 가격 알림 모니터를 실행할 수 있습니다.',
      });
    }

    try {
      return res.json({ ok: true, ...(await runPriceAlertMonitorOnce()) });
    } catch (error) {
      console.error('price alert manual check error:', error);
      return res.status(500).json({ error: 'PRICE_ALERT_CHECK_FAILED' });
    }
  },
);

router.get('/notifications/history', async (req: AuthenticatedRequest, res) => {
  const limit = Math.max(
    1,
    Math.min(200, Number(req.query.limit ?? 100) || 100),
  );

  const { data, error } = await db(req)
    .from('notification_history')
    .select('*')
    .eq('member_id', req.member!.id)
    .order('created_at', { ascending: false })
    .limit(limit);

  if (error) {
    return res.status(500).json({ error: 'NOTIFICATION_HISTORY_READ_FAILED' });
  }

  return res.json({ notifications: data ?? [], count: data?.length ?? 0 });
});

router.patch(
  '/notifications/history/:id/read',
  async (req: AuthenticatedRequest, res) => {
    const { data, error } = await db(req)
      .from('notification_history')
      .update({ read_at: new Date().toISOString() })
      .eq('id', req.params.id)
      .eq('member_id', req.member!.id)
      .select('*')
      .maybeSingle();

    if (error) {
      return res
        .status(500)
        .json({ error: 'NOTIFICATION_HISTORY_UPDATE_FAILED' });
    }

    return res.json({ notification: data });
  },
);

router.get(
  '/notifications/price-alerts',
  async (req: AuthenticatedRequest, res) => {
    const { data, error } = await db(req)
      .from('price_alerts')
      .select('*')
      .eq('member_id', req.member!.id)
      .order('created_at', { ascending: false });

    if (error) {
      return res.status(500).json({ error: 'PRICE_ALERT_LIST_FAILED' });
    }

    return res.json({ alerts: data ?? [] });
  },
);

router.post(
  '/notifications/price-alerts',
  async (req: AuthenticatedRequest, res) => {
    const assetType = ['stock', 'coin_spot', 'coin_futures'].includes(
      String(req.body?.assetType),
    )
      ? String(req.body.assetType)
      : null;

    const direction = ['above', 'below'].includes(String(req.body?.direction))
      ? String(req.body.direction)
      : null;

    const symbol = String(req.body?.symbol ?? '').trim().toUpperCase();
    const targetPrice = Number(req.body?.targetPrice);

    if (
      !assetType ||
      !direction ||
      !symbol ||
      !Number.isFinite(targetPrice) ||
      targetPrice <= 0
    ) {
      return res.status(400).json({ error: 'INVALID_PRICE_ALERT' });
    }

    const row = {
      member_id: req.member!.id,
      asset_type: assetType,
      market: String(req.body?.market ?? ''),
      symbol,
      direction,
      target_price: targetPrice,
      repeat_enabled: req.body?.repeatEnabled === true,
      app_enabled: req.body?.appEnabled !== false,
      push_enabled: req.body?.pushEnabled !== false,
      expires_at: req.body?.expiresAt || null,
      enabled: true,
      // 운영 스키마의 NOT NULL 레거시 컬럼(condition_type/target_value)을 함께 채운다.
      // 누락 시 23502 not-null violation 으로 모든 알림 저장이 500 이 된다(ROUND 92 실측).
      condition_type: direction === 'above' ? 'price_above' : 'price_below',
      target_value: targetPrice,
      updated_at: new Date().toISOString(),
    };

    // 운영 DB 의 price_alerts 에는 코드가 가정한 ON CONFLICT 대상 유니크 제약이
    // 없을 수 있다(스키마 이력 차이). 그 경우 upsert 는 42P10 으로 500 을 낸다.
    // 그래서 제약에 의존하지 않는 select → update/insert 로 저장한다(동작 동일, 실패 원인 노출).
    const match = {
      member_id: req.member!.id,
      asset_type: assetType,
      market: row.market,
      symbol,
      direction,
      target_price: targetPrice,
    };
    const existing = await db(req)
      .from('price_alerts')
      .select('id')
      .match(match)
      .limit(1)
      .maybeSingle();

    if (existing.error) {
      console.error('price alert lookup error:', existing.error);
      return res.status(500).json({
        error: 'PRICE_ALERT_SAVE_FAILED',
        cause: 'LOOKUP_FAILED',
      });
    }

    const write = existing.data?.id
      ? await db(req)
          .from('price_alerts')
          .update({
            repeat_enabled: row.repeat_enabled,
            app_enabled: row.app_enabled,
            push_enabled: row.push_enabled,
            expires_at: row.expires_at,
            enabled: true,
            updated_at: row.updated_at,
          })
          .eq('id', existing.data.id)
          .eq('member_id', req.member!.id)
          .select('*')
          .single()
      : await db(req)
          .from('price_alerts')
          .insert(row)
          .select('*')
          .single();

    if (write.error) {
      console.error('price alert save error:', write.error);
      return res.status(500).json({
        error: 'PRICE_ALERT_SAVE_FAILED',
        cause: existing.data?.id ? 'UPDATE_FAILED' : 'INSERT_FAILED',
        code: String((write.error as { code?: string }).code ?? '').slice(0, 8),
      });
    }

    return res.json({ alert: write.data });
  },
);

router.delete(
  '/notifications/price-alerts/:id',
  async (req: AuthenticatedRequest, res) => {
    const alertId = String(req.params.id ?? '').trim();

    if (!alertId) {
      return res.status(400).json({
        error: 'INVALID_PRICE_ALERT_ID',
        message: '삭제할 지정가 알림 ID가 없습니다.',
      });
    }

    try {
      const { data, error } = await db(req)
        .from('price_alerts')
        .delete()
        .eq('id', alertId)
        .eq('member_id', req.member!.id)
        .select('id')
        .maybeSingle();

      if (error) {
        console.error('price alert delete error:', {
          alertId,
          memberId: req.member!.id,
          error,
        });

        return res.status(500).json({
          error: 'PRICE_ALERT_DELETE_FAILED',
          message: '지정가 알림을 삭제하지 못했습니다.',
          detail: error.message,
        });
      }

      if (!data) {
        return res.status(404).json({
          error: 'PRICE_ALERT_NOT_FOUND',
          message:
            '삭제할 지정가 알림을 찾지 못했거나 현재 회원의 알림이 아닙니다.',
        });
      }

      return res.json({
        ok: true,
        deletedId: String(data.id),
      });
    } catch (error) {
      console.error('price alert delete unexpected error:', error);

      return res.status(500).json({
        error: 'PRICE_ALERT_DELETE_FAILED',
        message: '지정가 알림 삭제 중 서버 오류가 발생했습니다.',
      });
    }
  },
);

export default router;