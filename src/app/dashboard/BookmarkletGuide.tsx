"use client";

import { useEffect, useRef, useState } from "react";
import { Link as LinkIcon, Copy, CheckCircle2, Smartphone, Sparkles } from "lucide-react";

function buildBookmarkletCode(origin: string): string {
  const endpoint = `${origin}/api/bookmarklet`;
  // Compact, self-contained 2-step smart collector for KAL My Schedule (1) + Crew Roster Report (2)
  const fnBody = `(function(){
  var ENDPOINT=${JSON.stringify(endpoint)};
  var KEY='kal_roster_bridge_v1';
  function grabText(doc){
    var parts=[];
    try{if(doc&&doc.body&&doc.body.innerText)parts.push(doc.body.innerText);}catch(e){}
    try{
      var frames=doc.querySelectorAll('iframe,frame');
      for(var i=0;i<frames.length;i++){
        try{
          var fd=frames[i].contentDocument||frames[i].contentWindow.document;
          var ft=grabText(fd);
          if(ft)parts.push(ft);
        }catch(e){}
      }
    }catch(e){}
    return parts.join('\\n').trim();
  }
  function sendPayload(payload){
    try{localStorage.removeItem(KEY);}catch(e){}
    var f=document.createElement('form');
    f.method='POST';f.action=ENDPOINT;f.target='_blank';
    var inp=document.createElement('input');
    inp.type='hidden';inp.name='rosterData';inp.value=JSON.stringify(payload);
    f.appendChild(inp);document.body.appendChild(f);f.submit();document.body.removeChild(f);
  }
  function showToast(msg,btnLabel,onBtn){
    var old=document.getElementById('kal-import-toast');if(old)old.remove();
    var d=document.createElement('div');d.id='kal-import-toast';
    d.style.cssText='position:fixed;bottom:20px;left:50%;transform:translateX(-50%);z-index:2147483647;background:#0f172a;color:#f8fafc;padding:14px 18px;border-radius:14px;box-shadow:0 12px 32px rgba(0,0,0,0.45);border:1px solid #38bdf8;font:600 13px/1.45 -apple-system,sans-serif;max-width:92vw;display:flex;align-items:center;gap:12px;flex-wrap:wrap;';
    var sp=document.createElement('span');sp.textContent=msg;d.appendChild(sp);
    if(btnLabel&&onBtn){
      var b=document.createElement('button');b.textContent=btnLabel;
      b.style.cssText='background:#0284c7;color:#fff;border:none;border-radius:8px;padding:6px 12px;font-weight:700;cursor:pointer;font-size:12px;';
      b.onclick=function(){d.remove();onBtn();};d.appendChild(b);
    }
    var x=document.createElement('button');x.textContent='✕';
    x.style.cssText='background:transparent;color:#94a3b8;border:none;cursor:pointer;font-size:14px;margin-left:auto;';
    x.onclick=function(){d.remove();};d.appendChild(x);
    document.body.appendChild(d);
    setTimeout(function(){if(d.parentNode)d.remove();},12000);
  }
  try{
    var txt=grabText(document);
    if(!txt||txt.length<30){alert('이 화면에서 스케줄 텍스트를 찾지 못했습니다.');return;}
    var isDetailed=/\\d{4}-\\d{2}-\\d{2}\\s+\\d{2}:\\d{2}/.test(txt)||/CREW\\s+ROSTER\\s+REPORT/i.test(txt);
    var saved={calendarText:'',detailedText:'',ts:0};
    try{var raw=localStorage.getItem(KEY);if(raw){var p=JSON.parse(raw);if(Date.now()-(p.ts||0)<1800000)saved=p;}}catch(e){}
    if(isDetailed){
      saved.detailedText=txt;saved.ts=Date.now();
      if(saved.calendarText){
        showToast('✈️ 1번 + 2번 스케줄 모두 수집 완료! 미리보기로 이동합니다…');
        sendPayload({calendarText:saved.calendarText,detailedText:saved.detailedText});
      }else{
        try{localStorage.setItem(KEY,JSON.stringify(saved));}catch(e){}
        showToast('✅ 2번(Crew Roster Report) 저장됨! 1번(My Schedule) 화면에서 한 번 더 눌러주세요.','2번만 바로 전송',function(){sendPayload({calendarText:'',detailedText:saved.detailedText});});
      }
    }else{
      saved.calendarText=txt;saved.ts=Date.now();
      if(saved.detailedText){
        showToast('✈️ 1번 + 2번 스케줄 모두 수집 완료! 미리보기로 이동합니다…');
        sendPayload({calendarText:saved.calendarText,detailedText:saved.detailedText});
      }else{
        try{localStorage.setItem(KEY,JSON.stringify(saved));}catch(e){}
        showToast('✅ 1번(My Schedule) 저장됨! 2번(Crew Roster Report) 화면으로 이동해 한 번 더 눌러주세요.','1번만 바로 전송',function(){sendPayload({calendarText:saved.calendarText,detailedText:''});});
      }
    }
  }catch(e){alert('스케줄 추출 중 오류: '+(e&&e.message?e.message:e));}
})();`;
  return "javascript:" + fnBody.replace(/\n\s*/g, "");
}

