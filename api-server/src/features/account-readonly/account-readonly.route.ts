import { Router, type IRouter, type NextFunction, type Response } from 'express';
import { requireCapability, type AuthenticatedRequest } from '../../middleware/auth';
import {
  credentialConfigurationStatus,
  encryptTradingCredentials,
} from '../../services/trade-credential-vault.service';
import type { AccountProvider } from './account-readonly.contract';
import {
  createAccountReadonlyCredentialRepository,
  type AccountReadonlyCredentialRepository,
  type ReadonlyCredentialProvider,
} from './account-readonly.repository';
import { serializeBitgetReadonlyDiagnostic } from './account-readonly.errors';
import { AccountReadonlyService } from './account-readonly.service';

const PROVIDERS = new Set<AccountProvider>(['toss', 'kiwoom', 'upbit', 'bitget']);
const CREDENTIAL_PROVIDERS = new Set<ReadonlyCredentialProvider>(['toss', 'kiwoom', 'upbit', 'bitget']);
const CREDENTIAL_FIELDS: Record<ReadonlyCredentialProvider, { required: readonly string[]; optional: readonly string[] }> = {
  toss: { required: ['clientId', 'clientSecret'], optional: ['accountSeq'] },
  kiwoom: { required: ['appKey', 'appSecret'], optional: [] },
  upbit: { required: ['accessKey', 'secretKey'], optional: [] },
  bitget: { required: ['apiKey', 'secretKey', 'passphrase'], optional: [] },
};
const FORBIDDEN_PERMISSION_PATTERN = /(trade|order|write|withdraw|transfer|매매|주문|출금|이체)/i;

type CredentialRepositoryFactory = (userId: string) => AccountReadonlyCredentialRepository;
let credentialRepositoryFactoryForTests: CredentialRepositoryFactory | null = null;

type DisconnectEventSource = {
  once(event: string, listener: () => void): unknown;
  removeListener(event: string, listener: () => void): unknown;
};

type DisconnectResponse = DisconnectEventSource & {
  writableEnded: boolean;
};

export function setAccountReadonlyCredentialRepositoryFactoryForTests(factory: CredentialRepositoryFactory | null) {
  credentialRepositoryFactoryForTests = factory;
}

export function accountReadFlags(environment: NodeJS.ProcessEnv = process.env) {
  return {
    toss: environment.TOSS_ACCOUNT_READ_ENABLED === 'true',
    kiwoom: environment.KIWOOM_ACCOUNT_READ_ENABLED === 'true',
    upbit: environment.UPBIT_ACCOUNT_READ_ENABLED === 'true',
    bitget: environment.BITGET_ACCOUNT_READ_ENABLED === 'true',
  } as const;
}

function safetyCounters() {
  return {
    credentialsReturned: false,
    privateProviderRequests: 0,
    orderRequests: 0,
    cancelRequests: 0,
    amendRequests: 0,
    transferRequests: 0,
    withdrawalRequests: 0,
    liveTradingEnabled: false,
    autoTradingEnabled: false,
  } as const;
}

function deniedResponse(errorCode: string) {
  return { ok: false, errorCode, ...safetyCounters() } as const;
}

function authScope(req: AuthenticatedRequest) {
  return { userId: req.member?.id ?? '', accessToken: req.accessToken ?? '' };
}

function credentialRepository(userId: string): AccountReadonlyCredentialRepository {
  return credentialRepositoryFactoryForTests?.(userId)
    ?? createAccountReadonlyCredentialRepository(userId);
}

export function readonlyProviderCapability(provider: unknown) {
  const normalized = String(provider ?? '').trim().toLowerCase();
  if (normalized === 'bitget') return 'canAccessFutures' as const;
  if (normalized === 'upbit') return 'canAccessSpot' as const;
  if (normalized === 'toss' || normalized === 'kiwoom') return 'canAccessBasicInfo' as const;
  return null;
}

function requireReadonlyProviderCapability(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
) {
  const capability = readonlyProviderCapability(req.params.provider);
  if (!capability) return next();
  return requireCapability(capability)(req, res, next);
}

