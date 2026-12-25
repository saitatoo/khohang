import JSZip from 'jszip';

function normalize(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
}

function decodeXml(value) {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, (_match, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([\da-f]+);/gi, (_match, code) => String.fromCodePoint(parseInt(code, 16)));
}

function attribute(tag, name) {
  const match = tag.match(new RegExp(`(?:^|\\s)${name}="([^"]*)"`));
  return match ? decodeXml(match[1]) : '';
}

function columnNumber(reference) {
  const letters = reference.match(/^[A-Z]+/i)?.[0]?.toUpperCase() || '';
  let result = 0;
  for (const letter of letters) result = result * 26 + letter.charCodeAt(0) - 64;
  return result;
}

function textRuns(xml) {
  return [...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)]
    .map(match => decodeXml(match[1]))
    .join('');
}

function parseSharedStrings(xml) {
  return [...xml.matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g)]
    .map(match => textRuns(match[1]));
}

function parseDateStyles(xml) {
  const customFormats = new Map();
  const numFmts = xml.match(/<numFmts\b[^>]*>([\s\S]*?)<\/numFmts>/)?.[1] || '';
  for (const match of numFmts.matchAll(/<numFmt\b[^>]*\bnumFmtId="(\d+)"[^>]*\bformatCode="([^"]*)"[^>]*\/?\s*>/g)) {
    customFormats.set(Number(match[1]), decodeXml(match[2]));
  }
  const xfs = xml.match(/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/)?.[1] || '';
  return [...xfs.matchAll(/<xf\b[^>]*>/g)].map(match => {
    const id = Number(attribute(match[0], 'numFmtId') || 0);
    return (id >= 14 && id <= 22) || (id >= 27 && id <= 36) || (id >= 45 && id <= 47) || (id >= 50 && id <= 58) || /[dmy]/i.test(customFormats.get(id) || '');
  });
}

function cellValue(tag, body, sharedStrings, dateStyles) {
  const type = attribute(tag, 't');
  const raw = body.match(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/)?.[1] ?? '';
  if (type === 's') return sharedStrings[Number(raw)] ?? '';
  if (type === 'inlineStr') return textRuns(body);
  if (!raw) return '';
  const decoded = decodeXml(raw);
  const styleIndex = Number(attribute(tag, 's') || 0);
  if (!type && dateStyles[styleIndex] && Number.isFinite(Number(decoded))) {
    const date = new Date(Date.UTC(1899, 11, 30) + Number(decoded) * 86400000);
    if (!Number.isNaN(date.getTime())) {
      return `${String(date.getUTCDate()).padStart(2, '0')}/${String(date.getUTCMonth() + 1).padStart(2, '0')}/${date.getUTCFullYear()}`;
    }
  }
  return decoded;
}

function parseRows(xml, sharedStrings, dateStyles) {
  const rows = new Map();
  for (const rowMatch of xml.matchAll(/<row\b([^>]*)>([\s\S]*?)<\/row>/g)) {
    const rowNumber = Number(attribute(rowMatch[1], 'r'));
    if (!rowNumber) continue;
    const values = new Map();
    for (const cellMatch of rowMatch[2].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const reference = attribute(cellMatch[1], 'r');
      const column = columnNumber(reference);
      if (column) values.set(column, cellValue(cellMatch[1], cellMatch[2] || '', sharedStrings, dateStyles));
    }
    rows.set(rowNumber, values);
  }
  return rows;
}

function headerIndex(values, names) {
  let exact = 0;
  let partial = 0;
  const matches = names.map(normalize);
  for (const [column, text] of values) {
    const value = normalize(text);
    if (!value) continue;
    if (matches.includes(value)) exact ||= column;
    else if (matches.some(match => value.includes(match))) partial ||= column;
  }
  return exact || partial;
}

