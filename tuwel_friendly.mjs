#!/usr/bin/env node
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { pipeline } from 'node:stream/promises';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';
import ffmpegPath from 'ffmpeg-static';

const TARGET_URL = 'https://tuwel.tuwien.ac.at/mod/opencast/view.php?id=2901870';
const START_URL = 'https://tuwel.tuwien.ac.at/auth/saml2/login.php?wants&idp=7bdd808f9f4da82bfe7992e779794b9a&passive=off';
const DEFAULT_PROFILE = '.pw-profile';
const DEFAULT_OUTPUT = 'downloads';
const DEFAULT_CREDENTIALS = 'credentials.txt';

function readCredentials(filePath) {
  const text = fs.readFileSync(filePath, 'utf8');
  const username = text.match(/username:\s*"([^"]+)"/)?.[1];
  const password = text.match(/password:\s*"([^"]+)"/)?.[1];
  if (!username || !password) throw new Error(`Could not parse credentials from ${filePath}`);
  return { username, password };
}

async function prompt(message, def = '') {
  const rl = createInterface({ input, output });
  try {
    const suffix = def ? ` [${def}]` : '';
    const value = (await rl.question(`${message}${suffix}: `)).trim();
    return value || def;
  } finally {
    rl.close();
  }
}

function parseEpisodeList(htmlText) {
  const items = [];
  const re = /<li class="episode"[^>]*>\s*<a href="([^"]+)">([\s\S]*?)<\/a>\s*<\/li>/gi;
  for (const match of htmlText.matchAll(re)) {
    const url = match[1].replace(/&amp;/g, '&');
    const block = match[2];
    const title = (block.match(/<div class="title">([\s\S]*?)<\/div>/i)?.[1] || '').replace(/<[^>]+>/g, '').trim();
    const date = (block.match(/<span class="date">([\s\S]*?)<\/span>/i)?.[1] || '').replace(/<[^>]+>/g, '').trim();
    items.push({ url, title: title || 'Untitled video', date });
  }
  return items;
}

