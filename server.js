const express = require('express');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

// ===== CloudBase 配置 =====
const ENV = 'kuaishou-db-d0gk9inmf1d5d9927';
const BASE = `https://${ENV}.api.tcloudbasegateway.com`;
const DB = `${BASE}/v1/database/instances/(default)/databases/(default)`;

// ===== Token 管理 =====
let tokenCache = { token: '', expiresAt: 0 };

async function getToken() {
  if (tokenCache.token && Date.now() < tokenCache.expiresAt) {
    return tokenCache.token;
  }
  const deviceId = 'svr_' + crypto.randomBytes(8).toString('hex');
  const res = await fetch(`${BASE}/auth/v1/signin/anonymously`, {
    method: 'POST',
    headers: { 'x-device-id': deviceId, 'Content-Type': 'application/json' }
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error('CloudBase 认证失败: ' + err);
  }
  const data = await res.json();
  tokenCache = {
    token: data.access_token,
    expiresAt: Date.now() + (data.expires_in || 3600) * 1000 * 0.8
  };
  console.log('[CloudBase] Token 已刷新');
  return tokenCache.token;
}

async function apiCall(method, path, body) {
  const token = await getToken();
  const headers = {
    'Authorization': 'Bearer ' + token,
    'Content-Type': 'application/json'
  };
  const opts = { method, headers };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(path, opts);
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || data.code || `请求失败 (${res.status})`);
  return data;
}

// 标准化文档格式（_id → id, 统一字段）
function normalize(doc) {
  if (!doc) return doc;
  const id = doc._id && doc._id.$oid ? doc._id.$oid : doc._id;
  const result = { ...doc, id };
  if (doc.is_explosive !== undefined) result.is_explosive = !!doc.is_explosive;
  delete result._id;
  return result;
}

// CloudBase 数据库操作封装
const cb = {
  docId: (doc) => doc && doc._id ? (doc._id.$oid || doc._id) : null,

  insert: (doc) => apiCall('POST', `${DB}/collections/videos/documents`, { data: [doc] }),

  update: (id, doc) => apiCall('PATCH', `${DB}/collections/videos/documents/${id}`, { data: doc }),

  remove: (id) => apiCall('DELETE', `${DB}/collections/videos/documents/${id}`),

  getOne: (id) => apiCall('GET', `${DB}/collections/videos/documents/${id}`),

  query: async (query = {}, offset = 0, limit = 50, order = '[{"field":"created_at","direction":"desc"}]') => {
    const params = new URLSearchParams();
    if (Object.keys(query).length) params.set('query', JSON.stringify(query));
    params.set('offset', String(offset));
    params.set('limit', String(limit));
    params.set('order', order);
    return apiCall('GET', `${DB}/collections/videos/documents?${params.toString()}`);
  },

  count: async (query = {}) => {
    const params = new URLSearchParams();
    params.set('count', 'true');
    if (Object.keys(query).length) params.set('query', JSON.stringify(query));
    return apiCall('GET', `${DB}/collections/videos/documents?${params.toString()}`);
  },

  listAll: async (query = {}) => {
    const all = [];
    let offset = 0;
    const pageSize = 200;
    while (true) {
      const res = await cb.query(query, offset, pageSize);
      if (!res.list || res.list.length === 0) break;
      all.push(...res.list);
      if (res.list.length < pageSize) break;
      offset += pageSize;
    }
    return all;
  }
};

// ===== 中间件 =====
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ===== API 路由 =====

