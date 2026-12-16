const TEXT_LIMIT = 120_000;
const ZIP_ENTRY_LIMIT = 2_000;
const ZIP_ENTRY_OUTPUT_LIMIT = 4_000_000;
const ZIP_TOTAL_OUTPUT_LIMIT = 16_000_000;
const PDF_STREAM_OUTPUT_LIMIT = 4_000_000;
const PDF_DOCUMENT_OUTPUT_LIMIT = 16_000_000;
const PDF_CMAP_LIMIT = 20_000;
const PDF_TOKEN_LIMIT = 250_000;

function trimText(value) {
  return String(value || '')
    .replace(/\u0000/g, '')
    .replace(/[\u0001-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, TEXT_LIMIT);
}

function decodeBytes(bytes) {
  if (!bytes?.length) return '';
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return new TextDecoder('utf-8').decode(bytes.subarray(3));
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return decodeUtf16Be(bytes.subarray(2));
  return new TextDecoder('utf-8').decode(bytes);
}

function decodeUtf16Be(bytes) {
  const evenLength = bytes.length - (bytes.length % 2);
  const swapped = new Uint8Array(evenLength);
  for (let index = 0; index < evenLength; index += 2) {
    swapped[index] = bytes[index + 1];
    swapped[index + 1] = bytes[index];
  }
  return new TextDecoder('utf-16le').decode(swapped);
}

function decodeXmlEntities(value) {
  return String(value || '').replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (entity, token) => {
    const lower = token.toLowerCase();
    if (lower === 'amp') return '&';
    if (lower === 'lt') return '<';
    if (lower === 'gt') return '>';
    if (lower === 'quot') return '"';
    if (lower === 'apos') return "'";
    const number = lower.startsWith('#x') ? Number.parseInt(lower.slice(2), 16) : Number.parseInt(lower.slice(1), 10);
    try { return Number.isFinite(number) && number > 0 && number <= 0x10ffff ? String.fromCodePoint(number) : ' '; }
    catch { return ' '; }
  });
}

