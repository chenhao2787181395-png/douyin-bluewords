/**
 * 深度爬取：模拟手机打开抖音视频，提取真实蓝词
 * 重点：评论区搜索引导词、蓝色高亮词
 */
import { chromium } from 'playwright';

const SHARE_URL = process.argv[2] || 'https://v.douyin.com/-PBN5QnokWA/';

(async () => {
  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
    viewport: { width: 393, height: 852 },
    deviceScaleFactor: 3,
    locale: 'zh-CN',
  });

  const page = await context.newPage();

  // Listen for API responses that might contain blue word data
  const apiResponses = [];
  page.on('response', async (response) => {
    const url = response.url();
    if (url.includes('aweme') || url.includes('iteminfo') || url.includes('detail') || url.includes('search')) {
      try {
        const json = await response.json();
        apiResponses.push({ url, data: json });
      } catch {}
    }
  });

  console.log('📱 正在打开:', SHARE_URL);
  await page.goto(SHARE_URL, { waitUntil: 'networkidle', timeout: 30000 });
  await page.waitForTimeout(3000);

  // 最终 URL
  console.log('最终 URL:', page.url());

  // ─── 提取页面中所有搜索/蓝词相关元素 ───
  const extracted = await page.evaluate(() => {
    const result = {
      title: document.title?.replace(/[\s-]*抖音[\s-]*$/, '').trim() || '',
      metaDescription: '',
      // 所有包含 # 的文字
      hashtagElements: [],
      // 蓝色文字元素
      blueElements: [],
      // 可点击的搜索引导文字
      searchGuideElements: [],
      // 评论区相关
      commentElements: [],
      // 搜索栏相关
      searchBarElements: [],
      // 所有链接（用于找搜索链接）
      allLinks: [],
    };

    // Meta description
    const metaDesc = document.querySelector('meta[name="description"]');
    if (metaDesc) result.metaDescription = metaDesc.getAttribute('content') || '';

    // 遍历所有元素
    const all = document.querySelectorAll('*');
    all.forEach((el) => {
      const style = window.getComputedStyle(el);
      const color = style.color;
      const text = (el.textContent || '').trim();
      const tag = el.tagName.toLowerCase();
      const cls = el.className?.toString?.() || '';
      const href = el.getAttribute('href') || '';

      // 蓝色文字
      if (color && text && text.length >= 2 && text.length <= 30) {
        const rgb = color.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
        if (rgb) {
          const r = parseInt(rgb[1]), g = parseInt(rgb[2]), b = parseInt(rgb[3]);
          // 蓝色: b > 200 and b > r and b > g (确保蓝色通道主导)
          if (b > 200 && b > r + 30 && b > g + 30) {
            result.blueElements.push({ text, color, tag, cls: cls.substring(0, 80) });
          }
        }
      }

      // 包含 #hashtag 的元素
      if (text.includes('#') && text.length < 200 && tag === 'span') {
        result.hashtagElements.push({ text: text.substring(0, 100), cls: cls.substring(0, 80) });
      }

      // 搜索引导文字（class 中包含 search/keyword/guide 的）
      if (cls.includes('search') || cls.includes('keyword') || cls.includes('guide') || cls.includes('topic')) {
        if (text && text.length >= 2 && text.length <= 30) {
          result.searchGuideElements.push({ text, cls: cls.substring(0, 100) });
        }
      }

      // 评论区元素
      if (cls.includes('comment') || cls.includes('reply') || cls.includes('message')) {
        if (text && text.length >= 2 && text.length <= 50) {
          result.commentElements.push({ text, cls: cls.substring(0, 100) });
        }
      }

      // 搜索栏相关
      if (cls.includes('search-bar') || cls.includes('searchbar') || cls.includes('SearchBar')) {
        if (text && text.length >= 2 && text.length <= 50) {
          result.searchBarElements.push({ text, cls: cls.substring(0, 100) });
        }
      }

      // 链接
      if (href && (href.includes('search') || href.includes('keyword') || href.includes('topic'))) {
        result.allLinks.push({ text, href: href.substring(0, 200) });
      }
    });

    return result;
  });

  // ─── 输出结果 ───
  console.log('\n═══════════════════════════════════════════');
  console.log('  📝 页面基本信息');
  console.log('═══════════════════════════════════════════');
  console.log('标题:', extracted.title);
  console.log('描述:', extracted.metaDescription.substring(0, 150));

  console.log('\n═══════════════════════════════════════════');
  console.log('  🔵 蓝色高亮文字 (候选蓝词)');
  console.log('═══════════════════════════════════════════');
  const blueSet = new Set();
  extracted.blueElements.forEach((b) => {
    if (!blueSet.has(b.text)) {
      blueSet.add(b.text);
      console.log(`  🔹 "${b.text}"  color=${b.color}`);
    }
  });

  console.log('\n═══════════════════════════════════════════');
  console.log('  🏷️ 话题标签元素');
  console.log('═══════════════════════════════════════════');
  extracted.hashtagElements.slice(0, 10).forEach((h) => {
    console.log(`  # ${h.text}`);
  });

  console.log('\n═══════════════════════════════════════════');
  console.log('  🔍 搜索引导文字');
  console.log('═══════════════════════════════════════════');
  extracted.searchGuideElements.slice(0, 15).forEach((s) => {
    console.log(`  🔎 "${s.text}" (${s.cls})`);
  });

  console.log('\n═══════════════════════════════════════════');
  console.log('  💬 评论区元素');
  console.log('═══════════════════════════════════════════');
  extracted.commentElements.slice(0, 10).forEach((c) => {
    console.log(`  💬 "${c.text}"`);
  });

  console.log('\n═══════════════════════════════════════════');
  console.log('  🔗 搜索链接');
  console.log('═══════════════════════════════════════════');
  extracted.allLinks.slice(0, 10).forEach((l) => {
    console.log(`  🔗 "${l.text}" → ${l.href}`);
  });

  // ─── API 响应分析 ───
  console.log('\n═══════════════════════════════════════════');
  console.log('  📡 捕获的 API 响应');
  console.log('═══════════════════════════════════════════');
  for (const resp of apiResponses) {
    console.log(`\n  URL: ${resp.url}`);
    const data = resp.data;
    // 搜索蓝词相关字段
    const findBlueWords = (obj, depth = 0) => {
      if (depth > 5 || !obj || typeof obj !== 'object') return;
      for (const key of Object.keys(obj)) {
        if (key.includes('search') || key.includes('anchor') || key.includes('challenge') ||
            key.includes('keyword') || key.includes('blue') || key.includes('topic') ||
            key.includes('text_extra') || key.includes('sug')) {
          const val = typeof obj[key] === 'string' ? obj[key].substring(0, 200) : JSON.stringify(obj[key]).substring(0, 300);
          console.log(`    🔑 ${key}: ${val}`);
        }
        if (typeof obj[key] === 'object') findBlueWords(obj[key], depth + 1);
      }
    };
    findBlueWords(data);
  }

  await page.screenshot({ path: '/tmp/douyin_deep.png', fullPage: true });
  console.log('\n截图: /tmp/douyin_deep.png');

  await browser.close();
})();