export function parseReadonlyCredentialRequest(
  provider: ReadonlyCredentialProvider,
  body: unknown,
): Record<string, string> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('READONLY_CREDENTIAL_BODY_REQUIRED');
  const input = body as Record<string, unknown>;
  if (input.purpose !== 'read_only') throw new Error('READONLY_PURPOSE_CONFIRMATION_REQUIRED');

  const permissions = Array.isArray(input.permissions) ? input.permissions.map(String) : [];
  if (permissions.some((permission) => FORBIDDEN_PERMISSION_PATTERN.test(permission))) {
    throw new Error('MUTATION_PERMISSION_NOT_ALLOWED');
  }

  const rawCredentials = input.credentials;
  if (!rawCredentials || typeof rawCredentials !== 'object' || Array.isArray(rawCredentials)) {
    throw new Error('CREDENTIALS_REQUIRED');
  }
  const credentials = rawCredentials as Record<string, unknown>;
  const schema = CREDENTIAL_FIELDS[provider];
  const allowedKeys = [...schema.required, ...schema.optional];
  if (Object.keys(credentials).some((key) => !allowedKeys.includes(key))) {
    throw new Error('UNEXPECTED_CREDENTIAL_FIELD');
  }

  const normalized = Object.fromEntries(
    allowedKeys.map((key) => [key, String(credentials[key] ?? '').trim()]),
  );
  if (schema.required.some((key) => !normalized[key])) throw new Error('CREDENTIALS_INCOMPLETE');
  return Object.fromEntries(Object.entries(normalized).filter(([, value]) => value !== ''));
}

export async function saveReadonlyCredentialConfiguration(
  repository: AccountReadonlyCredentialRepository,
  userId: string,
  provider: ReadonlyCredentialProvider,
  credentials: Record<string, string>,
) {
  await repository.save({
    userId,
    provider,
    configured: true,
    encryptedCredentials: encryptTradingCredentials(credentials),
    lastVerifiedAt: null,
    lastErrorCode: null,
    updatedAt: new Date().toISOString(),
  });
  return { provider, configured: true } as const;
}

function credentialErrorStatus(errorCode: string) {
  if (errorCode === 'LOGIN_REQUIRED') return 401;
  if (errorCode.includes('MASTER_KEY') || errorCode.includes('STORAGE_UNAVAILABLE')) return 503;
  if (errorCode === 'ACCOUNT_READONLY_USER_SCOPE_MISMATCH') return 403;
  return 400;
}

export function bindAccountReadonlyDisconnectAbort(
  request: DisconnectEventSource,
  response: DisconnectResponse,
  controller: AbortController,
) {
  const abortIfUnfinished = () => {
    if (!response.writableEnded) controller.abort();
  };
  request.once('aborted', abortIfUnfinished);
  response.once('close', abortIfUnfinished);
  return () => {
    request.removeListener('aborted', abortIfUnfinished);
    response.removeListener('close', abortIfUnfinished);
  };
}