function xmlText(xml) {
  return trimText(decodeXmlEntities(String(xml || '')
    .replace(/<\/(?:w:p|a:p|text:p|table:table-row|row|tr)\s*>/gi, '\n')
    .replace(/<(?:w:tab|a:br|w:br|text:line-break)\b[^>]*\/?\s*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')));
}

async function inflate(bytes, format, limit) {
  if (typeof DecompressionStream !== 'function') throw new Error('Document decompression is unavailable.');
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(format));
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw new Error('Document text expansion exceeds its extraction limit.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function findZipDirectory(bytes) {
  const minimum = Math.max(0, bytes.length - 65_557);
  for (let offset = bytes.length - 22; offset >= minimum; offset--) {
    if (bytes[offset] === 0x50 && bytes[offset + 1] === 0x4b && bytes[offset + 2] === 0x05 && bytes[offset + 3] === 0x06) return offset;
  }
  return -1;
}

function zipEntries(bytes) {
  const end = findZipDirectory(bytes);
  if (end < 0 || end + 22 > bytes.length) return [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = Math.min(view.getUint16(end + 10, true), ZIP_ENTRY_LIMIT);
  const directoryOffset = view.getUint32(end + 16, true);
  if (directoryOffset >= bytes.length) return [];
  const entries = [];
  let offset = directoryOffset;
  for (let index = 0; index < count && offset + 46 <= bytes.length; index++) {
    if (view.getUint32(offset, true) !== 0x02014b50) break;
    const flags = view.getUint16(offset + 8, true);
    const method = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const uncompressedSize = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const nameStart = offset + 46;
    const next = nameStart + nameLength + extraLength + commentLength;
    if (next > bytes.length) break;
    const name = new TextDecoder('utf-8').decode(bytes.subarray(nameStart, nameStart + nameLength));
    offset = next;
    if (!name || name.endsWith('/') || flags & 1 || uncompressedSize > ZIP_ENTRY_OUTPUT_LIMIT) continue;
    if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== 0x04034b50) continue;
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    if (dataStart < 0 || dataEnd > bytes.length) continue;
    entries.push({ name, method, compressedSize, uncompressedSize, dataStart, dataEnd });
  }
  return entries;
}

async function readZipEntry(bytes, entry, remainingBudget) {
  if (!entry || entry.uncompressedSize > Math.min(ZIP_ENTRY_OUTPUT_LIMIT, remainingBudget)) return null;
  const compressed = bytes.subarray(entry.dataStart, entry.dataEnd);
  if (entry.method === 0) return compressed.slice();
  if (entry.method !== 8) return null;
  try { return await inflate(compressed, 'deflate-raw', Math.min(ZIP_ENTRY_OUTPUT_LIMIT, remainingBudget)); }
  catch { return null; }
}

function attributes(value) {
  return Object.fromEntries([...String(value || '').matchAll(/([\w:-]+)\s*=\s*(["'])(.*?)\2/g)].map(match => [match[1].toLowerCase(), match[3]]));
}

async function extractZipText(bytes, extension) {
  const entries = zipEntries(bytes);
  if (!entries.length) return '';
  const byName = new Map(entries.map(entry => [entry.name, entry]));
  let budget = ZIP_TOTAL_OUTPUT_LIMIT;
  const read = async name => {
    const entry = byName.get(name);
    if (!entry || budget <= 0) return '';
    const data = await readZipEntry(bytes, entry, budget);
    if (!data) return '';
    budget -= data.byteLength;
    return decodeBytes(data);
  };

  if (extension === 'docx') {
    const names = entries.map(entry => entry.name).filter(name => name === 'word/document.xml' || /^word\/(?:header|footer|footnotes|endnotes)\d*\.xml$/i.test(name)).sort();
    const parts = [];
    for (const name of names) parts.push(xmlText(await read(name)));
    return trimText(parts.join('\n'));
  }
  if (extension === 'pptx') {
    const names = entries.map(entry => entry.name).filter(name => /^ppt\/slides\/slide\d+\.xml$/i.test(name)).sort((a, b) => Number(a.match(/slide(\d+)/i)?.[1]) - Number(b.match(/slide(\d+)/i)?.[1]));
    const parts = [];
    for (const name of names) parts.push(xmlText(await read(name)));
    return trimText(parts.join('\n'));
  }
  if (extension === 'xlsx') {
    const sharedXml = await read('xl/sharedStrings.xml');
    const shared = [...sharedXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/gi)].map(match => xmlText(match[1]));
    const sheets = entries.map(entry => entry.name).filter(name => /^xl\/worksheets\/sheet\d+\.xml$/i.test(name)).sort((a, b) => Number(a.match(/sheet(\d+)/i)?.[1]) - Number(b.match(/sheet(\d+)/i)?.[1]));
    const parts = [];
    for (const name of sheets) {
      const xml = await read(name);
      const rows = [];
      for (const row of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/gi)) {
        const cells = [];
        for (const cell of row[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/gi)) {
          const type = attributes(cell[1]).t || '';
          const value = cell[2].match(/<v\b[^>]*>([\s\S]*?)<\/v>/i)?.[1];
          if (type === 's' && value !== undefined) cells.push(shared[Number(value)] || '');
          else if (type === 'inlineStr') cells.push(xmlText(cell[2]));
          else if (value !== undefined) cells.push(xmlText(value));
        }
        if (cells.length) rows.push(cells.join(' | '));
      }
      parts.push(rows.join('\n'));
    }
    return trimText(parts.join('\n'));
  }
  if (extension === 'odt' || extension === 'ods') return xmlText(await read('content.xml'));
  if (extension === 'epub') {
    const names = entries.map(entry => entry.name).filter(name => /\.(?:xhtml|html?)$/i.test(name)).sort();
    const parts = [];
    for (const name of names) parts.push(xmlText(await read(name)));
    return trimText(parts.join('\n'));
  }
  return '';
}

function rtfText(bytes) {
  const source = new TextDecoder('windows-1252').decode(bytes);
  let output = '';
  const skipStack = [];
  let skipDestination = false;
  let unicodeFallback = 1;
  let fallbackToSkip = 0;
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (char === '{') {
      skipStack.push(skipDestination);
      continue;
    }
    if (char === '}') {
      skipDestination = skipStack.pop() || false;
      continue;
    }
    if (char !== '\\') {
      if (!skipDestination && fallbackToSkip > 0) fallbackToSkip--;
      else if (!skipDestination) output += char;
      continue;
    }
    const next = source[index + 1];
    if (!next) break;
    if (next === "'" && /^[0-9a-f]{2}$/i.test(source.slice(index + 2, index + 4))) {
      if (!skipDestination && fallbackToSkip === 0) output += new TextDecoder('windows-1252').decode(Uint8Array.of(Number.parseInt(source.slice(index + 2, index + 4), 16)));
      else if (!skipDestination && fallbackToSkip > 0) fallbackToSkip--;
      index += 3;
      continue;
    }
    if (/[\\{}]/.test(next)) {
      if (!skipDestination && fallbackToSkip === 0) output += next;
      else if (!skipDestination && fallbackToSkip > 0) fallbackToSkip--;
      index++;
      continue;
    }
    if (next === '*') { skipDestination = true; index++; continue; }
    if (next === '~') { if (!skipDestination) output += ' '; index++; continue; }
    if (next === '_') { if (!skipDestination) output += '-'; index++; continue; }
    if (next === '\n' || next === '\r') { index++; continue; }
    const control = source.slice(index + 1).match(/^([a-z]+)(-?\d+)? ?/i);
    if (!control) { index++; continue; }
    index += control[0].length;
    const word = control[1].toLowerCase();
    const number = control[2] ? Number(control[2]) : null;
    if (['fonttbl','colortbl','stylesheet','info','pict','object','header','footer','filetbl','listtable','listoverridetable','generator'].includes(word)) skipDestination = true;
    else if (word === 'uc' && Number.isInteger(number)) unicodeFallback = Math.max(0, Math.min(8, number));
    else if (!skipDestination && word === 'u' && Number.isInteger(number)) {
      output += String.fromCharCode(number < 0 ? number + 65_536 : number);
      fallbackToSkip = unicodeFallback;
    } else if (!skipDestination && ['par','line'].includes(word)) output += '\n';
    else if (!skipDestination && word === 'tab') output += '\t';
    else if (word === 'bin' && Number.isInteger(number) && number > 0) index += number;
  }
  return trimText(output);
}

function ascii85Decode(bytes) {
  const source = new TextDecoder('latin1').decode(bytes).replace(/^<~/, '').replace(/~>\s*$/, '').replace(/\s+/g, '');
  const output = [];
  let group = [];
  for (const char of source) {
    if (char === 'z' && group.length === 0) { output.push(0, 0, 0, 0); continue; }
    const value = char.charCodeAt(0) - 33;
    if (value < 0 || value > 84) continue;
    group.push(value);
    if (group.length === 5) {
      let number = 0;
      for (const digit of group) number = number * 85 + digit;
      output.push((number >>> 24) & 255, (number >>> 16) & 255, (number >>> 8) & 255, number & 255);
      group = [];
    }
  }
  if (group.length > 1) {
    const originalLength = group.length;
    while (group.length < 5) group.push(84);
    let number = 0;
    for (const digit of group) number = number * 85 + digit;
    const tail = [(number >>> 24) & 255, (number >>> 16) & 255, (number >>> 8) & 255, number & 255];
    output.push(...tail.slice(0, originalLength - 1));
  }
  return Uint8Array.from(output);
}

async function decodePdfStream(bytes, filters, outputLimit=PDF_STREAM_OUTPUT_LIMIT) {
  let current = bytes;
  for (const filter of filters) {
    if (/^(?:ASCII85Decode|A85)$/i.test(filter)) current = ascii85Decode(current);
    else if (/^(?:FlateDecode|Fl)$/i.test(filter)) current = await inflate(current, 'deflate', outputLimit);
    else return null;
    if (current.byteLength > outputLimit) return null;
  }
  return current;
}

function pdfStreams(bytes) {
  const source = new TextDecoder('latin1').decode(bytes);
  const streams = [];
  const pattern = /<<[\s\S]{0,8000}?>>\s*stream(?:\r\n|\n|\r)/g;
  let match;
  let total = 0;
  while ((match = pattern.exec(source)) && streams.length < 300) {
    const dataStart = pattern.lastIndex;
    const dataEndMarker = source.indexOf('endstream', dataStart);
    if (dataEndMarker < 0) break;
    let dataEnd = dataEndMarker;
    if (source[dataEnd - 1] === '\n') dataEnd--;
    if (source[dataEnd - 1] === '\r') dataEnd--;
    const dictionary = match[0];
    const filterList = dictionary.match(/\/Filter\s*\[([^\]]+)\]/i)?.[1];
    const singleFilter = dictionary.match(/\/Filter\s*\/([A-Za-z0-9]+)/i)?.[1];
    const filters = filterList ? [...filterList.matchAll(/\/([A-Za-z0-9]+)/g)].map(entry => entry[1]) : singleFilter ? [singleFilter] : [];
    if (dataEnd >= dataStart && dataEnd - dataStart <= PDF_STREAM_OUTPUT_LIMIT) {
      const raw = bytes.subarray(dataStart, dataEnd);
      streams.push({ raw, filters });
      total += raw.byteLength;
      if (total > ZIP_TOTAL_OUTPUT_LIMIT) break;
    }
    pattern.lastIndex = dataEndMarker + 'endstream'.length;
  }
  return streams;
}

function pdfHexBytes(hex) {
  let value = String(hex || '').replace(/\s+/g, '');
  if (value.length % 2) value += '0';
  const bytes = new Uint8Array(value.length / 2);
  for (let index = 0; index < bytes.length; index++) bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16) || 0;
  return bytes;
}

function cmapString(hex) {
  const bytes = pdfHexBytes(hex);
  return bytes.length % 2 === 0 ? decodeUtf16Be(bytes) : new TextDecoder('windows-1252').decode(bytes);
}

function pdfCMap(streams) {
  const map = new Map();
  const addRange = (startHex, endHex, destinationHex) => {
    const start = Number.parseInt(startHex, 16), end = Number.parseInt(endHex, 16);
    const destination = Number.parseInt(destinationHex, 16);
    if (map.size>=PDF_CMAP_LIMIT||!Number.isFinite(start)||!Number.isFinite(end)||!Number.isFinite(destination)||end<start||end-start>4096)return;
    const width = startHex.length;
    const destWidth = destinationHex.length;
    for (let code = start; code <= end&&map.size<PDF_CMAP_LIMIT; code++) {
      const dest = (destination + code - start).toString(16).padStart(destWidth, '0');
      map.set(code.toString(16).padStart(width, '0').toUpperCase(), cmapString(dest));
    }
  };
  for (const stream of streams) {
    if(map.size>=PDF_CMAP_LIMIT)break;
    const text = new TextDecoder('latin1').decode(stream);
    for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/gi)) {
      for (const pair of block[1].matchAll(/<([0-9a-f]+)>\s*<([0-9a-f]+)>/gi)) {if(map.size>=PDF_CMAP_LIMIT)break;map.set(pair[1].toUpperCase(),cmapString(pair[2]));}
      if(map.size>=PDF_CMAP_LIMIT)break;
    }
    for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/gi)) {
      if(map.size>=PDF_CMAP_LIMIT)break;
      for (const range of block[1].matchAll(/<([0-9a-f]+)>\s*<([0-9a-f]+)>\s*(<([0-9a-f]+)>|\[([\s\S]*?)\])/gi)) {
        const [, start, end, , destination, list] = range;
        if (destination) addRange(start, end, destination);
        else if (list) {
          const items = [...list.matchAll(/<([0-9a-f]+)>/gi)];
          const startNumber = Number.parseInt(start, 16);
          for(let index=0;index<items.length&&index<=4096&&map.size<PDF_CMAP_LIMIT;index++)map.set((startNumber+index).toString(16).padStart(start.length,'0').toUpperCase(),cmapString(items[index][1]));
        }
      }
    }
  }
  return map;
}

