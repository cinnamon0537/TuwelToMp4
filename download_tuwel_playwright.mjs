#!/usr/bin/env node
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import process from 'node:process';
import { pipeline } from 'node:stream/promises';
import { chromium } from 'playwright';

const TARGET_URL = 'https://tuwel.tuwien.ac.at/mod/opencast/view.php?id=2901870';
const START_URL = 'https://tuwel.tuwien.ac.at/auth/saml2/login.php?wants&idp=7bdd808f9f4da82bfe7992e779794b9a&passive=off';

function argValue(name, fallback = null) {
  const idx = process.argv.indexOf(name);
  return idx >= 0 ? process.argv[idx + 1] : fallback;
}

function readCredentials(filePath) {
  const text = fs.readFileSync(filePath, 'utf8');
  const username = text.match(/username:\s*"([^"]+)"/)?.[1];
  const password = text.match(/password:\s*"([^"]+)"/)?.[1];
  if (!username || !password) throw new Error(`Could not parse credentials from ${filePath}`);
  return { username, password };
}

function extractEpisodeLinks(htmlText, pageUrl) {
  const links = [];
  for (const m of htmlText.matchAll(/href="([^"]*mod\/opencast\/view\.php\?id=2901870(?:&amp;|&)e=[^"]+)"/gi)) {
    const url = new URL(m[1].replace(/&amp;/g, '&'), pageUrl).href;
    if (!links.includes(url)) links.push(url);
  }
  return links;
}