export function createAccountReadonlyRouter(service: AccountReadonlyService): IRouter {
  const router: IRouter = Router();

  router.get('/credentials/status', (req: AuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    const { userId, accessToken } = authScope(req);
    if (!userId || !accessToken) return res.status(401).json(deniedResponse('LOGIN_REQUIRED'));
    const vault = credentialConfigurationStatus();
    const flags = accountReadFlags();
    return res.json({
      ok: true,
      encryptionConfigured: vault.encryptionConfigured,
      supportedProviders: ['toss', ...(flags.kiwoom ? ['kiwoom'] : []), 'upbit', 'bitget'],
      hiddenProviders: flags.kiwoom ? [] : ['kiwoom'],
      storage: 'user_scoped_account_readonly_encrypted_vault',
      ...safetyCounters(),
    });
  });

  router.put('/credentials/:provider', requireReadonlyProviderCapability, async (req: AuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    const { userId, accessToken } = authScope(req);
    if (!userId || !accessToken) return res.status(401).json(deniedResponse('LOGIN_REQUIRED'));

    const provider = String(req.params.provider ?? '').toLowerCase() as ReadonlyCredentialProvider;
    if (!CREDENTIAL_PROVIDERS.has(provider)) {
      return res.status(404).json(deniedResponse('READONLY_CREDENTIAL_PROVIDER_NOT_SUPPORTED'));
    }

    try {
      if (!credentialConfigurationStatus().encryptionConfigured) {
        throw new Error('TRADING_CREDENTIAL_MASTER_KEY_INVALID');
      }
      const credentials = parseReadonlyCredentialRequest(provider, req.body);
      const saved = await saveReadonlyCredentialConfiguration(
        credentialRepository(userId),
        userId,
        provider,
        credentials,
      );
      service.invalidate(userId, provider);
      return res.json({
        ok: true,
        provider,
        configured: saved.configured,
        purpose: 'read_only',
        ...safetyCounters(),
      });
    } catch (error) {
      const errorCode = error instanceof Error ? error.message.split(':')[0] : 'READONLY_CREDENTIAL_SAVE_FAILED';
      return res.status(credentialErrorStatus(errorCode)).json(deniedResponse(errorCode));
    }
  });

  // 저장된 키의 '존재 여부'만 알려준다(원문·일부문자 노출 없음). 화면은 이 값으로 마스킹 표시를 한다.
  router.get('/credentials/:provider', requireReadonlyProviderCapability, async (req: AuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    const { userId, accessToken } = authScope(req);
    if (!userId || !accessToken) return res.status(401).json(deniedResponse('LOGIN_REQUIRED'));
    const provider = String(req.params.provider ?? '').toLowerCase() as ReadonlyCredentialProvider;
    if (!CREDENTIAL_PROVIDERS.has(provider)) {
      return res.status(404).json(deniedResponse('READONLY_CREDENTIAL_PROVIDER_NOT_SUPPORTED'));
    }
    try {
      const record = await credentialRepository(userId).get(userId, provider);
      let stored: Record<string, unknown> = {};
      if (record?.encryptedCredentials) {
        try {
          stored = decryptTradingCredentials(record.encryptedCredentials) as Record<string, unknown>;
        } catch {
          stored = {};
        }
      }
      const fields: Record<string, string> = {};
      for (const key of CREDENTIAL_FIELDS[provider].required) {
        const value = String(stored[key] ?? '').trim();
        if (value) fields[key] = '•'.repeat(10);
      }
      return res.json({
        ok: true,
        provider,
        configured: Boolean(record?.configured),
        purpose: 'read_only',
        fields,
      });
    } catch {
      return res.status(503).json(deniedResponse('ACCOUNT_READONLY_CREDENTIAL_STORAGE_UNAVAILABLE'));
    }
  });

  router.delete('/credentials/:provider', requireReadonlyProviderCapability, async (req: AuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    const { userId, accessToken } = authScope(req);
    if (!userId || !accessToken) return res.status(401).json(deniedResponse('LOGIN_REQUIRED'));

    const provider = String(req.params.provider ?? '').toLowerCase() as ReadonlyCredentialProvider;
    if (!CREDENTIAL_PROVIDERS.has(provider)) {
      return res.status(404).json(deniedResponse('READONLY_CREDENTIAL_PROVIDER_NOT_SUPPORTED'));
    }

    try {
      await credentialRepository(userId).remove(userId, provider);
      service.invalidate(userId, provider);
      return res.json({
        ok: true,
        provider,
        configured: false,
        purpose: 'read_only',
        ...safetyCounters(),
      });
    } catch (error) {
      const errorCode = error instanceof Error ? error.message.split(':')[0] : 'READONLY_CREDENTIAL_DELETE_FAILED';
      return res.status(credentialErrorStatus(errorCode)).json(deniedResponse(errorCode));
    }
  });

  router.get('/:provider', requireReadonlyProviderCapability, async (req: AuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    const provider = String(req.params.provider ?? '').toLowerCase() as AccountProvider;
    if (!PROVIDERS.has(provider)) {
      return res.status(404).json(deniedResponse('ACCOUNT_PROVIDER_NOT_SUPPORTED'));
    }

    const { userId, accessToken } = authScope(req);
    if (!userId || !accessToken) return res.status(401).json(deniedResponse('LOGIN_REQUIRED'));

    const controller = new AbortController();
    const cleanupDisconnectAbort = bindAccountReadonlyDisconnectAbort(req, res, controller);
    // 공급자 한 곳(예: 비트겟)이 응답을 붙잡으면 요청이 39초까지 매달려 게이트웨이가 502로 끊었다.
    // 계좌 읽기는 최신성만큼 지연에 민감하므로 짧은 상한을 둔다. 상한을 넘기면 빈 잔고를
    // 지어내지 않고 '확인 불가(타임아웃)'로 정직하게 응답한다.
    const timeoutMs = Math.max(500, Number(process.env.ACCOUNT_READONLY_TIMEOUT_MS ?? 5000) || 5000);
    let timeoutHandle: NodeJS.Timeout | null = null;
    const timedOut = new Promise<null>((resolve) => {
      timeoutHandle = setTimeout(() => {
        controller.abort(new Error('ACCOUNT_READONLY_TIMEOUT'));
        resolve(null);
      }, timeoutMs);
    });
    try {
      const snapshot = await Promise.race([
        service.read({ userId, accessToken }, provider, controller.signal),
        timedOut,
      ]);
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (snapshot === null) {
        if (!res.writableEnded) {
          return res.status(504).json({
            ok: false,
            provider,
            errorCode: 'ACCOUNT_READONLY_TIMEOUT',
            message: '계좌 응답이 지연되어 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.',
            ...safetyCounters(),
          });
        }
        return;
      }
      const bitgetDiagnostic = service.bitgetDiagnosticFor(snapshot);
      if (bitgetDiagnostic) {
        res.setHeader('X-Account-Readonly-Bitget-Diagnostic', serializeBitgetReadonlyDiagnostic(bitgetDiagnostic));
      }
      if (!res.writableEnded) return res.json(snapshot);
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      cleanupDisconnectAbort();
    }
  });
  return router;
}import { decryptTradingCredentials } from '../../services/trade-credential-vault.service';

