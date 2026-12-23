#!/usr/bin/env python3
"""정본 .env 의 값을 저장소 쪽 .env 에 같은 키에 한해 복사한다.

여러 .env 가 서로 다른 키를 들고 있으면, 배포/테스트가 옛 키를 쓰는 사고가 반복된다.
(실제 사고: 만료된 Gemini 키가 실행 프로세스에 남아 /api/ai/chat 502)
"""
import sys

canon_path, repo_path = sys.argv[1], sys.argv[2]

canon = {}
for line in open(canon_path, encoding='utf-8', errors='replace'):
    if '=' in line and not line.strip().startswith('#'):
        key, value = line.rstrip('\n').split('=', 1)
        canon[key.strip()] = value.strip().strip('"').strip("'")

lines = open(repo_path, encoding='utf-8', errors='replace').read().splitlines()
changed = 0
out = []
for line in lines:
    if '=' in line and not line.strip().startswith('#'):
        key = line.split('=', 1)[0].strip()
        if key in canon and canon[key]:
            replacement = f'{key}={canon[key]}'
            if replacement != line:
                changed += 1
            out.append(replacement)
            continue
    out.append(line)

if changed:
    open(repo_path, 'w', encoding='utf-8').write('\n'.join(out) + '\n')
print(changed)
