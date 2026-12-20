import { test, expect, chromium, firefox, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { unzipSync } from 'fflate';

test.setTimeout(240_000);
const origin = 'http://127.0.0.1:5173';
const chunk = 16384;
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
function fixture(name: string, size: number) {
  const buffer = Buffer.alloc(size);
  for (let i = 0; i < size; i++) buffer[i] = (i * 31 + (i >>> 12)) % 251;
  return { name, mimeType: 'application/octet-stream', buffer };
}

async function pair(sender: Page, receiver: Page, files: ReturnType<typeof fixture>[]) {
  // CI exercises the same transfer UI without software-rendering the decorative 3D scene.
  const reducedMotion = process.env.PEERLINK_ANIMATED === '1' ? 'no-preference' : 'reduce';
  for (const peer of [sender, receiver]) await peer.emulateMedia({ reducedMotion });
  for (const page of [sender, receiver]) await page.setViewportSize({ width: 760, height: 600 });
  await Promise.all([sender.goto(origin), receiver.goto(origin)]);
  const send = sender.getByRole('button', { name: 'Send', exact: true });
  await send.click();
  await sender.getByLabel('File Upload').setInputFiles(files);
  await send.click();
  const code = (await sender.locator('.text-5xl.font-mono').innerText()).trim();
  expect(code).toHaveLength(10);
  await receiver.getByRole('button', { name: 'Receive', exact: true }).click();
  await receiver.getByPlaceholder('Enter 10-Character Code').fill(code);
  for (const peer of [sender, receiver]) {
    await peer.getByRole('button', { name: 'I verified this code' }).click();
  }
}

const accept = (page: Page) => page.getByRole('button', { name: 'Accept', exact: true }).click();

async function download(sender: Page, receiver: Page) {
  const [file] = await Promise.all([receiver.waitForEvent('download'), accept(receiver)]);
  for (const page of [sender, receiver]) {
    await expect(page.getByText('SHA-256 MATCH', { exact: true })).toBeVisible({ timeout: 15000 });
  }
  return readFile(await file.path());
}

async function partialSize(page: Page, name: string) {
  return page.evaluate(async key => {
    const root = await navigator.storage.getDirectory();
    try {
      return (await (await root.getFileHandle(key)).getFile()).size;
    } catch (error) {
      if (error instanceof DOMException && error.name === 'NotFoundError') return -1;
      throw error;
    }
  }, name);
}

test('3 MiB transfer preserves downloaded bytes', async ({ browser, page }) => {
  const sender = await browser.newPage();
  const file = fixture('three.bin', 3 * 1024 * 1024);
  await pair(sender, page, [file]);
  expect(digest(await download(sender, page))).toBe(digest(file.buffer));
  await sender.close();
});

test('batch ZIP preserves filenames and bytes at chunk boundaries', async ({ browser, page }) => {
  const sender = await browser.newPage();
  const files = [chunk - 1, chunk, chunk + 1, 256 * 1024].map(size => fixture(size + '.bin', size));
  await pair(sender, page, files);
  const entries = unzipSync(await download(sender, page));
  expect(Object.keys(entries).sort()).toEqual(files.map(f => f.name).sort());
  for (const file of files) expect(digest(Buffer.from(entries[file.name]))).toBe(digest(file.buffer));
  await sender.close();
});

test('sender interruption commits a prefix and a new session resumes it', async ({ browser, page }) => {
  const file = fixture('resume.bin', 1024 * 1024 + 7);
  const key = file.name + '_' + digest(file.buffer) + '.part';
  const sender = await browser.newPage();
  await pair(sender, page, [file]);
  // Hold the receiver after its first real write so the disconnect is deterministic.
  await page.evaluate(() => {
    const proto = FileSystemWritableFileStream.prototype;
    const write = proto.write;
    proto.write = async function (data) {
      await write.call(this, data);
      document.title = 'prefix written';
      await new Promise<void>(() => {});
    };
  });
  await accept(page);
  await expect(page).toHaveTitle('prefix written', { timeout: 15000 });
  await sender.close();
  await expect.poll(() => partialSize(page, key), { timeout: 15000 }).toBe(chunk);
  const retry = await browser.newPage();
  await pair(retry, page, [file]);
  await page.evaluate(() => {
    const proto = FileSystemWritableFileStream.prototype;
    const seek = proto.seek;
    proto.seek = function (offset) {
      document.documentElement.dataset.resume = String(offset);
      return seek.call(this, offset);
    };
  });
  expect(digest(await download(retry, page))).toBe(digest(file.buffer));
  await expect(page.locator('html')).toHaveAttribute('data-resume', String(chunk));
  await expect.poll(() => partialSize(page, key)).toBe(-1);
  await retry.close();
});

test('corrupt prefix fails verification, produces no download and is discarded', async ({ browser, page }) => {
  const sender = await browser.newPage();
  const file = fixture('corrupt.bin', chunk + 7);
  const key = file.name + '_' + digest(file.buffer) + '.part';
  await pair(sender, page, [file]);
  await page.evaluate(async name => {
    const root = await navigator.storage.getDirectory();
    const stream = await (await root.getFileHandle(name, { create: true })).createWritable();
    await stream.write(new Uint8Array([255]));
    await stream.close();
  }, key);
  let downloads = 0;
  page.on('download', () => downloads++);
  await accept(page);
  for (const peer of [page, sender]) {
    await expect(peer.getByText('HASH MISMATCH', { exact: true })).toBeVisible({ timeout: 15000 });
  }
  await expect.poll(() => partialSize(page, key)).toBe(-1);
  expect(downloads).toBe(0);
  await sender.close();
});

test('unavailable disk writer falls back to the received bytes in memory', async ({ browser, page }) => {
  const sender = await browser.newPage();
  const file = fixture('fallback.bin', chunk + 1);
  await pair(sender, page, [file]);
  await page.evaluate(() => {
    FileSystemFileHandle.prototype.createWritable = async function () {
      throw new DOMException('Simulated storage limit', 'QuotaExceededError');
    };
  });
  expect(digest(await download(sender, page))).toBe(digest(file.buffer));
  await sender.close();
});

for (const route of ['direct', 'relay'] as const) {
  test('mixed browser engines preserve bytes over ' + route, async ({ page, browserName }) => {
    const other = await (browserName === 'firefox' ? chromium : firefox).launch();
    try {
      const sender = await other.newPage();
      // Observe actual data frames. Suppress only connection negotiation in
      // the fallback case. Key exchange, consent and the relay remain real.
      await sender.addInitScript(forceRelay => {
        const stats = { direct: 0, relay: 0, suppressed: 0 };
        Object.assign(window, { pathStats: stats });
        const wsSend = WebSocket.prototype.send;
        WebSocket.prototype.send = function (data) {
          if (typeof data === 'string') {
            const message = JSON.parse(data);
            if (message.type === 'signal') {
              if (forceRelay && (message.payload.sdp || message.payload.candidate)) {
                stats.suppressed++;
                return;
              }
              if (message.payload.relayType === 'chunk') stats.relay++;
            }
          }
          return wsSend.call(this, data);
        };
        const send = RTCDataChannel.prototype.send;
        RTCDataChannel.prototype.send = function (data) {
          if (typeof data !== 'string') stats.direct++;
          return Reflect.apply(send, this, [data]);
        };
      }, route === 'relay');
      const file = fixture('mixed.bin', 16 * chunk + 17);
      await pair(sender, page, [file]);
      const received = await download(sender, page);
      expect(digest(received)).toBe(digest(file.buffer));
      const counters = await sender.evaluate(() => (window as unknown as {
        pathStats: { direct: number; relay: number; suppressed: number }
      }).pathStats);
      expect(counters[route]).toBeGreaterThan(0);
      expect(counters[route === 'relay' ? 'direct' : 'relay']).toBe(0);
      if (route === 'relay') expect(counters.suppressed).toBeGreaterThan(0);
    } finally {
      await other.close();
    }
  });
}
