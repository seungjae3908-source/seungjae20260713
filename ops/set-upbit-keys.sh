#!/bin/bash
# 업비트 읽기전용 키 등록 (본인이 직접 입력)
#
# 하는 일:
#   1) 아이디/비밀번호로 로그인 (사이트와 같은 방식)
#   2) 업비트 Access/Secret 키를 입력받아(화면에 안 보임) 서버 vault 에 암호화 저장
#   3) 즉시 읽기전용 조회로 연결 확인
#
# 키는 파일로 저장하지 않는다. 주문/출금 권한은 쓰지 않으며 조회만 한다.
# 사용: bash /root/seungjae20260713/ops/set-upbit-keys.sh
set -uo pipefail

LOGIN="${LOGIN:-}"
PASSWORD="${PASSWORD:-}"
UPBIT_ACCESS_KEY="${UPBIT_ACCESS_KEY:-}"
UPBIT_SECRET_KEY="${UPBIT_SECRET_KEY:-}"

if [ -z "$LOGIN" ]; then read -rp "아이디 (기본 test): " LOGIN; fi
LOGIN="${LOGIN:-test}"
if [ -z "$PASSWORD" ]; then read -rsp "비밀번호: " PASSWORD; echo; fi
if [ -z "$UPBIT_ACCESS_KEY" ]; then read -rsp "Upbit Access Key: " UPBIT_ACCESS_KEY; echo; fi
if [ -z "$UPBIT_SECRET_KEY" ]; then read -rsp "Upbit Secret Key: " UPBIT_SECRET_KEY; echo; fi

LOGIN="$LOGIN" PASSWORD="$PASSWORD" \
UPBIT_ACCESS_KEY="$UPBIT_ACCESS_KEY" UPBIT_SECRET_KEY="$UPBIT_SECRET_KEY" \
python3 - <<'PY'
import hashlib, json, os, sys, unicodedata, urllib.request, urllib.error

ENV_PATH = '/opt/stock-app/api-server/.env'
# 사이트(https://lsj119.com)는 Cloudflare 봇 차단(1010)이 걸려 스크립트 요청이 막힌다.
# 이 스크립트는 서버 안에서 실행하므로 내부 주소를 기본으로 쓴다.
SITE = os.environ.get('SITE', 'http://127.0.0.1:8080')


def load_env(path):
    env = {}
    for line in open(path, encoding='utf-8', errors='replace'):
        line = line.strip()
        if not line or line.startswith('#') or '=' not in line:
            continue
        key, value = line.split('=', 1)
        env[key.strip()] = value.strip().strip('"').strip("'")
    return env


def send(req, timeout):
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            raw = res.read().decode('utf-8', 'replace')
            status = res.status
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode('utf-8', 'replace')
        status = exc.code
    except Exception as exc:  # network 오류
        return 0, {'raw': f'{type(exc).__name__}: {exc}'}
    try:
        return status, json.loads(raw or '{}')
    except json.JSONDecodeError:
        return status, {'raw': raw[:300]}


def post(url, payload, headers):
    req = urllib.request.Request(
        url, data=json.dumps(payload).encode(), method='POST',
        headers={'content-type': 'application/json', **headers})
    return send(req, 60)


def call(method, path, token, payload=None):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(
        SITE + path, data=data, method=method,
        headers={'authorization': 'Bearer ' + token, 'content-type': 'application/json'})
    return send(req, 90)


def reason(body):
    for key in ('error_description', 'msg', 'message', 'error', 'raw'):
        value = body.get(key)
        if value:
            return str(value)[:160]
    return ''


env = load_env(ENV_PATH)
supabase_url = env.get('SUPABASE_URL', '').rstrip('/')
anon_key = env.get('SUPABASE_ANON_KEY', '')
if not supabase_url or not anon_key:
    print('FAIL: SUPABASE_URL / SUPABASE_ANON_KEY 가 .env 에 없습니다.')
    sys.exit(1)

login_name = unicodedata.normalize('NFKC', os.environ['LOGIN'].strip()).lower()
email_local = hashlib.sha256(f'seungjae-stock-account:{login_name}'.encode()).hexdigest()[:40]
email = f'{email_local}@accounts.seungjae-stock.com'

status, body = post(f'{supabase_url}/auth/v1/token?grant_type=password',
                    {'email': email, 'password': os.environ['PASSWORD']},
                    {'apikey': anon_key})
token = body.get('access_token')
if status != 200 or not token:
    print(f'FAIL: 로그인 실패 (status={status}) {reason(body)}')
    sys.exit(1)

access = os.environ['UPBIT_ACCESS_KEY'].strip()
secret = os.environ['UPBIT_SECRET_KEY'].strip()
if len(access) < 20 or len(secret) < 20:
    print('FAIL: 키 길이가 너무 짧습니다. 업비트에서 발급한 Access/Secret 키를 다시 확인해 주세요.')
    sys.exit(1)

status, body = call('PUT', '/api/accounts/read-only/credentials/upbit', token, {
    'purpose': 'read_only',
    'permissions': ['read'],
    'credentials': {'accessKey': access, 'secretKey': secret},
})
if status != 200 or not body.get('ok'):
    print(f'FAIL: 저장 실패 (status={status}) {reason(body)}')
    sys.exit(1)
print(f'저장 완료: configured={body.get("configured")}')

status, body = call('GET', '/api/accounts/read-only/upbit', token)
state = body.get('status')
connected = body.get('connected')
error = body.get('errorCode') or body.get('error')
balances = body.get('balances') if isinstance(body.get('balances'), list) else []
print(f'조회 확인: status={state} connected={connected} balances={len(balances)} error={error}')
if not connected:
    print('→ 키는 저장됐지만 조회가 실패했습니다. 업비트 키의 IP 제한/조회 권한 설정을 확인해 주세요.')
    sys.exit(2)
print('OK: 업비트 읽기전용 조회가 연결되었습니다.')
PY
