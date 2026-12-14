#!/usr/bin/env node
/** smoke-share.mjs — 主动分享时间闸（电价谷段 + 工作日避开 9-12/14-18） */
import assert from 'node:assert/strict';
import { allowedByTimePolicy } from '../dshqqbot/.qqbot-extensions/hooks/proactive-share.mjs';

const cfg = {
  timePolicy: {
    enabled: true,
    onlyValley: true,
    valley: [{ start: 0, end: 8 }, { start: 12, end: 14 }, { start: 22, end: 24 }],
    avoidWeekday: [{ start: 9, end: 12 }, { start: 14, end: 18 }],
  },
};
// 2026-12-14 is Monday
const at = (h, m = 0) => new Date(2026, 11, 14, h, m, 0).getTime();
const cases = [
  [7, 0, true], [8, 0, false], [10, 0, false], [13, 0, true],
  [15, 0, false], [22, 30, true], [23, 30, true],
];
for (const [h, m, want] of cases) assert.equal(allowedByTimePolicy(at(h, m), cfg), want, `${h}:${m}`);
// Saturday 10:00 is not in a valley window
assert.equal(allowedByTimePolicy(new Date(2026, 11, 19, 10, 0, 0).getTime(), cfg), false);
console.log('通过 8 项');
