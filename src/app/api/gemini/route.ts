import { NextRequest, NextResponse } from 'next/server';

const ALLOWED_MODELS = new Set([
  'gemini-3.8-flash',
  'gemini-2.5-flash',
  'gemini-2.5-pro',
  'gemini-2.0-flash',
]);

export async function POST(req: NextRequest) {
  const requiredCode = process.env.APP_ACCESS_CODE;
  if (requiredCode) {
    const provided = req.headers.get('x-access-code');
    if (provided !== requiredCode) {
      return NextResponse.json({ error: 'Invalid access code' }, { status: 401 });
    }
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return NextResponse.json(
      { error: 'Server GEMINI_API_KEY is not configured' },
      { status: 500 }
    );
  }

  let body: { model?: string; payload?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const model =
    body?.model && ALLOWED_MODELS.has(body.model) && body.model !== 'gemini-3.8-flash'
      ? body.model
      : 'gemini-2.5-flash';
  const payload = body?.payload;
  if (!payload) {
    return NextResponse.json({ error: 'Missing payload' }, { status: 400 });
  }

  try {
    const upstream = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }
    );

    const data = await upstream.json();
    return NextResponse.json(data, { status: upstream.status });
  } catch (err) {
    return NextResponse.json(
      {
        error: err instanceof Error ? err.message : 'Upstream Gemini request failed',
      },
      { status: 502 }
    );
  }
}
