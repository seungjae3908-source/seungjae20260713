import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation } from 'wouter';
import {
  Activity,
  AlertTriangle,
  KeyRound,
  CheckCircle2,
  ChevronRight,
  Loader2,
  MessageCircle,
  Plus,
  Send,
  Trash2,
  Wallet,
  X,
} from 'lucide-react';
import { authorizedFetch } from '@/lib/auth-fetch';
import { ModalHeader } from '@/components/ui/modal-header';
import { useAuth } from '@/lib/auth';
import { closeSettingsModal, isSettingsHref, setSettingsModalTab, useSettingsModal, type SettingsModalTab } from '@/lib/settings-modal';
import { openAccountLinkModal } from '@/lib/account-link-modal';
import { openAutoTradeModal } from '@/lib/auto-trade-modal';
import { recommendAutoTradeLimits } from '@/lib/auto-trade-recommendation';
import {
  BROKER_LABELS,
  MARKET_LABELS,
  STOCK_BROKERS,
  clearRepresentative,
  defaultMarketAccountSettings,
  designateRepresentative,
  isBrokerAllowed,
  loadMarketAccountSettings,
  saveMarketAccountSettings,
  type BrokerId,
  type MarketAccountSettings,
  type MarketId,
} from '@/lib/representative-account';

/**
 * 설정 팝업(모달). 페이지 이동 없이 뜬다.
 * ESC · 바깥클릭 · X 로 닫힌다. 모바일은 아래에서 올라오는 시트 형태.
 *
 * 탭 ① 연결 : 텔레그램(저장/테스트/삭제) + 4시장 계좌(저장/삭제/조회) + 시장별 대표계좌
 * 탭 ② 규칙 : 리치트레이딩 참고값
 *
 * 탭 ② 규칙 : (삭제됨) 리치트레이딩 참고값 표는 이 팝업에서 제거되었다.
 * - 조회 실패는 '확인 불가'. 잔고를 0원으로 지어내지 않는다.
 * - 이 모달은 주문을 만들지 않는다. 실거래 스위치도 건드리지 않는다.
 */

type TelegramState = {
  connected: boolean;
  status: string;
};

type ConnectionRow = {
  exchange: BrokerId;
  accountMode: string;
  configured: boolean;
  lastVerifiedAt: string | null;
  lastErrorCode: string | null;
};

/**
 * 자동매매 상태 — /api/trade-automation/status 가 실제로 내려주는 값만 읽는다.
 * 없는 값은 undefined 로 두고 화면에서 '확인 불가'로 표시한다(0으로 지어내지 않음).
 */
type AutomationPolicy = {
  mode?: 'approval' | 'automatic';
  automaticEnabled?: boolean;
  emergencyStopped?: boolean;
  newEntriesStopped?: boolean;
  marketEnabled?: Record<string, boolean>;
  totalCapitalKrw?: number;
  maxOrderKrw?: number;
  dailyLossLimitPercent?: number;
  maxAssetPercent?: number;
  maxOpenPositions?: number;
  maxDailyOrders?: number;
  maxConsecutiveLosses?: number;
  bitgetLeverage?: number;
  /** 시장별 투입자본 — 서버가 시장(자산군) 단위로 저장하는 실제 값이다. */
  maxAssetClassKrw?: Record<string, number>;
  /** 허용 전략 목록(비어 있으면 작동 사전 점검에서 막힌다). */
  enabledStrategies?: string[];
};

type AutomationStatus = {
  policy?: AutomationPolicy;
  emergencyStopped?: boolean;
  discoveryMaxOrderKrw?: number;
  /** 이 회원이 저장할 수 있는 코인선물 최대 배율(서버 판정). 없으면 현재 값·3배를 기준으로 본다. */
  maximumBitgetLeverage?: number;
};

/**
 * 자동매매 입력 초안 — 화면에서는 문자열로 다루고 저장 직전에 숫자로 바꾼다.
 * 빈 칸을 0 으로 지어내지 않기 위해 문자열 상태를 유지한다.
 */
type LimitDraft = {
  totalCapitalKrw: string;
  maxOrderKrw: string;
  dailyLossLimitPercent: string;
  maxAssetPercent: string;
  maxOpenPositions: string;
  maxDailyOrders: string;
  maxConsecutiveLosses: string;
  bitgetLeverage: string;
};

const EMPTY_LIMIT_DRAFT: LimitDraft = {
  totalCapitalKrw: '',
  maxOrderKrw: '',
  dailyLossLimitPercent: '',
  maxAssetPercent: '',
  maxOpenPositions: '',
  maxDailyOrders: '',
  maxConsecutiveLosses: '',
  bitgetLeverage: '',
};

type LimitField = { key: keyof LimitDraft; label: string; suffix: string; group: string; hint?: string };

const LIMIT_FIELDS: LimitField[] = [
  { key: 'totalCapitalKrw', label: '총 투입자본', suffix: '원', group: '금액' },
  { key: 'maxOrderKrw', label: '1회 주문한도', suffix: '원', group: '금액' },
  { key: 'dailyLossLimitPercent', label: '일일 손실한도', suffix: '%', group: '위험' },
  { key: 'maxAssetPercent', label: '종목 최대비중', suffix: '%', group: '위험' },
  { key: 'maxConsecutiveLosses', label: '연속 손실 차단', suffix: '회', group: '위험' },
  { key: 'maxOpenPositions', label: '동시 보유종목', suffix: '종목', group: '규모' },
  { key: 'maxDailyOrders', label: '일일 최대 주문', suffix: '건', group: '규모', hint: '0 = 기회 기반(제한 없음)' },
  { key: 'bitgetLeverage', label: '코인 선물 배율', suffix: '배', group: '규모' },
];

/** 숫자 필드 → 문자열(없으면 빈 칸, 0 으로 지어내지 않는다). */
function limitText(value: number | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
}

function limitDraftFrom(policy: AutomationPolicy | null | undefined): LimitDraft | null {
  if (!policy) return null;
  return {
    totalCapitalKrw: limitText(policy.totalCapitalKrw),
    maxOrderKrw: limitText(policy.maxOrderKrw),
    dailyLossLimitPercent: limitText(policy.dailyLossLimitPercent),
    maxAssetPercent: limitText(policy.maxAssetPercent),
    maxOpenPositions: limitText(policy.maxOpenPositions),
    maxDailyOrders: limitText(policy.maxDailyOrders),
    maxConsecutiveLosses: limitText(policy.maxConsecutiveLosses),
    bitgetLeverage: limitText(policy.bitgetLeverage),
  };
}

/**
 * 시장별 투입자본 초안 — 서버 policy.maxAssetClassKrw(시장 1개당 실제 저장값)를 그대로 옮긴다.
 * 값이 없으면 빈 칸으로 두고 화면에서 '확인 불가'로 표시한다(0 으로 지어내지 않는다).
 */
type MarketCapitalDraft = Record<MarketId, string>;

const EMPTY_MARKET_CAPITAL_DRAFT: MarketCapitalDraft = {
  KR_STOCK: '',
  US_STOCK: '',
  CRYPTO_SPOT: '',
  CRYPTO_FUTURES: '',
};

function marketCapitalDraftFrom(policy: AutomationPolicy | null | undefined): MarketCapitalDraft {
  const limits = policy?.maxAssetClassKrw;
  const read = (key: string) => {
    const value = limits?.[key];
    return typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
  };
  return {
    KR_STOCK: read('domestic_stock'),
    US_STOCK: read('us_stock'),
    CRYPTO_SPOT: read('crypto_spot'),
    CRYPTO_FUTURES: read('crypto_futures'),
  };
}

const MARKET_CAPITAL_KEYS: Record<MarketId, string> = {
  KR_STOCK: 'domestic_stock',
  US_STOCK: 'us_stock',
  CRYPTO_SPOT: 'crypto_spot',
  CRYPTO_FUTURES: 'crypto_futures',
};

/** 시장별 투입자본 4개를 한 번에 검증한다(서버 clamp 범위와 동일: 5,000 ~ 총 투입자본). */
function parseMarketCapital(
  draft: MarketCapitalDraft,
  totalCapitalKrw: number,
): { ok: true; value: Record<string, number> } | { ok: false; error: string } {
  const labels: Record<MarketId, string> = {
    KR_STOCK: '국내주식',
    US_STOCK: '해외주식',
    CRYPTO_SPOT: '코인 현물',
    CRYPTO_FUTURES: '코인 선물',
  };
  const value: Record<string, number> = {};
  for (const market of MARKETS) {
    const raw = (draft[market] ?? '').trim().replace(/[,\s]/g, '');
    if (!raw) return { ok: false, error: `${labels[market]} 시장 투입자본을 입력해 주세요.` };
    if (!/^\d+$/.test(raw)) return { ok: false, error: `${labels[market]} 시장 투입자본은 숫자만 입력할 수 있습니다.` };
    const num = Number(raw);
    if (!Number.isFinite(num)) return { ok: false, error: `${labels[market]} 시장 투입자본 값이 올바르지 않습니다.` };
    if (num < 5_000) return { ok: false, error: `${labels[market]} 시장 투입자본은 5,000원 이상이어야 합니다.` };
    if (num > totalCapitalKrw) {
      return {
        ok: false,
        error: `${labels[market]} 시장 투입자본은 총 투입자본(${totalCapitalKrw.toLocaleString('ko-KR')}원)을 넘을 수 없습니다.`,
      };
    }
    value[MARKET_CAPITAL_KEYS[market]] = Math.round(num);
  }
  return { ok: true, value };
}

/**
 * 입력값 검증 — 서버 normalizeTradingPolicy 의 허용 범위와 같은 경계를 쓴다.
 * 범위를 벗어난 값을 보내면 서버가 조용히 잘라내므로, 저장 전에 화면에서 먼저 알린다.
 */
