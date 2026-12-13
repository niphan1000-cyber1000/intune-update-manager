import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

export const DR_MAGIC = Buffer.from('IUMDRGCM', 'utf8'); // 8 bytes
const SALT_LEN = 16;
const IV_LEN = 12;
const TAG_LEN = 16;
const HEADER_LEN = DR_MAGIC.length + SALT_LEN + IV_LEN + TAG_LEN; // 52 bytes
const SCRYPT_OPTS = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export function deriveKey(passphrase, salt) {
  if (!passphrase || passphrase.length < 1) {
    throw new Error('BACKUP_ENCRYPTION_KEY is required.');
  }
  return crypto.scryptSync(passphrase, salt, 32, SCRYPT_OPTS);
}

export async function encryptFileAesGcm(inputPath, outputPath, passphrase) {
  const salt = crypto.randomBytes(SALT_LEN);
  const iv = crypto.randomBytes(IV_LEN);
  const key = deriveKey(passphrase, salt);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(DR_MAGIC);

  const placeholderTag = Buffer.alloc(TAG_LEN, 0);
  const header = Buffer.concat([DR_MAGIC, salt, iv, placeholderTag]);

  const outFd = fs.openSync(outputPath, 'w', 0o600);
  try {
    fs.writeSync(outFd, header);

    await new Promise((resolve, reject) => {
      const readStream = fs.createReadStream(inputPath, { highWaterMark: 64 * 1024 });
      readStream.on('data', (chunk) => {
        const enc = cipher.update(chunk);
        if (enc.length > 0) fs.writeSync(outFd, enc);
      });
      readStream.on('error', reject);
      readStream.on('end', () => {
        try {
          const finalBuf = cipher.final();
          if (finalBuf.length > 0) fs.writeSync(outFd, finalBuf);
          const authTag = cipher.getAuthTag();
          fs.writeSync(outFd, authTag, 0, TAG_LEN, DR_MAGIC.length + SALT_LEN + IV_LEN);
          resolve();
        } catch (err) {
          reject(err);
        }
      });
    });
  } catch (err) {
    try {
      fs.closeSync(outFd);
    } catch {
      // ignore close error
    }
    fs.rmSync(outputPath, { force: true });
    throw err;
  }
  fs.closeSync(outFd);
}

export async function decryptFileAesGcm(inputPath, outputPath, passphrase) {
  const stat = fs.statSync(inputPath);
  if (stat.size < HEADER_LEN) {
    throw new Error('Encrypted DR archive is truncated or corrupt (missing AES-256-GCM header).');
  }

  const header = Buffer.alloc(HEADER_LEN);
  const inFd = fs.openSync(inputPath, 'r');
  try {
    const bytesRead = fs.readSync(inFd, header, 0, HEADER_LEN, 0);
    if (bytesRead !== HEADER_LEN) {
      throw new Error('Failed to read AES-256-GCM header.');
    }
  } finally {
    fs.closeSync(inFd);
  }

  const magic = header.subarray(0, DR_MAGIC.length);
  if (!magic.equals(DR_MAGIC)) {
    throw new Error('Archive does not have IUMDRGCM AES-256-GCM header.');
  }

  const saltOffset = DR_MAGIC.length;
  const ivOffset = saltOffset + SALT_LEN;
  const tagOffset = ivOffset + IV_LEN;

  const salt = header.subarray(saltOffset, ivOffset);
  const iv = header.subarray(ivOffset, tagOffset);
  const authTag = header.subarray(tagOffset, HEADER_LEN);

  const key = deriveKey(passphrase, salt);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(DR_MAGIC);
  decipher.setAuthTag(authTag);

  const outFd = fs.openSync(outputPath, 'w', 0o600);
  try {
    await new Promise((resolve, reject) => {
      const readStream = fs.createReadStream(inputPath, {
        start: HEADER_LEN,
        highWaterMark: 64 * 1024,
      });
      readStream.on('data', (chunk) => {
        try {
          const dec = decipher.update(chunk);
          if (dec.length > 0) fs.writeSync(outFd, dec);
        } catch (err) {
          readStream.destroy(err);
        }
      });
      readStream.on('error', reject);
      readStream.on('end', () => {
        try {
          const finalBuf = decipher.final();
          if (finalBuf.length > 0) fs.writeSync(outFd, finalBuf);
          resolve();
        } catch (err) {
          reject(err);
        }
      });
    });
    fs.closeSync(outFd);
  } catch (err) {
    try {
      fs.closeSync(outFd);
    } catch {
      // ignore close error
    }
    fs.rmSync(outputPath, { force: true });
    throw new Error(
      `AES-256-GCM authentication or decryption failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

export function isAesGcmArchive(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(DR_MAGIC.length);
    const n = fs.readSync(fd, buf, 0, DR_MAGIC.length, 0);
    return n === DR_MAGIC.length && buf.equals(DR_MAGIC);
  } finally {
    fs.closeSync(fd);
  }
}

const isEntry =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntry) {
  const [, , cmd, inputPath, outputPath] = process.argv;
  const passphrase = process.env.BACKUP_ENCRYPTION_KEY || '';
  if (!cmd || !inputPath || !outputPath) {
    console.error('Usage: node scripts/dr-crypto.mjs <encrypt|decrypt> <inputPath> <outputPath>');
    process.exit(1);
  }
  const run =
    cmd === 'encrypt'
      ? encryptFileAesGcm(inputPath, outputPath, passphrase)
      : cmd === 'decrypt'
      ? decryptFileAesGcm(inputPath, outputPath, passphrase)
      : Promise.reject(new Error(`Unknown command: ${cmd}`));

  run.catch((err) => {
    console.error('[DR Crypto Error]', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
