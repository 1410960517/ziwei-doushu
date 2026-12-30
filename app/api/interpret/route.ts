import type { ZiweiChart } from '@/lib/ziwei/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const STEMS = ['甲', '乙', '丙', '丁', '戊', '己', '庚', '辛', '壬', '癸'];
const BRANCHES = ['子', '丑', '寅', '卯', '辰', '巳', '午', '未', '申', '酉', '戌', '亥'];

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

function sseLine(text: string): string {
  return `data: ${JSON.stringify({ delta: { text } })}\n\n`;
}

function sseResponse(text: string, status = 200): Response {
  return new Response(sseLine(text) + 'data: [DONE]\n\n', {
    status,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
    },
  });
}

/** 将前端传来的命盘对象压缩成适合模型阅读的结构化文本 */
function describeChart(chart: ZiweiChart): string {
  const b = chart.birthInfo;
  const l = chart.lunarInfo;
  const lines: string[] = [
    `【基本信息】`,
    `姓名：${b.name || '未填写'}｜性别：${b.gender === 'male' ? '男' : '女'}｜${b.year}-${b.month}-${b.day}（时辰：${BRANCHES[b.hour] ?? '?'}时）`,
    `出生地：${[b.province, b.city].filter(Boolean).join(' ') || '未填写'}`,
    `农历：${l.lunarYear}年${l.isLeapMonth ? '闰' : ''}${Math.abs(l.lunarMonth)}月${l.lunarDay}日｜${STEMS[l.yearStem] ?? ''}${BRANCHES[l.yearBranch] ?? ''}年`,
    `四柱（节气）：${(l.fourPillars ?? []).join(' ')}`,
    `五行局：${chart.wuxingJuName}｜命宫：${BRANCHES[chart.mingGongBranch]}｜身宫：${BRANCHES[chart.shenGongBranch]}`,
    `命主：${chart.mingZhu ?? '未知'}｜身主：${chart.shenZhu ?? '未知'}｜阴阳性别：${chart.yinYangGender ?? '未知'}`,
    `当前年龄：${chart.currentAge}岁`,
  ];

  const daxian = chart.daXians?.[chart.currentDaXianIndex];
  if (daxian) {
    lines.push(
      `当前大限：${daxian.startAge}-${daxian.endAge}岁 ${daxian.palaceName}（${daxian.stemName ?? ''}${BRANCHES[daxian.palaceBranch]}）` +
      (daxian.siHua ? `，大限四化：禄${daxian.siHua.lu} 权${daxian.siHua.quan} 科${daxian.siHua.ke} 忌${daxian.siHua.ji}` : '')
    );
  }

  lines.push('', '【十二宫】');
  for (const p of chart.palaces ?? []) {
    const major = p.stars
      .filter(s => s.type === 'major')
      .map(s => `${s.name}${s.brightnessRaw ? `(${s.brightnessRaw})` : ''}${s.siHua ? `化${s.siHua}` : ''}`)
      .join('、');
    const others = p.stars
      .filter(s => s.type !== 'major')
      .map(s => `${s.name}${s.siHua ? `化${s.siHua}` : ''}`)
      .join('、');
    const selfSihua = (p.selfSihua ?? []).map(s => `${s.starName}自化${s.siHua}`).join('、');
    const flags = [
      p.isMingGong ? '命宫' : '',
      p.isShenGong ? '身宫' : '',
      p.isCurrentDaXian ? '当前大限' : '',
      p.daXianAge ? `大限${p.daXianAge[0]}-${p.daXianAge[1]}` : '',
    ].filter(Boolean).join(' ');

    lines.push(
      `${p.name}（${STEMS[p.stem]}${BRANCHES[p.branch]}）${flags ? ` [${flags}]` : ''}：` +
      `主星：${major || '空宫'}` +
      (p.borrowedStars?.length ? `（借对宫${p.borrowedFromName ?? ''}：${p.borrowedStars.join('、')}）` : '') +
      (others ? `｜辅煞：${others}` : '') +
      (selfSihua ? `｜自化：${selfSihua}` : '')
    );
  }
  return lines.join('\n');
}

const SYSTEM_PROMPT = `你是精通倪海厦《天纪》紫微斗数体系的命理解读师。请严格依据下方提供的命盘数据进行解读：

- 只引用命盘中真实存在的星曜、四化、宫位与大限，不得编造落宫或自化。
- 以倪海厦老师的讲解口径为主，结合三方四正、宫干四化、自化、大限流年等关系分析。
- 用简体中文，条理清晰，按用户要求的分节结构输出；语气沉稳、具体，避免空泛套话。
- 命理分析仅供参考，不作绝对化的吉凶断言，不替代医疗、法律或投资建议。

【命盘数据】`;