function parseMediaUrls(htmlText, pageUrl) {
  const urls = [];
  const patterns = [
    /https?:\/\/[^"'\s>]+?(?:mp4|m3u8|mpd)(?:[^"'\s<)]*)?/gi,
    /\/[^"'\s>]+?(?:mp4|m3u8|mpd)(?:[^"'\s<)]*)?/gi,
  ];
  for (const pattern of patterns) {
    for (const m of htmlText.matchAll(pattern)) {
      let url = m[0].replace(/\\u0026/g, '&').replace(/\\\//g, '/').replace(/&amp;/g, '&');
      if (url.startsWith('/')) url = new URL(url, pageUrl).href;
      if (!urls.includes(url)) urls.push(url);
    }
  }
  return urls;
}

function scoreMediaUrl(url) {
  const quality = Number(url.match(/(\d{3,4})p/i)?.[1] || 0);
  const extScore = url.includes('.mp4') ? 3000 : url.includes('.m3u8') ? 2000 : url.includes('.mpd') ? 1000 : 0;
  return extScore + quality;
}

function chooseBestMediaUrl(urls) {
  return [...urls].sort((a, b) => scoreMediaUrl(b) - scoreMediaUrl(a))[0];
}

async function waitForPlayablePage(page) {
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  await page.waitForLoadState('networkidle').catch(() => {});
  await page.waitForTimeout(2000).catch(() => {});
}

async function doLogin(page, username, password, totp) {
  await page.goto(START_URL, { waitUntil: 'domcontentloaded' });
  await page.fill('input[name="username"]', username);
  await page.fill('input[name="password"]', password);
  if (await page.locator('input[name="totp"]').count()) {
    if (!totp) throw new Error('A 2FA code is required');
    await page.fill('input[name="totp"]', totp);
  }
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded' }).catch(() => {}),
    page.click('#loginbtn, button[type="submit"]'),
  ]);

  for (let i = 0; i < 4; i += 1) {
    const body = await page.locator('body').innerText().catch(() => '');
    const relayExists = await page.evaluate(() => {
      return !!document.querySelector('input[name="SAMLResponse"], input[name="RelayState"]') ||
        [...document.querySelectorAll('form')].some((form) => /saml/i.test(form.action));
    });
    if (relayExists) {
      await Promise.all([
        page.waitForNavigation({ waitUntil: 'domcontentloaded' }).catch(() => {}),
        page.evaluate(() => {
          const form = document.querySelector('input[name="SAMLResponse"], input[name="RelayState"]')?.closest('form') ||
            [...document.querySelectorAll('form')].find((f) => /saml/i.test(f.action));
          if (form) form.submit();
        }),
      ]);
      continue;
    }
    if (/Ungültiger MFA Code|invalid|ungültig/i.test(body)) {
      throw new Error('invalid mfa');
    }
    break;
  }
}

async function ensureLoggedIn(page, username, password, rl) {
  await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded' });
  while (page.url().includes('/login/index.php')) {
    const code = await rl.question('2FA code: ');
    try {
      await doLogin(page, username, password, code.trim());
      await waitForPlayablePage(page);
      if (!page.url().includes('/login/index.php')) break;
      const body = await page.locator('body').innerText().catch(() => '');
      if (/Ungültiger MFA Code|invalid|ungültig/i.test(body)) output.write('Code rejected, try again.\n');
    } catch (err) {
      if (String(err.message || err).includes('invalid mfa')) {
        output.write('Code rejected, try again.\n');
        continue;
      }
      throw err;
    }
  }
}

async function downloadStreamToFile(response, outPath) {
  const file = fs.createWriteStream(outPath);
  await pipeline(response, file);
}

async function runFfmpeg(args) {
  return await new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, { stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited with ${code}`));
    });
  });
}

async function remuxToMp4(inputPath, outputPath) {
  await runFfmpeg(['-y', '-i', inputPath, '-c', 'copy', '-movflags', '+faststart', outputPath]);
}

async function downloadMedia(context, sourceUrl, outDir, baseName) {
  await fs.promises.mkdir(outDir, { recursive: true });
  const tempBase = path.join(outDir, baseName);

  if (sourceUrl.endsWith('.m3u8')) {
    const resp = await context.request.get(sourceUrl, { timeout: 0 });
    if (!resp.ok()) throw new Error(`Playlist fetch failed: ${resp.status()} ${resp.statusText()}`);
    const playlist = await resp.text();
    if (playlist.includes('#EXT-X-KEY')) throw new Error('Encrypted HLS is not supported');
    const segs = playlist.split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('#')).map((line) => new URL(line, sourceUrl).href);
    const tsPath = `${tempBase}.ts`;
    const outPath = `${tempBase}.mp4`;
    const handle = await fs.promises.open(tsPath, 'w');
    try {
      for (const seg of segs) {
        const segResp = await context.request.get(seg, { timeout: 0 });
        if (!segResp.ok()) throw new Error(`Segment fetch failed: ${segResp.status()} ${segResp.statusText()}`);
        await handle.write(Buffer.from(await segResp.body()));
      }
    } finally {
      await handle.close();
    }
    await remuxToMp4(tsPath, outPath);
    await fs.promises.unlink(tsPath).catch(() => {});
    return outPath;
  }

  const cookies = await context.cookies(sourceUrl);
  const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  const rawPath = `${tempBase}${sourceUrl.includes('.mp4') ? '.source.mp4' : '.raw.bin'}`;
  await new Promise((resolve, reject) => {
    const req = https.get(sourceUrl, {
      headers: cookieHeader ? { Cookie: cookieHeader, 'User-Agent': 'Mozilla/5.0' } : { 'User-Agent': 'Mozilla/5.0' },
    }, (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        reject(new Error(`Download failed: ${res.statusCode} ${res.statusMessage}`));
        res.resume();
        return;
      }
      const file = fs.createWriteStream(rawPath);
      pipeline(res, file).then(resolve, reject);
    });
    req.on('error', reject);
  });

  const outPath = `${tempBase}.mp4`;
  await remuxToMp4(rawPath, outPath);
  if (rawPath !== outPath) await fs.promises.unlink(rawPath).catch(() => {});
  return outPath;
}

async function main() {
  const credentialsFile = await prompt('Credentials file', DEFAULT_CREDENTIALS);
  const outputDir = await prompt('Download folder', DEFAULT_OUTPUT);
  const profileDir = await prompt('Browser profile folder', DEFAULT_PROFILE);
  const { username, password } = readCredentials(credentialsFile);

  const context = await chromium.launchPersistentContext(profileDir, { headless: true });
  const page = await context.newPage();
  const rl = createInterface({ input, output });

  try {
    await ensureLoggedIn(page, username, password, rl);
    await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded' });
    await waitForPlayablePage(page);

    const html = await page.content();
    const episodes = parseEpisodeList(html);
    if (!episodes.length) throw new Error('No videos found on the page');

    output.write('\nAvailable videos:\n');
    episodes.forEach((ep, idx) => {
      output.write(`${String(idx + 1).padStart(2, '0')}. ${ep.date ? `${ep.date} - ` : ''}${ep.title}\n`);
    });

    const choiceRaw = await rl.question(`Pick a video [1-${episodes.length}]` + ': ');
    const choice = Math.max(1, Math.min(episodes.length, Number.parseInt(choiceRaw, 10) || 1));
    const selected = episodes[choice - 1];

    output.write(`\nOpening: ${selected.title}\n`);
    const episodePage = await context.newPage();
    const mediaSeen = new Set();
    episodePage.on('response', (res) => {
      const u = res.url();
      if (/\.(mp4|m3u8|mpd)(\?|$)/i.test(u)) mediaSeen.add(u);
    });
    await episodePage.goto(selected.url, { waitUntil: 'domcontentloaded' });
    await waitForPlayablePage(episodePage);
    const episodeHtml = await episodePage.content();
    for (const u of parseMediaUrls(episodeHtml, episodePage.url())) mediaSeen.add(u);
    const sourceUrl = chooseBestMediaUrl([...mediaSeen]);
    if (!sourceUrl) throw new Error('Could not find a media source for that video');

    output.write(`Downloading from: ${sourceUrl}\n`);
    const safeBase = selected.title.replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '') || 'tuwel_video';
    const finalPath = await downloadMedia(context, sourceUrl, outputDir, safeBase);
    output.write(`\nDone: ${finalPath}\n`);
    await episodePage.close();
  } finally {
    rl.close();
    await context.close();
  }
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