export default function BookmarkletGuide() {
  const [copied, setCopied] = useState(false);
  const [origin, setOrigin] = useState("http://localhost:3000");
  const dragLinkRef = useRef<HTMLAnchorElement | null>(null);

  useEffect(() => {
    if (typeof window !== "undefined") {
      setOrigin(window.location.origin);
    }
  }, []);

  const bookmarkletCode = buildBookmarkletCode(origin);

  // Set javascript: href imperatively so React doesn't warn on javascript: URLs
  useEffect(() => {
    if (dragLinkRef.current) {
      dragLinkRef.current.setAttribute("href", bookmarkletCode);
    }
  }, [bookmarkletCode]);

  const copyToClipboard = () => {
    navigator.clipboard.writeText(bookmarkletCode);
    setCopied(true);
    setTimeout(() => setCopied(false), 2500);
  };

  return (
    <div
      style={{
        background: "rgba(14, 165, 233, 0.06)",
        border: "1px solid rgba(56, 189, 248, 0.25)",
        borderRadius: "14px",
        padding: "20px",
        marginTop: "24px",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "10px", marginBottom: "10px" }}>
        <h3 style={{ fontSize: "1.08rem", margin: 0, display: "flex", alignItems: "center", gap: "8px", color: "#e0f2fe" }}>
          <Sparkles size={18} color="#38bdf8" /> 원클릭 스케줄 가져오기 (복사·붙여넣기 없이)
        </h3>
        <span style={{ fontSize: "0.75rem", color: "#7dd3fc", background: "rgba(56,189,248,0.14)", padding: "3px 10px", borderRadius: "999px", fontWeight: 700 }}>
          전송 대상: {origin}
        </span>
      </div>

      <p style={{ fontSize: "0.86rem", color: "var(--text-secondary)", marginBottom: "14px", lineHeight: 1.55 }}>
        대한항공 사이트에 평소처럼 Okta 로그인한 뒤, <b>1번(My Schedule) 화면에서 즐겨찾기 1번 클릭 → 2번(Crew Roster Report) 화면에서 같은 즐겨찾기 1번 클릭</b>하면 두 화면이 자동으로 합쳐져 이곳 <b>미리보기</b>로 바로 넘어옵니다. (캘린더 선택 후 등록은 직접 확인하고 누르시면 됩니다.)
      </p>

      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "10px", marginBottom: "12px" }}>
        <a
          ref={dragLinkRef}
          href="#bookmarklet"
          onClick={(e) => {
            e.preventDefault();
            alert("이 버튼을 클릭하지 말고, 브라우저 즐겨찾기 막대로 드래그하거나 오른쪽 '코드 복사' 버튼을 이용해 즐겨찾기 주소에 붙여넣어 주세요!");
          }}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: "6px",
            background: "linear-gradient(135deg, #0284c7, #2563eb)",
            color: "#ffffff",
            padding: "10px 16px",
            borderRadius: "10px",
            fontWeight: 700,
            fontSize: "0.88rem",
            textDecoration: "none",
            cursor: "grab",
            boxShadow: "0 4px 12px rgba(2,132,199,0.35)",
          }}
        >
          <LinkIcon size={15} /> ✈️ KAL 스케줄 가져오기 (즐겨찾기 바로 드래그)
        </a>

        <button
          type="button"
          onClick={copyToClipboard}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: "6px",
            background: copied ? "rgba(34,197,94,0.2)" : "rgba(255,255,255,0.08)",
            border: copied ? "1px solid rgba(74,222,128,0.5)" : "1px solid rgba(255,255,255,0.16)",
            color: copied ? "#86efac" : "#f8fafc",
            padding: "10px 14px",
            borderRadius: "10px",
            cursor: "pointer",
            fontWeight: 600,
            fontSize: "0.85rem",
          }}
        >
          {copied ? <CheckCircle2 size={15} /> : <Copy size={15} />}
          {copied ? "코드 복사됨! (사파리 즐겨찾기 주소에 붙여넣기)" : "아이폰·아이패드용 코드 복사"}
        </button>
      </div>

      <div style={{ fontSize: "0.78rem", color: "#94a3b8", display: "flex", alignItems: "flex-start", gap: "6px", lineHeight: 1.5 }}>
        <Smartphone size={14} style={{ flexShrink: 0, marginTop: "2px", color: "#38bdf8" }} />
        <span>
          <b>아이폰/아이패드 사파리 설정 (최초 1회):</b> 위 <b>코드 복사</b> → 아무 페이지나 즐겨찾기 추가 → 즐겨찾기 편집에서 이름을 <code>KAL 스케줄 가져오기</code>로, 주소를 복사한 코드로 교체하면 끝!
        </span>
      </div>
    </div>
  );
}
