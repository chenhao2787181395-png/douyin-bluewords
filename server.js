import express from 'express';
import Database from 'better-sqlite3';
import cron from 'node-cron';
import os from 'os';

// ─── Config ────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3456;
const CHECK_INTERVAL_HOURS = process.env.CHECK_INTERVAL || 2;
// 云平台使用持久化磁盘路径，本地使用当前目录
const DB_PATH = process.env.DB_PATH || (process.env.RENDER ? '/data/data.db' : 'data.db');

// ─── Database ──────────────────────────────────────────────────────────────
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS videos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    url TEXT NOT NULL,
    share_text TEXT,
    title TEXT,
    hashtags TEXT DEFAULT '[]',
    blue_words TEXT DEFAULT '[]',
    raw_page_title TEXT,
    last_error TEXT,
    created_at DATETIME DEFAULT (datetime('now','localtime')),
    updated_at DATETIME DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS blue_word_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    video_id INTEGER NOT NULL,
    blue_words TEXT DEFAULT '[]',
    source TEXT DEFAULT 'auto',
    checked_at DATETIME DEFAULT (datetime('now','localtime')),
    FOREIGN KEY (video_id) REFERENCES videos(id) ON DELETE CASCADE
  );
`);

// ─── Douyin Parsing ────────────────────────────────────────────────────────

/**
 * 从抖音分享文本中提取视频标题和链接
 *
 * 分享文本格式1 (旧版):
 *   【视频标题 #话题】https://v.douyin.com/xxxxx/ 复制此链接，打开抖音搜索...
 *
 * 分享文本格式2 (新版):
 *   5.61 复制打开抖音，看看【作者的作品】视频标题 #话题... https://v.douyin.com/xxxxx/ 08/16 J@V.YM :9pm
 *
 * 分享文本格式3:
 *   在抖音，阅读完整文章: https://v.douyin.com/xxxxx/ 标题...
 */
function parseShareText(text) {
  const result = { title: '', url: '', hashtags: [], author: '' };

  // 提取链接 (支持 v.douyin.com 和 www.douyin.com)
  const urlMatch = text.match(/https?:\/\/[\w./?=&%-]+(?:douyin\.com|iesdouyin\.com)[\w./?=&%-]*/i);
  if (urlMatch) {
    result.url = urlMatch[0];
  }

  // 格式2: "看看【作者的作品】标题" 或 "看看【作者】标题"
  const lookMatch = text.match(/看看【(.+?)[的的]作品】\s*(.+?)(?:https?:\/\/|$)/);
  if (lookMatch) {
    result.author = lookMatch[1].trim();
    result.title = lookMatch[2].trim();
  }

  // 如果上面没匹配，尝试格式1: 【标题】
  if (!result.title) {
    const bracketMatch = text.match(/【(.+?)】/);
    if (bracketMatch) {
      result.title = bracketMatch[1];
    }
  }

  // 如果还没有标题，提取链接前的纯文本
  if (!result.title) {
    let cleanText = text.replace(/https?:\/\/\S+/g, '').trim();
    cleanText = cleanText
      .replace(/复制此?链接.*/g, '')
      .replace(/复制打开抖音.*/g, '')
      .replace(/打开抖音.*/g, '')
      .replace(/直接观看视频.*/g, '')
      .replace(/在抖音.*阅读完整文章.*/g, '')
      .replace(/看看【.*?】\s*/g, '')
      .replace(/^\d+\.\d+\s*/g, '')  // 开头的版本号 5.61
      .replace(/\d{2}\/\d{2}\s*$/g, '')  // 结尾的日期 08/16
      .replace(/J@V\.YM\s*:9pm\s*$/g, '')  // 结尾的设备标识
      .replace(/Mws:\/$/g, '')
      .trim();
    if (cleanText) {
      result.title = cleanText.substring(0, 200);
    }
  }

  // 清理标题：去除多余的 ... 和尾部特殊字符
  result.title = result.title
    .replace(/\.{2,}$/g, '')     // 结尾省略号
    .replace(/[@＠]\S+$/g, '')   // @mention
    .trim();

  // 提取话题标签 #xxx (支持中英文标签)
  const hashtagRegex = /#([一-龥\w一-鿿]+)/g;
  let match;
  while ((match = hashtagRegex.exec(text)) !== null) {
    const tag = match[1];
    if (tag && tag.length >= 2 && !/^\d+$/.test(tag)) {
      result.hashtags.push(tag);
    }
  }

  // 标题里的标签也纳入
  if (result.title) {
    const regex = /#([一-龥\w一-鿿]+)/g;
    let tm;
    while ((tm = regex.exec(result.title)) !== null) {
      const tag = tm[1];
      if (tag && tag.length >= 2 && !result.hashtags.includes(tag) && !/^\d+$/.test(tag)) {
        result.hashtags.push(tag);
      }
    }
  }

  return result;
}

/**
 * 解析短链接重定向后的真实 URL，提取视频 ID
 */
function extractVideoId(url) {
  // https://www.douyin.com/video/7483943278493027621
  // https://www.douyin.com/note/7483943278493027621
  const match = url.match(/douyin\.com\/(?:video|note)\/(\d+)/);
  return match ? match[1] : null;
}

/**
 * 使用 Playwright 打开抖音桌面版视频页面，提取标题、蓝词、话题标签
 * 蓝词 = 评论区上方"大家都在搜"的搜索词
 */
async function fetchDouyinPage(videoUrl, shareText) {
  let browser;
  try {
    const { chromium } = await import('playwright');

    // 先解析短链接拿到真实 URL 和 video ID
    let videoId = extractVideoId(videoUrl);
    let pageUrl = videoUrl;

    browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });

    const context = await browser.newContext({
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      viewport: { width: 1440, height: 900 },
      locale: 'zh-CN',
    });

    // 如果是短链接，先访问短链接获取重定向后的完整 URL
    if (!videoId && (videoUrl.includes('v.douyin.com') || videoUrl.includes('iesdouyin.com/share'))) {
      console.log(`  [Playwright] 先解析短链接: ${videoUrl}`);
      const shortPage = await context.newPage();
      await shortPage.goto(videoUrl, {
        waitUntil: 'domcontentloaded',
        timeout: 15000,
      });
      await shortPage.waitForTimeout(2000);
      const resolvedUrl = shortPage.url();
      console.log(`  [Playwright] 解析结果: ${resolvedUrl}`);
      videoId = extractVideoId(resolvedUrl);
      await shortPage.close();
    }

    // 构建桌面版视频页面 URL
    if (videoId) {
      pageUrl = `https://www.douyin.com/video/${videoId}`;
    }

    console.log(`  [Playwright] 抓取: ${pageUrl}`);

    const page = await context.newPage();
    await page.goto(pageUrl, {
      waitUntil: 'domcontentloaded',
      timeout: 15000,
    });
    await page.waitForTimeout(4000);

    const html = await page.content();
    const finalUrl = page.url();

    // ─── 提取蓝词：「大家都在搜」（评论区上方蓝色搜索引导词） ───
    let blueWord = '';

    // 在"大家都在搜"后面的第一个 <a> 标签中找文字
    const searchIdx = html.indexOf('大家都在搜');
    if (searchIdx >= 0) {
      const snippet = html.substring(searchIdx, searchIdx + 1000);
      // 找 <a> 标签里的文字（可能嵌套在 span 中）
      const aMatch = snippet.match(/<a[^>]*source=comment_related_search[^>]*>([\s\S]*?)<\/a>/);
      if (aMatch) {
        // 从 a 标签内容中提取纯文字
        const text = aMatch[1].replace(/<[^>]+>/g, '').trim();
        if (text) blueWord = text;
      }
    }

    // 备选方案: 找 class="y14j3noT" 里面的文字
    if (!blueWord) {
      const spanMatch = html.match(/class="y14j3noT">([^<]+)<\/span>/);
      if (spanMatch) blueWord = spanMatch[1].trim();
    }

    // ─── 提取标题 ───
    let title = '';
    const ogTitle = html.match(/<meta[^>]+property="og:title"[^>]+content="([^"]*)"/);
    if (ogTitle) title = ogTitle[1];
    if (!title) {
      const titleTag = html.match(/<title>([^<]*)<\/title>/);
      if (titleTag) title = titleTag[1].replace(/[\s-]*抖音[\s-]*$/, '').trim();
    }

    // ─── 提取描述/话题 ───
    let description = '';
    const descMatch = html.match(/<meta[^>]+name="description"[^>]+content="([^"]*)"/);
    if (descMatch) description = descMatch[1];

    // 从描述和标题提取话题标签
    const hashtags = [];
    const textSource = description || title;
    if (textSource) {
      const tagRegex = /#([一-鿿\w龦-鿿]+)/g;
      let m;
      while ((m = tagRegex.exec(textSource)) !== null) {
        const tag = m[1];
        if (tag && tag.length >= 2 && !hashtags.includes(tag)) {
          hashtags.push(tag);
        }
      }
    }

    await browser.close();
    console.log(`  [Playwright] 蓝词: "${blueWord}", 标签: ${hashtags.join(', ')}`);

    return {
      success: true,
      videoId,
      finalUrl,
      title: title || '',
      description,
      hashtags,
      blueWord, // 评论区上方蓝词
      rawTitle: title,
    };
  } catch (err) {
    if (browser) {
      try { await browser.close(); } catch {}
    }
    console.error(`  [Playwright] 错误:`, err.message);
    return {
      success: false,
      error: err.message,
      hashtags: [],
      blueWord: '',
    };
  }
}

