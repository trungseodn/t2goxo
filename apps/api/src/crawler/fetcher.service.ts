import { Injectable, Logger, HttpException, HttpStatus } from '@nestjs/common';
import * as cheerio from "cheerio";
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import * as fs from 'fs';
import * as path from 'path';
import Parser from 'rss-parser';
import { ztteam_getSourceOriginalsPath } from '../common/ztteam_storage.util';

export interface ZTTeamFetchResult {
  title: string;
  image: string | null;
  images?: string[];
  content: string;
  contentHtml: string;
  cleanHtmlWithImages?: string;
  excerpt: string;
  siteName: string | null;
  url: string;
}

export interface ZTTeamPaginationDiscovery {
  nextPageUrl: string | null;
  allPageUrls: string[];
  loadMoreData: {
    ajaxUrl?: string;
    action?: string;
    page?: number;
    maxPage?: number;
    query?: any;
    endpoint?: string;
  } | null;
  wpRestApiEndpoint: string | null;
  rssFeedUrl: string | null;
}

@Injectable()
export class ZTTeamFetcherService {
  private readonly logger = new Logger(ZTTeamFetcherService.name);
  private rssParser: Parser;

  constructor() {
    this.rssParser = new Parser({
      timeout: 12000,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        Accept: 'application/rss+xml, application/xml, text/xml, */*',
      },
    });
  }

  private ztteam_withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string, onTimeout?: () => void): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    return Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          try {
            onTimeout?.();
          } catch {}
          reject(new Error(`Timeout after ${timeoutMs}ms (${label})`));
        }, timeoutMs);
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  private async ztteam_fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs: number = 15000): Promise<Response> {
    const controller = new AbortController();
    return this.ztteam_withTimeout(
      fetch(url, { ...init, signal: controller.signal }),
      timeoutMs,
      `fetch ${url}`,
      () => controller.abort(),
    );
  }

  private async ztteam_readTextWithTimeout(response: Response, timeoutMs: number, url: string): Promise<string> {
    return this.ztteam_withTimeout(
      response.text(),
      timeoutMs,
      `readText ${url}`,
      () => {
        try {
          response.body?.cancel();
        } catch {}
      },
    );
  }

  private async ztteam_readJsonWithTimeout(response: Response, timeoutMs: number, url: string): Promise<any> {
    return this.ztteam_withTimeout(
      response.json(),
      timeoutMs,
      `readJson ${url}`,
      () => {
        try {
          response.body?.cancel();
        } catch {}
      },
    );
  }

  private async ztteam_readBufferWithTimeout(response: Response, timeoutMs: number, url: string): Promise<Buffer> {
    const ab = await this.ztteam_withTimeout(
      response.arrayBuffer(),
      timeoutMs,
      `readBuffer ${url}`,
      () => {
        try {
          response.body?.cancel();
        } catch {}
      },
    );
    return Buffer.from(ab);
  }

  async ztteam_fetchHtml(url: string): Promise<string> {
    try {
      const response = await this.ztteam_fetchWithTimeout(url, {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
          Accept:
            "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
          "Accept-Encoding": "gzip, deflate, br",
          "Cache-Control": "no-cache",
          Pragma: "no-cache",
          "Sec-Fetch-Dest": "document",
          "Sec-Fetch-Mode": "navigate",
          "Sec-Fetch-Site": "none",
          "Sec-Fetch-User": "?1",
          "Upgrade-Insecure-Requests": "1",
        },
      }, 15000);

      if (!response.ok) {
        throw new Error(`HTTP Error: ${response.status}`);
      }

      return await this.ztteam_readTextWithTimeout(response, 15000, url);
    } catch (error: any) {
      this.logger.error(`Failed to fetch HTML from ${url}`, error.stack);
      throw new HttpException(`Cannot fetch URL: ${error.message}`, HttpStatus.BAD_REQUEST);
    }
  }

  private ztteam_extractOgImage($: any): string | null {
    return (
      $('meta[property="og:image"]').attr("content") ||
      $('meta[name="twitter:image"]').attr("content") ||
      null
    );
  }

  private ztteam_extractSiteName($: any): string | null {
    return $('meta[property="og:site_name"]').attr("content") || null;
  }
  
  private ztteam_extractDomain(url: string): string {
    try {
      return new URL(url).hostname;
    } catch {
      return 'Unknown';
    }
  }

  /**
   * ZTTeam: Giải mã các HTML entities phổ biến trong tiêu đề (&#8211;, &#8217;, &amp;, &ndash;...)
   */
  ztteam_decodeHtmlEntities(text: string): string {
    if (!text) return '';
    const namedEntities: Record<string, string> = {
      amp: '&',
      lt: '<',
      gt: '>',
      quot: '"',
      apos: "'",
      nbsp: ' ',
      ndash: '–',
      mdash: '—',
      lsquo: '‘',
      rsquo: '’',
      ldquo: '“',
      rdquo: '”',
      hellip: '…',
      bull: '•',
      middot: '·',
      raquo: '»',
      laquo: '«',
      rsaquo: '›',
      lsaquo: '‹',
    };

    const decodePass = (input: string) =>
      input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, entity) => {
        if (entity.startsWith('#x') || entity.startsWith('#X')) {
          const cp = parseInt(entity.slice(2), 16);
          return !Number.isNaN(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
        }
        if (entity.startsWith('#')) {
          const cp = parseInt(entity.slice(1), 10);
          return !Number.isNaN(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
        }
        return namedEntities[entity.toLowerCase()] ?? full;
      });

    const pass1 = decodePass(text);
    return pass1 !== text ? decodePass(pass1) : pass1;
  }

  /**
   * ZTTeam: Thu thập tên thương hiệu website từ meta tags, header/logo và JSON-LD Schema
   */
  private ztteam_extractBrandMetadata($: any): {
    siteName: string | null;
    extraBrandNames: string[];
    jsonLdHeadline: string | null;
  } {
    const ogSiteName = $('meta[property="og:site_name"]').attr('content')?.trim() || null;
    const extraSet = new Set<string>();
    const addBrand = (val?: string | null) => {
      if (!val) return;
      const decoded = this.ztteam_decodeHtmlEntities(String(val)).replace(/^@/, '').trim();
      if (decoded.length >= 2 && decoded.length <= 60) {
        extraSet.add(decoded);
      }
    };

    addBrand(ogSiteName);
    addBrand($('meta[name="application-name"]').attr('content'));
    addBrand($('meta[name="twitter:site"]').attr('content'));

    const siteTitleText = $('.site-title, #site-title, .navbar-brand, header .logo, .site-logo')
      .first()
      .text()
      ?.trim()
      .replace(/\s+/g, ' ');
    if (siteTitleText && siteTitleText.length >= 2 && siteTitleText.length <= 45) {
      addBrand(siteTitleText);
    }

    let jsonLdHeadline: string | null = null;
    $('script[type="application/ld+json"]').each((_: number, el: any) => {
      try {
        const rawJson = $(el).html();
        if (!rawJson) return;
        const parsed = JSON.parse(rawJson);
        const queue: any[] = Array.isArray(parsed) ? [...parsed] : [parsed];
        let visited = 0;

        while (queue.length > 0 && visited < 40) {
          const node = queue.shift();
          visited++;
          if (!node || typeof node !== 'object') continue;

          if (Array.isArray(node['@graph'])) {
            queue.push(...node['@graph']);
          }

          const nodeType = Array.isArray(node['@type']) ? node['@type'].join(' ') : String(node['@type'] || '');
          if (node.publisher?.name) addBrand(node.publisher.name);
          if (node.isPartOf?.name) addBrand(node.isPartOf.name);
          if (/WebSite|Organization/i.test(nodeType) && typeof node.name === 'string') {
            addBrand(node.name);
          }
          if (!jsonLdHeadline && /Article|NewsArticle|BlogPosting|Story/i.test(nodeType) && typeof node.headline === 'string') {
            jsonLdHeadline = this.ztteam_decodeHtmlEntities(node.headline).trim();
          }
        }
      } catch {
        /** Ignore malformed JSON-LD blocks */
      }
    });

    return {
      siteName: ogSiteName ? this.ztteam_decodeHtmlEntities(ogSiteName).trim() : null,
      extraBrandNames: Array.from(extraSet),
      jsonLdHeadline,
    };
  }

  /**
   * ZTTeam: Ưu tiên trích xuất thẻ H1 tiêu đề bài viết thực sự, tránh lấy nhầm H1 logo/tên website ở header
   */
  private ztteam_extractArticleHeading($: any): string {
    const isLogoOrSiteHeaderH1 = (el: any): boolean => {
      const $el = $(el);
      const cls = ($el.attr('class') || '').toLowerCase();
      const id = ($el.attr('id') || '').toLowerCase();
      if (
        cls.includes('site-title') ||
        cls.includes('site-name') ||
        cls.includes('logo') ||
        cls.includes('brand') ||
        id.includes('site-title') ||
        id.includes('site-name') ||
        id.includes('logo')
      ) {
        return true;
      }
      if ($el.closest('nav, .site-header, #masthead, #site-header').length > 0) {
        return true;
      }
      if (
        $el.closest('header').length > 0 &&
        $el.closest('article, main, .entry-header, .post-header, .article-header, .single-header').length === 0
      ) {
        return true;
      }
      return false;
    };

    const preferredSelectors = [
      'article h1',
      'h1.entry-title',
      'h1.post-title',
      'h1.article-title',
      'h1.story-title',
      'main h1',
      'h1',
    ];

    for (const sel of preferredSelectors) {
      let found = '';
      $(sel).each((_: number, el: any) => {
        if (found) return;
        if (!isLogoOrSiteHeaderH1(el)) {
          const txt = $(el).text().trim().replace(/\s+/g, ' ');
          if (txt.length >= 10) {
            found = txt;
          }
        }
      });
      if (found) return found;
    }

    return '';
  }

  /**
   * ZTTeam: Tự động loại bỏ tên thương hiệu / tên miền website nguồn dính ở đầu hoặc cuối tiêu đề bài viết cào về,
   * đồng thời bảo toàn tuyệt đối các thành phần hợp lệ của câu chuyện (VD: "Chapter 1", "— AITA?", "— Then He Did the Unthinkable").
   */
  ztteam_cleanCrawledTitle(
    rawTitle: string,
    options?: { url?: string; siteName?: string | null; extraBrandNames?: Array<string | null | undefined> },
  ): string {
    if (!rawTitle) return '';
    let title = this.ztteam_decodeHtmlEntities(rawTitle)
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();

    if (!title) return '';

    const tldPattern =
      /\.(?:com|net|org|info|biz|vn|online|fun|pro|co|io|us|uk|me|tv|xyz|site|club|top|blog|news|app|live|ai|world|life|vip|cc|to|store|media|press)$/i;

    const collapseKey = (str: string): string =>
      this.ztteam_decodeHtmlEntities(str || '')
        .toLowerCase()
        .normalize('NFKC')
        .replace(/[^\p{L}\p{N}]/gu, '');

    const stripTld = (str: string): string => str.trim().replace(tldPattern, '');

    const isExplicitDomain = (seg: string): boolean => {
      const s = seg.trim();
      if (!s || /[?!]$/.test(s) || /\s/.test(s)) return false;
      return /^(?:https?:\/\/)?(?:www\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9-]{2,}){0,2}\.(?:com|net|org|info|biz|vn|online|fun|pro|co|io|us|uk|me|tv|xyz|site|club|top|blog|news|app|live|ai|world|life|vip|cc|to|store|media|press)\/?$/i.test(
        s,
      );
    };

    const genericHostLabels = new Set([
      'www', 'm', 'amp', 'mobile', 'blog', 'news', 'story', 'stories', 'book', 'books',
      'read', 'tales', 'wife', 'legend', 'home', 'post', 'posts', 'article', 'articles',
      'app', 'api', 'cdn', 'static', 'web', 'site', 'shop', 'store', 'en', 'us', 'vi', 'vn',
    ]);
    const twoPartSecondLevel = new Set(['co', 'com', 'net', 'org', 'edu', 'gov', 'ac']);
    const genericSiteParts = new Set([
      'home', 'news', 'blog', 'story', 'stories', 'free stories', 'best stories',
      'daily stories', 'official', 'official site', 'official website', 'unknown',
    ]);

    const knownCollapsedBrands = new Set<string>();
    const addKnownBrand = (candidate?: string | null) => {
      if (!candidate) return;
      const cleaned = this.ztteam_decodeHtmlEntities(String(candidate))
        .replace(/^@/, '')
        .replace(/^www\./i, '')
        .trim();
      if (cleaned.length < 2 || cleaned.length > 60) return;
      if (genericSiteParts.has(cleaned.toLowerCase())) return;

      const key = collapseKey(cleaned);
      const keyNoTld = collapseKey(stripTld(cleaned));
      if (key.length >= 3 && !genericHostLabels.has(key)) knownCollapsedBrands.add(key);
      if (keyNoTld.length >= 3 && !genericHostLabels.has(keyNoTld)) knownCollapsedBrands.add(keyNoTld);

      const splitParts = cleaned.split(/\s*(?:[-–—|•·»›:]|\s-\s)\s*/).filter(Boolean);
      if (splitParts.length > 1) {
        for (const part of splitParts) {
          const pClean = part.trim();
          if (pClean.length >= 3 && !genericSiteParts.has(pClean.toLowerCase())) {
            const pKey = collapseKey(pClean);
            if (pKey.length >= 3 && !genericHostLabels.has(pKey)) {
              knownCollapsedBrands.add(pKey);
            }
          }
        }
      }
    };

    addKnownBrand(options?.siteName);
    if (Array.isArray(options?.extraBrandNames)) {
      for (const b of options.extraBrandNames) {
        addKnownBrand(b);
      }
    }

    if (options?.url) {
      try {
        const hostname = new URL(options.url).hostname.toLowerCase().replace(/^www\./, '');
        const fullHostKey = collapseKey(hostname);
        if (fullHostKey.length >= 4) knownCollapsedBrands.add(fullHostKey);

        const labels = hostname.split('.').filter(Boolean);
        if (labels.length >= 2) {
          let nonTldCount = labels.length - 1;
          if (
            labels.length >= 3 &&
            labels[labels.length - 1].length === 2 &&
            twoPartSecondLevel.has(labels[labels.length - 2])
          ) {
            nonTldCount = labels.length - 2;
          }
          const nonTldLabels = labels.slice(0, Math.max(1, nonTldCount));
          for (const lbl of nonTldLabels) {
            if (lbl.length >= 4 && !genericHostLabels.has(lbl)) {
              const lblKey = collapseKey(lbl);
              if (lblKey.length >= 4) knownCollapsedBrands.add(lblKey);
            }
          }
          if (nonTldLabels.length >= 2) {
            const joinedKey = collapseKey(nonTldLabels.join(''));
            if (joinedKey.length >= 5) knownCollapsedBrands.add(joinedKey);
          }
        }
      } catch {
        /** Ignore invalid URL */
      }
    }

    const siteSuffixWords = new Set([
      'news', 'blog', 'story', 'stories', 'official', 'website', 'site', 'media', 'daily',
      'online', 'network', 'magazine', 'press', 'post', 'times', 'channel', 'tv', 'hub',
      'club', 'app', 'portal', 'community', 'com', 'net', 'org', 'free', 'best', 'latest',
    ]);

    const matchesKnownBrand = (rawSeg: string): boolean => {
      let s = rawSeg.replace(/^[\s"'“”‘’«»]+|[\s"'“”‘’«»]+$/g, '').trim();
      if (!s || /[?!]$/.test(s)) return false;

      const viaMatch = s.match(/^(?:via|by|on|at|from|source|read(?:\s+more)?(?:\s+(?:on|at|from))?)\s*[:\-]?\s+(.+)$/i);
      if (viaMatch && viaMatch[1]) {
        const inner = viaMatch[1].trim();
        if (isExplicitDomain(inner)) return true;
        s = inner;
      }

      if (isExplicitDomain(s)) return true;

      const key = collapseKey(s);
      const keyNoTld = collapseKey(stripTld(s));
      if (
        (key.length >= 3 && knownCollapsedBrands.has(key)) ||
        (keyNoTld.length >= 3 && knownCollapsedBrands.has(keyNoTld))
      ) {
        return true;
      }

      // Check "<KnownBrand> <GenericSiteWord>" (1-4 words) or "<KnownBrand> - <GenericSiteTagline>"
      const subParts = s.split(/\s+[-–—|•·:]\s+/).map((p) => p.trim()).filter(Boolean);
      if (subParts.length === 2) {
        const firstKey = collapseKey(stripTld(subParts[0]));
        const secondWords = subParts[1].toLowerCase().split(/\s+/).filter(Boolean);
        if (
          firstKey.length >= 4 &&
          knownCollapsedBrands.has(firstKey) &&
          secondWords.length <= 4 &&
          secondWords.every((w) => siteSuffixWords.has(w))
        ) {
          return true;
        }
      }

      const words = s.split(/\s+/).filter(Boolean);
      if (words.length >= 2 && words.length <= 4) {
        for (let splitAt = 1; splitAt < words.length; splitAt++) {
          const headKey = collapseKey(stripTld(words.slice(0, splitAt).join(' ')));
          const tailWords = words.slice(splitAt).map((w) => w.toLowerCase().replace(/[^a-z]/g, ''));
          if (
            headKey.length >= 4 &&
            knownCollapsedBrands.has(headKey) &&
            tailWords.every((w) => siteSuffixWords.has(w))
          ) {
            return true;
          }
        }
        const firstWordClean = words[0].toLowerCase().replace(/[^a-z]/g, '');
        const tailKey = collapseKey(stripTld(words.slice(1).join(' ')));
        if (siteSuffixWords.has(firstWordClean) && tailKey.length >= 4 && knownCollapsedBrands.has(tailKey)) {
          return true;
        }
      }

      return false;
    };

    const structuralExclusion =
      /^(?:chapter|part|episode|ep\.?|book|vol\.?|volume|season|update|edit|epilogue|prologue|finale|ending|the end|aita|tifu)\b/i;

    const allCapsStoryWordExclusion = new Set([
      'AITA', 'TIFU', 'AMA', 'PSA', 'SOS', 'DNA', 'FBI', 'CIA', 'SWAT', 'NYPD', 'CEO', 'CFO',
      'ICU', 'USA', 'UK', 'NYC', 'VIP', 'RIP', 'OMG', 'WTF', 'LOL', 'POV', 'ASAP', 'TRUE',
      'FALSE', 'UPDATE', 'EDIT', 'SOLVED', 'WARNING', 'BREAKING', 'EXCLUSIVE', 'PART', 'CHAPTER',
      'EPILOGUE', 'PROLOGUE', 'FINALE', 'ENDING', 'ADULT', 'NSFW', 'SPOILER', 'REPOST',
      'ORIGINAL', 'VERIFIED', 'CONFIRMED', 'SHOCKING', 'HEARTBREAKING', 'HEARTBROKEN',
      'UNBELIEVABLE', 'KARMA', 'REVENGE', 'DIVORCE', 'BETRAYAL', 'JUSTICE', 'MIRACLE',
      'SECRET', 'TRUTH', 'ALONE', 'FOREVER', 'NEVER', 'TODAY', 'LIES', 'DEAD', 'GONE',
    ]);

    const narrativeStopWords = new Set([
      'the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for', 'of', 'with',
      'is', 'was', 'were', 'are', 'be', 'did', 'had', 'has', 'have', 'she', 'he', 'they',
      'i', 'my', 'me', 'we', 'you', 'your', 'his', 'her', 'their', 'then', 'when', 'while',
      'why', 'how', 'who', 'what', 'that', 'this', 'until', 'after', 'before', 'not', 'no',
      'never', 'told', 'said', 'asked', 'left', 'died', 'broke', 'found', 'knew',
    ]);

    const isMostlyAllCaps = (str: string): boolean => {
      const letters = str.replace(/[^a-zA-Z]/g, '');
      if (letters.length < 6) return false;
      const upper = letters.replace(/[^A-Z]/g, '');
      return upper.length / letters.length >= 0.85;
    };

    const isUnknownBrandSuffix = (seg: string, separator: string, remainingLeft: string): boolean => {
      const s = seg.replace(/^[\s"'“”‘’«»]+|[\s"'“”‘’«»]+$/g, '').trim();
      if (!s || s.length > 40 || /[?!]$/.test(s)) return false;
      if (structuralExclusion.test(s)) return false;
      if (isExplicitDomain(s)) return true;

      if (separator === '|') {
        const words = s.split(/\s+/).filter(Boolean);
        if (words.length >= 1 && words.length <= 4) {
          const hasNarrativeStopWord = words.some((w) =>
            narrativeStopWords.has(w.toLowerCase().replace(/[^a-z]/g, '')),
          );
          const allWordsTitleOrUpper = words.every(
            (w) => /^[A-Z0-9]/.test(w) || w === '&',
          );
          if (!hasNarrativeStopWord && allWordsTitleOrUpper) {
            return true;
          }
        }
        return false;
      }

      // Conservative single-token heuristic after dash/bullet when no known brand matched
      if (!/\s/.test(s)) {
        // Mixed letters + digits (e.g. Story221, News24)
        if (/^(?:[A-Za-z]{3,20}\d{1,4}|\d{1,4}[A-Za-z]{3,20})$/.test(s)) {
          return true;
        }
        // CamelCase brand word >= 7 chars (e.g. RealLifeDaily, StoryPulse)
        if (s.length >= 7 && /^[A-Z][a-z]{2,}[A-Z][a-zA-Z0-9]{2,}$/.test(s)) {
          return true;
        }
        // ALL-CAPS brand token >= 5 chars when main title isn't all-caps
        if (
          s.length >= 5 &&
          /^[A-Z][A-Z0-9._-]{4,29}$/.test(s) &&
          (s.match(/[A-Z]/g) || []).length >= 4 &&
          !allCapsStoryWordExclusion.has(s.toUpperCase()) &&
          !isMostlyAllCaps(remainingLeft)
        ) {
          return true;
        }
      }

      return false;
    };

    const isValidRemainder = (candidate: string): boolean => {
      const trimmed = candidate.trim();
      if (trimmed.length < 8) return false;
      const words = trimmed.split(/\s+/).filter(Boolean);
      return words.length >= 2;
    };

    for (let pass = 0; pass < 3; pass++) {
      let changed = false;

      // 1. Trailing (...) or [...] brand/domain
      const trailBracket = title.match(/^(.*?)\s*[\(\[]([^()\[\]]{2,55})[\)\]]\s*$/);
      if (trailBracket) {
        const left = trailBracket[1].trim();
        const inner = trailBracket[2].trim();
        if (isValidRemainder(left) && (matchesKnownBrand(inner) || isExplicitDomain(inner))) {
          title = left;
          changed = true;
          continue;
        }
      }

      // 2. Leading [...] or (...) brand/domain
      const leadBracket = title.match(/^\s*[\[\(]([^()\[\]]{2,55})[\]\)]\s*(?:[:\-–—|•·»›]\s*)?(.+)$/);
      if (leadBracket) {
        const inner = leadBracket[1].trim();
        const right = leadBracket[2].trim();
        if (isValidRemainder(right) && (matchesKnownBrand(inner) || isExplicitDomain(inner))) {
          title = right;
          changed = true;
          continue;
        }
      }

      // 3. Trailing separator + brand segment (pipe can omit spaces; dash/bullet requires spaces around separator)
      const pipeTrail = title.match(/^(.*?)\s*(\|)\s*([^|]{2,55})$/);
      const dashTrail = title.match(/^(.*?)\s+([-–—•·»›]+)\s+([^\-–—•·»›|]{2,55})$/);

      const trailMatch =
        pipeTrail && dashTrail
          ? pipeTrail[1].length >= dashTrail[1].length
            ? pipeTrail
            : dashTrail
          : pipeTrail || dashTrail;

      if (trailMatch) {
        const left = trailMatch[1].trim();
        const sep = trailMatch[2].trim();
        const right = trailMatch[3].trim();
        if (isValidRemainder(left) && (matchesKnownBrand(right) || isUnknownBrandSuffix(right, sep, left))) {
          title = left;
          changed = true;
          continue;
        }
      }

      // 3b. Handle compound trailing like "Title | Velnexz - Free Stories" or "Title - Velnexz | News"
      const twoSegTrail = title.match(/^(.*?)(?:\s*\|\s*|\s+[-–—•·»›]+\s+)([^|]{2,40}(?:\s*\|\s*|\s+[-–—•·»›]+\s+)[^|]{2,30})$/);
      if (twoSegTrail) {
        const left = twoSegTrail[1].trim();
        const rightCombined = twoSegTrail[2].trim();
        if (isValidRemainder(left) && matchesKnownBrand(rightCombined)) {
          title = left;
          changed = true;
          continue;
        }
      }

      // 4. Leading separator segment (ONLY strip when explicitly matching known brand or domain)
      const leadSep = title.match(/^([^\-:–—|•·»›]{2,55}?)\s*(?:\|\s*|[:\-–—•·»›]\s+)(.+)$/);
      if (leadSep) {
        const left = leadSep[1].trim();
        const right = leadSep[2].trim();
        if (isValidRemainder(right) && (matchesKnownBrand(left) || isExplicitDomain(left))) {
          title = right;
          changed = true;
          continue;
        }
      }

      if (!changed) break;
    }

    return title.trim();
  }

  /**
   * ZTTeam: Kiểm tra thông minh URL có phải là bài viết đơn lẻ (Single Story Article) thực sự hay không.
   * Hỗ trợ đầy đủ: slug SEO gạch nối, date permalink, Post ID số/query param, bài viết trong chuyên mục, v.v.
   * Loại trừ chính xác: Trang chủ, chuyên mục cấp đầu, trang tĩnh hệ thống, phân trang (pagination).
   */
  ztteam_isArticleUrl(candidateUrl: string, baseDomain: string): boolean {
    try {
      const u = new URL(candidateUrl);
      
      /** 1. Bắt buộc cùng hostname hoặc là subdomain của baseDomain */
      const candHost = u.hostname.toLowerCase();
      const baseHost = baseDomain.toLowerCase();
      if (candHost !== baseHost && !candHost.endsWith(`.${baseHost}`)) {
        return false;
      }

      let path = u.pathname.trim();
      const search = u.search;

      /** Hỗ trợ bài viết có dạng query parameter: ?p=123 hoặc ?id=123 hoặc ?post=123 */
      if ((!path || path === '/' || path === '') && search) {
        const pParam = u.searchParams.get('p') || u.searchParams.get('id') || u.searchParams.get('post') || u.searchParams.get('article_id');
        if (pParam && /^\d+$/.test(pParam)) {
          return true;
        }
        return false;
      }

      if (!path || path === '/' || path === '') {
        return false;
      }

      /** Chuẩn hóa: loại bỏ trailing slash */
      const normalizedPath = path.endsWith('/') ? path.slice(0, -1) : path;
      const pathLower = normalizedPath.toLowerCase();

      /** 2. Phân đoạn path thành mảng segments */
      const segments = normalizedPath.split('/').filter(Boolean);
      if (segments.length === 0) {
        return false;
      }

      const lastSegment = segments[segments.length - 1].toLowerCase();

      /** 3. Loại trừ các trang hệ thống, chính sách, tài khoản */
      const staticSystemPages = new Set([
        'about', 'about-us', 'contact', 'contact-us', 'privacy', 'privacy-policy',
        'terms', 'terms-of-service', 'terms-and-conditions', 'disclaimer', 'policy',
        'dmca', 'sitemap', 'faq', 'advertise', 'advertising', 'quang-cao', 'lien-he',
        'gioi-thieu', 'login', 'register', 'signup', 'cart', 'checkout', 'my-account',
        'wp-admin', 'wp-login', 'wp-content', 'wp-includes', 'admin'
      ]);
      if (staticSystemPages.has(lastSegment)) {
        return false;
      }

      /** Loại trừ các trang phân trang (pagination itself is not an article) */
      if (/^page$/i.test(lastSegment) || /^p$/i.test(lastSegment)) {
        return false;
      }
      if (segments.length >= 2 && segments[segments.length - 2].toLowerCase() === 'page' && /^\d+$/.test(lastSegment)) {
        return false;
      }
      if (/\/page\/\d+$/i.test(pathLower) || /\/p\/\d+$/i.test(pathLower) || /\/page-\d+$/i.test(pathLower)) {
        return false;
      }

      /** Loại trừ các file tĩnh / media */
      const staticExtensions = [
        '.jpg', '.jpeg', '.png', '.gif', '.webp', '.svg', '.bmp', '.ico',
        '.mp4', '.mp3', '.webm', '.avi', '.mov',
        '.pdf', '.zip', '.rar', '.7z', '.tar', '.gz',
        '.css', '.js', '.json', '.xml', '.rss', '.atom'
      ];
      for (const ext of staticExtensions) {
        if (pathLower.endsWith(ext)) {
          return false;
        }
      }

      /** 4. Kiểm tra trang chuyên mục / danh mục:
       * Nếu URL kết thúc tại cấp chuyên mục (ví dụ /category/life hoặc /tag/viral), đây KHÔNG phải bài viết.
       * Nhưng nếu sau chuyên mục có slug bài viết (ví dụ /category/life/my-touching-story), đây LÀ bài viết!
       */
      const categoryIndicators = new Set([
        'category', 'categories', 'c', 'cat', 'chuyen-muc', 'danh-muc', 'the-loai',
        'tag', 'tags', 'the', 'topic', 'topics', 'label', 'keyword', 'sections',
        'section', 'author', 'tac-gia', 'user', 'profile', 'members', 'archive', 'archives'
      ]);

      if (segments.length === 1 && categoryIndicators.has(segments[0].toLowerCase())) {
        return false;
      }
      if (segments.length === 2 && categoryIndicators.has(segments[0].toLowerCase())) {
        return false;
      }

      /** Loại trừ các slug đơn lẻ phổ biến của chuyên mục / landing page */
      const genericSingleSlugs = new Set([
        'news', 'stories', 'story', 'popular', 'trending', 'latest', 'life', 'lifestyle',
        'health', 'tech', 'technology', 'business', 'viral', 'featured', 'home', 'posts',
        'blog', 'articles', 'article', 'tin-tuc', 'trang-chu', 'chuyen-muc', 'su-kien',
        'feed', 'rss', 'all', 'search'
      ]);
      if (genericSingleSlugs.has(lastSegment)) {
        return false;
      }

      /** 5. Quy luật nhận diện bài viết thực thụ (High-Recall Accurate Article Recognition) */
      
      /** Mẫu A: Dạng date permalink: /2024/10/slug hoặc /2026/10/11/slug */
      const dateMatch = pathLower.match(/\/\d{4}\/\d{2}(?:\/\d{2})?\/([a-z0-9\-_]+)$/);
      if (dateMatch && dateMatch[1] && dateMatch[1].length >= 3) {
        return true;
      }

      /** Mẫu B: Post ID dạng số (ví dụ: WordPress permalink /12345/ hoặc /p/12345 hoặc /archives/12345) */
      const numericIdMatch = lastSegment.match(/^\d{2,10}$/);
      if (numericIdMatch) {
        return true;
      }

      /** Mẫu C: Nằm trong thư mục bài viết (stories, story, article, articles, post, posts, truyen, bai-viet, news, read) */
      const hasArticleFolder = segments.some((s, idx) => 
        idx < segments.length - 1 && 
        ['story', 'stories', 'article', 'articles', 'post', 'posts', 'truyen', 'bai-viet', 'news', 'read', 'read-story'].includes(s.toLowerCase())
      );
      if (hasArticleFolder && lastSegment.length >= 4 && !genericSingleSlugs.has(lastSegment)) {
        return true;
      }

      /** Mẫu D: Slug có dấu gạch ngang '-' hoặc gạch dưới '_' (chuẩn slug SEO bài viết) */
      const hyphenOrUnderscoreCount = (lastSegment.match(/[_-]/g) || []).length;
      /** Chỉ cần >= 1 dấu gạch nối và độ dài >= 6 (ví dụ: my-wife, true-love, lost-son, broken-heart...) */
      if (hyphenOrUnderscoreCount >= 1 && lastSegment.length >= 6) {
        return true;
      }

      /** Mẫu E: Đuôi .html hoặc .htm với slug dài >= 4 */
      if (lastSegment.endsWith('.html') || lastSegment.endsWith('.htm')) {
        const baseSlug = lastSegment.replace(/\.html?$/, '');
        if (baseSlug.length >= 4) {
          return true;
        }
      }

      /** Mẫu F: Slug dạng mã hash / alphanumeric dài >= 8 (Medium, Substack, hash ID) */
      if (/^[a-z0-9]{8,32}$/i.test(lastSegment) && /\d/.test(lastSegment) && /[a-z]/i.test(lastSegment)) {
        return true;
      }

      return false;
    } catch {
      return false;
    }
  }

  /**
   * ZTTeam: Nhận diện nhanh URL hoặc Tiêu đề thuộc dạng Tin tức (News/Chính trị/Thể thao/Chứng khoán/Showbiz/Tai nạn).
   * Giúp lọc bỏ ngay từ khâu quét link, không cần tốn thời gian tải bài viết.
   */
  ztteam_isQuickNewsReject(url: string, title?: string): { isNews: boolean; reason?: string } {
    const rawUrl = (url || '').toLowerCase();
    const rawTitle = (title || '').trim();

    // 1. Kiểm tra cấu trúc URL chứa chuyên mục tin tức đặc thù
    const newsPathPatterns = [
      /\/politics\//i,
      /\/chinh-tri\//i,
      /\/sports\//i,
      /\/the-thao\//i,
      /\/crypto\//i,
      /\/stock\//i,
      /\/markets\//i,
      /\/finance\//i,
      /\/kinh-te\//i,
      /\/breaking-news\//i,
      /\/weather\//i,
      /\/crime\//i,
      /\/world-news\//i,
      /\/celebrity-news\//i,
    ];

    for (const pat of newsPathPatterns) {
      if (pat.test(rawUrl)) {
        return { isNews: true, reason: `URL chứa đường dẫn tin tức chuyên mục (${pat.toString()})` };
      }
    }

    if (!rawTitle) {
      return { isNews: false };
    }

    // 2. Nếu có tiêu đề, kiểm tra các từ khóa tin tức đặc thù
    // Nếu tiêu đề chứa từ ngữ câu chuyện gia đình (husband, wife, mother-in-law...) thì không vội coi là tin tức!
    const hasStoryRelation = /\b(husband|wife|mother|father|mom|dad|daughter|son|in-law|mother-in-law|father-in-law|daughter-in-law|son-in-law|ex-husband|ex-wife|grandma|grandmother|grandpa|grandfather|chồng|vợ|mẹ chồng|mẹ|bố|con gái|con trai)\b/i.test(rawTitle);

    // News tag tiền tố: [Live], Breaking:, Update:, Match Recap:
    const hasNewsPrefix = /^\[?(live|breaking|breaking news|update|watch live|press release|match recap)\]?[:\-—\s]/i.test(rawTitle);
    if (hasNewsPrefix && !hasStoryRelation) {
      return { isNews: true, reason: `Tiêu đề có tiền tố tin tức (${rawTitle.slice(0, 30)})` };
    }

    // Thể thao: Real Madrid vs Barcelona, Liverpool vs Chelsea,...
    const hasSportsVs = /\b([A-Z][a-z]+|\bFC\b|\bUnited\b|\bCity\b)\s+(vs\.?|versus)\s+([A-Z][a-z]+|\bFC\b|\bUnited\b|\bCity\b)\b/i.test(rawTitle);
    if (hasSportsVs) {
      return { isNews: true, reason: `Tiêu đề trận đấu thể thao (vs)` };
    }

    // Chính trị / Chiến sự lớn (nếu không có yếu tố quan hệ gia đình)
    const hasHardNewsEntity = /\b(trump|biden|kamala|harris|putin|zelensky|netanyahu|white house|pentagon|supreme court|gop|presidential campaign|ceasefire|airstrike|airstrikes|missile strike|hamas|hezbollah|gaza war|israel-hamas|russia-ukraine|bầu cử|quốc hội|thủ tướng|tổng thống)\b/i.test(rawTitle);
    if (hasHardNewsEntity && !hasStoryRelation) {
      return { isNews: true, reason: `Tiêu đề chứa nhân vật/sự kiện chính trị hoặc chiến sự` };
    }

    // Chứng khoán / Crypto thời sự
    const hasFinanceNews = /\b(stock market|stocks? (surge|tumble|plunge|drop|rally|fall)|wall street|dow jones|s&p 500|nasdaq|federal reserve|interest rates?|inflation rate|crypto crash|bitcoin (surges?|hits?|plunges?)|thị trường chứng khoán|giá vàng hôm nay)\b/i.test(rawTitle);
    if (hasFinanceNews) {
      return { isNews: true, reason: `Tiêu đề tin tức tài chính, thị trường hoặc crypto` };
    }

    // Báo cáo tai nạn / điều tra tội phạm thời sự của cảnh sát
    const hasPoliceCrimeNews = /\b(police (say|arrest|investigate)|suspect arrested|suspect in custody|charged with (murder|theft|fraud)|fatal crash|highway crash kills|plane crash kills|mass shooting|shooting leaves \d+ (dead|injured)|sentenced to \d+ years in prison|tai nạn giao thông nghiêm trọng|bắt giữ đối tượng)\b/i.test(rawTitle);
    if (hasPoliceCrimeNews && !hasStoryRelation) {
      return { isNews: true, reason: `Tiêu đề tin tức tai nạn/điều tra án của cảnh sát` };
    }

    return { isNews: false };
  }

  /**
   * ZTTeam: Đánh giá chuyên sâu nội dung bài viết là Câu chuyện (Story) hay Tin tức (News).
   * Phân tích đối chiếu:
   * - Tín hiệu tin tức: thông tấn xã (AP, Reuters), tuyên bố quan chức, cảnh sát điều tra, thể thao, chính trị, thị trường.
   * - Tín hiệu câu chuyện: quan hệ gia đình/cá nhân, giọng kể ngôi thứ nhất (I, my, me), lời thoại ("..."), xung đột tình cảm/drama.
   */
  ztteam_evaluateStoryVsNews(
    title: string,
    content: string,
    url: string = ''
  ): { isStory: boolean; isAmbiguous: boolean; reason: string; newsScore: number; storyScore: number } {
    const rawTitle = (title || '').trim();
    const rawContent = (content || '').trim();

    // 1. Kiểm tra nhanh URL & Tiêu đề
    const quickCheck = this.ztteam_isQuickNewsReject(url, rawTitle);
    if (quickCheck.isNews) {
      return {
        isStory: false,
        isAmbiguous: false,
        reason: quickCheck.reason || 'Nhận diện tin tức từ tiêu đề/URL',
        newsScore: 10,
        storyScore: 0,
      };
    }

    let newsScore = 0;
    let storyScore = 0;
    const newsReasons: string[] = [];
    const storyReasons: string[] = [];

    // --- TÍN HIỆU CÂU CHUYỆN (STORY SIGNALS) ---
    // A. Tiêu đề trích dẫn trực tiếp lời thoại: "..." hoặc “...”
    if (/^["“].+["”]/.test(rawTitle)) {
      storyScore += 8;
      storyReasons.push('Tiêu đề có lời thoại trực tiếp');
    }

    // B. Tiêu đề có đại từ ngôi thứ nhất + quan hệ gia đình / kịch tính
    const titleFirstPersonFamily = /\b(my (husband|wife|daughter|son|mother|father|mom|dad|mother-in-law|father-in-law|daughter-in-law|son-in-law|ex-husband|ex-wife|brother|sister|grandmother|grandpa|in-laws)|chồng tôi|vợ tôi|mẹ tôi|bố tôi|mẹ chồng tôi|con gái tôi)\b/i.test(rawTitle);
    if (titleFirstPersonFamily) {
      storyScore += 8;
      storyReasons.push('Tiêu đề ngôi thứ nhất về gia đình/quan hệ');
    }

    // C. Tiêu đề có hành động kịch tính ngôi thứ nhất: "I found...", "I learned...", "I discovered...", "She told me..."
    const titleFirstPersonAction = /\b(i (found|learned|discovered|heard|knew|stood|froze|cried|walked|opened|decided|realized|signed|changed)|she told me|he whispered|handed me|warned me)\b/i.test(rawTitle);
    if (titleFirstPersonAction) {
      storyScore += 7;
      storyReasons.push('Tiêu đề có hành động tự sự kịch tính');
    }

    // D. Từ khóa mối quan hệ gia đình & tình cảm trong thân bài
    const familyMatches = rawContent.match(/\b(husband|wife|mother|father|mom|dad|daughter|son|mother-in-law|father-in-law|daughter-in-law|son-in-law|in-laws|ex-husband|ex-wife|grandma|grandmother|grandpa|grandfather|brother|sister|fiancé|fiancee|bride|groom|marriage|divorce|wedding|chồng|vợ|mẹ|bố|cha|con gái|con trai|mẹ chồng|bố chồng|nàng dâu|hôn nhân|ly hôn)\b/gi) || [];
    if (familyMatches.length >= 8) {
      storyScore += 6;
      storyReasons.push(`Mật độ từ khóa quan hệ gia đình cao (${familyMatches.length} lần)`);
    } else if (familyMatches.length >= 3) {
      storyScore += 3;
    }

    // E. Mật độ đại từ nhân xưng tự sự ngôi thứ nhất (I, my, me, we, our)
    const words = rawContent.split(/\s+/).filter(Boolean);
    const totalWords = words.length;
    if (totalWords > 0) {
      const firstPersonMatches = rawContent.match(/\b(i|me|my|myself|we|our|ours|us|tôi|mình)\b/gi) || [];
      const firstPersonRatio = (firstPersonMatches.length / totalWords) * 100;
      if (firstPersonRatio >= 2.5) {
        storyScore += 5;
        storyReasons.push(`Tỷ lệ đại từ tự sự cao (${firstPersonRatio.toFixed(1)}%)`);
      } else if (firstPersonRatio >= 1.2) {
        storyScore += 2;
      }
    }

    // F. Có hội thoại nhân vật trong ngoặc kép: “...” hoặc "..."
    const dialogueMatches = rawContent.match(/["“][^"”]{5,150}["”]/g) || [];
    if (dialogueMatches.length >= 4) {
      storyScore += 5;
      storyReasons.push(`Có nhiều đoạn hội thoại nhân vật (${dialogueMatches.length} câu)`);
    } else if (dialogueMatches.length >= 1) {
      storyScore += 2;
    }

    // G. Dấu ấn cốt truyện / kịch tính (narrative plot markers)
    const plotMarkers = rawContent.match(/\b(years later|one day|on our wedding day|at the funeral|in the hospital|behind my back|secret compartment|secret letter|inheritance|inherited|left me with|walked out|kicked me out|demanded that|sneered|whispered|confessed|betrayal|uncovered the truth|couldn't believe|tears rolled down|everything changed|bí mật|di chúc|bật khóc|ngày cưới|phát hiện|sự thật)\b/gi) || [];
    if (plotMarkers.length >= 3) {
      storyScore += 5;
      storyReasons.push(`Có nhiều dấu ấn cốt truyện/drama (${plotMarkers.length} dấu ấn)`);
    } else if (plotMarkers.length >= 1) {
      storyScore += 2;
    }

    // --- TÍN HIỆU BÀI VIẾT TIN TỨC (NEWS SIGNALS) ---
    // A. Chữ ký hãng thông tấn / nhà báo đầu dòng
    const hasNewsWire = /\b(reuters|associated press|\bap\b|afp|cnn|bbc|bloomberg|fox news|the guardian|ttxvn|vna)\s*[-—–]/i.test(rawContent.slice(0, 500));
    if (hasNewsWire) {
      newsScore += 9;
      newsReasons.push('Chứa chữ ký hãng thông tấn báo chí');
    }

    // B. Dẫn nguồn quan chức, cảnh sát, người phát ngôn
    const newsSourceCitations = rawContent.match(/\b(according to (police|officials|reuters|the associated press|ap news|authorities|investigators)|spokesperson (for the|said in a|confirmed to)|during a press (conference|briefing)|officials (confirmed|announced) that|in an official statement)\b/gi) || [];
    if (newsSourceCitations.length >= 2) {
      newsScore += 8;
      newsReasons.push(`Dẫn nguồn phát ngôn báo chí/cảnh sát (${newsSourceCitations.length} lần)`);
    } else if (newsSourceCitations.length === 1) {
      newsScore += 4;
    }

    // C. Tiêu đề chứa thực thể tin tức
    const titleHardNews = rawTitle.match(/\b(trump|biden|kamala|harris|putin|zelensky|netanyahu|white house|pentagon|supreme court|gop|presidential campaign|ceasefire|airstrike|missile strike|gaza war|russia-ukraine|stock market|dow jones|nasdaq|crypto crash|bitcoin surges?|bầu cử|chính phủ|thủ tướng|tổng thống)\b/gi) || [];
    if (titleHardNews.length > 0 && !titleFirstPersonFamily) {
      newsScore += 8;
      newsReasons.push(`Tiêu đề chứa thực thể tin tức (${titleHardNews.join(', ')})`);
    }

    // D. Lời khuyên, cẩm nang, listicle tin tức: "How to watch...", "Where to stream...", "Everything you need to know about..."
    if (/\b(how to watch|where to stream|everything you need to know about|release date, cast|who is .* net worth)\b/i.test(rawTitle)) {
      newsScore += 8;
      newsReasons.push('Tiêu đề dạng cẩm nang/tra cứu thông tin (How to watch/Net worth)');
    }

    // --- ĐÁNH GIÁ TỔNG QUAN ---
    // 1. Nếu tín hiệu Story vượt trội (storyScore >= 8 và newsScore < 4) -> 100% Story
    if (storyScore >= 8 && newsScore < 4) {
      return {
        isStory: true,
        isAmbiguous: false,
        reason: storyReasons.join('; ') || 'Câu chuyện Story hợp lệ',
        newsScore,
        storyScore,
      };
    }

    // 2. Nếu tín hiệu News rõ rệt (newsScore >= 7 và storyScore < 5) -> 100% News
    if (newsScore >= 7 && storyScore < 5) {
      return {
        isStory: false,
        isAmbiguous: false,
        reason: newsReasons.join('; ') || 'Bài viết tin tức thời sự/báo chí',
        newsScore,
        storyScore,
      };
    }

    // 3. Nếu cả 2 đều thấp hoặc xung đột -> Ambiguous (cần AI xác thực)
    return {
      isStory: storyScore >= newsScore,
      isAmbiguous: true,
      reason: `Cần xác thực AI (storyScore=${storyScore}, newsScore=${newsScore})`,
      newsScore,
      storyScore,
    };
  }

  /**
   * ZTTeam: Kiểm duyệt chất lượng nội dung bài viết câu chuyện trước khi xuất bản.
   * Đảm bảo không phải trang chuyên mục (như "News"), trang 404/Cloudflare, nội dung quá ngắn,
   * hoặc các bài viết tin tức thời sự (News) bị lẫn vào website nguồn.
   */
  ztteam_validateStoryArticle(
    title: string,
    content: string,
    options?: { url?: string; filterNonStories?: boolean }
  ): { isValid: boolean; isStory?: boolean; isAmbiguous?: boolean; reason?: string } {
    const trimmedTitle = (title || '').trim();
    const trimmedContent = (content || '').trim();
    const url = options?.url || '';
    const filterNonStories = options?.filterNonStories !== false;

    /** 1. Kiểm tra tiêu đề */
    if (!trimmedTitle || trimmedTitle.length < 10) {
      return { isValid: false, reason: `Tiêu đề quá ngắn (${trimmedTitle.length} ký tự)` };
    }

    const titleWords = trimmedTitle.split(/\s+/).filter(Boolean);
    if (titleWords.length < 3) {
      return { isValid: false, reason: `Tiêu đề có quá ít từ (${titleWords.length} từ), có khả năng là chuyên mục hoặc từ khóa đơn lẻ` };
    }

    const titleLower = trimmedTitle.toLowerCase();
    const genericTitles = [
      'news',
      'home',
      'tin tức',
      'trang chủ',
      'category',
      'categories',
      'archives',
      'archive',
      'chuyên mục',
      'danh mục',
      'search results',
      '404 not found',
      'access denied',
      'attention required',
      'just a moment',
      'about us',
      'contact us',
      'privacy policy',
      'terms of service',
      'stories',
      'popular',
      'latest stories',
      'uncategorized'
    ];

    for (const generic of genericTitles) {
      if (titleLower === generic || titleLower === `${generic} - stories` || titleLower === `${generic} | stories`) {
        return { isValid: false, reason: `Tiêu đề "${trimmedTitle}" trùng với từ khóa chuyên mục/hệ thống` };
      }
    }

    /** 2. Kiểm tra độ dài nội dung */
    if (trimmedContent.length < 250) {
      return { isValid: false, reason: `Nội dung quá ngắn (${trimmedContent.length} ký tự < 250 ký tự tiêu chuẩn)` };
    }

    /** 3. Kiểm tra số câu hoàn chỉnh */
    const sentenceCount = (trimmedContent.match(/[.!?](\s+|$)/g) || []).length;
    if (sentenceCount < 2) {
      return { isValid: false, reason: `Nội dung không đủ câu hoàn chỉnh (${sentenceCount} câu < 2)` };
    }

    /** 4. BỘ LỌC CHUYÊN SÂU STORY VS NEWS (Tự động loại bỏ bài viết tin tức) */
    if (filterNonStories) {
      const evaluation = this.ztteam_evaluateStoryVsNews(trimmedTitle, trimmedContent, url);
      if (!evaluation.isStory && !evaluation.isAmbiguous) {
        return {
          isValid: false,
          isStory: false,
          reason: `[KHÔNG PHẢI STORY] ${evaluation.reason}`,
        };
      }
      if (evaluation.isAmbiguous) {
        return {
          isValid: true,
          isAmbiguous: true,
          reason: evaluation.reason,
        };
      }
    }

    return { isValid: true, isStory: true };
  }


  private ztteam_parseReadability(
    html: string,
    url: string,
  ): {
    title: string;
    content: string;
    contentHtml: string;
    excerpt: string;
  } {
    const { document } = parseHTML(html);
    /** Ignore read-only baseURI error by using Object.defineProperty */
    Object.defineProperty(document, 'baseURI', { value: url, writable: true });
    
    /** @ts-ignore - Readability types can be tricky */
    const reader = new Readability(document);
    const article = reader.parse();

    if (!article) {
      throw new Error("Không thể parse nội dung bài viết");
    }

    return {
      title: article.title || "",
      content:
        article.textContent
          ?.replace(/\t/g, " ")
          .replace(/[ ]{2,}/g, " ")
          .replace(/\. ([A-Z])/g, ".\n\n$1")
          .replace(/([.!?])\s+([A-Z])/g, "$1\n\n$2")
          .trim() || "",
      contentHtml: article.content || "",
      excerpt: article.excerpt || "",
    };
  }

  /**
   * Fallback bypass fetcher for geo-blocked, Cloudflare-protected, or anti-bot websites
   * Uses global proxy gateway (Jina Reader) located in US/EU to retrieve full story text & images
   */
  async ztteam_fetchViaBypassProxy(url: string): Promise<ZTTeamFetchResult> {
    this.logger.log(`Attempting bypass proxy fetch for geo-blocked/protected URL: ${url}`);
    const proxyUrl = `https://r.jina.ai/${url}`;
    const response = await this.ztteam_fetchWithTimeout(proxyUrl, {
      headers: {
        Accept: 'application/json',
      },
    }, 25000);

    if (!response.ok) {
      throw new Error(`Proxy bypass failed with status: ${response.status}`);
    }

    const rawBody = await this.ztteam_readTextWithTimeout(response, 20000, proxyUrl);
    let text = rawBody;
    let title = '';
    let proxySiteName: string | null = null;
    const proxyExtraBrands: string[] = [];
    let featuredImage: string | null = null;
    const images: string[] = [];

    try {
      const json = JSON.parse(rawBody);
      const data = json?.data || json;
      if (data && typeof data === 'object') {
        title = data.title || '';
        text = data.content || rawBody;
        const meta = data.metadata || {};
        proxySiteName = meta['og:site_name'] || meta['application-name'] || null;
        if (meta['twitter:site']) {
          proxyExtraBrands.push(String(meta['twitter:site']).replace(/^@/, ''));
        }
        const rawFeatured = meta['og:image'] || meta['twitter:image'] || data.image || null;
        featuredImage = Array.isArray(rawFeatured)
          ? (typeof rawFeatured[0] === 'string' ? rawFeatured[0] : null)
          : (typeof rawFeatured === 'string' ? rawFeatured : null);
      }
    } catch (e) {
      /** Fallback nếu Jina trả về text plain thay vì JSON */
      const lines = rawBody.split('\n');
      for (const line of lines) {
        if (line.startsWith('Title:')) {
          title = line.replace('Title:', '').trim();
          break;
        }
      }
    }

    const imgRegex = /!\[.*?\]\((https?:\/\/[^\s\)]+)\)/g;
    let m;
    while ((m = imgRegex.exec(text)) !== null) {
      if (!images.includes(m[1])) {
        images.push(m[1]);
      }
    }

    const isUnwantedCover = (u: string | null | undefined): boolean => {
      if (!u || typeof u !== 'string') return true;
      const lower = u.toLowerCase();
      return (
        lower.includes('collage') ||
        lower.includes('newspress-collage') ||
        lower.includes('video-player') ||
        lower.includes('player-overlay') ||
        lower.includes('header-banner') ||
        lower.includes('placeholder') ||
        lower.includes('default-image') ||
        lower.includes('logo') ||
        lower.includes('avatar')
      );
    };

    if (featuredImage && isUnwantedCover(featuredImage)) {
      featuredImage = null;
    }

    const filteredImages = images.filter(img => !isUnwantedCover(img));
    if (!featuredImage && filteredImages.length > 0) {
      featuredImage = filteredImages[0];
    }

    /** Clean markdown headers, audio player artifacts (00:00), ad text, and image markdown from text */
    const cleanContent = this.ztteam_cleanStoryContent(text);
    const cleanedTitle = this.ztteam_cleanCrawledTitle(title, {
      url,
      siteName: proxySiteName,
      extraBrandNames: proxyExtraBrands,
    });
    const finalTitle = cleanedTitle || this.ztteam_extractDomain(url);

    /** ZTTeam Gatekeeper: Kiểm duyệt nội dung từ proxy trước khi trả về */
    const validation = this.ztteam_validateStoryArticle(finalTitle, cleanContent, { url });
    if (!validation.isValid) {
      throw new HttpException(`Không phải bài viết hợp lệ (${validation.reason})`, HttpStatus.BAD_REQUEST);
    }

    /** ZTTeam: Chuẩn hóa HTML có chứa ảnh cho website đích */
    let cleanHtmlWithImages = cleanContent.split(/\n\s*\n/).map(p => `<p>${p.trim()}</p>`).join('\n');
    if (filteredImages.length > 0) {
      const imgTags = filteredImages.map(img => `<p><img src="${img}" alt="" /></p>`).join('\n');
      cleanHtmlWithImages = `${cleanHtmlWithImages}\n${imgTags}`;
    }

    return {
      title: finalTitle,
      image: featuredImage || (filteredImages.length > 0 ? filteredImages[0] : null),
      images: [...new Set(filteredImages)],
      content: cleanContent,
      contentHtml: cleanContent,
      cleanHtmlWithImages,
      excerpt: cleanContent.substring(0, 200),
      siteName: proxySiteName || this.ztteam_extractDomain(url),
      url,
    };
  }

  /**
   * ZTTeam: Làm sạch HTML bài viết nhưng giữ lại cấu trúc đoạn văn (<p>) và hình ảnh (<img>, <figure>)
   */
  ztteam_cleanHtmlKeepImages(rawHtml: string, baseUrl: string): string {
    if (!rawHtml) return '';
    try {
      const $ = cheerio.load(rawHtml);
      $(
        [
          'script', 'style', 'noscript', 'iframe', 'form', 'button', 'nav', 'header', 'footer',
          '.sharedaddy', '.ads', '[data-widget-id]', '.author-box', '.social-share', 'time', '.breadcrumbs',
          '.featured-image', '.featured-image__wrapper', '.nyp-video-player',
          '.connatix-outstream-video', '#connatix-outstream-video', '.video-player', '[class*="video-player"]',
          '[id*="jw-player"]', '[class*="jw-player"]', '.jwplayer', '#nyp-player-lcp-overlay', 'video',
          '.single__inline-module', '.inline-module', 'aside',
          '.ad-wrapper', '.ad-unit', '[id^="div-gpt-ad"]', '.commercial-unit',
          '.nyp-slideshow-modal-image__icon', '.nyp-slideshow-modal-image-counter',
          '.email-signup', '.newsletter-signup', '.see-also', '.read-next',
          '#comments', '.conversations-container',
          '.wp-block-nyp-editor-universal-promo', '.universal-promo__inner',
          '.comments-inline-cta', '.comments-cta',
          'hr.wp-block-separator', '.wp-block-separator'
        ].join(', ')
      ).remove();

      // Unwrap slideshow modal anchors around images
      $('a[data-slideshow-modal], a[aria-controls="nyp-slideshow-modal"]').each((_, el) => {
        $(el).replaceWith($(el).contents());
      });
      $('.nyp-slideshow-modal-image__wrapper').each((_, el) => {
        $(el).replaceWith($(el).contents());
      });
      $('figure.nyp-slideshow-modal-image').removeClass('nyp-slideshow-modal-image');

      // Loại bỏ triệt để các khối văn bản/heading/group kêu gọi tải app / newsletter / mạng xã hội
      const isPromoText = (txt: string) => {
        if (!txt) return false;
        const lower = txt.toLowerCase();
        return (
          lower.includes('california post app') ||
          lower.includes('download the california post app') ||
          lower.includes('california post news:') ||
          lower.includes('california post sports') ||
          lower.includes('california post opinion') ||
          lower.includes('california post newsletters') ||
          lower.includes('follow us on social, and subscribe to our newsletters') ||
          lower.includes('sign up here!') ||
          lower.includes('download here!') ||
          lower.includes('home delivery:') ||
          lower.includes('page six hollywood') ||
          lower.includes('see more of our coverage in your search results')
        );
      };

      // Xóa các leaf elements (h1-h6, p, li, a) chứa promo text
      $('h1, h2, h3, h4, h5, h6, p, li, a').each((_, el) => {
        const txt = $(el).text().trim();
        if (txt && isPromoText(txt)) {
          $(el).remove();
        }
      });

      // Xóa các wrapper group promo như .wp-block-group
      $('.wp-block-group, div').each((_, el) => {
        const $el = $(el);
        if ($el.hasClass('entry-content') || $el.hasClass('single__content') || $el.hasClass('article-content')) {
          return;
        }
        const txt = $el.text().trim();
        if (!txt || isPromoText(txt)) {
          $el.remove();
        }
      });

      $('img').each((_, el) => {
        let src = $(el).attr('src') || $(el).attr('data-src');
        const rawSrcset = $(el).attr('srcset') || $(el).attr('data-srcset');
        if ((!src || src.startsWith('data:')) && rawSrcset) {
          const parts = rawSrcset.split(',').map(s => s.trim().split(' ')[0]).filter(Boolean);
          if (parts.length > 0) {
            src = parts[parts.length - 1]; // Lấy ảnh độ phân giải cao nhất
          }
        }

        // Bỏ qua các ảnh base64 placeholder hoặc icon nhỏ
        if (src && !src.startsWith('data:')) {
          try {
            src = new URL(src, baseUrl).href;
            $(el).attr('src', src);
          } catch (e) {}
        } else {
          $(el).remove();
        }

        $(el).removeAttr('srcset').removeAttr('sizes').removeAttr('loading').removeAttr('data-src').removeAttr('data-srcset');
      });

      // Bỏ bất kỳ ảnh / figure nào đứng ở đầu bài viết (trước đoạn văn đầu tiên)
      const firstP = $('p').first();
      if (firstP.length) {
        firstP.prevAll('figure, img, div:has(img)').remove();
      }

      return $('body').html() || $.html();
    } catch {
      return rawHtml;
    }
  }

  /**
   * Clean story text: ensure 100% of main narrative is kept, while removing all ads,
   * audio player strings, timestamps, social sharing buttons, viral engagement callouts,
   * navigation links, and disclaimer blocks.
   */
  ztteam_cleanStoryContent(rawText: string): string {
    let text = rawText
      .replace(/^Title:.*?\n/m, '')
      .replace(/^URL Source:.*?\n/m, '')
      .replace(/^Markdown Content:\n/m, '')
      .replace(/div\[data-widget-id.*?\}\s*/gs, '')
      .replace(/\(function\(w,q\)[\s\S]*?\(window,["']_mgq["']\);?/g, '')
      .replace(/\{[^{}]*min-height:[^{}]*\}/g, '')
      .replace(/(?:00:00\s*)+/g, '')
      .replace(/(?:\b0?\d:\d{2}\s*)+/g, '') /** Strip loose timestamps like 0:00 */
      .replace(/!\[.*?\]\([^\s\)]+\)/g, '') /** Remove markdown images */
      /** Remove author box, breadcrumbs, reading time, and date patterns */
      .replace(/^(?:Stories|Home|thieponline)\s*$/gim, '')
      .replace(/^(?:Senior Correspondent|Staff Writer|Editor|Author|Contributor)\s*$/gim, '')
      .replace(/^\d+\s+min read\s*$/gim, '')
      .replace(/^\d+\s+(?:January|February|March|April|May|June|July|August|September|October|November|December),?\s+\d{4}\s*$/gim, '')
      /** Remove ad blocks, sponsored phrases, and cookie notices */
      .replace(/\[?(?:Advertisement|Sponsored Content|Promoted Stories|Related Stories|Share on Facebook|Share on Twitter|Pin it|Leave a Reply|Leave a comment|Cookie Policy|Accept Cookies)\]?/gi, '')
      /** Remove standalone social button words */
      .replace(/^(?:Facebook|Twitter|LinkedIn|Like|Comment|Share|Follow)\s*$/gim, '')
      /** Remove audio player strings */
      .replace(/(?:Audio Player|Listen to this story|Play audio|Pause audio)/gi, '')
      /** Remove video player overlay script artifacts */
      .replace(/\(function\(\)\s*\{\s*var\s*overlay[\s\S]*?\}\)\(\);?/g, '')
      /** Remove search result disclosure and related promo */
      .replace(/^See more of our coverage in your search results\.?\s*$/gim, '')
      .replace(/^Explore More[^\n]*$/gim, '')
      .replace(/Download (?:The )?California Post App[\s\S]*?(?:Sign up here!|Download here!|$)/gi, '')
      .replace(/Download (?:The )?[A-Za-z\s]+ App, follow us on social[\s\S]*?(?:Sign up here!|Download here!|$)/gi, '')
      .replace(/(?:California Post|New York Post|Page Six)\s+(?:News|Sports|Opinion|Newsletters|App)[\s\S]*?(?:Sign up here!|Download here!|\n\n|$)/gi, '')
      .replace(/(?:Sign up here!|Download here!|Home delivery:)[^\n]*/gi, '')
      .replace(/Page Six Hollywood:?[^\n]*/gi, '')
      /** Remove viral engagement spam callouts */
      .replace(/(?:The story is still unfolding[^\n]*|Type\s*["“']?YES["”']?[^\n]*|Comment\s*["“']?YES["”']?[^\n]*|Drop a\s*["“']?YES["”']?[^\n]*|Follow for part\s*\d+[^\n]*|Like and follow for part\s*\d+[^\n]*)/gi, '')
      /** Remove disclaimer at the very end if present */
      .replace(/Disclaimer:\s*This story is fictional[\s\S]*$/i, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    return text;
  }

  /**
   * Extract the opening Part 1 / Hook of the story for the Facebook Fanpage post.
   * Takes the first section (e.g. up to Part 2 or ~200-300 words) ending cleanly at a sentence.
   */
  ztteam_extractPart1Hook(content: string, maxChars: number = 1000): string {
    if (!content) return '';

    /** If the story is explicitly marked with Part 1 and Part 2 */
    const part2Match = content.match(/Part\s*2\s*[:\-]/i);
    if (part2Match && part2Match.index && part2Match.index > 100) {
      let part1 = content.substring(0, part2Match.index).trim();
      /** Remove the Part 1: heading from beginning if present */
      part1 = part1.replace(/^Part\s*1\s*[:\-]\s*/i, '').trim();
      if (part1.length <= 1500) {
        return part1;
      }
    }

    /** Otherwise take the first few paragraphs up to maxChars, ending at a sentence boundary */
    let trimmed = content.replace(/^Part\s*1\s*[:\-]\s*/i, '').trim();
    if (trimmed.length <= maxChars) {
      return trimmed;
    }

    const slice = trimmed.substring(0, maxChars);
    const lastPeriod = Math.max(slice.lastIndexOf('.'), slice.lastIndexOf('!'), slice.lastIndexOf('?'));
    if (lastPeriod > 200) {
      return slice.substring(0, lastPeriod + 1).trim();
    }

    return slice.trim() + '...';
  }

  /**
   * Extract Part 1 (Hook for Caption) and Part 2 (Continuation for First Comment)
   * Tách câu chuyện thành 2 phần: Part 1 cho caption bài đăng và Part 2 cho bình luận lồng nhau.
   */
  ztteam_extractStoryParts(
    content: string,
    maxPart1Chars: number = 900,
    maxPart2Chars: number = 700
  ): { part1: string; part2: string } {
    if (!content) return { part1: '', part2: '' };

    let cleaned = content.replace(/^Part\s*1\s*[:\-]\s*/i, '').trim();

    /** 1. Trường hợp bài viết có đánh dấu Part 1 và Part 2 rõ ràng */
    const part2Regex = /Part\s*2\s*[:\-]/i;
    const part2Match = cleaned.match(part2Regex);

    if (part2Match && part2Match.index && part2Match.index > 100) {
      let part1 = cleaned.substring(0, part2Match.index).trim();
      let remainder = cleaned.substring(part2Match.index).trim();

      /** Loại bỏ tiêu đề Part 2: ở đầu đoạn */
      remainder = remainder.replace(/^Part\s*2\s*[:\-]\s*/i, '').trim();

      /** Kiểm tra nếu có Part 3 để không lấy tràn sang Part 3 */
      const part3Match = remainder.match(/Part\s*3\s*[:\-]/i);
      let part2Raw = part3Match && part3Match.index ? remainder.substring(0, part3Match.index).trim() : remainder;

      /** Giới hạn Part 2 vừa đủ dài theo quy chuẩn Facebook, kết thúc trọn vẹn tại dấu câu */
      let part2 = part2Raw;
      if (part2.length > maxPart2Chars) {
        const slice = part2.substring(0, maxPart2Chars);
        const lastPeriod = Math.max(slice.lastIndexOf('.'), slice.lastIndexOf('!'), slice.lastIndexOf('?'));
        if (lastPeriod > 150) {
          part2 = slice.substring(0, lastPeriod + 1).trim();
        } else {
          part2 = slice.trim() + '...';
        }
      }

      return { part1, part2 };
    }

    /** 2. Trường hợp câu chuyện liền mạch không có chữ Part 1, Part 2 */
    let part1 = cleaned;
    let remainder = '';

    if (cleaned.length > maxPart1Chars) {
      const slice = cleaned.substring(0, maxPart1Chars);
      const lastPeriod = Math.max(slice.lastIndexOf('.'), slice.lastIndexOf('!'), slice.lastIndexOf('?'));
      if (lastPeriod > 200) {
        part1 = slice.substring(0, lastPeriod + 1).trim();
        remainder = cleaned.substring(lastPeriod + 1).trim();
      } else {
        part1 = slice.trim();
        remainder = cleaned.substring(maxPart1Chars).trim();
      }
    }

    let part2 = '';
    if (remainder) {
      if (remainder.length > maxPart2Chars) {
        const slice = remainder.substring(0, maxPart2Chars);
        const lastPeriod = Math.max(slice.lastIndexOf('.'), slice.lastIndexOf('!'), slice.lastIndexOf('?'));
        if (lastPeriod > 150) {
          part2 = slice.substring(0, lastPeriod + 1).trim();
        } else {
          part2 = slice.trim() + '...';
        }
      } else {
        part2 = remainder;
      }
    }

    return { part1, part2 };
  }

  async ztteam_fetchUrlData(url: string): Promise<ZTTeamFetchResult> {
    try {
      /** Basic validation */
      new URL(url);
    } catch {
      throw new HttpException("URL không hợp lệ", HttpStatus.BAD_REQUEST);
    }

    try {
      const html = await this.ztteam_fetchHtml(url);

      /** Check if Cloudflare anti-bot page returned */
      if (
        html.includes('Attention Required! | Cloudflare') ||
        html.includes('cf-wrapper') ||
        html.includes('Sorry, you have been blocked')
      ) {
        this.logger.warn(`Cloudflare block detected on ${url}. Switching to bypass proxy...`);
        return await this.ztteam_fetchViaBypassProxy(url);
      }

      const $ = cheerio.load(html);

      let image = this.ztteam_extractOgImage($);
      if (image && image.startsWith('data:')) {
        image = null;
      }
      const { siteName, extraBrandNames, jsonLdHeadline } = this.ztteam_extractBrandMetadata($);
      let { title, content, contentHtml, excerpt } = this.ztteam_parseReadability(
        html,
        url,
      );

      const cleanH1 = this.ztteam_extractArticleHeading($);
      const ogTitle = $('meta[property="og:title"]').attr('content')?.trim();
      const docTitle = $('title').first().text().trim();
      if (cleanH1 && cleanH1.length >= 10) {
        title = cleanH1;
      } else if (jsonLdHeadline && jsonLdHeadline.length >= 10) {
        title = jsonLdHeadline;
      } else if (ogTitle && ogTitle.length >= 10) {
        title = ogTitle;
      } else if ((!title || title.length < 10) && docTitle) {
        title = docTitle;
      }

      title = this.ztteam_cleanCrawledTitle(title, {
        url,
        siteName,
        extraBrandNames,
      });

      /** Ưu tiên các selector chứa bài viết chính xác, loại bỏ các wrapper ảnh/video ngoài lề */
      const customContentEl =
        $('.single__content.entry-content').length ? $('.single__content.entry-content') :
        ($('.entry-content:not(.featured-image)').length ? $('.entry-content:not(.featured-image)') :
        ($('.article-content').length ? $('.article-content') :
        ($('.entry-content').length ? $('.entry-content').last() :
        ($('div[itemprop="articleBody"]').length ? $('div[itemprop="articleBody"]') : null))));

      if (customContentEl) {
        contentHtml = this.ztteam_cleanHtmlKeepImages(customContentEl.html() || '', url);
      } else if (contentHtml) {
        contentHtml = this.ztteam_cleanHtmlKeepImages(contentHtml, url);
      } else {
        contentHtml = this.ztteam_cleanHtmlKeepImages(html, url);
      }

      const content$ = cheerio.load(contentHtml);
      const paragraphs: string[] = [];
      content$('p').each((_, p) => {
        const txt = content$(p).text().trim().replace(/\s+/g, ' ');
        if (txt && txt.length > 10) {
          paragraphs.push(txt);
        }
      });

      if (paragraphs.length >= 2) {
        content = paragraphs.join('\n\n');
      } else {
        content = content$.text().replace(/\t/g, ' ').replace(/[ ]{2,}/g, ' ').replace(/\. ([A-Z])/g, '.\n\n$1').trim();
      }
      content = this.ztteam_cleanStoryContent(content);

      let images: string[] = [];
      content$('img').each((_, el) => {
        let src = content$(el).attr('src');
        if (src && src.startsWith('http') && !src.startsWith('data:')) {
          images.push(src);
        }
      });

      const isUnwantedCover = (u: string | null | undefined): boolean => {
        if (!u) return true;
        const lower = u.toLowerCase();
        return (
          lower.includes('collage') ||
          lower.includes('newspress-collage') ||
          lower.includes('video-player') ||
          lower.includes('player-overlay') ||
          lower.includes('header-banner') ||
          lower.includes('placeholder') ||
          lower.includes('default-image') ||
          lower.includes('logo') ||
          lower.includes('avatar')
        );
      };

      if (image && isUnwantedCover(image)) {
        image = null;
      }

      images = images.filter(img => !isUnwantedCover(img));

      if (!image && images.length > 0) {
        image = images[0];
      }

      if (image) {
        const getBaseImg = (u: string) => {
          try {
            const urlObj = new URL(u);
            return urlObj.origin + urlObj.pathname.replace(/-\d+x\d+(?=\.[a-zA-Z0-9]+$)/, '');
          } catch(e) { return u; }
        };
        const baseOg = getBaseImg(image);
        images = images.filter(img => getBaseImg(img) !== baseOg);
      }

      /** ZTTeam Gatekeeper: Kiểm duyệt chất lượng tiêu đề và nội dung */
      const validation = this.ztteam_validateStoryArticle(title, content, { url });
      if (!validation.isValid) {
        throw new HttpException(`Không phải bài viết hợp lệ (${validation.reason})`, HttpStatus.BAD_REQUEST);
      }

      const cleanHtmlWithImages = contentHtml;

      return {
        title,
        image,
        images: [...new Set(images)],
        content,
        contentHtml,
        cleanHtmlWithImages,
        excerpt,
        siteName: siteName || this.ztteam_extractDomain(url),
        url,
      };
    } catch (directErr: any) {
      /** Nếu lỗi xuất phát từ việc vi phạm tiêu chuẩn bài viết (trang chuyên mục/rác), ném lỗi luôn, không gọi proxy */
      if (
        directErr instanceof HttpException &&
        directErr.getStatus() === HttpStatus.BAD_REQUEST &&
        directErr.message?.includes('Không phải bài viết hợp lệ')
      ) {
        throw directErr;
      }

      this.logger.warn(`Direct fetch failed for ${url} (${directErr.message}). Automatically switching to bypass proxy...`);
      return await this.ztteam_fetchViaBypassProxy(url);
    }
  }

  /**
   * Extract article links from a category or archive URL via Jina Proxy
   * when the source website is protected by Cloudflare or blocks Vietnam IPs.
   */
  async ztteam_extractArticleLinksViaProxy(categoryUrl: string): Promise<string[]> {
    this.logger.log(`Extracting article links via bypass proxy for category: ${categoryUrl}`);
    try {
      const proxyUrl = `https://r.jina.ai/${categoryUrl}`;
      const response = await this.ztteam_fetchWithTimeout(proxyUrl, {}, 25000);

      if (!response.ok) {
        throw new Error(`Proxy category fetch failed with status: ${response.status}`);
      }

      const text = await this.ztteam_readTextWithTimeout(response, 20000, proxyUrl);
      const baseDomain = this.ztteam_extractDomain(categoryUrl);
      const articleUrls = new Set<string>();

      /** Find all candidate URLs in markdown parentheses (supports both [title](url) and nested [![img](img_url) title](article_url)) */
      const urlRegex = /\((https?:\/\/[^\s\)]+)\)/g;
      let match;
      while ((match = urlRegex.exec(text)) !== null) {
        const linkHref = match[1];
        try {
          if (this.ztteam_isArticleUrl(linkHref, baseDomain)) {
            articleUrls.add(linkHref);
          }
        } catch (e) {
          /** Ignore invalid URLs */
        }
      }

      const results = Array.from(articleUrls);
      this.logger.log(`Found ${results.length} article links via bypass proxy on ${categoryUrl}`);
      return results;
    } catch (e: any) {
      this.logger.error(`Failed to extract article links via proxy: ${e.message}`);
      return [];
    }
  }

  /**
   * ZTTeam: Tải và lưu trữ ảnh gốc từ website nguồn vào ổ cứng VPS làm dự phòng an toàn
   */
  async ztteam_downloadAndSaveSourceImage(imageUrl: string, storyTitle: string): Promise<{ localPath: string; storageUrl: string }> {
    try {
      const storageDir = ztteam_getSourceOriginalsPath();
      if (!fs.existsSync(storageDir)) {
        fs.mkdirSync(storageDir, { recursive: true });
      }

      /** Xác định đuôi mở rộng của file ảnh */
      let ext = 'jpg';
      try {
        const u = new URL(imageUrl);
        const p = u.pathname.toLowerCase();
        if (p.endsWith('.png')) ext = 'png';
        else if (p.endsWith('.webp')) ext = 'webp';
        else if (p.endsWith('.jpeg')) ext = 'jpeg';
      } catch (e) {
        /** Mặc định là jpg */
      }

      const filename = `source_img_${Date.now()}_${Math.floor(Math.random() * 1000)}.${ext}`;
      const localPath = path.join(storageDir, filename);

      this.logger.log(`Downloading source original image for "${storyTitle}": ${imageUrl}`);

      let activeUrl = imageUrl;
      let response = await this.ztteam_fetchWithTimeout(imageUrl, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
          Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
        },
      }, 20000);

      if (!response.ok) {
        this.logger.warn(`Direct image download returned status ${response.status}. Retrying via proxy wsrv.nl...`);
        activeUrl = `https://wsrv.nl/?url=${encodeURIComponent(imageUrl)}`;
        response = await this.ztteam_fetchWithTimeout(activeUrl, {}, 25000);
      }

      if (!response.ok) {
        throw new Error(`HTTP error ${response.status} when downloading image`);
      }

      const buffer = await this.ztteam_readBufferWithTimeout(response, 20000, activeUrl);

      if (buffer.length < 1000) {
        throw new Error('Downloaded image file is too small or corrupted (< 1KB)');
      }

      fs.writeFileSync(localPath, buffer);

      const storageUrl = `/storage/images/source-originals/${filename}`;
      this.logger.log(`Successfully saved source original image: ${storageUrl} (${(buffer.length / 1024).toFixed(1)} KB)`);

      return {
        localPath,
        storageUrl,
      };
    } catch (err: any) {
      this.logger.error(`Failed to download and save source original image from ${imageUrl}: ${err.message}`);
      throw err;
    }
  }

  /**
   * ZTTeam: Phát hiện và trích xuất cấu trúc phân trang & Load More từ HTML của trang
   */
  ztteam_discoverPagination(html: string, pageUrl: string): ZTTeamPaginationDiscovery {
    const $ = cheerio.load(html);
    let nextPageUrl: string | null = null;
    const allPageUrls = new Set<string>();
    let wpRestApiEndpoint: string | null = null;
    let rssFeedUrl: string | null = null;
    let loadMoreData: any = null;

    try {
      const baseUrl = new URL(pageUrl);

      // 1. Phát hiện endpoint WP REST API từ thẻ link
      const wpApiLink = $('link[rel="https://api.w.org/"]').attr('href');
      if (wpApiLink) {
        wpRestApiEndpoint = new URL(wpApiLink, baseUrl.origin).href;
      }

      // 2. Phát hiện link RSS Feed từ thẻ link
      const rssLink =
        $('link[type="application/rss+xml"]').first().attr('href') ||
        $('link[type="application/atom+xml"]').first().attr('href');
      if (rssLink) {
        rssFeedUrl = new URL(rssLink, baseUrl.origin).href;
      }

      // 3. Link trang kế tiếp từ thẻ rel="next"
      const relNext = $('link[rel="next"]').attr('href') || $('a[rel="next"]').attr('href');
      if (relNext) {
        try {
          nextPageUrl = new URL(relNext, baseUrl.origin).href;
        } catch {}
      }

      // 4. Tìm link kế tiếp từ class pagination phổ biến
      const nextSelectors = [
        'a.next', 'a.next-page', 'a.page-numbers.next', '.pagination .next a',
        '.nav-links .next a', '.pager-next a', 'a[class*="pagination-next"]',
        'a[class*="next-page"]', 'a[class*="page-link-next"]', 'a[rel="next"]',
        'li.next a', '.pagination-next a', '.pagination__next a'
      ];
      if (!nextPageUrl) {
        for (const sel of nextSelectors) {
          const href = $(sel).attr('href');
          if (href && href !== '#' && !href.startsWith('javascript:')) {
            try {
              nextPageUrl = new URL(href, baseUrl.origin).href;
              break;
            } catch {}
          }
        }
      }

      // 5. Tìm link trang kế tiếp dựa trên văn bản hiển thị
      if (!nextPageUrl) {
        $('a').each((_, el) => {
          if (nextPageUrl) return;
          const text = $(el).text().trim().toLowerCase();
          const href = $(el).attr('href');
          if (!href || href === '#' || href.startsWith('javascript:')) return;

          if (
            text === 'next' ||
            text === 'next page' ||
            text === 'older posts' ||
            text === 'older' ||
            text === 'trang sau' ||
            text === 'trang tiếp' ||
            text === 'tiếp theo' ||
            text === 'tiếp' ||
            text === '»' ||
            text === '›' ||
            text === '>'
          ) {
            try {
              nextPageUrl = new URL(href, baseUrl.origin).href;
            } catch {}
          }
        });
      }

      // 6. Thu thập toàn bộ các link trang cụ thể từ container phân trang
      const paginationContainerSelectors = [
        '.pagination a', '.page-numbers a', 'a.page-numbers',
        '.nav-links a', '.pager a', '.wp-pagenavi a',
        '[class*="pagination"] a', '[class*="pagenavi"] a', '[class*="page-nav"] a',
        'nav[aria-label*="pagination" i] a', 'nav[aria-label*="page" i] a'
      ];

      $(paginationContainerSelectors.join(', ')).each((_, el) => {
        const href = $(el).attr('href');
        if (!href || href === '#' || href.startsWith('javascript:')) return;
        try {
          const resolved = new URL(href, baseUrl.origin).href;
          if (
            resolved.includes(baseUrl.hostname) &&
            (resolved.includes('/page/') ||
              resolved.includes('page=') ||
              resolved.includes('paged=') ||
              resolved.includes('/p/') ||
              resolved.includes('page-'))
          ) {
            allPageUrls.add(resolved);
          }
        } catch {}
      });

      // 7. Nhận diện nút "Load More" hoặc trigger AJAX
      const loadMoreSelectors = [
        'button[class*="load-more"]', 'a[class*="load-more"]',
        'button[id*="load-more"]', 'a[id*="load-more"]',
        'button[class*="loadmore"]', 'a[class*="loadmore"]',
        '[data-loadmore]', '.btn-load-more', '.load-more-posts',
        '[data-action*="load_more"]', '[data-action*="loadmore"]'
      ];

      for (const sel of loadMoreSelectors) {
        const btn = $(sel).first();
        if (btn.length > 0) {
          const dataUrl = btn.attr('data-url') || btn.attr('data-endpoint') || btn.attr('href');
          const dataAction = btn.attr('data-action');
          const dataPage = btn.attr('data-page') || btn.attr('data-paged');
          const dataMaxPage = btn.attr('data-max-page') || btn.attr('data-total-pages');
          const dataQuery = btn.attr('data-query');

          loadMoreData = {
            url: dataUrl && !dataUrl.startsWith('#') && !dataUrl.startsWith('javascript:')
              ? new URL(dataUrl, baseUrl.origin).href
              : undefined,
            action: dataAction || undefined,
            page: dataPage ? parseInt(dataPage, 10) : undefined,
            maxPage: dataMaxPage ? parseInt(dataMaxPage, 10) : undefined,
            query: dataQuery || undefined,
          };
          break;
        }
      }

      // Kiểm tra script nội dòng xem có admin-ajax.php không
      if (!loadMoreData) {
        $('script').each((_, el) => {
          const scriptText = $(el).html() || '';
          if (scriptText.includes('admin-ajax.php')) {
            const m = scriptText.match(/["']([^"']*admin-ajax\.php[^"']*)["']/);
            if (m && m[1]) {
              try {
                const ajaxUrl = new URL(m[1].replace(/\\/g, ''), baseUrl.origin).href;
                loadMoreData = { ajaxUrl };
              } catch {}
            }
          }
        });
      }
    } catch (err: any) {
      this.logger.warn(`Lỗi khi phân tích phân trang tại ${pageUrl}: ${err.message}`);
    }

    return {
      nextPageUrl,
      allPageUrls: Array.from(allPageUrls),
      loadMoreData,
      wpRestApiEndpoint,
      rssFeedUrl,
    };
  }

  /**
   * ZTTeam: Bóc tách toàn bộ link bài viết chuẩn từ mã HTML của một trang
   * Không giới hạn 15 bài, giữ nguyên toàn bộ bài viết hợp lệ tìm thấy
   */
  ztteam_extractArticleLinksFromHtml(html: string, pageUrl: string): string[] {
    const $ = cheerio.load(html);
    const baseUrl = new URL(pageUrl);
    const extractedSet = new Set<string>();

    // Loại bỏ các thành phần rác không chứa bài viết
    $('header, footer, nav, aside, .sidebar, .widget, .menu, #menu, .nav-menu, .navigation, .comment-respond, .comments, .site-header, .site-footer, .top-bar, .sub-menu, .dropdown-menu, .breadcrumb, .breadcrumbs, .related-posts, .author-box').remove();

    // Nhóm 1: Các thẻ link trong bài viết, tiêu đề bài viết và ảnh đại diện
    const primarySelectors = [
      'article a[href]',
      'h1 a[href]', 'h2 a[href]', 'h3 a[href]', 'h4 a[href]',
      '.entry-title a[href]', '.post-title a[href]', '.card-title a[href]', '.story-card a[href]',
      '.article-card a[href]', '.post-item a[href]', '.blog-post a[href]', '.story-item a[href]',
      '.item-title a[href]', '.story-link a[href]', 'a.story-link', 'a.post-link', 'a.entry-link',
      '.entry-image a[href]', '.post-thumbnail a[href]', '.featured-image a[href]', '.card-img a[href]',
      '.card a[href]', '.item a[href]'
    ];

    $(primarySelectors.join(', ')).each((_, el) => {
      let href = $(el).attr('href');
      if (!href || href === '#' || href.startsWith('javascript:') || href.startsWith('mailto:') || href.startsWith('tel:')) return;
      try {
        const fullUrl = new URL(href, baseUrl.origin).href;
        const cleanUrl = fullUrl.split('#')[0];
        if (this.ztteam_isArticleUrl(cleanUrl, baseUrl.hostname)) {
          extractedSet.add(cleanUrl);
        }
      } catch {}
    });

    // Nhóm 2: Quét toàn bộ link trong vùng nội dung chính nếu chưa tìm đủ
    const containerSelectors = [
      'main a[href]', '#content a[href]', '.content a[href]', '#main a[href]',
      '.main-content a[href]', '.site-content a[href]', '.posts a[href]',
      '.articles a[href]', '.stories a[href]', '.archive-posts a[href]',
      'body a[href]'
    ];

    for (const sel of containerSelectors) {
      if (extractedSet.size >= 80) break;
      $(sel).each((_, el) => {
        let href = $(el).attr('href');
        if (!href || href === '#' || href.startsWith('javascript:') || href.startsWith('mailto:') || href.startsWith('tel:')) return;
        try {
          const fullUrl = new URL(href, baseUrl.origin).href;
          const cleanUrl = fullUrl.split('#')[0];
          if (this.ztteam_isArticleUrl(cleanUrl, baseUrl.hostname)) {
            extractedSet.add(cleanUrl);
          }
        } catch {}
      });
    }

    return Array.from(extractedSet);
  }

  /**
   * ZTTeam: Lấy danh sách link bài viết từ WordPress REST API (sạch, chuẩn và cực nhanh)
   */
  async ztteam_fetchWpRestApiPosts(siteUrl: string, pageNum: number = 1, perPage: number = 20): Promise<{ articles: string[]; postTitles?: Record<string, string>; totalPages: number } | null> {
    try {
      const u = new URL(siteUrl);
      const endpoint = `${u.origin}/wp-json/wp/v2/posts?page=${pageNum}&per_page=${perPage}&_fields=id,link,title`;
      this.logger.log(`[WP REST API] Đang lấy bài viết: ${endpoint}`);

      const response = await this.ztteam_fetchWithTimeout(endpoint, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
          Accept: 'application/json',
        },
      }, 15000);

      if (!response.ok) {
        return null;
      }

      const totalPagesHeader = response.headers.get('x-wp-totalpages');
      const totalPages = totalPagesHeader ? parseInt(totalPagesHeader, 10) : 1;

      const posts = await this.ztteam_readJsonWithTimeout(response, 15000, endpoint);
      if (!Array.isArray(posts) || posts.length === 0) {
        return { articles: [], postTitles: {}, totalPages };
      }

      const articles: string[] = [];
      const postTitles: Record<string, string> = {};
      for (const p of posts) {
        if (p.link) {
          articles.push(p.link);
          if (p.title?.rendered) {
            postTitles[p.link] = this.ztteam_cleanCrawledTitle(p.title.rendered, { url: p.link });
          }
        }
      }

      return { articles, postTitles, totalPages };
    } catch {
      return null;
    }
  }

  /**
   * ZTTeam: Lấy danh sách link bài viết từ nguồn RSS Feed qua từng trang
   */
  async ztteam_fetchRssArticles(feedUrl: string, pageNum: number = 1): Promise<string[]> {
    const articleUrls = new Set<string>();
    const baseUrl = new URL(feedUrl);

    let targetUrl = feedUrl;
    if (pageNum > 1) {
      if (feedUrl.includes('?')) {
        targetUrl = `${feedUrl}&paged=${pageNum}`;
      } else {
        targetUrl = `${feedUrl.replace(/\/+$/, '')}/?paged=${pageNum}`;
      }
    }

    try {
      this.logger.log(`[RSS Feed] Đang bóc tách feed: ${targetUrl} (Trang ${pageNum})`);
      const feed = await this.ztteam_withTimeout(
        this.rssParser.parseURL(targetUrl),
        15000,
        `rss.parseURL ${targetUrl}`
      );
      if (feed && feed.items && feed.items.length > 0) {
        for (const item of feed.items) {
          if (item.link) {
            const cleanUrl = item.link.split('#')[0].trim();
            if (this.ztteam_isArticleUrl(cleanUrl, baseUrl.hostname)) {
              articleUrls.add(cleanUrl);
            }
          }
        }
      }
    } catch (directErr: any) {
      this.logger.warn(`Lỗi lấy RSS trực tiếp từ ${targetUrl}: ${directErr.message}`);
      try {
        const altUrl = pageNum > 1 ? `${feedUrl.replace(/\/+$/, '')}/feed/?paged=${pageNum}` : feedUrl;
        const xml = await this.ztteam_fetchHtml(altUrl);
        const parsedFeed = await this.ztteam_withTimeout(
          this.rssParser.parseString(xml),
          10000,
          `rss.parseString ${altUrl}`
        );
        if (parsedFeed && parsedFeed.items) {
          for (const item of parsedFeed.items) {
            if (item.link) {
              const cleanUrl = item.link.split('#')[0].trim();
              if (this.ztteam_isArticleUrl(cleanUrl, baseUrl.hostname)) {
                articleUrls.add(cleanUrl);
              }
            }
          }
        }
      } catch (xmlErr: any) {
        this.logger.debug(`Bóc tách RSS fallback không thành công: ${xmlErr.message}`);
      }
    }

    return Array.from(articleUrls);
  }

  /**
   * ZTTeam: Kích hoạt gọi endpoint Load More AJAX của theme WordPress
   */
  async ztteam_fetchLoadMoreAjaxArticles(loadMoreData: any, baseUrl: string, pageNum: number): Promise<string[]> {
    try {
      const ajaxUrl = loadMoreData.ajaxUrl || `${new URL(baseUrl).origin}/wp-admin/admin-ajax.php`;
      const action = loadMoreData.action || 'load_more_posts';

      const params = new URLSearchParams();
      params.append('action', action);
      params.append('page', String(pageNum));
      params.append('paged', String(pageNum));
      if (loadMoreData.query) {
        params.append(
          'query',
          typeof loadMoreData.query === 'string' ? loadMoreData.query : JSON.stringify(loadMoreData.query)
        );
      }

      this.logger.log(`[Load More AJAX] Gọi endpoint: ${ajaxUrl} trang ${pageNum} với action=${action}`);
      const response = await this.ztteam_fetchWithTimeout(ajaxUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        },
        body: params.toString(),
      }, 15000);

      if (!response.ok) return [];

      const rawText = await this.ztteam_readTextWithTimeout(response, 15000, ajaxUrl);
      let htmlToParse = rawText;
      try {
        const json = JSON.parse(rawText);
        htmlToParse = json.content || json.data || json.html || rawText;
      } catch {}

      return this.ztteam_extractArticleLinksFromHtml(htmlToParse, baseUrl);
    } catch (e: any) {
      this.logger.debug(`Load More AJAX request thất bại: ${e.message}`);
      return [];
    }
  }

  /**
   * ZTTeam: Tạo danh sách các ứng viên URL phân trang linh hoạt (hỗ trợ WordPress, CMS query param, path permalink)
   */
  ztteam_generateCandidatePageUrls(sourceUrl: string, pageNum: number): string[] {
    if (pageNum <= 1) return [sourceUrl];
    const candidates: string[] = [];

    try {
      const urlObj = new URL(sourceUrl);
      const origin = urlObj.origin;
      const pathname = urlObj.pathname;
      const search = urlObj.search;
      const cleanPath = pathname.replace(/\/+$/, '');

      // Mẫu 1: URL nguồn đã có sẵn tham số page= hoặc paged= -> Tăng số trang
      if (/[?&](?:page|paged)=(\d+)/i.test(sourceUrl)) {
        candidates.push(sourceUrl.replace(/([?&](?:page|paged)=)\d+/i, `$1${pageNum}`));
      }

      // Mẫu 2: Permalink dạng WordPress /page/N/
      if (/\/page\/\d+\/?$/i.test(pathname)) {
        candidates.push(`${origin}${pathname.replace(/\/page\/\d+\/?$/i, `/page/${pageNum}/`)}${search}`);
      } else {
        candidates.push(`${origin}${cleanPath}/page/${pageNum}/${search}`);
      }

      // Mẫu 3: Query parameter ?paged=N hoặc &paged=N
      if (search) {
        const searchParams = new URLSearchParams(search);
        searchParams.set('paged', String(pageNum));
        candidates.push(`${origin}${pathname}?${searchParams.toString()}`);
        searchParams.delete('paged');
        searchParams.set('page', String(pageNum));
        candidates.push(`${origin}${pathname}?${searchParams.toString()}`);
      } else {
        candidates.push(`${origin}${pathname}?paged=${pageNum}`);
        candidates.push(`${origin}${pathname}?page=${pageNum}`);
      }

      // Mẫu 4: Không có dấu gạch chéo cuối /page/N
      candidates.push(`${origin}${cleanPath}/page/${pageNum}${search}`);

      // Mẫu 5: /p/N/ hoặc /page-N/
      candidates.push(`${origin}${cleanPath}/p/${pageNum}/${search}`);
      candidates.push(`${origin}${cleanPath}/page-${pageNum}/${search}`);
    } catch {
      candidates.push(sourceUrl);
    }

    return Array.from(new Set(candidates));
  }
}