function findHeader(rows) {
  for (let rowNumber = 1; rowNumber <= 40; rowNumber += 1) {
    const values = rows.get(rowNumber);
    if (!values) continue;
    const columns = {
      stt: normalize(values.get(2) || '') === 'stt' ? 2 : (headerIndex(values, ['stt']) || 2),
      customer: headerIndex(values, ['khachhang', '客户', 'customer']) || 3,
      orderNo: headerIndex(values, ['汇鑫指令号', 'sochilenh']),
      po: headerIndex(values, ['冠军po', 'po']),
      style: headerIndex(values, ['型体号', '型體號', 'hinh the', 'style']),
      itemCode: headerIndex(values, ['鞋底型号', 'sode']),
      quantity: headerIndex(values, ['订单数量双', 'sldonhang']),
      etd: headerIndex(values, ['交期etd', 'ngaygiao']),
      supplier: headerIndex(values, ['供应商', 'nhacungcap']),
      received: headerIndex(values, ['收货日期', 'ngaynhan']),
      receivedQty: headerIndex(values, ['入库数量双', 'soluongnhan']),
      shortage: headerIndex(values, ['欠数', 'sothieu']),
      materialIssuedDate: headerIndex(values, ['发料给成型部门日期', 'ngayphathoanchinh']),
      issuedQty: headerIndex(values, ['出库数量', 'slxuat']),
      stock: headerIndex(values, ['库存数量', 'tonkho']),
      note: headerIndex(values, ['备注', '笔记', 'ghichu']),
    };
    if (columns.po && columns.style) return { rowNumber, columns };
  }
  throw new Error('Không tìm thấy hàng tiêu đề PO và Hình thể trong sheet 汇鑫底总进度表.');
}

function worksheetPath(workbookXml, relsXml) {
  const sheet = [...workbookXml.matchAll(/<sheet\b[^>]*\/?\s*>/g)]
    .find(match => attribute(match[0], 'name') === '汇鑫底总进度表');
  if (!sheet) throw new Error('Không tìm thấy sheet 汇鑫底总进度表 trong file Excel.');
  const relationshipId = attribute(sheet[0], 'r:id');
  const relationship = [...relsXml.matchAll(/<Relationship\b[^>]*\/?\s*>/g)]
    .find(match => attribute(match[0], 'Id') === relationshipId);
  const target = relationship && attribute(relationship[0], 'Target');
  if (!target) throw new Error('Không đọc được liên kết tới sheet dữ liệu đơn hàng.');
  return target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`;
}

export async function parseOrderWorkbook(file) {
  let zip;
  try {
    zip = await JSZip.loadAsync(await file.arrayBuffer(), { checkCRC32: false });
  } catch {
    throw new Error('File Excel không đọc được hoặc đã bị hỏng.');
  }
  const readText = async path => {
    const entry = zip.file(path);
    if (!entry) throw new Error(`File Excel thiếu thành phần ${path}.`);
    return entry.async('string');
  };
  const [workbookXml, relsXml, sharedXml, stylesXml] = await Promise.all([
    readText('xl/workbook.xml'),
    readText('xl/_rels/workbook.xml.rels'),
    readText('xl/sharedStrings.xml'),
    readText('xl/styles.xml'),
  ]);
  const sheetXml = await readText(worksheetPath(workbookXml, relsXml));
  const rows = parseRows(sheetXml, parseSharedStrings(sharedXml), parseDateStyles(stylesXml));
  const { rowNumber: headerRowNumber, columns } = findHeader(rows);
  const orders = [];
  for (const [rowNumber, values] of rows) {
    if (rowNumber <= headerRowNumber) continue;
    const value = column => values.get(column) || '';
    const order = {
      rowNumber,
      stt: value(columns.stt),
      customer: value(columns.customer),
      orderNo: value(columns.orderNo),
      po: value(columns.po),
      style: value(columns.style),
      itemCode: value(columns.itemCode),
      quantity: value(columns.quantity),
      etd: value(columns.etd),
      supplier: value(columns.supplier),
      received: value(columns.received),
      receivedQty: value(columns.receivedQty),
      shortage: value(columns.shortage),
      materialIssuedDate: value(columns.materialIssuedDate),
      issuedQty: value(columns.issuedQty),
      stock: value(columns.stock),
      note: value(columns.note),
    };
    if (!order.po && !order.style && !order.orderNo) continue;
    order.normalizedPo = normalize(order.po);
    order.normalizedStyle = normalize(order.style);
    orders.push(order);
  }
  if (!orders.length) throw new Error('File Excel không có dòng đơn hàng.');
  return orders;
}
