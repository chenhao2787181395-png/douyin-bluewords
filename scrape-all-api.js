/**
 * 捕获抖音分享页加载时的所有 API 响应，寻找蓝词数据
 */
import { chromium } from 'playwright';
import { writeFileSync } from 'fs';

const SHARE_URL = 'https://v.douyin.com/-PBN5QnokWA/';

(async () => {
  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
    viewport: { width: 393, height: 852 },
    locale: 'zh-CN',
  });

  const page = await context.newPage();

  // 捕获所有 XHR/Fetch 响应
  const allResponses = [];
  page.on('response', async (resp) => {
    const url = resp.url();
    const ct = resp.headers()['content-type'] || '';
    // 只捕获 API 响应
    if (ct.includes('json') || url.includes('aweme') || url.includes('api') || url.includes('iteminfo') || url.includes('detail') || url.includes('post') || url.includes('comment')) {
      try {
        const json = await resp.json();
        allResponses.push({ url, data: json });
      } catch {}
    }
  });

  console.log('📱 加载页面...');
  await page.goto(SHARE_URL, { waitUntil: 'networkidle', timeout: 30000 });
  await page.waitForTimeout(5000);

  // 输出所有 API 响应
  console.log(`\n捕获到 ${allResponses.length} 个 API 响应\n`);

  for (const resp of allResponses) {
    console.log('═══════════════════════════════════════');
    console.log('URL:', resp.url.substring(0, 200));
    console.log('---');

    const data = resp.data;

    // 递归搜索蓝词相关字段
    function searchObj(obj, path = '', depth = 0) {
      if (depth > 10 || !obj || typeof obj !== 'object') return;
      if (Array.isArray(obj)) {
        obj.forEach((item, i) => searchObj(item, `${path}[${i}]`, depth + 1));
        return;
      }
      for (const key of Object.keys(obj)) {
        const fullPath = path ? `${path}.${key}` : key;
        // 搜索所有可能和蓝词相关的字段
        const relevant = [
          'search_challenge', 'anchor', 'blue', 'sug', 'keyword',
          'challenge_name', 'challenge_title', 'text_extra', 'cha_list',
          'desc', 'title', 'tag', 'search_word', 'related_search',
          'seo', 'label', 'topic', 'comment', 'query',
        ];
        if (relevant.some(r => key.toLowerCase().includes(r))) {
          const val = typeof obj[key] === 'string' ? obj[key] : JSON.stringify(obj[key]).substring(0, 300);
          console.log(`  [${fullPath}] = ${val}`);
        }
        if (typeof obj[key] === 'object' && obj[key] !== null) {
          searchObj(obj[key], fullPath, depth + 1);
        }
      }
    }

    searchObj(data);
    console.log();
  }

  // 保存完整数据到文件
  writeFileSync('/tmp/douyin_api_dump.json', JSON.stringify(allResponses, null, 2));
  console.log('完整数据已保存: /tmp/douyin_api_dump.json');

  await browser.close();
})();