function extractMediaUrls(htmlText, pageUrl) {
  const urls = [];
  const patterns = [
    /https?:\/\/[^"'\s>]+?(?:mp4|m3u8|mpd)(?:[^"'\s<)]*)?/gi,
    /\/[^"'\s>]+?(?:mp4|m3u8|mpd)(?:[^"'\s<)]*)?/gi,
  ];
  for (const pattern of patterns) {
    for (const match of htmlText.matchAll(pattern)) {
      let url = match[0].replace(/\\u0026/g, '&').replace(/\\\//g, '/').replace(/&amp;/g, '&');
      if (url.startsWith('/')) url = new URL(url, pageUrl).href;
      if (!urls.includes(url)) urls.push(url);
    }
  }
  return urls;
}

async function collectEpisodeMedia(context, episodeUrl) {
  const page = await context.newPage();
  const seen = new Set();
  page.on('response', (res) => {
    const u = res.url();
    if (/\.(mp4|m3u8|mpd)(\?|$)/i.test(u)) seen.add(u);
  });

  await page.goto(episodeUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle').catch(() => {});
  await page.waitForTimeout(3000).catch(() => {});

  const html = await page.content();
  for (const url of extractMediaUrls(html, page.url())) seen.add(url);

  await page.close();
  return [...seen];
}

async function downloadSource(context, sourceUrl, outDir) {
  if (sourceUrl.endsWith('.m3u8')) {
    const response = await context.request.get(sourceUrl, { timeout: 0 });
    if (!response.ok()) throw new Error(`Playlist fetch failed: ${response.status()} ${response.statusText()}`);
    let playlist = await response.text();
    const nested = playlist
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line && !line.startsWith('#'));
    if (nested && /\.m3u8(\?|$)/i.test(nested)) {
      const nestedResp = await context.request.get(new URL(nested, sourceUrl).href);
      if (nestedResp.ok()) playlist = await nestedResp.text();
    }
    if (playlist.includes('#EXT-X-KEY')) {
      throw new Error('Encrypted HLS is not supported by this script');
    }

    const segments = [];
    for (const line of playlist.split('\n')) {
      const item = line.trim();
      if (!item || item.startsWith('#')) continue;
      segments.push(new URL(item, sourceUrl).href);
    }
    if (!segments.length) throw new Error('No HLS segments found');

    const out = path.join(outDir, 'tuwel_video.ts');
    await fs.promises.mkdir(outDir, { recursive: true });
    const handle = await fs.promises.open(out, 'w');
    try {
      for (let i = 0; i < segments.length; i += 1) {
        const segResp = await context.request.get(segments[i], { timeout: 0 });
        if (!segResp.ok()) throw new Error(`Segment fetch failed: ${segResp.status()} ${segResp.statusText()}`);
        await handle.write(Buffer.from(await segResp.body()));
      }
    } finally {
      await handle.close();
    }
    return out;
  }

  const filename = new URL(sourceUrl).pathname.split('/').pop() || 'tuwel_video.bin';
  const out = path.join(outDir, filename);
  const cookies = await context.cookies(sourceUrl);
  const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  await new Promise((resolve, reject) => {
    const req = https.get(sourceUrl, {
      headers: cookieHeader ? { Cookie: cookieHeader, 'User-Agent': 'Mozilla/5.0' } : { 'User-Agent': 'Mozilla/5.0' },
    }, async (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        reject(new Error(`Download failed: ${res.statusCode} ${res.statusMessage}`));
        res.resume();
        return;
      }
      const file = fs.createWriteStream(out);
      try {
        await pipeline(res, file);
        resolve();
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
  return out;
}

async function main() {
  const credentialsPath = argValue('--credentials', 'credentials.txt');
  const totp = argValue('--totp');
  const outDir = argValue('--output-dir', 'downloads');
  const profileDir = argValue('--profile-dir', '.pw-profile');
  const { username, password } = readCredentials(credentialsPath);

  const context = await chromium.launchPersistentContext(profileDir, { headless: true });
  const page = await context.newPage();

  async function submitRelayForms() {
    for (let i = 0; i < 5; i += 1) {
      const bodyText = await page.locator('body').innerText().catch(() => '');
      const relayForm = page.locator('form').filter({ has: page.locator('input[name="SAMLResponse"], input[name="RelayState"]') }).first();
      const samlForm = page.locator('form[action*="saml" i], form[action*="SAML" i]').first();
      const relayCount = await relayForm.count();
      const samlCount = await samlForm.count();
      if (/Sende Nachricht|Send message/i.test(bodyText) || relayCount || samlCount) {
        if (relayCount) {
          await Promise.all([
            page.waitForNavigation({ waitUntil: 'domcontentloaded' }).catch(() => {}),
            relayForm.evaluate((form) => form.submit()),
          ]);
        } else if (samlCount) {
          await Promise.all([
            page.waitForNavigation({ waitUntil: 'domcontentloaded' }).catch(() => {}),
            samlForm.evaluate((form) => form.submit()),
          ]);
        } else {
          break;
        }
        await page.waitForLoadState('domcontentloaded').catch(() => {});
        continue;
      }
      break;
    }
  }

  await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded' });
  if (page.url().includes('/login/index.php')) {
    const loginLink = page.locator('a[href*="auth/saml2/login.php"]').first();
    if (await loginLink.count()) {
      await Promise.all([
        page.waitForNavigation({ waitUntil: 'domcontentloaded' }).catch(() => {}),
        loginLink.click(),
      ]);
    } else {
      await page.goto(START_URL, { waitUntil: 'domcontentloaded' });
    }
  }
  await page.fill('input[name="username"]', username);
  await page.fill('input[name="password"]', password);
  if (await page.locator('input[name="totp"]').count()) {
    if (!totp) throw new Error('Pass --totp <code>');
    await page.fill('input[name="totp"]', totp);
  }
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded' }).catch(() => {}),
    page.click('#loginbtn, button[type="submit"]').catch(() => {}),
  ]);
  await submitRelayForms();

  if (page.url().includes('/login/index.php')) {
    const errorText = await page.locator('body').innerText().catch(() => '');
    if (/Ungültiger MFA Code|invalid|ungültig/i.test(errorText)) {
      throw new Error('Login failed: invalid or expired MFA code');
    }
    throw new Error(`Login did not complete: ${page.url()}`);
  }

  if (!page.url().includes('/mod/opencast/view.php?id=2901870')) {
    await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded' });
    await submitRelayForms();
  }
  await page.waitForLoadState('networkidle').catch(() => {});

  await fs.promises.mkdir(outDir, { recursive: true });
  const courseHtml = await page.content();
  const episodeLinks = extractEpisodeLinks(courseHtml, page.url());
  const sourceUrls = new Set();

  if (episodeLinks.length) {
    for (const episodeUrl of episodeLinks) {
      const urls = await collectEpisodeMedia(context, episodeUrl);
      for (const url of urls) sourceUrls.add(url);
    }
  } else {
    const urls = extractMediaUrls(courseHtml, page.url());
    for (const url of urls) sourceUrls.add(url);
  }

  if (!sourceUrls.size) {
    console.error('No media URL found');
    console.error(await page.title());
    console.error(courseHtml);
    process.exit(2);
  }

  for (const sourceUrl of sourceUrls) {
    console.error(`Using source: ${sourceUrl}`);
    const out = await downloadSource(context, sourceUrl, outDir);
    console.log(out);
  }

  await context.close();
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
