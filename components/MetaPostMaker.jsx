"use client";

// "Create post" on an answer in the admin Answers tab: editable Facebook and
// Instagram text to copy, and a square image (Instagram needs one) to download.

import { useEffect, useRef, useState } from "react";
import { buildCaption, postLink, shorten } from "@/lib/metaPost";

const btn = { border: "0.5px solid var(--color-border-secondary)", background: "#fff", borderRadius: 6, padding: "4px 12px", fontSize: 11, cursor: "pointer" };
const primary = { ...btn, background: "#0F6E56", color: "#fff", border: "none" };

// Draws wrapped text and returns the y below it; the last allowed line ends in "…".
function wrap(ctx, text, x, y, width, lineHeight, maxLines) {
  const words = String(text).split(/\s+/);
  const lines = [];
  let line = "";
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (ctx.measureText(next).width > width && line) { lines.push(line); line = word; }
    else line = next;
  }
  if (line) lines.push(line);
  const shown = lines.slice(0, maxLines);
  if (lines.length > maxLines) shown[maxLines - 1] = `${shown[maxLines - 1].replace(/\s+\S*$/, "")}…`;
  shown.forEach((l, i) => ctx.fillText(l, x, y + i * lineHeight));
  return y + shown.length * lineHeight;
}

function drawImage(canvas, answer) {
  const ctx = canvas.getContext("2d");
  const font = "system-ui, 'Segoe UI', Roboto, sans-serif";
  ctx.fillStyle = "#0F6E56";
  ctx.fillRect(0, 0, 1080, 1080);
  ctx.fillStyle = "#fff";
  ctx.fillRect(48, 48, 984, 984);
  ctx.textBaseline = "top";

  ctx.fillStyle = "#111827";
  ctx.font = `700 44px ${font}`;
  ctx.fillText("SearchLLM", 104, 104);
  const w = ctx.measureText("SearchLLM").width;
  ctx.fillStyle = "#0F6E56";
  ctx.fillText(".shop", 104 + w, 104);

  ctx.fillStyle = "#6B7280";
  ctx.font = `600 30px ${font}`;
  ctx.fillText("SOMEONE ASKED", 104, 212);
  ctx.fillStyle = "#111827";
  ctx.font = `700 58px ${font}`;
  let y = wrap(ctx, shorten(answer.topic || answer.headline, 140), 104, 262, 872, 72, 4);

  y += 48;
  ctx.fillStyle = "#0F6E56";
  ctx.font = `600 30px ${font}`;
  ctx.fillText("OUR PICK", 104, y);
  ctx.fillStyle = "#374151";
  ctx.font = `500 44px ${font}`;
  wrap(ctx, shorten(answer.headline, 220), 104, y + 52, 872, 58, Math.max(2, Math.floor((900 - (y + 52)) / 58)));

  ctx.fillStyle = "#0F6E56";
  ctx.fillRect(104, 920, 872, 2);
  ctx.font = `700 36px ${font}`;
  ctx.fillText("Ask yours at searchllm.shop", 104, 950);
}

export default function MetaPostMaker({ answer }) {
  const [toAnswerPage, setToAnswerPage] = useState(false);
  const [text, setText] = useState({ facebook: "", instagram: "" });
  const [copied, setCopied] = useState(null);
  const canvasRef = useRef(null);
  const areas = useRef({});

  useEffect(() => {
    setText({ facebook: buildCaption(answer, "facebook", { toAnswerPage }), instagram: buildCaption(answer, "instagram", { toAnswerPage }) });
  }, [answer, toAnswerPage]);
  useEffect(() => { if (canvasRef.current) drawImage(canvasRef.current, answer); }, [answer]);

  async function copy(key, value) {
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      areas.current[key]?.select();
      document.execCommand("copy");
    }
    setCopied(key);
    setTimeout(() => setCopied(null), 2000);
  }

  function download() {
    const link = document.createElement("a");
    link.href = canvasRef.current.toDataURL("image/png");
    link.download = `searchllm-post-${answer.id}.png`;
    link.click();
  }

  return (
    <div style={{ borderTop: "0.5px solid var(--color-border-tertiary)", paddingTop: 10, marginBottom: 10 }}>
      <div style={{ fontSize: 11, color: "var(--color-text-tertiary)", marginBottom: 8, lineHeight: 1.6 }}>
        Read it through before posting, and edit anything you like. Instagram needs the image; links in its captions can&apos;t be tapped, so put searchllm.shop in your profile bio.
      </div>
      {answer.status === "published" && (
        <label style={{ fontSize: 11, display: "flex", gap: 6, marginBottom: 8, cursor: "pointer" }}>
          <input type="checkbox" checked={toAnswerPage} onChange={(e) => setToAnswerPage(e.target.checked)} />
          Link to this answer&apos;s page instead of the searchllm.shop home page
        </label>
      )}
      {[["facebook", "Facebook"], ["instagram", "Instagram"]].map(([key, label]) => (
        <div key={key} style={{ marginBottom: 10 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
            <span style={{ fontSize: 12, fontWeight: 500 }}>{label}</span>
            <button style={primary} onClick={() => copy(key, text[key])}>{copied === key ? "Copied ✓" : `Copy ${label} text`}</button>
          </div>
          <textarea
            ref={(el) => { areas.current[key] = el; }}
            value={text[key]}
            onChange={(e) => setText((t) => ({ ...t, [key]: e.target.value }))}
            rows={10}
            style={{ width: "100%", boxSizing: "border-box", fontSize: 12, lineHeight: 1.5, padding: 8, borderRadius: 8, border: "0.5px solid var(--color-border-secondary)", fontFamily: "inherit" }}
          />
        </div>
      ))}
      <div style={{ fontSize: 11, marginBottom: 8 }}>
        Profile bio link for Instagram: <code style={{ wordBreak: "break-all" }}>{postLink(answer, "instagram", false).split("&utm_campaign")[0]}</code>
      </div>
      <canvas ref={canvasRef} width={1080} height={1080} style={{ width: "100%", maxWidth: 360, display: "block", borderRadius: 8, marginBottom: 8 }} />
      <button style={primary} onClick={download}>Download image</button>
    </div>
  );
}
