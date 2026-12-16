import {test} from 'node:test';
import assert from 'node:assert/strict';
import {deflateRawSync,deflateSync} from 'node:zlib';
import {containsIdentifiableStudentResults,extractDocumentText} from '../document-text.js';

function makeZip(entries){
 const encoder=new TextEncoder(),local=[],central=[];let offset=0;
 for(const [name,value,method=0] of entries){
  const nameBytes=encoder.encode(name),data=encoder.encode(value),compressed=method===8?deflateRawSync(data):data;
  const localHeader=new Uint8Array(30+nameBytes.length+compressed.length),localView=new DataView(localHeader.buffer);
  localView.setUint32(0,0x04034b50,true);localView.setUint16(4,20,true);localView.setUint16(6,0,true);localView.setUint16(8,method,true);localView.setUint32(18,compressed.length,true);localView.setUint32(22,data.length,true);localView.setUint16(26,nameBytes.length,true);localHeader.set(nameBytes,30);localHeader.set(compressed,30+nameBytes.length);local.push(localHeader);
  const centralHeader=new Uint8Array(46+nameBytes.length),centralView=new DataView(centralHeader.buffer);
  centralView.setUint32(0,0x02014b50,true);centralView.setUint16(4,20,true);centralView.setUint16(6,20,true);centralView.setUint16(8,0,true);centralView.setUint16(10,method,true);centralView.setUint32(20,compressed.length,true);centralView.setUint32(24,data.length,true);centralView.setUint16(28,nameBytes.length,true);centralView.setUint32(42,offset,true);centralHeader.set(nameBytes,46);central.push(centralHeader);offset+=localHeader.length;
 }
 const centralSize=central.reduce((sum,value)=>sum+value.length,0),end=new Uint8Array(22),endView=new DataView(end.buffer);
 endView.setUint32(0,0x06054b50,true);endView.setUint16(8,entries.length,true);endView.setUint16(10,entries.length,true);endView.setUint32(12,centralSize,true);endView.setUint32(16,offset,true);
 return Buffer.concat([...local,...central,end]);
}

function makePdf(streams){
 const objects=streams.map((value,index)=>{
  const payload=Buffer.isBuffer(value)?value:Buffer.from(value,'latin1');
  const compressed=deflateSync(payload);
  return Buffer.concat([Buffer.from(`${index+1} 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`,'latin1'),compressed,Buffer.from('\nendstream\nendobj\n','latin1')]);
 });
 return Buffer.concat([Buffer.from('%PDF-1.7\n','latin1'),...objects,Buffer.from('%%EOF','latin1')]);
}

test('plain text, CSV, and RTF documents yield readable searchable text',async()=>{
 const txt=await extractDocumentText(new TextEncoder().encode('  First topic\n\nSecond topic about COS101.  '),'txt');
 assert.match(txt,/First topic/);assert.match(txt,/COS101/);
 const csv=await extractDocumentText(new TextEncoder().encode('Course,Title\nCOS101,Introduction to Computing'),'csv');
 assert.match(csv,/Introduction to Computing/);
 const rtf=await extractDocumentText(new TextEncoder().encode(String.raw`{\rtf1\ansi Public \b study \b0 notes\par COS101 course guide.}`),'rtf');
 assert.match(rtf,/Public study notes/);assert.match(rtf,/COS101/);
});

test('DOCX and XLSX ZIP documents expose readable paragraph and cell text',async()=>{
 const docx=makeZip([['word/document.xml','<w:document><w:body><w:p><w:r><w:t>Course outcomes and revision plan</w:t></w:r></w:p></w:body></w:document>',8]]);
 const documentText=await extractDocumentText(new Uint8Array(docx),'docx');assert.match(documentText,/Course outcomes and revision plan/);
 const xlsx=makeZip([
  ['xl/sharedStrings.xml','<sst><si><t>Course code</t></si><si><t>Introduction to Computing</t></si></sst>',8],
  ['xl/worksheets/sheet1.xml','<worksheet><sheetData><row><c t="s"><v>0</v></c><c t="s"><v>1</v></c></row></sheetData></worksheet>',8]
 ]);
 const sheetText=await extractDocumentText(new Uint8Array(xlsx),'xlsx');assert.match(sheetText,/Course code/);assert.match(sheetText,/Introduction to Computing/);
});

test('PDF extraction handles compressed text streams and ToUnicode font maps',async()=>{
 const textPdf=makePdf(['BT /F1 12 Tf 72 720 Td (Public COS101 course guide) Tj ET']);
 const extracted=await extractDocumentText(new Uint8Array(textPdf),'pdf');assert.match(extracted,/Public COS101 course guide/);
 const cmap='begincmap\n1 beginbfchar\n<0001> <0043>\n<0002> <004f>\n<0003> <0053>\nendbfchar\nendcmap';
 const unicodePdf=makePdf([cmap,'BT /F1 12 Tf <000100020003> Tj ET']);
 const unicodeText=await extractDocumentText(new Uint8Array(unicodePdf),'pdf');assert.match(unicodeText,/COS/);
});

test('identifiable student result rows are detected while ordinary course notes remain indexable',()=>{
 const privateRows='Student Name | Matriculation Number | Course | Grade | Alice Example | NOU12345678 | COS101 | A';
 assert.equal(containsIdentifiableStudentResults(privateRows),true);
 assert.equal(containsIdentifiableStudentResults('This study guide explains matriculation and course grading policy for COS101.'),false);
});
