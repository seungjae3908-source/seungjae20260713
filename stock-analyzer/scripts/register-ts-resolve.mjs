// `node --import ./scripts/register-ts-resolve.mjs --test ...` 로 사용.
// 확장자 생략 상대경로/@ 별칭을 해석하는 훅을 등록한다.
import { register } from 'node:module';

register('./ts-resolve-hooks.mjs', import.meta.url);