function pdfString(bytes, cmap) {
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return decodeUtf16Be(bytes.subarray(2));
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (cmap.size) {
    const widths = [...new Set([...cmap.keys()].map(key => key.length / 2))].sort((a, b) => b - a);
    let decoded = '';
    let mapped = false;
    for (let offset = 0; offset < bytes.length;) {
      let found = false;
      for (const width of widths) {
        if (offset + width > bytes.length) continue;
        const key = [...bytes.subarray(offset, offset + width)].map(value => value.toString(16).padStart(2, '0')).join('').toUpperCase();
        if (!cmap.has(key)) continue;
        decoded += cmap.get(key);
        offset += width;
        found = true;
        mapped = true;
        break;
      }
      if (!found) { decoded += new TextDecoder('windows-1252').decode(bytes.subarray(offset, offset + 1)); offset++; }
    }
    if (mapped) return decoded;
  }
  if (bytes.length >= 4) {
    const oddZeroes = bytes.filter((value, index) => index % 2 === 1 && value === 0).length;
    const evenZeroes = bytes.filter((value, index) => index % 2 === 0 && value === 0).length;
    if (evenZeroes > bytes.length / 5 && oddZeroes < evenZeroes / 4) return decodeUtf16Be(bytes);
    if (oddZeroes > bytes.length / 5 && evenZeroes < oddZeroes / 4) return new TextDecoder('utf-16le').decode(bytes);
  }
  return new TextDecoder('windows-1252').decode(bytes);
}

