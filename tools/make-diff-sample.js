'use strict';

/**
 * 生成一份「修改稿」示例 docx，用于验证双栏对比：
 *   node tools/make-diff-sample.js
 * 输出：data/samples/diff/样章-都市甜宠-修改稿.docx
 */

const fs = require('fs');
const path = require('path');
const { buildDocx } = require('./make-samples');

const LINES = [
  '【场景一 内景 咖啡厅 日】',
  '苏晚抱着一摞文件冲进咖啡厅，撞上迎面走来的男人。',
  '苏晚：抱歉抱歉，我赶时间……',
  '男人低头，看清她脸的一瞬间，瞳孔骤缩。',
  '顾言琛（画外音）：五年了，她终于回来了。',
  '苏晚（旁白）：她没想到，会在这里遇见他。',
  '',
  '【场景二 内景 顾氏集团 日】',
  '助理：顾总，这位是今天来面试的编剧。',
  '苏晚（愣住）：……顾总？',
  '顾言琛：好久不见，苏晚。',
  '苏晚（心声道）：这个男人，怎么一点都没变。',
];

const outDir = path.join(__dirname, '..', 'data', 'samples', 'diff');
fs.mkdirSync(outDir, { recursive: true });
const file = path.join(outDir, '样章-都市甜宠-修改稿.docx');
const buf = buildDocx('第一集 天降萌宝（修改稿）', LINES);
fs.writeFileSync(file, buf);
console.log('生成', path.basename(file), buf.length, 'bytes');
