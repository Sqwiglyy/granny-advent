const year = 2026;
const timeZone = 'Europe/London';
const dateFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone, year: 'numeric', month: 'numeric', day: 'numeric'
});

export function unlockedThrough(now) {
  const parts = Object.fromEntries(dateFormat.formatToParts(now).map(({ type, value }) => [type, Number(value)]));
  if (parts.year > year) return 24;
  if (parts.year < year || parts.month < 12) return 0;
  return Math.min(parts.day, 24);
}

function parseRange(value, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2]) || size === 0) return null;
  if (!match[1]) {
    const length = Math.min(Number(match[2]), size);
    return length > 0 ? { offset: size - length, length } : null;
  }
  const offset = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return offset <= end ? { offset, length: end - offset + 1 } : null;
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin');
    const headers = { 'Cache-Control': 'no-store', Vary: 'Origin' };
    const reply = (value, status = 200) => Response.json(value, { status, headers });
    const path = new URL(request.url).pathname;
    const isApi = path === '/calendar' || path === '/feedback' || path === '/opened' || path.startsWith('/video/');
    if (!isApi) return env.ASSETS.fetch(request);
    const ownOrigin = new URL(request.url).origin;
    if (origin && origin !== ownOrigin && origin !== env.SITE_ORIGIN) {
      return reply({ error: 'Site origin is not allowed.' }, 403);
    }
    if (origin) headers['Access-Control-Allow-Origin'] = origin;
    if (request.method === 'OPTIONS') {
      headers['Access-Control-Allow-Methods'] = 'GET, HEAD, POST, OPTIONS';
      headers['Access-Control-Allow-Headers'] = 'Content-Type, Range';
      return new Response(null, { status: 204, headers });
    }

    const available = env.PREVIEW_MODE === 'true' ? 24 : unlockedThrough(new Date());
    if (request.method === 'GET' && path === '/calendar') {
      return reply({ year, timeZone, available });
    }

    const video = /^\/video\/([1-9]|1[0-9]|2[0-4])$/.exec(path);
    if (video && (request.method === 'GET' || request.method === 'HEAD')) {
      const day = Number(video[1]);
      if (day > available) return reply({ error: 'This door is still locked.' }, 403);
      if (!env.ADVENT_VIDEOS) return reply({ error: 'Video storage is unavailable.' }, 503);

      const key = 'Advent_Videos/' + String(day).padStart(2, '0') + '.mp4';
      const metadata = await env.ADVENT_VIDEOS.head(key);
      if (!metadata) return reply({ error: 'There’s no video set for this day yet.' }, 404);

      const mediaHeaders = {
        ...headers,
        'Content-Type': 'video/mp4',
        'Accept-Ranges': 'bytes',
        'Content-Length': String(metadata.size)
      };
      if (request.method === 'HEAD') return new Response(null, { headers: mediaHeaders });

      const rangeHeader = request.headers.get('Range');
      if (!rangeHeader) {
        const object = await env.ADVENT_VIDEOS.get(key);
        if (!object) return reply({ error: 'There’s no video set for this day yet.' }, 404);
        return new Response(object.body, { headers: mediaHeaders });
      }

      const range = parseRange(rangeHeader, metadata.size);
      if (!range) {
        return new Response(null, {
          status: 416,
          headers: { ...headers, 'Content-Range': 'bytes */' + metadata.size }
        });
      }
      const object = await env.ADVENT_VIDEOS.get(key, { range });
      if (!object) return reply({ error: 'There’s no video set for this day yet.' }, 404);
      const end = range.offset + range.length - 1;
      mediaHeaders['Content-Range'] = 'bytes ' + range.offset + '-' + end + '/' + metadata.size;
      mediaHeaders['Content-Length'] = String(range.length);
      return new Response(object.body, { status: 206, headers: mediaHeaders });
    }

    if (request.method === 'POST' && path === '/opened') {
      let data;
      try {
        data = await request.json();
      } catch {
        return reply({ error: 'Invalid door.' }, 400);
      }
      const day = data?.day;
      if (!Number.isInteger(day) || day < 1 || day > 24) return reply({ error: 'Invalid door.' }, 400);
      if (day > available) return reply({ error: 'This door is still locked.' }, 403);
      if (!env.DISCORD_WEBHOOK_URL) return reply({ error: 'Notifications are not configured.' }, 503);
      try {
        const webhook = new URL(env.DISCORD_WEBHOOK_URL);
        webhook.searchParams.set('wait', 'true');
        const response = await fetch(webhook, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            content: '🎄 Someone opened December ' + day + ' on Granny’s Advent Calendar!',
            allowed_mentions: { parse: [] }
          })
        });
        if (response.ok) return reply({ sent: true });
      } catch {
        // Keep the webhook secret private.
      }
      return reply({ error: 'Notification could not be delivered.' }, 502);
    }

    if (request.method === 'POST' && path === '/feedback') {
      if (!env.FEEDBACK_CODE || !env.DISCORD_WEBHOOK_URL) {
        return reply({ error: 'Feedback is waiting to be connected.' }, 503);
      }
      let body;
      try {
        body = await request.json();
      } catch {
        return reply({ error: 'Invalid message.' }, 400);
      }
      if (body?.code !== env.FEEDBACK_CODE) return reply({ error: 'Check your feedback code.' }, 403);
      const content = typeof body.message === 'string' ? body.message.trim() : '';
      if (!content || content.length > 1000) return reply({ error: 'Enter 1–1,000 characters.' }, 400);
      try {
        const webhook = new URL(env.DISCORD_WEBHOOK_URL);
        webhook.searchParams.set('wait', 'true');
        const response = await fetch(webhook, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content, allowed_mentions: { parse: [] } })
        });
        if (response.ok) return reply({ sent: true });
      } catch {
        // Keep upstream errors and credentials out of browser responses.
      }
      return reply({ error: 'Discord could not confirm delivery. Try again shortly.' }, 502);
    }

    return reply({ error: 'Page not found.' }, 404);
  }
};