function pdfTokens(bytes,cmap,tokenLimit=PDF_TOKEN_LIMIT){
  const source=new TextDecoder('latin1').decode(bytes),tokens=[],arrays=[];
  let index=0,count=0,overflowDepth=0;
  const push=token=>{if(count>=tokenLimit)return;count++;if(arrays.length)arrays[arrays.length-1].items.push(token);else tokens.push(token);};
  while(index<source.length&&count<tokenLimit){
    if(overflowDepth){if(source[index]==='[')overflowDepth++;else if(source[index]===']')overflowDepth--;index++;continue;}
    const char = source[index];
    if (/\s/.test(char)) { index++; continue; }
    if (char === '%') { while (index < source.length && !/[\r\n]/.test(source[index])) index++; continue; }
    if(char==='['){if(arrays.length>=64)overflowDepth=1;else arrays.push({type:'array',items:[]});index++;continue;}
    if(char===']'){const array=arrays.pop();if(array)push(array);index++;continue;}
    if (char === '(') {
      index++;
      let depth = 1;
      const output = [];
      while (index < source.length && depth > 0) {
        let value = source.charCodeAt(index++);
        if (value === 0x5c) {
          if (index >= source.length) break;
          const escaped = source[index++];
          if (/[0-7]/.test(escaped)) {
            let octal = escaped;
            for (let count = 0; count < 2 && /[0-7]/.test(source[index] || ''); count++) octal += source[index++];
            output.push(Number.parseInt(octal, 8) & 255);
          } else if (escaped === 'n') output.push(10);
          else if (escaped === 'r') output.push(13);
          else if (escaped === 't') output.push(9);
          else if (escaped === 'b') output.push(8);
          else if (escaped === 'f') output.push(12);
          else if (escaped === '\r' || escaped === '\n') { if (escaped === '\r' && source[index] === '\n') index++; }
          else output.push(escaped.charCodeAt(0) & 255);
        } else if (value === 0x28) { depth++; output.push(value); }
        else if (value === 0x29) { depth--; if (depth > 0) output.push(value); }
        else output.push(value & 255);
      }
      push({ type: 'string', value: pdfString(Uint8Array.from(output), cmap) });
      continue;
    }
    if (char === '<' && source[index + 1] !== '<') {
      const end = source.indexOf('>', index + 1);
      if (end < 0) break;
      push({ type: 'string', value: pdfString(pdfHexBytes(source.slice(index + 1, end)), cmap) });
      index = end + 1;
      continue;
    }
    if (char === '<' && source[index + 1] === '<') { push({ type: 'delimiter', value: '<<' }); index += 2; continue; }
    if (char === '>' && source[index + 1] === '>') { push({ type: 'delimiter', value: '>>' }); index += 2; continue; }
    if (char === '/') {
      index++;
      const start = index;
      while (index < source.length && !/[\s()[\]<>/%]/.test(source[index])) index++;
      push({ type: 'name', value: source.slice(start, index) });
      continue;
    }
    const start = index;
    while (index < source.length && !/[\s()[\]<>/%]/.test(source[index])) index++;
    if (index === start) { index++; continue; }
    push({ type: 'word', value: source.slice(start, index) });
  }
  return {tokens,count};
}

