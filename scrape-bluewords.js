/**
 * 使用 Playwright 模拟手机打开抖音视频页面，提取真正的蓝词
 * 蓝词在抖音中表现为：
 *   1. 视频标题/描述中高亮为蓝色的可点击搜索词
 *   2. 评论区中蓝色高亮的搜索引导词
 * 用法: node scrape-bluewords.js <douyin_url>
 */

import { chromium } from 'playwright';

const VIDEO_URL = process.argv[2];
if (!VIDEO_URL) {
  console.log('用法: node scrape-bluewords.js <抖音视频链接>');
  process.exit(1);
}

// 短链接先转换为长链接
let targetUrl = VIDEO_URL;
if (targetUrl.includes('v.douyin.com')) {
  console.log('检测到短链接，先重定向...');
}

(async () => {
  const browser = await chromium.launch({
    headless: false,  // 设为 true 则无头模式
    args: [
      '--disable-blink-features=AutomationControlled',
      '--disable-features=IsolateOrigins,site-per-process',
    ],
  });

  const context = await browser.newContext({
    // 模拟 iPhone 14 Pro
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
    viewport: { width: 393, height: 852 },
    deviceScaleFactor: 3,
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    // 绕过一些自动化检测
    bypassCSP: true,
  });

  // 注入反检测脚本
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => false });
    // 覆盖 chrome 检测
    window.chrome = { runtime: {} };
    // 覆盖权限检测
    const originalQuery = window.navigator.permissions.query;
    window.navigator.permissions.query = (parameters) =>
      parameters.name === 'notifications'
        ? Promise.resolve({ state: Notification.permission })
        : originalQuery(parameters);
  });

  const page = await context.newPage();

  // 拦截不必要的资源加速加载
  await page.route('**/*', (route) => {
    const type = route.request().resourceType();
    if (['image', 'font', 'media'].includes(type)) {
      // 放行图片（截图需要），但拦截视频和字体
      if (type === 'media' || type === 'font') {
        route.abort();
        return;
      }
    }
    route.continue();
  });

  console.log(`\n📱 正在打开: ${targetUrl}\n`);

  try {
    // 先尝试用短链接
    await page.goto(targetUrl, {
      waitUntil: 'domcontentloaded',
      timeout: 30000,
    });

    // 等待页面渲染（抖音是 SPA，需要等 JS 执行）
    console.log('⏳ 等待页面渲染...');
    await page.waitForTimeout(5000);

    // 获取最终 URL（短链接重定向后）
    const finalUrl = page.url();
    console.log('最终 URL:', finalUrl);

    // ─── 方法1: 提取页面中所有可能的蓝词文本 ───

    // 抖音蓝词在 DOM 中可能的表现形式：
    // - 标题/描述区域中带有 search-result 或类似 class 的 span
    // - 蓝色高亮文字（通过 color 样式识别）
    // - 带有 href 指向搜索结果页的链接

    const pageContent = await page.content();

    // 保存页面源码用于分析
    const fs = await import('fs');
    fs.writeFileSync('/tmp/douyin_rendered.html', pageContent);

    // ─── 提取标题 ───
    let title = '';
    // 尝试多种选择器
    const titleSelectors = [
      '[data-e2e="video-title"]',
      '.video-info-title',
      '.xgplayer-detail-title',
      'h1',
      '[class*="title"]',
    ];
    for (const sel of titleSelectors) {
      try {
        const el = await page.$(sel);
        if (el) {
          title = await el.textContent();
          if (title && title.trim()) break;
        }
      } catch {}
    }

    if (!title) {
      title = await page.title();
      title = title.replace(/[\s-]*抖音[\s-]*$/, '').trim();
    }
    console.log('\n📝 页面标题:', title);

    // ─── 提取所有蓝色/可点击的搜索关键词 ───

    console.log('\n🔍 正在提取蓝词...\n');

    // 在页面中执行 JS 来提取蓝词
    const blueWordsData = await page.evaluate(() => {
      const results = {
        blueLinks: [],       // 蓝色链接文字
        searchLinks: [],     // 指向搜索的链接
        hashtags: [],        // 话题标签
        blueTexts: [],       // 所有蓝色文字
        commentBlueWords: [], // 评论区蓝词
      };

      // 1. 查找所有链接，特别是以蓝色显示的
      const allLinks = document.querySelectorAll('a');
      allLinks.forEach((a) => {
        const text = a.textContent.trim();
        const href = a.href || '';
        const style = window.getComputedStyle(a);
        const color = style.color;

        // 检查是否为蓝色 (rgb blue values)
        const isBlue =
          color.includes('rgb(21,') ||
          color.includes('rgb(22,') ||
          color.includes('rgb(23,') ||
          color.includes('#153') ||
          color.includes('#163') ||
          color.includes('rgb(24,') ||
          color.match(/rgb\(\s*\d+\s*,\s*\d+\s*,\s*2[3-5]\d/);  // blue channel > 230

        if (isBlue && text && text.length >= 2 && text.length <= 20) {
          results.blueLinks.push({ text, href, color });
        }

        // 检查是否指向搜索
        if (href.includes('/search/') || href.includes('keyword')) {
          results.searchLinks.push({ text, href });
        }
      });

      // 2. 查找所有蓝色文字 span（不一定是链接）
      const allSpans = document.querySelectorAll('span');
      allSpans.forEach((span) => {
        const text = span.textContent.trim();
        const style = window.getComputedStyle(span);
        const color = style.color;

        // 检测蓝色文字
        if (
          color.match(/rgb\(\s*\d+\s*,\s*\d+\s*,\s*2[3-5]\d/) &&
          text &&
          text.length >= 2 &&
          text.length <= 15
        ) {
          results.blueTexts.push({ text, color, tag: span.tagName });
        }

        // 检查是否有点击事件或 cursor:pointer
        const cursor = style.cursor;
        if (cursor === 'pointer' && text.length >= 2) {
          const parent = span.closest('[class*="search"], [class*="keyword"], [class*="tag"]');
          if (parent) {
            results.blueTexts.push({ text, color, tag: 'clickable-span' });
          }
        }
      });

      // 3. 查找话题标签
      const hashPattern = /#([一-龥\w一-鿿]+)/g;
      const bodyText = document.body.textContent || '';
      let match;
      while ((match = hashPattern.exec(bodyText)) !== null) {
        if (!results.hashtags.find(h => h === match[1])) {
          results.hashtags.push(match[1]);
        }
      }

      // 4. 检查是否有特定 class 的元素（抖音的可能类名）
      const searchRelatedClasses = [
        '[class*="search"]',
        '[class*="keyword"]',
        '[class*="tag"]',
        '[class*="topic"]',
        '[class*="hashtag"]',
        '[class*="blue"]',
        '[class*="link"]',
        '[data-e2e*="search"]',
        '[data-e2e*="keyword"]',
      ];

      searchRelatedClasses.forEach((sel) => {
        try {
          const els = document.querySelectorAll(sel);
          els.forEach((el) => {
            const text = el.textContent.trim();
            if (text && text.length >= 2 && text.length <= 15) {
              const style = window.getComputedStyle(el);
              const color = style.color;
              if (color.match(/rgb\(\s*\d+\s*,\s*\d+\s*,\s*2[3-5]\d/)) {
                results.commentBlueWords.push({ text, selector: sel, color });
              }
            }
          });
        } catch {}
      });

      return results;
    });

    // ─── 输出结果 ───

    console.log('═══════════════════════════════════════');
    console.log('  🔵 蓝词提取结果');
    console.log('═══════════════════════════════════════\n');

    // 合并所有找到的蓝词
    const allCandidateBlueWords = new Set();

    // 优先级1: 蓝色链接文字
    if (blueWordsData.blueLinks.length > 0) {
      console.log('【蓝色链接文字】(高置信度蓝词)');
      blueWordsData.blueLinks.forEach((b) => {
        console.log(`  🔗 "${b.text}" → ${b.href}`);
        allCandidateBlueWords.add(b.text);
      });
      console.log();
    }

    // 优先级2: 搜索链接
    if (blueWordsData.searchLinks.length > 0) {
      console.log('【搜索链接文字】');
      blueWordsData.searchLinks.forEach((b) => {
        console.log(`  🔍 "${b.text}" → ${b.href}`);
        allCandidateBlueWords.add(b.text);
      });
      console.log();
    }

    // 优先级3: 评论区的蓝色文字
    if (blueWordsData.commentBlueWords.length > 0) {
      console.log('【评论区蓝色文字】');
      blueWordsData.commentBlueWords.forEach((b) => {
        console.log(`  💬 "${b.text}" (${b.selector})`);
        allCandidateBlueWords.add(b.text);
      });
      console.log();
    }

    // 优先级4: 其他蓝色文字
    if (blueWordsData.blueTexts.length > 0) {
      console.log('【其他蓝色文字】');
      const filtered = blueWordsData.blueTexts.filter(
        (b) => !allCandidateBlueWords.has(b.text)
      );
      filtered.slice(0, 15).forEach((b) => {
        console.log(`  📌 "${b.text}" (${b.color})`);
        allCandidateBlueWords.add(b.text);
      });
      console.log();
    }

    // 话题标签
    if (blueWordsData.hashtags.length > 0) {
      console.log('【话题标签】');
      blueWordsData.hashtags.forEach((h) => {
        console.log(`  # ${h}`);
        allCandidateBlueWords.add(h);
      });
      console.log();
    }

    // ─── 最终汇总 ───
    console.log('═══════════════════════════════════════');
    console.log('  ✅ 最终蓝词汇总');
    console.log('═══════════════════════════════════════');

    const finalBlueWords = [...allCandidateBlueWords].filter(
      (w) => w.length >= 2 && w.length <= 15 && !/^\d+$/.test(w)
    );

    console.log(finalBlueWords.map((w) => `  🔵 ${w}`).join('\n'));
    console.log(`\n共 ${finalBlueWords.length} 个蓝词`);
    console.log(`页面源码已保存到: /tmp/douyin_rendered.html`);

    // 截图
    await page.screenshot({ path: '/tmp/douyin_screenshot.png', fullPage: false });
    console.log('截图已保存到: /tmp/douyin_screenshot.png');

  } catch (err) {
    console.error('❌ 页面加载失败:', err.message);
  }

  await browser.close();
})();