function parseLimitDraft(
  draft: LimitDraft,
  maxLeverage: number,
): { ok: true; value: Record<keyof LimitDraft, number> } | { ok: false; error: string } {
  const read = (key: keyof LimitDraft, label: string, min: number, max: number) => {
    const raw = draft[key].trim().replace(/[,\s]/g, '');
    if (!raw) return { error: `${label} 값을 입력해 주세요.` };
    if (!/^\d+(\.\d+)?$/.test(raw)) return { error: `${label} 은(는) 숫자만 입력할 수 있습니다.` };
    const num = Number(raw);
    if (!Number.isFinite(num)) return { error: `${label} 값이 올바르지 않습니다.` };
    if (num < min || num > max) {
      return { error: `${label} 은(는) ${min.toLocaleString('ko-KR')} ~ ${max.toLocaleString('ko-KR')} 범위여야 합니다.` };
    }
    return { value: num };
  };

  const totalCapital = read('totalCapitalKrw', '총 투입자본', 10_000, 10_000_000_000);
  if ('error' in totalCapital) return { ok: false, error: totalCapital.error! };

  const maxOrder = read('maxOrderKrw', '1회 주문한도', 5_000, Math.min(500_000, totalCapital.value!));
  if ('error' in maxOrder) return { ok: false, error: maxOrder.error! };

  const dailyLoss = read('dailyLossLimitPercent', '일일 손실한도', 0.1, 5);
  if ('error' in dailyLoss) return { ok: false, error: dailyLoss.error! };

  const maxAsset = read('maxAssetPercent', '종목 최대비중', 1, 30);
  if ('error' in maxAsset) return { ok: false, error: maxAsset.error! };

  const consecutive = read('maxConsecutiveLosses', '연속 손실 차단', 1, 20);
  if ('error' in consecutive) return { ok: false, error: consecutive.error! };

  const openPositions = read('maxOpenPositions', '동시 보유종목', 1, 50);
  if ('error' in openPositions) return { ok: false, error: openPositions.error! };

  const dailyOrdersRaw = draft.maxDailyOrders.trim().replace(/[,\s]/g, '');
  if (!dailyOrdersRaw) return { ok: false, error: '일일 최대 주문 값을 입력해 주세요(0 = 기회 기반).' };
  if (!/^\d+$/.test(dailyOrdersRaw)) return { ok: false, error: '일일 최대 주문은 0 이상 정수만 입력할 수 있습니다.' };
  const dailyOrders = Number(dailyOrdersRaw);
  if (dailyOrders < 0 || dailyOrders > 100) return { ok: false, error: '일일 최대 주문은 0 ~ 100 사이여야 합니다.' };

  const leverage = read('bitgetLeverage', '코인 선물 배율', 1, Math.max(1, maxLeverage));
  if ('error' in leverage) return { ok: false, error: leverage.error! };

  return {
    ok: true,
    value: {
      totalCapitalKrw: Math.round(totalCapital.value!),
      maxOrderKrw: Math.round(maxOrder.value!),
      dailyLossLimitPercent: dailyLoss.value!,
      maxAssetPercent: maxAsset.value!,
      maxConsecutiveLosses: Math.round(consecutive.value!),
      maxOpenPositions: Math.round(openPositions.value!),
      maxDailyOrders: dailyOrders,
      bitgetLeverage: Math.round(leverage.value!),
    },
  };
}

/** 서버 거부 코드 → 사람이 읽는 문장. 모르는 코드는 원문을 그대로 보여준다. */
function policySaveError(code: string | undefined): string {
  switch (code) {
    case 'BITGET_LEVERAGE_ROLE_LIMIT':
      return '이 계정 등급에서 허용된 코인선물 배율을 넘었습니다. 배율을 낮춰 다시 저장해 주세요.';
    case 'BITGET_LEVERAGE_POLICY_INVALID':
      return '코인선물 배율 값이 허용 범위를 벗어났습니다.';
    case 'AUTOMATIC_TRADING_CONFIRMATION_REQUIRED':
      return '자동매매 확인 절차가 필요합니다. 자동매매 화면에서 저장해 주세요.';
    case 'MEMBER_TRADING_RESUME_REQUIRED':
      return '긴급정지 또는 신규진입 중지 상태입니다. 한도만 바꿀 수 없으니 자동매매 화면에서 재개 후 저장해 주세요.';
    default:
      return code || '저장하지 못했습니다.';
  }
}

type CredField = { key: string; label: string; placeholder: string };

const CRED_FIELDS: Record<BrokerId, CredField[]> = {
  kiwoom: [
    { key: 'appKey', label: 'App Key', placeholder: '키움 App Key' },
    { key: 'secretKey', label: 'Secret Key', placeholder: '키움 Secret Key' },
  ],
  toss: [
    { key: 'clientId', label: 'Client ID', placeholder: '토스 Client ID' },
    { key: 'clientSecret', label: 'Client Secret', placeholder: '토스 Client Secret' },
    { key: 'accountSeq', label: 'Account Seq · 선택', placeholder: '계좌 일련번호' },
  ],
  upbit: [
    { key: 'accessKey', label: 'Access Key', placeholder: '업비트 Access Key' },
    { key: 'secretKey', label: 'Secret Key', placeholder: '업비트 Secret Key' },
  ],
  bitget: [
    { key: 'apiKey', label: 'API Key', placeholder: '비트겟 API Key' },
    { key: 'secretKey', label: 'Secret Key', placeholder: '비트겟 Secret Key' },
    { key: 'passphrase', label: 'Passphrase', placeholder: '비트겟 Passphrase' },
  ],
};

const MARKETS: MarketId[] = ['KR_STOCK', 'US_STOCK', 'CRYPTO_SPOT', 'CRYPTO_FUTURES'];

function emptyDraft(broker: BrokerId): Record<string, string> {
  return Object.fromEntries(CRED_FIELDS[broker].map((field) => [field.key, '']));
}

async function readJson<T>(response: Response): Promise<T & { error?: string }> {
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  return (payload ?? {}) as T & { error?: string };
}

/** 코인선물 배율은 시장 전용 항목이라 나머지 공통 항목과 분리해 보여준다.
 *  총 투입자본은 위쪽 '총금액' 단일 입력칸으로만 받는다(4시장 공통). */
const SHARED_LIMIT_FIELDS = LIMIT_FIELDS.filter((field) => field.key !== 'bitgetLeverage' && field.key !== 'totalCapitalKrw');
const FUTURES_LIMIT_FIELDS = LIMIT_FIELDS.filter((field) => field.key === 'bitgetLeverage');

/** 금액 초안(문자열)을 화면용 원 표기로 바꾼다. 비었거나 숫자가 아니면 '—'. */
function wonPreview(raw: string): string {
  const digits = (raw ?? '').trim().replace(/[,\s]/g, '');
  if (!/^\d+$/.test(digits)) return '—';
  const value = Number(digits);
  return Number.isFinite(value) ? `${value.toLocaleString('ko-KR')}원` : '—';
}

/** 숫자 입력 한 칸 — 빈 칸은 '확인 불가'로 두고 0 으로 채우지 않는다. */
function LimitFieldRow({
  field,
  value,
  onChange,
}: {
  field: LimitField;
  value: string;
  onChange: (key: keyof LimitDraft, next: string) => void;
}) {
  return (
    <label className="block" data-testid={`settings-limit-row-${field.key}`}>
      <span className="flex items-baseline justify-between gap-1">
        <span className="text-[10px] font-bold text-muted-foreground">{field.label}</span>
        <span className="text-[9px] font-extrabold text-muted-foreground/70">{field.group}</span>
      </span>
      <span className="mt-0.5 flex items-center gap-1 rounded-xl border border-card-border bg-background px-2 focus-within:border-primary">
        <input
          type="text"
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
          value={value}
          placeholder="확인 불가"
          onChange={(event) => onChange(field.key, event.currentTarget.value)}
          data-testid={`settings-limit-input-${field.key}`}
          className="h-9 min-w-0 flex-1 bg-transparent text-sm font-extrabold tabular-nums outline-none placeholder:text-muted-foreground/50"
        />
        <span className="shrink-0 text-[10px] font-extrabold text-muted-foreground">{field.suffix}</span>
      </span>
      {field.hint ? (
        <span className="mt-0.5 block text-[9px] leading-3 text-muted-foreground/70">{field.hint}</span>
      ) : null}
    </label>
  );
}