function extractPdfText(streams,cmap){
  const parts=[];
  let tokenBudget=PDF_TOKEN_LIMIT;
  for(const stream of streams){
    if(tokenBudget<=0)break;
    if(!/\b(?:Tj|TJ)\b/.test(new TextDecoder('latin1').decode(stream)))continue;
    const parsed=pdfTokens(stream,cmap,tokenBudget),tokens=parsed.tokens;
    tokenBudget-=parsed.count;
    const operands=[];
    for (const token of tokens) {
      if (token.type !== 'word') { operands.push(token); continue; }
      const operator = token.value;
      if (operator === 'Tj' || operator === "'" || operator === '"') {
        const text = [...operands].reverse().find(value => value.type === 'string');
        if (text) parts.push(text.value, ' ');
        operands.length = 0;
      } else if (operator === 'TJ') {
        const array = [...operands].reverse().find(value => value.type === 'array');
        if (array) for (const value of array.items) if (value.type === 'string') parts.push(value.value, ' ');
        operands.length = 0;
      } else if (operator === 'BT' || operator === 'ET' || operator === 'T*') {
        if (operator !== 'BT') parts.push('\n');
        operands.length = 0;
      } else if (['Tf','Td','TD','Tm','Tc','Tw','Tz','TL','Tr','Ts','cm','q','Q'].includes(operator)) {
        operands.length = 0;
      } else {
        operands.push(token);
        if (operands.length > 100) operands.splice(0, operands.length - 40);
      }
    }
  }
  return trimText(parts.join(''));
}