// 统计
app.get('/api/stats', async (req, res) => {
  try {
    const videos = await cb.listAll();
    const total = videos.length;
    const explosive = videos.filter(v => v.is_explosive).length;

    const groupBy = (field) => {
      const map = {};
      videos.forEach(v => {
        const k = v[field] || '未分类';
        if (!map[k]) map[k] = { count: 0, explosive_count: 0 };
        map[k].count++;
        if (v.is_explosive) map[k].explosive_count++;
      });
      return Object.entries(map).map(([key, val]) => ({ key, ...val }));
    };

    const ageStats = {};
    videos.forEach(v => {
      if (v.age_groups) {
        v.age_groups.split(',').forEach(g => {
          const t = g.trim();
          if (t) ageStats[t] = (ageStats[t] || 0) + 1;
        });
      }
    });

    const recent = [...videos].sort((a, b) => (b.created_at || 0) - (a.created_at || 0)).slice(0, 5);

    res.json({
      total, explosive,
      explosiveRate: total > 0 ? ((explosive / total) * 100).toFixed(1) : 0,
      byMakeType: groupBy('make_type'),
      byPainPoint: groupBy('pain_point'),
      byContentStyle: groupBy('content_style'),
      byAgeGroup: ageStats,
      recent
    });
  } catch (e) {
    console.error('/api/stats 错误:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// 列表
app.get('/api/videos', async (req, res) => {
  try {
    const { make_type, content_style, pain_point, age_group,
      is_explosive, keyword, page = 1, pageSize = 50 } = req.query;

    const query = {};
    if (make_type) query.make_type = { $eq: make_type };
    if (content_style) query.content_style = { $eq: content_style };
    if (pain_point) query.pain_point = { $eq: pain_point };
    if (age_group) query.age_groups = { $regex: age_group };
    if (is_explosive === '1') query.is_explosive = { $eq: true };
    else if (is_explosive === '0') query.is_explosive = { $eq: false };
    if (keyword) {
      query.$or = [
        { video_number: { $regex: keyword } },
        { structure_analysis: { $regex: keyword } },
        { note: { $regex: keyword } },
        { explosive_reason: { $regex: keyword } },
        { video_link: { $regex: keyword } }
      ];
    }

    const offset = (Number(page) - 1) * Number(pageSize);
    const data = await cb.query(query, offset, Number(pageSize));
    const countData = await cb.count(query);

    const items = (data.list || []).map(normalize);

    res.json({
      items,
      total: countData.count || countData.total || 0,
      page: Number(page),
      pageSize: Number(pageSize),
      totalPages: Math.ceil((countData.count || countData.total || 0) / Number(pageSize))
    });
  } catch (e) {
    console.error('/api/videos 错误:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// 单条
app.get('/api/videos/:id', async (req, res) => {
  try {
    const data = await cb.getOne(req.params.id);
    const video = (data && data._id) ? normalize(data) : (data.list ? normalize(data.list[0]) : null);
    if (!video) return res.status(404).json({ error: '未找到记录' });
    res.json(video);
  } catch (e) {
    console.error('/api/videos/:id 错误:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// 下一个编号
app.get('/api/next-number', async (req, res) => {
  try {
    const videos = await cb.listAll();
    res.json({ number: 'KS-' + String(videos.length + 1).padStart(3, '0') });
  } catch (e) {
    res.json({ number: 'KS-001' });
  }
});

// 新增
app.post('/api/videos', async (req, res) => {
  try {
    const v = req.body;
    const doc = {
      video_number: v.video_number || 'KS-001',
      make_type: v.make_type || null,
      content_style: v.content_style || null,
      pain_point: v.pain_point || null,
      age_groups: v.age_groups || null,
      video_link: v.video_link || null,
      structure_analysis: v.structure_analysis || null,
      likes: Number(v.likes) || 0,
      conversion_rate: v.conversion_rate || null,
      ad_spend: v.ad_spend || null,
      is_explosive: v.is_explosive ? true : false,
      explosive_reason: v.explosive_reason || null,
      note: v.note || null,
      created_at: Date.now(),
      updated_at: Date.now()
    };
    const result = await cb.insert(doc);
    const newId = result.inserted_ids ? result.inserted_ids[0] : '';
    res.json({ id: newId, video_number: doc.video_number, message: '创建成功' });
  } catch (e) {
    console.error('POST /api/videos 错误:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// 更新
app.put('/api/videos/:id', async (req, res) => {
  try {
    const v = req.body;
    const doc = { updated_at: Date.now() };
    const fields = ['make_type', 'content_style', 'pain_point', 'age_groups',
      'video_link', 'structure_analysis', 'likes', 'conversion_rate',
      'ad_spend', 'is_explosive', 'explosive_reason', 'note'];
    fields.forEach(f => {
      if (v[f] !== undefined) doc[f] = v[f];
    });
    if (doc.likes !== undefined) doc.likes = Number(doc.likes) || 0;
    if (doc.is_explosive !== undefined) doc.is_explosive = !!doc.is_explosive;

    await cb.update(req.params.id, doc);
    res.json({ message: '更新成功' });
  } catch (e) {
    console.error('PUT /api/videos/:id 错误:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// 删除
app.delete('/api/videos/:id', async (req, res) => {
  try {
    await cb.remove(req.params.id);
    res.json({ message: '删除成功' });
  } catch (e) {
    console.error('DELETE /api/videos/:id 错误:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// 导出 CSV
app.get('/api/export', async (req, res) => {
  try {
    const { make_type, content_style, pain_point, is_explosive, keyword } = req.query;
    let videos = await cb.listAll();

    if (make_type) videos = videos.filter(v => v.make_type === make_type);
    if (content_style) videos = videos.filter(v => v.content_style === content_style);
    if (pain_point) videos = videos.filter(v => v.pain_point === pain_point);
    if (is_explosive === '1') videos = videos.filter(v => v.is_explosive);
    else if (is_explosive === '0') videos = videos.filter(v => !v.is_explosive);
    if (keyword) {
      const kw = keyword.toLowerCase();
      videos = videos.filter(v =>
        (v.video_number || '').toLowerCase().includes(kw) ||
        (v.structure_analysis || '').toLowerCase().includes(kw) ||
        (v.note || '').toLowerCase().includes(kw)
      );
    }

    videos.sort((a, b) => (b.created_at || 0) - (a.created_at || 0));

    const headers = ['编号', '制作类型', '内容风格', '痛点选择', '年龄段', '视频链接', '结构分析', '点赞', '转化率/ROI', '投放消耗', '是否爆量', '爆量原因', '备注', '创建时间'];
    const rows = videos.map(v => [
      v.video_number, v.make_type || '', v.content_style || '', v.pain_point || '',
      v.age_groups || '', v.video_link || '', v.structure_analysis || '',
      v.likes || '', v.conversion_rate || '', v.ad_spend || '',
      v.is_explosive ? '是' : '否', v.explosive_reason || '', v.note || '',
      v.created_at ? new Date(v.created_at).toLocaleString('zh-CN') : ''
    ]);

    const csv = '\uFEFF' + [headers, ...rows].map(r =>
      r.map(c => '"' + String(c).replace(/"/g, '""') + '"').join(',')
    ).join('\n');

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="kuaishou-videos.csv"');
    res.send(csv);
  } catch (e) {
    console.error('/api/export 错误:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// 前端路由
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// 启动
app.listen(PORT, '0.0.0.0', () => {
  console.log(`\n========================================`);
  console.log(`  快手脚本爆量库 已启动 (CloudBase 后端)`);
  console.log(`  端口: ${PORT}`);
  console.log(`========================================\n`);
});
