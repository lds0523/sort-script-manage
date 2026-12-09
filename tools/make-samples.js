'use strict';

/** 生成演示用的 .docx 文件（最小合法 OOXML 包，手工构造 ZIP，无第三方依赖） */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0 ^ -1;
  for (let i = 0; i < buf.length; i++) c = (c >>> 8) ^ CRC_TABLE[(c ^ buf[i]) & 0xff];
  return (c ^ -1) >>> 0;
}

function zip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  entries.forEach((entry) => {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.from(entry.data, 'utf8');
    const compressed = zlib.deflateRawSync(raw, { level: 9 });
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 flag
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12); // 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + compressed.length;
  });

  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, centralBuf, eocd]);
}

const esc = (s) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`;

const RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`;

const SAMPLES = [
  {
    file: '样章-都市甜宠.docx',
    title: '第一集 天降萌宝',
    lines: [
      '【场景一 内景 咖啡厅 日】',
      '苏晚抱着一摞文件冲进咖啡厅，撞上迎面走来的男人。',
      '苏晚：对不起对不起……',
      '男人低头，看清她脸的一瞬间，瞳孔骤缩。',
      '顾言琛（画外音）：五年了，她终于回来了。',
      '',
      '【场景二 内景 顾氏集团 日】',
      '助理：顾总，这位是今天来面试的编剧。',
      '苏晚（愣住）：……顾总？',
      '顾言琛：好久不见。',
    ],
  },
  {
    file: '样章-古装复仇.docx',
    title: '第一集 重生归来',
    lines: [
      '【场景一 外景 侯府庭院 夜】',
      '大雨。沈知意跪在泥地里，抬头看向廊下的男人。',
      '沈知意：我沈家满门，究竟哪里对不起你？',
      '男人举杯，笑得温柔：你没错，错在你知道得太多。',
      '刀光落下。',
      '',
      '【场景二 内景 沈府闺房 日】',
      '沈知意猛地睁眼，铜镜里是十五岁的自己。',
      '沈知意（低声）：这一世，换我来算计你们。',
    ],
  },
  {
    file: '样章-悬疑脑洞.docx',
    title: '第一集 循环第七天',
    lines: [
      '【场景一 内景 老式居民楼 夜】',
      '林昭第七次在同一分钟醒来，墙上的挂钟停在 03:17。',
      '手机屏幕亮起：别开门。',
      '门外，传来三下敲门声。',
      '',
      '【场景二 内景 走廊 夜】',
      '猫眼里，站着一个和自己一模一样的人。',
      '门外人：我知道你在看。',
    ],
  },
];

function buildDocx(title, lines) {
  const paras = [
    `<w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="36"/></w:rPr><w:t>${esc(title)}</w:t></w:r></w:p>`,
    `<w:p><w:r><w:rPr><w:sz w:val="22"/><w:color w:val="888888"/></w:rPr><w:t>题材：都市 / 甜宠　｜　集数：80　｜　每集时长：90 秒</w:t></w:r></w:p>`,
    ...lines.map(
      (line) =>
        `<w:p><w:r><w:rPr><w:sz w:val="24"/></w:rPr><w:t xml:space="preserve">${esc(line)}</w:t></w:r></w:p>`,
    ),
  ].join('');

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paras}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>`;

  return zip([
    { name: '[Content_Types].xml', data: CONTENT_TYPES },
    { name: '_rels/.rels', data: RELS },
    { name: 'word/document.xml', data: documentXml },
  ]);
}

module.exports = { buildDocx, zip, SAMPLES };

if (require.main === module) {
  const outDir = path.join(__dirname, '..', 'data', 'samples');
  fs.mkdirSync(outDir, { recursive: true });
  SAMPLES.forEach((s) => {
    const buf = buildDocx(s.title, s.lines);
    fs.writeFileSync(path.join(outDir, s.file), buf);
    console.log('生成', s.file, buf.length, 'bytes');
  });
}