async function extractPdf(bytes){
  const rawStreams=pdfStreams(bytes),decodedStreams=[];
  let decodedBytes=0;
  for(const stream of rawStreams){
    const remaining=PDF_DOCUMENT_OUTPUT_LIMIT-decodedBytes;
    if(remaining<=0)break;
    try{
      const decoded=stream.filters.length?await decodePdfStream(stream.raw,stream.filters,Math.min(PDF_STREAM_OUTPUT_LIMIT,remaining)):stream.raw;
      if(decoded?.byteLength){decodedStreams.push(decoded);decodedBytes+=decoded.byteLength;}
    }catch{ /* A damaged or unsupported stream must not prevent the file itself from being archived. */ }
  }
  const cmap=pdfCMap(decodedStreams);
  return extractPdfText(decodedStreams,cmap);
}

function isIdentifiableStudentResults(value) {
  const text = String(value || '');
  if (text.length < 80) return false;
  const identifier = /\b(?:matric(?:ulation)?(?:\s*(?:no\.?|number|id))?|registration(?:\s*(?:no\.?|number|id))?|student\s*(?:name|id|number))\b/i.test(text);
  const resultField = /\b(?:result|grade|marks?|score|cgpa|gpa|course)\b/i.test(text);
  if (!identifier || !resultField) return false;
  const studentId = /\b(?:NOU|[A-Z]{2,8})[-/ ]?\d{6,12}\b|\b\d{8,12}\b/i.test(text);
  const studentNameField = /\bstudent\s+name\b/i.test(text);
  return studentId || (studentNameField && /\b(?:A|B|C|D|F|pass|fail)\b/i.test(text));
}

export function containsIdentifiableStudentResults(text) {
  return isIdentifiableStudentResults(text);
}

export async function extractDocumentText(bytes, extension) {
  if (!(bytes instanceof Uint8Array) || !bytes.byteLength) return '';
  try {
    const ext = String(extension || '').toLowerCase().replace(/^\./, '');
    if (ext === 'pdf') return await extractPdf(bytes);
    if (['docx','pptx','xlsx','odt','ods','epub'].includes(ext)) return await extractZipText(bytes, ext);
    if (ext === 'rtf') return rtfText(bytes);
    if (['txt','csv'].includes(ext)) return trimText(decodeBytes(bytes));
    return '';
  } catch {
    return '';
  }
}