export function SettingsModalHost() {
  const modal = useSettingsModal();
  const auth = useAuth();
  const userId = auth.user?.id ?? null;
  const signedIn = Boolean(auth.user);

  const [marketSettings, setMarketSettings] = useState<MarketAccountSettings>(() => defaultMarketAccountSettings());
  const [connections, setConnections] = useState<Partial<Record<BrokerId, ConnectionRow>>>({});
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [brokerDraft, setBrokerDraft] = useState<Record<MarketId, BrokerId>>(defaultMarketAccountSettings().broker);
  const [secrets, setSecrets] = useState<Partial<Record<MarketId, Record<string, string>>>>({});
  const [busyMarket, setBusyMarket] = useState<MarketId | null>(null);
  const [marketMessages, setMarketMessages] = useState<Partial<Record<MarketId, { kind: 'ok' | 'error'; text: string }>>>({});

  const [telegram, setTelegram] = useState<TelegramState | null>(null);
  const [telegramBusy, setTelegramBusy] = useState(false);
  const [telegramMessage, setTelegramMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [telegramLink, setTelegramLink] = useState<string | null>(null);
  /** 텔레그램 방(다중 연결) — 봇토큰·방 아이디를 직접 입력해 여러 개 등록한다. */
  type TelegramRoom = {
    id: string; label: string; chatIdMasked: string; hasBotToken: boolean;
    enabled: boolean; lastVerifiedAt: string | null;
  };
  const [telegramRooms, setTelegramRooms] = useState<TelegramRoom[]>([]);
  const [roomDraft, setRoomDraft] = useState({ label: '', chatId: '', botToken: '' });
  const [roomBusy, setRoomBusy] = useState<string | null>(null);
  const [roomMessage, setRoomMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const [automation, setAutomation] = useState<AutomationStatus | null>(null);
  const [automationNote, setAutomationNote] = useState<string | null>(null);
  /** 자동매매 입력 초안(금액·위험·규모). 서버 저장값을 불러온 뒤에만 채워진다. */
  const [limitDraft, setLimitDraft] = useState<LimitDraft | null>(null);
  const [limitBusy, setLimitBusy] = useState(false);
  const [limitMessage, setLimitMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  /** 시장별 투입자본 초안(4시장 각각). */
  const [marketCapitalDraft, setMarketCapitalDraft] = useState<MarketCapitalDraft>(EMPTY_MARKET_CAPITAL_DRAFT);
  /** 자동매매 탭에서 지금 설정 중인 시장. */
  const [autoMarket, setAutoMarket] = useState<MarketId>('KR_STOCK');
  /** 시장을 골랐는지 — 처음엔 4시장 선택 화면(팝업)만 보여준다. */
  const [autoMarketPicked, setAutoMarketPicked] = useState(false);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const [, setLocation] = useLocation();

  useEffect(() => {
    if (!modal.open) return;
    const loaded = loadMarketAccountSettings(userId);
    setMarketSettings(loaded);
    setBrokerDraft(loaded.broker);
    setSecrets({});
    setMarketMessages({});
    setTelegramLink(null);
  }, [modal.open, userId]);

  const loadTelegram = useCallback(async () => {
    if (!signedIn) {
      setTelegram(null);
      return;
    }
    try {
      const response = await authorizedFetch('/api/user-integrations', {}, { timeoutMs: null });
      const payload = await readJson<{ telegram?: TelegramState }>(response);
      if (!response.ok || !payload.telegram) {
        setTelegram({ connected: false, status: payload.error ?? '확인 불가' });
        return;
      }
      setTelegram({ connected: Boolean(payload.telegram.connected), status: String(payload.telegram.status ?? 'UNKNOWN') });
    } catch {
      setTelegram({ connected: false, status: '확인 불가' });
    }
  }, [signedIn]);

  const loadConnections = useCallback(async () => {
    if (!signedIn) {
      setConnections({});
      setStatusNote(null);
      return;
    }
    try {
      const response = await authorizedFetch('/api/trade-automation/status');
      const payload = await readJson<{ connections?: ConnectionRow[] }>(response);
      if (!response.ok) {
        setStatusNote('연결 상태 확인 불가');
        setConnections({});
        return;
      }
      const next: Partial<Record<BrokerId, ConnectionRow>> = {};
      for (const row of payload.connections ?? []) next[row.exchange] = row;
      setConnections(next);
      setStatusNote(null);
    } catch {
      setStatusNote('연결 상태 확인 불가');
      setConnections({});
    }
  }, [signedIn]);

  const loadAutomationStatus = useCallback(async () => {
    if (!signedIn) {
      setAutomation(null);
      setAutomationNote('로그인하면 자동매매 상태를 확인할 수 있습니다.');
      return;
    }
    try {
      const response = await authorizedFetch('/api/trade-automation/status');
      const payload = await readJson<AutomationStatus>(response);
      if (!response.ok) {
        setAutomation(null);
        setAutomationNote('확인 불가 — 자동매매 상태를 불러오지 못했습니다.');
        return;
      }
      setAutomation(payload);
      setAutomationNote(null);
    } catch {
      setAutomation(null);
      setAutomationNote('확인 불가 — 자동매매 상태를 불러오지 못했습니다.');
    }
  }, [signedIn]);

  useEffect(() => {
    setAutoMarketPicked(false);
    setLimitMessage(null);
  }, [modal.open, modal.tab]);

  useEffect(() => {
    if (!modal.open) return;
    if (modal.tab === 'menu' || modal.tab === 'telegram') { void loadTelegram(); void loadRooms(); }
    if (modal.tab === 'menu' || modal.tab === 'accounts') void loadConnections();
    if (modal.tab === 'menu' || modal.tab === 'auto-trading') void loadAutomationStatus();
  }, [modal.open, modal.tab, loadTelegram, loadConnections, loadAutomationStatus]);

  // 서버 저장값을 불러오면 입력 초안을 그 값으로 채운다(빈 칸은 빈 칸으로 두고 0 으로 지어내지 않는다).
  // 서버 저장값을 불러오면 입력 초안만 그 값으로 맞춘다. 저장 직후 안내 문구는 유지한다.
  useEffect(() => {
    setLimitDraft(limitDraftFrom(automation?.policy));
    setMarketCapitalDraft(marketCapitalDraftFrom(automation?.policy));
  }, [automation]);

  const maxLeverage = useMemo(() => {
    if (typeof automation?.maximumBitgetLeverage === 'number') return automation.maximumBitgetLeverage;
    const current = Number(automation?.policy?.bitgetLeverage);
    return Number.isFinite(current) && current > 0 ? Math.max(3, current) : 3;
  }, [automation]);

  /**
   * 총금액 하나만 입력하면 4시장 투입자본과 한도 추천값을 한 번에 채운다.
   * 범위(10,000 ~ 10,000,000,000원) 밖이거나 숫자가 아니면 총금액 칸만 갱신하고 나머지는 건드리지 않는다.
   */
  const applyRecommendedFromTotal = useCallback((raw: string) => {
    const digits = raw.trim().replace(/[,\s]/g, '');
    const total = /^\d+$/.test(digits) ? Number(digits) : Number.NaN;
    if (!Number.isFinite(total) || total < 10_000 || total > 10_000_000_000) {
      setLimitDraft((current) => (current ? { ...current, totalCapitalKrw: raw } : current));
      setLimitMessage(null);
      return;
    }
    const rec = recommendAutoTradeLimits(total, maxLeverage);
    setLimitDraft({
      totalCapitalKrw: String(rec.totalCapitalKrw),
      maxOrderKrw: String(rec.maxOrderKrw),
      dailyLossLimitPercent: String(rec.dailyLossLimitPercent),
      maxAssetPercent: String(rec.maxAssetPercent),
      maxOpenPositions: String(rec.maxOpenPositions),
      maxDailyOrders: String(rec.maxDailyOrders),
      maxConsecutiveLosses: String(rec.maxConsecutiveLosses),
      bitgetLeverage: String(rec.bitgetLeverage),
    });
    setMarketCapitalDraft({
      KR_STOCK: String(rec.maxAssetClassKrw.domestic_stock),
      US_STOCK: String(rec.maxAssetClassKrw.us_stock),
      CRYPTO_SPOT: String(rec.maxAssetClassKrw.crypto_spot),
      CRYPTO_FUTURES: String(rec.maxAssetClassKrw.crypto_futures),
    });
    setLimitMessage({ kind: 'ok', text: '총금액에 맞춰 4시장 투입자본과 한도를 추천값으로 채웠습니다. 그대로 저장하면 됩니다.' });
  }, [maxLeverage]);

  /** 자동매매 입력값 저장 — 한도 값만 갱신하고 ON/OFF·실거래 스위치는 서버가 그대로 보존한다. */
  const saveLimits = useCallback(async () => {
    if (!signedIn || !limitDraft) return;
    const policy = automation?.policy;
    if (!policy) {
      setLimitMessage({ kind: 'error', text: '확인 불가 — 현재 설정을 불러오지 못해 저장할 수 없습니다.' });
      return;
    }
    const parsed = parseLimitDraft(limitDraft, maxLeverage);
    if (!parsed.ok) {
      setLimitMessage({ kind: 'error', text: parsed.error });
      return;
    }
    const parsedCapital = parseMarketCapital(marketCapitalDraft, parsed.value.totalCapitalKrw);
    if (!parsedCapital.ok) {
      setLimitMessage({ kind: 'error', text: parsedCapital.error });
      return;
    }
    setLimitBusy(true);
    setLimitMessage(null);
    try {
      // 허용 전략이 비어 있으면 4시장 기본 전략을 추천값으로 채운다(작동 버튼 사전 점검이 막히지 않게).
      const recommended = recommendAutoTradeLimits(parsed.value.totalCapitalKrw, maxLeverage);
      const enabledStrategies = Array.isArray(policy.enabledStrategies) && policy.enabledStrategies.length > 0
        ? policy.enabledStrategies
        : recommended.enabledStrategies;
      const response = await authorizedFetch('/api/trade-automation/policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        // 현재 정책 전체를 그대로 보내고 한도 값만 교체한다(다른 항목 초기화 방지).
        body: JSON.stringify({
          ...policy,
          ...parsed.value,
          enabledStrategies,
          // 시장별 투입자본 — 서버가 시장(자산군) 단위로 실제 저장하는 값.
          maxAssetClassKrw: { ...(policy.maxAssetClassKrw ?? {}), ...parsedCapital.value },
          confirmation: { acknowledged: true },
        }),
      });
      const payload = await readJson<{ policy?: AutomationPolicy }>(response);
      if (!response.ok || !payload.policy) {
        setLimitMessage({ kind: 'error', text: policySaveError(payload.error) });
        return;
      }
      setLimitDraft(limitDraftFrom(payload.policy));
      setMarketCapitalDraft(marketCapitalDraftFrom(payload.policy));
      setAutomation((current) => (current ? { ...current, policy: payload.policy } : current));
      // 코인선물 엔진 운용자본을 환경설정의 코인선물 투입자본(원→USDT 환산)과 연결한다.
      let gridNote = '';
      const futuresKrw = Number(payload.policy.maxAssetClassKrw?.crypto_futures);
      if (Number.isFinite(futuresKrw) && futuresKrw > 0) {
        try {
          const gridRes = await authorizedFetch('/api/grid-auto-trade/capital', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ capitalKrw: Math.round(futuresKrw) }),
          });
          const gridPayload = await readJson<{ ok?: boolean; warning?: string | null; config?: { capitalUsdt?: number | null } }>(gridRes);
          if (!gridRes.ok || gridPayload.ok === false) {
            gridNote = ' 코인선물 엔진 자본 연동은 실패했습니다(설정은 저장됨).';
          } else if (gridPayload.warning === 'FX_UNAVAILABLE' || gridPayload.config?.capitalUsdt == null) {
            gridNote = ' 코인선물 엔진 자본 연동은 환율 조회 실패로 보류됐습니다.';
          } else {
            gridNote = ` 코인선물 엔진 운용자본 ${Number(gridPayload.config?.capitalUsdt).toFixed(2)} USDT 연동 완료.`;
          }
        } catch {
          gridNote = ' 코인선물 엔진 자본 연동은 실패했습니다(설정은 저장됨).';
        }
      }
      setLimitMessage({ kind: 'ok', text: `저장했습니다. 자동매매 ON/OFF와 실거래 스위치는 바뀌지 않았습니다.${gridNote}` });
    } catch (caught) {
      setLimitMessage({
        kind: 'error',
        text: caught instanceof Error ? caught.message : '저장하지 못했습니다.',
      });
    } finally {
      setLimitBusy(false);
    }
  }, [signedIn, limitDraft, automation, maxLeverage]);
  // /settings · /more 로 가는 링크는 페이지 이동 대신 팝업을 연다.
  // (상단 톱니, 사이드바, 모바일 하단 탭 어디서 눌러도 동일하게 팝업)
  useEffect(() => {
    function onDocumentClick(event: MouseEvent) {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return;
      const target = event.target as Element | null;
      // 열린 팝업(설정·계좌연동 등) 내부 클릭은 가로채지 않는다.
      if (target?.closest?.('[role="dialog"]')) return;
      const anchor = target?.closest?.('a[href]') as HTMLAnchorElement | null;
      if (!anchor) return;
      if (anchor.target && anchor.target !== '_self') return;
      if (!isSettingsHref(anchor.getAttribute('href'))) return;
      event.preventDefault();
      setSettingsModalTab('menu');
    }
    document.addEventListener('click', onDocumentClick, true);
    return () => document.removeEventListener('click', onDocumentClick, true);
  }, []);

  useEffect(() => {
    if (!modal.open) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.stopPropagation();
        closeSettingsModal();
      }
    }
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = previousOverflow;
    };
  }, [modal.open]);

  const updateMarketSettings = (next: MarketAccountSettings) => {
    setMarketSettings(next);
    saveMarketAccountSettings(userId, next);
  };

  function changeBroker(market: MarketId, broker: BrokerId) {
    if (!isBrokerAllowed(market, broker)) return;
    setBrokerDraft((current) => ({ ...current, [market]: broker }));
    setSecrets((current) => ({ ...current, [market]: emptyDraft(broker) }));
    setMarketMessages((current) => ({ ...current, [market]: undefined }));
    updateMarketSettings({
      broker: { ...marketSettings.broker, [market]: broker },
      representative: {
        ...marketSettings.representative,
        ...(marketSettings.representative[market] === broker ? { [market]: broker } : {}),
      },
    });
  }

  async function saveKeys(market: MarketId) {
    const broker = brokerDraft[market];
    const draft = secrets[market] ?? emptyDraft(broker);
    const credentials = Object.fromEntries(
      CRED_FIELDS[broker].map((field) => [field.key, String(draft[field.key] ?? '').trim()]),
    );
    const required = CRED_FIELDS[broker].filter((field) => !field.label.includes('선택'));
    if (required.some((field) => !credentials[field.key])) {
      setMarketMessages((current) => ({ ...current, [market]: { kind: 'error', text: '필수 키를 모두 입력해 주세요.' } }));
      return;
    }
    setBusyMarket(market);
    try {
      const response = await authorizedFetch(`/api/trade-automation/connections/${broker}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountMode: 'live',
          purpose: 'live_execution',
          permissions: ['read', 'orders'],
          credentials,
        }),
      });
      const payload = await readJson<{ configured?: boolean }>(response);
      if (!response.ok || payload.configured !== true) {
        throw new Error(payload.error ?? '키 저장에 실패했습니다.');
      }
      setSecrets((current) => ({ ...current, [market]: emptyDraft(broker) }));
      await loadConnections();
      setMarketMessages((current) => ({
        ...current,
        [market]: { kind: 'ok', text: `${BROKER_LABELS[broker]} 키를 암호화 저장했습니다. 저장만으로 실주문은 켜지지 않습니다.` },
      }));
    } catch (caught) {
      setMarketMessages((current) => ({
        ...current,
        [market]: { kind: 'error', text: caught instanceof Error ? caught.message : '키 저장에 실패했습니다.' },
      }));
    } finally {
      setBusyMarket(null);
    }
  }

  async function verifyKeys(market: MarketId) {
    const broker = brokerDraft[market];
    setBusyMarket(market);
    try {
      const response = await authorizedFetch(`/api/trade-automation/connections/${broker}/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmed: true }),
      });
      const payload = await readJson<{ verified?: boolean }>(response);
      if (!response.ok || payload.verified !== true) {
        throw new Error(payload.error ?? '조회에 실패했습니다.');
      }
      await loadConnections();
      setMarketMessages((current) => ({
        ...current,
        [market]: { kind: 'ok', text: '키 유효성과 계좌 조회를 확인했습니다. 검증 중 실제 주문은 0건입니다.' },
      }));
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : '조회에 실패했습니다.';
      setMarketMessages((current) => ({
        ...current,
        [market]: { kind: 'error', text: `확인 불가 — ${message}` },
      }));
    } finally {
      setBusyMarket(null);
    }
  }

  async function deleteKeys(market: MarketId) {
    const broker = brokerDraft[market];
    setBusyMarket(market);
    try {
      const response = await authorizedFetch(`/api/trade-automation/connections/${broker}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmed: true }),
      });
      const payload = await readJson<{ configured?: boolean }>(response);
      if (!response.ok || payload.configured !== false) {
        throw new Error(payload.error ?? '키 삭제에 실패했습니다.');
      }
      await loadConnections();
      setMarketMessages((current) => ({
        ...current,
        [market]: { kind: 'ok', text: `${BROKER_LABELS[broker]} 키를 삭제했습니다.` },
      }));
    } catch (caught) {
      setMarketMessages((current) => ({
        ...current,
        [market]: { kind: 'error', text: caught instanceof Error ? caught.message : '키 삭제에 실패했습니다.' },
      }));
    } finally {
      setBusyMarket(null);
    }
  }

  async function telegramLinkStart() {
    setTelegramBusy(true);
    setTelegramMessage(null);
    try {
      const response = await authorizedFetch('/api/user-integrations/telegram/link', { method: 'POST' });
      const payload = await readJson<{ deepLink?: string | null }>(response);
      if (!response.ok) throw new Error(payload.error ?? '텔레그램 연결을 시작하지 못했습니다.');
      if (!payload.deepLink) throw new Error('TELEGRAM_BOT_USERNAME_NOT_CONFIGURED');
      setTelegramLink(payload.deepLink);
      window.open(payload.deepLink, '_blank', 'noopener,noreferrer');
      setTelegramMessage({ kind: 'ok', text: '텔레그램 앱에서 봇 대화를 열어 연결을 마쳐 주세요.' });
      await loadTelegram();
    } catch (caught) {
      setTelegramMessage({ kind: 'error', text: caught instanceof Error ? caught.message : '텔레그램 연결을 시작하지 못했습니다.' });
    } finally {
      setTelegramBusy(false);
    }
  }

  /** 계정 탭 — 비밀번호 변경 */
  const [passwordDraft, setPasswordDraft] = useState('');
  const [passwordConfirmDraft, setPasswordConfirmDraft] = useState('');
  const [passwordBusy, setPasswordBusy] = useState(false);
  const [passwordMessage, setPasswordMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  async function changeAccountPassword() {
    if (passwordDraft.length < 8) {
      setPasswordMessage({ kind: 'error', text: '새 비밀번호는 8자 이상이어야 합니다.' });
      return;
    }
    if (passwordDraft !== passwordConfirmDraft) {
      setPasswordMessage({ kind: 'error', text: '두 비밀번호가 서로 다릅니다.' });
      return;
    }
    setPasswordBusy(true);
    setPasswordMessage(null);
    try {
      await auth.changePassword(passwordDraft);
      setPasswordDraft('');
      setPasswordConfirmDraft('');
      setPasswordMessage({ kind: 'ok', text: '비밀번호를 바꿨습니다. 다음 로그인 때 새 비밀번호를 쓰세요.' });
    } catch (caught) {
      setPasswordMessage({ kind: 'error', text: caught instanceof Error ? caught.message : '비밀번호를 바꾸지 못했습니다.' });
    } finally {
      setPasswordBusy(false);
    }
  }

  const loadRooms = useCallback(async () => {
    try {
      const response = await authorizedFetch('/api/user-integrations/telegram/rooms');
      const payload = await readJson<{ rooms?: TelegramRoom[] }>(response);
      setTelegramRooms(response.ok && Array.isArray(payload.rooms) ? payload.rooms : []);
    } catch {
      setTelegramRooms([]);
    }
  }, []);

  async function addRoom() {
    const chatId = roomDraft.chatId.trim();
    if (!chatId) {
      setRoomMessage({ kind: 'error', text: '텔레그램 방 아이디를 입력해 주세요.' });
      return;
    }
    setRoomBusy('add');
    setRoomMessage(null);
    try {
      const response = await authorizedFetch('/api/user-integrations/telegram/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: roomDraft.label.trim(),
          chatId,
          botToken: roomDraft.botToken.trim(),
        }),
      });
      const payload = await readJson<{ room?: TelegramRoom; error?: string }>(response);
      if (!response.ok || !payload.room) {
        setRoomMessage({ kind: 'error', text: `방을 추가하지 못했습니다 (${payload.error ?? response.status}). 봇이 방에 들어가 있는지 확인해 주세요.` });
        return;
      }
      setRoomDraft({ label: '', chatId: '', botToken: '' });
      setRoomMessage({ kind: 'ok', text: '방을 추가했습니다. 확인 메시지를 보냈습니다.' });
      await loadRooms();
    } catch {
      setRoomMessage({ kind: 'error', text: '방 추가 요청이 실패했습니다.' });
    } finally {
      setRoomBusy(null);
    }
  }

  async function testRoom(roomId: string) {
    setRoomBusy(roomId);
    setRoomMessage(null);
    try {
      const response = await authorizedFetch(`/api/user-integrations/telegram/rooms/${roomId}/test`, { method: 'POST' });
      const payload = await readJson<{ ok?: boolean; error?: string }>(response);
      setRoomMessage(response.ok && payload.ok
        ? { kind: 'ok', text: '테스트 메시지를 보냈습니다.' }
        : { kind: 'error', text: `전송 실패 (${payload.error ?? response.status})` });
    } catch {
      setRoomMessage({ kind: 'error', text: '테스트 전송이 실패했습니다.' });
    } finally {
      setRoomBusy(null);
    }
  }

  async function removeRoom(roomId: string) {
    setRoomBusy(roomId);
    setRoomMessage(null);
    try {
      const response = await authorizedFetch(`/api/user-integrations/telegram/rooms/${roomId}`, { method: 'DELETE' });
      if (!response.ok) {
        const payload = await readJson<{ error?: string }>(response);
        setRoomMessage({ kind: 'error', text: `삭제하지 못했습니다 (${payload.error ?? response.status})` });
        return;
      }
      setRoomMessage({ kind: 'ok', text: '방을 삭제했습니다.' });
      await loadRooms();
    } catch {
      setRoomMessage({ kind: 'error', text: '삭제 요청이 실패했습니다.' });
    } finally {
      setRoomBusy(null);
    }
  }

  async function telegramTest() {
    setTelegramBusy(true);
    setTelegramMessage(null);
    try {
      const response = await authorizedFetch('/api/user-integrations/telegram/test', { method: 'POST' });
      const payload = await readJson<{ status?: string; attempts?: number }>(response);
      if (!response.ok) throw new Error(payload.error ?? '테스트 메시지 전송에 실패했습니다.');
      setTelegramMessage({ kind: 'ok', text: `테스트 메시지 전송 완료 · ${payload.attempts ?? 1}회 시도` });
    } catch (caught) {
      setTelegramMessage({ kind: 'error', text: caught instanceof Error ? caught.message : '테스트 메시지 전송에 실패했습니다.' });
    } finally {
      setTelegramBusy(false);
    }
  }

  async function telegramDelete() {
    setTelegramBusy(true);
    setTelegramMessage(null);
    try {
      const response = await authorizedFetch('/api/user-integrations/telegram', { method: 'DELETE' });
      if (!response.ok) {
        const payload = await readJson<unknown>(response);
        throw new Error(payload.error ?? '텔레그램 연결 삭제에 실패했습니다.');
      }
      setTelegramLink(null);
      await loadTelegram();
      setTelegramMessage({ kind: 'ok', text: '텔레그램 연결을 삭제했습니다.' });
    } catch (caught) {
      setTelegramMessage({ kind: 'error', text: caught instanceof Error ? caught.message : '텔레그램 연결 삭제에 실패했습니다.' });
    } finally {
      setTelegramBusy(false);
    }
  }

  const policy = automation?.policy ?? null;
  const marketSwitches: Array<{ id: MarketId; key: string; label: string }> = [
    { id: 'KR_STOCK', key: 'domestic_stock', label: '국내주식' },
    { id: 'US_STOCK', key: 'us_stock', label: '해외주식' },
    { id: 'CRYPTO_SPOT', key: 'crypto_spot', label: '코인 현물' },
    { id: 'CRYPTO_FUTURES', key: 'crypto_futures', label: '코인 선물' },
  ];
  const isEmergencyStopped = automation?.emergencyStopped ?? policy?.emergencyStopped ?? null;
  const autoMarketLabel = marketSwitches.find((market) => market.id === autoMarket)?.label ?? '국내주식';

  if (!modal.open) return null;

  const sectionTitle: Record<Exclude<SettingsModalTab, 'menu'>, string> = {
    'auto-trading': '자동매매',
    accounts: '계좌연동',
    telegram: '텔레그램',
    account: '계정',
  };
  const representativeCount = MARKETS.filter((market) => Boolean(marketSettings.representative[market])).length;

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/60 p-3 backdrop-blur-[2px] sm:p-6"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) closeSettingsModal();
      }}
      data-testid="settings-modal-overlay"
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="설정"
        className="relative flex max-h-[90vh] w-full max-w-[540px] min-w-0 flex-col overflow-hidden rounded-[22px] border border-card-border bg-card shadow-[0_28px_80px_-18px_rgba(0,0,0,0.95)] sm:max-h-[84vh]"
        data-testid="settings-modal"
      >
        <ModalHeader
          eyebrow="SETTINGS"
          title="설정"
          subtitle={signedIn ? (auth.displayName ?? auth.user?.email ?? '로그인됨') : '로그인하면 연결을 사용할 수 있습니다'}
          // 하위 화면에서 뒤로가기 → 설정 메뉴. 메뉴에서 뒤로가기 → 팝업 닫기.
          onBack={() => { if (modal.tab !== 'menu') { setSettingsModalTab('menu'); return; } closeSettingsModal(); }}
          backLabel={modal.tab === 'menu' ? '설정 닫기' : '설정 메뉴로 돌아가기'}
          backTestId="settings-modal-back"
          onClose={closeSettingsModal}
          closeLabel={modal.tab === 'menu' ? '설정 닫기' : '설정 닫기'}
          closeTestId="settings-modal-close"
        />

        {modal.tab === 'menu' ? null : (
          <div className="flex shrink-0 items-center justify-center gap-2 border-b border-card-border bg-secondary px-3 py-2">
            <span className="truncate text-sm font-black text-foreground" data-testid="settings-modal-section">
              {sectionTitle[modal.tab]}
            </span>
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto bg-card px-3 pb-6 pt-3 sm:px-4" data-testid="settings-modal-body">
          {modal.tab === 'menu' ? (
            <div className="space-y-2.5" data-testid="settings-modal-menu">

              {[
                {
                  id: 'auto-trading' as const,
                  icon: Activity,
                  title: '자동매매',
                  desc: '실행 규칙·배율·주문한도·보유종목 참고값',
                  badge: '설정값 · 실거래 스위치 아님',
                  tone: 'border-card-border text-muted-foreground',
                },
                {
                  id: 'accounts' as const,
                  icon: Wallet,
                  title: '계좌연동',
                  desc: '국내·해외 주식, 코인 현물·선물 키 저장·조회',
                  badge: representativeCount > 0 ? `대표계좌 ${representativeCount}개 시장` : '대표계좌 없음',
                  tone: representativeCount > 0 ? 'border-emerald-500/40 text-emerald-500' : 'border-amber-500/40 text-amber-500',
                },
                {
                  id: 'account' as const,
                  icon: KeyRound,
                  title: '계정',
                  desc: '아이디 확인 · 비밀번호 변경',
                  badge: signedIn ? '로그인됨' : '로그인 필요',
                  tone: 'border-card-border text-muted-foreground',
                },
                {
                  id: 'telegram' as const,
                  icon: MessageCircle,
                  title: '텔레그램',
                  desc: '알림 연결 저장·테스트·삭제',
                  badge: !signedIn ? '로그인 필요' : !telegram ? '확인 중' : telegram.connected ? '연결됨' : '연결 안 됨',
                  tone: telegram?.connected ? 'border-emerald-500/40 text-emerald-500' : 'border-card-border text-muted-foreground',
                },
              ].map((item) => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      if (item.id === 'accounts') { openAccountLinkModal(); closeSettingsModal(); return; }
                      if (item.id === 'auto-trading') { closeSettingsModal(); openAutoTradeModal(); return; }
                      setSettingsModalTab(item.id);
                    }}
                    data-testid={`settings-menu-${item.id}`}
                    className="group flex w-full items-center justify-center gap-3 rounded-2xl border border-card-border bg-secondary p-3 text-center transition hover:border-amber-400/45 hover:bg-accent active:scale-[0.99]"
                  >
                    <span className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border ${item.id === 'auto-trading' ? 'border-amber-400/30 bg-amber-400/10 text-amber-300' : item.id === 'accounts' ? 'border-sky-400/30 bg-sky-400/10 text-sky-300' : item.id === 'telegram' ? 'border-emerald-400/30 bg-emerald-400/10 text-emerald-300' : 'border-violet-400/30 bg-violet-400/10 text-violet-300'}`}>
                      <Icon className="h-5 w-5" aria-hidden />
                    </span>
                    <span className="min-w-0 flex-1 text-center">
                      <span className="flex flex-wrap items-center justify-center gap-1.5">
                        <span className="text-sm font-black text-foreground">{item.title}</span>
                        <span className={`rounded-full border px-2 py-0.5 text-[10px] font-extrabold ${item.tone}`}>
                          {item.badge}
                        </span>
                      </span>
                      <span className="mt-0.5 block truncate text-[11px] font-semibold text-muted-foreground">
                        {item.desc}
                      </span>
                    </span>
                    <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground/70 transition group-hover:text-amber-300" aria-hidden />
                  </button>
                );
              })}

              <p className="rounded-2xl border border-card-border bg-card p-3 text-[10px] leading-4 text-muted-foreground">
                이 팝업은 주문을 만들지 않고 실거래 스위치도 켜지 않습니다. 키를 저장해도 서버 실거래 스위치가 꺼져 있으면
                주문은 나가지 않습니다.
              </p>
            </div>
          ) : null}

          {modal.tab === 'account' ? (
            <div className="space-y-3">
              <section className="rounded-2xl border border-card-border bg-card p-3" data-testid="settings-account">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="flex items-center gap-2 text-sm font-black text-foreground">
                    <KeyRound className="h-4 w-4" aria-hidden />
                    계정
                  </h3>
                  <span className="shrink-0 rounded-full border border-card-border px-2.5 py-1 text-[10px] font-extrabold text-muted-foreground">
                    {signedIn ? '로그인됨' : '로그인 필요'}
                  </span>
                </div>
                <dl className="mt-2 space-y-1 text-[11px]">
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-muted-foreground">아이디</dt>
                    <dd className="truncate font-black text-foreground" data-testid="settings-account-id">
                      {signedIn ? (auth.displayName ?? '확인 불가') : '로그인하면 표시됩니다'}
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-muted-foreground">권한</dt>
                    <dd className="truncate font-bold text-foreground">{signedIn ? String(auth.membershipLevel) : '확인 불가'}</dd>
                  </div>
                </dl>
              </section>

              <section className="rounded-2xl border border-card-border bg-card p-3" data-testid="settings-account-password">
                <h3 className="text-sm font-black text-foreground">비밀번호 변경</h3>
                <p className="mt-1 text-[11px] leading-4 text-muted-foreground">
                  새 비밀번호만 정하면 됩니다(8자 이상). 바꾼 뒤에는 다시 로그인해 주세요.
                </p>
                <div className="mt-2 space-y-1.5">
                  <label className="block">
                    <span className="text-[11px] font-bold text-foreground">새 비밀번호</span>
                    <input
                      type="password"
                      autoComplete="new-password"
                      value={passwordDraft}
                      onChange={(event) => { setPasswordDraft(event.currentTarget.value); setPasswordMessage(null); }}
                      data-testid="settings-account-new"
                      className="mt-0.5 h-9 w-full rounded-xl border border-card-border bg-background px-2 text-xs font-semibold outline-none focus:border-primary"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[11px] font-bold text-foreground">새 비밀번호 확인</span>
                    <input
                      type="password"
                      autoComplete="new-password"
                      value={passwordConfirmDraft}
                      onChange={(event) => { setPasswordConfirmDraft(event.currentTarget.value); setPasswordMessage(null); }}
                      data-testid="settings-account-confirm"
                      className="mt-0.5 h-9 w-full rounded-xl border border-card-border bg-background px-2 text-xs font-semibold outline-none focus:border-primary"
                    />
                  </label>
                  <button
                    type="button"
                    disabled={!signedIn || passwordBusy}
                    onClick={() => void changeAccountPassword()}
                    data-testid="settings-account-save"
                    className="flex min-h-10 w-full items-center justify-center gap-1 rounded-xl bg-primary text-xs font-extrabold text-primary-foreground disabled:opacity-40"
                  >
                    {passwordBusy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : '비밀번호 변경'}
                  </button>
                </div>
                {passwordMessage ? (
                  <p
                    className={`mt-2 rounded-xl p-2 text-[11px] font-bold ${passwordMessage.kind === 'ok' ? 'bg-emerald-500/10 text-emerald-500' : 'bg-destructive/10 text-destructive'}`}
                    data-testid="settings-account-message"
                  >
                    {passwordMessage.text}
                  </p>
                ) : null}
              </section>

              <section className="rounded-2xl border border-card-border bg-card p-3" data-testid="settings-account-logout">
                <h3 className="text-sm font-black text-foreground">세션</h3>
                <p className="mt-1 text-[11px] leading-4 text-muted-foreground">이 기기에서 로그아웃합니다.</p>
                <button
                  type="button"
                  disabled={!signedIn}
                  onClick={() => { closeSettingsModal(); void auth.signOut(); }}
                  data-testid="settings-account-logout-button"
                  className="mt-2 flex min-h-10 w-full items-center justify-center rounded-xl border border-destructive/40 bg-destructive/10 text-xs font-extrabold text-destructive disabled:opacity-40"
                >
                  로그아웃
                </button>
              </section>
            </div>
          ) : null}

          {modal.tab === 'telegram' ? (
            <div className="space-y-3">
              {/* 텔레그램 */}
              <section className="rounded-2xl border border-card-border bg-card p-3" data-testid="settings-telegram">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="flex items-center gap-2 text-sm font-black text-foreground">
                    <MessageCircle className="h-4 w-4" aria-hidden />
                    텔레그램 알림 연결
                  </h3>
                  <span
                    className={`shrink-0 rounded-full border px-2.5 py-1 text-[10px] font-extrabold ${
                      telegram?.connected
                        ? 'border-emerald-500/40 text-emerald-500'
                        : 'border-card-border text-muted-foreground'
                    }`}
                    data-testid="settings-telegram-status"
                  >
                    {!signedIn ? '로그인 필요' : !telegram ? '확인 중' : telegram.connected ? '연결됨' : '연결 안 됨'}
                  </span>
                </div>
                {null}
                <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
                  <button
                    type="button"
                    disabled={!signedIn || telegramBusy}
                    onClick={() => void telegramLinkStart()}
                    className="flex min-h-11 items-center justify-center gap-1 rounded-xl bg-primary px-2 text-xs font-extrabold text-primary-foreground disabled:opacity-40"
                    data-testid="settings-telegram-save"
                  >
                    <Plus className="h-4 w-4" aria-hidden /> 연결
                  </button>
                  <button
                    type="button"
                    disabled={!signedIn || telegramBusy}
                    onClick={() => void telegramTest()}
                    className="flex min-h-11 items-center justify-center gap-1 rounded-xl border border-card-border bg-secondary px-2 text-xs font-extrabold disabled:opacity-40"
                    data-testid="settings-telegram-test"
                  >
                    <Send className="h-4 w-4" aria-hidden /> 테스트
                  </button>
                  <button
                    type="button"
                    disabled={!signedIn || telegramBusy}
                    onClick={() => void telegramDelete()}
                    className="flex min-h-11 items-center justify-center gap-1 rounded-xl border border-card-border bg-card px-2 text-xs font-extrabold text-destructive disabled:opacity-40"
                    data-testid="settings-telegram-delete"
                  >
                    <Trash2 className="h-4 w-4" aria-hidden /> 해제
                  </button>
                  <button
                    type="button"
                    disabled={telegramBusy}
                    onClick={() => {
                      setTelegramLink(null);
                      setTelegramMessage(null);
                      void loadTelegram();
                    }}
                    className="flex min-h-11 items-center justify-center gap-1 rounded-xl border border-card-border bg-card px-2 text-xs font-extrabold text-muted-foreground disabled:opacity-40"
                    data-testid="settings-telegram-cancel"
                  >
                    <X className="h-4 w-4" aria-hidden /> 취소
                  </button>
                </div>
                {telegramLink ? (
                  <p className="mt-2 break-all rounded-xl bg-secondary/60 p-2 text-[10px] font-semibold text-muted-foreground">
                    연결 링크: {telegramLink}
                  </p>
                ) : null}
                {telegramMessage ? (
                  <p
                    className={`mt-2 rounded-xl p-2 text-[11px] font-bold ${
                      telegramMessage.kind === 'ok' ? 'bg-emerald-500/10 text-emerald-500' : 'bg-destructive/10 text-destructive'
                    }`}
                    data-testid="settings-telegram-message"
                  >
                    {telegramMessage.text}
                  </p>
                ) : null}
              </section>

              {/* 다중 방 — 봇 토큰·방 아이디 직접 입력 */}
              <section className="rounded-2xl border border-card-border bg-card p-3" data-testid="settings-telegram-rooms">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="flex items-center gap-2 text-sm font-black text-foreground">
                    <Plus className="h-4 w-4" aria-hidden />
                    텔레그램 방 추가
                  </h3>
                  <span className="shrink-0 rounded-full border border-card-border px-2.5 py-1 text-[10px] font-extrabold text-muted-foreground">
                    방 {telegramRooms.length}개
                  </span>
                </div>
                <p className="mt-1 text-[11px] leading-4 text-muted-foreground">
                  봇 토큰과 방 아이디를 넣고 추가하면 그 방으로 실제 확인 메시지를 보냅니다.
                  봇 토큰을 비우면 서버 공용 봇으로 보내며, 그 봇이 방에 들어가 있어야 합니다.
                </p>

                <div className="mt-2 space-y-1.5">
                  <label className="block">
                    <span className="text-[11px] font-bold text-foreground">봇 토큰 (선택)</span>
                    <input
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      value={roomDraft.botToken}
                      onChange={(event) => { const v = event.currentTarget.value; setRoomDraft((c) => ({ ...c, botToken: v })); setRoomMessage(null); }}
                      placeholder="123456789:AA... (비우면 공용 봇)"
                      data-testid="settings-telegram-room-token"
                      className="mt-0.5 h-9 w-full rounded-xl border border-card-border bg-background px-2 text-xs font-semibold outline-none focus:border-primary"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[11px] font-bold text-foreground">텔레그램 방 아이디</span>
                    <input
                      type="text"
                      inputMode="text"
                      autoComplete="off"
                      spellCheck={false}
                      value={roomDraft.chatId}
                      onChange={(event) => { const v = event.currentTarget.value; setRoomDraft((c) => ({ ...c, chatId: v })); setRoomMessage(null); }}
                      placeholder="-1001234567890 또는 @채널명"
                      data-testid="settings-telegram-room-chat"
                      className="mt-0.5 h-9 w-full rounded-xl border border-card-border bg-background px-2 text-xs font-semibold outline-none focus:border-primary"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[11px] font-bold text-foreground">방 이름 (선택)</span>
                    <input
                      type="text"
                      autoComplete="off"
                      spellCheck={false}
                      value={roomDraft.label}
                      onChange={(event) => { const v = event.currentTarget.value; setRoomDraft((c) => ({ ...c, label: v })); setRoomMessage(null); }}
                      placeholder="예: 대표님 알림방"
                      data-testid="settings-telegram-room-label"
                      className="mt-0.5 h-9 w-full rounded-xl border border-card-border bg-background px-2 text-xs font-semibold outline-none focus:border-primary"
                    />
                  </label>
                  <button
                    type="button"
                    disabled={!signedIn || roomBusy !== null}
                    onClick={() => void addRoom()}
                    data-testid="settings-telegram-room-add"
                    className="flex min-h-10 w-full items-center justify-center gap-1 rounded-xl bg-primary text-xs font-extrabold text-primary-foreground disabled:opacity-40"
                  >
                    {roomBusy === 'add' ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <><Plus className="h-4 w-4" aria-hidden /> 방 추가</>}
                  </button>
                </div>

                {telegramRooms.length ? (
                  <ul className="mt-2 space-y-1.5">
                    {telegramRooms.map((room) => (
                      <li key={room.id} className="rounded-xl border border-card-border bg-background p-2" data-testid="settings-telegram-room-row">
                        <div className="flex min-w-0 items-center justify-between gap-2">
                          <span className="min-w-0 truncate text-[11px] font-black text-foreground">
                            {room.label || '방'}
                          </span>
                          <span className="shrink-0 text-[10px] font-bold text-muted-foreground">
                            {room.chatIdMasked}
                          </span>
                        </div>
                        <div className="mt-0.5 flex min-w-0 items-center justify-between gap-2">
                          <span className={`text-[10px] font-bold ${room.hasBotToken ? 'text-emerald-500' : 'text-muted-foreground'}`}>
                            {room.hasBotToken ? '봇 토큰 ••••••••' : '공용 봇 사용'}
                          </span>
                          <span className="flex shrink-0 gap-1">
                            <button
                              type="button"
                              disabled={roomBusy !== null}
                              onClick={() => void testRoom(room.id)}
                              className="rounded-lg border border-card-border px-2 py-1 text-[10px] font-extrabold disabled:opacity-40"
                            >
                              {roomBusy === room.id ? '전송중' : '테스트'}
                            </button>
                            <button
                              type="button"
                              disabled={roomBusy !== null}
                              onClick={() => void removeRoom(room.id)}
                              className="rounded-lg border border-card-border px-2 py-1 text-[10px] font-extrabold text-destructive disabled:opacity-40"
                            >
                              삭제
                            </button>
                          </span>
                        </div>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="mt-2 rounded-xl bg-secondary/50 p-2 text-[11px] font-bold text-muted-foreground">
                    아직 추가한 방이 없습니다.
                  </p>
                )}

                {roomMessage ? (
                  <p
                    className={`mt-2 rounded-xl p-2 text-[11px] font-bold ${
                      roomMessage.kind === 'ok' ? 'bg-emerald-500/10 text-emerald-500' : 'bg-destructive/10 text-destructive'
                    }`}
                    data-testid="settings-telegram-room-message"
                  >
                    {roomMessage.text}
                  </p>
                ) : null}
              </section>

              <p className="rounded-2xl border border-card-border bg-card p-3 text-[10px] leading-4 text-muted-foreground">
                저장은 봇 연결(페어링)로 처리되며, 저장된 토큰은 화면에 원문으로 다시 표시되지 않습니다.
                알림은 로그인한 회원 계정 기준으로만 발송됩니다.
              </p>
            </div>
          ) : null}

          {modal.tab === 'accounts' ? (
            <div className="space-y-3">
              {/* 4시장 계좌 */}
              {MARKETS.map((market) => {
                const broker = market === 'CRYPTO_SPOT' ? 'upbit' : market === 'CRYPTO_FUTURES' ? 'bitget' : brokerDraft[market];
                const stockMarket = market === 'KR_STOCK' || market === 'US_STOCK';
                const draft = secrets[market] ?? emptyDraft(broker);
                const connection = connections[broker];
                const representative = marketSettings.representative[market];
                const message = marketMessages[market];
                const busy = busyMarket === market;
                return (
                  <section
                    key={market}
                    className="rounded-2xl border border-card-border bg-card p-3"
                    data-testid={`settings-market-${market}`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="flex items-center gap-2 text-sm font-black text-foreground">
                        <Wallet className="h-4 w-4" aria-hidden />
                        {MARKET_LABELS[market]}
                      </h3>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="rounded-full border border-card-border px-2 py-0.5 text-[10px] font-extrabold text-muted-foreground">
                          {connection?.configured ? '키 저장됨' : '키 없음'}
                        </span>
                        <span
                          className={`rounded-full border px-2 py-0.5 text-[10px] font-extrabold ${
                            representative
                              ? 'border-emerald-500/40 text-emerald-500'
                              : 'border-amber-500/40 text-amber-500'
                          }`}
                          data-testid={`settings-market-representative-${market}`}
                        >
                          {representative ? `대표 ${BROKER_LABELS[representative]}` : '대표계좌 없음 · 주문 차단'}
                        </span>
                      </div>
                    </div>

                    {stockMarket ? (
                      <div className="mt-2 flex gap-2" role="group" aria-label={`${MARKET_LABELS[market]} 증권사 선택`}>
                        {STOCK_BROKERS.map((candidate) => (
                          <button
                            key={candidate}
                            type="button"
                            onClick={() => changeBroker(market, candidate)}
                            aria-pressed={broker === candidate}
                            data-testid={`settings-market-broker-${market}-${candidate}`}
                            className={`min-h-9 flex-1 rounded-xl border px-2 text-xs font-extrabold ${
                              broker === candidate
                                ? 'border-primary bg-primary/10 text-foreground'
                                : 'border-card-border bg-background text-muted-foreground'
                            }`}
                          >
                            {BROKER_LABELS[candidate]}
                          </button>
                        ))}
                      </div>
                    ) : null}

                    <div className="mt-2 space-y-1.5">
                      {CRED_FIELDS[broker].map((field) => (
                        <label key={field.key} className="block">
                          <span className="text-[10px] font-bold text-muted-foreground">{field.label}</span>
                          <input
                            type="password"
                            autoComplete="off"
                            spellCheck={false}
                            value={draft[field.key] ?? ''}
                            placeholder={field.placeholder}
                            onChange={(event) => {
                              const value = event.currentTarget.value;
                              setSecrets((current) => ({
                                ...current,
                                [market]: { ...(current[market] ?? emptyDraft(broker)), [field.key]: value },
                              }));
                            }}
                            data-testid={`settings-market-input-${market}-${field.key}`}
                            className="mt-0.5 h-10 w-full rounded-xl border border-card-border bg-background px-3 text-sm outline-none focus:border-primary"
                          />
                        </label>
                      ))}
                    </div>

                    <div className="mt-2 grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                      <button
                        type="button"
                        disabled={!signedIn || busy}
                        onClick={() => void saveKeys(market)}
                        className="min-h-10 rounded-xl bg-primary text-xs font-extrabold text-primary-foreground disabled:opacity-40"
                        data-testid={`settings-market-save-${market}`}
                      >
                        {busy ? <Loader2 className="mx-auto h-4 w-4 animate-spin" aria-hidden /> : '저장'}
                      </button>
                      <button
                        type="button"
                        disabled={!signedIn || busy}
                        onClick={() => void verifyKeys(market)}
                        className="min-h-10 rounded-xl border border-card-border bg-secondary text-xs font-extrabold disabled:opacity-40"
                        data-testid={`settings-market-verify-${market}`}
                      >
                        조회
                      </button>
                      <button
                        type="button"
                        disabled={!signedIn || busy}
                        onClick={() => void deleteKeys(market)}
                        className="min-h-10 rounded-xl border border-card-border bg-card text-xs font-extrabold text-destructive disabled:opacity-40"
                        data-testid={`settings-market-delete-${market}`}
                      >
                        삭제
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          setSecrets((current) => ({ ...current, [market]: emptyDraft(broker) }));
                          setMarketMessages((current) => ({ ...current, [market]: undefined }));
                        }}
                        className="min-h-10 rounded-xl border border-card-border bg-card text-xs font-extrabold text-muted-foreground disabled:opacity-40"
                        data-testid={`settings-market-cancel-${market}`}
                      >
                        취소
                      </button>
                    </div>

                    <div className="mt-2 flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        disabled={!signedIn}
                        onClick={() => updateMarketSettings(designateRepresentative(marketSettings, market, broker))}
                        className="flex min-h-9 items-center gap-1 rounded-xl border border-card-border bg-background px-2.5 text-[11px] font-extrabold disabled:opacity-40"
                        data-testid={`settings-market-designate-${market}`}
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" aria-hidden />
                        {BROKER_LABELS[broker]} 대표계좌로 지정
                      </button>
                      <button
                        type="button"
                        disabled={!signedIn || !representative}
                        onClick={() => updateMarketSettings(clearRepresentative(marketSettings, market))}
                        className="min-h-9 rounded-xl border border-card-border px-2.5 text-[11px] font-extrabold text-muted-foreground disabled:opacity-40"
                        data-testid={`settings-market-clear-${market}`}
                      >
                        대표 해제
                      </button>
                    </div>

                    <p className="mt-1.5 text-[10px] leading-4 text-muted-foreground">
                      {connection?.lastVerifiedAt
                        ? `마지막 조회 ${connection.lastVerifiedAt.slice(0, 16).replace('T', ' ')}`
                        : '조회 기록 없음'}
                      {' · '}대표계좌로 지정된 계좌에만 주문이 나가고 나머지는 조회 전용입니다.
                    </p>

                    {message ? (
                      <p
                        className={`mt-1.5 rounded-xl p-2 text-[11px] font-bold ${
                          message.kind === 'ok' ? 'bg-emerald-500/10 text-emerald-500' : 'bg-destructive/10 text-destructive'
                        }`}
                        data-testid={`settings-market-message-${market}`}
                      >
                        {message.text}
                      </p>
                    ) : null}
                  </section>
                );
              })}

              {statusNote ? (
                <p className="rounded-xl bg-destructive/10 p-2 text-[11px] font-bold text-destructive">{statusNote}</p>
              ) : null}

              <p className="rounded-2xl border border-card-border bg-card p-3 text-[10px] leading-4 text-muted-foreground">
                키 저장만으로 실주문은 켜지지 않습니다. 서버 실거래 스위치가 꺼져 있으면 주문이 나가지 않습니다.
                대표계좌를 지정하지 않은 시장은 자동주문이 차단됩니다.
              </p>
            </div>
          ) : null}

          {modal.tab === 'auto-trading' ? (
            <div className="space-y-3">
              {/* 자동매매 입력값 — 4시장 각각. 시장 투입자본은 시장별 저장, 나머지는 전 시장 공통. */}
              <section className="rounded-2xl border border-card-border bg-card p-3" data-testid="settings-automation-limits">
                <div className="flex flex-col items-center gap-1.5 text-center">
                  <h3 className="flex items-center justify-center gap-2 text-center text-sm font-black text-foreground">
                    <AlertTriangle className="h-4 w-4" aria-hidden />
                    자동매매 입력값
                  </h3>
                  <span className="shrink-0 rounded-full border border-amber-500/40 px-2.5 py-1 text-center text-[10px] font-extrabold text-amber-500">
                    저장해도 실거래 스위치 안 켜짐
                  </span>
                </div>
                <p className="mt-1 text-center text-[11px] leading-4 text-muted-foreground">
                  총금액만 입력하면 4시장 투입자본과 한도가 추천값으로 자동 설정됩니다.
                  금액 · 위험 · 규모 값만 서버에 저장하며 자동매매 ON/OFF와 실거래 스위치는 이 팝업에서 바뀌지 않습니다.
                </p>

                {!signedIn ? (
                  <p className="mt-2 rounded-xl bg-secondary/50 p-2 text-center text-[11px] font-bold text-muted-foreground">
                    로그인하면 저장된 한도를 불러와 수정할 수 있습니다.
                  </p>
                ) : !limitDraft ? (
                  <p className="mt-2 rounded-xl bg-secondary/50 p-2 text-center text-[11px] font-bold text-muted-foreground">
                    확인 불가 — 한도를 불러오지 못했습니다. 0원으로 표시하지 않습니다.
                  </p>
                ) : (
                  <>
                    {/* 총금액 단일 입력 — 여기만 입력하면 4시장 투입자본·한도가 추천값으로 채워진다. */}
                    <div className="mt-3 rounded-2xl border border-primary/40 bg-secondary p-3" data-testid="settings-total-capital-card">
                      <label className="block">
                        <span className="block text-center text-[11px] font-extrabold text-foreground">총금액</span>
                        <span className="mt-1 flex items-center gap-1 rounded-xl border border-card-border bg-background px-2 focus-within:border-primary">
                          <input
                            type="text"
                            inputMode="decimal"
                            autoComplete="off"
                            spellCheck={false}
                            value={limitDraft.totalCapitalKrw}
                            placeholder="예: 1000000"
                            onChange={(event) => applyRecommendedFromTotal(event.currentTarget.value)}
                            data-testid="settings-total-capital-input"
                            className="h-11 min-w-0 flex-1 bg-transparent text-center text-base font-black tabular-nums outline-none placeholder:text-muted-foreground/50"
                          />
                          <span className="shrink-0 text-[11px] font-extrabold text-muted-foreground">원</span>
                        </span>
                      </label>
                      <div className="mt-2 grid grid-cols-2 gap-1.5">
                        {marketSwitches.map((market) => (
                          <div
                            key={market.id}
                            data-testid={`settings-recommended-market-${market.id}`}
                            className="rounded-xl border border-card-border bg-background px-2 py-1.5 text-center"
                          >
                            <p className="text-[10px] font-extrabold text-muted-foreground">{market.label} 투입자본</p>
                            <p className="text-[12px] font-black tabular-nums text-foreground">{wonPreview(marketCapitalDraft[market.id])}</p>
                          </div>
                        ))}
                      </div>
                      <p className="mt-2 text-center text-[10px] leading-4 text-muted-foreground">
                        추천값: 1회 주문한도 {wonPreview(limitDraft.maxOrderKrw)} · 일일 손실 {limitDraft.dailyLossLimitPercent || '—'}% ·
                        종목 최대비중 {limitDraft.maxAssetPercent || '—'}% · 동시 보유 {limitDraft.maxOpenPositions || '—'}종목 ·
                        연속 손실 {limitDraft.maxConsecutiveLosses || '—'}회 · 코인선물 {limitDraft.bitgetLeverage || '—'}배
                      </p>
                    </div>

                    {/* 시장별 세부 수정(선택) */}
                    {!autoMarketPicked ? (
                      <>
                        <p className="mt-3 text-center text-[10px] font-extrabold text-muted-foreground">세부 값 직접 고치기 (선택)</p>
                        <div className="mt-1 grid grid-cols-2 gap-2" role="group" aria-label="자동매매 시장 선택">
                          {marketSwitches.map((market) => (
                            <button
                              key={market.id}
                              type="button"
                              onClick={() => {
                                setAutoMarket(market.id);
                                setAutoMarketPicked(true);
                                setLimitMessage(null);
                              }}
                              data-testid={`settings-auto-market-${market.id}`}
                              className="flex min-h-[56px] flex-col items-center justify-center gap-0.5 rounded-2xl border border-card-border bg-secondary px-3 py-2 text-center transition-colors hover:border-primary"
                            >
                              <span className="text-[13px] font-black text-foreground">{market.label}</span>
                              <span className="text-[10px] font-bold text-muted-foreground">
                                투입자본 · 위험 · 규모{market.id === 'CRYPTO_FUTURES' ? ' · 레버리지' : ''}
                              </span>
                            </button>
                          ))}
                        </div>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => { setAutoMarketPicked(false); setLimitMessage(null); }}
                          data-testid="settings-auto-market-back"
                          className="mt-3 flex min-h-8 w-full items-center justify-center gap-1 rounded-full border border-card-border bg-secondary px-3 text-center text-[11px] font-extrabold text-muted-foreground"
                        >
                          ← 시장 다시 선택
                          <span className="ml-1 text-foreground">{autoMarketLabel}</span>
                        </button>
                        <p className="mt-2 text-center text-[10px] font-extrabold text-primary">
                          {autoMarketLabel} 전용 · 시장별로 따로 저장됩니다
                        </p>
                        <label className="mt-1 block" data-testid="settings-market-capital-row">
                          <span className="flex items-baseline justify-between gap-1">
                            <span className="text-[11px] font-bold text-foreground">{autoMarketLabel} 투입자본</span>
                            <span className="text-[9px] font-extrabold text-muted-foreground/70">금액 · 시장별</span>
                          </span>
                          <span className="mt-0.5 flex items-center gap-1 rounded-xl border border-card-border bg-background px-2 focus-within:border-primary">
                            <input
                              type="text"
                              inputMode="decimal"
                              autoComplete="off"
                              spellCheck={false}
                              value={marketCapitalDraft[autoMarket]}
                              placeholder="확인 불가"
                              onChange={(event) => {
                                const value = event.currentTarget.value;
                                setMarketCapitalDraft((current) => ({ ...current, [autoMarket]: value }));
                                setLimitMessage(null);
                              }}
                              data-testid="settings-market-capital-input"
                              className="h-9 min-w-0 flex-1 bg-transparent text-sm font-extrabold tabular-nums outline-none placeholder:text-muted-foreground/50"
                            />
                            <span className="shrink-0 text-[10px] font-extrabold text-muted-foreground">원</span>
                          </span>
                        </label>

                        <div className="mt-1 grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                          {SHARED_LIMIT_FIELDS.map((field) => (
                            <LimitFieldRow
                              key={field.key}
                              field={field}
                              value={limitDraft[field.key]}
                              onChange={(key, next) => {
                                setLimitDraft((current) => (current ? { ...current, [key]: next } : current));
                                setLimitMessage(null);
                              }}
                            />
                          ))}
                        </div>

                        {autoMarket === 'CRYPTO_FUTURES' ? (
                          <>
                            <p className="mt-3 text-center text-[10px] font-extrabold text-muted-foreground">코인 선물 전용</p>
                            <div className="mt-1 grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                              {FUTURES_LIMIT_FIELDS.map((field) => (
                                <LimitFieldRow
                                  key={field.key}
                                  field={field}
                                  value={limitDraft[field.key]}
                                  onChange={(key, next) => {
                                    setLimitDraft((current) => (current ? { ...current, [key]: next } : current));
                                    setLimitMessage(null);
                                  }}
                                />
                              ))}
                            </div>
                          </>
                        ) : null}
                      </>
                    )}

                    {limitMessage ? (
                      <p
                        className={`mt-2 rounded-xl p-2 text-center text-[11px] font-bold ${
                          limitMessage.kind === 'ok'
                            ? 'bg-emerald-500/10 text-emerald-500'
                            : 'bg-destructive/10 text-destructive'
                        }`}
                        data-testid="settings-limit-message"
                      >
                        {limitMessage.text}
                      </p>
                    ) : null}

                    <div className="mt-2 grid grid-cols-2 gap-1.5">
                      <button
                        type="button"
                        disabled={limitBusy}
                        onClick={() => void saveLimits()}
                        data-testid="settings-limit-save"
                        className="flex min-h-10 items-center justify-center rounded-xl bg-primary text-xs font-extrabold text-primary-foreground disabled:opacity-40"
                      >
                        {limitBusy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : '저장'}
                      </button>
                      <button
                        type="button"
                        disabled={limitBusy}
                        onClick={() => {
                          setLimitDraft(limitDraftFrom(automation?.policy));
                          setMarketCapitalDraft(marketCapitalDraftFrom(automation?.policy));
                          setLimitMessage(null);
                        }}
                        data-testid="settings-limit-cancel"
                        className="min-h-10 rounded-xl border border-card-border bg-secondary text-xs font-extrabold disabled:opacity-40"
                      >
                        취소
                      </button>
                    </div>

                    <p className="mt-2 text-center text-[10px] leading-4 text-muted-foreground">
                      허용 범위를 벗어난 값은 저장되지 않습니다. 손실한도 · 연속손실 차단은 안전장치라서 하한 아래로 내려가지 않고,
                      시장 투입자본도 현재 값보다 크게는 저장되지 않습니다. 저장 후 매매일지 칸의 [작동] 버튼만 누르면 됩니다.
                    </p>
                  </>
                )}
              </section>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export default SettingsModalHost;
