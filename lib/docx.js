'use strict';

/** docx 正文抽取：把 word/document.xml 转成按段落切分的纯文本数组 */

const { openZip } = require('./zip');

function decodeEntities(text) {
  return text.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (match, entity) => {
    switch (entity) {
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'amp':
        return '&';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default:
        try {
          return entity[1] === 'x' || entity[1] === 'X'
            ? String.fromCodePoint(parseInt(entity.slice(2), 16))
            : String.fromCodePoint(parseInt(entity.slice(1), 10));
        } catch {
          return match;
        }
    }
  });
}

/**
 * @param {Buffer} buffer docx 文件内容
 * @returns {{ paragraphs: string[], meta: { title?: string } }}
 */
function extractParagraphs(buffer) {
  const zip = openZip(buffer);
  const xmlBuf = zip.read('word/document.xml');
  if (!xmlBuf) throw new Error('docx 中缺少正文（word/document.xml）');

  let xml = xmlBuf.toString('utf8');

  // 制表符 / 换行 / 段落边界先转成占位符，再统一去标签
  xml = xml.replace(/<w:tab\b[^>]*\/?>/g, '\t');
  xml = xml.replace(/<w:br\b[^>]*\/?>/g, '\n');
  xml = xml.replace(/<w:cr\b[^>]*\/?>/g, '\n');
  xml = xml.replace(/<\/w:p>/g, '\n');
  xml = xml.replace(/<w:p\b[^>]*>/g, '');
  // 表格单元格之间补一个空格，避免文字粘连
  xml = xml.replace(/<\/w:tc>/g, ' ');

  let text = xml.replace(/<[^>]*>/g, '');
  text = decodeEntities(text);
  text = text.replace(/\u00a0/g, ' ').replace(/\r/g, '\n');

  const paragraphs = text
    .split('\n')
    .map((line) => line.replace(/[\t ]+$/g, '').replace(/^[\t ]+/g, '').trim())
    .filter((line) => line.length > 0);

  return { paragraphs };
}

module.exports = { extractParagraphs };
