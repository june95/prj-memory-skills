// 이 모듈을 불러온 프로세스가 mkdtempSync로 만드는 임시 폴더를 만드는 즉시 목록에 적는다.
// 제품 스크립트가 스스로 만드는 폴더도 다 채우기 전에 강제 종료되면 다음 실행이 치운다. 자식 프로세스에는 --import로 넘긴다.
import fs from 'node:fs';
import { recordTemp } from './owned-temp.mjs';

const make = fs.mkdtempSync;
fs.mkdtempSync = (...args) => recordTemp(make(...args));