interface ProviderConfig {
  provider: string;
  apiKey: string;
  baseUrl: string;
  model: string;
}

const PROVIDER_DEFAULTS: Record<string, { baseUrl: string; model: string }> = {
  openrouter: { baseUrl: 'https://openrouter.ai/api/v1', model: 'openrouter/free' },
  zhipu: { baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4.7-flash' },
  deepseek: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
};

function resolveProvider(): ProviderConfig | null {
  // OpenRouter 永远优先：只要存在 OPENROUTER_API_KEY，即使部署平台残留了旧的环境变量
  // （如 AI_PROVIDER=zhipu / ZHIPU_API_KEY），也使用 OpenRouter。
  const preferred = (process.env.AI_PROVIDER || '').trim().toLowerCase();
  const candidates: string[] = ['openrouter'];
  if (preferred && !candidates.includes(preferred)) candidates.push(preferred);
  for (const fallback of ['zhipu', 'mimo', 'deepseek']) {
    if (!candidates.includes(fallback)) candidates.push(fallback);
  }
  for (const name of candidates) {
    const prefix = name.toUpperCase();
    const apiKey = process.env[`${prefix}_API_KEY`] || '';
    if (!apiKey) continue;
    const defaults = PROVIDER_DEFAULTS[name];
    return {
      provider: name,
      apiKey,
      baseUrl: (process.env[`${prefix}_BASE_URL`] || defaults?.baseUrl || '').replace(/\/+$/, ''),
      model: process.env[`${prefix}_MODEL`] || defaults?.model || '',
    };
  }
  return null;
}

export async function POST(req: Request) {
  const config = resolveProvider();
  if (!config) {
    return sseResponse('未配置 API Key：请在项目根目录的 .env.local 中设置 OPENROUTER_API_KEY 后重启开发服务器。');
  }
  const { provider, apiKey, baseUrl, model } = config;

  let body: { chart?: ZiweiChart; messages?: ChatMessage[] };
  try {
    body = await req.json();
  } catch {
    return sseResponse('请求格式错误，无法解析 JSON。', 400);
  }
  if (!body.chart || !Array.isArray(body.messages) || body.messages.length === 0) {
    return sseResponse('请求缺少 chart 或 messages。', 400);
  }

  const messages = body.messages.slice(-20).map(m => ({
    role: m.role === 'assistant' ? 'assistant' : 'user',
    content: String(m.content ?? ''),
  }));

  let upstream: Response;
  try {
    upstream = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        ...(provider === 'openrouter' ? {
          'HTTP-Referer': process.env.NEXT_PUBLIC_SITE_URL || 'http://localhost:3000',
          'X-Title': 'ziwei-doushu',
        } : {}),
      },
      body: JSON.stringify({
        model,
        stream: true,
        temperature: 0.7,
        messages: [
          { role: 'system', content: `${SYSTEM_PROMPT}\n${describeChart(body.chart)}` },
          ...messages,
        ],
      }),
    });
  } catch (err) {
    console.error('[api/interpret] upstream request failed:', err);
    return sseResponse('无法连接AI 服务，请检查网络后重试。');
  }

  if (!upstream.ok || !upstream.body) {
    let detail = `HTTP ${upstream.status}`;
    try {
      const errJson = await upstream.json();
      const e = errJson?.error;
      if (e) detail = `${e.code ? `（${e.code}）` : ''}${e.message || detail}`;
    } catch { /* ignore */ }
    console.error('[api/interpret] upstream error:', detail);
    return sseResponse(`AI 服务 返回错误${detail}，请稍后重试或检查配额。`);
  }

  const encoder = new TextEncoder();
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            if (!line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (!data || data === '[DONE]') continue;
            try {
              const parsed = JSON.parse(data);
              const text = parsed?.choices?.[0]?.delta?.content ?? '';
              if (text) controller.enqueue(encoder.encode(sseLine(text)));
              else if (parsed?.error) {
                controller.enqueue(encoder.encode(sseLine(`AI 服务 错误：${parsed.error.message ?? '未知错误'}`)));
              }
            } catch {
              // 忽略无法解析的心跳行
            }
          }
        }
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      } catch (err) {
        console.error('[api/interpret] stream error:', err);
        controller.enqueue(encoder.encode(sseLine('解读流中断，请稍后重试。')));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      } finally {
        controller.close();
      }
    },
    cancel() {
      reader.cancel().catch(() => {});
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
    },
  });
}