/**
 * 从标题和标签推断可能的蓝词
 * 蓝词主要是话题标签 + 从标题关键词片段中提取的词
 * 策略: 话题标签直接作为蓝词; 标题只从短片段(≤8字)中提取,避免长句噪音
 */
function inferBlueWords(title, hashtags, pageData) {
  const blueWords = new Set();

  // 1. 话题标签直接作为蓝词（最高优先级）
  for (const tag of hashtags) {
    if (tag && tag.length >= 2) blueWords.add(tag);
  }
  if (pageData?.hashtags) {
    for (const tag of pageData.hashtags) {
      if (tag && tag.length >= 2) blueWords.add(tag);
    }
  }

  // 2. 话题标签的子标签（只拆2字以上的纯中文标签，避免噪音）
  // 例如"重庆火锅"可以拆成"重庆"和"火锅"
  const toAdd = [];
  for (const tag of blueWords) {
    if (/^[一-龥]{4}$/.test(tag)) {
      // 4字纯中文标签拆成两个2字词
      const a = tag.substring(0, 2);
      const b = tag.substring(2, 4);
      toAdd.push(a, b);
    }
  }
  for (const w of toAdd) {
    blueWords.add(w);
  }

  return [...blueWords];
}

// ─── Scheduled Check ───────────────────────────────────────────────────────

