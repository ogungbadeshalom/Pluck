import * as cheerio from 'cheerio';
import { defaults } from './config.js';
import { extractEmails } from './extractors/emails.js';
import { extractPhones } from './extractors/phones.js';
import { extractDomains } from './extractors/domains.js';
import { extractSocials } from './extractors/socials.js';
import { extractMeta } from './extractors/meta.js';
import { extractNames } from './extractors/names.js';
import type { ScrapeQuery, ExtractedData, ScrapeResponse, BatchQuery } from './types.js';

export async function fetchAndParse(url: string): Promise<string> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), defaults.fetchTimeout);

  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': defaults.userAgent,
        'Accept': 'text/html,application/xhtml+xml,*/*',
      },
    });

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${res.statusText}`);
    }

    return await res.text();
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Fallback fetch chain: when plain fetch is blocked (403/429/Cloudflare/JS walls),
 * escalate to the xtract engine (curl_cffi TLS impersonation -> Playwright/DrissionPage
 * browser) running as a local HTTP service. Keeps Pluck scraping even on hostile sites.
 *
 * XTRACT_URL env: http://127.0.0.1:8765 (default). Disable with XTRACT_URL=off.
 */
export async function fetchAndParseWithFallback(url: string): Promise<string> {
  try {
    return await fetchAndParse(url);
  } catch (err) {
    const xtractUrl = process.env.XTRACT_URL ?? 'http://127.0.0.1:8765';
    if (xtractUrl === 'off') throw err;

    const msg = err instanceof Error ? err.message : String(err);
    // only escalate on transport/HTTP errors — not on malformed URLs
    if (!/HTTP \d|fetch failed|abort/i.test(msg)) throw err;

    const firstTry = await fetch(`${xtractUrl}/fetch?url=${encodeURIComponent(url)}`, {
      signal: AbortSignal.timeout(defaults.fetchTimeout * 2),
    });
    if (!firstTry.ok) {
      const body = await firstTry.text().catch(() => '');
      if (/Cloudflare|challenge|security/i.test(body)) {
        const browserTry = await fetch(
          `${xtractUrl}/fetch?url=${encodeURIComponent(url)}&prefer_browser=true`,
          { signal: AbortSignal.timeout(defaults.fetchTimeout * 3) },
        );
        const bBody = await browserTry.text();
        const bJson = JSON.parse(bBody);
        if (bJson && typeof bJson.html === 'string' && bJson.html.length > 0) return bJson.html;
        if (bJson && typeof bJson.text === 'string' && bJson.text.length > 0) return bJson.text;
        throw new Error(`xtract browser fallback failed: ${bBody.slice(0, 200)}`);
      }
      throw new Error(`xtract fallback failed (${firstTry.status}): ${body.slice(0, 200)}`);
    }

    const json = await firstTry.json();
    if (json && typeof json.html === 'string' && json.html.length > 0) return json.html;
    if (json && json.ok === false) throw new Error(`xtract: ${json.error}`);
    return json?.text ?? '';
  }
}

export function parseHTML(html: string): cheerio.CheerioAPI {
  return cheerio.load(html);
}

export function extractData(
  $: cheerio.CheerioAPI,
  sourceUrl: string,
  toggles: Partial<ScrapeQuery>,
): ExtractedData {
  const data: ExtractedData = {};

  if (toggles.emails !== false) {
    data.emails = extractEmails($);
  }

  if (toggles.phones !== false) {
    data.phones = extractPhones($);
  }

  if (toggles.domains !== false) {
    data.domains = extractDomains($, sourceUrl);
  }

  if (toggles.socials !== false) {
    data.socials = extractSocials($, sourceUrl);
  }

  if (toggles.meta !== false) {
    data.meta = extractMeta($);
  }

  if (toggles.names !== false) {
    data.names = extractNames($);
  }

  return data;
}

export function buildResponse(
  url: string,
  data: ExtractedData,
): ScrapeResponse {
  const stats: Record<string, number> = {};

  for (const [key, val] of Object.entries(data)) {
    if (Array.isArray(val)) {
      stats[key] = val.length;
    } else if (typeof val === 'object' && val !== null) {
      stats[key] = Object.keys(val).length;
    }
  }

  return {
    url,
    scraped_at: new Date().toISOString(),
    data,
    stats,
  };
}

export async function scrapeUrl(query: ScrapeQuery): Promise<ScrapeResponse> {
  const html = await fetchAndParseWithFallback(query.url);
  const $ = parseHTML(html);
  const data = extractData($, query.url, query);
  return buildResponse(query.url, data);
}

export function scrapeHtml(html: string, url: string | undefined, toggles: Partial<ScrapeQuery>): ScrapeResponse {
  const $ = parseHTML(html);
  const sourceUrl = url || 'https://unknown';
  const data = extractData($, sourceUrl, toggles);
  return buildResponse(sourceUrl, data);
}
