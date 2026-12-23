/*
 * Baut das Paket fuer AMO und den Chrome Web Store:  node tools/pack.mjs [ziel.zip]
 *
 * Nur ausdruecklich genannte Dateien kommen hinein, manifest.json liegt in der
 * Wurzel und alle Pfade tragen Schraegstriche - sonst lehnt AMO das Paket ab.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONTENT = ['manifest.json', 'background.js', 'content.js', 'reader.js', 'reader.css',
  'options.html', 'options.css', 'options.js', 'pdf-viewer.html', 'pdf-viewer.css', 'pdf-viewer.js',
  'icons', 'lib', 'README.md', 'CHANGELOG.md'];

const files = CONTENT.flatMap((name) => {
  const full = path.join(root, name);
  if (!fs.statSync(full).isDirectory()) return [name];
  return fs.readdirSync(full, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
    .map((e) => path.relative(root, path.join(e.parentPath, e.name)).split(path.sep).join('/'));
}).sort();

const { version } = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const target = path.resolve(process.argv[2] || path.join(root, '..', `flashread-${version}.zip`));

const parts = [];
const central = [];
let offset = 0;
for (const name of files) {
  const raw = fs.readFileSync(path.join(root, name));
  const data = zlib.deflateRawSync(raw, { level: 9 });
  const label = Buffer.from(name);
  // Felder, die lokaler Kopf und Inhaltsverzeichnis gemeinsam haben; festes
  // Datum (1.1.1980), damit gleicher Inhalt dasselbe Paket ergibt
  const common = Buffer.alloc(26);
  [20, 0x0800, 8, 0, 0x21].forEach((v, i) => common.writeUInt16LE(v, i * 2));
  common.writeUInt32LE(zlib.crc32(raw), 10);
  common.writeUInt32LE(data.length, 14);
  common.writeUInt32LE(raw.length, 18);
  common.writeUInt16LE(label.length, 22);
  parts.push(Buffer.from('PK\x03\x04', 'latin1'), common, label, data);

  const tail = Buffer.alloc(14);
  tail.writeUInt32LE(offset, 10);
  central.push(Buffer.from('PK\x01\x02\x14\x00', 'latin1'), common, tail, label);
  offset += 30 + label.length + data.length;
}
const directory = Buffer.concat(central);
const end = Buffer.alloc(22);
end.write('PK\x05\x06', 'latin1');
end.writeUInt16LE(files.length, 8);
end.writeUInt16LE(files.length, 10);
end.writeUInt32LE(directory.length, 12);
end.writeUInt32LE(offset, 16);

fs.writeFileSync(target, Buffer.concat([...parts, directory, end]));
console.log(`${target}\n${files.length} Dateien, ${(fs.statSync(target).size / 1024).toFixed(0)} KB`);