async function checkAllVideos() {
  console.log(`[${new Date().toLocaleString()}] 开始定时检查所有视频蓝词...`);

  const videos = db.prepare('SELECT * FROM videos').all();

  for (const video of videos) {
    try {
      console.log(`  检查视频 #${video.id}: ${video.url}`);
      const pageData = await fetchDouyinPage(video.url, video.share_text);

      let blueWords;
      let commentBlueWord = '';
      if (pageData.success) {
        commentBlueWord = pageData.blueWord || '';
        blueWords = inferBlueWords(
          pageData.title || video.title,
          pageData.hashtags ? JSON.parse(video.hashtags) : [],
          pageData
        );
        if (commentBlueWord && !blueWords.includes(commentBlueWord)) {
          blueWords.unshift(commentBlueWord);
        }
      } else {
        blueWords = inferBlueWords(
          video.title,
          video.hashtags ? JSON.parse(video.hashtags) : [],
          null
        );
      }

      // 更新视频记录
      const oldBlueWords = JSON.parse(video.blue_words || '[]');
      const hasChanged = JSON.stringify([...blueWords].sort()) !== JSON.stringify([...oldBlueWords].sort());

      db.prepare(`
        UPDATE videos
        SET blue_words = ?,
            raw_page_title = ?,
            last_error = ?,
            updated_at = datetime('now','localtime')
        WHERE id = ?
      `).run(
        JSON.stringify(blueWords),
        pageData.success ? pageData.rawTitle : null,
        pageData.success ? null : pageData.error,
        video.id
      );

      // 如果蓝词有变化，记录历史
      if (hasChanged) {
        db.prepare(`
          INSERT INTO blue_word_history (video_id, blue_words, source, checked_at)
          VALUES (?, ?, 'scheduled', datetime('now','localtime'))
        `).run(video.id, JSON.stringify(blueWords));
        console.log(`    → 蓝词已更新: ${blueWords.join(', ') || '(无)'}`);
      } else {
        console.log(`    → 蓝词无变化: ${blueWords.join(', ') || '(无)'}`);
      }
    } catch (err) {
      console.error(`  视频 #${video.id} 检查失败:`, err.message);
      db.prepare(`
        UPDATE videos SET last_error = ?, updated_at = datetime('now','localtime') WHERE id = ?
      `).run(err.message, video.id);
    }

    // 在每次检查之间等待一下，避免被限流
    await new Promise((r) => setTimeout(r, 3000));
  }

  console.log(`[${new Date().toLocaleString()}] 定时检查完成`);
}

