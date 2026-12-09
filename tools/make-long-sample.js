'use strict';

/**
 * 生成一对「长篇原稿 / 修改稿」，用于验证双栏同步滚动、段落对齐与高亮：
 *   node tools/make-long-sample.js
 * 输出：
 *   data/samples/diff/长篇-原稿.docx
 *   data/samples/diff/长篇-修改稿.docx
 */

const fs = require('fs');
const path = require('path');
const { buildDocx } = require('./make-samples');

// 原稿：8 场 × 5 段 = 40 段，足够撑出滚动条
const SCENES = 8;
const ORIGINAL = [];
for (let n = 1; n <= SCENES; n += 1) {
  ORIGINAL.push(`【场景${n} 内景 沈府花厅 日】`);
  ORIGINAL.push(`第${n}场：沈知意扶着廊柱站定，雨丝斜斜地打在她的袖口，洇出一片深色。`);
  ORIGINAL.push(`沈知意：${n === 1 ? '我沈家满门，究竟哪里对不起你？' : '这笔账，我记着。'}`);
  ORIGINAL.push('谢珩：你没错，错在你知道得太多。');
  ORIGINAL.push('（镜头推近，烛火被穿堂风压低，两人的影子在墙上交叠又分开。）');
}

// 逐段改写：改写、删除、插入混合，模拟真实改稿
const PATCH = {
  // 场景一：结尾镜头改写
  4: { replace: '（镜头缓缓推近，烛火被穿堂风压得一低，两个人的影子在墙上交叠，又慢慢分开。）' },
  // 场景二：台词加长
  7: { replace: '沈知意（低声）：这笔账我记着，一笔都不会忘。' },
  // 场景三：谢珩台词加长
  13: { replace: '谢珩：你没错。错在你知道得太多，也错在……我舍不得。' },
  // 场景四：动作重写
  16: { replace: '第4场：沈知意没扶廊柱，任由雨顺着发梢滴进领口，眼神一点点冷下去。' },
  // 场景五：整段删除
  22: { del: true },
  // 场景六：谢珩台词后插入两段
  28: {
    after: [
      '（雨声忽然大了，盖住了她后面的话。）',
      '沈知意（喃喃）：原来从第一天起，你就没打算让我活着走出去。',
    ],
  },
  // 场景七：动作段删除
  31: { del: true },
  // 场景八：谢珩台词改写
  38: { replace: '谢珩（避开她的目光）：账，你记不住的。' },
};

const SUBMITTED = [];
ORIGINAL.forEach((line, i) => {
  const patch = PATCH[i];
  if (patch) {
    if (patch.del) return;
    if (patch.replace) SUBMITTED.push(patch.replace);
    else SUBMITTED.push(line);
    if (patch.after) SUBMITTED.push(...patch.after);
    return;
  }
  SUBMITTED.push(line);
});

// 结尾新增一整场
SUBMITTED.push('【场景9 外景 城门口 夜】');
SUBMITTED.push('沈知意翻身上马，回头看了一眼那座烧起来的宅子，没有说话。');
SUBMITTED.push('（字幕：三年后。）');

const outDir = path.join(__dirname, '..', 'data', 'samples', 'diff');
fs.mkdirSync(outDir, { recursive: true });

const a = buildDocx('长篇测试稿 · 原稿', ORIGINAL);
fs.writeFileSync(path.join(outDir, '长篇-原稿.docx'), a);
const b = buildDocx('长篇测试稿 · 修改稿', SUBMITTED);
fs.writeFileSync(path.join(outDir, '长篇-修改稿.docx'), b);

console.log('原稿段落', ORIGINAL.length, '→', a.length, 'bytes');
console.log('修改稿段落', SUBMITTED.length, '→', b.length, 'bytes');
