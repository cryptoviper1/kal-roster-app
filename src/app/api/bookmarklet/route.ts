import { NextResponse } from "next/server";

function escapeJsonForScript(jsonStr: string): string {
  return jsonStr
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export async function POST(req: Request) {
  try {
    const formData = await req.formData();
    const rosterData = formData.get("rosterData");

    if (!rosterData || typeof rosterData !== "string") {
      return NextResponse.redirect(new URL("/dashboard?error=empty_payload", req.url));
    }

    // Validate JSON structure before embedding
    const parsed = JSON.parse(rosterData) as {
      calendarText?: string;
      detailedText?: string;
    };
    const safePayload = escapeJsonForScript(
      JSON.stringify({
        calendarText: typeof parsed.calendarText === "string" ? parsed.calendarText : "",
        detailedText: typeof parsed.detailedText === "string" ? parsed.detailedText : "",
      })
    );

    // HTML bridge writes unlimited-size payload into sessionStorage (no 4KB cookie limit, zero server storage)
    const html = `<!DOCTYPE html>
<html lang="ko">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>KAL 스케줄 불러오는 중…</title>
  <style>
    body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
      background: #0b1220; color: #e2e8f0; font-family: -apple-system, BlinkMacSystemFont, sans-serif; }
    .box { text-align: center; padding: 24px 32px; border-radius: 16px; background: rgba(255,255,255,0.06);
      border: 1px solid rgba(255,255,255,0.12); }
  </style>
</head>
<body>
  <div class="box">
    <div style="font-size:1.1rem;font-weight:700;">✈️ 스케줄 데이터를 불러오는 중…</div>
    <div style="font-size:0.85rem;color:#94a3b8;margin-top:6px;">잠시 후 미리보기 화면으로 이동합니다.</div>
  </div>
  <script>
    try {
      sessionStorage.setItem("kal_roster_import", ${JSON.stringify(safePayload)});
    } catch (e) {
      console.error("Failed to store roster payload:", e);
    }
    window.location.replace("/dashboard?imported=1");
  </script>
</body>
</html>`;

    return new NextResponse(html, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  } catch {
    return NextResponse.redirect(new URL("/dashboard?error=upload_failed", req.url));
  }
}