// 启动定时任务
// 使用随机分钟数避免整点高峰
const randomMinute = Math.floor(Math.random() * 60);
console.log(`蓝词定时检查: 每 ${CHECK_INTERVAL_HOURS} 小时执行一次 (分钟偏移: ${randomMinute})`);
cron.schedule(`${randomMinute} */${CHECK_INTERVAL_HOURS} * * *`, checkAllVideos);

// ─── Helpers ───────────────────────────────────────────────────────────────

function getLocalIP() {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      // 跳过内部回环地址和非 IPv4
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return null;
}

// ─── Express App ───────────────────────────────────────────────────────────
const app = express();
app.use(express.json());
app.use(express.static('public'));

// ─── API Routes ────────────────────────────────────────────────────────────

// 提交新视频
app.post('/api/videos', async (req, res) => {
  const { shareText } = req.body;
  if (!shareText || !shareText.trim()) {
    return res.status(400).json({ error: '请粘贴抖音分享文本' });
  }

  // 解析分享文本
  const parsed = parseShareText(shareText.trim());
  if (!parsed.url) {
    return res.status(400).json({ error: '未识别到有效的抖音链接，请确保复制了完整的分享文本' });
  }

  // 检查是否已存在
  const existing = db.prepare('SELECT id FROM videos WHERE url = ?').get(parsed.url);
  if (existing) {
    return res.status(409).json({ error: '该视频已在监控列表中', videoId: existing.id });
  }

  // 尝试获取页面数据
  const pageData = await fetchDouyinPage(parsed.url, shareText);

  const title = pageData.success ? (pageData.title || parsed.title) : parsed.title;
  const hashtags = [
    ...new Set([
      ...parsed.hashtags,
      ...(pageData.success ? pageData.hashtags : []),
    ]),
  ];
  const blueWords = inferBlueWords(title, hashtags, pageData.success ? pageData : null);
  // 评论区上方蓝词（大家都在搜）放最前面
  if (pageData.success && pageData.blueWord && !blueWords.includes(pageData.blueWord)) {
    blueWords.unshift(pageData.blueWord);
  }

  const stmt = db.prepare(`
    INSERT INTO videos (url, share_text, title, hashtags, blue_words, raw_page_title, last_error)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const result = stmt.run(
    parsed.url,
    shareText,
    title,
    JSON.stringify(hashtags),
    JSON.stringify(blueWords),
    pageData.success ? pageData.rawTitle : null,
    pageData.success ? null : pageData.error
  );

  // 记录初始历史
  db.prepare(`
    INSERT INTO blue_word_history (video_id, blue_words, source, checked_at)
    VALUES (?, ?, 'initial', datetime('now','localtime'))
  `).run(result.lastInsertRowid, JSON.stringify(blueWords));

  const video = db.prepare('SELECT * FROM videos WHERE id = ?').get(result.lastInsertRowid);
  res.json(formatVideo(video));
});

// 获取所有视频列表
app.get('/api/videos', (req, res) => {
  const videos = db.prepare('SELECT * FROM videos ORDER BY updated_at DESC').all();
  res.json(videos.map(formatVideo));
});

// 获取单个视频详情（含历史记录）
app.get('/api/videos/:id', (req, res) => {
  const video = db.prepare('SELECT * FROM videos WHERE id = ?').get(req.params.id);
  if (!video) {
    return res.status(404).json({ error: '视频不存在' });
  }

  const history = db
    .prepare('SELECT * FROM blue_word_history WHERE video_id = ? ORDER BY checked_at DESC LIMIT 20')
    .all(req.params.id);

  res.json({
    ...formatVideo(video),
    history: history.map((h) => ({
      id: h.id,
      blueWords: JSON.parse(h.blue_words || '[]'),
      source: h.source,
      checkedAt: h.checked_at,
    })),
  });
});

// 手动刷新单个视频
app.post('/api/videos/:id/refresh', async (req, res) => {
  const video = db.prepare('SELECT * FROM videos WHERE id = ?').get(req.params.id);
  if (!video) {
    return res.status(404).json({ error: '视频不存在' });
  }

  const pageData = await fetchDouyinPage(video.url, video.share_text);

  let blueWords;
  if (pageData.success) {
    blueWords = inferBlueWords(
      pageData.title || video.title,
      JSON.parse(video.hashtags || '[]'),
      pageData
    );
    if (pageData.blueWord && !blueWords.includes(pageData.blueWord)) {
      blueWords.unshift(pageData.blueWord);
    }
  } else {
    blueWords = inferBlueWords(
      video.title,
      JSON.parse(video.hashtags || '[]'),
      null
    );
  }

  const oldBlueWords = JSON.parse(video.blue_words || '[]');
  const hasChanged = JSON.stringify([...blueWords].sort()) !== JSON.stringify([...oldBlueWords].sort());

  db.prepare(`
    UPDATE videos
    SET blue_words = ?,
        raw_page_title = ?,
        last_error = ?,
        updated_at = datetime('now','localtime')
    WHERE id = ?
  `).run(
    JSON.stringify(blueWords),
    pageData.success ? pageData.rawTitle : null,
    pageData.success ? null : pageData.error,
    video.id
  );

  if (hasChanged) {
    db.prepare(`
      INSERT INTO blue_word_history (video_id, blue_words, source, checked_at)
      VALUES (?, ?, 'manual', datetime('now','localtime'))
    `).run(video.id, JSON.stringify(blueWords));
  }

  const updated = db.prepare('SELECT * FROM videos WHERE id = ?').get(video.id);
  const history = db
    .prepare('SELECT * FROM blue_word_history WHERE video_id = ? ORDER BY checked_at DESC LIMIT 20')
    .all(video.id);

  res.json({
    ...formatVideo(updated),
    history: history.map((h) => ({
      id: h.id,
      blueWords: JSON.parse(h.blue_words || '[]'),
      source: h.source,
      checkedAt: h.checked_at,
    })),
  });
});

// 删除视频
app.delete('/api/videos/:id', (req, res) => {
  const video = db.prepare('SELECT id FROM videos WHERE id = ?').get(req.params.id);
  if (!video) {
    return res.status(404).json({ error: '视频不存在' });
  }
  db.prepare('DELETE FROM videos WHERE id = ?').run(req.params.id);
  res.json({ success: true });
});

// 手动更新蓝词（用户在 App 中看到的真实蓝词）
app.put('/api/videos/:id/bluewords', (req, res) => {
  const video = db.prepare('SELECT * FROM videos WHERE id = ?').get(req.params.id);
  if (!video) {
    return res.status(404).json({ error: '视频不存在' });
  }

  const { blueWords } = req.body;
  if (!Array.isArray(blueWords)) {
    return res.status(400).json({ error: 'blueWords 必须是数组' });
  }

  const oldBlueWords = JSON.parse(video.blue_words || '[]');
  const newBlueWords = [...new Set(blueWords.filter((w) => w && w.length >= 2))];
  const hasChanged = JSON.stringify([...newBlueWords].sort()) !== JSON.stringify([...oldBlueWords].sort());

  db.prepare(`
    UPDATE videos
    SET blue_words = ?, updated_at = datetime('now','localtime')
    WHERE id = ?
  `).run(JSON.stringify(newBlueWords), video.id);

  if (hasChanged) {
    db.prepare(`
      INSERT INTO blue_word_history (video_id, blue_words, source, checked_at)
      VALUES (?, ?, 'manual', datetime('now','localtime'))
    `).run(video.id, JSON.stringify(newBlueWords));
  }

  const updated = db.prepare('SELECT * FROM videos WHERE id = ?').get(video.id);
  res.json(formatVideo(updated));
});

// 手动触发全量检查
app.post('/api/check-all', async (req, res) => {
  res.json({ message: '已触发全量检查，请稍后查看结果' });
  checkAllVideos().catch(console.error);
});

// ─── Helpers ───────────────────────────────────────────────────────────────

function formatVideo(row) {
  const blueWords = JSON.parse(row.blue_words || '[]');
  return {
    id: row.id,
    url: row.url,
    title: row.title,
    // 评论区蓝词（大家都在搜）是 blueWords 的第一个
    blueWord: blueWords[0] || '',
    // 保留完整列表用于历史对比
    blueWords,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// ─── Start ─────────────────────────────────────────────────────────────────
app.listen(PORT, '0.0.0.0', () => {
  // 获取本机局域网 IP
  const localIP = getLocalIP();
  console.log(`\n🔵 抖音蓝词监控已启动`);
  console.log(`   本地访问: http://localhost:${PORT}`);
  if (localIP) console.log(`   手机访问: http://${localIP}:${PORT}`);
  console.log(`   定时检查: 每 ${CHECK_INTERVAL_HOURS} 小时\n`);

  // 启动时执行一次检查
  console.log('启动时执行首次检查...');
  checkAllVideos().catch(console.error);
});
