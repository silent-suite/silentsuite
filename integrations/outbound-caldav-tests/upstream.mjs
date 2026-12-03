import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const revision = 'ae027bb70e694e2d2c44569f398d6cbcee0389b1';

const files = {
  'LICENSE': '95f3d2c4bf316ccec41144d528fb9902de0bf91c635cc404bd94c7f7ebac321c',
  'packages/app-store/caldavcalendar/lib/CalendarService.ts': 'c17a6f07d89bc0167f24618d14cfeb9feafa9d529665eed675465c958ecb1100',
  'packages/lib/CalendarService.ts': 'e0876e78e0e7277b5c5f63d9af99fed4578f9aa6b70c26fac58c5e3d1de28741',
  'packages/lib/crypto.ts': 'c9454247b3a030e2f946504a163d19e6727a93d9b858584c5a3d050d59914583',
  'packages/lib/sanitizeCalendarObject.ts': 'd5195f3306d4e9ecd1ae319bd0dc49420a1af4aad6b7f1f90a8dfefd24876488',
  'packages/dayjs/index.ts': '206cc8371918ab126be2e95f8fc8e34da53bdeda52365ed5e8c62ac0bdb1eb95',
  'packages/dayjs/plugins/business-days-plugin.ts': '8b623438293585c016277d23fd3c49594101565aadb2d4611cc071a9e27838eb',
};

function verify(file, bytes) {
  if (createHash('sha256').update(bytes).digest('hex') !== files[file]) {
    throw new Error(`Cal.diy SHA-256 mismatch for ${file}`);
  }
}

export async function verifyUpstream(directory) {
  for (const file of Object.keys(files)) {
    verify(file, await readFile(join(directory, file)));
  }
}

async function prepare(directory) {
  const base = `https://raw.githubusercontent.com/calcom/cal.diy/${revision}`;
  for (const file of Object.keys(files)) {
    const response = await fetch(`${base}/${file}`, {
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`Cal.diy download failed for ${file}: ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    verify(file, bytes);
    const destination = join(directory, file);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, bytes);
  }
  console.log(`Verified Cal.diy ${revision}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await prepare(resolve(process.argv[2]));
}
